import { multiplyQuaternion } from '../core/samples';
import type { OrientationValue, Quat, Sample } from '../core/samples';
import { GAP_MS } from '../core/time';

const half = Math.SQRT1_2;
export const qThreeFromWorld: Quat = [-half, 0, 0, half];

export function qThreeFromDevice(worldFromDevice: Quat): Quat {
  return multiplyQuaternion(qThreeFromWorld, worldFromDevice);
}

export function poseAt(
  rows: readonly Sample<OrientationValue>[], tMs: number, liveFromIndex: number | null,
): Sample<OrientationValue> | undefined {
  if (liveFromIndex !== null) {
    if (rows.length <= liveFromIndex) return;
    const latest = rows.at(-1);
    // Orientation can be reported on change. Silence alone does not invalidate the last observation.
    if (latest && latest.tMs <= tMs && latest.timeSource !== 'video-media') return latest;
    return;
  }
  let match: Sample<OrientationValue> | undefined;
  for (const row of rows) {
    if (row.timeSource !== 'video-media' && row.tMs <= tMs && (!match || match.tMs <= row.tMs)) match = row;
  }
  return match && tMs - match.tMs <= GAP_MS ? match : undefined;
}
