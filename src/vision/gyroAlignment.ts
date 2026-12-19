import { multiplyQuaternion } from '../core/samples';
import type { MotionValue, Quat, Sample, TimeSource } from '../core/samples';
import type { Vec3 } from '../estimation/inertial';
import type { FlowFrame } from './flowTypes';
import { maxAlignmentRotationDeg, minAlignmentRotationDeg } from './flowTypes';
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
const comparisonRadiusMs = 40;
export const minAlignmentPairs = 12;

type GyroRow = { tMs: number; rate: Vec3 };
type GyroSegment = { clock: TimeSource; rows: GyroRow[] };

export class GyroTimeline {
  private readonly segments: GyroSegment[] = [];
  private readonly maxSegmentEnd: number[];
  readonly usableSamples: number;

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
    this.usableSamples = this.segments.reduce((count, segment) => count + segment.rows.length, 0);
    this.segments.sort((a, b) => a.rows[0].tMs - b.rows[0].tMs);
    let end = -Infinity;
    this.maxSegmentEnd = this.segments.map(({ rows }) => (end = Math.max(end, rows.at(-1)!.tMs)));
  }

  private covering(from: number, to: number): GyroSegment | undefined {
    if (from >= to) return undefined;
    let found: GyroSegment | undefined;
    let lo = 0, hi = this.segments.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.segments[mid].rows[0].tMs <= from) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo - 1; i >= 0 && this.maxSegmentEnd[i] >= to; i--) {
      const segment = this.segments[i];
      if (segment.rows.at(-1)!.tMs < to) continue;
      if (found) return undefined;
      found = segment;
    }
    return found;
  }

  coveredClock(from: number, to: number): TimeSource | undefined {
    return this.covering(from, to)?.clock;
  }

  /** X in device frame at the first endpoint → X in device frame at the second endpoint. */
  rotation(from: number, to: number) {
    const segment = this.covering(from, to);
    if (!segment) return null;
    const { rows, clock } = segment;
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
  comparisonOffsetMs: readonly [number, number];
  diagnostics: AlignmentDiagnostics;
}

export type RotationPair = { fromTMs: number; toTMs: number; camera2FromCamera1: Rotation };

export interface AlignmentDiagnostics {
  visualPairs: number;
  angleEligiblePairs: number;
  gyroSamples: number;
  maxMatchedPairs: number;
  maxComparablePairs: number;
  timingEvaluated: boolean;
}

export class AlignmentError extends Error {
  constructor(message: string, readonly diagnostics: AlignmentDiagnostics) { super(message); }
}

export function eligibleRotationPairs(input: readonly RotationPair[]): RotationPair[] {
  return input.filter(({ camera2FromCamera1 }) => {
    const angle = Math.hypot(...rotationVector(camera2FromCamera1)) * degrees;
    return angle >= minAlignmentRotationDeg && angle <= maxAlignmentRotationDeg;
  });
}

function hasMultipleAxes(pairs: readonly RotationPair[]): boolean {
  const axes = pairs.map(({ camera2FromCamera1 }) => unit(rotationVector(camera2FromCamera1)));
  const covariance = [0, 1, 2].map((i) => [0, 1, 2].map((j) => axes.reduce((sum, axis) => sum + axis[i] * axis[j], 0)));
  const [first, second] = symmetricEigen(covariance);
  return second.value >= first.value * 0.12;
}

function fitAtOffset(pairs: readonly RotationPair[], gyro: GyroTimeline, offset: number) {
  const samples = pairs.map(({ fromTMs, toTMs }) => gyro.rotation(fromTMs + offset, toTMs + offset)!.rotation);
  const fit = alignDirections(samples.map((rotation, i) => [rotationVector(rotation), rotationVector(pairs[i].camera2FromCamera1)]));
  return { offset, fit, ...rotationResiduals(fit, pairs, samples) };
}

