import { expect, it } from 'vitest';
import { Quaternion, Vector3 } from 'three';
import { orientationQuaternion } from '../src/core/samples';
import type { MotionValue, OrientationValue, Sample } from '../src/core/samples';
import { VioMotionEstimator } from '../src/estimation/motionEstimator';
import { VioRun } from '../src/estimation/vio';
import type { VioObservation } from '../src/estimation/vio';
import { leverArmJson, readLeverArm, readVioInput } from '../src/estimation/vioRecording';
import { Session } from '../src/recording/session';
import { CameraController } from '../src/simulation/cameraController';
import { HybridPosition, hybridDefaults } from '../src/simulation/hybridPosition';
import type { GyroAlignment } from '../src/vision/gyroAlignment';
import { add, apply, compose, identityRotation, rotationMatrix, scale, transpose } from '../src/vision/voMath';

const lever = { deviceM: [0.06, 0.015, 0] as const, sigmaM: 0.004 };
const extrinsic = [[0, 1, 0], [0, 0, -1], [-1, 0, 0]] as const;
const offset = -40;
const expectedScale = 0.4;
const tMotion = 3_000;

const qAt = (tMs: number) => orientationQuaternion([Math.max(0, tMs - tMotion) * 0.007, 0, 0])!;
const positionAt = (tMs: number, move: boolean): readonly [number, number, number] =>
  [move ? 0.4 * (Math.max(0, tMs - tMotion) / 1000) ** 2 : 0, 0, 0];

function fixture({ gap = false, move = true } = {}) {
  const alignment: GyroAlignment = { schemaVersion: 1, method: 'rotation-only-image-vs-gyro-grid',
    calibrationId: 'cal', sessionId: 's', cameraClock: 'frame-callback', gyroClock: 'event-timestamp',
    cameraToGyroOffsetMs: offset, plausibleOffsetMs: [offset - 10, offset + 10], comparisonOffsetMs: [-80, 0],
    rotationCameraFromDevice: extrinsic, pairCount: 12, evaluatedFromTMs: 100, evaluatedToTMs: 1000, rmsDeg: 0.2, p90Deg: 0.4,
    evaluationPairs: Array.from({ length: 12 }, (_, i) => ({
      fromTMs: 100 + i * 60, toTMs: 150 + i * 60, camera2FromCamera1: identityRotation,
    })),
    offsetScores: [{ offsetMs: offset, rmsDeg: 0.2 }],
    diagnostics: { visualPairs: 12, angleEligiblePairs: 12, gyroSamples: 600, maxMatchedPairs: 12, maxComparablePairs: 12, timingEvaluated: true },
  };
  const motion: Sample<MotionValue>[] = [];
  const orientation: Sample<OrientationValue>[] = [];
  for (let i = 0; i <= 600; i++) {
    const tMs = i * 10;
    if (gap && tMs > 5200 && tMs < 5340) continue;
    const origin = { seq: motion.length + 1, tMs, eventTimestampMs: tMs, timeSource: 'event-timestamp' as const, quality: 'valid' as const };
    const q = qAt(tMs);
    const accel = apply(transpose(rotationMatrix(q)), [move && tMs >= tMotion ? 0.8 : 0, 0, 0]);
    motion.push({ ...origin, callbackTMs: tMs + 2, value: { accel, accelWithGravity: add(accel, [0, 0, 9.81]),
      gyroRadS: [0, 0, tMs >= tMotion ? 7 * Math.PI / 180 : 0],
      gyroDegS: [0, 0, tMs >= tMotion ? 7 : 0], apiIntervalMs: 10 } });
    orientation.push({ ...origin, callbackTMs: tMs + 1, value: { qWorldFromDevice: q, angles: [0, 0, 0],
      absolute: false, screenAngleDeg: 0 } });
  }
  function observation(i: number, tMs = 2_800 + i * 200, extraM = 0): VioObservation {
    const r = rotationMatrix(qAt(tMs));
    const camera = add(add(positionAt(tMs, move), apply(r, lever.deviceM)), [0, extraM, 0]);
    return { frame: { clock: 'frame-callback', tMs: tMs - offset, mediaTimeS: tMs / 1000, presentedFrames: i + 1, seq: i + 1 },
      status: 'ok', processingMs: 12, location: { segment: 1, inliers: 40, reprojectionPx: 0.8, source: 'pnp',
        position: scale(apply(extrinsic, camera), 1 / expectedScale), rotationMapFromCamera: compose(extrinsic, compose(r, transpose(extrinsic))) } };
  }
  return { data: { motion, orientation, camera: [] }, alignment, observation };
}

