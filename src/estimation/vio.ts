import { multiplyQuaternion } from '../core/samples';
import type { Quat, TimeSource } from '../core/samples';
import type { Recordings } from '../recording/session';
import type { GyroAlignment } from '../vision/gyroAlignment';
import type { FlowFrame, FlowObservation } from '../vision/flowTypes';
import { add, apply, compose, cross, dot, rotationMatrix, rotationVector, scale, transpose, zero } from '../vision/voMath';
import type { Rotation } from '../vision/voMath';
import { InertialRun } from './inertial';
import type { Vec3 } from './inertial';

export const vioSettings = {
  maxImuGapMs: 85, maxVisualGapMs: 950, maxLiveAgeMs: 1_000, minInliers: 16, maxReprojectionPx: 3,
  scaleMinSamples: 9, scaleWindow: 24, minSpanMs: 1_500, minExcitationMps: 0.18, minBaselineM: 0.15,
  accelerationNoiseMps2: 0.55, visualFloorM: 0.035, initialVelocitySigmaMps: 0.25,
  stationaryVelocitySigmaMps: 0.04, innovationLimit: 16.3, attitudeGain: 0.18, maxAttitudeResidualDeg: 18,
  maxRelativeScaleSigma: 0.25, minScale: 0.005, maxScale: 5, maxLeverArmM: 0.4, maxTimingHoldoutRmsDeg: 3,
  maxPositionSigmaM: 0.35,
} as const;

export interface LeverArm {
  /** IMU center to camera center, expressed in device axes. */
  readonly deviceM: Vec3;
  readonly sigmaM: number;
}

export type VioObservation = Pick<FlowObservation, 'frame' | 'status' | 'processingMs'> & {
  deliveryLagMs?: number;
  location: (Omit<NonNullable<FlowObservation['location']>, 'rotationMapFromCamera' | 'directionFromPrevious'> &
    { rotationMapFromCamera: Rotation | null }) | null;
};

export type VioStatus = 'no-alignment' | 'no-clock-match' | 'no-visual-pose' | 'no-imu-init' |
  'scale-unobservable' | 'lever-arm-unknown' | 'sync-rejected' | 'innovation-rejected' | 'uncertain-position' | 'valid';

export interface MetricScale {
  metersPerUnit: number;
  sigmaMPerUnit: number;
  holdoutRmsM: number;
  samples: number;
  excitationMps: number;
}

export interface VioRow {
  frame: FlowFrame;
  tMs: number | null;
  timingClock: TimeSource | null;
  imuSegment: number | null;
  voSegment: number | null;
  origin: number | null;
  status: VioStatus;
  imuPositionM: Vec3 | null;
  visualPositionUnits: Vec3 | null;
  scaledPositionM: Vec3 | null;
  positionM: Vec3 | null;
  velocityMps: Vec3 | null;
  positionSigmaM: Vec3 | null;
  orientationWorldFromDevice: Quat | null;
  metric: MetricScale | null;
  attitudeResidualDeg: number | null;
  innovation: number | null;
  imageProcessingMs: number;
  fusionProcessingMs: number;
  deliveryLagMs: number | null;
}

const sub = (a: Vec3, b: Vec3): Vec3 => add(a, scale(b, -1));
const norm = (v: Vec3) => Math.hypot(...v);
type ScalePoint = { tMs: number; cameraUnits: Vec3; imuCameraM: Vec3; velocityMps: Vec3 };

