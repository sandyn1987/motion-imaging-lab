import type { EventTime, InputMode, OrientationValue, Sample } from '../core/samples';
import { eventTime } from '../core/time';
import { CameraPreview } from '../sources/camera';
import type { CameraStatus } from '../sources/camera';
import { BrowserSensors, browserSensorEnvironment } from '../sources/sensors';
import type { SensorEnvironment, SensorPermissions, StreamPermission } from '../sources/sensors';
import { startSynthetic } from '../sources/synthetic';
import { MAX_SAMPLES } from './limits';
import { VideoCapture } from './media';
import type { CameraKind } from './media';
import { Session } from './session';
import type { SensorId, SessionIdentity } from './session';

const STREAMS = ['motion', 'orientation'] as const;
const NO_EVENTS_MS = 2_000;
const SCROLL_IDLE_MS = 200;
const receiving = (state: SensorPermissions[SensorId]['state']) => state === 'granted' || state === 'implicit';

export interface LiveOrientation {
  readonly latest: Sample<OrientationValue> | undefined;
  readonly lastValid: Sample<OrientationValue> | undefined;
  readonly tMs: number;
  readonly awaitingUpdate: boolean;
  readonly silent: boolean;
  readonly permission: StreamPermission | null;
}

export class Lab {
  mode: InputMode = 'sine';
  session: Session | null = null;
  sensorsActive = false;
  cameraStatus: CameraStatus = { state: 'idle' };
  permissions: SensorPermissions;
  warning: string | null = null;
  readonly video = new VideoCapture(() => this.changed());
  private stopSynthetic: (() => void) | null = null;
  private sensorStartMs = 0;
  private orientationStartIndex = 0;
  private readonly sensors: BrowserSensors;
  private visibility: string | null = null;
  private listeners = new Set<() => void>();
  private lastReceived: Partial<Record<SensorId, number>> = {};
  private silent = new Set<SensorId>();
  private lastScrollTMs: number | null = null;
  private pendingStills = 0;

  constructor(
    private readonly env: SensorEnvironment,
    private readonly camera: CameraPreview,
    private readonly identify: (nowMs: number, angle: number | null) => SessionIdentity,
    private readonly capacity = MAX_SAMPLES,
  ) {
    this.sensors = new BrowserSensors(env);
    this.permissions = this.sensors.capabilities();
  }

