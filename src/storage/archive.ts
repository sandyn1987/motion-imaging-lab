import { csvNames } from '../recording/session';
import type { Session, StreamId } from '../recording/session';
import { MAX_CSV_BYTES, MAX_METADATA_BYTES } from '../recording/limits';
import { maxCaptures, maxClipBytes, maxMediaBytes, mediaTypes, MiB } from '../recording/media';
import type { CameraKind, Capture, CaptureInfo, MediaExtension, MediaFrame, VirtualPose } from '../recording/media';
import { writeCsv } from './csv';
import { importFiles, metadataFromImport } from './files';
import type { ImportedSession } from './files';
import { maxZipBytes, packEntries, readEntries } from './zipEntries';

export const artifactPaths = {
  intrinsics: 'calibration/camera_intrinsics.json',
  marker: 'reference/marker_poses.json',
  inertial: 'estimation/imu_translation.csv',
  inertialSettings: 'estimation/imu_settings.json',
  evaluation: 'estimation/translation_evaluation.json',
  hybrid: 'estimation/hybrid_control.json',
  pipelines: 'processed/pipelines.json',
  visualOdometry: 'estimation/monocular_vo.json',
  vio: 'estimation/vio.json',
  leverArm: 'calibration/camera_imu_lever_arm.json',
  frameAlignment: 'calibration/time_offset.json',
  rotationEvaluation: 'calibration/rotation_evaluation.json',
  features: 'vision/feature_tracks.csv',
  opticalFlow: 'vision/optical_flow.csv',
} as const;
const artifacts = new Set<string>([
  ...Object.values(artifactPaths), 'settings.json', 'events.csv', 'ground_truth/virtual_pose.csv',
]);
const directories = new Set(['video/', 'images/', 'processed/', 'ground_truth/', 'calibration/', 'estimation/', 'reference/', 'vision/']);
const videoPath = /^video\/(real|virtual)(?:-[1-9]\d?)?\.(mp4|webm)$/;
const imagePath = /^images\/(real|virtual)(?:-[1-9]\d?)?\.(png|jpg|webp)$/;
const framesPath = /^video\/(real|virtual)(?:-[1-9]\d?)?_frames\.csv$/;
const rawNames = Object.values(csvNames);
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
export const maxOffsetMs = 30_000;

export interface SessionArchive {
  input: ImportedSession;
  captures: Capture[];
  artifacts: Map<string, string>;
}

function pathLimit(name: string): number {
  if (/[^a-z0-9_./-]/.test(name)) return -1;
  if (directories.has(name)) return 0;
  if (videoPath.test(name) || imagePath.test(name)) return maxClipBytes;
  if (name === 'metadata.json') return MAX_METADATA_BYTES;
  if (name === 'archive.json') return 2 * MiB;
  if (framesPath.test(name)) return 2 * MiB;
  if (rawNames.some((file) => file === name) || artifacts.has(name)) return MAX_CSV_BYTES;
  return -1;
}

export function captureFilename(capture: Capture): string {
  return `${capture.kind === 'video' ? 'video' : 'images'}/${capture.source}${capture.id === 1 ? '' : `-${capture.id}`}.${capture.extension}`;
}

const frameHeader = 't_ms,preview_media_time_s,preview_presented_frames,position_x_m,position_y_m,position_z_m,q_x,q_y,q_z,q_w,fov_deg,density,scene_time_s,moving';
const frameCells = ({ tMs, mediaTimeS, presentedFrames, pose }: MediaFrame) => [
  tMs, mediaTimeS, presentedFrames, ...(pose ?
    [...pose.positionM, ...pose.qThreeWorldFromCamera, pose.fovDeg, pose.density, pose.sceneTimeS, Number(pose.moving)] :
    Array<null>(11).fill(null)),
].join(',');

