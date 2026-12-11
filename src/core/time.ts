import { finite } from './samples';
import type { EventTime } from './samples';

export const GAP_MS = 250;

export function eventTime(rawTimestamp: unknown, callbackMs: number, sessionT0Ms: number): EventTime {
  const eventTimestampMs = finite(rawTimestamp);
  // An epoch timestamp, a zero sentinel, a queued event from before the session,
  // or a timestamp ahead of callback entry cannot be placed on this clock safely.
  const usable = eventTimestampMs !== null && eventTimestampMs > 0 &&
    eventTimestampMs >= sessionT0Ms && eventTimestampMs <= callbackMs;
  return {
    tMs: (usable ? eventTimestampMs : callbackMs) - sessionT0Ms,
    timeSource: usable ? 'event-timestamp' : 'callback-monotonic',
    eventTimestampMs,
    callbackTMs: callbackMs - sessionT0Ms,
  };
}

export type Interval = { kind: 'first' | 'boundary' | 'gap' | 'non-increasing' } |
  { kind: 'valid'; dtMs: number };

export function classifyInterval(previous: number | undefined, current: number, boundary = false): Interval {
  if (previous === undefined) return boundary ? { kind: 'boundary' } : { kind: 'first' };
  const dtMs = current - previous;
  if (dtMs <= 0) return { kind: 'non-increasing' };
  if (dtMs > GAP_MS) return { kind: 'gap' };
  if (boundary) return { kind: 'boundary' };
  return { kind: 'valid', dtMs };
}