function rotationResiduals(fit: Rotation, pairs: readonly RotationPair[], samples: readonly Rotation[]) {
  const inverse = transpose(fit);
  const residuals = samples.map((sample, i) => {
    const predicted = compose(compose(fit, sample), inverse);
    return Math.hypot(...rotationVector(compose(transpose(predicted), pairs[i].camera2FromCamera1))) * degrees;
  }).sort((a, b) => a - b);
  const rms = Math.sqrt(residuals.reduce((sum, error) => sum + error * error, 0) / residuals.length);
  return { rms, p90: residuals[Math.floor((residuals.length - 1) * 0.90)] };
}

export function alignmentHoldout(alignment: GyroAlignment, timeline: GyroTimeline) {
  const { evaluationPairs, gyroClock, comparisonOffsetMs: [start, end] } = alignment;
  const cut = evaluationPairs[Math.floor(evaluationPairs.length * 2 / 3)]?.fromTMs;
  if (cut === undefined) return null;
  const training = evaluationPairs.filter(({ toTMs }) => toTMs <= cut);
  const test = evaluationPairs.filter(({ fromTMs }) => fromTMs >= cut + end - start);
  if (training.length < 7 || test.length < 3 || !hasMultipleAxes(training) ||
    ![...training, ...test].every(({ fromTMs, toTMs }) => timeline.coveredClock(fromTMs + start, toTMs + end) === gyroClock)) return null;
  const fits = [];
  for (let offset = start; offset <= end; offset += searchStepMs) fits.push(fitAtOffset(training, timeline, offset));
  const best = fits.reduce((a, b) => a.rms <= b.rms ? a : b);
  const samples = test.map(({ fromTMs, toTMs }) => timeline.rotation(fromTMs + best.offset, toTMs + best.offset)!.rotation);
  const atZero = test.map(({ fromTMs, toTMs }) => timeline.rotation(fromTMs, toTMs));
  const rotationDifferenceDeg = Math.hypot(...rotationVector(compose(transpose(alignment.rotationCameraFromDevice), best.fit))) * degrees;
  return { trainingPairs: training.length, testPairs: test.length, offsetMs: best.offset, rotationDifferenceDeg,
    corrected: rotationResiduals(best.fit, test, samples),
    uncorrected: atZero.every((row) => row?.clock === gyroClock) ?
      rotationResiduals(best.fit, test, atZero.map((row) => row!.rotation)) : null };
}

