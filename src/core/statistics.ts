import type { Quality } from './samples';
import type { Interval } from './time';

export interface StreamStatistics {
  count: number;
  missing: number;
  partial: number;
  gaps: number;
  nonIncreasing: number;
  boundaries: number;
  intervalCount: number;
  medianMs: number | null;
  deviationMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  hz: number | null;
}

export class Statistics {
  private intervals: number[] = [];
  private mean = 0;
  private squaredDeviation = 0;
  private min = Infinity;
  private max = -Infinity;
  private count = 0;
  private missing = 0;
  private partial = 0;
  private gaps = 0;
  private nonIncreasing = 0;
  private boundaries = 0;
  private cached: StreamStatistics | null = null;

  add(quality: Quality, interval: Interval): void {
    this.cached = null;
    this.count++;
    if (quality === 'missing') this.missing++;
    if (quality === 'partial') this.partial++;
    if (interval.kind === 'gap') this.gaps++;
    if (interval.kind === 'non-increasing') this.nonIncreasing++;
    if (interval.kind === 'boundary') this.boundaries++;
    if (interval.kind !== 'valid') return;

    const { dtMs } = interval;
    const size = this.intervals.push(dtMs);
    const delta = dtMs - this.mean;
    this.mean += delta / size;
    this.squaredDeviation += delta * (dtMs - this.mean);
    this.min = Math.min(this.min, dtMs);
    this.max = Math.max(this.max, dtMs);
  }

  snapshot(): StreamStatistics {
    if (this.cached) return this.cached;
    const sorted = [...this.intervals].sort((a, b) => a - b);
    const n = sorted.length;
    const mid = Math.floor(n / 2);
    const medianMs = !n ? null : n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const hz = medianMs === null ? NaN : 1000 / medianMs;
    this.cached = {
      count: this.count, missing: this.missing, partial: this.partial, gaps: this.gaps,
      nonIncreasing: this.nonIncreasing, boundaries: this.boundaries, intervalCount: n,
      medianMs, deviationMs: n ? Math.sqrt(Math.max(0, this.squaredDeviation / n)) : null,
      minMs: n ? this.min : null, maxMs: n ? this.max : null, hz: Number.isFinite(hz) ? hz : null,
    };
    return this.cached;
  }
}
