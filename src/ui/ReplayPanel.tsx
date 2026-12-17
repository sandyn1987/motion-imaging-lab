import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { Capture } from '../recording/media';
import { artifactPaths, captureFilename, maxOffsetMs } from '../storage/archive';
import type { SessionArchive } from '../storage/archive';
import { downloadBlob, downloadFile } from '../storage/files';
import { afterTime, videoTimeAt } from '../storage/replay';
import { readMarkerRun } from '../vision/types';
import { recordedPoseAt } from '../visualization/pose';
import { Waveform } from '../visualization/Waveform';
import { format } from './Diagnostics';

const PoseCanvas = lazy(() => import('../visualization/PoseCanvas').catch(() => ({
  default: () => <p className="hint">3D姿勢を表示できません。</p>,
})));
const xyz = ['X', 'Y', 'Z'] as const;
const angles = ['α', 'β', 'γ'] as const;
const sourceLabels = { real: '実カメラ', virtual: '仮想カメラ' };
const speeds = [0.25, 0.5, 1, 1.5, 2] as const;
type TrackPoint = { tMs: number; position: readonly number[] | null; segment: number };

function savedTrajectories(archive: SessionArchive) {
  const result: { label: string; axes: readonly [number, number]; points: TrackPoint[] }[] = [];
  archive.captures.forEach((clip) => {
    const points = clip.frames.flatMap(({ tMs, pose }) => pose ? [{ tMs, position: pose.positionM, segment: 0 }] : []);
    if (points.length) result.push({ label: `仮想カメラ ${clip.id} · XZ (m)`, axes: [0, 2], points });
  });
  const csv = archive.artifacts.get(artifactPaths.inertial);
  if (csv) {
    const [header, ...lines] = csv.trimEnd().split(/\r?\n/);
    const columns = header.split(',');
    const indices = ['t_ms', 'zupt_segment', 'zupt_px_m', 'zupt_py_m', 'zupt_pz_m'].map((field) => columns.indexOf(field));
    if (indices.every((index) => index >= 0) && lines.length <= 60_000) {
      const points = lines.flatMap((line) => {
        const cells = line.split(',');
        const [tMs, segment, ...position] = indices.map((index) => cells[index] ? Number(cells[index]) : NaN);
        return Number.isFinite(tMs) && tMs >= 0 ? [{ tMs, segment,
          position: Number.isSafeInteger(segment) && position.every(Number.isFinite) ? position : null }] : [];
      });
      if (points.some(({ position }) => position)) result.push({ label: 'IMU推定（ZUPT） · XY (m)', axes: [0, 1], points });
    }
  }
  const marker = archive.artifacts.get(artifactPaths.marker);
  const id = archive.input.metadata?.sessionId;
  if (marker && typeof id === 'string') {
    try {
      const points = readMarkerRun(JSON.parse(marker), id).rows.map(({ tMs, positionM, status }) =>
        ({ tMs, position: status === 'ok' ? positionM : null, segment: 0 }));
      if (points.some(({ position }) => position)) result.push({ label: 'ArUco推定 · XZ (m)', axes: [0, 2], points });
    } catch { /* An older artifact may be downloadable without supporting trajectory playback. */ }
  }
  return result.map((track) => ({ ...track, points: track.points.sort((a, b) => a.tMs - b.tMs) }));
}

