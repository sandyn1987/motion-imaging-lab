import { describe, expect, it } from 'vitest';
import { multiplyQuaternion, orientationQuaternion } from '../src/core/samples';
import type { Axes, MotionValue, OrientationValue, Quat, Sample } from '../src/core/samples';
import type { Pipeline, Step } from '../src/pipeline/contracts';
import { initialPipelines, readPresets, writePresets } from '../src/pipeline/presets';
import { compilePipeline, PipelineRun } from '../src/pipeline/runtime';
import { livePoseView, qThreeFromDevice, recordedPoseAt } from '../src/visualization/pose';

function motion(seq: number, tMs: number, axes: Axes, update: Partial<Sample<MotionValue>> = {}): Sample<MotionValue> {
  return {
    seq, tMs, callbackTMs: tMs + 1, eventTimestampMs: null, timeSource: 'synthetic', quality: 'valid',
    value: { gyroDegS: [null, null, null], gyroRadS: axes, accel: axes, accelWithGravity: [1, 2, 3], apiIntervalMs: null },
    ...update,
  };
}

function pose(seq: number, tMs: number, angle: number | null, callbackTMs: number | null = tMs + 1): Sample<OrientationValue> {
  const angles: Axes = [angle, 0, 0];
  return {
    seq, tMs, callbackTMs, eventTimestampMs: null, timeSource: 'synthetic', quality: angle === null ? 'missing' : 'valid',
    value: { angles, absolute: false, qWorldFromDevice: orientationQuaternion(angles), screenAngleDeg: null },
  };
}

const pipeline = (steps: readonly Step[], source: Pipeline['source'] = 'gyroRadS'): Pipeline => ({ id: 'p', name: 'test', source, steps });
function run(steps: readonly Step[], rows: Sample<MotionValue>[], options?: {
  poses?: Sample<OrientationValue>[]; source?: Pipeline['source']; batch?: number;
}) {
  const runtime = new PipelineRun(pipeline(steps, options?.source), { motion: rows, orientation: options?.poses ?? [] });
  while (runtime.advance(options?.batch ?? 10_000)) { /* Run the same processor path in live and batch usage. */ }
  return runtime;
}
const step = (id: string, kind: Step['kind'], params: Step['params'] = {}): Step => ({ id, kind, params });
const values = (runtime: PipelineRun, axis: 0 | 1 | 2 = 0) => runtime.rows.map(({ axes }) => axes[axis]);

describe('pipeline contracts', () => {
  it('validates type, units and coordinate frame before running', () => {
    const world = step('w', 'world');
    const mag = step('m', 'magnitude');
    expect(compilePipeline(pipeline([world, mag])).signal).toMatchObject({ frame: 'invariant', shape: 'scalar', unit: 'rad/s' });
    expect(() => compilePipeline(pipeline([mag, world]))).toThrow('端末座標のベクトル');
    const other = { source: 'accel' } as const;
    expect(() => compilePipeline(pipeline([{ ...step('a', 'add'), other }]))).toThrow('単位');
    expect(() => compilePipeline(pipeline([world, { ...step('a', 'add'), other }], 'accel'))).toThrow('座標系');
    expect(() => compilePipeline(pipeline([step('d', 'differentiate'), step('dd', 'differentiate')]))).toThrow('rad/s²');
  });

  it('allows a secondary input from an earlier result and rejects forward, cyclic, missing and duplicate references', () => {
    const gain = step('g', 'gain', { gain: 2 });
    const secondary = { ...step('a', 'add'), other: { step: 'g' } };
    const rows = [motion(1, 0, [1, 0, 0])];
    expect(values(run([gain, step('o', 'offset', { offset: 1 }), secondary], rows))).toEqual([3]);
    expect(() => compilePipeline(pipeline([secondary, gain]))).toThrow('前の演算');
    expect(() => compilePipeline(pipeline([{ ...secondary, other: { step: 'a' } }]))).toThrow('前の演算');
    expect(() => compilePipeline(pipeline([secondary]))).toThrow('前の演算');
    expect(() => compilePipeline(pipeline([gain, gain]))).toThrow('重複');
  });

  it('validates finite parameters, integer windows and cutoff order', () => {
    expect(() => compilePipeline(pipeline([step('b', 'bpf', { lowHz: 3, highHz: 1 })]))).toThrow('下限');
    expect(() => compilePipeline(pipeline([step('b', 'average', { size: 1.5 })]))).toThrow('整数');
    expect(() => compilePipeline(pipeline([step('g', 'gain', { gain: Infinity })]))).toThrow('倍率');
    expect(() => compilePipeline(pipeline([step('g', 'gain', { bogus: 1 })]))).toThrow('倍率');
  });
});

