import type { KeyPointVector, Mat, MatVector, Size } from '@techstark/opencv-js';
import cvScriptUrl from '@techstark/opencv-js/dist/opencv.js?url';
import type { Vec3 } from '../estimation/inertial';
import { boardSpec, maxCalibrationViews, minCalibrationViews, validateCalibration } from './types';
import type { CalibrationView, FrameGeometry, Intrinsics, MarkerResult } from './types';

type Deletable = { delete(): void };
export type Own = <T extends Deletable>(object: T) => T;
type Dictionary = Deletable;
type Board = Deletable & { generateImage(size: Size, image: Mat, margin: number, border: number): void };
export type Cv = typeof import('@techstark/opencv-js') & {
  GFTTDetector: new (maxCorners: number, quality: number, minDistance: number, blockSize: number, harris: boolean, k: number) =>
    Deletable & { detect(image: Mat, keypoints: KeyPointVector): void };
  aruco_CharucoBoard: new (size: Size, square: number, marker: number, dictionary: Dictionary, ids: Mat) => Board;
  aruco_CharucoParameters: new () => Deletable;
  aruco_DetectorParameters: new () => Deletable & { cornerRefinementMethod: number };
  aruco_RefineParameters: new (minRepDistance: number, errorCorrectionRate: number, checkAllOrders: boolean) => Deletable;
  aruco_CharucoDetector: new (board: Board, charuco: Deletable, detector: Deletable, refine: Deletable) =>
    Deletable & { detectBoard(image: Mat, corners: Mat, ids: Mat, markerCorners: MatVector, markerIds: Mat): void };
  aruco_ArucoDetector: new (dictionary: Dictionary, detector: Deletable, refine: Deletable) =>
    Deletable & { detectMarkers(image: Mat, corners: MatVector, ids: Mat, rejected: MatVector): void };
  getPredefinedDictionary(id: number): Dictionary;
  generateImageMarker(dictionary: Dictionary, id: number, size: number, image: Mat, border: number): void;
  calibrateCameraExtended(model: MatVector, observations: MatVector, size: Size, intrinsic: Mat, distortion: Mat,
    rotations: MatVector, translations: MatVector, intrinsicError: Mat, extrinsicError: Mat, viewErrors: Mat): number;
  CORNER_REFINE_SUBPIX: number;
  DICT_4X4_50: number;
};

let cvPromise: Promise<Cv> | undefined;
function openCv(): Promise<Cv> {
  return cvPromise ??= (async () => {
    let cv: Cv;
    if (import.meta.env.SSR) {
      const moduleId = 'node:module';
      const { createRequire } = await import(/* @vite-ignore */ moduleId) as {
        createRequire(url: string): (id: string) => Promise<Cv>;
      };
      cv = await createRequire(import.meta.url)('@techstark/opencv-js');
    } else {
      await import(/* @vite-ignore */ new URL(cvScriptUrl, self.location.href).href);
      cv = await (globalThis as unknown as { cv: Promise<Cv> | Cv }).cv;
    }
    if (!cv?.calibrateCameraExtended || !cv.aruco_CharucoDetector || !cv.aruco_ArucoDetector || !cv.solvePnP ||
      !cv.solvePnPRefineLM || !cv.generateImageMarker) {
      throw new Error('OpenCV.js に校正・マーカー推定に必要な機能がありません。');
    }
    return cv;
  })();
}

export async function withCv<T>(action: (cv: Cv, own: Own) => T): Promise<T> {
  const cv = await openCv();
  const allocations: Deletable[] = [];
  try {
    return action(cv, (object) => { allocations.push(object); return object; });
  } finally {
    for (const object of allocations.reverse()) object.delete();
  }
}

function detectorOptions(cv: Cv, own: Own) {
  const dictionary = own(cv.getPredefinedDictionary(cv.DICT_4X4_50));
  const parameters = own(new cv.aruco_DetectorParameters());
  parameters.cornerRefinementMethod = cv.CORNER_REFINE_SUBPIX;
  return { dictionary, parameters, refine: own(new cv.aruco_RefineParameters(10, 3, true)) };
}

function board(cv: Cv, own: Own, dictionary: Dictionary) {
  return own(new cv.aruco_CharucoBoard(new cv.Size(boardSpec.columns, boardSpec.rows),
    0.03, 0.03 * boardSpec.markerRatio, dictionary, own(new cv.Mat())));
}