function Trajectory({ track, cursor }: { track: ReturnType<typeof savedTrajectories>[number]; cursor: number }) {
  const [x, y] = track.axes;
  const { points } = track;
  const graphics = useMemo(() => {
    const origin = points.find(({ position }) => position)?.position;
    if (!origin) return null;
    let radius = 0.01;
    for (const { position } of points) if (position) {
      radius = Math.max(radius, Math.abs(position[x] - origin[x]), Math.abs(position[y] - origin[y]));
    }
    const project = (p: readonly number[]) => [180 + (p[x] - origin[x]) * 76 / radius, 90 - (p[y] - origin[y]) * 76 / radius];
    let previous: TrackPoint | undefined;
    const path: string[] = [];
    for (const point of points) {
      if (point.position) {
        const connected = previous?.position && previous.segment === point.segment &&
          point.tMs > previous.tMs && point.tMs - previous.tMs <= 500;
        path.push((connected ? 'L' : 'M') + project(point.position).map((value) => value.toFixed(2)).join(','));
      }
      previous = point;
    }
    return { project, path: path.join(' '), radius };
  }, [points, x, y]);
  if (!graphics) return null;
  const current = points[afterTime(points, cursor) - 1];
  const present = current?.position && cursor - current.tMs <= 500 ? graphics.project(current.position) : null;
  return <>
    <svg className="replay-trajectory" viewBox="0 0 360 180" role="img" aria-label={track.label}>
      <path d="M12,90H348 M180,10V170" stroke="#b9cbc3" fill="none" />
      <path d={graphics.path} stroke="#007e77" fill="none" strokeWidth="1.5" />
      {present && <circle cx={present[0]} cy={present[1]} r="4" fill="#ac571c" />}
      <text x="326" y="106">{xyz[x]}</text><text x="190" y="18">{xyz[y]}</text>
    </svg>
    <p className="hint">原点は最初の有効点 · 縦軸 ±{format(graphics.radius, 3)} m</p>
  </>;
}

