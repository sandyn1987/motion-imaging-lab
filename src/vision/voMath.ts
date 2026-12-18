import type { Quat } from '../core/samples';
import type { Vec3 } from '../estimation/inertial';
import type { Intrinsics } from './types';

export type Point2 = readonly [number, number];
export type Rotation = readonly [Vec3, Vec3, Vec3];
export const identityRotation: Rotation = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
export const zero: Vec3 = [0, 0, 0];
export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const scale = (v: Vec3, s: number): Vec3 => [v[0] * s, v[1] * s, v[2] * s];
export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const unit = (v: Vec3): Vec3 => scale(v, 1 / Math.max(1e-15, Math.hypot(...v)));
export const apply = (r: Rotation, v: Vec3): Vec3 => [dot(r[0], v), dot(r[1], v), dot(r[2], v)];
export const transpose = (r: Rotation): Rotation => [[r[0][0], r[1][0], r[2][0]], [r[0][1], r[1][1], r[2][1]], [r[0][2], r[1][2], r[2][2]]];
export function compose(a: Rotation, b: Rotation): Rotation {
  const columns = transpose(b);
  const row = (v: Vec3): Vec3 => [dot(v, columns[0]), dot(v, columns[1]), dot(v, columns[2])];
  return [row(a[0]), row(a[1]), row(a[2])];
}

export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function rotationMatrix([x, y, z, w]: Quat): Rotation {
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
  ];
}

export function rotationVector(r: Rotation): Vec3 {
  const skew: Vec3 = [r[2][1] - r[1][2], r[0][2] - r[2][0], r[1][0] - r[0][1]];
  const sin = Math.hypot(...skew) / 2;
  const cos = (r[0][0] + r[1][1] + r[2][2] - 1) / 2;
  // The skew axis is ambiguous at pi. Keep large angular disagreements large.
  if (sin < 1e-9) return cos >= 0 ? zero : [Math.PI, 0, 0];
  return scale(skew, Math.atan2(sin, cos) / (2 * sin));
}

/** Jacobi eigensolver for the small real symmetric normal matrices in this module. */
export function symmetricEigen(matrix: number[][]): { value: number; vector: number[] }[] {
  const n = matrix.length;
  const a = matrix.map((row) => row.slice());
  const v: number[][] = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => Number(i === j)));
  for (let sweep = 0; sweep < 30; sweep++) {
    let change = 0;
    for (let p = 0; p < n - 1; p++) for (let q = p + 1; q < n; q++) {
      const apq = a[p][q];
      change = Math.max(change, Math.abs(apq));
      if (Math.abs(apq) <= 1e-13) continue;
      const angle = 0.5 * Math.atan2(2 * apq, a[q][q] - a[p][p]);
      const c = Math.cos(angle), s = Math.sin(angle);
      const [app, aqq] = [a[p][p], a[q][q]];
      a[p][p] = c * c * app - 2 * s * c * apq + s * s * aqq;
      a[q][q] = s * s * app + 2 * s * c * apq + c * c * aqq;
      a[p][q] = a[q][p] = 0;
      for (let k = 0; k < n; k++) {
        if (k !== p && k !== q) {
          const [akp, akq] = [a[k][p], a[k][q]];
          a[k][p] = a[p][k] = c * akp - s * akq;
          a[k][q] = a[q][k] = s * akp + c * akq;
        }
        const [vkp, vkq] = [v[k][p], v[k][q]];
        v[k][p] = c * vkp - s * vkq;
        v[k][q] = s * vkp + c * vkq;
      }
    }
    if (change < 1e-12) break;
  }
  return a.map((row, i) => ({ value: row[i], vector: v.map((axis) => axis[i]) })).sort((a, b) => b.value - a.value);
}

/** Orthogonal alignment mapping the first vector set into the second. */
export function alignDirections(pairs: readonly (readonly [Vec3, Vec3])[]): Rotation {
  const h = Array.from({ length: 3 }, () => [0, 0, 0]);
  for (const [from, to] of pairs) {
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) h[i][j] += from[i] * to[j];
  }
  const [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz]] = h;
  const [w, x, y, z] = symmetricEigen([
    [xx + yy + zz, yz - zy, zx - xz, xy - yx],
    [yz - zy, xx - yy - zz, xy + yx, zx + xz],
    [zx - xz, xy + yx, yy - xx - zz, yz + zy],
    [xy - yx, zx + xz, yz + zy, zz - xx - yy],
  ])[0].vector;
  return rotationMatrix([x, y, z, w]);
}

export function undistort(point: Point2, k: Intrinsics): Vec3 | null {
  const xd = (point[0] - k.cx) / k.fx, yd = (point[1] - k.cy) / k.fy;
  const [k1, k2, p1, p2, k3] = k.distortion;
  let x = xd, y = yd;
  for (let i = 0; i < 12; i++) {
    const r2 = x * x + y * y;
    const radial = 1 + r2 * (k1 + r2 * (k2 + r2 * k3));
    if (!Number.isFinite(radial) || radial < 0.1) return null;
    [x, y] = [(xd - 2 * p1 * x * y - p2 * (r2 + 2 * x * x)) / radial,
      (yd - p1 * (r2 + 2 * y * y) - 2 * p2 * x * y) / radial];
  }
  // Reject unstable inversions at edges of poorly constrained lens models.
  const r2 = x * x + y * y;
  const radial = 1 + r2 * (k1 + r2 * (k2 + r2 * k3));
  const error = Math.hypot((x * radial + 2 * p1 * x * y + p2 * (r2 + 2 * x * x) - xd) * k.fx,
    (y * radial + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y - yd) * k.fy);
  return error < 0.5 ? [x, y, 1] : null;
}

export function project(ray: Vec3, k: Intrinsics): Point2 | null {
  if (!(ray[2] > 1e-8)) return null;
  const pixel: Point2 = [k.fx * ray[0] / ray[2] + k.cx, k.fy * ray[1] / ray[2] + k.cy];
  return pixel.every(Number.isFinite) ? pixel : null;
}

export function projectDistorted(ray: Vec3, k: Intrinsics): Point2 | null {
  if (!(ray[2] > 1e-8)) return null;
  const x = ray[0] / ray[2], y = ray[1] / ray[2];
  const [k1, k2, p1, p2, k3] = k.distortion;
  const r2 = x * x + y * y;
  const radial = 1 + r2 * (k1 + r2 * (k2 + r2 * k3));
  return project([x * radial + 2 * p1 * x * y + p2 * (r2 + 2 * x * x),
    y * radial + p1 * (r2 + 2 * y * y) + 2 * p2 * x * y, 1], k);
}

export const distance = (a: Point2, b: Point2): number => Math.hypot(a[0] - b[0], a[1] - b[1]);

export function seededSampler(seed: number) {
  return (count: number, size: number): number[] => {
    const chosen = new Set<number>();
    while (chosen.size < size) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      chosen.add(Math.floor(seed / 4294967296 * count));
    }
    return [...chosen];
  };
}
