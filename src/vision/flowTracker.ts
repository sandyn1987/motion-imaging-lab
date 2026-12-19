import type { Mat } from '@techstark/opencv-js';
import type { Vec3 } from '../estimation/inertial';
import { maxAlignmentRotationDeg, maxAlignmentSpanMs, maxFlowGapMs, minAlignmentRotationDeg } from './flowTypes';
import type { FlowFrame, FlowObservation, FlowPurpose } from './flowTypes';
import { MonocularMap } from './monocularMap';
import type { MapSolver } from './monocularMap';
import { grayImage, withCv } from './opencv';
import type { Cv, Own } from './opencv';
import { correspondences, estimateTwoView, occupiedCells } from './twoView';
import type { Correspondence, ImageTrack } from './twoView';
import type { Intrinsics } from './types';
import { add, apply, distance, median, project, projectDistorted, scale, transpose, undistort } from './voMath';
import type { Point2, Rotation } from './voMath';

type Feature = { id: number; pixel: Point2 };
type FrameFeatures = { frame: FlowFrame; features: Feature[] };
const featureLimit = 168;
const border = (p: Point2, width: number, height: number) =>
  p[0] >= 7 && p[1] >= 7 && p[0] < width - 7 && p[1] < height - 7;

function detect(cv: Cv, own: Own, gray: Mat, kept: readonly Feature[], nextId: () => number): Feature[] {
  const features = [...kept];
  if (features.length >= featureLimit * 0.8) return features;
  const detector = own(new cv.GFTTDetector(featureLimit * 3, 0.012, 7, 3, false, 0.04));
  const candidates = own(new cv.KeyPointVector());
  detector.detect(gray, candidates);
  const bins = Array<number>(12).fill(0);
  const cell = ([x, y]: Point2) => Math.floor(x * 4 / gray.cols) + 4 * Math.floor(y * 3 / gray.rows);
  for (const feature of kept) bins[cell(feature.pixel)]++;
  for (let i = 0; i < candidates.size() && features.length < featureLimit; i++) {
    const { x, y } = candidates.get(i).pt as { x: number; y: number };
    const pixel: Point2 = [x, y];
    if (!border(pixel, gray.cols, gray.rows) || bins[cell(pixel)] >= 17 ||
      features.some((feature) => distance(feature.pixel, pixel) < 8)) continue;
    features.push({ id: nextId(), pixel });
    bins[cell(pixel)]++;
  }
  return features;
}

function opticalFlow(cv: Cv, own: Own, previous: Mat, current: Mat, features: readonly Feature[], k: Intrinsics,
  rotationHint: Rotation | null): ImageTrack[] {
  if (!features.length) return [];
  const points = (pixels: readonly Point2[]) => own(cv.matFromArray(pixels.length, 1, cv.CV_32FC2, pixels.flat()));
  const initial = rotationHint && features.map(({ pixel }) => {
    const ray = undistort(pixel, k);
    const predicted = ray && projectDistorted(apply(rotationHint, ray), k);
    return predicted && border(predicted, current.cols, current.rows) ? predicted : pixel;
  });
  const next = initial ? points(initial) : own(new cv.Mat());
  const status = own(new cv.Mat()), error = own(new cv.Mat());
  const window = new cv.Size(21, 21);
  const criteria = new cv.TermCriteria(cv.TermCriteria_COUNT | cv.TermCriteria_EPS, 30, 0.01);
  const initialFlag = initial ? cv.OPTFLOW_USE_INITIAL_FLOW : 0;
  cv.calcOpticalFlowPyrLK(previous, current, points(features.map(({ pixel }) => pixel)), next, status, error, window, 3, criteria, initialFlag);
  const forward = features.flatMap(({ id, pixel: from }, i) => {
    const to: Point2 = [next.data32F[i * 2], next.data32F[i * 2 + 1]];
    return status.data[i] && error.data32F[i] <= 35 && border(to, current.cols, current.rows) ? [{ id, from, to }] : [];
  });
  if (!forward.length) return [];
  const back = initial ? points(forward.map(({ from }) => from)) : own(new cv.Mat());
  cv.calcOpticalFlowPyrLK(current, previous, points(forward.map(({ to }) => to)), back, status, error, window, 3, criteria, initialFlag);
  return forward.filter(({ from }, i) => status.data[i] && error.data32F[i] <= 35 &&
    distance(from, [back.data32F[i * 2], back.data32F[i * 2 + 1]]) <= 1.3);
}

