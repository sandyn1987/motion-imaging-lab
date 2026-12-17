import type { Quat } from '../core/samples';

export const MiB = 1024 * 1024;
export const maxClipBytes = 24 * MiB;
export const maxMediaBytes = 64 * MiB;
export const maxCaptures = 24;
export const maxClipMs = 60_000;
export type CameraKind = 'real' | 'virtual';
export const mediaTypes = {
  mp4: 'video/mp4', webm: 'video/webm', png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp',
} as const;
export type MediaExtension = keyof typeof mediaTypes;

export interface VirtualPose {
  positionM: readonly [number, number, number];
  qThreeWorldFromCamera: Quat;
  fovDeg: number;
  density: 'low' | 'medium' | 'high';
  sceneTimeS: number;
  moving: boolean;
}

export interface MediaFrame {
  tMs: number;
  mediaTimeS: number | null;
  presentedFrames: number | null;
  pose?: VirtualPose;
}

export interface CaptureInfo {
  source: CameraKind;
  kind: 'video' | 'image';
  startMs: number | null;
  endMs: number | null;
  clock: 'recorder-start-event' | 'image-request' | 'manual' | 'unknown';
  offsetMs: number;
  method: 'media-recorder' | 'image-capture' | 'video-frame' | 'studio-png' | 'unknown';
  stopReason?: string;
  details?: unknown;
}

export interface Capture extends CaptureInfo {
  id: number;
  extension: MediaExtension;
  blob: Blob;
  frames: readonly MediaFrame[];
}

export function mediaExtension(blob: Blob): MediaExtension | undefined {
  return (Object.keys(mediaTypes) as MediaExtension[]).find((key) => mediaTypes[key] === blob.type.split(';')[0]);
}

export class SessionCaptures {
  readonly items: Capture[] = [];
  private bytes = 0;
  get availableBytes(): number { return this.items.length < maxCaptures ? maxMediaBytes - this.bytes : 0; }

  add(blob: Blob, info: CaptureInfo, frames: readonly MediaFrame[] = []): Capture {
    const extension = mediaExtension(blob);
    if (!extension || !blob.size) throw new Error('対応する形式の撮影データを取得できませんでした。');
    if (blob.size > Math.min(maxClipBytes, this.availableBytes)) throw new Error('撮影データの容量上限に達しました。');
    const capture = { ...info, id: this.items.length + 1, extension, blob, frames };
    this.items.push(capture);
    this.bytes += blob.size;
    return capture;
  }
}

interface Job {
  source: CameraKind;
  time: () => number;
  frames: MediaFrame[];
  startMs: number | null;
  endMs: number | null;
  stopReason: string;
  stopping: boolean;
  stop: (reason: string) => void;
}

export class VideoCapture {
  private job: Job | null = null;
  error = '';

  constructor(private readonly changed: () => void) {}

  get source() { return this.job?.source; }
  get stopping() { return this.job?.stopping ?? false; }

