import { describe, expect, it } from 'vitest';
import { Vector3 } from 'three';
import { orientationQuaternion } from '../src/core/samples';
import type { OrientationValue } from '../src/core/samples';
import { studio } from '../src/scenes/testStudio';
import { CameraController } from '../src/simulation/cameraController';
import type { OrientationObservation } from '../src/simulation/cameraController';

function observation(seq: number, yaw: number, screenAngleDeg = 0, sessionId = 'session-a'): OrientationObservation {
  const angles = [yaw, 90, 0] as const;
  const value: OrientationValue = { angles, qWorldFromDevice: orientationQuaternion(angles), absolute: false, screenAngleDeg };
  return { sessionId, held: false, sample: {
    seq, tMs: seq * 20, callbackTMs: seq * 20 + 1, eventTimestampMs: null, timeSource: 'synthetic', quality: 'valid', value,
  } };
}

const forward = (camera: CameraController) => new Vector3(0, 0, -1).applyQuaternion(camera.rotation);

describe('Ver.0.4 virtual camera', () => {
  it('preserves the selected view when enabling sync and turns a known 90 degrees without translation', () => {
    const camera = new CameraController(studio.initialCamera);
    camera.setMode('sensor');
    expect(camera.observe(observation(1, 12))).toBe(false);
    expect(forward(camera).toArray()).toEqual([0, 0, -1]);
    expect(camera.observe(observation(2, 102))).toBe(true);
    expect(forward(camera).x).toBeCloseTo(-1, 12);
    expect(forward(camera).z).toBeCloseTo(0, 12);
    expect(camera.snapshot.positionM).toEqual(studio.initialCamera.positionM);
  });

  it('holds missing data, then establishes a new reference when the screen or session changes', () => {
    const camera = new CameraController(studio.initialCamera);
    camera.setMode('sensor');
    camera.observe(observation(1, 0));
    camera.observe(observation(2, 25));
    const before = camera.rotation.clone();
    expect(camera.observe(null)).toBe(false);
    expect(camera.observe({ ...observation(3, 120), held: true })).toBe(false);
    expect(camera.observe(observation(4, 126, 90))).toBe(false);
    expect(camera.rotation.equals(before)).toBe(true);
    expect(camera.observe(observation(1, 10, 90, 'session-b'))).toBe(false);
    expect(camera.rotation.equals(before)).toBe(true);
  });

  it('moves in the horizontal heading of the camera and does not move when time resumes after a gap', () => {
    const camera = new CameraController(studio.initialCamera);
    camera.look(-Math.PI / 2, Math.PI / 4);
    expect(camera.move({ forward: 1, right: 0, up: 0 }, 0.1)).toBe(true);
    expect(camera.position.x).toBeCloseTo(0.15, 12);
    expect(camera.position.y).toBe(1.5);
    expect(camera.position.z).toBeCloseTo(5, 12);
    expect(camera.move({ forward: 0, right: 1, up: 0 }, 0.1)).toBe(true);
    expect(camera.position.z).toBeCloseTo(5.15, 12);
    expect(camera.move({ forward: 1, right: 0, up: 0 }, 1)).toBe(false);
    expect(camera.position.x).toBeCloseTo(0.15, 12);
  });

  it('resets position and orientation independently and keeps diagonal speed within the movement rate', () => {
    const camera = new CameraController(studio.initialCamera);
    const start = camera.position.clone();
    camera.look(-0.4, 0.2);
    const turn = camera.rotation.clone();
    camera.move({ forward: 1, right: 1, up: 0 }, 0.1);
    expect(camera.position.distanceTo(start)).toBeCloseTo(0.15, 12);
    camera.resetPosition();
    expect(camera.position.equals(start)).toBe(true);
    expect(camera.rotation.equals(turn)).toBe(true);
    camera.move({ forward: 0, right: 0, up: 1 }, 0.1);
    camera.resetRotation();
    expect(camera.position.y).toBeCloseTo(1.65, 12);
    expect(forward(camera).toArray()).toEqual([0, 0, -1]);
  });
});