export function printPattern(markerId: number | null) {
  return withCv((cv, own) => {
    const dictionary = own(cv.getPredefinedDictionary(cv.DICT_4X4_50));
    const image = own(new cv.Mat());
    if (markerId === null) board(cv, own, dictionary).generateImage(new cv.Size(1130, 830), image, 40, 1);
    else cv.generateImageMarker(dictionary, markerId, 600, image, 1);
    return { width: image.cols, height: image.rows, pixels: new Uint8Array(image.data) };
  });
}

export function grayImage(cv: Cv, own: Own, image: ImageData): Mat {
  const rgb = own(cv.matFromImageData(image));
  const gray = own(new cv.Mat());
  cv.cvtColor(rgb, gray, cv.COLOR_RGBA2GRAY);
  return gray;
}

export function boardCorners(image: ImageData): Promise<CalibrationView | null> {
  return withCv((cv, own) => {
    const { dictionary, parameters, refine } = detectorOptions(cv, own);
    const detector = own(new cv.aruco_CharucoDetector(board(cv, own, dictionary),
      own(new cv.aruco_CharucoParameters()), parameters, refine));
    const corners = own(new cv.Mat());
    const ids = own(new cv.Mat());
    detector.detectBoard(grayImage(cv, own, image), corners, ids, own(new cv.MatVector()), own(new cv.Mat()));
    return ids.data32S.length < 8 ? null : { ids: Array.from(ids.data32S), pixels: Array.from(corners.data32F) };
  });
}

export function calibrate(geometry: FrameGeometry, squareM: number, views: readonly CalibrationView[]): Promise<Intrinsics> {
  if (views.length < minCalibrationViews || views.length > maxCalibrationViews || !Number.isFinite(squareM) || squareM < 0.003 || squareM > 1) {
    return Promise.reject(new Error('校正には異なる視点の画像8〜20枚と、印刷したマスの実測寸法が必要です。'));
  }
  return withCv((cv, own) => {
    const model = own(new cv.MatVector());
    const observations = own(new cv.MatVector());
    const columns = boardSpec.columns - 1;
    for (const view of views) {
      const object = view.ids.flatMap((id) => [(id % columns + 1) * squareM, (Math.floor(id / columns) + 1) * squareM, 0]);
      model.push_back(own(cv.matFromArray(view.ids.length, 1, cv.CV_32FC3, object)));
      observations.push_back(own(cv.matFromArray(view.ids.length, 1, cv.CV_32FC2, view.pixels)));
    }
    const intrinsic = own(new cv.Mat());
    const distortion = own(new cv.Mat());
    const errors = own(new cv.Mat());
    const rmsPx = cv.calibrateCameraExtended(model, observations, new cv.Size(geometry.width, geometry.height), intrinsic, distortion,
      own(new cv.MatVector()), own(new cv.MatVector()), own(new cv.Mat()), own(new cv.Mat()), errors);
    const k = intrinsic.data64F;
    return validateCalibration({
      schemaVersion: 1, id: globalThis.crypto.randomUUID(), geometry, fx: k[0], fy: k[4], cx: k[2], cy: k[5],
      distortion: Array.from(distortion.data64F).slice(0, 5), rmsPx, perViewErrorsPx: Array.from(errors.data64F), squareM, views: views.length,
    });
  });
}

