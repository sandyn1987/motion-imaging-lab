import { Matrix4, Quaternion, Vector3 } from 'three';
import type { Quat } from '../core/samples';
import type { EstimateIssue, EstimateReading, EstimatorId, MotionEstimate } from '../estimation/motionEstimator';
import { imuMaxAgeMs, markerMaxAgeMs } from '../estimation/motionEstimator';
import { vioSettings } from '../estimation/vio';
import { qThreeFromWorld } from '../visualization/pose';

export type LocalMode = 'off' | 'always' | 'button';
export type LocalProfile = 'precision' | 'experience';
export type LocalState = 'off' | 'manual' | 'paused' | 'initializing' | 'active' | 'lost';
export interface HybridSettings {
  readonly estimator: EstimatorId;
  readonly mode: LocalMode;
  readonly profile: LocalProfile;
  readonly gain: number;
  readonly radiusM: number;
}

export const hybridDefaults: HybridSettings = { estimator: 'imu', mode: 'off', profile: 'precision', gain: 1, radiusM: 0.6 };
export const experienceTimeConstantS = 0.2;
const fromWorld = new Quaternion(...qThreeFromWorld);
const opticalToVirtual = new Quaternion(1, 0, 0, 0);
const finite = ({ x, y, z }: Vector3) => Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z);

function sameOrigin(a: MotionEstimate, b: MotionEstimate): boolean {
  return a.source === b.source && a.sessionId === b.sessionId && a.originId === b.originId && a.frame === b.frame;
}

/** Keeps estimator coordinates and the applied position separate. Camera rotation is an independent input. */
export class HybridPosition {
  private base: Vector3;
  private readonly rawDelta = new Vector3();
  private readonly applied = new Vector3();
  private readonly target = new Vector3();
  private readonly nextApplied = new Vector3();
  private readonly nextPosition = new Vector3();
  private anchor: MotionEstimate | null = null;
  private previous: MotionEstimate | null = null;
  private frameToThree = new Quaternion();
  private buttonRunning = false;
  private manual = false;
  private suspended = false;
  private recovered = false;
  settings: HybridSettings = hybridDefaults;
  generation = 0;
  state: LocalState = 'off';
  issue: EstimateIssue | null = null;
  observation: MotionEstimate | null = null;

  constructor(private readonly position: Vector3) {
    this.base = position.clone();
  }

  get requested(): boolean {
    return !this.manual && !this.suspended && (this.settings.mode === 'always' || this.settings.mode === 'button' && this.buttonRunning);
  }

  configure(settings: HybridSettings): void {
    if (settings.mode !== this.settings.mode) this.buttonRunning = false;
    this.settings = settings;
    this.reinitialize();
  }

  toggle(): void {
    if (this.settings.mode !== 'button') return;
    this.buttonRunning = !this.buttonRunning;
    this.reinitialize();
  }

  setManual(active: boolean): void {
    if (this.manual === active) return;
    this.manual = active;
    if (active) this.buttonRunning = false;
    this.reinitialize();
  }

  setSuspended(suspended: boolean): void {
    if (this.suspended === suspended) return;
    this.suspended = suspended;
    if (suspended) this.buttonRunning = false;
    this.reinitialize();
  }

  reinitialize(): void {
    this.rebase();
    this.recovered = false;
    this.generation++;
    this.observation = null;
    this.issue = null;
    this.state = this.settings.mode === 'off' ? 'off' : this.manual ? 'manual' : this.requested ? 'initializing' : 'paused';
  }

  manualPositionChanged(): void { this.base.copy(this.position); }

  private rebase(): void {
    this.base.copy(this.position);
    this.rawDelta.set(0, 0, 0);
    this.applied.set(0, 0, 0);
    this.anchor = null;
    this.previous = null;
  }

  private hold(issue: EstimateIssue | null, initializing: boolean): false {
    const lost = this.recovered || !initializing;
    if (this.anchor) this.rebase();
    this.state = lost ? 'lost' : 'initializing';
    this.issue = issue;
    return false;
  }

