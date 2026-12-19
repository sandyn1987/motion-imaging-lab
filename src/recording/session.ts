import { finite, motionAxes, valueQuality } from '../core/samples';
import type { CameraFrame, EventTime, InputMode, MotionValue, OrientationValue, Sample } from '../core/samples';
import { Statistics } from '../core/statistics';
import { classifyInterval, GAP_MS } from '../core/time';
import { cameraRequest } from '../sources/camera';
import type { CameraStatus } from '../sources/camera';
import { SYNTHETIC_INTERVAL_MS, SYNTHETIC_VERSION } from '../sources/synthetic';
import { DISPLAY_CAPACITY, MAX_MARKERS, MAX_SAMPLES } from './limits';
import { SessionCaptures } from './media';

export type StreamId = 'motion' | 'orientation' | 'camera';
export type SensorId = Exclude<StreamId, 'camera'>;
export const csvNames = { motion: 'motion.csv', orientation: 'orientation.csv', camera: 'camera_frames.csv' } as const;
export const APP_VERSION = '0.8.0';

export interface Recordings {
  readonly motion: readonly Sample<MotionValue>[];
  readonly orientation: readonly Sample<OrientationValue>[];
  readonly camera: readonly CameraFrame[];
}

interface ReceptionGap {
  readonly fromTMs: number;
  readonly toTMs: number;
}

class DisplayBuffer<T extends { tMs: number }> {
  private values: T[] = [];
  private offset = 0;

  add(sample: T): void {
    this.values[this.offset % DISPLAY_CAPACITY] = sample;
    this.offset++;
  }

  window(start: number, end: number): T[] {
    const values: T[] = [];
    for (let i = Math.max(0, this.offset - DISPLAY_CAPACITY); i < this.offset; i++) {
      const sample = this.values[i % DISPLAY_CAPACITY];
      if (sample.tMs >= start && sample.tMs <= end) values.push(sample);
    }
    return values;
  }
}

const payloadAxes = { motion: motionAxes, orientation: (value: OrientationValue) => value.angles };

class SensorLog<T> {
  readonly rows: Sample<T>[] = [];
  readonly display = new DisplayBuffer<Sample<T>>();
  readonly stats = new Statistics();
  readonly byCamera = { alone: new Statistics(), concurrent: new Statistics() };
  private previousCamera = false;
  private boundary = false;
  private comparisonBoundary = false;
  private receptionGap: ReceptionGap | null = null;

  constructor(private readonly axes: (value: T) => readonly (number | null)[]) {}

  get lastReceptionGap(): ReceptionGap | null { return this.receptionGap; }

  add(time: EventTime, value: T, camera: boolean): Sample<T> {
    const previous = this.rows.at(-1);
    const fromTMs = previous?.callbackTMs;
    const toTMs = time.callbackTMs;
    if (fromTMs != null && toTMs !== null && toTMs - fromTMs > GAP_MS) this.receptionGap = { fromTMs, toTMs };
    const coverage = valueQuality(this.axes(value));
    const interval = classifyInterval(previous?.tMs, time.tMs, this.boundary ||
      (previous !== undefined && previous.timeSource !== time.timeSource));
    const comparisonInterval = previous && (this.previousCamera !== camera || this.comparisonBoundary)
      ? classifyInterval(undefined, time.tMs, true)
      : interval;
    const sample: Sample<T> = {
      ...time, value, seq: this.rows.length + 1,
      quality: interval.kind === 'valid' || interval.kind === 'first' ? coverage : 'discontinuity',
    };
    this.rows.push(sample);
    this.display.add(sample);
    this.stats.add(coverage, interval);
    this.byCamera[camera ? 'concurrent' : 'alone'].add(coverage, comparisonInterval);
    this.previousCamera = camera;
    this.boundary = false;
    this.comparisonBoundary = false;
    return sample;
  }

  break(): void {
    this.boundary = true;
  }

  cameraTransition(): void {
    this.comparisonBoundary = true;
  }
}

export interface SessionIdentity {
  sessionId: string;
  sessionT0Ms: number;
  timeOriginMs: number;
  startUtc: string;
  userAgent: string;
  language: string;
  initialScreenAngleDeg: number | null;
}
export interface Marker { tMs: number; kind: string; detail?: unknown }