function readFrames(text: string, source: CameraKind): MediaFrame[] {
  const [head, ...lines] = text.trimEnd().split(/\r?\n/);
  if (head !== frameHeader || lines.length > 7200) throw new Error('撮影フレームのCSV形式が不正です。');
  let previous = -1;
  return lines.map((line) => {
    const cells = line.split(',');
    const numbers = cells.map((cell) => cell ? Number(cell) : null);
    const [tMs, mediaTimeS, presentedFrames] = numbers;
    if (cells.length !== 14 || tMs === null || !Number.isFinite(tMs) || tMs < 0 || tMs < previous ||
      (mediaTimeS !== null && (!Number.isFinite(mediaTimeS) || mediaTimeS < 0)) ||
      (presentedFrames !== null && (!Number.isSafeInteger(presentedFrames) || presentedFrames < 0))) {
      throw new Error('撮影フレームの時刻情報が不正です。');
    }
    previous = tMs;
    const frame: MediaFrame = { tMs, mediaTimeS, presentedFrames };
    if (source === 'virtual') {
      const density = cells[11];
      const [x, y, z, qx, qy, qz, qw, fovDeg] = numbers.slice(3, 11);
      const [sceneTimeS, moving] = numbers.slice(12);
      if ([x, y, z, qx, qy, qz, qw, fovDeg, sceneTimeS].some((value) => value === null || !Number.isFinite(value)) ||
        Math.abs(Math.hypot(qx!, qy!, qz!, qw!) - 1) > 0.01 || fovDeg! <= 0 || fovDeg! >= 180 ||
        sceneTimeS! < 0 || (moving !== 0 && moving !== 1) || !['low', 'medium', 'high'].includes(density)) {
        throw new Error('仮想カメラの姿勢情報が不正です。');
      }
      frame.pose = { positionM: [x!, y!, z!], qThreeWorldFromCamera: [qx!, qy!, qz!, qw!],
        fovDeg: fovDeg!, density: density as VirtualPose['density'], sceneTimeS: sceneTimeS!, moving: moving === 1 };
    } else if (cells.slice(3).some(Boolean)) throw new Error('実カメラのフレーム列が不正です。');
    return frame;
  });
}

export function sessionArchive(session: Session): SessionArchive {
  const recordings = session.recordings;
  const loaded = new Set<StreamId>(['motion', 'orientation']);
  if (recordings.camera.length) loaded.add('camera');
  const files = new Map<string, string>();
  for (const [name, produce] of session.artifactSources) {
    const value = produce();
    if (value) files.set(name, value);
  }
  for (const [name, content] of session.artifacts) files.set(name, content);
  files.set('settings.json', JSON.stringify({ schemaVersion: 1, sensorMode: session.sensorMode,
    camera: session.lastCamera?.settings ?? null, mime: 'actual browser container', virtualFrame: 'three-world / xyzw' }));
  files.set('events.csv', 't_ms,kind,detail\n' + session.markers.map(({ tMs, kind, detail }) =>
    `${tMs},${kind},"${(JSON.stringify(detail) ?? '').replaceAll('"', '""')}"`).join('\n') + '\n');
  return { input: { recordings, loaded, metadata: session.metadata() as ImportedSession['metadata'], warning: null,
    diagnostics: session.diagnostics(), endMs: session.lastTime }, captures: session.captures.items.slice(), artifacts: files };
}

export async function writeArchive(archive: SessionArchive): Promise<Blob> {
  const entries: Record<string, Uint8Array> = {};
  entries['metadata.json'] = encoder.encode(JSON.stringify(metadataFromImport(archive.input)));
  for (const stream of archive.input.loaded) entries[csvNames[stream]] = encoder.encode(writeCsv(stream, archive.input.recordings));
  for (const [name, content] of archive.artifacts) entries[name] = encoder.encode(content);
  const manifest = [];
  const virtualPoses: MediaFrame[] = [];
  for (const capture of archive.captures) {
    const { blob, frames, ...info } = capture;
    const path = captureFilename(capture);
    entries[path] = new Uint8Array(await blob.arrayBuffer());
    if (info.source === 'virtual') virtualPoses.push(...frames);
    if (frames.length) entries[path.replace(/\.[^.]+$/, '_frames.csv')] = encoder.encode([frameHeader, ...frames.map(frameCells)].join('\n') + '\n');
    manifest.push({ ...info, path });
  }
  if (virtualPoses.length) entries['ground_truth/virtual_pose.csv'] = encoder.encode(
    [frameHeader, ...virtualPoses.sort((a, b) => a.tMs - b.tMs).map(frameCells)].join('\n') + '\n');
  entries['archive.json'] = encoder.encode(JSON.stringify({ schemaVersion: 1, captures: manifest }));
  return new Blob([packEntries(entries, pathLimit)], { type: 'application/zip' });
}

function object(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw);
}

function json(data: Uint8Array): unknown {
  return JSON.parse(decoder.decode(data));
}

function checkContainer(data: Uint8Array, extension: MediaExtension): void {
  const starts = (...head: number[]) => head.every((byte, i) => data[i] === byte);
  const tag = (offset: number, value: string) => [...value].every((char, i) => data[offset + i] === char.charCodeAt(0));
  const valid = {
    jpg: starts(255, 216, 255), png: starts(137, 80, 78, 71, 13, 10, 26, 10),
    webp: tag(0, 'RIFF') && tag(8, 'WEBP'), webm: starts(26, 69, 223, 163), mp4: tag(4, 'ftyp'),
  };
  if (!valid[extension]) throw new Error('ZIP の映像・画像形式と拡張子が一致しません。');
}

