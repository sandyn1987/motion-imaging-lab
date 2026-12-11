export const timeSources = ['event-timestamp', 'callback-monotonic', 'video-media', 'synthetic', 'replay'] as const;
export const qualityValues = ['valid', 'partial', 'missing', 'discontinuity'] as const;
export const inputModes = ['device', 'still', 'sine'] as const;
export type InputMode = typeof inputModes[number];
export type TimeSource = typeof timeSources[number];
export type Quality = typeof qualityValues[number];
export type Axes = readonly [number | null, number | null, number | null];
export type Quat = readonly [number, number, number, number];

export interface EventTime {
  readonly tMs: number;
  readonly timeSource: TimeSource;
  readonly eventTimestampMs: number | null;
  readonly callbackTMs: number | null;
}

export interface MotionValue {
  readonly gyroDegS: Axes;
  readonly gyroRadS: Axes;
  readonly accel: Axes;
  readonly accelWithGravity: Axes;
  readonly apiIntervalMs: number | null;
}

export interface OrientationValue {
  readonly angles: Axes;
  readonly absolute: boolean | null;
  readonly qWorldFromDevice: Quat | null;
  readonly screenAngleDeg: number | null;
}

export interface Sample<T> extends EventTime {
  readonly seq: number;
  readonly quality: Quality;
  readonly value: T;
}

export interface CameraFrame {
  readonly seq: number;
  readonly tMs: number;
  readonly mediaTimeS: number | null;
  readonly presentedFrames: number | null;
  readonly widthPx: number | null;
  readonly heightPx: number | null;
}

export function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function toRadians(degrees: number): number {
  return degrees * (Math.PI / 180);
}

export function gyroDegrees(rate: { alpha?: number | null; beta?: number | null; gamma?: number | null } | null): Axes {
  return [finite(rate?.beta), finite(rate?.gamma), finite(rate?.alpha)];
}

export function gyroRadians([x, y, z]: Axes): Axes {
  return [x === null ? null : toRadians(x), y === null ? null : toRadians(y), z === null ? null : toRadians(z)];
}

export function motionAxes(value: MotionValue): readonly (number | null)[] {
  return [...value.gyroDegS, ...value.accel, ...value.accelWithGravity];
}

export function valueQuality(axes: readonly (number | null)[]): Exclude<Quality, 'discontinuity'> {
  const missing = axes.filter((axis) => axis === null).length;
  return missing === 0 ? 'valid' : missing === axes.length ? 'missing' : 'partial';
}

export function multiplyQuaternion([ax, ay, az, aw]: Quat, [bx, by, bz, bw]: Quat): Quat {
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

// W adopts the browser's horizontal reference and +Z up. Intrinsic Z-X'-Y'' is Rz Rx Ry.
export function orientationQuaternion([alpha, beta, gamma]: Axes): Quat | null {
  if (alpha === null || beta === null || gamma === null) return null;
  if (alpha < 0 || alpha >= 360 || beta < -180 || beta >= 180 || gamma < -90 || gamma >= 90) return null;
  const a = toRadians(alpha) / 2;
  const b = toRadians(beta) / 2;
  const g = toRadians(gamma) / 2;
  return multiplyQuaternion(
    multiplyQuaternion([0, 0, Math.sin(a), Math.cos(a)], [Math.sin(b), 0, 0, Math.cos(b)]),
    [0, Math.sin(g), 0, Math.cos(g)],
  );
}