describe('reproducible signal processing', () => {
  it('applies offsets, gain and magnitude without editing input or replacing missing values', () => {
    const data = [motion(1, 0, [4, 5, 1]), motion(2, 20, [2, null, 1])];
    const before = structuredClone(data);
    const r = run([step('o', 'offset', { offset: 1 }), step('g', 'gain', { gain: 0.5 }), step('m', 'magnitude')], data);
    expect(values(r)).toEqual([2.5, null]);
    expect(r.counts).toEqual({ total: 2, valid: 1, missing: 1 });
    expect(data).toEqual(before);
    const added = run([{ ...step('a', 'subtract'), other: { source: 'accelWithGravity' } }], data, { source: 'accel' });
    expect(added.rows[1].axes).toEqual([1, null, -2]);
  });

  it('matches the analytic LPF and HPF step response on irregular timestamps', () => {
    const timeline = [0, 30, 50, 140, 290, 480];
    const data = timeline.map((t, i) => motion(i + 1, t, [i === 0 ? 0 : 1, 0, 0]));
    const low = values(run([step('l', 'lpf', { hz: 2 })], data));
    const high = values(run([step('h', 'hpf', { hz: 2 })], data));
    expect(low[0]).toBe(0);
    expect(high[0]).toBe(0);
    timeline.slice(1).forEach((t, i) => {
      const response = Math.exp(-2 * Math.PI * 2 * t / 1000);
      expect(low[i + 1]).toBeCloseTo(1 - response, 12);
      expect(high[i + 1]).toBeCloseTo(response, 12);
    });
  });

  it('passes an in-band sine more strongly than low and high frequencies', () => {
    const band = [step('b', 'bpf', { lowHz: 1, highHz: 8 })];
    const rms = (hz: number) => {
      const data = Array.from({ length: 4001 }, (_, i) => motion(i + 1, i * 5, [Math.sin(2 * Math.PI * hz * i / 200), 0, 0]));
      const samples = values(run(band, data)).slice(2000);
      return Math.sqrt(samples.reduce<number>((sum, x) => sum + (x ?? 0) ** 2, 0) / samples.length);
    };
    const pass = rms(4);
    expect(pass).toBeGreaterThan(0.5);
    expect(rms(0.2)).toBeLessThan(pass / 2);
    expect(rms(30)).toBeLessThan(pass / 2);
    expect(values(run(band, [motion(1, 0, [2, 0, 0]), motion(2, 50, [2, 0, 0])]))).toEqual([0, 0]);
  });

  it('uses variable dt for trapezoidal integration and resets after gaps, reverse time and repeats', () => {
    const data = [0, 10, 60, 360, 390, 370, 370, 470].map((tMs, i) => motion(i + 1, tMs, [2, null, 0]));
    const r = run([step('i', 'integrate')], data, { source: 'accel' });
    expect(r.signal.unit).toBe('m/s');
    expect(values(r)).toEqual([null, 0.02, 0.12000000000000001, null, 0.06, null, null, 0.2]);
    expect(r.rows.filter(({ quality }) => quality === 'discontinuity').map(({ seq }) => seq)).toEqual([4, 6, 7]);
    expect(values(r, 1)).toEqual(Array(8).fill(null));
  });

  it('uses measured dt for a ramp derivative and restarts a moving average independently for each axis', () => {
    const rows = [motion(1, 0, [0, 2, 0]), motion(2, 25, [0.1, null, 0]), motion(3, 125, [0.5, 4, 0]), motion(4, 200, [0.8, 6, 0])];
    const derivative = run([step('d', 'differentiate')], rows);
    expect(derivative.signal.unit).toBe('rad/s²');
    expect(values(derivative)[0]).toBeNull();
    values(derivative).slice(1).forEach((value) => expect(value).toBeCloseTo(4, 10));
    const average = run([step('a', 'average', { size: 2 })], rows);
    expect(values(average, 1)).toEqual([2, null, 4, 5]);
    expect(values(average)[2]).toBeCloseTo(0.3, 14);
  });

  it('matches across batches and independent pipelines, and rejects incompatible clocks in the feed', () => {
    const rows = [
      motion(1, 0, [0, 0, 0]),
      motion(2, 20, [2, 0, 0]),
      motion(3, 40, [3, 0, 0], { timeSource: 'video-media' }),
      motion(4, 60, [4, 0, 0]),
    ];
    const steps = [step('a', 'average', { size: 2 }), step('l', 'lpf', { hz: 5 })];
    const one = run(steps, rows, { batch: 1 });
    const batch = run(steps, rows);
    expect(one.rows).toEqual(batch.rows);
    expect(values(one)[2]).toBeNull();
    expect(values(one)[3]).toBe(4);
    expect(values(one)).not.toEqual(values(run([step('l', 'lpf', { hz: 2 })], rows)));
  });

  it('keeps overflow and intervals that underflow in seconds out of the derived data', () => {
    const rows = [motion(1, 0, [1e308, 1, 0]), motion(2, Number.MIN_VALUE, [1, 2, 0]), motion(3, 20, [2, 3, 0])];
    expect(values(run([step('g', 'gain', { gain: 1000 })], rows))).toEqual([null, 1000, 2000]);
    const integral = run([step('i', 'integrate')], rows);
    expect(integral.rows[1]).toMatchObject({ quality: 'discontinuity', axes: [null, null, null] });
    expect(values(integral)[2]).toBeCloseTo(0.03, 15);
  });
});

