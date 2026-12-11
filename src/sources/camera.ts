export const cameraRequest = { facingMode: 'environment', width: 1280, height: 720, frameRate: 30 } as const;

export type CameraStatus =
  | { state: 'idle' | 'starting' | 'unsupported' | 'error' | 'stopped'; message?: string }
  | { state: 'playing'; settings: CameraSettings; frameCallbacks: boolean; muted: boolean };
export type CameraSettings = Pick<MediaTrackSettings, 'width' | 'height' | 'frameRate' | 'facingMode'>;

interface CameraHandlers {
  state: (status: CameraStatus) => void;
  frame: (now: number, data: VideoFrameCallbackMetadata) => void;
}

export class CameraPreview {
  private generation = 0;
  private active = false;
  private release: (() => void) | null = null;

  constructor(private readonly media: Pick<MediaDevices, 'getUserMedia'> | undefined, private readonly secure: boolean) {}

  async start(video: HTMLVideoElement, handlers: CameraHandlers): Promise<void> {
    if (this.active) return;
    if (!this.secure || !this.media?.getUserMedia) {
      handlers.state({ state: 'unsupported', message: this.secure ? 'カメラ API を利用できません。' : 'カメラには HTTPS が必要です。' });
      return;
    }

    const generation = ++this.generation;
    this.active = true;
    handlers.state({ state: 'starting' });
    try {
      const stream = await this.media.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: cameraRequest.facingMode },
          width: { ideal: cameraRequest.width },
          height: { ideal: cameraRequest.height },
          frameRate: { ideal: cameraRequest.frameRate },
        },
      });
      const tracks = stream.getTracks();
      if (generation !== this.generation) {
        tracks.forEach((track) => track.stop());
        return;
      }

      const track = stream.getVideoTracks()[0];
      let callback: number | undefined;
      let playing = false;
      const fail = () => {
        if (generation !== this.generation) return;
        this.stop();
        handlers.state({ state: 'error', message: 'カメラ映像が中断されました。' });
      };
      const frameCallbacks = typeof video.requestVideoFrameCallback === 'function';
      const status = (muted: boolean) => {
        const { width, height, frameRate, facingMode } = track?.getSettings?.() ?? {};
        handlers.state({ state: 'playing', settings: { width, height, frameRate, facingMode }, frameCallbacks, muted });
      };
      const onMute = () => { if (playing) status(true); };
      const onUnmute = () => { if (playing) status(false); };
      this.release = () => {
        if (callback !== undefined) video.cancelVideoFrameCallback?.(callback);
        track?.removeEventListener('ended', fail);
        track?.removeEventListener('mute', onMute);
        track?.removeEventListener('unmute', onUnmute);
        video.removeEventListener('error', fail);
        tracks.forEach((item) => item.stop());
        video.pause();
        video.srcObject = null;
      };
      if (!track || track.readyState === 'ended') throw new Error('映像トラックが見つかりません。');
      track.addEventListener('ended', fail);
      track.addEventListener('mute', onMute);
      track.addEventListener('unmute', onUnmute);
      video.addEventListener('error', fail);
      video.srcObject = stream;
      await video.play();
      if (generation !== this.generation) return;

      playing = true;
      status(track.muted);
      const onFrame: VideoFrameRequestCallback = (now, info) => {
        if (generation !== this.generation) return;
        callback = undefined;
        handlers.frame(now, info);
        if (generation === this.generation) callback = video.requestVideoFrameCallback(onFrame);
      };
      if (frameCallbacks && generation === this.generation) callback = video.requestVideoFrameCallback(onFrame);
    } catch (error) {
      if (generation !== this.generation) return;
      this.stop();
      const detail = error instanceof Error ? error.name : String(error);
      handlers.state({
        state: 'error',
        message: detail === 'NotAllowedError'
          ? 'カメラのアクセスまたはプレビュー再生が許可されませんでした。'
          : `カメラを開始できませんでした（${detail}）。`,
      });
    }
  }

  stop(): void {
    this.active = false;
    this.generation++;
    const release = this.release;
    this.release = null;
    release?.();
  }
}
