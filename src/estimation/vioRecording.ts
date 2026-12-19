import { timeSources } from '../core/samples';
import { APP_VERSION } from '../recording/session';
import type { Recordings } from '../recording/session';
import { maxFlowFrames } from '../vision/flowTypes';
import type { FlowFrame } from '../vision/flowTypes';
import { alignmentHoldout, GyroTimeline } from '../vision/gyroAlignment';
import type { GyroAlignment } from '../vision/gyroAlignment';
import type { Rotation } from '../vision/voMath';
import { median } from '../vision/voMath';
import { validLeverArm, validRotation, validVector, VioRun, vioSettings } from './vio';
import type { LeverArm, VioObservation } from './vio';

type ObjectValue = Record<string, unknown>;
const object = (v: unknown): v is ObjectValue => typeof v === 'object' && v !== null && !Array.isArray(v);
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const pair = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every(number) && v[0] <= v[1];
const count = (v: unknown): v is number => number(v) && Number.isSafeInteger(v) && v >= 0;
const ms = (v: unknown): v is number => number(v) && v >= 0;
const statuses: readonly VioObservation['status'][] = ['initializing', 'frame-gap', 'map-lost', 'ok', 'few-tracks',
  'weak-consensus', 'rotation-only', 'low-parallax', 'planar', 'pose-ambiguous'];

function checkedLeverArm(value: unknown): LeverArm | null {
  if (!object(value) || !validVector(value.deviceM) || !number(value.sigmaM)) return null;
  const lever = { deviceM: value.deviceM, sigmaM: value.sigmaM };
  return validLeverArm(lever) ? lever : null;
}

export function readLeverArm(raw: string | undefined, sessionId: string, calibrationId: string): LeverArm | null {
  if (!raw) return null;
  const value: unknown = JSON.parse(raw);
  if (!object(value) || value.schemaVersion !== 1 || value.sessionId !== sessionId || value.calibrationId !== calibrationId) return null;
  return checkedLeverArm(value.leverArm);
}

export function leverArmJson(leverArm: LeverArm, sessionId: string, calibrationId: string): string {
  return JSON.stringify({ schemaVersion: 1, appVersion: APP_VERSION, sessionId, calibrationId,
    method: 'manual measurement', direction: 'IMU center to optical center, device axes, meters', leverArm }, null, 2);
}

function checkedAlignment(value: unknown, sessionId: string, calibrationId: string): GyroAlignment | null {
  if (!object(value) || value.schemaVersion !== 1 || value.method !== 'rotation-only-image-vs-gyro-grid' ||
    value.sessionId !== sessionId || value.calibrationId !== calibrationId || value.cameraClock !== 'frame-callback' ||
    !timeSources.some((clock) => clock === value.gyroClock && (clock === 'event-timestamp' || clock === 'callback-monotonic')) ||
    !number(value.cameraToGyroOffsetMs) || Math.abs(value.cameraToGyroOffsetMs) > 200 ||
    !pair(value.plausibleOffsetMs) || value.plausibleOffsetMs[0] > value.cameraToGyroOffsetMs ||
    value.plausibleOffsetMs[1] < value.cameraToGyroOffsetMs || value.plausibleOffsetMs[1] - value.plausibleOffsetMs[0] > 60 ||
    !pair(value.comparisonOffsetMs) || value.comparisonOffsetMs[0] < -200 || value.comparisonOffsetMs[1] > 200 ||
    !validRotation(value.rotationCameraFromDevice) || !ms(value.rmsDeg) || value.rmsDeg > 2 || !ms(value.p90Deg) || value.p90Deg > 3 ||
    !Array.isArray(value.evaluationPairs) || value.evaluationPairs.length < 12 || value.evaluationPairs.length > maxFlowFrames ||
    !Array.isArray(value.offsetScores) || value.offsetScores.length > 41 || !value.offsetScores.every((score: unknown) =>
      object(score) && number(score.offsetMs) && Math.abs(score.offsetMs) <= 200 && ms(score.rmsDeg)) ||
    !value.evaluationPairs.every((item: unknown) => object(item) && ms(item.fromTMs) && ms(item.toTMs) &&
      item.toTMs > item.fromTMs && item.toTMs - item.fromTMs <= 480 && validRotation(item.camera2FromCamera1))) return null;
  return value as unknown as GyroAlignment;
}

function checkedFrame(value: unknown): FlowFrame | null {
  if (!object(value) || !count(value.seq) || !ms(value.tMs) ||
    (value.clock !== 'frame-callback' && value.clock !== 'video-poll') || !(value.mediaTimeS === null || ms(value.mediaTimeS)) ||
    !(value.presentedFrames === null || count(value.presentedFrames))) return null;
  return { seq: value.seq, tMs: value.tMs, clock: value.clock, mediaTimeS: value.mediaTimeS, presentedFrames: value.presentedFrames };
}

