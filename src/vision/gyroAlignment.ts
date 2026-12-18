import { multiplyQuaternion } from '../core/samples';
import type { MotionValue, Quat, Sample, TimeSource } from '../core/samples';
import type { Vec3 } from '../estimation/inertial';
import type { FlowFrame } from './flowTypes';
import type { Intrinsics } from './types';
import { correspondences, occupiedCells, triangulate } from './twoView';
import type { ImageTrack } from './twoView';
import { add, alignDirections, apply, compose, cross, distance, dot, median, project, rotationMatrix, rotationVector,
  scale, seededSampler, symmetricEigen, transpose, unit } from './voMath';
import type { Point2, Rotation } from './voMath';

const maxImuIntervalMs = 85;
const degrees = 180 / Math.PI;
const searchRadiusMs = 200;
const searchStepMs = 10;
const minPairs = 12;

type GyroRow = { tMs: number; rate: Vec3 };
type GyroSegment = { clock: TimeSource; rows: GyroRow[] };

export class GyroTimeline {
  private readonly segments: GyroSegment[] = [];

  constructor(rows: readonly Sample<MotionValue>[]) {
    let current: GyroSegment | undefined;
    let last: Sample<MotionValue> | undefined;
    for (const row of rows) {
      const [x, y, z] = row.value.gyroRadS;
      const eligible = ['event-timestamp', 'callback-monotonic', 'synthetic'].includes(row.timeSource) &&
        x !== null && y !== null && z !== null && [x, y, z, row.tMs].every(Number.isFinite);
      if (!eligible) { current = undefined; last = undefined; continue; }
      const dt = row.tMs - (last?.tMs ?? Infinity);
      if (!current || row.quality === 'discontinuity' || dt <= 0 || dt > maxImuIntervalMs ||
        row.seq !== (last?.seq ?? 0) + 1 || current.clock !== row.timeSource) {
        current = { clock: row.timeSource, rows: [] };
        this.segments.push(current);
      }
      current.rows.push({ tMs: row.tMs, rate: [x, y, z] });
      last = row;
    }
  }

  /** X in device frame at the first endpoint → X in device frame at the second endpoint. */
  rotation(from: number, to: number) {
    if (from >= to) return null;
    const covering = this.segments.filter(({ rows }) => rows[0].tMs <= from && rows.at(-1)!.tMs >= to);
    if (covering.length !== 1) return null;
    const { rows, clock } = covering[0];
    let lo = 0, hi = rows.length - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >>> 1;
      if (rows[m].tMs <= from) lo = m;
      else hi = m;
    }
    let q: Quat = [0, 0, 0, 1];
    for (let i = lo; i < rows.length - 1 && rows[i].tMs < to; i++) {
      const a = rows[i], b = rows[i + 1];
      const gap = b.tMs - a.tMs;
      const start = Math.max(a.tMs, from), end = Math.min(b.tMs, to);
      const dt = (end - start) / 1000;
      const fraction = ((start + end) / 2 - a.tMs) / gap;
      const rate = add(scale(a.rate, 1 - fraction), scale(b.rate, fraction));
      const norm = Math.hypot(...rate);
      if (norm > 1e-9) {
        const half = norm * dt / 2;
        const [x, y, z] = scale(rate, Math.sin(half) / norm);
        q = multiplyQuaternion(q, [x, y, z, Math.cos(half)]);
      }
    }
    const [x, y, z, w] = q;
    return { rotation: rotationMatrix([-x, -y, -z, w]), clock };
  }
}

export interface GyroAlignment {
  schemaVersion: 1;
  method: 'rotation-only-image-vs-gyro-grid';
  calibrationId: string;
  sessionId: string;
  cameraClock: 'frame-callback';
  gyroClock: TimeSource;
  cameraToGyroOffsetMs: number;
  plausibleOffsetMs: readonly [number, number];
  rotationCameraFromDevice: Rotation;
  pairCount: number;
  evaluatedFromTMs: number;
  evaluatedToTMs: number;
  rmsDeg: number;
  p90Deg: number;
  evaluationPairs: readonly RotationPair[];
  offsetScores: readonly { offsetMs: number; rmsDeg: number }[];
}

export type RotationPair = { fromTMs: number; toTMs: number; camera2FromCamera1: Rotation };

