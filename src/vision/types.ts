import type { Vec3 } from '../estimation/inertial';

export const boardSpec = { columns: 7, rows: 5, markerRatio: 0.72, dictionary: 'DICT_4X4_50' } as const;
export const maxCalibrationViews = 20;
export const minCalibrationViews = 8;
export const maxMarkerRows = 3_000;

export interface FrameGeometry {
  readonly width: number;
  readonly height: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly cameraId: string | null;
  readonly facing: string | null;
  readonly zoom: number | null;
  readonly resizeMode: string | null;
  readonly screenAngleDeg: number | null;
}

export interface CalibrationView {
  readonly ids: number[];
  readonly pixels: number[];
}

export interface Intrinsics {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly geometry: FrameGeometry;
  readonly fx: number;
  readonly fy: number;
  readonly cx: number;
  readonly cy: number;
  readonly distortion: readonly [number, number, number, number, number];
  readonly rmsPx: number;
  readonly perViewErrorsPx: readonly number[];
  readonly squareM: number;
  readonly views: number;
}

export interface MarkerResult {
  readonly status: 'ok' | 'not-found' | 'small-marker' | 'ambiguous' | 'poor-fit' | 'invalid-pose';
  readonly corners: readonly number[] | null;
  readonly reprojectionPx: number | null;
  readonly alternateErrorPx: number | null;
  readonly positionM: Vec3 | null;
  readonly rotationMarkerFromCamera: readonly number[] | null;
}

export interface MarkerRow extends MarkerResult {
  readonly tMs: number;
  readonly timeSource: 'frame-callback' | 'video-poll';
  readonly mediaTimeS: number | null;
  readonly presentedFrames: number | null;
  readonly imageWidth: number;
  readonly imageHeight: number;
}

export interface MarkerRun {
  readonly schemaVersion: 1;
  readonly algorithmVersion: 1;
  readonly dictionary: typeof boardSpec.dictionary;
  readonly sessionId: string;
  readonly calibration: Intrinsics;
  readonly markerId: number;
  readonly markerSideM: number;
  readonly rows: readonly MarkerRow[];
}

export function sameGeometry(a: FrameGeometry, b: FrameGeometry): boolean {
  return a.width === b.width && a.height === b.height && a.sourceWidth === b.sourceWidth && a.sourceHeight === b.sourceHeight &&
    a.cameraId === b.cameraId && a.facing === b.facing && a.zoom === b.zoom && a.resizeMode === b.resizeMode && a.screenAngleDeg === b.screenAngleDeg;
}

const number = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const string = (value: unknown): value is string => typeof value === 'string' && value.length <= 512;
const dimension = (value: unknown) => number(value, 1, 8192) && Number.isInteger(value);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function validateCalibration(value: unknown): Intrinsics {
  if (!object(value) || value.schemaVersion !== 1 || !string(value.id) || !value.id || !object(value.geometry)) {
    throw new Error('校正ファイルの形式が不正です。');
  }
  const frame = value.geometry;
  if (![frame.width, frame.height, frame.sourceWidth, frame.sourceHeight].every(dimension) ||
    ![frame.cameraId, frame.facing, frame.resizeMode].every((item) => item === null || string(item)) ||
    !(frame.zoom === null || number(frame.zoom, 0, 1000)) || !(frame.screenAngleDeg === null || number(frame.screenAngleDeg, -360, 360))) {
    throw new Error('校正のカメラ設定が不正です。');
  }
  const { width, height } = frame as unknown as FrameGeometry;
  if (!number(value.fx, 1, 10 * width) || !number(value.fy, 1, 10 * height) ||
    !number(value.cx, 0, width) || !number(value.cy, 0, height) ||
    !number(value.squareM, 0.003, 1) || !number(value.rmsPx, 0, 3) ||
    !Array.isArray(value.distortion) || value.distortion.length !== 5 || !value.distortion.every((v) => number(v, -100, 100)) ||
    !number(value.views, minCalibrationViews, maxCalibrationViews) || !Number.isInteger(value.views) ||
    !Array.isArray(value.perViewErrorsPx) || value.perViewErrorsPx.length !== value.views ||
    !value.perViewErrorsPx.every((v) => number(v, 0, 8))) {
    throw new Error('校正値または再投影誤差が許容範囲外です。撮影距離・傾き・画面内位置を変えて校正をやり直してください。');
  }
  return value as unknown as Intrinsics;
}

const markerStatuses = new Set(['ok', 'not-found', 'small-marker', 'ambiguous', 'poor-fit', 'invalid-pose']);

export function readMarkerRun(value: unknown, sessionId: string): MarkerRun {
  if (!object(value) || value.schemaVersion !== 1 || value.algorithmVersion !== 1 || value.dictionary !== boardSpec.dictionary ||
    value.sessionId !== sessionId || !number(value.markerId, 0, 49) || !Number.isInteger(value.markerId) ||
    !number(value.markerSideM, 0.005, 2) || !Array.isArray(value.rows) || value.rows.length > maxMarkerRows) {
    throw new Error('マーカー記録がこのセッションと一致しません。');
  }
  const calibration = validateCalibration(value.calibration);
  const vector = (entry: unknown, length: number) =>
    Array.isArray(entry) && entry.length === length && entry.every((component) => number(component, -1e9, 1e9));
  let previous = -1;
  for (const row of value.rows) {
    if (!object(row) || !number(row.tMs, 0, 1e9) || row.tMs <= previous || !string(row.status) || !markerStatuses.has(row.status) ||
      (row.timeSource !== 'frame-callback' && row.timeSource !== 'video-poll') ||
      row.imageWidth !== calibration.geometry.width || row.imageHeight !== calibration.geometry.height ||
      !(row.corners === null || vector(row.corners, 8)) ||
      ![row.mediaTimeS, row.presentedFrames, row.reprojectionPx, row.alternateErrorPx].every((item) => item === null || number(item, 0, 1e9)) ||
      (row.status === 'ok' ? !vector(row.positionM, 3) || !vector(row.rotationMarkerFromCamera, 9) :
        row.positionM !== null || row.rotationMarkerFromCamera !== null)) {
      throw new Error('マーカー記録の時刻・座標・品質が不正です。');
    }
    previous = row.tMs;
  }
  return { schemaVersion: 1, algorithmVersion: 1, dictionary: boardSpec.dictionary, sessionId, calibration,
    markerId: value.markerId, markerSideM: value.markerSideM, rows: value.rows as MarkerRow[] };
}