  start(source: CameraKind, stream: MediaStream, time: () => number, captures: SessionCaptures, details: unknown, release?: () => void): void {
    if (this.job) { release?.(); return; }
    this.error = '';
    const limit = Math.min(maxClipBytes, captures.availableBytes);
    let recorder: MediaRecorder;
    try {
      if (limit <= 0) throw new Error('撮影データの容量上限に達しました。');
      if (typeof MediaRecorder !== 'function') throw new Error('このブラウザは動画記録に対応していません。');
      const mimeType = ['video/mp4;codecs=avc1.420028', 'video/mp4', 'video/webm;codecs=vp8', 'video/webm']
        .find((candidate) => MediaRecorder.isTypeSupported(candidate));
      recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_000_000 });
    } catch (cause) {
      release?.();
      this.error = cause instanceof Error ? cause.message : String(cause);
      this.changed();
      return;
    }

    const chunks: Blob[] = [];
    let bytes = 0;
    let timer = 0;
    let timeout = 0;
    let failure = '';
    const tracks = stream.getVideoTracks();
    const ended = () => job.stop('track-ended');
    const finish = (message: string) => {
      if (this.job !== job) return;
      window.clearTimeout(timer);
      window.clearTimeout(timeout);
      for (const track of tracks) track.removeEventListener('ended', ended);
      recorder.ondataavailable = recorder.onstart = recorder.onstop = recorder.onerror = null;
      this.job = null;
      release?.();
      this.error = message;
      this.changed();
    };
    const job: Job = {
      source, time, frames: [], startMs: null, endMs: null, stopReason: 'stream-ended', stopping: false,
      stop: (reason) => {
        if (job.stopping) return;
        job.stopping = true;
        job.endMs = time();
        job.stopReason = reason;
        if (recorder.state !== 'inactive') recorder.stop();
        timeout = window.setTimeout(() => finish('動画の確定に失敗しました。'), 5000);
        this.changed();
      },
    };
    this.job = job;
    recorder.onstart = () => { if (!job.stopping) job.startMs = time(); };
    recorder.ondataavailable = ({ data }) => {
      if (!data.size || failure) return;
      bytes += data.size;
      if (bytes > limit) {
        failure = '動画が容量上限を超えました。短い区間で記録してください。';
        job.stop('size-limit');
      } else {
        chunks.push(data);
        if (bytes >= limit * 0.85) job.stop('size-limit');
      }
    };
    recorder.onerror = () => {
      failure = 'ブラウザが動画記録を中断しました。';
      job.stop('recorder-error');
    };
    recorder.onstop = () => {
      try {
        if (failure) throw new Error(failure);
        const mime = chunks.find((chunk) => chunk.type)?.type ?? recorder.mimeType;
        const blob = new Blob(chunks, { type: mime });
        captures.add(blob, {
          source, kind: 'video', startMs: job.startMs, endMs: job.endMs ?? time(),
          clock: job.startMs === null ? 'unknown' : 'recorder-start-event', offsetMs: 0,
          method: 'media-recorder', stopReason: job.stopReason, details: { mime, captureSettings: details, hasAudio: false },
        }, job.frames);
        finish('');
      } catch (cause) {
        finish(cause instanceof Error ? cause.message : String(cause));
      }
    };
    try {
      recorder.start(500);
      tracks.forEach((track) => track.addEventListener('ended', ended));
      timer = window.setTimeout(() => job.stop('duration-limit'), maxClipMs);
      this.changed();
    } catch (cause) {
      finish(cause instanceof Error ? cause.message : String(cause));
    }
  }

  stop(source?: CameraKind, reason = 'user'): void {
    if (!source || this.job?.source === source) this.job?.stop(reason);
  }

  frame(source: CameraKind, frame: Omit<MediaFrame, 'tMs'>, tMs?: number): void {
    const job = this.job;
    if (job?.source !== source || job.stopping || job.startMs === null || job.frames.length >= 7200) return;
    const time = tMs ?? job.time();
    if (time >= job.startMs && time >= (job.frames.at(-1)?.tMs ?? 0)) job.frames.push({ ...frame, tMs: time });
  }
}

export async function realStill(video: HTMLVideoElement): Promise<{ blob: Blob; method: 'image-capture' | 'video-frame' }> {
  const stream = video.srcObject;
  const track = stream instanceof MediaStream ? stream.getVideoTracks()[0] : undefined;
  if (!track || track.readyState !== 'live' || track.muted || !video.videoWidth || !video.videoHeight) {
    throw new Error('撮影できるカメラ映像がありません。');
  }
  const { ImageCapture } = window as Window & {
    ImageCapture?: new (track: MediaStreamTrack) => { takePhoto(): Promise<Blob> };
  };
  if (ImageCapture) {
    let timeout = 0;
    try {
      const image = new ImageCapture(track).takePhoto();
      const deadline = new Promise<null>((resolve) => { timeout = window.setTimeout(() => resolve(null), 5000); });
      const blob = await Promise.race([image, deadline]);
      if (blob && mediaExtension(blob) && blob.size && blob.size <= maxClipBytes) return { blob, method: 'image-capture' };
    } catch { /* Some camera tracks do not implement takePhoto. */ }
    finally { window.clearTimeout(timeout); }
  }
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('静止画を生成できません。');
  context.drawImage(video, 0, 0);
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((image) => image ? resolve(image) : reject(new Error('静止画を生成できません。')), 'image/jpeg', 0.9));
  return { blob, method: 'video-frame' };
}