function solve(cv: Cv, own: Own, corners: readonly number[], calibration: Intrinsics, markerSideM: number): MarkerResult {
  const result: MarkerResult = {
    status: 'invalid-pose', corners, reprojectionPx: null, alternateErrorPx: null, positionM: null, rotationMarkerFromCamera: null,
  };
  const minEdge = Math.min(...[0, 2, 4, 6].map((i) => Math.hypot(corners[i] - corners[(i + 2) % 8], corners[i + 1] - corners[(i + 3) % 8])));
  if (minEdge < 18) return { ...result, status: 'small-marker' };
  // IPPE_SQUARE requires these four points in this order. +X right, +Y up, +Z out of the marker.
  const r = markerSideM / 2;
  const object = [-r, r, 0, r, r, 0, r, -r, 0, -r, -r, 0];
  const model = own(cv.matFromArray(4, 1, cv.CV_32FC3, object));
  const image = own(cv.matFromArray(4, 1, cv.CV_32FC2, [...corners]));
  const { fx, fy, cx, cy, distortion } = calibration;
  const k = own(cv.matFromArray(3, 3, cv.CV_64F, [fx, 0, cx, 0, fy, cy, 0, 0, 1]));
  const d = own(cv.matFromArray(1, 5, cv.CV_64F, [...distortion]));
  const rv = own(new cv.Mat());
  const tv = own(new cv.Mat());
  if (!cv.solvePnP(model, image, k, d, rv, tv, false, cv.SOLVEPNP_IPPE_SQUARE)) return result;

  function candidate(rotation: Mat, translation: Mat) {
    const R = own(new cv.Mat());
    cv.Rodrigues(rotation, R);
    const m = Array.from(R.data64F);
    const t = Array.from(translation.data64F);
    if (![...m, ...t].every(Number.isFinite) || [0, 3, 6, 9].some((i) => m[6] * object[i] + m[7] * object[i + 1] + t[2] <= 0)) return null;
    const projection = own(new cv.Mat());
    cv.projectPoints(model, rotation, translation, k, d, projection);
    const pixels = projection.data32F;
    const error = Math.sqrt(corners.reduce((sum, value, i) => sum + (value - pixels[i]) ** 2, 0) / 4);
    return Number.isFinite(error) ? { m, t, error } : null;
  }
  const first = candidate(rv, tv);
  if (!first) return result;

  // The JS build exposes one IPPE solution. Refine a second start with its plane normal
  // reflected about the viewing ray, then check if two distinct fits explain the image.
  const alternate = reflectedCandidate(first.m, first.t);
  let second: ReturnType<typeof candidate> = null;
  if (alternate) {
    const rotation = own(cv.matFromArray(3, 3, cv.CV_64F, alternate));
    const altRv = own(new cv.Mat());
    const altTv = own(cv.matFromArray(3, 1, cv.CV_64F, first.t));
    cv.Rodrigues(rotation, altRv);
    cv.solvePnPRefineLM(model, image, k, d, altRv, altTv);
    second = candidate(altRv, altTv);
  }
  const best = second && second.error < first.error ? second : first;
  const other = best === first ? second : first;
  const fit = { ...result, reprojectionPx: best.error, alternateErrorPx: other?.error ?? null };
  if (best.error > 3) return { ...fit, status: 'poor-fit' };
  const distinct = other && best.m[2] * other.m[2] + best.m[5] * other.m[5] + best.m[8] * other.m[8] < Math.cos(8 * Math.PI / 180);
  if (other && distinct && other.error - best.error < 0.5) return { ...fit, status: 'ambiguous' };

  const { m, t } = best;
  const position = (column: number) => -(m[column] * t[0] + m[column + 3] * t[1] + m[column + 6] * t[2]);
  const positionM: Vec3 = [position(0), position(1), position(2)];
  return { ...fit, status: 'ok', positionM, rotationMarkerFromCamera: [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]] };
}

function reflectedCandidate(m: readonly number[], t: readonly number[]): number[] | null {
  const scale = Math.hypot(...t);
  const [tx, ty, tz] = t.map((value) => value / scale);
  const [x, y, z] = [m[2], m[5], m[8]];
  const dot = 2 * (x * tx + y * ty + z * tz);
  const [a, b, c] = [dot * tx - x, dot * ty - y, dot * tz - z];
  const [kx, ky, kz] = [y * c - z * b, z * a - x * c, x * b - y * a];
  const sin = Math.hypot(kx, ky, kz);
  if (sin < 1e-6 || !Number.isFinite(sin)) return null;
  const cos = x * a + y * b + z * c;
  const rotate = (column: number) => {
    const [u, v, w] = [m[column], m[column + 3], m[column + 6]];
    const [nx, ny, nz] = [kx / sin, ky / sin, kz / sin];
    const projection = (nx * u + ny * v + nz * w) * (1 - cos);
    return [u * cos + ky * w - kz * v + projection * nx,
      v * cos + kz * u - kx * w + projection * ny, w * cos + kx * v - ky * u + projection * nz];
  };
  const [u, v, w] = [rotate(0), rotate(1), rotate(2)];
  return [u[0], v[0], w[0], u[1], v[1], w[1], u[2], v[2], w[2]];
}

export function markerPose(image: ImageData, calibration: Intrinsics, markerId: number, markerSideM: number): Promise<MarkerResult> {
  return withCv((cv, own) => {
    const { dictionary, parameters, refine } = detectorOptions(cv, own);
    const detector = own(new cv.aruco_ArucoDetector(dictionary, parameters, refine));
    const corners = own(new cv.MatVector());
    const ids = own(new cv.Mat());
    detector.detectMarkers(grayImage(cv, own, image), corners, ids, own(new cv.MatVector()));
    const index = ids.data32S.indexOf(markerId);
    if (index < 0 || ids.data32S.lastIndexOf(markerId) !== index) {
      return { status: index < 0 ? 'not-found' : 'ambiguous', corners: null, reprojectionPx: null, alternateErrorPx: null, positionM: null, rotationMarkerFromCamera: null };
    }
    return solve(cv, own, Array.from(own(corners.get(index)).data32F), calibration, markerSideM);
  });
}
