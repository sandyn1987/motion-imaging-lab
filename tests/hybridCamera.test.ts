import { describe, expect, it } from 'vitest';
import { Quaternion, Vector3 } from 'three';
import { orientationQuaternion } from '../src/core/samples';
import { ImuMotionEstimator } from '../src/estimation/motionEstimator';
import type { EstimateReading, MotionEstimate } from '../src/estimation/motionEstimator';
import { HybridTrace } from '../src/recording/hybridTrace';
import { Session } from '../src/recording/session';
import { hybridDefaults, HybridPosition } from '../src/simulation/hybridPosition';
import type { LocalMode, LocalProfile } from '../src/simulation/hybridPosition';

const view = new Quaternion();
const read = (seq: number, positionM: MotionEstimate['positionM'], fields: Partial<MotionEstimate> = {}): EstimateReading => ({
  issue: null, sample: {
    source: 'imu', sessionId: 'session', originId: 'imu-1', seq, tMs: seq * 20, timeSource: 'synthetic',
    frame: 'world', scale: 'metric', quality: 'valid', detail: 'moving', positionM, rotationMarkerFromCamera: null,
    ...fields,
  },
});

describe('Ver.0.5 hybrid camera position', () => {
  it.each([
    ['always', 'precision'], ['always', 'experience'], ['button', 'precision'], ['button', 'experience'],
  ] as const)('runs the %s / %s combination and preserves the uncorrected estimate', (mode: LocalMode, profile: LocalProfile) => {
    const position = new Vector3(0, 1.5, 5);
    const control = new HybridPosition(position);
    const moving = read(2, [2, 3, 0]);
    expect(control.step(moving, view, 0.02)).toBe(false);
    control.configure({ ...hybridDefaults, mode, profile });
    if (mode === 'button') {
      expect(control.step(moving, view, 0.02)).toBe(false);
      control.toggle();
    }
    control.step(read(1, [0, 0, 0]), view, 0.02);
    expect(control.step(moving, view, 0.02)).toBe(true);
    expect(control.snapshot.state).toBe('active');
    expect(control.snapshot.observation?.positionM).toEqual([2, 3, 0]);
    expect(control.snapshot.estimatedDeltaM![0]).toBeCloseTo(2);
    expect(control.snapshot.estimatedDeltaM![2]).toBeCloseTo(-3);
    if (profile === 'precision') {
      expect(position.x).toBeCloseTo(2);
      expect(position.z).toBeCloseTo(2);
    } else {
      for (let i = 0; i < 70; i++) control.step(moving, view, 0.02);
      const size = Math.hypot(...control.snapshot.appliedDeltaM);
      expect(size).toBeLessThanOrEqual(hybridDefaults.radiusM);
      expect(size).toBeCloseTo(hybridDefaults.radiusM, 2);
    }
  });

  it('holds position through dropout and changed origins, and rejects unknown scale', () => {
    const position = new Vector3(0, 0, 0);
    const control = new HybridPosition(position);
    control.configure({ ...hybridDefaults, mode: 'always' });
    control.step(read(1, [0, 0, 0]), view, 0.02);
    control.step(read(2, [0.2, 0, 0]), view, 0.02);
    control.step({ sample: null, issue: 'stale-sample' }, view, 0.02);
    expect(control.snapshot).toMatchObject({ state: 'lost', issue: 'stale-sample', estimatedDeltaM: null });
    expect(position.x).toBeCloseTo(0.2);
    control.step(read(3, null, { scale: 'unknown' }), view, 0.02);
    expect(control.snapshot.issue).toBe('scale-unknown');
    control.step(read(4, [30, 0, 0]), view, 0.02);
    expect(position.x).toBeCloseTo(0.2);
    control.step(read(5, [40, 0, 0], { originId: 'imu-2' }), view, 0.02);
    expect(position.x).toBeCloseTo(0.2);
    control.step(read(6, [40.25, 0, 0], { originId: 'imu-2' }), view, 0.02);
    expect(position.x).toBeCloseTo(0.45);
  });

  it('anchors a marker switch to the displayed position and maps the camera optical axes at the anchor', () => {
    const position = new Vector3(1, 2, 3);
    const control = new HybridPosition(position);
    control.configure({ ...hybridDefaults, mode: 'always' });
    control.step(read(1, [0, 0, 0]), view, 0.02);
    control.step(read(2, [1, 0, 0]), view, 0.02);
    control.configure({ ...control.settings, estimator: 'marker' });
    const r = [1, 0, 0, 0, -1, 0, 0, 0, -1];
    const marker = (seq: number, x: number) => read(seq, [x, 0, 0.5], {
      source: 'marker', originId: 'marker-1', frame: 'marker', timeSource: 'frame-callback', rotationMarkerFromCamera: r,
    });
    control.step(marker(1, 7), view, 0.02);
    expect(position.toArray()).toEqual([2, 2, 3]);
    control.step(marker(2, 7.25), view, 0.02);
    expect(position.x).toBeCloseTo(2.25);
    control.reinitialize();
    expect(position.x).toBeCloseTo(2.25);
  });

  it('stops button tracking during manual motion and keeps estimate and control records separate', () => {
    const position = new Vector3(0, 0, 0);
    const control = new HybridPosition(position);
    const trace = new HybridTrace('2026-12-16T00:00:00Z', 100);
    control.configure({ ...hybridDefaults, mode: 'button' });
    control.toggle();
    control.step(read(1,[0,0,0]), view, 0.02);
    control.step(read(2,[1,0,0]), view, 0.02);
    trace.append(control.snapshot, 110, 'session', 40);
    expect(position.x).toBeCloseTo(1);
    control.setManual(true);
    position.z += 2;
    control.manualPositionChanged();
    control.setManual(false);
    expect(control.snapshot.state).toBe('paused');
    expect(control.step(read(3,[50,0,0]), view, 0.02)).toBe(false);
    trace.append(control.snapshot, 120, 'session', 60, 'manual-end');
    expect(JSON.parse(trace.export('0.5.0'))).toMatchObject({
      estimates: [{ seq: 2, frame: 'world', positionM: [1,0,0] }],
      control: [{ event: 'state', cameraPositionM: [1,0,0] },
        { event: 'manual-end', state: 'paused', basePositionM: [1,0,2], appliedDeltaM: [0,0,0] }],
    });
  });
});

