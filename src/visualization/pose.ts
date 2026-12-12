import { multiplyQuaternion } from '../core/samples';
import type { OrientationValue, Quat, Sample } from '../core/samples';
import { GAP_MS } from '../core/time';
import type { LiveOrientation } from '../recording/lab';

const half = Math.SQRT1_2;
export const qThreeFromWorld: Quat = [-half, 0, 0, half];

export function qThreeFromDevice(worldFromDevice: Quat): Quat {
  return multiplyQuaternion(qThreeFromWorld, worldFromDevice);
}

export function recordedPoseAt(
  rows: readonly Sample<OrientationValue>[], tMs: number,
): Sample<OrientationValue> | undefined {
  let match: Sample<OrientationValue> | undefined;
  for (const row of rows) {
    if (row.timeSource !== 'video-media' && row.tMs <= tMs && (!match || match.tMs <= row.tMs)) match = row;
  }
  return match && tMs - match.tMs <= GAP_MS ? match : undefined;
}

export function poseAngleIssue(orientation: Sample<OrientationValue> | undefined): '姿勢角が欠損' | '姿勢角を変換できません' | null {
  if (!orientation || orientation.value.qWorldFromDevice) return null;
  return orientation.value.angles.some((angle) => angle === null) ? '姿勢角が欠損' : '姿勢角を変換できません';
}

export function livePoseView(feed: LiveOrientation) {
  const permission = feed.permission?.state;
  const blocked = permission !== undefined && permission !== 'granted' && permission !== 'implicit';
  const observation = blocked ? undefined : feed.lastValid;
  const ageMs = observation ? Math.max(0, feed.tMs - observation.tMs) : null;
  let detail: string | null = null;
  if (feed.awaitingUpdate && observation) detail = '新しい観測を待機中';
  else detail = poseAngleIssue(feed.latest);
  const held = ageMs !== null && (ageMs > GAP_MS || detail !== null);
  const unavailable = !observation && !detail ? feed.silent ? '姿勢イベント未受信' : '姿勢イベント待ち' : null;
  return { observation, ageMs, held, detail, unavailable, blocked };
}
