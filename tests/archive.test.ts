import { describe, expect, it } from 'vitest';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { Session } from '../src/recording/session';
import type { Capture } from '../src/recording/media';
import { artifactPaths, readArchive, sessionArchive, writeArchive } from '../src/storage/archive';
import { videoTimeAt } from '../src/storage/replay';

const webmSignature = new Uint8Array([26, 69, 223, 163, 0]);
const meta = strToU8('{"schemaVersion":1,"sessionId":"fixture"}');
const mp4Signature = new Uint8Array([0, 0, 0, 12, 102, 116, 121, 112, 105, 115, 111, 109]);
const pngSignature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function legacyZip(extra: Record<string, Uint8Array> = {}) {
  return new Blob([Uint8Array.from(zipSync({ 'metadata.json': meta, ...extra }))]);
}

describe('セッションZIP', () => {
  it('撮影の時刻、フレーム、校正・推定データと欠損を出力し再読み込みできる', async () => {
    const session = new Session({ sessionId: 'fixture', startUtc: '2026-01-01T00:00:00Z', sessionT0Ms: 1,
      timeOriginMs: 0, userAgent: 'test', language: 'ja', initialScreenAngleDeg: null });
    session.addMotion({ tMs: 1200, callbackTMs: 1201, timeSource: 'synthetic', eventTimestampMs: null }, {
      accel: [0, null, 1], accelWithGravity: [0, 0, 9.8], gyroDegS: [null, null, null], gyroRadS: [null, null, null], apiIntervalMs: null,
    }, true);
    session.captures.add(new Blob([mp4Signature], { type: 'video/mp4' }), {
      source: 'virtual', kind: 'video', startMs: 200, endMs: 1200, offsetMs: 50, clock: 'recorder-start-event', method: 'media-recorder',
    }, [{ tMs: 240, mediaTimeS: null, presentedFrames: null, pose: {
      positionM: [1, 2, 3], qThreeWorldFromCamera: [0, 0, 0, 1], density: 'medium', fovDeg: 55, sceneTimeS: 0, moving: false,
    } }]);
    session.captures.add(new Blob([pngSignature], { type: 'image/png' }), {
      source: 'real', kind: 'image', startMs: 500, endMs: 600, offsetMs: 0, clock: 'image-request', method: 'image-capture',
    });
    session.artifacts.set(artifactPaths.intrinsics, '{"schemaVersion":1,"id":"fixture-calibration"}');
    session.artifacts.set(artifactPaths.inertial, 'seq,t_ms\n1,1200\n');
    const blob = await writeArchive(sessionArchive(session));
    const reloaded = await readArchive(blob);
    const contents = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    expect(Object.keys(contents)).toContain('ground_truth/virtual_pose.csv');
    expect(reloaded.input.recordings.motion).toEqual(session.recordings.motion);
    expect(reloaded.artifacts.get(artifactPaths.intrinsics)).toContain('fixture-calibration');
    expect(reloaded.artifacts.get(artifactPaths.inertial)).toBe('seq,t_ms\n1,1200\n');
    expect(reloaded.captures[0].frames).toEqual(session.captures.items[0].frames);
    expect(reloaded.captures[0].blob.type).toBe('video/mp4');
    expect(videoTimeAt(reloaded.captures[0], 750)).toBe(0.5);
    expect(reloaded.captures[1].method).toBe('image-capture');
  });

  it('追加ファイルのない旧ZIPとDEFLATEで圧縮したパッケージを受け入れる', async () => {
    const { input, captures } = await readArchive(legacyZip({
      'camera_frames.csv': strToU8('seq,t_ms,media_time_s,presented_frames,width_px,height_px\n1,25,,1,640,480\n'),
      'events.csv': strToU8('t_ms,kind,detail\n' + '25,camera-playing,\n'.repeat(600)),
    }));
    expect(input.recordings.camera[0]).toMatchObject({ tMs: 25, mediaTimeS: null, widthPx: 640 });
    expect(captures).toHaveLength(0);
  });

  it('映像の時刻根拠がない旧ZIPでは手動同期までは時刻を割り当てない', async () => {
    const { captures } = await readArchive(legacyZip({ 'video/real.webm': webmSignature }));
    const [clip] = captures;
    expect(clip.clock).toBe('unknown');
    expect(videoTimeAt(clip, 100)).toBeNull();
    const aligned: Capture = { ...clip, clock: 'manual', startMs: 100, offsetMs: 50 };
    expect(videoTimeAt(aligned, 140, 1)).toBeNull();
    expect(videoTimeAt(aligned, 500, 1)).toBe(0.35);
    expect(videoTimeAt(aligned, 1200, 1)).toBeNull();
  });

  it.each(['../metadata.json', '/metadata.json', 'video/real.mp4\n', 'video\\real.mp4', 'images/real.html'])(
    '許可外のパスを拒否する %j', async (path) => {
      await expect(readArchive(legacyZip({ [path]: strToU8('x') }))).rejects.toThrow(/パス|サイズ/);
    },
  );

  it('表示前にコンテナと一覧の不一致を拒否する', async () => {
    await expect(readArchive(legacyZip({ 'video/real.mp4': webmSignature }))).rejects.toThrow(/拡張子/);
    await expect(readArchive(legacyZip({ 'archive.json': strToU8('{"schemaVersion":2,"captures":[]}') }))).rejects.toThrow(/スキーマ/);
    await expect(readArchive(legacyZip({
      'archive.json': strToU8('{"schemaVersion":1,"captures":[]}'), 'video/real.webm': webmSignature,
    }))).rejects.toThrow(/撮影一覧/);
  });

  it('展開後サイズの偽装と破損を拒否する', async () => {
    const zip = Uint8Array.from(zipSync({ 'metadata.json': strToU8(' '.repeat(8000) + '{}') }));
    const view = new DataView(zip.buffer);
    const centralDirectory = view.getUint32(zip.length - 6, true);
    view.setUint32(centralDirectory + 24, 1, true);
    await expect(readArchive(new Blob([zip]))).rejects.toThrow(/サイズ/);
    const stored = Uint8Array.from(zipSync({ 'metadata.json': meta }, { level: 0 }));
    stored[43] ^= 1;
    await expect(readArchive(new Blob([stored]))).rejects.toThrow(/チェックサム/);
  });
});
