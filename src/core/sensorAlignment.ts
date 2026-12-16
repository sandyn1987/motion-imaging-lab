import type { MotionValue, OrientationValue, Sample } from './samples';
import { classifyInterval } from './time';

export const POSE_MAX_AGE_MS = 100;

export function sensorInterval(previous: Sample<unknown> | undefined, current: Sample<unknown>) {
  return classifyInterval(previous?.tMs, current.tMs, current.quality === 'discontinuity' ||
    (previous !== undefined && (previous.seq + 1 !== current.seq || previous.timeSource !== current.timeSource)));
}

export const supportedSensorClock = (sample: Sample<unknown>) => sample.timeSource !== 'video-media';

export class PoseMatcher {
  private candidate: Sample<OrientationValue> | undefined;
  private previous: Sample<OrientationValue> | undefined;
  private orientationArrival = -Infinity;
  private motionArrival = -Infinity;
  private motionBarrier = -Infinity;
  private segment = 0;

  constructor(private index = 0) {}

  match(rows: readonly Sample<OrientationValue>[], point: Sample<MotionValue>, boundary: boolean) {
    const arrival = point.callbackTMs;
    if (arrival === null || arrival < point.tMs || !supportedSensorClock(point)) {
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
      const interval = sensorInterval(this.previous, row);
      if (interval.kind !== 'valid' || !row.value.qWorldFromDevice || !this.previous?.value.qWorldFromDevice ||
        row.value.absolute !== this.previous.value.absolute) this.segment++;
      if (received === null || received < row.tMs || received < this.orientationArrival || !supportedSensorClock(row)) {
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
