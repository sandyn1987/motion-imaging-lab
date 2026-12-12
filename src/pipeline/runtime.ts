import { valueQuality } from '../core/samples';
import type { Axes, MotionValue, OrientationValue, Sample } from '../core/samples';
import { classifyInterval } from '../core/time';
import { DISPLAY_CAPACITY } from '../recording/limits';
import type { Recordings } from '../recording/session';
import { missingAxes, modules, outputSignal, processor, validateParams } from '../processors/signal';
import { MAX_STEPS, sourceAxes, sourceSignal } from './contracts';
import type { Pipeline, SignalPoint, SourceId } from './contracts';

export const POSE_MAX_AGE_MS = 100;

function stepInterval(previous: Sample<unknown> | undefined, current: Sample<unknown>) {
  return classifyInterval(previous?.tMs, current.tMs, current.quality === 'discontinuity' ||
    (previous !== undefined && (previous.seq + 1 !== current.seq || previous.timeSource !== current.timeSource)));
}

const supportedClock = (sample: Sample<unknown>) => sample.timeSource !== 'video-media';

class PoseMatcher {
  private index = 0;
  private candidate: Sample<OrientationValue> | undefined;
  private previous: Sample<OrientationValue> | undefined;
  private orientationArrival = -Infinity;
  private motionArrival = -Infinity;
  private motionBarrier = -Infinity;
  private segment = 0;

  match(rows: Recordings['orientation'], point: Sample<MotionValue>, boundary: boolean) {
    const arrival = point.callbackTMs;
    if (arrival === null || arrival < point.tMs || !supportedClock(point)) {
      this.motionBarrier = this.motionArrival;
      return { q: null, segment: this.segment };
    }
    if (arrival < this.motionArrival) {
      this.motionBarrier = this.motionArrival;
      return { q: null, segment: this.segment };
    }
    this.motionArrival = arrival;
    if (boundary) this.motionBarrier = arrival;

    // Ties do not encode order in separate CSVs. Require strictly earlier reception.
    while (this.index < rows.length) {
      const row = rows[this.index];
      const received = row.callbackTMs;
      if (received !== null && received >= arrival) break;
      if (received === null && row.tMs > point.tMs) break;
      const interval = stepInterval(this.previous, row);
      if (interval.kind !== 'valid' || !row.value.qWorldFromDevice || !this.previous?.value.qWorldFromDevice ||
        row.value.absolute !== this.previous.value.absolute) this.segment++;
      if (received === null || received < row.tMs || received < this.orientationArrival || !supportedClock(row)) {
        this.candidate = undefined;
        this.segment++;
      } else {
        this.orientationArrival = received;
        this.candidate = row;
      }
      this.previous = row;
      this.index++;
    }

    const candidate = this.candidate;
    const age = candidate ? point.tMs - candidate.tMs : Infinity;
    const q = candidate && (candidate.callbackTMs ?? -Infinity) >= this.motionBarrier &&
      candidate.timeSource === point.timeSource && age >= 0 && age <= POSE_MAX_AGE_MS
      ? candidate.value.qWorldFromDevice : null;
    return { q, segment: this.segment };
  }
}

export function compilePipeline(definition: Pipeline) {
  if (definition.steps.length > MAX_STEPS) throw new Error(`演算は最大 ${MAX_STEPS} 件です。`);
  let signal = sourceSignal(definition.source);
  const outputs = new Map<string, { signal: ReturnType<typeof sourceSignal>; index: number }>();
  const nodes = definition.steps.map((step, index) => {
    try {
      if (outputs.has(step.id)) throw new Error('演算 ID が重複しています。');
      if (!Object.hasOwn(modules, step.kind)) throw new Error('未対応の演算です。');
      validateParams(step);

      const ref = step.other;
      if (Boolean(modules[step.kind].secondInput) !== Boolean(ref)) throw new Error('第2入力を確認してください。');
      let other: number | SourceId | undefined;
      let otherSignal: ReturnType<typeof sourceSignal> | undefined;
      if (ref) {
        if ('source' in ref) {
          other = ref.source;
          otherSignal = sourceSignal(ref.source);
        } else {
          const target = outputs.get(ref.step);
          if (!target) throw new Error('第2入力には、この演算より前の演算を指定してください。');
          other = target.index;
          otherSignal = target.signal;
        }
      }

      signal = outputSignal(step.kind, signal, otherSignal);
      outputs.set(step.id, { signal, index });
      return { kind: step.kind, other, process: processor(step) };
    } catch (error) {
      throw new Error(`演算 ${index + 1} · ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  return { signal, nodes };
}

export class PipelineRun {
  readonly signal: ReturnType<typeof sourceSignal>;
  readonly rows: SignalPoint[] = [];
  private readonly nodes: ReturnType<typeof compilePipeline>['nodes'];
  private readonly matcher: PoseMatcher | null;
  private poseSegment: number | null = null;
  private valid = 0;
  private missing = 0;

  constructor(readonly definition: Pipeline, private readonly data: Pick<Recordings, 'motion' | 'orientation'>) {
    const compiled = compilePipeline(definition);
    this.signal = compiled.signal;
    this.nodes = compiled.nodes;
    this.matcher = definition.steps.some(({ kind }) => kind === 'world') ? new PoseMatcher() : null;
  }

  get counts() { return { total: this.rows.length, valid: this.valid, missing: this.missing }; }

  advance(maxRows: number): boolean {
    const end = Math.min(this.rows.length + maxRows, this.data.motion.length);
    for (let index = this.rows.length; index < end; index++) {
      const point = this.data.motion[index];
      const previous = this.data.motion[index - 1];
      const interval = stepInterval(previous, point);
      const usable = supportedClock(point);
      const seconds = interval.kind === 'valid' ? interval.dtMs / 1_000 : null;
      const boundary = (interval.kind !== 'valid' && interval.kind !== 'first') || seconds === 0;
      const dt = !boundary && previous && supportedClock(previous) && usable ? seconds : null;
      const pose = this.matcher?.match(this.data.orientation, point, boundary);
      const raw = (source: SourceId) => usable ? sourceAxes(point.value, source) : missingAxes;
      let current = { axes: raw(this.definition.source), boundary };
      const intermediates: { axes: Axes; boundary: boolean }[] = [];
      for (const node of this.nodes) {
        const ref = node.other;
        const other = typeof ref === 'number' ? intermediates[ref] : ref ? { axes: raw(ref), boundary } : undefined;
        let cut = current.boundary || Boolean(other?.boundary);
        if (node.kind === 'world') {
          if (pose && this.poseSegment !== null && this.poseSegment !== pose.segment) cut = true;
          this.poseSegment = pose?.segment ?? null;
        }
        current = { axes: node.process(current.axes, cut ? null : dt, other?.axes, pose?.q), boundary: cut };
        intermediates.push(current);
      }
      const coverage = valueQuality(this.signal.shape === 'scalar' ? [current.axes[0]] : current.axes);
      if (coverage === 'valid') this.valid++;
      if (coverage === 'missing') this.missing++;
      this.rows.push({
        seq: point.seq, tMs: point.tMs, axes: current.axes,
        quality: current.boundary ? 'discontinuity' : coverage,
      });
    }
    return this.rows.length < this.data.motion.length;
  }

  window(start: number, end: number, live: boolean): SignalPoint[] {
    const first = live ? Math.max(0, this.rows.length - DISPLAY_CAPACITY) : 0;
    const result: SignalPoint[] = [];
    for (let i = first; i < this.rows.length; i++) {
      const row = this.rows[i];
      if (row.tMs >= start && row.tMs <= end) result.push(row);
    }
    return result;
  }
}
