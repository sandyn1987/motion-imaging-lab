import { finite, multiplyQuaternion } from '../core/samples';
import type { Axes, Quat } from '../core/samples';
import { sameSignal } from '../pipeline/contracts';
import type { Signal, Step, StepKind, Unit } from '../pipeline/contracts';

export const missingAxes: Axes = [null, null, null];

interface Parameter {
  key: string;
  label: string;
  initial: number;
  min: number;
  max: number;
  integer?: boolean;
}

interface Module {
  label: string;
  params: readonly Parameter[];
  secondInput?: boolean;
}

const cutoff = (key: string, label: string, initial: number): Parameter => ({ key, label, initial, min: 0.01, max: 200 });
export const modules: Record<StepKind, Module> = {
  gain: { label: 'ゲイン', params: [{ key: 'gain', label: '倍率', initial: 1, min: -1000, max: 1000 }] },
  offset: { label: 'オフセット除去', params: [{ key: 'offset', label: '引く値', initial: 0, min: -10000, max: 10000 }] },
  magnitude: { label: 'ベクトルの大きさ', params: [] },
  add: { label: '加算', params: [], secondInput: true },
  subtract: { label: '減算', params: [], secondInput: true },
  lpf: { label: 'ローパス（LPF）', params: [cutoff('hz', 'カットオフ (Hz)', 3)] },
  hpf: { label: 'ハイパス（HPF）', params: [cutoff('hz', 'カットオフ (Hz)', 0.5)] },
  bpf: { label: 'バンドパス（BPF）', params: [cutoff('lowHz', '下限 (Hz)', 0.5), cutoff('highHz', '上限 (Hz)', 3)] },
  average: { label: '移動平均', params: [{ key: 'size', label: '窓の件数', initial: 5, min: 1, max: 256, integer: true }] },
  differentiate: { label: '微分', params: [] },
  integrate: { label: '積分', params: [] },
  world: { label: '端末座標 → ワールド座標', params: [] },
};

export const stepKinds = Object.keys(modules) as StepKind[];
export const initialParams = (kind: StepKind): Record<string, number> =>
  Object.fromEntries(modules[kind].params.map(({ key, initial }) => [key, initial]));

export function validateParams(step: Step): void {
  const expected = modules[step.kind].params;
  if (Object.keys(step.params).length !== expected.length) throw new Error('パラメータの構成が不正です。');
  for (const { key, label, min, max, integer } of expected) {
    const value = step.params[key];
    if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
      throw new Error(`${label} は ${min}〜${max} の${integer ? '整数' : '数値'}を指定してください。`);
    }
  }
  if (step.kind === 'bpf' && step.params.lowHz >= step.params.highHz) throw new Error('カットオフの下限は上限より小さくしてください。');
}

const integralUnit: Partial<Record<Unit, Unit>> = { 'rad/s²': 'rad/s', 'rad/s': 'rad', 'm/s³': 'm/s²', 'm/s²': 'm/s', 'm/s': 'm' };
const differentialUnit: Partial<Record<Unit, Unit>> = { rad: 'rad/s', 'rad/s': 'rad/s²', m: 'm/s', 'm/s': 'm/s²', 'm/s²': 'm/s³' };

export function outputSignal(kind: StepKind, input: Signal, other?: Signal): Signal {
  switch (kind) {
    case 'add':
    case 'subtract':
      if (!other || !sameSignal(input, other)) throw new Error('2つの入力の型・単位・座標系・時刻軸を揃えてください。');
      return input;
    case 'integrate':
    case 'differentiate': {
      const unit = (kind === 'integrate' ? integralUnit : differentialUnit)[input.unit];
      if (!unit) throw new Error(`${input.unit} の${modules[kind].label}には対応していません。`);
      return { ...input, unit };
    }
    case 'magnitude':
      if (input.shape !== 'vector') throw new Error('ベクトル入力が必要です。');
      return { ...input, shape: 'scalar', frame: 'invariant' };
    case 'world':
      if (input.shape !== 'vector' || input.frame !== 'device') throw new Error('端末座標のベクトル入力が必要です。');
      return { ...input, frame: 'world' };
    default:
      return input;
  }
}