function homographySupport(cv: Cv, own: Own, tracks: readonly Correspondence[]): number | null {
  const points = (pixels: readonly Point2[]) => own(cv.matFromArray(pixels.length, 1, cv.CV_32FC2, pixels.flat()));
  const mask = own(new cv.Mat());
  const transform = own(cv.findHomography(points(tracks.map(({ pixel1 }) => pixel1)),
    points(tracks.map(({ pixel2 }) => pixel2)), cv.RANSAC, 2, mask, 220, 0.99));
  if (transform.empty()) return null;
  return Array.from(mask.data).filter(Boolean).length / tracks.length;
}

function readRotation(matrix: Mat): Rotation {
  const [a, b, c, d, e, f, g, h, i] = matrix.data64F;
  return [[a, b, c], [d, e, f], [g, h, i]];
}

function mapSolver(cv: Cv, own: Own, k: Intrinsics): MapSolver {
  return (matches) => {
    const model = own(cv.matFromArray(matches.length, 1, cv.CV_32FC3, matches.flatMap(({ world }) => world)));
    const image = own(cv.matFromArray(matches.length, 1, cv.CV_32FC2, matches.flatMap(({ pixel }) => pixel)));
    const intrinsic = own(cv.matFromArray(3, 3, cv.CV_64F, [k.fx, 0, k.cx, 0, k.fy, k.cy, 0, 0, 1]));
    const empty = own(new cv.Mat()), rv = own(new cv.Mat()), tv = own(new cv.Mat()), indices = own(new cv.Mat());
    const ok = cv.solvePnPRansac(model, image, intrinsic, empty, rv, tv, false, 100, 2.5, 0.99, indices, cv.SOLVEPNP_EPNP);
    if (!ok || indices.rows < Math.max(12, Math.ceil(matches.length * 0.6))) return null;
    const accept = Array.from(indices.data32S, (index) => matches[index]);
    if (occupiedCells(accept.map(({ pixel }) => pixel), k.geometry) < 5) return null;
    const inlierModel = own(cv.matFromArray(accept.length, 1, cv.CV_32FC3, accept.flatMap(({ world }) => world)));
    const inlierImage = own(cv.matFromArray(accept.length, 1, cv.CV_32FC2, accept.flatMap(({ pixel }) => pixel)));
    cv.solvePnPRefineLM(inlierModel, inlierImage, intrinsic, empty, rv, tv);
    const matrix = own(new cv.Mat());
    cv.Rodrigues(rv, matrix);
    const rotation = readRotation(matrix);
    const translation: Vec3 = [tv.data64F[0], tv.data64F[1], tv.data64F[2]];
    const errors = accept.flatMap(({ world, pixel }) => {
      const p = project(add(apply(rotation, world), translation), k);
      return p ? [distance(p, pixel)] : [];
    });
    const reprojectionPx = median(errors);
    return errors.length === accept.length && reprojectionPx !== null && reprojectionPx <= 2
      ? { pose: { rotation, translation }, inliers: errors.length, reprojectionPx } : null;
  };
}

export class FlowTracker {
  private previous: (FrameFeatures & { gray: Uint8Array }) | null = null;
  private alignmentReference: FrameFeatures | null = null;
  private readonly map = new MonocularMap();
  private nextId = 1;

  constructor(private readonly calibration: Intrinsics, private readonly purpose: FlowPurpose = 'odometry') {}

