import { describe, expect, it } from 'vitest';
import type { MotionValue, Sample } from '../src/core/samples';
import type { Vec3 } from '../src/estimation/inertial';
import { FlowTracker } from '../src/vision/flowTracker';
import { flowCalibration, frameProgress } from '../src/vision/flowTypes';
import { alignmentHoldout, AlignmentError, compensatedTracks, evaluateAlignment, GyroTimeline } from '../src/vision/gyroAlignment';
import type { RotationPair } from '../src/vision/gyroAlignment';
import { MonocularMap } from '../src/vision/monocularMap';
import { correspondences, estimateTwoView } from '../src/vision/twoView';
import type { ImageTrack, RelativePose } from '../src/vision/twoView';
import type { Intrinsics } from '../src/vision/types';
import { add, apply, compose, distance, dot, identityRotation, project, rotationMatrix, rotationVector,
  scale, transpose, undistort, unit, zero } from '../src/vision/voMath';

const k: Intrinsics = {
  schemaVersion: 1, id: 'fixture', fx: 440, fy: 445, cx: 320, cy: 240, distortion: [0, 0, 0, 0, 0],
  rmsPx: 0, perViewErrorsPx: Array(8).fill(0), squareM: 0.03, views: 8,
  geometry: { width: 640, height: 480, sourceWidth: 640, sourceHeight: 480, cameraId: null, facing: 'environment',
    resizeMode: null, zoom: null, screenAngleDeg: 0 },
};
const turn = (axis: Vec3, angle: number) => {
  const [x, y, z] = scale(unit(axis), Math.sin(angle / 2));
  return rotationMatrix([x, y, z, Math.cos(angle / 2)]);
};
function random(seed: number) {
  return () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
}
const rand = random(4285);
const scene: Vec3[] = Array.from({ length: 125 }, () => {
  const z = 3 + rand() * 5;
  return [(rand() - 0.5) * z * 1.12, (rand() - 0.5) * z * 0.87, z];
});
const stationary: RelativePose = { rotation: identityRotation, translation: zero };
function collect(from: RelativePose, to: RelativePose): ImageTrack[] {
  const point = (pose: RelativePose, v: Vec3) => project(add(apply(pose.rotation, v), pose.translation), k)!;
  return scene.map((v, id) => ({ id, from: point(from, v), to: point(to, v) }));
}
function motionRows(start: number, stop: number, rate: (s: number) => Vec3): Sample<MotionValue>[] {
  return Array.from({ length: (stop - start) / 10 + 1 }, (_, i) => {
    const tMs = start + 10 * i, gyroRadS = rate(tMs / 1000);
    return { tMs, seq: i + 1, timeSource: 'event-timestamp', eventTimestampMs: tMs, callbackTMs: tMs,
      quality: 'partial', value: { gyroRadS, gyroDegS: [null, null, null], accel: [null, null, null],
        accelWithGravity: [null, null, null], apiIntervalMs: null } };
  });
}

