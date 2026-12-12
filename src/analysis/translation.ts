import { multiplyQuaternion, toRadians } from '../core/samples';
import type { Quat } from '../core/samples';
import type { InertialRow, Vec3 } from '../estimation/inertial';
import { rotateAxes } from '../processors/signal';
import type { MarkerRun } from '../vision/types';

export const methods = ['baseline', 'corrected', 'zupt', 'marker'] as const;
export type Method = typeof methods[number];
export interface ReferencePoint { readonly tMs: number; readonly positionM: Vec3 }
export interface Alignment {
  readonly toleranceMs: number;
  /** Add to a camera observation timestamp to place it on the reference/IMU clock. */
  readonly cameraOffsetMs: number;
  readonly markerToWorldDeg: Vec3 | null;
}

export function readReference(text: string): ReferencePoint[] {
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  if (lines[0]?.trim() === 't_ms,x_m,y_m,z_m') lines.shift();
  if (lines.length < 2 || lines.length > 100) throw new Error('独立基準は2〜100点を入力してください。');
  let previous = -Infinity;
  return lines.map((line, index) => {
    const cells = line.split(',').map((cell) => cell.trim());
    const [tMs, x, y, z] = cells.map(Number);
    if (cells.length !== 4 || cells.some((cell) => !cell) || ![tMs, x, y, z].every(Number.isFinite) ||
      tMs < 0 || tMs <= previous || Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) > 1000) {
      throw new Error(`基準の${index + 1}行目を確認してください。時刻は増加順、位置はm単位です。`);
    }
    previous = tMs;
    return { tMs, positionM: [x, y, z] };
  });
}

interface Position {
  readonly tMs: number;
  readonly positionM: Vec3 | null;
  readonly segment: number | null;
}

function closest<T extends { readonly tMs: number }>(points: readonly T[], t: number): T | undefined {
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (points[middle].tMs < t) low = middle + 1;
    else high = middle;
  }
  const before = points[low - 1];
  const after = points[low];
  if (before && (!after || t - before.tMs <= after.tMs - t)) return before;
  return after;
}

const subtract = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const magnitude = (a: Vec3): number => Math.hypot(...a);

function rotation([roll, pitch, yaw]: Vec3): Quat {
  const [a, b, c] = [roll, pitch, yaw].map((degree) => toRadians(degree) / 2);
  return multiplyQuaternion(multiplyQuaternion([0, 0, Math.sin(c), Math.cos(c)], [0, Math.sin(b), 0, Math.cos(b)]),
    [Math.sin(a), 0, 0, Math.cos(a)]);
}

export function positionsFor(inertial: readonly InertialRow[], marker: MarkerRun | null, method: Method, alignment: Alignment): Position[] {
  if (method !== 'marker') return inertial.map((row) => ({
    tMs: row.tMs, positionM: row[method]?.positionM ?? null, segment: row[method]?.segment ?? null,
  }));
  const q = alignment.markerToWorldDeg && rotation(alignment.markerToWorldDeg);
  return (marker?.rows ?? []).map((row) => ({
    tMs: row.tMs + alignment.cameraOffsetMs, segment: 1,
    positionM: row.positionM && q ? rotateAxes(row.positionM, q) as Vec3 : row.positionM,
  }));
}

export interface Metrics {
  readonly matched: number;
  readonly maxTimeResidualMs: number | null;
  readonly endDistanceErrorM: number | null;
  readonly endpointErrorM: number | null;
  readonly returnErrorM: number | null;
  readonly staticDriftM: number | null;
  readonly rmseM: number | null;
}

export function compareTranslation(
  inertial: readonly InertialRow[], marker: MarkerRun | null, reference: readonly ReferencePoint[], alignment: Alignment,
): Record<Method, Metrics> {
  const base = reference[0];
  const target = reference.at(-1);
  const returnToOrigin = base && target && magnitude(subtract(target.positionM, base.positionM)) < 1e-6;
  const staticTrial = base && reference.every((point) => magnitude(subtract(point.positionM, base.positionM)) < 1e-6);
  const evaluate = (method: Method): Metrics => {
    const points = positionsFor(inertial, marker, method, alignment).sort((a, b) => a.tMs - b.tMs);
    const fullAxes = method === 'corrected' || method === 'zupt' || (method === 'marker' && alignment.markerToWorldDeg !== null);
    const anchor = base && closest(points, base.tMs);
    const used = new Set<Position>();
    const errors = reference.flatMap((point, index) => {
      if (!anchor?.positionM || Math.abs(anchor.tMs - base.tMs) > alignment.toleranceMs) return [];
      const match = closest(points, point.tMs);
      if (!match?.positionM || match.segment !== anchor.segment || used.has(match)) return [];
      const delay = Math.abs(match.tMs - point.tMs);
      if (delay > alignment.toleranceMs) return [];
      used.add(match);
      const measured = subtract(point.positionM, base.positionM);
      const estimated = subtract(match.positionM, anchor.positionM);
      const distance = magnitude(estimated);
      return [{ index, delay, distance, distanceError: Math.abs(distance - magnitude(measured)), error: magnitude(subtract(estimated, measured)) }];
    });
    const last = errors.find(({ index }) => index === reference.length - 1);
    return {
      matched: errors.length, maxTimeResidualMs: errors.length ? Math.max(...errors.map(({ delay }) => delay)) : null,
      endDistanceErrorM: last?.distanceError ?? null, endpointErrorM: fullAxes ? last?.error ?? null : null,
      returnErrorM: returnToOrigin ? last?.distance ?? null : null,
      staticDriftM: staticTrial && errors.length > 1 ? Math.max(...errors.map(({ distance }) => distance)) : null,
      rmseM: fullAxes && errors.length >= 3 ? Math.sqrt(errors.reduce((sum, item) => sum + item.error ** 2, 0) / errors.length) : null,
    };
  };
  return { baseline: evaluate('baseline'), corrected: evaluate('corrected'), zupt: evaluate('zupt'), marker: evaluate('marker') };
}