  update(frame: FlowFrame, image: ImageData, rotationHint: Rotation | null = null): Promise<FlowObservation> {
    return withCv((cv, own) => {
      const started = performance.now();
      if (!cv.GFTTDetector || !cv.calcOpticalFlowPyrLK || !cv.findHomography || !cv.solvePnPRansac) {
        throw new Error('OpenCV.jsに画像追跡・PnPに必要な機能がありません。');
      }
      const k = this.calibration;
      if (k.geometry.width !== image.width || k.geometry.height !== image.height) throw new Error('画像サイズが内部校正と一致しません。');
      const gray = grayImage(cv, own, image);
      const previous = this.previous;
      const maxGap = this.purpose === 'alignment' ? maxAlignmentSpanMs : maxFlowGapMs;
      const gap = previous && (frame.tMs <= previous.frame.tMs || frame.tMs - previous.frame.tMs > maxGap ||
        frame.mediaTimeS <= previous.frame.mediaTimeS || frame.clock !== previous.frame.clock ||
        (frame.presentedFrames !== null && previous.frame.presentedFrames !== null && frame.presentedFrames <= previous.frame.presentedFrames));
      const nextId = () => this.nextId++;
      if (!previous || gap) {
        this.map.break();
        const features = detect(cv, own, gray, [], nextId);
        this.previous = { frame, gray: new Uint8Array(gray.data), features };
        this.alignmentReference = this.purpose === 'alignment' ? { frame, features } : null;
        return { frame, previous: null, status: gap ? 'frame-gap' : 'initializing', tracks: [], features: features.length,
          inlierIds: [], visualRotation: null, direction: null, location: null, flowPx: null, parallaxDeg: null,
          reprojectionPx: null, rotationSupport: null, homographySupport: null, processingMs: performance.now() - started };
      }
      const before = own(new cv.Mat(image.height, image.width, cv.CV_8UC1));
      before.data.set(previous.gray);
      const adjacentTracks = opticalFlow(cv, own, before, gray, previous.features, k, rotationHint);
      const features = detect(cv, own, gray, adjacentTracks.map(({ id, to }) => ({ id, pixel: to })), nextId);
      this.previous = { frame, gray: new Uint8Array(gray.data), features };
      const rotationEvaluation = this.purpose === 'alignment';
      // Track short adjacent steps while measuring rotation across a longer interval.
      const anchor = this.alignmentReference;
      const reference = rotationEvaluation && anchor && frame.tMs - anchor.frame.tMs <= maxAlignmentSpanMs ? anchor : previous;
      const referencePixels = reference === previous ? null : new Map(reference.features.map(({ id, pixel }) => [id, pixel]));
      const tracks = referencePixels ? adjacentTracks.flatMap(({ id, to }) => {
        const from = referencePixels.get(id);
        return from ? [{ id, from, to }] : [];
      }) : adjacentTracks;
      const pairs = correspondences(tracks, k);
      const motion = estimateTwoView(pairs, k, () => homographySupport(cv, own, pairs), { rotationHint, rotationEvaluation });
      const angle = motion.rotationDeg ?? 0;
      const accepted = angle >= minAlignmentRotationDeg && angle <= maxAlignmentRotationDeg;
      if (rotationEvaluation) {
        // Use non-overlapping accepted intervals and reacquire if tracking becomes unreliable.
        this.alignmentReference = accepted || angle > maxAlignmentRotationDeg ||
          motion.status === 'few-tracks' || motion.status === 'weak-consensus' ? { frame, features } : reference;
      }
      const location = rotationEvaluation ? null : this.map.observe(pairs, motion, k, mapSolver(cv, own, k));
      const direction = location?.directionFromPrevious ??
        (motion.pose && scale(apply(transpose(motion.pose.rotation), motion.pose.translation), -1));
      return { frame, previous: reference.frame, status: location ? 'ok' : motion.status === 'ok' ? 'map-lost' : motion.status,
        tracks, features: features.length, inlierIds: motion.inlierIds,
        visualRotation: !rotationEvaluation || accepted ? motion.rotationOnly : null, direction, location,
        flowPx: median(pairs.map(({ pixel1, pixel2 }) => distance(pixel1, pixel2))),
        parallaxDeg: motion.parallaxDeg, reprojectionPx: motion.reprojectionPx, rotationSupport: motion.rotationSupport,
        homographySupport: motion.homographySupport, processingMs: performance.now() - started,
        alignmentImage: rotationEvaluation ? { spanMs: frame.tMs - reference.frame.tMs, calibratedTracks: pairs.length,
          rotationDeg: motion.rotationDeg ?? null } : undefined };
    });
  }
}