describe('causal world-frame transform and pose display', () => {
  it('uses earlier received orientation within the age limit and leaves gaps, ties and future observations empty', () => {
    const rows = [0, 20, 40, 145, 160].map((t, i) => motion(i + 1, t, [1, 0, 0]));
    const poses = [pose(1, 0, 90), pose(2, 45, 180, 46), pose(3, 55, null)];
    const r = run([step('w', 'world')], rows, { poses });
    expect(r.signal.frame).toBe('world');
    expect(r.rows[0].axes).toEqual([null, null, null]);
    expect(r.rows[1].axes[0]).toBeCloseTo(0, 12);
    expect(r.rows[1].axes[1]).toBeCloseTo(1, 12);
    expect(r.rows[2].axes[1]).toBeCloseTo(1, 12);
    expect(r.rows[3].axes).toEqual([null, null, null]);
    expect(r.rows[4].axes).toEqual([null, null, null]);
    expect(values(run([step('w', 'world')], [motion(1, 100, [1, 0, 0])], { poses: [pose(1, 0, 90, 1)] }))[0]).toBeCloseTo(0, 12);
    expect(values(run([step('w', 'world')], [motion(1, 101, [1, 0, 0])], { poses: [pose(1, 0, 90, 1)] }))[0]).toBeNull();
    expect(values(run([step('w', 'world')], [motion(1, 100, [1, 0, 0])], { poses: [pose(1, 95, 90, null)] }))[0]).toBeNull();
    expect(values(run([step('w', 'world')], [motion(1, 20, [1, 0, 0])], {
      poses: [pose(1, 0, 0), pose(2, 200, null, null)],
    }))[0]).toBe(1);
    expect(values(run([step('w', 'world')], [motion(1, 20, [1, 0, 0], { timeSource: 'event-timestamp' })], {
      poses: [pose(1, 0, 0)],
    }))[0]).toBeNull();
  });

  it('reproduces matching with incrementally delivered streams and restarts downstream state across a pose break', () => {
    const first = pose(1, 0, 0, 1);
    const missing = pose(2, 45, null, 46);
    const last = pose(3, 50, 90, 51);
    const rows = [motion(1, 20, [1, 0, 0]), motion(2, 40, [1, 0, 0]), motion(3, 60, [1, 0, 0]), motion(4, 80, [1, 0, 0])];
    const steps = [step('w', 'world'), step('i', 'integrate')];
    const data = { motion: rows.slice(0, 2), orientation: [first] };
    const live = new PipelineRun(pipeline(steps), data);
    live.advance(20);
    data.orientation.push(missing, last);
    data.motion.push(...rows.slice(2));
    live.advance(20);
    expect(live.rows).toEqual(run(steps, rows, { poses: [first, missing, last] }).rows);
    expect(live.rows[2]).toMatchObject({ quality: 'discontinuity', axes: [null, null, null] });
    expect(live.rows[3].axes[1]).toBeCloseTo(0.02, 12);
  });

  it('maps world +Z to Three +Y and preserves missing and stale poses when seeking', () => {
    const q = qThreeFromDevice([0, 0, 0, 1]);
    const v: Quat = [0, 0, 1, 0];
    const transformed = multiplyQuaternion(multiplyQuaternion(q, v), [-q[0], -q[1], -q[2], q[3]]);
    transformed.forEach((value, index) => expect(value).toBeCloseTo([0, 1, 0, 0][index], 13));
    const rows = [pose(1, 0, 20), pose(2, 100, null)];
    expect(recordedPoseAt(rows, 50)?.seq).toBe(1);
    expect(recordedPoseAt(rows, 110)?.value.qWorldFromDevice).toBeNull();
    expect(recordedPoseAt(rows, 500)).toBeUndefined();
  });

  it('shows the last valid live observation with a reason during a gap, restart or missing angles', () => {
    const first = pose(1, 100, 20);
    const missing = pose(2, 2200, null);
    const latest = pose(3, 2400, 40);
    const current = { latest: first, lastValid: first, tMs: 2100, awaitingUpdate: false, silent: true, permission: null };
    expect(livePoseView(current)).toMatchObject({ observation: first, held: true, ageMs: 2000 });
    expect(livePoseView({ ...current, awaitingUpdate: true })).toMatchObject({
      observation: first, held: true, detail: '新しい観測を待機中',
    });
    expect(livePoseView({ ...current, latest: missing, tMs: 2300 })).toMatchObject({
      observation: first, held: true, detail: '姿勢角が欠損', ageMs: 2200,
    });
    expect(livePoseView({ ...current, latest, lastValid: latest, tMs: 2500 })).toMatchObject({
      observation: latest, held: false, detail: null, ageMs: 100,
    });
  });

  it('distinguishes missing angles, unavailable permission and absence of events before a first pose', () => {
    const empty = { latest: undefined, lastValid: undefined, tMs: 100, awaitingUpdate: true, silent: false, permission: null };
    expect(livePoseView(empty)).toMatchObject({ observation: undefined, unavailable: '姿勢イベント待ち' });
    expect(livePoseView({ ...empty, silent: true })).toMatchObject({ unavailable: '姿勢イベント未受信' });
    expect(livePoseView({ ...empty, latest: pose(1, 50, null), awaitingUpdate: false })).toMatchObject({
      observation: undefined, detail: '姿勢角が欠損',
    });
    expect(livePoseView({ ...empty, latest: pose(1, 50, 360), awaitingUpdate: false })).toMatchObject({
      observation: undefined, detail: '姿勢角を変換できません',
    });
    const previous = pose(1, 50, 10);
    expect(livePoseView({ ...empty, latest: previous, lastValid: previous, permission: { state: 'denied' } })).toMatchObject({
      blocked: true, observation: undefined,
    });
  });
});

describe('pipeline preset interchange', () => {
  it('round-trips definitions and reproduces results from the saved versions', () => {
    const restored = readPresets(writePresets(initialPipelines));
    expect(restored).toEqual(initialPipelines);
    const rows = [motion(1, 0, [0, 0, 0]), motion(2, 20, [1, 2, 3])];
    restored.forEach((definition, index) => {
      expect(run(definition.steps, rows).rows).toEqual(run(initialPipelines[index].steps, rows).rows);
    });
  });

  it('rejects malformed, unsupported and duplicate configurations', () => {
    expect(() => readPresets('{"schemaVersion":2,"pipelines":[]}')).toThrow('スキーマ');
    expect(() => writePresets([initialPipelines[0], initialPipelines[0]])).toThrow('ID が重複');
    expect(() => readPresets(' '.repeat(33000))).toThrow('32 KiB');
    expect(() => writePresets([{ ...initialPipelines[0], name: '  ' }])).toThrow('設定形式');
  });
});
