import type { Vec3 } from '../estimation/inertial';
import type { Intrinsics } from './types';
import { add, alignDirections, apply, compose, cross, distance, dot, median, project, rotationVector, scale,
  seededSampler, symmetricEigen, transpose, undistort, unit } from './voMath';
import type { Point2, Rotation } from './voMath';

export type ImageTrack = { id: number; from: Point2; to: Point2 };
export type Correspondence = ImageTrack & { ray1: Vec3; ray2: Vec3; pixel1: Point2; pixel2: Point2 };
export type RelativePose = { rotation: Rotation; translation: Vec3 };
export type Landmark = { id: number; position: Vec3 };
export type TwoViewStatus = 'ok' | 'few-tracks' | 'weak-consensus' | 'rotation-only' | 'low-parallax' | 'planar' | 'pose-ambiguous';
export const minTracks = 16;
export const reprojectionThresholdPx = 2.5;
const minParallaxRad = Math.PI / 180 * 0.65;
const rotationTolerancePx = 1.65;

export function correspondences(tracks: readonly ImageTrack[], calibration: Intrinsics): Correspondence[] {
  return tracks.flatMap((track) => {
    const ray1 = undistort(track.from, calibration);
    const ray2 = undistort(track.to, calibration);
    const pixel1 = ray1 && project(ray1, calibration), pixel2 = ray2 && project(ray2, calibration);
    return ray1 && ray2 && pixel1 && pixel2 ? [{ ...track, ray1, ray2, pixel1, pixel2 }] : [];
  });
}

export function occupiedCells(pixels: readonly Point2[], { width, height }: Intrinsics['geometry']): number {
  return new Set(pixels.map(([x, y]) => Math.min(3, Math.max(0, Math.floor(x * 4 / width))) +
    4 * Math.min(2, Math.max(0, Math.floor(y * 3 / height))))).size;
}

function rotationFit(rows: readonly Correspondence[], k: Intrinsics, sample: ReturnType<typeof seededSampler>) {
  const vectors = rows.map(({ ray1, ray2 }) => [unit(ray1), unit(ray2)] as const);
  const board = (r: Rotation) => rows.flatMap(({ ray1, pixel2 }, i) => {
    const predicted = project(apply(r, ray1), k);
    return predicted && distance(predicted, pixel2) <= rotationTolerancePx ? [i] : [];
  });
  let fit = alignDirections(vectors);
  let indices = board(fit);
  for (let i = 0; i < 36 && indices.length < rows.length * 0.97; i++) {
    const r = alignDirections(sample(rows.length, 3).map((index) => vectors[index]));
    const consensus = board(r);
    if (consensus.length > indices.length) { indices = consensus; fit = r; }
  }
  if (indices.length >= 3) fit = alignDirections(indices.map((index) => vectors[index]));
  const inliers = board(fit);
  return { rotation: fit, inliers, fraction: inliers.length / rows.length };
}

function singularBasis(e: Rotation) {
  const [a, b] = symmetricEigen(compose(transpose(e), e).map((row) => [...row]));
  const v1 = a.vector as unknown as Vec3, v2 = b.vector as unknown as Vec3;
  const u1 = unit(apply(e, v1));
  const u2 = unit(apply(e, v2));
  if (b.value < 1e-16 || !Number.isFinite(b.value)) return null;
  return { u: transpose([u1, u2, cross(u1, u2)]), vt: [v1, v2, cross(v1, v2)] as Rotation };
}

function fitEssential(rows: readonly Correspondence[]): Rotation | null {
  function normalization(rays: readonly Vec3[]): Rotation {
    const [x, y] = scale(rays.reduce(add, [0, 0, 0]), 1 / rays.length);
    const meanDistance = rays.reduce((sum, ray) => sum + Math.hypot(ray[0] - x, ray[1] - y), 0) / rays.length;
    const s = Math.SQRT2 / Math.max(1e-9, meanDistance);
    return [[s, 0, -s * x], [0, s, -s * y], [0, 0, 1]];
  }
  const a = normalization(rows.map((row) => row.ray1)), b = normalization(rows.map((row) => row.ray2));
  const ata = Array.from({ length: 9 }, () => Array<number>(9).fill(0));
  for (const row of rows) {
    const x1 = apply(a, row.ray1), x2 = apply(b, row.ray2);
    const design = x2.flatMap((value) => x1.map((x) => value * x));
    for (let i = 0; i < 9; i++) for (let j = 0; j <= i; j++) {
      ata[i][j] += design[i] * design[j];
      ata[j][i] = ata[i][j];
    }
  }
  const eigen = symmetricEigen(ata);
  if (eigen[7].value < eigen[0].value * 1e-10) return null;
  const [xx, xy, xz, yx, yy, yz, zx, zy, zz] = eigen[8].vector;
  const unnormalized = compose(compose(transpose(b), [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz]]), a);
  const basis = singularBasis(unnormalized);
  return basis ? compose(compose(basis.u, [[1, 0, 0], [0, 1, 0], [0, 0, 0]]), basis.vt) : null;
}

function sampson(e: Rotation, et: Rotation, row: Correspondence): number {
  const [x, y, z] = apply(e, row.ray1), [a, b] = apply(et, row.ray2);
  const residual = dot(row.ray2, [x, y, z]);
  return residual * residual / Math.max(1e-16, x * x + y * y + a * a + b * b);
}