function frameExtras(seq: number, t0: number, info: VideoFrameCallbackMetadata) {
  const relative = (raw: unknown) => {
    const number = finite(raw);
    return number === null ? null : number - t0;
  };
  return {
    seq, presentationTMs: relative(info.presentationTime), expectedDisplayTMs: relative(info.expectedDisplayTime),
    captureTMs: relative(info.captureTime), receiveTMs: relative(info.receiveTime),
    processingDurationS: finite(info.processingDuration), rtpTimestamp: finite(info.rtpTimestamp),
  };
}

export class Session {
  vioLive: { id: string; row: import('../estimation/vio').VioRow | null } | null = null;
  readonly captures = new SessionCaptures();
  readonly artifacts = new Map<string, string>();
  readonly artifactSources = new Map<string, () => string | undefined>();
  readonly motion = new SensorLog(payloadAxes.motion);
  readonly orientation = new SensorLog(payloadAxes.orientation);
  readonly camera: CameraFrame[] = [];
  readonly cameraStats = new Statistics();
  readonly markers: Marker[] = [];
  private markerOverflow = 0;
  private cameraBoundary = false;
  private readonly presented = { compared: 0, skipped: 0, repeated: 0 };
  private readonly cameraExtras: ReturnType<typeof frameExtras>[] = [];
  private validOrientation: Sample<OrientationValue> | undefined;
  sensorMode: InputMode | null = null;
  lastCamera: Extract<CameraStatus, { state: 'playing' }> | null = null;
  lastTime = 0;

  constructor(readonly identity: SessionIdentity, private readonly limit = MAX_SAMPLES) {}

  get total(): number { return this.motion.rows.length + this.orientation.rows.length + this.camera.length; }
  get full(): boolean { return this.total >= this.limit; }
  get recordings(): Recordings { return { motion: this.motion.rows, orientation: this.orientation.rows, camera: this.camera }; }
  get lastValidOrientation(): Sample<OrientationValue> | undefined { return this.validOrientation; }
  get presentationDiagnostics() { return { ...this.presented }; }

  addMotion(time: EventTime, value: MotionValue, camera: boolean): void {
    if (this.full) return;
    this.motion.add(time, value, camera);
    this.lastTime = Math.max(this.lastTime, time.tMs);
  }

  addOrientation(time: EventTime, value: OrientationValue, camera: boolean): void {
    if (this.full) return;
    const sample = this.orientation.add(time, value, camera);
    if (sample.value.qWorldFromDevice !== null && sample.timeSource !== 'video-media') this.validOrientation = sample;
    this.lastTime = Math.max(this.lastTime, time.tMs);
  }

  addFrame(callbackMs: number, info: VideoFrameCallbackMetadata): void {
    if (this.full) return;
    const tMs = finite(callbackMs - this.identity.sessionT0Ms);
    if (tMs === null || tMs < 0) return;
    const frame: CameraFrame = {
      seq: this.camera.length + 1, tMs, mediaTimeS: finite(info.mediaTime), presentedFrames: finite(info.presentedFrames),
      widthPx: finite(info.width), heightPx: finite(info.height),
    };
    const previous = this.camera.at(-1);
    const interval = classifyInterval(previous?.tMs, tMs, this.cameraBoundary);
    if (!this.cameraBoundary && previous && tMs > previous.tMs && previous.presentedFrames !== null && frame.presentedFrames !== null &&
      Number.isSafeInteger(previous.presentedFrames) && Number.isSafeInteger(frame.presentedFrames) && frame.presentedFrames >= previous.presentedFrames) {
      const delta = frame.presentedFrames - previous.presentedFrames;
      this.presented.compared++;
      if (delta === 0) this.presented.repeated++;
      else this.presented.skipped += delta - 1;
    }
    this.camera.push(frame);
    this.cameraExtras.push(frameExtras(frame.seq, this.identity.sessionT0Ms, info));
    this.cameraStats.add(valueQuality([frame.mediaTimeS, frame.presentedFrames, frame.widthPx, frame.heightPx]), interval);
    this.cameraBoundary = false;
    this.lastTime = Math.max(this.lastTime, tMs);
  }

  mark(tMs: number, kind: string, detail?: unknown): void {
    if (this.markers.length < MAX_MARKERS) this.markers.push({ tMs, kind, detail });
    else if (kind === 'capacity-stop') {
      this.markers[MAX_MARKERS - 1] = { tMs, kind, detail };
      this.markerOverflow++;
    } else this.markerOverflow++;
  }