export function estimateMetricScale(points: readonly ScalePoint[], leverSigmaM: number): MetricScale | null {
  if (points.length < vioSettings.scaleMinSamples) return null;
  const first = points[0];
  if (points[points.length - 1].tMs - first.tMs < vioSettings.minSpanMs) return null;
  const excitationMps = Math.max(...points.map(({ velocityMps }) => norm(sub(velocityMps, first.velocityMps))));
  if (excitationMps < vioSettings.minExcitationMps) return null;
  const relative = points.slice(1).map((point) => ({
    camera: sub(point.cameraUnits, first.cameraUnits), imu: sub(point.imuCameraM, first.imuCameraM),
  }));
  const stop = Math.floor(relative.length * 2 / 3);
  const training = relative.slice(0, stop), holdout = relative.slice(stop);
  const baselineM = Math.max(...training.map(({ imu }) => norm(imu)));
  const holdoutBaselineM = Math.max(...holdout.map(({ imu }) => norm(imu)));
  if (baselineM < vioSettings.minBaselineM || holdoutBaselineM < vioSettings.minBaselineM) return null;
  const energy = training.reduce((sum, { camera }) => sum + dot(camera, camera), 0);
  if (energy < 1e-8) return null;
  const metersPerUnit = training.reduce((sum, { camera, imu }) => sum + dot(camera, imu), 0) / energy;
  if (metersPerUnit < vioSettings.minScale || metersPerUnit > vioSettings.maxScale || !Number.isFinite(metersPerUnit)) return null;
  const residual = ({ camera, imu }: (typeof relative)[number]) => norm(sub(scale(camera, metersPerUnit), imu)) ** 2;
  const holdoutRmsM = Math.sqrt(holdout.reduce((sum, sample) => sum + residual(sample), 0) / holdout.length);
  const trainingRmsM = Math.sqrt(training.reduce((sum, sample) => sum + residual(sample), 0) / training.length);
  const rms = Math.max(holdoutRmsM, trainingRmsM, 0.02, 2 * leverSigmaM);
  const typicalBaseline = Math.sqrt(energy / training.length);
  // Adjacent trajectory observations are correlated. Do not shrink uncertainty by sqrt(N).
  const sigmaMPerUnit = rms / typicalBaseline;
  if (sigmaMPerUnit / metersPerUnit > vioSettings.maxRelativeScaleSigma ||
    holdoutRmsM > Math.max(0.035, holdoutBaselineM * 0.22)) return null;
  return { metersPerUnit, sigmaMPerUnit, holdoutRmsM, samples: points.length, excitationMps };
}

const axes = [0, 1, 2] as const;
const vector = (f: (axis: 0 | 1 | 2) => number): Vec3 => [f(0), f(1), f(2)];
const unitQ: Quat = [0, 0, 0, 1];
const conjugate = ([x, y, z, w]: Quat): Quat => [-x, -y, -z, w];

function slerp(a: Quat, b: Quat, t: number): Quat {
  const cosine = a.reduce((sum, x, index) => sum + x * b[index], 0);
  const sign = cosine < 0 ? -1 : 1;
  const angle = Math.acos(Math.min(1, Math.abs(cosine)));
  const divisor = Math.sin(angle);
  const u = divisor < 1e-7 ? 1 - t : Math.sin((1 - t) * angle) / divisor;
  const v = sign * (divisor < 1e-7 ? t : Math.sin(t * angle) / divisor);
  const q = a.map((x, index) => u * x + v * b[index]);
  const magnitude = Math.hypot(...q);
  return [q[0] / magnitude, q[1] / magnitude, q[2] / magnitude, q[3] / magnitude];
}

/** Valid rotations only. Use the largest quaternion component for stability around 180 degrees. */
function quaternion(r: Rotation): Quat {
  const [a, b, c] = r;
  const parts = [1 + a[0] - b[1] - c[2], 1 - a[0] + b[1] - c[2], 1 - a[0] - b[1] + c[2], 1 + a[0] + b[1] + c[2]];
  const index = parts.indexOf(Math.max(...parts));
  const d = 2 * Math.sqrt(parts[index]);
  const values = [
    [d * d / 4, a[1] + b[0], a[2] + c[0], c[1] - b[2]],
    [a[1] + b[0], d * d / 4, b[2] + c[1], a[2] - c[0]],
    [a[2] + c[0], b[2] + c[1], d * d / 4, b[0] - a[1]],
    [c[1] - b[2], a[2] - c[0], b[0] - a[1], d * d / 4],
  ][index];
  return [values[0] / d, values[1] / d, values[2] / d, values[3] / d];
}