export function evaluateAlignment(input: readonly RotationPair[], gyro: GyroTimeline, calibrationId: string, sessionId: string): GyroAlignment {
  const pairs = eligibleRotationPairs(input);
  const diagnostics: AlignmentDiagnostics = { visualPairs: input.length, angleEligiblePairs: pairs.length,
    gyroSamples: gyro.usableSamples, maxMatchedPairs: 0, maxComparablePairs: 0, timingEvaluated: false };
  const fail = (message: string): never => { throw new AlignmentError(message, diagnostics); };
  if (pairs.length < minAlignmentPairs) {
    fail('画像で確認できた回転区間が不足しています。離れた位置にある模様を映し、端末の位置を保ってゆっくり回してください。');
  }
  if (gyro.usableSamples < 2) {
    fail('ジャイロの3軸を取得できていません。「端末センサー」で計測を開始し、角速度の値とSafariの許可を確認してください。');
  }

  const candidates: (ReturnType<typeof fitAtOffset> & {
    clock: TimeSource; pairs: RotationPair[]; comparison: readonly [number, number];
  })[] = [];
  diagnostics.timingEvaluated = true;
  for (let offset = -searchRadiusMs; offset <= searchRadiusMs; offset += searchStepMs) {
    const matched = new Map<TimeSource, number>();
    const common = new Map<TimeSource, RotationPair[]>();
    const comparison = [Math.max(-searchRadiusMs, offset - comparisonRadiusMs), Math.min(searchRadiusMs, offset + comparisonRadiusMs)] as const;
    const neighbors = Array.from({ length: (comparison[1] - comparison[0]) / searchStepMs + 1 }, (_, i) => comparison[0] + i * searchStepMs);
    for (const pair of pairs) {
      const clock = gyro.coveredClock(pair.fromTMs + offset, pair.toTMs + offset);
      if (!clock) continue;
      const count = (matched.get(clock) ?? 0) + 1;
      matched.set(clock, count);
      diagnostics.maxMatchedPairs = Math.max(diagnostics.maxMatchedPairs, count);
      // Compare nearby offsets using the same evidence, without requiring coverage at distant offsets.
      if (gyro.coveredClock(pair.fromTMs + comparison[0], pair.toTMs + comparison[1]) !== clock ||
        !neighbors.every((neighbor) => gyro.coveredClock(pair.fromTMs + neighbor, pair.toTMs + neighbor) === clock)) continue;
      const group = common.get(clock) ?? [];
      group.push(pair);
      common.set(clock, group);
    }
    for (const [clock, group] of common) {
      diagnostics.maxComparablePairs = Math.max(diagnostics.maxComparablePairs, group.length);
      if (group.length >= minAlignmentPairs && hasMultipleAxes(group)) {
        candidates.push({ ...fitAtOffset(group, gyro, offset), clock, pairs: group, comparison });
      }
    }
  }
  if (diagnostics.maxComparablePairs < minAlignmentPairs) {
    fail('ジャイロと連続して照合できる回転区間が不足しています。端末センサーを先に開始し、画像記録を止めるまで計測を続けてください。角速度の途切れも確認してください。');
  }
  candidates.sort((a, b) => a.rms - b.rms || b.pairs.length - a.pairs.length);
  const anchor = candidates[0];
  if (!anchor) return fail('回転軸が偏っています。左右と上下など、異なる2軸で速度を変えながら回してください。');
  const scores = [];
  for (let offset = anchor.comparison[0]; offset <= anchor.comparison[1]; offset += searchStepMs) {
    scores.push(fitAtOffset(anchor.pairs, gyro, offset));
  }
  const best = scores.reduce((best, row) => row.rms < best.rms ? row : best);
  if (best.rms > 2 || best.p90 > 3) fail('画像回転とジャイロが十分に一致しません。実カメラ条件・端末の回し方・センサーの欠損を確認してください。');
  const tolerance = best.rms + Math.max(0.12, best.rms * 0.2);
  const plausible = scores.filter(({ rms }) => rms <= tolerance).map(({ offset }) => offset);
  const earliest = Math.min(...plausible), latest = Math.max(...plausible);
  const competing = candidates.some((row) => row.clock === anchor.clock && row.pairs.length >= anchor.pairs.length * 0.8 &&
    row.rms <= tolerance && (row.offset < anchor.comparison[0] || row.offset > anchor.comparison[1]));
  if (competing || earliest === anchor.comparison[0] || latest === anchor.comparison[1] || latest - earliest > 60) {
    fail('時刻差を絞り込めません。回す速さを変え、止める・反転する動きを各軸で試してください。');
  }
  return { schemaVersion: 1, method: 'rotation-only-image-vs-gyro-grid', calibrationId, sessionId,
    cameraClock: 'frame-callback', gyroClock: anchor.clock, cameraToGyroOffsetMs: best.offset,
    plausibleOffsetMs: [earliest, latest], rotationCameraFromDevice: best.fit, pairCount: anchor.pairs.length,
    evaluatedFromTMs: anchor.pairs[0].fromTMs, evaluatedToTMs: anchor.pairs.at(-1)!.toTMs, rmsDeg: best.rms, p90Deg: best.p90,
    evaluationPairs: anchor.pairs, comparisonOffsetMs: anchor.comparison, diagnostics,
    offsetScores: scores.map(({ offset, rms }) =>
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
