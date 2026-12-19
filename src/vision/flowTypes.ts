import type { Vec3 } from '../estimation/inertial';
import type { FrameGeometry, Intrinsics } from './types';
import type { MapLocation } from './monocularMap';
import type { ImageTrack, TwoViewStatus } from './twoView';
import type { Rotation } from './voMath';

export const maxFlowFrames = 240;
export const flowPeriodMs = 200;
export const alignmentFlowPeriodMs = 100;
export const maxAlignmentSpanMs = 480;
export const minAlignmentRotationDeg = 0.8;
export const maxAlignmentRotationDeg = 35;
export const maxFlowGapMs = 950;
export const flowMaxEdge = 640;
export type FlowClock = 'frame-callback' | 'video-poll';
export type FlowPurpose = 'odometry' | 'alignment';
export interface FlowFrame {
  seq: number;
  tMs: number;
  mediaTimeS: number;
  presentedFrames: number | null;
  clock: FlowClock;
}

export interface FlowObservation {
  frame: FlowFrame;
  previous: FlowFrame | null;
  status: TwoViewStatus | 'initializing' | 'frame-gap' | 'map-lost';
  tracks: ImageTrack[];
  features: number;
  inlierIds: number[];
  visualRotation: Rotation | null;
  direction: Vec3 | null;
  location: MapLocation | null;
  flowPx: number | null;
  parallaxDeg: number | null;
  reprojectionPx: number | null;
  rotationSupport: number | null;
  homographySupport: number | null;
  alignmentImage?: {
    spanMs: number;
    calibratedTracks: number;
    rotationDeg: number | null;
  };
  processingMs: number;
}

export function flowCalibration(calibration: Intrinsics): Intrinsics {
  const { width, height } = calibration.geometry;
  const ratio = Math.min(1, flowMaxEdge / Math.max(width, height));
  const geometry: FrameGeometry = { ...calibration.geometry, width: Math.round(width * ratio), height: Math.round(height * ratio) };
  const sx = geometry.width / width, sy = geometry.height / height;
  return { ...calibration, geometry, fx: calibration.fx * sx, fy: calibration.fy * sy,
    cx: (calibration.cx + 0.5) * sx - 0.5, cy: (calibration.cy + 0.5) * sy - 0.5 };
}