export function validRotation(value: unknown): value is Rotation {
  if (!Array.isArray(value) || value.length !== 3 || !value.every(validVector)) return false;
  const [a, b, c] = value as [Vec3, Vec3, Vec3];
  return [a, b, c].every((v) => Math.abs(norm(v) - 1) < 0.01) &&
    Math.abs(dot(a, b)) < 0.01 && Math.abs(dot(b, c)) < 0.01 && Math.abs(dot(a, c)) < 0.01 &&
    dot(cross(a, b), c) > 0.99;
}

export function validVector(value: unknown): value is Vec3 {
  return Array.isArray(value) && value.length === 3 && value.every((x: unknown) => typeof x === 'number' && Number.isFinite(x));
}

export function validLeverArm(lever: LeverArm | null): lever is LeverArm {
  return !!lever && validVector(lever.deviceM) && norm(lever.deviceM) <= vioSettings.maxLeverArmM &&
    Number.isFinite(lever.sigmaM) && lever.sigmaM > 0 && lever.sigmaM <= vioSettings.maxLeverArmM;
}

class AxisFilter {
  p = 0;
  v: number;
  pp: number;
  pv = 0;
  vv = vioSettings.initialVelocitySigmaMps ** 2;

  constructor(positionSigmaM: number, velocity: number) {
    this.pp = positionSigmaM ** 2;
    this.v = velocity;
  }

  predict(dt: number, residualDisplacement: number, deltaVelocity: number): void {
    this.p += this.v * dt + residualDisplacement;
    this.v += deltaVelocity;
    const q = vioSettings.accelerationNoiseMps2 ** 2;
    this.pp += 2 * dt * this.pv + dt * dt * this.vv + q * dt ** 4 / 4;
    this.pv += dt * this.vv + q * dt ** 3 / 2;
    this.vv += q * dt ** 2;
  }

  observe(value: number, noise: number, velocity = false): void {
    const a = velocity ? this.pv : this.pp;
    const b = velocity ? this.vv : this.pv;
    const variance = (velocity ? this.vv : this.pp) + noise;
    const error = value - (velocity ? this.v : this.p);
    this.p += a / variance * error;
    this.v += b / variance * error;
    this.pp = Math.max(1e-12, this.pp - a * a / variance);
    this.pv -= a * b / variance;
    this.vv = Math.max(1e-12, this.vv - b * b / variance);
  }
}

interface MatchedImu {
  tMs: number;
  segment: number;
  q: Quat;
  position: Vec3;
  velocity: Vec3;
  stationary: boolean;
}

interface Track {
  origin: number;
  voSegment: number;
  anchor: MatchedImu;
  previous: MatchedImu;
  worldFromMap: Rotation;
  anchorVisual: Vec3;
  anchorLever: Vec3;
  points: ScalePoint[];
  metric: MetricScale | null;
  filters: AxisFilter[] | null;
  correction: Quat;
  rejects: number;
}

export class VioRun {
  readonly rows: VioRow[] = [];
  private readonly inertial: InertialRun;
  private track: Track | null = null;
  private origin = 0;
  private imuIndex = 0;
  private lastFrameTMs: number | null = null;

  constructor(recordings: Pick<Recordings, 'motion' | 'orientation'>,
    readonly alignment: GyroAlignment | null, readonly leverArm: LeverArm | null, private readonly syncAccepted = true) {
    this.inertial = new InertialRun(recordings, 0, 0, vioSettings.maxImuGapMs);
  }