  breakSensors(): void { this.motion.break(); this.orientation.break(); }
  breakCapture(): void { this.breakSensors(); this.breakCamera(); }
  breakCamera(): void { this.cameraBoundary = this.camera.length > 0; }
  cameraTransition(): void {
    this.motion.cameraTransition();
    this.orientation.cameraTransition();
  }

  diagnostics() {
    return {
      motion: this.motion.stats.snapshot(), orientation: this.orientation.stats.snapshot(), camera: this.cameraStats.snapshot(),
    };
  }

  comparison() {
    return {
      alone: { motion: this.motion.byCamera.alone.snapshot(), orientation: this.orientation.byCamera.alone.snapshot() },
      concurrent: { motion: this.motion.byCamera.concurrent.snapshot(), orientation: this.orientation.byCamera.concurrent.snapshot() },
    };
  }

  metadata() {
    const recordings = this.recordings;
    const timeSources = (samples: readonly EventTime[]) => [...new Set(samples.map((sample) => sample.timeSource))];
    return {
      schemaVersion: 1, appVersion: APP_VERSION,
      ...this.identity,
      inputKind: this.sensorMode === 'device' ? 'browser-api' : this.sensorMode ? 'synthetic' : null,
      sensorMode: this.sensorMode,
      synthetic: this.sensorMode === 'sine' || this.sensorMode === 'still'
        ? { version: SYNTHETIC_VERSION, intervalMs: SYNTHETIC_INTERVAL_MS, initialPhaseRad: 0 } : null,
      units: { time: 'ms', frameMediaTime: 's', gyroApi: 'deg/s', gyroSI: 'rad/s', acceleration: 'm/s²', orientation: 'deg' },
      frames: {
        device: '+X screen right, +Y screen up, +Z toward viewer; standard portrait',
        world: 'browser horizontal reference, +Z up; geographic north not guaranteed',
        orientation: 'qWorldFromDevice [x,y,z,w]; active intrinsic Z-X′-Y″; screen angle stored separately',
      },
      timeSources: {
        motion: timeSources(recordings.motion), orientation: timeSources(recordings.orientation),
        camera: recordings.camera.length ? ['callback-monotonic'] : [],
      },
      manifest: Object.fromEntries(Object.entries(csvNames).map(([key, name]) => [name, {
        count: recordings[key as StreamId].length,
        present: key !== 'camera' || recordings.camera.length > 0,
      }])),
      gapThresholdMs: GAP_MS,
      lastReceptionGaps: { motion: this.motion.lastReceptionGap, orientation: this.orientation.lastReceptionGap },
      diagnostics: this.diagnostics(), comparison: this.comparison(),
      markers: this.markers, markerOverflow: this.markerOverflow, capacityReached: this.full,
      camera: {
        request: cameraRequest,
        lastStatus: this.lastCamera,
        frameExtras: this.cameraExtras,
        presentation: this.presentationDiagnostics,
        clock: 't_ms and *TMs are relative to sessionT0Ms; media_time_s uses the media clock',
      },
    };
  }
}

export function importedStatistics(recordings: Recordings) {
  function measure<T>(rows: readonly Sample<T>[], axes: (value: T) => readonly (number | null)[]) {
    const stats = new Statistics();
    let previous: Sample<T> | undefined;
    for (const row of rows) {
      const change = previous !== undefined && previous.timeSource !== row.timeSource;
      const observed = classifyInterval(previous?.tMs, row.tMs, change);
      const interval = row.quality === 'discontinuity' && (observed.kind === 'valid' || observed.kind === 'first')
        ? classifyInterval(previous?.tMs, row.tMs, true)
        : observed;
      stats.add(valueQuality(axes(row.value)), interval);
      previous = row;
    }
    return stats.snapshot();
  }

  let previous: CameraFrame | undefined;
  const camera = new Statistics();
  for (const frame of recordings.camera) {
    const mediaReset = previous?.mediaTimeS != null && frame.mediaTimeS !== null && frame.mediaTimeS < previous.mediaTimeS;
    camera.add(valueQuality([frame.mediaTimeS, frame.presentedFrames, frame.widthPx, frame.heightPx]),
      classifyInterval(previous?.tMs, frame.tMs, mediaReset));
    previous = frame;
  }
  return { motion: measure(recordings.motion, payloadAxes.motion), orientation: measure(recordings.orientation, payloadAxes.orientation), camera: camera.snapshot() };
}