export function evaluateAlignment(input: readonly RotationPair[], gyro: GyroTimeline, calibrationId: string, sessionId: string): GyroAlignment {
  const pairs = input.filter(({ camera2FromCamera1 }) => {
    const angle = Math.hypot(...rotationVector(camera2FromCamera1)) * degrees;
    return angle >= 1.2 && angle <= 35;
  }).filter(({ fromTMs, toTMs }) => gyro.rotation(fromTMs - searchRadiusMs, toTMs + searchRadiusMs));
  if (pairs.length < minPairs) throw new Error('時間が対応した回転区間が不足しています。静止した模様の多いシーンで、2軸以上を速度を変えながら回してください。');
  const image = pairs.map(({ camera2FromCamera1 }) => rotationVector(camera2FromCamera1));
  const axes = image.map(unit);
  const covariance = [0, 1, 2].map((i) => [0, 1, 2].map((j) => axes.reduce((sum, axis) => sum + axis[i] * axis[j], 0)));
  const [first, second] = symmetricEigen(covariance);
  if (second.value < first.value * 0.12) throw new Error('回転軸が偏っています。端末の左右と上下など、異なる2軸以上で回転してください。');
  const candidates = [];
  for (let offset = -searchRadiusMs; offset <= searchRadiusMs; offset += searchStepMs) {
    const samples = pairs.map(({ fromTMs, toTMs }) => gyro.rotation(fromTMs + offset, toTMs + offset)!);
    const clock = samples[0].clock;
    if (!samples.every((row) => row.clock === clock)) continue;
    const directions = samples.map(({ rotation }, i) => [rotationVector(rotation), image[i]] as const);
    const fit = alignDirections(directions);
    const score = (rotation: Rotation) => samples.map((sample, i) => {
      const predicted = compose(compose(rotation, sample.rotation), transpose(rotation));
      return Math.hypot(...rotationVector(compose(transpose(predicted), pairs[i].camera2FromCamera1))) * degrees;
    });
    const residuals = score(fit).sort((a, b) => a - b);
    const rms = Math.sqrt(residuals.reduce((sum, error) => sum + error * error, 0) / residuals.length);
    candidates.push({ clock, offset, fit, rms, p90: residuals[Math.floor((residuals.length - 1) * 0.90)] });
  }
  candidates.sort((a, b) => a.rms - b.rms);
  const best = candidates[0];
  if (!best || best.rms > 2 || best.p90 > 3) throw new Error('画像回転とジャイロが十分に一致しません。実カメラ条件・端末の回し方・センサーの欠損を確認してください。');
  const plausible = candidates.filter(({ rms }) => rms <= best.rms + Math.max(0.12, best.rms * 0.2)).map(({ offset }) => offset);
  const earliest = Math.min(...plausible), latest = Math.max(...plausible);
  if (earliest === -searchRadiusMs || latest === searchRadiusMs || latest - earliest > 60) {
    throw new Error('時刻差を絞り込めません。回す速さを変え、止める・反転する動きを各軸で試してください。');
  }
  return { schemaVersion: 1, method: 'rotation-only-image-vs-gyro-grid', calibrationId, sessionId,
    cameraClock: 'frame-callback', gyroClock: best.clock, cameraToGyroOffsetMs: best.offset,
    plausibleOffsetMs: [earliest, latest], rotationCameraFromDevice: best.fit, pairCount: pairs.length,
    evaluatedFromTMs: pairs[0].fromTMs, evaluatedToTMs: pairs.at(-1)!.toTMs, rmsDeg: best.rms, p90Deg: best.p90,
    evaluationPairs: pairs, offsetScores: [...candidates].sort((a, b) => a.offset - b.offset).map(({ offset, rms }) =>
      ({ offsetMs: offset, rmsDeg: rms })) };
}

type CompensatedTrack = { id: number; from: Point2; to: Point2; predicted: Point2 };
export interface Compensation {
  rawPx: number | null;
  residualPx: number | null;
  direction: Vec3 | null;
  directionInliers: number;
  tracks: CompensatedTrack[];
}

export function gyroRotationFor(prev: FlowFrame | null, frame: FlowFrame, alignment: GyroAlignment, timeline: GyroTimeline): Rotation | null {
  if (!prev || prev.clock !== alignment.cameraClock || frame.clock !== alignment.cameraClock) return null;
  const offset = alignment.cameraToGyroOffsetMs;
  const imu = timeline.rotation(prev.tMs + offset, frame.tMs + offset);
  if (!imu || imu.clock !== alignment.gyroClock) return null;
  const axis = alignment.rotationCameraFromDevice;
  return compose(compose(axis, imu.rotation), transpose(axis));
}

export function compensatedTracks(tracks: readonly ImageTrack[], k: Intrinsics, rotation: Rotation, parallaxUsable: boolean): Compensation {
  const rows = correspondences(tracks, k);
  const vectors = rows.flatMap((row) => {
    const predicted = project(apply(rotation, row.ray1), k);
    return predicted ? [{ id: row.id, from: row.pixel1, to: row.pixel2, predicted }] : [];
  });
  const out: Compensation = { tracks: vectors, rawPx: median(vectors.map((v) => distance(v.from, v.to))),
    residualPx: median(vectors.map((v) => distance(v.predicted, v.to))), direction: null, directionInliers: 0 };
  if (!parallaxUsable || rows.length < 16) return out;
  const normals = rows.map((row) => cross(unit(apply(rotation, row.ray1)), unit(row.ray2)));
  const threshold = 1.8 / Math.sqrt(k.fx * k.fy);
  const sample = seededSampler(0x1723);
  let best: number[] = [];
  for (let i = 0; i < 48; i++) {
    const [a, b] = sample(normals.length, 2);
    const n = cross(normals[a], normals[b]);
    if (Math.hypot(...n) < 1e-6) continue;
    const v = unit(n);
    const indices = normals.flatMap((normal, j) => Math.abs(dot(normal, v)) <= threshold ? [j] : []);
    if (indices.length > best.length) best = indices;
  }
  if (best.length < Math.max(16, rows.length * 0.65) || occupiedCells(best.map((i) => rows[i].from), k.geometry) < 5) return out;
  const covariance = [0, 1, 2].map((i) => [0, 1, 2].map((j) => best.reduce((sum, index) => sum + normals[index][i] * normals[index][j], 0)));
  const eigen = symmetricEigen(covariance);
  if (eigen[1].value < 1e-5 || eigen[2].value > eigen[1].value * 0.25) return out;
  const v = eigen[2].vector as unknown as Vec3;
  const candidates = [v, scale(v, -1)].map((translation) => ({ translation,
    good: best.filter((i) => triangulate(rows[i], { rotation, translation }, k)).length })).sort((a, b) => b.good - a.good);
  if (candidates[0].good < Math.max(12, best.length * 0.6) || candidates[1].good > candidates[0].good * 0.25) return out;
  return { ...out, direction: scale(apply(transpose(rotation), candidates[0].translation), -1), directionInliers: candidates[0].good };
}
