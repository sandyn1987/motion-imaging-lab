import { Quaternion, Vector3 } from 'three';
import { toRadians } from '../core/samples';
import type { OrientationValue, Quat, Sample } from '../core/samples';
import { qThreeFromDevice } from '../visualization/pose';

export type Vec3 = readonly [number, number, number];
export type RotationMode = 'manual' | 'sensor' | 'vio';
export interface MoveInput { right: number; forward: number; up: number }
export interface OrientationObservation {
  readonly sessionId: string;
  readonly sample: Sample<OrientationValue>;
  readonly held: boolean;
}

const up = new Vector3(0, 1, 0);
const screenNormal = new Vector3(0, 0, 1);
const maxPitch = Math.PI * 0.48;
const moveSpeed = 1.5;
const initialForward = new Vector3(0, 0, -1);
/** The camera pose is in Three world, with -Z forward in camera-local coordinates. */
export class CameraController {
  readonly position: Vector3;
  readonly rotation: Quaternion;
  private readonly heading = initialForward.clone();
  private readonly scratch = new Vector3();
  private readonly baseFromSensor = new Quaternion();
  private readonly sensor = new Quaternion();
  private readonly screen = new Quaternion();
  private observation: OrientationObservation | null = null;
  private fusedReference: { origin: string; seq: number } | null = null;
  mode: RotationMode = 'manual';

  constructor(private readonly home: { positionM: Vec3; rotation: Quat }) {
    this.position = new Vector3(...home.positionM);
    this.rotation = new Quaternion(...home.rotation).normalize();
    this.resetRotation();
  }

  setMode(mode: RotationMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.observation = null;
    this.fusedReference = null;
  }

  resetPosition(): void { this.position.set(...this.home.positionM); }

  resetRotation(): void {
    this.rotation.set(...this.home.rotation).normalize();
    this.heading.copy(initialForward);
    this.updateHeading();
    this.observation = null;
    this.fusedReference = null;
  }

  private updateHeading(): void {
    this.scratch.copy(initialForward).applyQuaternion(this.rotation).setY(0);
    if (this.scratch.lengthSq() > 1e-6) this.heading.copy(this.scratch.normalize());
  }

  observe(next: OrientationObservation | null): boolean {
    const q = next?.sample.value.qWorldFromDevice;
    if (this.mode !== 'sensor' || !next || next.held || !q) return false;
    const last = this.observation;
    if (last?.sessionId === next.sessionId && last.sample.seq === next.sample.seq) return false;

    const { screenAngleDeg, absolute } = next.sample.value;
    this.sensor.set(...qThreeFromDevice(q));
    if (!Number.isFinite(this.sensor.lengthSq()) || this.sensor.lengthSq() === 0) return false;
    this.sensor.normalize();
    this.screen.setFromAxisAngle(screenNormal, toRadians(-(screenAngleDeg ?? 0)));
    this.sensor.multiply(this.screen);

    if (!last || last.sessionId !== next.sessionId || last.sample.value.absolute !== absolute ||
      last.sample.value.screenAngleDeg !== screenAngleDeg) {
      // Map the new input reference to the current camera view without a jump.
      this.baseFromSensor.copy(this.sensor).invert().premultiply(this.rotation);
      this.observation = next;
      return false;
    }

    this.observation = next;
    this.sensor.premultiply(this.baseFromSensor).normalize();
    if (this.rotation.equals(this.sensor)) return false;
    this.rotation.copy(this.sensor);
    return true;
  }

  observeVio(next: { origin: string; seq: number; q: Quat } | null): boolean {
    if (this.mode !== 'vio') return false;
    if (!next || !next.q.every(Number.isFinite)) { this.fusedReference = null; return false; }
    const previous = this.fusedReference;
    if (previous?.origin === next.origin && previous.seq === next.seq) return false;
    this.sensor.set(...qThreeFromDevice(next.q)).normalize();
    this.fusedReference = { origin: next.origin, seq: next.seq };
    if (previous?.origin !== next.origin) {
      this.baseFromSensor.copy(this.sensor).invert().premultiply(this.rotation);
      return false;
    }
    this.rotation.copy(this.sensor.premultiply(this.baseFromSensor).normalize());
    this.updateHeading();
    return true;
  }

  look(yaw: number, pitch: number): boolean {
    if (this.mode !== 'manual' || (!yaw && !pitch)) return false;
    this.scratch.copy(initialForward).applyQuaternion(this.rotation);
    const currentPitch = Math.asin(Math.max(-1, Math.min(1, this.scratch.y)));
    const nextPitch = Math.min(maxPitch, Math.max(-maxPitch, currentPitch + pitch));
    const currentYaw = Math.atan2(-this.scratch.x, -this.scratch.z);
    this.sensor.setFromAxisAngle(up, currentYaw + yaw);
    this.screen.setFromAxisAngle(this.scratch.set(1, 0, 0), nextPitch);
    this.rotation.copy(this.sensor).multiply(this.screen);
    return true;
  }

  move({ right, forward, up: rise }: MoveInput, dtS: number): boolean {
    if (!Number.isFinite(dtS) || dtS <= 0 || dtS > 0.1 || (!right && !forward && !rise)) return false;
    this.updateHeading();
    const scale = moveSpeed * dtS / Math.max(1, Math.hypot(right, forward, rise));
    const nextHeight = this.position.y + rise * scale;
    this.position.x += (this.heading.x * forward - this.heading.z * right) * scale;
    this.position.z += (this.heading.z * forward + this.heading.x * right) * scale;
    this.position.y = Math.max(0.2, nextHeight);
    return true;
  }

  get snapshot() {
    const positionM: Vec3 = this.position.toArray();
    const qThreeWorldFromCamera: Quat = this.rotation.toArray();
    return { positionM, qThreeWorldFromCamera, mode: this.mode, observation: this.observation };
  }
}