describe('live IMU adapter', () => {
  it('restarts with fresh static calibration and reports a stopped source', () => {
    const session = new Session({ sessionId: 's', sessionT0Ms: 0, startUtc: '2026-12-16T00:00:00Z',
      timeOriginMs: 0, userAgent: 'test', language: 'ja', initialScreenAngleDeg: 0 });
    const imu = new ImuMotionEstimator();
    const input = { session, sessionTMs: 0, sensorsActive: true, markerRun: null, markerActive: false };
    const append = (tMs: number, x = 0) => {
      const time = { timeSource: 'synthetic' as const, tMs, callbackTMs: tMs + 1, eventTimestampMs: null };
      session.addOrientation(time, { angles: [0, 0, 0], absolute: false, qWorldFromDevice: orientationQuaternion([0,0,0]), screenAngleDeg: 0 }, false);
      session.addMotion({ ...time, callbackTMs: tMs + 2 }, { accel: [x,0,0], accelWithGravity: [x,0,9.81], gyroRadS: [0,0,0],
        gyroDegS: [0,0,0], apiIntervalMs: 100 }, false);
      input.sessionTMs = tMs + 2;
    };
    for (let tMs = 100; tMs <= 2500; tMs += 100) append(tMs);
    expect(imu.read(input, 1).sample).toBeNull();
    append(2600);
    expect(imu.read(input, 1).sample?.quality).toBe('initializing');
    for (let tMs = 2700; tMs <= 4600; tMs += 100) append(tMs);
    expect(imu.read(input, 1).sample?.quality).toBe('valid');
    append(4700, 1);
    expect(imu.read(input, 1).sample?.positionM?.[0]).toBeGreaterThan(0);
    expect(imu.read({ ...input, sensorsActive: false }, 1).issue).toBe('sensor-stopped');
    expect(imu.read(input, 2).issue).toBe('awaiting-sample');
  });
});
