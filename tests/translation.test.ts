import { describe, expect, it } from 'vitest';
import { compareTranslation, readReference } from '../src/analysis/translation';
import { orientationQuaternion } from '../src/core/samples';
import type { MotionValue, OrientationValue, Sample } from '../src/core/samples';
import { InertialRun } from '../src/estimation/inertial';
import type { Vec3 } from '../src/estimation/inertial';
import { readCsv, writeCsv } from '../src/storage/csv';

function motion(seq: number, tMs: number, accel: Vec3): Sample<MotionValue> {
  return {
    seq, tMs, callbackTMs: tMs + 2, eventTimestampMs: null, quality: 'valid', timeSource: 'synthetic',
    value: { accel, accelWithGravity: [0, 0, 9.81], gyroRadS: [0, 0, 0], gyroDegS: [0, 0, 0], apiIntervalMs: null },
  };
}

function pose(seq: number, tMs: number, alpha: number): Sample<OrientationValue> {
  const angles = [alpha, 0, 0] as const;
  return {
    seq, tMs, callbackTMs: tMs + 1, eventTimestampMs: null, quality: 'valid', timeSource: 'synthetic',
    value: { angles, absolute: false, qWorldFromDevice: orientationQuaternion(angles), screenAngleDeg: 0 },
  };
}

describe('Ver.0.3 IMU evaluation', () => {
  it('integrates constant acceleration with variable intervals and never bridges a gap', () => {
    const motionRows = [0, 50, 90, 180, 500].map((tMs, index) => motion(index + 1, tMs, [2, 0, 0]));
    const run = new InertialRun({ motion: motionRows, orientation: [] });
    run.advance(100);
    expect(run.rows[3].baseline?.velocityMps[0]).toBeCloseTo(0.36, 12);
    expect(run.rows[3].baseline?.positionM[0]).toBeCloseTo(0.0324, 12);
    expect(run.rows[4].baseline).toMatchObject({ segment: 2, positionM: [0, 0, 0], velocityMps: [0, 0, 0] });
    expect(run.rows[4]).toMatchObject({ corrected: null, zupt: null, status: 'missing-pose' });
  });

  it('estimates device bias, applies the causal world rotation and zeroes velocity only in the ZUPT path', () => {
    const all = Array.from({ length: 34 }, (_, index) => index * 100);
    const motionRows = all.map((tMs, index) => motion(index + 1, tMs, [tMs > 2_000 && tMs < 2_700 ? 0.9 : 0.1, 0, 0]));
    const orientation = all.map((tMs, index) => pose(index + 1, tMs, 90));
    const source = { motion: motionRows, orientation, camera: [] };
    const live = new InertialRun(source);
    while (live.advance(3)) { /* run incremental batches */ }
    const motionCsv = readCsv(writeCsv('motion', source));
    const orientationCsv = readCsv(writeCsv('orientation', source));
    if (motionCsv.stream !== 'motion' || orientationCsv.stream !== 'orientation') throw new Error('CSV stream mismatch');
    const replay = new InertialRun({ motion: motionCsv.rows, orientation: orientationCsv.rows });
    replay.advance(100);
    expect(replay.rows).toEqual(live.rows);
    expect(live.rows[19].status).toBe('calibrating');
    expect(live.rows[20].biasDevice).toEqual([0.1, 0, 0]);
    expect(live.rows[26].corrected?.velocityMps[0]).toBeCloseTo(0, 12);
    expect(live.rows[26].corrected?.velocityMps[1]).toBeGreaterThan(0.3);
    expect(live.rows[30].zupt?.velocityMps).toEqual([0, 0, 0]);
    expect(live.rows[30].corrected?.velocityMps[1]).toBeGreaterThan(0.3);
    expect(live.rows[33].zupt?.positionM[1]).toBeCloseTo(live.rows[30].zupt!.positionM[1]);
  });

  it('reports independent reference matches without aligning across segments or reusing points', () => {
    const points = readReference('t_ms,x_m,y_m,z_m\n0,0,0,0\n100,0.1,0,0\n500,0,0,0');
    expect(() => readReference('0,0,0,0\n0,0,0,0')).toThrow();
    const run = new InertialRun({ motion: [motion(1, 0, [2, 0, 0]), motion(2, 100, [2, 0, 0]), motion(3, 500, [0, 0, 0])], orientation: [] });
    run.advance(10);
    const metrics = compareTranslation(run.rows, null, points, { toleranceMs: 20, cameraOffsetMs: 0, markerToWorldDeg: null });
    expect(metrics.baseline).toMatchObject({ matched: 2, maxTimeResidualMs: 0, returnErrorM: null, endpointErrorM: null });
    expect(metrics.marker.matched).toBe(0);
  });
});
