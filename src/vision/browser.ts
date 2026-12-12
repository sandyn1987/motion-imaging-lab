import { finite } from '../core/samples';
import { maxMarkerRows, sameGeometry } from './types';
import type { FrameGeometry, MarkerRow, MarkerRun } from './types';
import type { VisionRequest, VisionResults } from './worker';

export class VisionWorker {
  private readonly worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  private pending: { resolve: (value: unknown) => void; reject: (reason: Error) => void } | null = null;
  private failure: Error | null = null;

  get processing(): boolean { return this.pending !== null; }

  constructor() {
    this.worker.onmessage = ({ data }: MessageEvent<{ result?: unknown; error?: string }>) => {
      const request = this.pending;
      this.pending = null;
      if (data.error) request?.reject(new Error(data.error));
      else request?.resolve(data.result);
    };
    this.worker.onerror = (event) => {
      this.failure = new Error(event.message || '画像処理ワーカーを開始できませんでした。');
      this.pending?.reject(this.failure);
      this.pending = null;
    };
  }

  request<R extends VisionRequest>(request: R): Promise<VisionResults[R['kind']]> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending) return Promise.reject(new Error('画像を処理中です。'));
    return new Promise((resolve, reject) => {
      this.pending = { resolve: (value) => resolve(value as VisionResults[R['kind']]), reject };
      try {
        this.worker.postMessage(request, 'image' in request ? [request.image.data.buffer] : []);
      } catch (error) {
        this.pending = null;
        reject(error);
      }
    });
  }

  close(): void {
    this.worker.terminate();
    this.pending?.reject(new Error('画像処理を停止しました。'));
    this.pending = null;
  }
}

export function frameGeometry(video: HTMLVideoElement): FrameGeometry | null {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
  const track = (video.srcObject as MediaStream | null)?.getVideoTracks?.()[0];
  const settings: (MediaTrackSettings & { zoom?: number; resizeMode?: string }) | undefined = track?.getSettings?.();
  const width = video.videoWidth;
  const height = video.videoHeight;
  const ratio = Math.min(1, 960 / Math.max(width, height));
  return {
    width: Math.round(width * ratio), height: Math.round(height * ratio),
    sourceWidth: width, sourceHeight: height, cameraId: settings?.deviceId || null, facing: settings?.facingMode || null,
    zoom: finite(settings?.zoom), resizeMode: settings?.resizeMode ?? null,
    screenAngleDeg: finite(screen.orientation?.angle ?? (window as Window & { orientation?: number }).orientation),
  };
}

export function captureFrame(canvas: HTMLCanvasElement, video: HTMLVideoElement, geometry: FrameGeometry): ImageData {
  if (canvas.width !== geometry.width) canvas.width = geometry.width;
  if (canvas.height !== geometry.height) canvas.height = geometry.height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('画像の読み取りに対応していません。');
  context.drawImage(video, 0, 0, geometry.width, geometry.height);
  return context.getImageData(0, 0, geometry.width, geometry.height);
}

export type MarkerCapture = Omit<MarkerRun, 'rows'> & { readonly rows: MarkerRow[] };

/** Retains only derived observations, with at most one frame in the worker at any time. */
export function trackMarkers(
  video: HTMLVideoElement, run: MarkerCapture, sessionT0Ms: number, canvas: HTMLCanvasElement,
  worker: () => VisionWorker, onRow: (row: MarkerRow, detected: number) => void, onError: (message: string) => void,
): () => void {
  let callback: number | undefined;
  let timer: number | undefined;
  let running = true;
  let pending = false;
  let sampledAt = -Infinity;
  let lastMediaTime: number | null = null;
  let lastPresented: number | null = null;
  let detected = run.rows.filter(({ status }) => status === 'ok').length;

  function stop(): void {
    running = false;
    if (callback !== undefined) video.cancelVideoFrameCallback?.(callback);
    if (timer !== undefined) window.clearInterval(timer);
  }

  function fail(message: string): void {
    if (!running) return;
    stop();
    onError(message);
  }

  async function sample(now: number, info?: VideoFrameCallbackMetadata): Promise<void> {
    if (!running || pending || document.hidden || now - sampledAt < 200) return;
    const mediaTime = info?.mediaTime ?? finite(video.currentTime);
    const presented = info?.presentedFrames ?? null;
    if ((presented !== null && presented === lastPresented) || (mediaTime !== null && mediaTime === lastMediaTime)) return;
    const frame = frameGeometry(video);
    if (!frame) return;
    if (!sameGeometry(frame, run.calibration.geometry)) {
      fail('カメラの向き・解像度などが変わったため、推定記録を停止しました。');
      return;
    }
    if (run.rows.length >= maxMarkerRows) {
      fail('マーカー記録の上限に達しました。');
      return;
    }
    try {
      const engine = worker();
      if (engine.processing) return;
      sampledAt = now;
      lastMediaTime = mediaTime;
      lastPresented = presented;
      pending = true;
      const result = await engine.request({ kind: 'marker', image: captureFrame(canvas, video, frame),
        calibration: run.calibration, id: run.markerId, sideM: run.markerSideM });
      if (!running) return;
      const row: MarkerRow = { ...result, tMs: now - sessionT0Ms, timeSource: info ? 'frame-callback' : 'video-poll',
        mediaTimeS: mediaTime, presentedFrames: presented, imageWidth: frame.width, imageHeight: frame.height };
      run.rows.push(row);
      if (row.status === 'ok') detected++;
      onRow(row, detected);
    } catch (cause) {
      fail(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending = false;
    }
  }

  const onFrame: VideoFrameRequestCallback = (now, info) => {
    if (!running) return;
    callback = video.requestVideoFrameCallback(onFrame);
    void sample(now, info);
  };
  if (typeof video.requestVideoFrameCallback === 'function') callback = video.requestVideoFrameCallback(onFrame);
  else timer = window.setInterval(() => { void sample(performance.now()); }, 200);
  return stop;
}
