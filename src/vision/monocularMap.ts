import type { Vec3 } from '../estimation/inertial';
import type { Intrinsics } from './types';
import { minTracks, triangulate } from './twoView';
import type { Correspondence, RelativePose, TwoViewResult } from './twoView';
import { add, apply, compose, dot, scale, transpose, unit } from './voMath';
import type { Point2, Rotation } from './voMath';

type MapMatch = { world: Vec3; pixel: Point2; id: number };
export type MapSolution = { pose: RelativePose; inliers: number; reprojectionPx: number };
export type MapSolver = (matches: readonly MapMatch[]) => MapSolution | null;
export type MapLocation = { segment: number; position: Vec3; inliers: number; reprojectionPx: number;
  source: 'two-view' | 'pnp'; directionFromPrevious: Vec3 | null; rotationMapFromCamera: Rotation };

function cameraCenter(pose: RelativePose): Vec3 {
  return scale(apply(transpose(pose.rotation), pose.translation), -1);
}

/** A segment has one arbitrary baseline. Subsequent positions are solved against its shared 3D points. */
export class MonocularMap {
  private readonly landmarks = new Map<number, Vec3>();
  private previousPose: RelativePose | null = null;
  private segment = 0;

  break(): void {
    this.landmarks.clear();
    this.previousPose = null;
  }

  observe(rows: readonly Correspondence[], pair: TwoViewResult, k: Intrinsics, solve: MapSolver): MapLocation | null {
    const previous = this.previousPose;
    this.previousPose = null;
    const matches = rows.flatMap(({ id, pixel2 }) => {
      const world = this.landmarks.get(id);
      return world ? [{ id, world, pixel: pixel2 }] : [];
    });
    const tracked = new Set(matches.map(({ id }) => id));
    for (const id of this.landmarks.keys()) if (!tracked.has(id)) this.landmarks.delete(id);
    if (matches.length < 12) this.break();
    if (!pair.pose && pair.status !== 'pose-ambiguous') return null;
    if (matches.length >= 12) {
      const result = solve(matches);
      if (result) {
        const position = cameraCenter(result.pose);
        let directionFromPrevious: Vec3 | null = null;
        if (previous) {
          const delta = apply(previous.rotation, add(position, scale(cameraCenter(previous), -1)));
          if (Math.hypot(...delta) < 0.025 || (pair.pose && dot(unit(delta), cameraCenter(pair.pose)) < 0.25)) {
            this.break();
            return null;
          }
          directionFromPrevious = unit(delta);
          const rotation = compose(result.pose.rotation, transpose(previous.rotation));
          const translation = add(result.pose.translation, scale(apply(rotation, previous.translation), -1));
          const inlierIds = new Set(pair.inlierIds);
          for (const row of rows) if (!this.landmarks.has(row.id) && inlierIds.has(row.id)) {
            const point = triangulate(row, { rotation, translation }, k);
            if (point) this.landmarks.set(point.id, apply(transpose(previous.rotation), add(point.position, scale(previous.translation, -1))));
          }
        }
        this.previousPose = result.pose;
        return { segment: this.segment, position, inliers: result.inliers, reprojectionPx: result.reprojectionPx,
          directionFromPrevious, source: 'pnp', rotationMapFromCamera: transpose(result.pose.rotation) };
      }
      this.break();
      return null;
    }
    if (!pair.pose || pair.pointCloud.length < minTracks) return null;
    // A fresh segment deliberately has an independent origin and scale.
    this.segment++;
    for (const point of pair.pointCloud) this.landmarks.set(point.id, point.position);
    this.previousPose = pair.pose;
    const position = cameraCenter(pair.pose);
    return { segment: this.segment, position, inliers: pair.pointCloud.length,
      reprojectionPx: pair.reprojectionPx ?? 0, source: 'two-view', directionFromPrevious: position,
      rotationMapFromCamera: transpose(pair.pose.rotation) };
  }
}