function checkedLocation(value: unknown): VioObservation['location'] {
  if (value === null) return null;
  if (!object(value) || !count(value.segment) || !validVector(value.position) || !count(value.inliers) ||
    !ms(value.reprojectionPx) || (value.source !== 'two-view' && value.source !== 'pnp') ||
    (value.rotationMapFromCamera !== undefined && !validRotation(value.rotationMapFromCamera))) throw new Error('軌道・姿勢の形式が無効です。');
  return { segment: value.segment, position: value.position, inliers: value.inliers, reprojectionPx: value.reprojectionPx,
    source: value.source, rotationMapFromCamera: (value.rotationMapFromCamera as Rotation | undefined) ?? null };
}

export interface VioInput {
  id: string;
  sessionId: string;
  calibrationId: string;
  alignment: GyroAlignment | null;
  capturedLeverArm: LeverArm | null;
  observations: VioObservation[];
}

export function readVioInput(raw: string, sessionId: string): VioInput {
  const value: unknown = JSON.parse(raw);
  if (!object(value) || value.schemaVersion !== 1 || value.sessionId !== sessionId || value.purpose !== 'odometry' ||
    typeof value.runId !== 'string' || !object(value.cameraCalibration) || typeof value.cameraCalibration.id !== 'string' ||
    !Array.isArray(value.rows) || value.rows.length > maxFlowFrames) throw new Error('同じセッションの画像推定記録が必要です。');
  const calibrationId = value.cameraCalibration.id;
  let previous: FlowFrame | null = null;
  const observations = value.rows.map((item: unknown): VioObservation => {
    if (!object(item) || typeof item.status !== 'string' || !statuses.includes(item.status as VioObservation['status']) ||
      !ms(item.processingMs)) throw new Error('画像推定記録の形式が無効です。');
    const frame = checkedFrame(item.frame);
    if (!frame || previous && (frame.tMs <= previous.tMs || frame.seq <= previous.seq)) throw new Error('画像記録の時刻または番号が無効です。');
    previous = frame;
    return { frame, status: item.status as VioObservation['status'], processingMs: item.processingMs, location: checkedLocation(item.location),
      deliveryLagMs: ms(item.deliveryLagMs) ? item.deliveryLagMs : undefined };
  });
  return { id: value.runId, sessionId, calibrationId, alignment: checkedAlignment(value.alignment, sessionId, calibrationId),
    capturedLeverArm: checkedLeverArm(value.leverArm), observations };
}

export function compareVio(run: VioRun) {
  const rows = run.rows;
  const timing = rows.filter((row) => row.timingClock !== null);
  const withImu = rows.filter((row) => row.imuPositionM !== null);
  const withVo = rows.filter((row) => row.visualPositionUnits !== null);
  const withVio = rows.filter((row) => row.positionM !== null);
  const latencies = rows.flatMap(({ deliveryLagMs }) => deliveryLagMs === null ? [] : [deliveryLagMs]).sort((a, b) => a - b);
  const image = rows.map((row) => row.imageProcessingMs).sort((a, b) => a - b);
  const fusion = rows.map((row) => row.fusionProcessingMs).sort((a, b) => a - b);
  const p90 = (values: number[]) => values.length ? values[Math.floor((values.length - 1) * 0.9)] : null;
  const intervals = rows.slice(1).map((row, i) => row.frame.tMs - rows[i].frame.tMs);
  const period = median(intervals.filter((dt) => dt > 0));
  return { total: rows.length, clockMatched: timing.length, imuAvailable: withImu.length, voAvailable: withVo.length,
    vioAvailable: withVio.length, framePeriodMs: period, frameGaps: intervals.filter((dt) => dt <= 0 || dt > vioSettings.maxVisualGapMs).length,
    imageP90Ms: p90(image), fusionP90Ms: p90(fusion), deliveryP90Ms: p90(latencies) };
}

export function analyzeVio(input: VioInput, recordings: Recordings, lever: LeverArm | null) {
  const holdout = input.alignment ? alignmentHoldout(input.alignment, new GyroTimeline(recordings.motion)) : null;
  const run = new VioRun(recordings, input.alignment, input.capturedLeverArm ?? lever,
    (holdout?.corrected.rms ?? 0) <= vioSettings.maxTimingHoldoutRmsDeg);
  for (const observation of input.observations) run.observe(observation,
    observation.deliveryLagMs === undefined ? null : observation.frame.tMs + observation.deliveryLagMs);
  return { run, holdout };
}

export function vioJson(input: Pick<VioInput, 'id' | 'sessionId' | 'calibrationId'>, run: VioRun,
  holdout: ReturnType<typeof alignmentHoldout> | null): string {
  return JSON.stringify({ schemaVersion: 1, algorithmVersion: 1, appVersion: APP_VERSION,
    runId: input.id, sessionId: input.sessionId, calibrationId: input.calibrationId, settings: vioSettings,
    model: 'local IMU-centered displacement and velocity in session world; visual position Kalman update and quaternion attitude correction',
    alignment: run.alignment, holdout, leverArm: run.leverArm, metrics: compareVio(run), rows: run.rows }, null, 2);
}