  private match(tMs: number, clock: TimeSource): MatchedImu | 'no-clock-match' | 'no-imu-init' {
    this.inertial.advance(Infinity);
    const rows = this.inertial.rows;
    while (this.imuIndex + 1 < rows.length && rows[this.imuIndex + 1].tMs < tMs) this.imuIndex++;
    const before = rows[this.imuIndex], after = rows[this.imuIndex + 1];
    if (!before || !after || before.tMs > tMs || after.tMs < tMs || after.tMs <= before.tMs ||
      after.tMs - before.tMs > vioSettings.maxImuGapMs || after.seq !== before.seq + 1 ||
      before.timeSource !== clock || after.timeSource !== clock) return 'no-clock-match';
    if (!before.zupt || !after.zupt || before.zupt.segment !== after.zupt.segment || !before.orientation || !after.orientation) return 'no-imu-init';
    const fraction = (tMs - before.tMs) / (after.tMs - before.tMs);
    const blend = (a: Vec3, b: Vec3) => add(a, scale(sub(b, a), fraction));
    return { tMs, segment: before.zupt.segment, q: slerp(before.orientation, after.orientation, fraction),
      position: blend(before.zupt.positionM, after.zupt.positionM), velocity: blend(before.zupt.velocityMps, after.zupt.velocityMps),
      stationary: before.status === 'stationary' && after.status === 'stationary' };
  }

  observe({ frame, location, processingMs }: VioObservation, receivedTMs: number | null = null): VioRow {
    const started = performance.now();
    const fit = this.alignment;
    const tMs = fit && frame.clock === 'frame-callback' ? frame.tMs + fit.cameraToGyroOffsetMs : null;
    const row: VioRow = {
      frame, tMs, timingClock: null, imuSegment: null, voSegment: location?.segment ?? null, origin: null,
      status: 'no-alignment', imuPositionM: null, visualPositionUnits: location?.position ?? null, scaledPositionM: null,
      positionM: null, velocityMps: null, positionSigmaM: null, orientationWorldFromDevice: null, metric: null,
      attitudeResidualDeg: null, innovation: null, imageProcessingMs: processingMs,
      fusionProcessingMs: 0, deliveryLagMs: receivedTMs === null ? null : Math.max(0, receivedTMs - frame.tMs),
    };
    if (this.lastFrameTMs !== null && (frame.tMs <= this.lastFrameTMs || frame.tMs - this.lastFrameTMs > vioSettings.maxVisualGapMs)) {
      this.track = null;
      if (frame.tMs <= this.lastFrameTMs) this.imuIndex = 0;
    }
    this.lastFrameTMs = frame.tMs;
    this.update(row, location, fit);
    row.fusionProcessingMs = performance.now() - started;
    this.rows.push(row);
    return row;
  }

