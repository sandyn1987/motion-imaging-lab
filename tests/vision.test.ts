import { describe, expect, it } from 'vitest';
import { boardCorners, calibrate, markerPose, printPattern } from '../src/vision/opencv';
import { readMarkerRun, sameGeometry, validateCalibration } from '../src/vision/types';
import type { CalibrationView, FrameGeometry, Intrinsics } from '../src/vision/types';

function rgba(width: number, height: number, shade: (x: number, y: number) => number): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const gray = shade(x, y);
    data.set([gray, gray, gray, 255], (y * width + x) * 4);
  }
  return { width, height, data, colorSpace: 'srgb' };
}

const geometry: FrameGeometry = {
  width: 640, height: 480, sourceWidth: 640, sourceHeight: 480, cameraId: 'fixture', facing: 'environment',
  zoom: null, resizeMode: null, screenAngleDeg: 0,
};
const ideal: Intrinsics = {
  schemaVersion: 1, id: 'fixture', geometry, fx: 600, fy: 600, cx: 320, cy: 240, distortion: [0, 0, 0, 0, 0],
  rmsPx: 0, squareM: 0.03, views: 8, perViewErrorsPx: Array(8).fill(0),
};

describe('OpenCV.js calibration and ArUco reference', () => {
  it('recognizes the generated ChArUco board and solves known camera intrinsics', async () => {
    const image = await printPattern(null);
    const detected = await boardCorners(rgba(image.width, image.height, (x, y) => image.pixels[y * image.width + x]));
    expect(detected?.ids.length).toBe(24);

    const views: CalibrationView[] = Array.from({ length: 10 }, (_, index) => {
      const ids = Array.from({ length: 24 }, (_, id) => id);
      const a = (index % 5 - 2) * 0.17;
      const b = (index * 3 % 7 - 3) * 0.12;
      const pixels = ids.flatMap((id) => {
        const x = (id % 6 + 1) * ideal.squareM - 0.10;
        const y = (Math.floor(id / 6) + 1) * ideal.squareM - 0.07;
        const rx = Math.cos(b) * x + Math.sin(b) * Math.sin(a) * y + (index % 3 - 1) * 0.06;
        const ry = Math.cos(a) * y + (index % 4 - 1.5) * 0.03;
        const z = -Math.sin(b) * x + Math.cos(b) * Math.sin(a) * y + 0.45 + 0.035 * index;
        return [ideal.cx + ideal.fx * rx / z, ideal.cy + ideal.fy * ry / z];
      });
      return { ids, pixels };
    });
    const calibration = await calibrate(geometry, ideal.squareM, views);
    expect(calibration.fx).toBeCloseTo(ideal.fx, 1);
    expect(calibration.fy).toBeCloseTo(ideal.fy, 1);
    expect(calibration.rmsPx).toBeLessThan(0.002);
    expect(calibration.perViewErrorsPx).toHaveLength(10);
    expect(sameGeometry(calibration.geometry, { ...geometry, screenAngleDeg: 90 })).toBe(false);
    expect(() => validateCalibration({ ...calibration, fx: 0 })).toThrow();
  }, 15_000);

  it('shows lost tracking and converts an ideal marker pose to metric marker coordinates', async () => {
    const pattern = await printPattern(49);
    const image = rgba(640, 480, (x, y) => {
      const u = x - 260;
      const v = y - 180;
      if (u < 0 || u >= 120 || v < 0 || v >= 120) return 255;
      return pattern.pixels[(v * 5 + 2) * pattern.width + u * 5 + 2];
    });
    const pose = await markerPose(image, ideal, 49, 0.1);
    expect(pose.status).toBe('ok');
    expect(pose.positionM?.[2]).toBeCloseTo(0.5, 2);
    expect(pose.reprojectionPx).toBeLessThan(1);
    expect(pose.rotationMarkerFromCamera).toHaveLength(9);
    const lost = await markerPose(image, ideal, 48, 0.1);
    expect(lost).toMatchObject({ status: 'not-found', positionM: null });
    const duplicates = rgba(640, 480, (x, y) => {
      const start = x < 320 ? 80 : 440;
      const u = x - start;
      const v = y - 180;
      return u >= 0 && u < 120 && v >= 0 && v < 120 ? pattern.pixels[(v * 5 + 2) * 600 + u * 5 + 2] : 255;
    });
    expect(await markerPose(duplicates, ideal, 49, 0.1)).toMatchObject({ status: 'ambiguous', positionM: null });
    const run = { schemaVersion: 1, algorithmVersion: 1, dictionary: 'DICT_4X4_50', sessionId: 'same', calibration: ideal, markerId: 49, markerSideM: 0.1, rows: [
      { ...pose, tMs: 10, timeSource: 'frame-callback', mediaTimeS: 0.01, presentedFrames: 1, imageWidth: 640, imageHeight: 480 },
    ] };
    expect(readMarkerRun(run, 'same').rows[0].positionM).toEqual(pose.positionM);
    expect(() => readMarkerRun(run, 'different')).toThrow();
  }, 15_000);
});
