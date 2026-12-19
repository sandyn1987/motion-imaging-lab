import type { Axes } from '../core/samples';
import { PoseMatcher, sensorInterval, supportedSensorClock } from '../core/sensorAlignment';
import { GAP_MS } from '../core/time';
import { rotateAxes } from '../processors/signal';
import type { Recordings } from '../recording/session';

export type Vec3 = readonly [number, number, number];
export const inertialSettings = {
  biasWindowMs: 2_000,
  stillWindowMs: 250,
  maxStillAccel: 0.2,
  maxStillGyro: 0.1,
} as const;

const zero: Vec3 = [0, 0, 0];
const valid = (axes: Axes): axes is Vec3 => axes.every((value) => value !== null && Number.isFinite(value));

export interface InertialState {
  readonly segment: number;
  readonly velocityMps: Vec3;
  readonly positionM: Vec3;
}

export interface InertialRow {
  readonly seq: number;
  readonly tMs: number;
  readonly timeSource: Recordings['motion'][number]['timeSource'];
  readonly baseline: InertialState | null;
  readonly corrected: InertialState | null;
  readonly zupt: InertialState | null;
  readonly biasDevice: Vec3 | null;
  readonly orientation?: ReturnType<PoseMatcher['match']>['q'];
  readonly status: 'missing-motion' | 'missing-pose' | 'missing-gyro' | 'calibrating' | 'moving' | 'stationary';
}

class Integration {
  private segment = 0;
  private previous: Vec3 | null = null;
  private state: InertialState | null = null;

  break(): void {
    this.previous = null;
    this.state = null;
  }

  step(accel: Vec3, dt: number | null, stopVelocity = false): InertialState | null {
    const before = this.state;
    const previous = this.previous;
    this.previous = accel;
    if (dt === null || previous === null || before === null) {
      this.state = { segment: ++this.segment, positionM: zero, velocityMps: zero };
      return this.state;
    }
    const velocity = (axis: 0 | 1 | 2) => before.velocityMps[axis] + (previous[axis] + accel[axis]) * dt / 2;
    const estimate: Vec3 = [velocity(0), velocity(1), velocity(2)];
    const velocityMps = stopVelocity ? zero : estimate;
    const position = (axis: 0 | 1 | 2) => before.positionM[axis] +
      (before.velocityMps[axis] + velocityMps[axis]) * dt / 2;
    const positionM: Vec3 = [position(0), position(1), position(2)];
    if (!valid(estimate) || !valid(positionM)) {
      this.break();
      return null;
    }
    this.state = { segment: before.segment, positionM, velocityMps };
    return this.state;
  }
}

/** Live arrays can grow. Each motion sample is evaluated once, using the same causal pose match as replay. */
export class InertialRun {
  readonly rows: InertialRow[] = [];
  private readonly matcher: PoseMatcher;
  private readonly baseline = new Integration();
  private readonly corrected = new Integration();
  private readonly zupt = new Integration();
  private poseSegment: number | null = null;
  private quietSince: number | null = null;
  private bias: Vec3 | null = null;
  private biasMean: Vec3 = zero;
  private biasDurationMs = 0;
  private previousBiasSample: Vec3 | null = null;

  constructor(
    private readonly recordings: Pick<Recordings, 'motion' | 'orientation'>,
      private readonly motionStart = 0, orientationStart = 0, private readonly maxStepMs = GAP_MS,
  ) {
    this.matcher = new PoseMatcher(orientationStart);
  }

  private clearQuiet(): void {
    this.quietSince = null;
    this.biasMean = zero;
    this.biasDurationMs = 0;
    this.previousBiasSample = null;
  }

  private breakWorld(): void {
    this.clearQuiet();
    this.bias = null;
    this.corrected.break();
    this.zupt.break();
  }

  advance(limit: number): boolean {
    const end = Math.min(this.recordings.motion.length, this.motionStart + this.rows.length + limit);
    for (let index = this.motionStart + this.rows.length; index < end; index++) {
      const point = this.recordings.motion[index];
      const previous = index > this.motionStart ? this.recordings.motion[index - 1] : undefined;
      const interval = sensorInterval(previous, point);
      const usable = supportedSensorClock(point) && Number.isFinite(point.tMs);
      const dt = interval.kind === 'valid' && interval.dtMs <= this.maxStepMs && usable && previous && supportedSensorClock(previous) ?
        interval.dtMs / 1000 : null;
      const pose = this.matcher.match(this.recordings.orientation, point, dt === null && interval.kind !== 'first');
      if (dt === null || this.poseSegment !== pose.segment) this.breakWorld();
      this.poseSegment = pose.segment;

      const { accel, gyroRadS } = point.value;
      const origin = { seq: point.seq, tMs: point.tMs, timeSource: point.timeSource };
      if (!usable || !valid(accel)) {
        this.baseline.break();
        this.breakWorld();
        this.rows.push({ ...origin, baseline: null, corrected: null, zupt: null, biasDevice: null, status: 'missing-motion' });
        continue;
      }
      const baseline = this.baseline.step(accel, dt);
      const unavailable = !pose.q ? 'missing-pose' : !valid(gyroRadS) ? 'missing-gyro' : null;
      if (unavailable) {
        this.breakWorld();
        this.rows.push({ ...origin, baseline, corrected: null, zupt: null, biasDevice: null, status: unavailable });
        continue;
      }

      const correctedDevice = (axis: 0 | 1 | 2) => accel[axis] - (this.bias?.[axis] ?? 0);
      const device: Vec3 = [correctedDevice(0), correctedDevice(1), correctedDevice(2)];
      const gyro = gyroRadS as Vec3;
      const quiet = Math.hypot(...device) <= inertialSettings.maxStillAccel && Math.hypot(...gyro) <= inertialSettings.maxStillGyro;
      if (!quiet) this.clearQuiet();
      else this.quietSince ??= point.tMs;

      if (!this.bias && quiet) {
        const previousAccel = this.previousBiasSample;
        this.previousBiasSample = accel;
        if (previousAccel && dt !== null) {
          const weight = (dt * 1000) / (this.biasDurationMs + dt * 1000);
          const blend = (axis: 0 | 1 | 2) => this.biasMean[axis] +
            ((previousAccel[axis] + accel[axis]) / 2 - this.biasMean[axis]) * weight;
          this.biasMean = [blend(0), blend(1), blend(2)];
          this.biasDurationMs += dt * 1000;
        }
        if (this.quietSince !== null && point.tMs - this.quietSince >= inertialSettings.biasWindowMs) this.bias = this.biasMean;
      }

      const world = this.bias ? rotateAxes([correctedDevice(0), correctedDevice(1), correctedDevice(2)], pose.q) : null;
      if (world && !valid(world)) this.breakWorld();
      const stationary = this.quietSince !== null && point.tMs - this.quietSince >= inertialSettings.stillWindowMs;
      this.rows.push({
        ...origin, baseline, biasDevice: this.bias, orientation: pose.q,
        corrected: world && valid(world) ? this.corrected.step(world, dt) : null,
        zupt: world && valid(world) ? this.zupt.step(world, dt, stationary) : null,
        status: !this.bias ? 'calibrating' : stationary ? 'stationary' : 'moving',
      });
    }
    return this.motionStart + this.rows.length < this.recordings.motion.length;
  }
}