  private align(sample: MotionEstimate, cameraRotation: Quaternion): boolean {
    if (sample.frame === 'world') {
      this.frameToThree.copy(fromWorld);
      return true;
    }
    const r = sample.rotationMarkerFromCamera;
    if (!r || r.length !== 9 || !r.every(Number.isFinite)) return false;
    const matrix = new Matrix4().set(r[0], r[1], r[2], 0, r[3], r[4], r[5], 0, r[6], r[7], r[8], 0, 0, 0, 0, 1);
    this.frameToThree.setFromRotationMatrix(matrix).normalize().invert().premultiply(opticalToVirtual).premultiply(cameraRotation);
    return Number.isFinite(this.frameToThree.lengthSq());
  }

  step(reading: EstimateReading, cameraRotation: Quaternion, dtS: number): boolean {
    if (!this.requested) return false;
    const sample = reading.sample;
    this.observation = sample;
    if (reading.issue || !sample) return this.hold(reading.issue, reading.issue !== 'stale-sample');
    if (sample.source !== this.settings.estimator || sample.scale !== 'metric') return this.hold('scale-unknown', false);
    if (sample.quality === 'initializing') return this.hold(null, true);
    if (sample.quality !== 'valid' || !Number.isFinite(sample.tMs) || !sample.positionM?.every(Number.isFinite)) {
      return this.hold('bad-sample', false);
    }
    const limit = sample.source === 'imu' ? imuMaxAgeMs : sample.source === 'vio' ? vioSettings.maxVisualGapMs : markerMaxAgeMs;
    const previous = this.previous;
    if (!this.anchor || !sameOrigin(this.anchor, sample) ||
      (previous && sample.seq !== previous.seq && (sample.tMs <= previous.tMs || sample.tMs - previous.tMs > limit))) {
      this.rebase();
      if (!this.align(sample, cameraRotation)) return this.hold('invalid-alignment', false);
      this.anchor = sample;
    }
    this.previous = sample;
    this.recovered = true;
    this.state = 'active';
    this.issue = null;

    const origin = this.anchor.positionM!;
    const raw = sample.positionM;
    this.rawDelta.set(raw[0] - origin[0], raw[1] - origin[1], raw[2] - origin[2]).applyQuaternion(this.frameToThree);
    if (!finite(this.rawDelta)) return this.hold('bad-sample', false);
    this.nextApplied.copy(this.rawDelta);
    if (this.settings.profile === 'experience') {
      this.target.copy(this.rawDelta).multiplyScalar(this.settings.gain).clampLength(0, this.settings.radiusM);
      const alpha = dtS > 0 && dtS <= 0.1 ? -Math.expm1(-dtS / experienceTimeConstantS) : 0;
      this.nextApplied.copy(this.applied).lerp(this.target, alpha);
    }
    this.nextPosition.copy(this.base).add(this.nextApplied);
    if (!finite(this.nextPosition)) return this.hold('bad-sample', false);
    this.applied.copy(this.nextApplied);
    const changed = !this.position.equals(this.nextPosition);
    this.position.copy(this.nextPosition);
    return changed;
  }

  get snapshot() {
    const qThreeFromEstimate: Quat | null = this.anchor ? this.frameToThree.toArray() : null;
    return {
      settings: this.settings, state: this.state, issue: this.issue, buttonRunning: this.buttonRunning,
      requested: this.requested, basePositionM: this.base.toArray(), cameraPositionM: this.position.toArray(),
      estimatedDeltaM: this.anchor ? this.rawDelta.toArray() : null, appliedDeltaM: this.applied.toArray(),
      qThreeFromEstimate, anchor: this.anchor ? { sessionId: this.anchor.sessionId, originId: this.anchor.originId, seq: this.anchor.seq } : null,
      observation: this.observation,
    };
  }
}
