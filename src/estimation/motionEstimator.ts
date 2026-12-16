import type { TimeSource } from '../core/samples';
import type { Session } from '../recording/session';
import type { MarkerRun } from '../vision/types';
import { InertialRun } from './inertial';
import type { InertialRow, Vec3 } from './inertial';

export type EstimatorId = 'imu' | 'marker';

export interface MotionEstimate {
  readonly source: EstimatorId;
  readonly sessionId: string;
  readonly originId: string;
  readonly seq: number;
  readonly tMs: number;
  readonly timeSource: TimeSource | 'frame-callback' | 'video-poll';
  readonly frame: 'world' | 'marker';
  readonly scale: 'metric' | 'unknown';
  readonly quality: 'valid' | 'initializing' | 'invalid';
  readonly detail: InertialRow['status'] | MarkerRun['rows'][number]['status'];
  readonly positionM: Vec3 | null;
  readonly rotationMarkerFromCamera: readonly number[] | null;
  readonly marker?: { readonly id: number; readonly sideM: number; readonly calibrationId: string };
}

export type EstimateIssue = 'sensor-stopped' | 'marker-stopped' | 'awaiting-sample' | 'stale-sample' | 'bad-sample' | 'scale-unknown' | 'invalid-alignment';
export interface EstimateReading {
  readonly sample: MotionEstimate | null;
  readonly issue: EstimateIssue | null;
}

export interface EstimatorInput {
  readonly session: Session | null;
  readonly sessionTMs: number;
  readonly sensorsActive: boolean;
  readonly markerRun: MarkerRun | null;
  readonly markerActive: boolean;
}

export interface MotionEstimator {
  read(input: EstimatorInput, generation: number): EstimateReading;
}

export const imuMaxAgeMs = 250;
export const markerMaxAgeMs = 750;

const missing = (issue: EstimateIssue): EstimateReading => ({ sample: null, issue });

export class ImuMotionEstimator implements MotionEstimator {
  private session: Session | null = null;
  private generation = -1;
  private run: InertialRun | null = null;
  private origin = 0;

  read({ session, sensorsActive, sessionTMs }: EstimatorInput, generation: number): EstimateReading {
    if (!session || !sensorsActive) {
      this.run = null;
      return missing('sensor-stopped');
    }
    if (!this.run || session !== this.session || generation !== this.generation) {
      const data = session.recordings;
      this.run = new InertialRun(data, data.motion.length, Math.max(0, data.orientation.length - 2));
      this.session = session;
      this.generation = generation;
      this.origin++;
    }
    this.run.advance(128);
    const row = this.run.rows.at(-1);
    if (!row) return missing('awaiting-sample');
    const sample: MotionEstimate = {
      source: 'imu', sessionId: session.identity.sessionId, originId: `imu-${this.origin}-${row.zupt?.segment ?? 0}`,
      seq: row.seq, tMs: row.tMs, timeSource: row.timeSource, frame: 'world', scale: 'metric',
      quality: row.zupt ? 'valid' : row.status === 'calibrating' ? 'initializing' : 'invalid',
      detail: row.status, positionM: row.zupt?.positionM ?? null, rotationMarkerFromCamera: null,
    };
    return { sample, issue: sessionTMs - row.tMs > imuMaxAgeMs ? 'stale-sample' : null };
  }
}

export class MarkerMotionEstimator implements MotionEstimator {
  private run: MarkerRun | null = null;
  private origin = 0;

  read({ session, sessionTMs, markerRun, markerActive }: EstimatorInput): EstimateReading {
    if (!markerActive || !session || !markerRun || markerRun.sessionId !== session.identity.sessionId) return missing('marker-stopped');
    if (this.run !== markerRun) {
      this.run = markerRun;
      this.origin++;
    }
    const row = markerRun.rows.at(-1);
    if (!row) return missing('awaiting-sample');
    const sample: MotionEstimate = {
      source: 'marker', sessionId: markerRun.sessionId, originId: `marker-${this.origin}`,
      seq: markerRun.rows.length, tMs: row.tMs, timeSource: row.timeSource, frame: 'marker', scale: 'metric',
      quality: row.status === 'ok' ? 'valid' : 'invalid', detail: row.status, positionM: row.positionM,
      rotationMarkerFromCamera: row.rotationMarkerFromCamera,
      marker: { id: markerRun.markerId, sideM: markerRun.markerSideM, calibrationId: markerRun.calibration.id },
    };
    return { sample, issue: sessionTMs - row.tMs > markerMaxAgeMs ? 'stale-sample' : null };
  }
}