function useMediaUrl(blob: Blob | undefined): string | null {
  const [resource, setResource] = useState<{ blob: Blob; url: string } | null>(null);
  useEffect(() => {
    if (!blob) { setResource(null); return; }
    const url = URL.createObjectURL(blob);
    setResource({ blob, url });
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return resource && resource.blob === blob ? resource.url : null;
}

interface Props {
  archive: SessionArchive;
  onCapture: (capture: Capture) => void;
  onSave: () => void;
}

export default function ReplayPanel({ archive, onCapture, onSave }: Props) {
  const clips = archive.captures.filter(({ kind }) => kind === 'video');
  const images = archive.captures.filter(({ kind }) => kind === 'image');
  const [clipId, setClipId] = useState(clips[0]?.id ?? 0);
  const [imageId, setImageId] = useState(0);
  const [trajectoryId, setTrajectoryId] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [durations, setDurations] = useState<Record<number, number>>({});
  const [error, setError] = useState('');
  const clock = useRef(0);
  const video = useRef<HTMLVideoElement>(null);
  const playPending = useRef<HTMLVideoElement | null>(null);
  const selected = clips.find(({ id }) => id === clipId);
  const still = images.find(({ id }) => id === imageId);
  const videoUrl = useMediaUrl(selected?.blob);
  const imageUrl = useMediaUrl(still?.blob);
  const clipTime = selected ? videoTimeAt(selected, cursor, durations[selected.id]) : null;
  const endMs = archive.captures.reduce((end, capture) => {
    const duration = durations[capture.id];
    const mediaEnd = duration && capture.startMs !== null ? capture.startMs + duration * 1000 : capture.endMs;
    return Math.max(end, capture.startMs ?? 0, mediaEnd === null ? 0 : mediaEnd + capture.offsetMs, capture.frames.at(-1)?.tMs ?? 0);
  }, archive.input.endMs);
  const { motion, orientation } = archive.input.recordings;
  const waveRows = useMemo(() => ({
    motion: [...motion].sort((a, b) => a.tMs - b.tMs),
    orientation: [...orientation].sort((a, b) => a.tMs - b.tMs),
  }), [motion, orientation]);
  const saved = useMemo(() => savedTrajectories(archive), [archive]);
  const track = saved[trajectoryId];

  function seek(value: number): void {
    const time = Math.max(0, Math.min(endMs, value));
    clock.current = time;
    setCursor(time);
  }

  useEffect(() => {
    if (!playing) return;
    let previous = performance.now();
    let published = previous;
    let raf = 0;
    const step = (now: number) => {
      clock.current = Math.min(endMs, clock.current + Math.max(0, now - previous) * speed);
      previous = now;
      if (clock.current >= endMs) {
        setCursor(endMs);
        setPlaying(false);
        return;
      }
      if (now - published >= 40) {
        setCursor(clock.current);
        published = now;
      }
      raf = requestAnimationFrame(step);
    };
    const visibility = () => { if (document.hidden) setPlaying(false); };
    raf = requestAnimationFrame(step);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [playing, endMs, speed]);

  useEffect(() => {
    const element = video.current;
    if (!element || !videoUrl) return;
    if (!playing || clipTime === null) element.pause();
    if (clipTime === null || !element.readyState) return;
    const seekTo = Number.isFinite(element.duration) ? Math.min(clipTime, element.duration) : clipTime;
    if (Math.abs(element.currentTime - seekTo) > (playing ? 0.18 : 0.015) && (!playing || !element.seeking)) element.currentTime = seekTo;
    if (element.playbackRate !== speed) element.playbackRate = speed;
    if (playing && element.paused && !element.ended && playPending.current !== element) {
      playPending.current = element;
      void element.play().catch((cause: DOMException) => {
        if (video.current === element && cause.name !== 'AbortError') {
          setError('このブラウザで動画を再生できませんでした。元ファイルを保存して再生形式を確認してください。');
          setPlaying(false);
        }
      }).finally(() => { if (playPending.current === element) playPending.current = null; });
    }
  }, [videoUrl, clipTime, playing, speed, durations]);

  const start = Math.max(0, Math.floor(cursor / 2000) * 2000 - 2000);
  const end = start + 6000;
  const position = recordedPoseAt(waveRows.orientation, cursor);
  const gyro = waveRows.motion[afterTime(waveRows.motion, cursor) - 1];
  const motionPoints = useMemo(() => waveRows.motion.slice(afterTime(waveRows.motion, start - 0.001), afterTime(waveRows.motion, end)), [waveRows, start, end]);
  const orientationPoints = useMemo(() => waveRows.orientation.slice(afterTime(waveRows.orientation, start - 0.001), afterTime(waveRows.orientation, end)), [waveRows, start, end]);
  const wave = { start, end, cursorMs: cursor, enabled: [true, true, true] };
  const download = (capture: Capture) => downloadBlob(captureFilename(capture).split('/')[1], capture.blob);

  return <section id="replay" className="panel replay-panel" aria-labelledby="replay-heading">
    <div className="panel-heading"><h2 id="replay-heading">セッション再生</h2><button type="button" onClick={onSave}>セッションZIPを保存</button></div>
    <div className="replay-controls">
      <button className="primary" disabled={endMs <= 0} onClick={() => {
        if (!playing && clock.current >= endMs) seek(0);
        setPlaying(!playing);
      }}>{playing ? '一時停止' : '再生'}</button>
      <label>再生速度 <select aria-label="再生速度" value={speed} onChange={(event) => setSpeed(Number(event.currentTarget.value))}>
        {speeds.map((value) => <option key={value} value={value}>{value}×</option>)}
      </select></label>
      <label className="seek">セッションの再生位置 {format(cursor / 1000, 3)} / {format(endMs / 1000, 3)} s
        <input aria-label="セッションの再生位置" type="range" min={0} max={Math.max(1, endMs)} step="any" value={cursor}
          disabled={endMs <= 0} onChange={(event) => seek(Number(event.currentTarget.value))} />
      </label>
    </div>
    {selected && <section className="replay-video" aria-label="記録した動画">
      <div className="replay-controls">
        <label>動画 <select aria-label="動画" value={clipId} onChange={(event) => { setClipId(Number(event.currentTarget.value)); setError(''); }}>
          {clips.map(({ id, source, extension }) => <option key={id} value={id}>{sourceLabels[source]} {id} · {extension.toUpperCase()}</option>)}
        </select></label>
        <button onClick={() => download(selected)}>動画ファイルを保存</button>
        {selected.startMs === null ?
          <button onClick={() => onCapture({ ...selected, startMs: cursor, endMs: null, clock: 'manual' })}>現在位置を映像の開始に設定</button> :
          <button onClick={() => seek(selected.startMs! + selected.offsetMs)}>動画の開始位置へ</button>}
        <label>映像開始の補正 (ms)<input type="number" value={selected.offsetMs} min={-maxOffsetMs} max={maxOffsetMs} step="any"
          onChange={(event) => {
            const value = event.currentTarget.valueAsNumber;
            if (Number.isFinite(value)) onCapture({ ...selected, offsetMs: Math.max(-maxOffsetMs, Math.min(maxOffsetMs, value)) });
          }} /></label>
      </div>
      <div className="video-shell">
        <video key={clipId} ref={video} src={videoUrl ?? undefined} muted playsInline preload="metadata" aria-label="記録動画"
          style={{ visibility: clipTime === null ? 'hidden' : undefined }}
          onLoadedMetadata={(event) => {
            const duration = event.currentTarget.duration;
            setDurations((previous) => ({ ...previous, [clipId]: Number.isFinite(duration) ? duration : 0 }));
          }}
          onError={() => { if (videoUrl) setError('記録動画を読み込めません。このブラウザでの対応形式を確認してください。'); }} />
        {clipTime === null && <div className="camera-empty">{selected.startMs === null ? '動画の開始時刻を指定してください' : '動画の区間外'}</div>}
      </div>
      <p className="hint">{selected.clock === 'recorder-start-event' ? '開始位置はブラウザの録画開始通知からの概算です。' :
        selected.clock === 'manual' ? '開始位置は手動で設定されています。' : '元データの映像開始時刻は不明です。'}
        {' '}補正をプラスにすると映像が後ろに移動します。露光時刻とエンコード済みフレームの厳密な対応は取得できません。</p>
    </section>}
    {error && <p className="notice error" role="alert">{error}</p>}
    <div className="replay-grid">
      {motion.length > 0 && <>
        <Waveform props={{ ...wave, title: '角速度', unit: 'rad/s', labels: xyz, latest: gyro?.value.gyroRadS,
          points: motionPoints.map(({ value, ...row }) => ({ ...row, axes: value.gyroRadS })) }} />
        <Waveform props={{ ...wave, title: '加速度', unit: 'm/s²', labels: xyz, latest: gyro?.value.accel,
          points: motionPoints.map(({ value, ...row }) => ({ ...row, axes: value.accel })) }} />
      </>}
      {orientation.length > 0 && <>
        <Waveform props={{ ...wave, title: '端末姿勢', unit: '°', labels: angles, latest: position?.value.angles,
          points: orientationPoints.map(({ value, ...row }) => ({ ...row, axes: value.angles })) }} />
        <section className="replay-data"><h3>端末の3D姿勢</h3>
          <Suspense fallback={<p>3D姿勢を準備中…</p>}><PoseCanvas q={position?.value.qWorldFromDevice ?? null} /></Suspense>
        </section>
      </>}
      {track && <section className="replay-data"><h3>軌跡</h3>
        <label>軌跡の種類 <select value={trajectoryId} onChange={(event) => setTrajectoryId(Number(event.currentTarget.value))}>
          {saved.map(({ label }, i) => <option key={label} value={i}>{label}</option>)}
        </select></label><Trajectory track={track} cursor={cursor} />
      </section>}
      {images.length > 0 && <section className="replay-data"><h3>静止画</h3>
        <label>保存した静止画 <select aria-label="保存した静止画" value={imageId} onChange={(event) => setImageId(Number(event.currentTarget.value))}>
          <option value={0}>選択してください</option>
          {images.map(({ id, source }) => <option key={id} value={id}>{sourceLabels[source]} {id}</option>)}
        </select></label>
        {still && imageUrl && <>
          <img src={imageUrl} alt={`${sourceLabels[still.source]}で撮影した静止画`} />
          <div className="replay-controls">
            <button onClick={() => download(still)}>画像ファイルを保存</button>
            {still.startMs !== null && <button onClick={() => seek(still.startMs!)}>撮影位置へ · {format(still.startMs / 1000, 3)} s</button>}
          </div>
        </>}
      </section>}
    </div>
    {!archive.captures.length && !motion.length && !orientation.length && <p className="hint">再生できる映像やセンサー記録がありません。</p>}
    {[...archive.artifacts].some(([name]) => name.includes('/')) && <details>
      <summary>校正・推定・設定・フレーム情報の保存</summary>
      <div className="file-list">{[...archive.artifacts].filter(([name]) => name.includes('/')).map(([name, content]) =>
        <button type="button" key={name} onClick={() => downloadFile(name.split('/').at(-1)!, content,
          name.endsWith('.json') ? 'application/json' : 'text/csv;charset=utf-8')}>{name}</button>)}</div>
    </details>}
  </section>;
}
