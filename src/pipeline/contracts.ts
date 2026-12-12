import type { Axes, MotionValue, Quality } from '../core/samples';

export const MAX_PIPELINES = 3;
export const MAX_STEPS = 8;

export type Unit = 'rad/s' | 'rad' | 'rad/s²' | 'm/s²' | 'm/s' | 'm' | 'm/s³';
export interface Signal {
  readonly shape: 'vector' | 'scalar';
  readonly unit: Unit;
  readonly frame: 'device' | 'world' | 'invariant';
  readonly clock: 'motion-session';
}

export interface SignalPoint {
  readonly seq: number;
  readonly tMs: number;
  readonly quality: Quality;
  readonly axes: Axes;
}

export const sources = {
  gyroRadS: { label: '角速度', unit: 'rad/s' },
  accel: { label: '加速度', unit: 'm/s²' },
  accelWithGravity: { label: '加速度（重力あり）', unit: 'm/s²' },
} as const;
export type SourceId = keyof typeof sources;
export const sourceIds = Object.keys(sources) as SourceId[];

export function sourceSignal(source: SourceId): Signal {
  return { shape: 'vector', unit: sources[source].unit, frame: 'device', clock: 'motion-session' };
}

export function sameSignal(a: Signal, b: Signal): boolean {
  return a.shape === b.shape && a.unit === b.unit && a.frame === b.frame && a.clock === b.clock;
}

export type Reference = { source: SourceId } | { step: string };
export type StepKind = 'gain' | 'offset' | 'magnitude' | 'add' | 'subtract' | 'lpf' | 'hpf' | 'bpf' |
  'average' | 'differentiate' | 'integrate' | 'world';

export interface Step {
  readonly id: string;
  readonly kind: StepKind;
  readonly params: Readonly<Record<string, number>>;
  readonly other?: Reference;
}

export interface Pipeline {
  readonly id: string;
  readonly name: string;
  readonly source: SourceId;
  readonly steps: readonly Step[];
}

export function sourceAxes(value: MotionValue, source: SourceId): Axes {
  return value[source];
}