function captureInfo(raw: unknown): CaptureInfo & { id: number; path: string } {
  const time = (value: unknown): value is number | null => value === null ||
    (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER);
  if (!object(raw) || typeof raw.path !== 'string' || typeof raw.id !== 'number' ||
    !Number.isInteger(raw.id) || raw.id < 1 || raw.id > maxCaptures ||
    (raw.source !== 'real' && raw.source !== 'virtual') || (raw.kind !== 'video' && raw.kind !== 'image') ||
    !time(raw.startMs) || !time(raw.endMs) || (raw.startMs !== null && raw.endMs !== null && raw.endMs < raw.startMs) ||
    typeof raw.offsetMs !== 'number' || !Number.isFinite(raw.offsetMs) || Math.abs(raw.offsetMs) > maxOffsetMs ||
    !['recorder-start-event', 'image-request', 'manual', 'unknown'].includes(String(raw.clock)) ||
    !['media-recorder', 'image-capture', 'video-frame', 'studio-png', 'unknown'].includes(String(raw.method)) ||
    (raw.stopReason !== undefined && (typeof raw.stopReason !== 'string' || raw.stopReason.length > 100)) ||
    (raw.clock === 'unknown' ? raw.startMs !== null : raw.startMs === null) ||
    (raw.kind === 'video' && raw.clock === 'image-request') || (raw.kind === 'image' && raw.clock === 'recorder-start-event')) {
    throw new Error('ZIP の撮影メタデータが不正です。');
  }
  return raw as unknown as CaptureInfo & { id: number; path: string };
}

export async function readArchive(file: Blob): Promise<SessionArchive> {
  if (file.size > maxZipBytes) throw new Error('ZIP が128 MiBを超えています。');
  const entries = readEntries(new Uint8Array(await file.arrayBuffer()), pathLimit);
  if (!entries.has('metadata.json')) throw new Error('ZIP に metadata.json がありません。');
  const files = [...entries].filter(([name]) => name === 'metadata.json' || rawNames.some((raw) => raw === name))
    .map(([name, data]) => new File([data], name));
  const input = await importFiles(files, null, true);
  const manifest = entries.get('archive.json');
  const index = manifest ? json(manifest) : null;
  if (manifest && (!object(index) || index.schemaVersion !== 1 || !Array.isArray(index.captures) || index.captures.length > maxCaptures)) {
    throw new Error('ZIP の archive.json のスキーマが不正です。');
  }
  const media = [...entries].filter(([name]) => videoPath.test(name) || imagePath.test(name));
  if (media.length > maxCaptures || media.reduce((sum, [, data]) => sum + data.length, 0) > maxMediaBytes) {
    throw new Error('ZIP の撮影データが容量上限を超えています。');
  }
  const indexed = object(index) ? (index.captures as unknown[]).map(captureInfo) : [];
  const ids = new Set(indexed.map(({ id }) => id));
  if (index && (ids.size !== indexed.length || indexed.length !== media.length ||
    new Set(indexed.map(({ path }) => path)).size !== media.length)) throw new Error('ZIP の撮影一覧が一致しません。');
  const captures = media.map(([path, data], i): Capture => {
    const match = videoPath.exec(path) ?? imagePath.exec(path);
    const extension = match![2] as MediaExtension;
    const source = match![1] as CameraKind;
    const kind = videoPath.test(path) ? 'video' : 'image';
    checkContainer(data, extension);
    const info = indexed.find((entry) => entry.path === path);
    if (index && (!info || info.source !== source || info.kind !== kind)) throw new Error('ZIP の撮影ファイル名が一致しません。');
    const frames = kind === 'video' ? entries.get(path.replace(/\.[^.]+$/, '_frames.csv')) : undefined;
    const legacy: CaptureInfo = { source, kind, startMs: null, endMs: null, clock: 'unknown', offsetMs: 0, method: 'unknown' };
    return { ...legacy, ...info, id: info?.id ?? i + 1, extension,
      blob: new Blob([data], { type: mediaTypes[extension] }), frames: frames ? readFrames(decoder.decode(frames), source) : [] };
  }).sort((a, b) => a.id - b.id);
  const saved = new Map<string, string>();
  for (const [name, data] of entries) {
    if (!artifacts.has(name)) continue;
    const content = decoder.decode(data);
    if (name.endsWith('.json') && !object(json(data))) throw new Error(`ZIP の JSON が不正です（${name}）。`);
    saved.set(name, content);
  }
  return { input, captures, artifacts: saved };
}