describe('Ver.0.7 対応点・回転補償・単眼VO', () => {
  it('ライブ映像のmediaTimeが固定でも提示フレーム番号で進行を判定する', () => {
    const first = { tMs: 5122, mediaTimeS: 0, presentedFrames: 62, clock: 'frame-callback' as const };
    expect(frameProgress(first, { ...first, tMs: 5222, presentedFrames: 65 })).toBe('new');
    expect(frameProgress(first, { ...first, tMs: 5222, presentedFrames: 65, mediaTimeS: null })).toBe('new');
    expect(frameProgress(first, { ...first, tMs: 5222 })).toBe('repeated');
    expect(frameProgress(first, { ...first, tMs: 5222, presentedFrames: 1 })).toBe('reset');
    expect(frameProgress({ ...first, mediaTimeS: 1 }, { ...first, tMs: 5222, presentedFrames: 65 })).toBe('reset');
    const poll = { ...first, presentedFrames: null, clock: 'video-poll' as const };
    expect(frameProgress(poll, { ...poll, tMs: 5222, mediaTimeS: 0.1 })).toBe('new');
    expect(frameProgress(poll, { ...poll, tMs: 5222 })).toBe('repeated');
    expect(frameProgress(poll, { ...poll, tMs: 5222, mediaTimeS: null })).toBe('unavailable');
  });
  it('内部校正の歪曲を補正してから画素へ戻す', () => {
    const calibration: Intrinsics = { ...k, distortion: [-0.23, 0.06, 0.003, -0.002, -0.015] };
    const [a, b, p, q, c] = calibration.distortion;
    const [x, y] = [0.48, -0.31], r2 = x * x + y * y;
    const radial = 1 + a * r2 + b * r2 ** 2 + c * r2 ** 3;
    const pixel = [k.fx * (x * radial + 2 * p * x * y + q * (r2 + 2 * x * x)) + k.cx,
      k.fy * (y * radial + p * (r2 + 2 * y * y) + 2 * q * x * y) + k.cy] as const;
    const corrected = undistort(pixel, calibration)!;
    expect(corrected[0]).toBeCloseTo(x, 5);
    expect(corrected[1]).toBeCloseTo(y, 5);
  });

  it('純回転・微小角で並進を出さず、ジャイロによる画素残差を確認する', () => {
    const rotation = turn([0.3, 0.8, -0.1], 0.12);
    const tracks = collect(stationary, { rotation, translation: zero });
    const estimate = estimateTwoView(correspondences(tracks, k), k, () => 1);
    expect(estimate.status).toBe('rotation-only');
    expect(estimate.pose).toBeNull();
    const residual = compensatedTracks(tracks, k, rotation, false);
    expect(residual.rawPx).toBeGreaterThan(35);
    expect(residual.residualPx).toBeLessThan(1e-8);
    expect(residual.direction).toBeNull();
    const distant = collect(stationary, { rotation: identityRotation, translation: [0.001, 0, 0] });
    expect(estimateTwoView(correspondences(distant, k), k, () => 1)).toMatchObject({ status: 'low-parallax', pose: null });
  });

  it('既知の回転・並進と外れ値から向きと正の深度を復元する', () => {
    const rotation = turn([0.3, -0.5, 0.7], 0.09), translation: Vec3 = [-0.65, 0.15, 0.23];
    const noise = random(942);
    const tracks = collect(stationary, { rotation, translation }).map((track, i): ImageTrack => ({ ...track,
      to: i % 5 === 0 ? [20 + noise() * 600, 20 + noise() * 440] :
        [track.to[0] + (noise() - 0.5) * 0.32, track.to[1] + (noise() - 0.5) * 0.32],
    }));
    const result = estimateTwoView(correspondences(tracks, k), k, () => 0.27);
    expect(result.status).toBe('ok');
    expect(result.inlierIds.length).toBeGreaterThan(87);
    expect(result.inlierIds.filter((id) => id % 5 === 0).length).toBeLessThan(4);
    expect(Math.hypot(...rotationVector(compose(transpose(rotation), result.pose!.rotation)))).toBeLessThan(0.02);
    expect(dot(unit(translation), result.pose!.translation)).toBeGreaterThan(0.99);
    expect(result.pointCloud.every(({ position }) => position[2] > 0)).toBe(true);
    expect(result.reprojectionPx).toBeLessThan(1.2);
    const corrected = compensatedTracks(tracks, k, rotation, true);
    expect(corrected.direction).not.toBeNull();
    expect(dot(corrected.direction!, unit(scale(apply(transpose(rotation), translation), -1)))).toBeGreaterThan(0.98);
    expect(estimateTwoView(correspondences(tracks, k), k, () => 0.99).status).toBe('planar');
  });

  it('同程度の二つの動きが競合すると並進を保留する', () => {
    const background = collect(stationary, { rotation: turn([0, 0, 1], 0.11), translation: [-0.46, 0.25, 0.08] });
    const foreground = collect(stationary, { rotation: turn([0.3, 1, 0.2], -0.07), translation: [0.14, -0.62, 0.18] });
    const mixed = background.map((row, i) => i % 2 ? foreground[i] : row);
    const fit = estimateTwoView(correspondences(mixed, k), k, () => 0.4);
    expect(fit.pose).toBeNull();
    expect(fit.status).toBe('weak-consensus');
  });

  it('地図の共通点を使う区間だけ位置を延長し、喪失後は別区間にする', () => {
    const c2: RelativePose = { rotation: identityRotation, translation: [-0.45, 0, 0] },
      c3: RelativePose = { rotation: identityRotation, translation: [-1.35, 0, 0] };
    const a = correspondences(collect(stationary, c2), k), b = correspondences(collect(c2, c3), k);
    const map = new MonocularMap();
    const estimate = (r: typeof a) => estimateTwoView(r, k, () => 0.3);
    expect(map.observe(a, estimate(a), k, () => null)?.position[0]).toBeCloseTo(1, 4);
    const location = map.observe(b, estimate(b), k, (matches) => {
      expect(matches.length).toBeGreaterThan(30);
      return { pose: { ...c3, translation: [-3, 0, 0] }, inliers: matches.length, reprojectionPx: 0 };
    });
    expect(location).toMatchObject({ segment: 1, position: [3, -0, -0] });
    expect(map.observe([], estimate([]), k, () => null)).toBeNull();
    expect(map.observe(b, estimate(b), k, () => null)?.segment).toBe(2);
  });

  it('複数軸の時刻差と固定回転を評価し、欠損を積分しない', () => {
    const rows = motionRows(0, 10_000, (s) => [0.76 * Math.sin(s * 7.2), 0.62 * Math.cos(s * 5.3), 0.38 * Math.sin(s * 9.08)]);
    const gyro = new GyroTimeline(rows);
    const axis = turn([1, 0.35, -0.3], 1.43), offset = -70;
    const pairs: RotationPair[] = Array.from({ length: 35 }, (_, i) => {
      const fromTMs = 1000 + i * 224, toTMs = fromTMs + 190;
      const predicted = gyro.rotation(fromTMs + offset, toTMs + offset)!.rotation;
      return { fromTMs, toTMs, camera2FromCamera1: compose(compose(axis, predicted), transpose(axis)) };
    });
    const alignment = evaluateAlignment(pairs, gyro, k.id, 's');
    expect(alignment.cameraToGyroOffsetMs).toBe(offset);
    expect(alignment.rmsDeg).toBeLessThan(1e-6);
    expect(Math.hypot(...rotationVector(compose(transpose(axis), alignment.rotationCameraFromDevice)))).toBeLessThan(1e-5);
    const heldOut = alignmentHoldout(alignment, gyro)!;
    expect(heldOut.offsetMs).toBe(offset);
    expect(heldOut.testPairs).toBeGreaterThan(3);
    expect(heldOut.rotationDifferenceDeg).toBeLessThan(1e-6);
    expect(heldOut.corrected.rms).toBeLessThan(1e-6);
    expect(heldOut.uncorrected?.rms).toBeGreaterThan(0.1);
    expect(new GyroTimeline(rows.filter((row) => row.tMs !== 1100)).rotation(1075, 1125)).toBeNull();
    expect(gyro.rotation(-3, 5)).toBeNull();
    const single = new GyroTimeline(motionRows(0, 10_000, (s) => [0.7 * Math.cos(s * 9), 0, 0]));
    const yaw = pairs.map(({ fromTMs, toTMs }) => ({ fromTMs, toTMs,
      camera2FromCamera1: single.rotation(fromTMs, toTMs)!.rotation }));
    expect(() => evaluateAlignment(yaw, single, k.id, 's')).toThrow('回転軸');
    expect(distance(project([0, 0, 1], k)!, [320, 240])).toBe(0);
  });

  it('探索範囲の端にジャイロ欠損があっても実際に重なる区間を使い、時刻由来を混ぜない', () => {
    const common = motionRows(0, 16_000, (s) => [0.82 * Math.sin(s * 7.2), 0.70 * Math.cos(s * 5.3), 0.48 * Math.sin(s * 9.08)]);
    const rows = common.filter((row) => row.tMs % 500 <= 340).map((row) => row.tMs < 8_000 ? row :
      { ...row, timeSource: 'callback-monotonic' as const });
    const gyro = new GyroTimeline(rows);
    const axis = turn([1, 0.35, -0.3], 1.43), offset = -60;
    const pairs: RotationPair[] = Array.from({ length: 30 }, (_, i) => {
      const fromTMs = 500 * (i + 1) + 155, toTMs = fromTMs + 130;
      const predicted = gyro.rotation(fromTMs + offset, toTMs + offset)!.rotation;
      return { fromTMs, toTMs, camera2FromCamera1: compose(compose(axis, predicted), transpose(axis)) };
    });
    expect(pairs.every(({ fromTMs, toTMs }) => gyro.rotation(fromTMs - 200, toTMs + 200) === null)).toBe(true);
    const alignment = evaluateAlignment(pairs, gyro, k.id, 'gaps');
    expect(alignment.cameraToGyroOffsetMs).toBe(offset);
    expect(alignment.rmsDeg).toBeLessThan(1e-6);
    expect(alignment.pairCount).toBeGreaterThanOrEqual(12);
    expect(alignment.evaluationPairs.every(({ fromTMs, toTMs }) =>
      gyro.coveredClock(fromTMs + offset, toTMs + offset) === alignment.gyroClock)).toBe(true);
  });

  it('画像側の不足・未取得のジャイロ・時刻の不一致を別々に診断する', () => {
    const rotation = turn([1, 0, 0], 0.09);
    const pairs = Array.from({ length: 16 }, (_, i) => ({ fromTMs: 2000 + i * 100, toTMs: 2100 + i * 100, camera2FromCamera1: rotation }));
    expect(() => evaluateAlignment(pairs.slice(0, 5), new GyroTimeline([]), k.id, 's')).toThrow('画像で確認');
    expect(() => evaluateAlignment(pairs, new GyroTimeline([]), k.id, 's')).toThrow('ジャイロの3軸');
    try {
      evaluateAlignment(pairs, new GyroTimeline(motionRows(0, 100, () => [1, 0, 0])), k.id, 's');
      expect.unreachable('対応する時刻のジャイロなし');
    } catch (cause) {
      expect(cause).toBeInstanceOf(AlignmentError);
      expect((cause as AlignmentError).diagnostics).toMatchObject({
        angleEligiblePairs: 16, gyroSamples: 11, maxMatchedPairs: 0, maxComparablePairs: 0,
      });
    }
  });

  it('同梱OpenCV.jsで実画像配列から特徴点とフローを得て不連続を区切る', async () => {
    const calibration = flowCalibration(k);
    const tracker = new FlowTracker(calibration);
    const randomPixel = random(51);
    const squares = Array.from({ length: 135 }, () => [15 + Math.floor(randomPixel() * 595), 15 + Math.floor(randomPixel() * 440)]);
    const image = (dx: number) => {
      const { width, height } = calibration.geometry;
      const data = new Uint8ClampedArray(width * height * 4).fill(255);
      for (const [x, y] of squares) for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) {
        const index = ((y + j) * width + x + i + dx) * 4;
        data.fill(0, index, index + 3);
      }
      return { data, width, height } as ImageData;
    };
    const frame = (seq: number, tMs: number) => ({ seq, tMs, mediaTimeS: tMs / 1000, presentedFrames: seq, clock: 'frame-callback' as const });
    const first = await tracker.update(frame(1, 100), image(0));
    const second = await tracker.update(frame(2, 300), image(6));
    expect(first.features).toBeGreaterThan(50);
    expect(second.tracks.length).toBeGreaterThan(40);
    expect(second.flowPx).toBeCloseTo(6, 1);
    expect(second.direction).toBeNull();
    expect((await tracker.update(frame(3, 1800), image(12))).status).toBe('frame-gap');
  });

  it('1フレームごとの回転が0.8度未満でも同じ点を追跡して評価の回転区間にできる', async () => {
    const tracker = new FlowTracker(k, 'alignment');
    const pixels = Array.from({ length: 60 }, (_, i) => {
      const j = Math.floor(i / 10);
      return [(45 + (i % 10) * 56 + (j % 3) * 7 - k.cx) / k.fx, (45 + j * 66 - k.cy) / k.fy, 1] as const;
    });
    const image = (angle: number) => {
      const data = new Uint8ClampedArray(640 * 480 * 4).fill(255);
      for (const point of pixels) {
        const [x, y] = project(apply(turn([0, 1, 0], angle * Math.PI / 180), point), k)!.map(Math.round);
        for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
          const index = ((y + dy) * 640 + x + dx) * 4;
          data.fill(0, index, index + 3);
        }
      }
      return { data, width: 640, height: 480 } as ImageData;
    };
    const frames = [];
    for (let seq = 1; seq <= 8; seq++) {
      frames.push(await tracker.update({ seq, tMs: seq * 100, mediaTimeS: 0, presentedFrames: 59 + seq * 3,
        clock: 'frame-callback' }, image((seq - 1) * 0.28)));
    }
    expect(frames[1].visualRotation).toBeNull();
    expect(frames[1].alignmentImage?.rotationDeg).toBeLessThan(0.8);
    const accepted = frames.filter(({ visualRotation }) => visualRotation);
    expect(accepted.length).toBeGreaterThanOrEqual(2);
    expect(accepted[0].previous?.seq).toBe(1);
    expect(accepted[0].alignmentImage?.spanMs).toBeGreaterThan(100);
    expect(accepted[1].previous?.seq).toBe(accepted[0].frame.seq);
    expect(frames.every(({ location }) => location === null)).toBe(true);
    const interrupted = await tracker.update({ seq: 9, tMs: 1400, mediaTimeS: 1.4, presentedFrames: 9,
      clock: 'frame-callback' }, image(4));
    expect(interrupted).toMatchObject({ previous: null, visualRotation: null, status: 'frame-gap' });
  });

  it('奥行きの異なる合成画像から共通3D点を追跡し、PnPで異なる変位幅を保つ', async () => {
    const tracker = new FlowTracker(k);
    const randomDepth = random(821);
    const landmarks = Array.from({ length: 88 }, (_, i): Vec3 => {
      const z = 3.1 + randomDepth() * 4.8;
      return [(40 + (i % 11) * 55 + (randomDepth() - 0.5) * 24 - k.cx) * z / k.fx,
        (45 + Math.floor(i / 11) * 55 + (randomDepth() - 0.5) * 24 - k.cy) * z / k.fy, z];
    });
    function image(shift: number): ImageData {
      const data = new Uint8ClampedArray(640 * 480 * 4).fill(255);
      for (const [i, point] of landmarks.entries()) {
        const [x, y] = project(add(point, [-shift, 0, 0]), k)!.map(Math.round);
        for (let j = -5; j <= 5; j++) for (let l = -5; l <= 5; l++) {
          const color = (j < 0) === (l < 0) ? 20 : 105 + (i % 3) * 40;
          const p = ((y + j) * 640 + x + l) * 4;
          if (x + l >= 0 && x + l < 640 && y + j >= 0 && y + j < 480) data.fill(color, p, p + 3);
        }
      }
      return { data, width: 640, height: 480 } as ImageData;
    }
    const readings = [];
    for (const [i, shift] of [0, 0.18, 0.41].entries()) {
      readings.push(await tracker.update({ seq: i + 1, tMs: 100 + 200 * i, mediaTimeS: i * 0.2,
        presentedFrames: i + 1, clock: 'frame-callback' }, image(shift)));
    }
    expect(readings[1].location?.segment).toBe(1);
    expect(readings[2].location?.segment, JSON.stringify(readings.map(({ tracks, inlierIds, ...row }) =>
      ({ ...row, tracks: tracks.length, inlierIds: inlierIds.length })))).toBe(1);
    expect(readings[2].location?.position[0]).toBeCloseTo(0.41 / 0.18, 0);
    expect(readings[2].location?.source).toBe('pnp');
    expect(readings[2].location?.inliers).toBeGreaterThan(15);
  });
});
