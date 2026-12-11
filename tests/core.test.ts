import { describe, expect, it } from 'vitest';
import { gyroDegrees, gyroRadians, multiplyQuaternion, orientationQuaternion, valueQuality } from '../src/core/samples';
import type { Quat } from '../src/core/samples';
import { Statistics } from '../src/core/statistics';
import { classifyInterval, eventTime } from '../src/core/time';
import { readOrientation } from '../src/sources/sensors';
import { syntheticValues } from '../src/sources/synthetic';

function rotate([x, y, z, w]: Quat, vector: Quat): Quat {
  return multiplyQuaternion(multiplyQuaternion([x, y, z, w], vector), [-x, -y, -z, w]);
}

describe('coordinate and unit contracts', () => {
  it('maps gyro beta, gamma and alpha onto the device axes and preserves null', () => {
    const degrees = gyroDegrees({ alpha: null, beta: 180, gamma: -90 });
    expect(degrees).toEqual([180, -90, null]);
    expect(gyroRadians(degrees)).toEqual([Math.PI, -Math.PI / 2, null]);
    expect(gyroDegrees({ alpha: Infinity, beta: NaN, gamma: 0 })).toEqual([null, 0, null]);
  });
  it.each([
    [[0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 0]],
    [[90, 0, 0], [1, 0, 0, 0], [0, 1, 0, 0]],
    [[0, 90, 0], [0, 1, 0, 0], [0, 0, 1, 0]],
    [[0, 0, -90], [1, 0, 0, 0], [0, 0, 1, 0]],
    [[90, 90, 0], [0, 0, 1, 0], [1, 0, 0, 0]],
  ] as const)('converts intrinsic orientation %j and inverts the vector transform', (angles, input, want) => {
    const q = orientationQuaternion(angles)!;
    expect(Math.hypot(...q)).toBeCloseTo(1, 13);
    rotate(q, input).forEach((axis, i) => expect(axis).toBeCloseTo(want[i], 13));
    const [x, y, z, w] = q;
    rotate([-x, -y, -z, w], want).forEach((axis, i) => expect(axis).toBeCloseTo(input[i], 13));
  });
  it('keeps screen rotation separate and leaves unavailable transformations empty', () => {
    const event = { alpha: 12, beta: 45, gamma: 20, absolute: false } as DeviceOrientationEvent;
    expect(readOrientation(event, 270)).toEqual({ ...readOrientation(event, 0), screenAngleDeg: 270 });
    expect(orientationQuaternion([0, null, 0])).toBeNull();
    expect(orientationQuaternion([0, 0, 100])).toBeNull();
  });
});

describe('event timing, coverage and statistics', () => {
  it('uses event timestamps on the session clock and preserves rejected raw timestamps', () => {
    expect(eventTime(108, 110, 100)).toEqual({
      tMs: 8, callbackTMs: 10, eventTimestampMs: 108, timeSource: 'event-timestamp',
    });
    for (const timestamp of [0, 99, 110.5, 1_790_000_000_000]) {
      expect(eventTime(timestamp, 110, 100)).toEqual({
        tMs: 10, callbackTMs: 10, eventTimestampMs: timestamp, timeSource: 'callback-monotonic',
      });
    }
    expect(eventTime(NaN, 110, 100).eventTimestampMs).toBeNull();
  });

  it('reports negative and repeated deltas, gaps, boundaries and field coverage separately', () => {
    expect(classifyInterval(undefined, 0)).toEqual({ kind: 'first' });
    expect(classifyInterval(0, 250)).toEqual({ kind: 'valid', dtMs: 250 });
    expect(classifyInterval(10, 9)).toEqual({ kind: 'non-increasing' });
    expect(classifyInterval(9, 9)).toEqual({ kind: 'non-increasing' });
    expect(classifyInterval(0, 251)).toEqual({ kind: 'gap' });
    expect(classifyInterval(10, 15, true)).toEqual({ kind: 'boundary' });
    expect(valueQuality([null, null, null])).toBe('missing');
    expect(valueQuality([null, 0, null])).toBe('partial');
    expect(valueQuality([0, 0, 0])).toBe('valid');

    const s = new Statistics();
    s.add('partial', classifyInterval(undefined, 0));
    s.add('valid', classifyInterval(0, 20));
    s.add('valid', classifyInterval(20, 50));
    s.add('missing', classifyInterval(50, 450));
    s.add('valid', classifyInterval(450, 450));
    expect(s.snapshot()).toMatchObject({
      count: 5, gaps: 1, missing: 1, partial: 1, nonIncreasing: 1, intervalCount: 2,
      minMs: 20, maxMs: 30, deviationMs: 5, medianMs: 25, hz: 40,
    });
  });
});

describe('synthetic inputs', () => {
  it('reproduces static values and a known sine sample with a fixed analytic phase', () => {
    const still = syntheticValues('still', 45);
    expect(still).toEqual(syntheticValues('still', 3000));
    expect(still.motion.accel).toEqual([0, 0, 0]);
    expect(still.motion.accelWithGravity).toEqual([0, 0, 9.80665]);
    expect(syntheticValues('sine', 0).motion.gyroDegS).toEqual([0, 0, 0]);
    expect(syntheticValues('sine', 12).motion.gyroDegS[0]).toBeCloseTo(30 * Math.sin(0.48 * Math.PI), 12);
    expect(syntheticValues('sine', 2345)).toEqual(syntheticValues('sine', 2345));
  });
});
