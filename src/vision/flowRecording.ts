import { APP_VERSION } from '../recording/session';
import type { LeverArm } from '../estimation/vio';
import type { FlowCaptureDiagnostics, FlowObservation, FlowPurpose } from './flowTypes';
import type { AlignmentDiagnostics, Compensation, GyroAlignment, RotationPair } from './gyroAlignment';
import { correspondences } from './twoView';
import type { Intrinsics } from './types';

export interface FlowRun {
  id: string;
  sessionId: string;
  purpose: FlowPurpose;
  calibration: Intrinsics;
  alignment: GyroAlignment | null;
  leverArm?: LeverArm;
  alignmentEvaluation?: AlignmentDiagnostics;
  capture: FlowCaptureDiagnostics;
  rows: { observation: FlowObservation; compensation: Compensation | null; deliveryLagMs?: number }[];
}

export function rotationPairs(run: FlowRun): RotationPair[] {
  return run.rows.flatMap(({ observation: row }) =>
    row.previous?.clock === 'frame-callback' && row.frame.clock === 'frame-callback' && row.visualRotation ?
      [{ fromTMs: row.previous.tMs, toTMs: row.frame.tMs, camera2FromCamera1: row.visualRotation }] : []);
}

export function resultJson(run: FlowRun): string {
  return JSON.stringify({
    schemaVersion: 1, algorithmVersion: 1, appVersion: APP_VERSION, runId: run.id, sessionId: run.sessionId,
    purpose: run.purpose, cameraCalibration: run.calibration, alignment: run.alignment, leverArm: run.leverArm,
    alignmentEvaluation: run.alignmentEvaluation ?? null, scale: 'unknown',
    capture: run.capture,
    clock: 'session-relative ms; camera callback or poll time and separate video media clock; exposure time unknown',
    directionFrame: 'previous camera, +X right, +Y down, +Z forward',
    positionFrame: 'camera at first frame of each segment; bootstrap baseline 1 in arbitrary units; segments have independent origins and scales',
    algorithm: run.purpose === 'alignment' ? 'Shi-Tomasi, forward/backward pyramidal LK, rotation-only consensus' :
      'Shi-Tomasi, forward/backward pyramidal LK, normalized eight-point RANSAC, cheirality and reprojection, shared landmark PnP',
    rows: run.rows.map(({ observation, compensation, deliveryLagMs }) => {
      const { tracks, inlierIds, ...rest } = observation;
      return { ...rest, deliveryLagMs, tracked: tracks.length, inliers: inlierIds.length,
        compensation: compensation && { rawPx: compensation.rawPx, residualPx: compensation.residualPx,
          direction: compensation.direction, directionInliers: compensation.directionInliers } };
    }),
  }, null, 2);
}

export function featureCsv(run: FlowRun): string {
  const header = 'frame1,frame2,t1_ms,t2_ms,track_id,x1_px,y1_px,x2_px,y2_px,model_inlier';
  return [header, ...run.rows.flatMap(({ observation }) => {
    const { previous, frame, tracks, inlierIds } = observation;
    if (!previous) return [];
    const accepted = new Set(inlierIds);
    return tracks.map(({ id, from, to }) => [previous.seq, frame.seq, previous.tMs, frame.tMs, id,
      ...from, ...to, Number(accepted.has(id))].join(','));
  })].join('\n') + '\n';
}

export function flowCsv(run: FlowRun): string {
  const header = 'frame1,frame2,t1_ms,t2_ms,track_id,x1_undistorted_px,y1_undistorted_px,x2_undistorted_px,y2_undistorted_px,dx_px,dy_px,rotation_x2_px,rotation_y2_px,residual_dx_px,residual_dy_px';
  return [header, ...run.rows.flatMap(({ observation, compensation }) => {
    const { previous, frame, tracks } = observation;
    if (!previous) return [];
    const corrected = new Map(compensation?.tracks.map(({ id, predicted }) => [id, predicted]));
    return correspondences(tracks, run.calibration).map(({ id, pixel1, pixel2 }) => {
      const predicted = corrected.get(id);
      return [previous.seq, frame.seq, previous.tMs, frame.tMs, id, ...pixel1, ...pixel2, pixel2[0] - pixel1[0], pixel2[1] - pixel1[1],
        predicted?.[0], predicted?.[1], predicted ? pixel2[0] - predicted[0] : null, predicted ? pixel2[1] - predicted[1] : null].join(',');
    });
  })].join('\n') + '\n';
}
