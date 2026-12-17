import type { EstimateIssue, MotionEstimate } from '../estimation/motionEstimator';
import type { HybridPosition } from '../simulation/hybridPosition';

type Snapshot = HybridPosition['snapshot'];
type Control = Omit<Snapshot, 'observation'>;
type EstimateRow = MotionEstimate & { traceTMs: number; issue: EstimateIssue | null };
type ControlRow = Control & { traceTMs: number; sessionId: string | null; sessionTMs: number | null; event: string };
export const hybridTraceLimit = 12_000;

export class HybridTrace {
  private readonly estimates: EstimateRow[] = [];
  private readonly control: ControlRow[] = [];
  private readonly dropped = { estimates: 0, control: 0 };
  private lastEstimate: Pick<MotionEstimate, 'sessionId' | 'originId' | 'seq'> | null = null;
  private lastControlTMs = -Infinity;
  private lastState: string | null = null;

  constructor(readonly startedUtc: string, private readonly startMs: number) {}

  append(snapshot: Snapshot, now: number, sessionId: string | null, sessionTMs: number | null, event = 'sample'): void {
    const traceTMs = now - this.startMs;
    const { observation, ...control } = snapshot;
    if (observation && (this.lastEstimate?.sessionId !== observation.sessionId ||
      this.lastEstimate.originId !== observation.originId || this.lastEstimate.seq !== observation.seq)) {
      const { sessionId, originId, seq } = observation;
      this.lastEstimate = { sessionId, originId, seq };
      if (this.estimates.length < hybridTraceLimit) this.estimates.push({ ...observation, traceTMs, issue: snapshot.issue });
      else this.dropped.estimates++;
    }
    const state = `${control.state}:${control.issue ?? ''}`;
    if (event === 'sample' && state === this.lastState && traceTMs - this.lastControlTMs < 100) return;
    if (this.control.length < hybridTraceLimit) this.control.push({
      ...control, traceTMs, sessionId, sessionTMs, event: event === 'sample' && state !== this.lastState ? 'state' : event,
    });
    else this.dropped.control++;
    this.lastControlTMs = traceTMs;
    this.lastState = state;
  }

  get size(): number { return this.control.length + this.estimates.length; }

  export(appVersion: string, sessionId?: string): string {
    return JSON.stringify({ schemaVersion: 1, appVersion, startedUtc: this.startedUtc,
      controlFrame: 'three-world', timeOrigin: 'traceTMs is monotonic time since first enabling local translation; estimate tMs and sessionTMs are session-relative',
      dropped: this.dropped,
      estimates: sessionId ? this.estimates.filter((row) => row.sessionId === sessionId) : this.estimates,
      control: sessionId ? this.control.filter((row) => row.sessionId === sessionId) : this.control }, null, 2) + '\n';
  }
}