type AxisOperation = (x: number, dt: number) => number | null;
type Process = (input: Axes, dt: number | null, other?: Axes, pose?: Quat | null) => Axes;

function mapAxes(input: Axes, transform: (value: number | null, axis: 0 | 1 | 2) => number | null): Axes {
  return [transform(input[0], 0), transform(input[1], 1), transform(input[2], 2)];
}

function perAxis(factory: () => AxisOperation): Process {
  const axes = [factory(), factory(), factory()];
  return (input, dt) => mapAxes(input, (x, axis) => {
    if (dt === null || x === null) axes[axis] = factory();
    if (x === null) return null;
    const value = axes[axis](x, dt ?? 0);
    if (value !== null && !Number.isFinite(value)) {
      axes[axis] = factory();
      return null;
    }
    return value;
  });
}

function lowpass(hz: number): (x: number, dt: number) => number {
  let previous: number | null = null;
  return (value, dt) => {
    const alpha = -Math.expm1(-2 * Math.PI * hz * dt);
    previous = previous === null ? value : (1 - alpha) * previous + alpha * value;
    return previous;
  };
}

function highpass(hz: number): (x: number, dt: number) => number {
  const low = lowpass(hz);
  return (value, dt) => value - low(value, dt);
}

function movingAverage(size: number): AxisOperation {
  const window: number[] = [];
  let head = 0;
  let sum = 0;
  return (value) => {
    sum -= window[head] ?? 0;
    const scaled = value / size;
    window[head] = scaled;
    head = (head + 1) % size;
    sum += scaled;
    return sum * (size / window.length);
  };
}

function integrate(): AxisOperation {
  let previous: number | null = null;
  let area = 0;
  return (value, dt) => {
    if (previous === null) {
      previous = value;
      return null;
    }
    area += (0.5 * previous + 0.5 * value) * dt;
    previous = value;
    return area;
  };
}

function differentiate(): AxisOperation {
  let previous: number | null = null;
  return (value, dt) => {
    const result = previous === null ? null : (value - previous) / dt;
    previous = value;
    return result;
  };
}

export function rotateAxes([x, y, z]: Axes, pose: Quat | null | undefined): Axes {
  if (!pose || x === null || y === null || z === null) return missingAxes;
  const norm = Math.hypot(...pose);
  if (norm === 0 || !Number.isFinite(norm)) return missingAxes;
  const q: Quat = [pose[0] / norm, pose[1] / norm, pose[2] / norm, pose[3] / norm];
  const rotation = multiplyQuaternion(multiplyQuaternion(q, [x, y, z, 0]), [-q[0], -q[1], -q[2], q[3]]);
  return [finite(rotation[0]), finite(rotation[1]), finite(rotation[2])];
}

export function processor({ kind, params }: Step): Process {
  switch (kind) {
    case 'gain': return (input) => mapAxes(input, (x) => x === null ? null : finite(x * params.gain));
    case 'offset': return (input) => mapAxes(input, (x) => x === null ? null : finite(x - params.offset));
    case 'add':
    case 'subtract': return (input, _, other) => mapAxes(input, (x, axis) => {
      const y = other?.[axis];
      return x === null || y == null ? null : finite(kind === 'add' ? x + y : x - y);
    });
    case 'magnitude': return ([x, y, z]) => [x === null || y === null || z === null ? null : finite(Math.hypot(x, y, z)), null, null];
    case 'lpf': return perAxis(() => lowpass(params.hz));
    case 'hpf': return perAxis(() => highpass(params.hz));
    case 'bpf': return perAxis(() => {
      const high = highpass(params.lowHz);
      const low = lowpass(params.highHz);
      return (value, dt) => {
        const centered = high(value, dt);
        return Number.isFinite(centered) ? low(centered, dt) : centered;
      };
    });
    case 'average': return perAxis(() => movingAverage(params.size));
    case 'integrate': return perAxis(integrate);
    case 'differentiate': return perAxis(differentiate);
    case 'world': return (input, _, __, pose) => rotateAxes(input, pose);
  }
}
