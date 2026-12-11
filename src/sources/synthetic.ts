import { gyroRadians, orientationQuaternion } from '../core/samples';
import type { Axes, MotionValue, OrientationValue } from '../core/samples';

export const SYNTHETIC_INTERVAL_MS = 20;
export const SYNTHETIC_VERSION = 1;

export function syntheticValues(mode: 'still' | 'sine', step: number): { motion: MotionValue; orientation: OrientationValue } {
  const phase = 2 * Math.PI * (step * SYNTHETIC_INTERVAL_MS / 1000);
  // The analytic signals have a fixed zero phase and require no random generator.
  const gyroDegS: Axes = mode === 'still' ? [0, 0, 0] : [30 * Math.sin(phase), 18 * Math.sin(phase / 2), 10 * Math.sin(phase * 2)];
  const accel: Axes = mode === 'still' ? [0, 0, 0] : [1.5 * Math.sin(phase), Math.sin(phase / 2), 0.5 * Math.sin(phase * 2)];
  const angles: Axes = mode === 'still' ? [0, 0, 0] : [180 + 35 * Math.sin(phase / 2), 25 * Math.sin(phase), 15 * Math.sin(phase * 2)];
  return {
    motion: { gyroDegS, gyroRadS: gyroRadians(gyroDegS), accel, accelWithGravity: [accel[0], accel[1], (accel[2] ?? 0) + 9.80665], apiIntervalMs: null },
    orientation: { angles, absolute: false, qWorldFromDevice: orientationQuaternion(angles), screenAngleDeg: null },
  };
}

export function startSynthetic(mode: 'still' | 'sine', now: () => number,
  emit: (t: number, receivedMs: number, values: ReturnType<typeof syntheticValues>) => void): () => void {
  const start = now();
  let previous = -1;
  const tick = () => {
    const received = now();
    const step = Math.floor((received - start) / SYNTHETIC_INTERVAL_MS);
    if (step <= previous) return;
    previous = step;
    emit(start + step * SYNTHETIC_INTERVAL_MS, received, syntheticValues(mode, step));
  };
  const timer = setInterval(tick, SYNTHETIC_INTERVAL_MS);
  tick();
  return () => clearInterval(timer);
}