  get cameraActive(): boolean { return this.cameraStatus.state === 'starting' || this.cameraStatus.state === 'playing'; }
  get shooting(): boolean { return this.pendingStills > 0; }
  get active(): boolean { return this.sensorsActive || this.cameraActive || this.shooting || !!this.video.source; }
  get waiting(): boolean {
    return this.sensorsActive && this.mode === 'device' && STREAMS.some((key) => this.permissions[key].state === 'requesting');
  }
  get canChangeMode(): boolean {
    return !this.sensorsActive && !this.session?.motion.rows.length && !this.session?.orientation.rows.length;
  }
  get time(): number { return this.session ? this.env.now() - this.session.identity.sessionT0Ms : 0; }
  get liveOrientation(): LiveOrientation | null {
    const session = this.session;
    if (!this.sensorsActive || !session || this.visibility === 'hidden') return null;
    const rows = session.orientation.rows;
    // Capture the row and clock together. The records can grow before React renders the child.
    return {
      latest: rows.at(-1),
      lastValid: session.lastValidOrientation,
      tMs: Math.max(this.time, session.lastTime),
      awaitingUpdate: rows.length === this.orientationStartIndex,
      silent: this.silent.has('orientation'),
      permission: this.mode === 'device' ? this.permissions.orientation : null,
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void { this.listeners.forEach((listener) => listener()); }

  private ensureSession(): Session {
    this.session ??= new Session(this.identify(this.env.now(), this.env.screenAngle()), this.capacity);
    return this.session;
  }

  beginStill() {
    const session = this.ensureSession();
    this.pendingStills++;
    this.changed();
    return { session, startMs: this.time, finish: () => { this.pendingStills--; this.changed(); } };
  }

  startVideo(source: CameraKind, stream: MediaStream, details: unknown, release?: () => void): void {
    const session = this.ensureSession();
    this.video.start(source, stream, () => this.time, session.captures, details, release);
  }

  selectMode(mode: InputMode): void {
    if (!this.canChangeMode) return;
    this.mode = mode;
    this.permissions = this.sensors.capabilities();
    this.changed();
  }

  startSensors(): void {
    if (this.sensorsActive || this.session?.full) return;
    const session = this.ensureSession();
    session.sensorMode = this.mode;
    this.sensorStartMs = this.env.now();
    this.orientationStartIndex = session.orientation.rows.length;
    this.lastReceived = {};
    this.silent.clear();
    this.sensorsActive = true;
    session.mark(this.time, 'sensors-start', this.mode);
    if (this.visibility === 'hidden') session.mark(this.time, 'page-hidden');

    if (this.mode === 'device') {
      this.sensors.start({
        motion: (timestamp, value, now) => {
          this.resumed('motion', now);
          session.addMotion(eventTime(timestamp, now, session.identity.sessionT0Ms), value, this.previewRunning());
          this.checkLimit();
        },
        orientation: (timestamp, value, now) => {
          this.resumed('orientation', now);
          session.addOrientation(eventTime(timestamp, now, session.identity.sessionT0Ms), value, this.previewRunning());
          this.checkLimit();
        },
        permissions: (status) => {
          this.permissions = status;
          const states = STREAMS.map((key) => status[key].state);
          if (states.every((state) => !receiving(state) && state !== 'requesting' && state !== 'idle')) {
            this.stopSensors('sensors-unavailable');
          }
          this.changed();
        },
      });
    } else {
      const stop = startSynthetic(this.mode, this.env.now, (at, now, values) => {
        const time: EventTime = {
          tMs: at - session.identity.sessionT0Ms, timeSource: 'synthetic',
          eventTimestampMs: null, callbackTMs: now - session.identity.sessionT0Ms,
        };
        session.addMotion(time, values.motion, this.previewRunning());
        session.addOrientation(time, values.orientation, this.previewRunning());
        this.checkLimit();
      });
      if (this.sensorsActive) this.stopSynthetic = stop;
      else stop();
    }
    this.changed();
  }

  stopSensors(reason = 'sensors-stop'): void {
    if (!this.sensorsActive) return;
    this.finishScroll();
    this.sensorsActive = false;
    this.sensors.stop();
    this.stopSynthetic?.();
    this.stopSynthetic = null;
    this.session?.breakSensors();
    this.session?.mark(this.time, reason, this.mode === 'device' ? this.permissions : undefined);
    this.changed();
  }

  startCamera(video: HTMLVideoElement): void {
    if (this.cameraActive || this.session?.full) return;
    const session = this.ensureSession();
    void this.camera.start(video, {
      state: (status) => this.updateCamera(status),
      frame: (now, info) => {
        session.addFrame(now, info);
        this.video.frame('real', { mediaTimeS: Number.isFinite(info.mediaTime) ? info.mediaTime : null,
          presentedFrames: Number.isFinite(info.presentedFrames) ? info.presentedFrames : null },
        now - session.identity.sessionT0Ms);
        this.checkLimit();
      },
    });
  }

  stopCamera(): void {
    if (!this.cameraActive) return;
    this.video.stop('real', 'camera-stopped');
    this.camera.stop();
    this.updateCamera({ state: 'stopped' });
  }

  private previewRunning(): boolean {
    return this.cameraStatus.state === 'playing' && !this.cameraStatus.muted;
  }

  private updateCamera(status: CameraStatus): void {
    const wasPlaying = this.previewRunning();
    this.cameraStatus = status;
    if (status.state !== 'playing' || status.muted) this.video.stop('real', 'camera-interrupted');
    if (status.state === 'playing') {
      if (status.muted) this.session?.breakCamera();
      if (this.session) this.session.lastCamera = status;
    } else this.session?.breakCamera();
    if (wasPlaying !== this.previewRunning() || status.state === 'starting') this.session?.cameraTransition();
    this.session?.mark(this.time, `camera-${status.state}`, status);
    this.changed();
  }

  private checkLimit(): void {
    if (!this.session?.full || this.warning) return;
    this.warning = `記録上限（${this.capacity.toLocaleString()}件）に達したため、計測とプレビューを停止しました。`;
    this.session.mark(this.time, 'capacity-stop');
    this.stopSensors();
    this.stopCamera();
  }

  handleVisibility(state: string): void {
    if (state === this.visibility) return;
    this.visibility = state;
    if (!this.active) return;
    if (state === 'hidden') {
      this.finishScroll();
      this.video.stop(undefined, 'page-hidden');
    }
    if (this.sensorsActive) this.orientationStartIndex = this.session?.orientation.rows.length ?? 0;
    this.session?.breakCapture();
    this.session?.mark(this.time, state === 'hidden' ? 'page-hidden' : 'page-visible');
    this.changed();
  }

  handleScreenChange(): void {
    if (this.active) this.session?.mark(this.time, 'screen-angle', this.env.screenAngle());
  }

  observeScroll(): void {
    if (!this.sensorsActive || !this.session || this.visibility === 'hidden') return;
    const now = this.time;
    if (this.lastScrollTMs === null) this.session.mark(now, 'scroll-start');
    this.lastScrollTMs = now;
  }

  checkScroll(): void {
    if (this.lastScrollTMs !== null && this.time - this.lastScrollTMs >= SCROLL_IDLE_MS) this.finishScroll();
  }

  private finishScroll(): void {
    if (this.lastScrollTMs === null) return;
    this.session?.mark(this.time, 'scroll-end', { lastScrollTMs: this.lastScrollTMs });
    this.lastScrollTMs = null;
  }

  handlePageHide(): void {
    if (this.active) this.session?.mark(this.time, 'page-interrupted');
    this.video.stop(undefined, 'page-interrupted');
    this.stopSensors();
    this.stopCamera();
  }

  private resumed(key: SensorId, now: number): void {
    this.lastReceived[key] = now;
    if (this.silent.delete(key)) this.session?.mark(this.time, `${key}-receiving-again`);
  }

  checkReception(): void {
    if (!this.sensorsActive || this.mode !== 'device' || this.visibility === 'hidden') return;
    for (const key of STREAMS) {
      if (!receiving(this.permissions[key].state) || this.silent.has(key)) continue;
      if (this.env.now() - (this.lastReceived[key] ?? this.sensorStartMs) < NO_EVENTS_MS) continue;
      this.silent.add(key);
      this.session?.[key].break();
      this.session?.mark(this.time, `${key}-no-events`);
      this.changed();
    }
  }

  receipt(key: SensorId): 'waiting' | 'receiving' | 'silent' | null {
    if (!this.sensorsActive || this.mode !== 'device' || !receiving(this.permissions[key].state)) return null;
    return this.silent.has(key) ? 'silent' : this.lastReceived[key] === undefined ? 'waiting' : 'receiving';
  }

  reset(): void {
    if (this.active) return;
    this.session = null;
    this.warning = null;
    this.permissions = this.sensors.capabilities();
    this.cameraStatus = { state: 'idle' };
    this.changed();
  }
}

export function browserLab(): Lab {
  return new Lab(browserSensorEnvironment(), new CameraPreview(navigator.mediaDevices, window.isSecureContext),
    (sessionT0Ms, initialScreenAngleDeg) => ({
      sessionT0Ms, initialScreenAngleDeg, timeOriginMs: performance.timeOrigin,
      sessionId: globalThis.crypto?.randomUUID?.() ?? `session-${Date.now()}-${Math.round(sessionT0Ms)}`,
      startUtc: new Date(performance.timeOrigin + sessionT0Ms).toISOString(),
      userAgent: navigator.userAgent, language: navigator.language,
    }));
}