it('recovers the scale and attitude of the IMU origin using corrected frame times and lever arm', () => {
  const { data, alignment, observation } = fixture();
  const run = new VioRun(data, alignment, lever);
  for (let i = 0; i < 14; i++) run.observe(observation(i));
  const row = run.rows[13];
  expect(row).toMatchObject({ tMs: 5400, frame: { tMs: 5440 }, status: 'valid', timingClock: 'event-timestamp' });
  expect(Math.abs(row.metric!.metersPerUnit / expectedScale - 1)).toBeLessThan(0.02);
  expect(row.metric?.holdoutRmsM).toBeLessThan(0.03);
  expect(row.positionM?.[0]).toBeCloseTo(positionAt(5400, true)[0], 1);
  expect(row.positionM?.[1]).toBeCloseTo(0, 2);
  expect(row.orientationWorldFromDevice?.[2]).toBeCloseTo(qAt(5400)[2], 3);
  expect(row.positionSigmaM?.every(Number.isFinite)).toBe(true);
  expect(run.observe(observation(14, 5600, 5)).status).toBe('innovation-rejected');
  expect(run.rows.at(-1)?.positionM).toBeNull();
});

it('withholds metric output for pure rotation, unknown lever arm, old visual poses, and discontinuous motion', () => {
  const stationary = fixture({ move: false });
  const pureRotation = new VioRun(stationary.data, stationary.alignment, lever);
  for (let i = 0; i < 14; i++) pureRotation.observe(stationary.observation(i));
  expect(pureRotation.rows.at(-1)).toMatchObject({ status: 'scale-unobservable', positionM: null });

  const { data, alignment, observation } = fixture({ gap: true });
  const run = new VioRun(data, alignment, lever);
  for (let i = 0; i < 12; i++) run.observe(observation(i));
  expect(run.rows.at(-1)?.status).toBe('valid');
  expect(run.observe(observation(12, 5260))).toMatchObject({ status: 'no-clock-match', positionM: null });
  expect(run.observe(observation(13, 5380))).toMatchObject({ status: 'no-imu-init', positionM: null });
  expect(new VioRun(data, alignment, null).observe(observation(0)).status).toBe('lever-arm-unknown');
  const view = observation(0);
  expect(new VioRun(data, alignment, lever).observe({ ...view, location: { ...view.location!, rotationMapFromCamera: null } }).status)
    .toBe('no-visual-pose');
  expect(new VioRun(data, alignment, lever).observe({ ...view, frame: { ...view.frame, clock: 'video-poll' } }).status).toBe('no-clock-match');
});

it('invalidates the live feed on loss and anchors position and rotation after tracking recovers', () => {
  const { data, alignment, observation } = fixture();
  const session = new Session({ sessionId: 's', sessionT0Ms: 0, timeOriginMs: 0,
    startUtc: '2026-12-19T00:00:00Z', userAgent: 'test', language: 'ja', initialScreenAngleDeg: null });
  const estimator = new VioMotionEstimator();
  const run = new VioRun(data, alignment, lever);
  const position = new Vector3();
  const controller = new CameraController({ positionM: [0, 0, 0], rotation: [0, 0, 0, 1] });
  controller.setMode('vio');
  const control = new HybridPosition(position);
  control.configure({ ...hybridDefaults, mode: 'always', estimator: 'vio' });
  for (let i = 0; i < 14; i++) run.observe(observation(i));
  function feed(row: ReturnType<VioRun['observe']>, origin = 'run', age = 100) {
    session.vioLive = { id: origin, row };
    const reading = estimator.read({ session, sessionTMs: row.frame.tMs + age, sensorsActive: true, markerRun: null, markerActive: false });
    const sample = reading.issue ? null : reading.sample;
    controller.observeVio(sample?.orientationWorldFromDevice ?
      { origin: sample.originId, seq: sample.seq, q: sample.orientationWorldFromDevice } : null);
    control.step(reading, new Quaternion(), 0.016);
    return reading;
  }
  const previous = run.rows[12], next = run.rows[13];
  expect(feed(previous).issue).toBeNull();
  expect(position.length()).toBe(0);
  expect(feed(next).issue).toBeNull();
  const savedPosition = position.clone(), savedRotation = controller.rotation.clone();
  expect(savedPosition.length()).toBeGreaterThan(0);
  expect(savedRotation.angleTo(new Quaternion())).toBeGreaterThan(0);
  expect(feed(next, 'run', 1200).issue).toBe('stale-sample');
  expect(position).toEqual(savedPosition);
  expect(feed(previous, 'new-run').issue).toBeNull();
  expect(position).toEqual(savedPosition);
  expect(controller.rotation).toEqual(savedRotation);
});

it('checks archive identity, accepts legacy positions without rotation, and validates lever units', () => {
  const { alignment, observation } = fixture();
  const row = observation(0);
  const content = { schemaVersion: 1, purpose: 'odometry', runId: 'r', sessionId: 's', cameraCalibration: { id: 'cal' },
    alignment, rows: [{ ...row, location: { ...row.location, rotationMapFromCamera: undefined } }] };
  expect(readVioInput(JSON.stringify(content), 's').observations[0].location?.rotationMapFromCamera).toBeNull();
  expect(readVioInput(JSON.stringify(content), 's').alignment?.cameraToGyroOffsetMs).toBe(offset);
  expect(() => readVioInput(JSON.stringify(content), 'different')).toThrow();
  expect(() => readVioInput(JSON.stringify({ ...content, rows: [row, row] }), 's')).toThrow();
  const raw = leverArmJson(lever, 's', 'cal');
  expect(readLeverArm(raw, 's', 'cal')).toEqual(lever);
  expect(readLeverArm(raw, 's', 'some-other-calibration')).toBeNull();
});