export function triangulate(row: Correspondence, pose: RelativePose, k: Intrinsics) {
  const camera2 = scale(apply(transpose(pose.rotation), pose.translation), -1);
  const a = unit(row.ray1), b = unit(apply(transpose(pose.rotation), row.ray2));
  const cosine = Math.min(1, Math.max(-1, dot(a, b)));
  const parallax = Math.acos(cosine);
  if (parallax < minParallaxRad || cosine <= 0) return null;
  const d1 = dot(a, camera2), d2 = dot(b, camera2);
  const denom = 1 - cosine * cosine;
  const depth1 = (d1 - cosine * d2) / denom, depth2 = (cosine * d1 - d2) / denom;
  if (depth1 <= 0 || depth2 <= 0) return null;
  const position = scale(add(scale(a, depth1), add(camera2, scale(b, depth2))), 0.5);
  const p1 = project(position, k);
  const p2 = project(add(apply(pose.rotation, position), pose.translation), k);
  if (!p1 || !p2) return null;
  const error = Math.max(distance(p1, row.pixel1), distance(p2, row.pixel2));
  return error <= reprojectionThresholdPx ? { id: row.id, position, error, parallax } : null;
}

export interface TwoViewResult {
  status: TwoViewStatus;
  pose: RelativePose | null;
  rotationOnly: Rotation | null;
  inlierIds: number[];
  pointCloud: Landmark[];
  parallaxDeg: number | null;
  reprojectionPx: number | null;
  rotationSupport: number | null;
  homographySupport: number | null;
  rotationDeg?: number;
}

export function estimateTwoView(rows: readonly Correspondence[], k: Intrinsics,
  homographySupport: () => number | null, options: { rotationHint?: Rotation | null; rotationEvaluation?: boolean } = {}): TwoViewResult {
  const out: TwoViewResult = { status: 'few-tracks', pose: null, rotationOnly: null, inlierIds: [],
    pointCloud: [], parallaxDeg: null, reprojectionPx: null, rotationSupport: null, homographySupport: null };
  if (rows.length < minTracks) return out;
  if (occupiedCells(rows.map((row) => row.from), k.geometry) < 5) return { ...out, status: 'weak-consensus' };
  const sample = seededSampler(0x51a7);
  const rotation = rotationFit(rows, k, sample);
  out.rotationSupport = rotation.fraction;
  if (rotation.fraction >= 0.88 && occupiedCells(rotation.inliers.map((i) => rows[i].from), k.geometry) >= 5) {
    const rotationDeg = Math.hypot(...rotationVector(rotation.rotation)) * 180 / Math.PI;
    const moving = rotationDeg > 0.35;
    return { ...out, status: moving ? 'rotation-only' : 'low-parallax', rotationDeg,
      inlierIds: rotation.inliers.map((i) => rows[i].id), rotationOnly: moving ? rotation.rotation : null };
  }
  if (options.rotationEvaluation) return { ...out, status: 'weak-consensus' };
  const { rotationHint } = options;
  if (rotationHint) {
    const supported = rows.filter(({ ray1, pixel2 }) => {
      const predicted = project(apply(rotationHint, ray1), k);
      return predicted && distance(predicted, pixel2) < 2.5;
    });
    if (supported.length >= rows.length * 0.78 && occupiedCells(supported.map((row) => row.from), k.geometry) >= 5) {
      return { ...out, status: 'rotation-only', inlierIds: supported.map(({ id }) => id) };
    }
  }
  const planar = homographySupport();
  out.homographySupport = planar;
  if (planar !== null && planar >= 0.89) return { ...out, status: 'planar' };

  const threshold = (1.7 / Math.sqrt(k.fx * k.fy)) ** 2;
  const consensus = (e: Rotation) => {
    const et = transpose(e);
    return rows.filter((row) => sampson(e, et, row) <= threshold);
  };
  let best: Rotation | null = null;
  let inliers: Correspondence[] = [];
  for (let i = 0; i < 128; i++) {
    const e = fitEssential(sample(rows.length, 8).map((index) => rows[index]));
    if (!e) continue;
    const group = consensus(e);
    if (group.length > inliers.length) { best = e; inliers = group; }
    if (inliers.length >= rows.length * 0.95) break;
  }
  if (!best || inliers.length < Math.max(minTracks, Math.ceil(rows.length * 0.58))) return { ...out, status: 'weak-consensus' };
  const refined = fitEssential(inliers);
  const accepted = refined && consensus(refined);
  if (refined && accepted && accepted.length >= inliers.length * 0.97) { best = refined; inliers = accepted; }
  out.inlierIds = inliers.map(({ id }) => id);
  if (occupiedCells(inliers.map((row) => row.from), k.geometry) < 5) return { ...out, status: 'weak-consensus' };

  const basis = singularBasis(best);
  if (!basis) return { ...out, status: 'pose-ambiguous' };
  const w: Rotation = [[0, -1, 0], [1, 0, 0], [0, 0, 1]];
  const t = transpose(basis.u)[2];
  const candidates = [w, transpose(w)].flatMap((middle) => [t, scale(t, -1)].map((translation) => {
    const pose = { rotation: compose(compose(basis.u, middle), basis.vt), translation };
    const points = inliers.flatMap((row) => {
      const point = triangulate(row, pose, k);
      return point ? [point] : [];
    });
    return { pose, points };
  })).sort((a, b) => b.points.length - a.points.length);
  const [first, second] = candidates;
  if (first.points.length < Math.max(12, inliers.length * 0.55)) return { ...out, status: 'low-parallax' };
  if (second.points.length > first.points.length * 0.25) return { ...out, status: 'pose-ambiguous' };
  return { ...out, status: 'ok', pose: first.pose, pointCloud: first.points.map(({ id, position }) => ({ id, position })),
    parallaxDeg: median(first.points.map(({ parallax }) => parallax * 180 / Math.PI)),
    reprojectionPx: median(first.points.map(({ error }) => error)) };
}