  private update(row: VioRow, visual: VioObservation['location'], fit: GyroAlignment | null): void {
    if (!fit) return;
    if (!this.syncAccepted) { row.status = 'sync-rejected'; return; }
    if (row.tMs === null) { this.track = null; row.status = 'no-clock-match'; return; }
    const imu = this.match(row.tMs, fit.gyroClock);
    if (typeof imu === 'string') { this.track = null; row.status = imu; return; }
    row.timingClock = fit.gyroClock;
    row.imuSegment = imu.segment;
    row.imuPositionM = imu.position;
    if (!visual?.rotationMapFromCamera || visual.inliers < vioSettings.minInliers || visual.reprojectionPx > vioSettings.maxReprojectionPx) {
      row.status = 'no-visual-pose';
      return;
    }
    const extrinsic = fit.rotationCameraFromDevice;
    const worldFromDevice = rotationMatrix(imu.q);
    const deviceFromMap = transpose(compose(visual.rotationMapFromCamera, extrinsic));
    if (!this.track || this.track.anchor.segment !== imu.segment || this.track.voSegment !== visual.segment ||
      imu.tMs <= this.track.previous.tMs || imu.tMs - this.track.previous.tMs > vioSettings.maxVisualGapMs) {
      this.track = { origin: ++this.origin, voSegment: visual.segment, anchor: imu, previous: imu,
        worldFromMap: compose(worldFromDevice, deviceFromMap), anchorVisual: visual.position,
        anchorLever: apply(worldFromDevice, this.leverArm?.deviceM ?? zero),
        points: [], metric: null, filters: null, correction: unitQ, rejects: 0 };
    }
    const track = this.track;
    const observedRotation = compose(track.worldFromMap, compose(visual.rotationMapFromCamera, extrinsic));
    const residual = norm(rotationVector(compose(transpose(worldFromDevice), observedRotation))) * 180 / Math.PI;
    row.origin = track.origin;
    row.attitudeResidualDeg = residual;
    if (residual > vioSettings.maxAttitudeResidualDeg) {
      if (++track.rejects >= 3) this.track = null;
      row.status = 'innovation-rejected';
      return;
    }
    const leverArm = this.leverArm;
    if (!validLeverArm(leverArm)) { row.status = 'lever-arm-unknown'; return; }
    const lever = sub(apply(observedRotation, leverArm.deviceM), track.anchorLever);
    const cameraUnits = apply(track.worldFromMap, sub(visual.position, track.anchorVisual));
    const deltaImu = sub(imu.position, track.anchor.position);
    const previous = track.previous;
    track.previous = imu;
    if (!track.metric) {
      track.points.push({ tMs: imu.tMs, cameraUnits, imuCameraM: add(deltaImu, lever), velocityMps: imu.velocity });
      if (track.points.length > vioSettings.scaleWindow) track.points.shift();
      track.metric = estimateMetricScale(track.points, leverArm.sigmaM);
    }
    const metric = track.metric;
    if (!metric) { row.status = 'scale-unobservable'; return; }
    const position = sub(scale(cameraUnits, metric.metersPerUnit), lever);
    const timingSigmaS = Math.max(5, (fit.plausibleOffsetMs[1] - fit.plausibleOffsetMs[0]) / 2) / 1000;
    const sigma = Math.hypot(vioSettings.visualFloorM, 2 * leverArm.sigmaM, timingSigmaS * norm(imu.velocity),
      metric.sigmaMPerUnit * norm(cameraUnits), norm(position) * fit.rmsDeg * Math.PI / 180,
      vioSettings.visualFloorM * visual.reprojectionPx / vioSettings.maxReprojectionPx);
    const noise = sigma ** 2;
    const dt = (imu.tMs - previous.tMs) / 1000;
    if (!track.filters) {
      track.filters = axes.map((axis) => {
        const filter = new AxisFilter(sigma, imu.velocity[axis]);
        filter.p = position[axis];
        return filter;
      });
    } else {
      for (const axis of axes) {
        const filter = track.filters[axis];
        filter.predict(dt, imu.position[axis] - previous.position[axis] - previous.velocity[axis] * dt,
          imu.velocity[axis] - previous.velocity[axis]);
        if (imu.stationary) filter.observe(0, vioSettings.stationaryVelocitySigmaMps ** 2, true);
      }
    }
    const filters = track.filters;
    const innovation = filters.reduce((sum, filter, axis) => sum + (position[axis] - filter.p) ** 2 / (filter.pp + noise), 0);
    row.metric = metric;
    row.scaledPositionM = position;
    row.innovation = innovation;
    if (innovation > vioSettings.innovationLimit || !Number.isFinite(innovation)) {
      if (++track.rejects >= 3) this.track = null;
      row.status = 'innovation-rejected';
      return;
    }
    if (innovation > 0) for (const axis of axes) filters[axis].observe(position[axis], noise);
    track.rejects = 0;
    const positionSigma = vector((i) => Math.sqrt(filters[i].pp));
    row.positionSigmaM = positionSigma;
    if (!positionSigma.every((value) => Number.isFinite(value) && value <= vioSettings.maxPositionSigmaM)) {
      row.status = 'uncertain-position';
      this.track = null;
      return;
    }
    track.correction = slerp(track.correction, multiplyQuaternion(quaternion(observedRotation), conjugate(imu.q)), vioSettings.attitudeGain);
    row.positionM = vector((i) => filters[i].p);
    row.velocityMps = vector((i) => filters[i].v);
    row.orientationWorldFromDevice = multiplyQuaternion(track.correction, imu.q);
    row.status = 'valid';
  }
}
