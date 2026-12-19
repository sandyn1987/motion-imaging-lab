import { finite } from '../core/samples';
import { captureFrame, frameGeometry, VisionWorker } from './browser';
import { alignmentFlowPeriodMs, flowPeriodMs, frameProgress, maxFlowFrames } from './flowTypes';
import type { FlowCaptureDiagnostics, FlowFrame, FlowFrameTiming, FlowObservation, FlowPurpose } from './flowTypes';
import { sameGeometry } from './types';
import type { Intrinsics } from './types';
import type { Rotation } from './voMath';

interface FlowRotationFeed {
  offsetMs: number;
  read(previous: FlowFrame | null, frame: FlowFrame): Rotation | null;
}

export function trackFlow(
  video: HTMLVideoElement, sessionT0Ms: number, source: Intrinsics, calibration: Intrinsics, runId: string,
  options: { purpose: FlowPurpose; rotation: FlowRotationFeed | null; diagnostics: FlowCaptureDiagnostics },
  onFrame: (result: FlowObservation, hint: Rotation | null) => void, onStop: (message: string) => void,
): () => void {
  const worker = new VisionWorker();
  const canvas = document.createElement('canvas');
  const { purpose, rotation, diagnostics } = options;
  const periodMs = purpose === 'alignment' ? alignmentFlowPeriodMs : flowPeriodMs;
  let callback: number | undefined;
  let poll: number | undefined;
  let wait: number | undefined;
  let stopped = false;
  let processing = false;
  let seq = 0;
  let sampledAt = -Infinity;
  let lastFrame: FlowFrameTiming | null = null;
  let previous: FlowFrame | null = null;

  function stop(): void {
    if (stopped) return;
    stopped = true;
    diagnostics.stopped ??= 'カメラまたは画像推定画面が終了しました。';
    if (callback !== undefined) video.cancelVideoFrameCallback?.(callback);
    if (poll !== undefined) window.clearInterval(poll);
    if (wait !== undefined) window.clearTimeout(wait);
    document.removeEventListener('visibilitychange', visibility);
    worker.close();
  }
  function finish(message: string): void {
    if (stopped) return;
    diagnostics.stopped = message;
    stop();
    onStop(message);
  }
  function visibility(): void { if (document.hidden) finish('ページが非表示になったため画像推定を停止しました。'); }

  async function analyze(frame: FlowFrame, image: ImageData): Promise<void> {
    try {
      const rotationHint = rotation?.read(previous, frame) ?? null;
      const result = await worker.request({ kind: 'flow', runId, purpose, frame, calibration, image, rotationHint });
      if (stopped) return;
      previous = frame;
      onFrame(result, result.previous ? rotationHint : null);
      processing = false;
      if (seq >= maxFlowFrames) finish('画像推定の記録上限に達しました。');
    } catch (cause) {
      finish(cause instanceof Error ? cause.message : String(cause));
    }
  }

  function sample(now: number, info?: VideoFrameCallbackMetadata): void {
    if (stopped || document.hidden) return;
    const presented = finite(info?.presentedFrames);
    const timing: FlowFrameTiming = { tMs: now - sessionT0Ms,
      mediaTimeS: finite(info ? info.mediaTime : video.currentTime),
      presentedFrames: presented !== null && Number.isSafeInteger(presented) && presented >= 0 ? presented : null,
      clock: info ? 'frame-callback' : 'video-poll' };
    diagnostics.notifications++;
    diagnostics.lastNotification = timing;
    if (processing || now - sampledAt < periodMs - 2) return;
    const progress = frameProgress(lastFrame, timing);
    if (progress === 'repeated') { diagnostics.repeatedSamples++; return; }
    if (progress === 'unavailable') { diagnostics.samplesWithoutFrameTiming++; return; }
    const geometry = frameGeometry(video);
    if (!geometry) return;
    if (!sameGeometry(geometry, source.geometry)) {
      finish('カメラ条件が内部校正と変わったため画像推定を停止しました。');
      return;
    }
    sampledAt = now;
    lastFrame = timing;
    processing = true;
    try {
      const frame: FlowFrame = { seq: ++seq, ...timing };
      const image = captureFrame(canvas, video, calibration.geometry);
      const submit = () => {
        wait = undefined;
        if (!stopped) void analyze(frame, image);
      };
      // Let the right IMU bracket arrive without extrapolating into the future.
      const delay = rotation && info ? now + rotation.offsetMs + 25 - performance.now() : 0;
      if (delay > 0) wait = window.setTimeout(submit, delay);
      else submit();
    } catch (cause) {
      finish(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const receive: VideoFrameRequestCallback = (now, info) => {
    callback = video.requestVideoFrameCallback(receive);
    sample(now, info);
  };
  if (typeof video.requestVideoFrameCallback === 'function') callback = video.requestVideoFrameCallback(receive);
  else poll = window.setInterval(() => sample(performance.now()), periodMs);
  document.addEventListener('visibilitychange', visibility);
  return stop;
}
