import { afterEach, describe, expect, it, vi } from 'vitest';
import { Lab } from '../src/recording/lab';
import { CameraPreview } from '../src/sources/camera';
import { BrowserSensors } from '../src/sources/sensors';
import type { SensorEnvironment } from '../src/sources/sensors';
import { livePoseView } from '../src/visualization/pose';

const later = () => Promise.resolve().then(() => Promise.resolve());

function sensorEnv(overrides: Partial<SensorEnvironment> = {}): SensorEnvironment {
  return { target: new EventTarget(), secure: true, now: () => 500, screenAngle: () => 90, ...overrides };
}
const motion = () => Object.assign(new Event('devicemotion'), {
  rotationRate: { alpha: 2, beta: null, gamma: 0 },
  acceleration: null, accelerationIncludingGravity: { x: NaN, y: 0, z: 9.8 },
  interval: 16,
});
function mockVideo(frameCallbacks = true) {
  const callbacks = new Map<number, VideoFrameRequestCallback>();
  let count = 0;
  const withCallbacks = frameCallbacks ? {
    requestVideoFrameCallback: vi.fn((fn: VideoFrameRequestCallback) => { callbacks.set(++count, fn); return count; }),
    cancelVideoFrameCallback: vi.fn((id: number) => callbacks.delete(id)),
  } : {};
  const video = Object.assign(new EventTarget(), { pause: vi.fn(), play: vi.fn(async () => {}), srcObject: null, ...withCallbacks });
  const track = Object.assign(new EventTarget(), {
    stop: vi.fn(), readyState: 'live', muted: false,
    getSettings: () => ({ width: 1280, height: 720, frameRate: 30 }),
  }) as unknown as MediaStreamTrack;
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
  const getUserMedia = vi.fn(async (_request: MediaStreamConstraints) => stream);
  return { video: video as unknown as HTMLVideoElement, track, stream, getUserMedia, callbacks };
}

describe('browser sensor adapter', () => {
  it('requests both permissions synchronously and accepts one after the other is denied', async () => {
    const requestMotion = vi.fn(async () => 'granted');
    const requestOrientation = vi.fn(async () => 'denied');
    const env = sensorEnv({ motionApi: { requestPermission: requestMotion }, orientationApi: { requestPermission: requestOrientation } });
    const permissions = vi.fn();
    const receive = vi.fn();
    const inactive = vi.fn();
    const source = new BrowserSensors(env);
    const handlers = { motion: receive, orientation: inactive, permissions };
    source.start(handlers);
    source.start(handlers);
    expect(requestMotion).toHaveBeenCalledTimes(1);
    expect(requestOrientation).toHaveBeenCalledTimes(1);
    expect(permissions).toHaveBeenLastCalledWith({ motion: { state: 'requesting' }, orientation: { state: 'requesting' } });
    await later();
    expect(permissions).toHaveBeenLastCalledWith({ motion: { state: 'granted' }, orientation: { state: 'denied' } });
    env.target.dispatchEvent(motion());
    env.target.dispatchEvent(new Event('deviceorientation'));
    expect(inactive).not.toHaveBeenCalled();
    expect(receive).toHaveBeenCalledTimes(1);
    expect(receive.mock.calls[0][1]).toMatchObject({
      gyroDegS: [null, 0, 2], accel: [null, null, null], accelWithGravity: [null, 0, 9.8], apiIntervalMs: 16,
    });
    source.stop();
    env.target.dispatchEvent(motion());
    expect(receive).toHaveBeenCalledTimes(1);
  });

  it('reports unsupported and insecure APIs and ignores a stale permission result on stop', async () => {
    expect(new BrowserSensors(sensorEnv()).capabilities().motion.state).toBe('unsupported');
    expect(new BrowserSensors(sensorEnv({ secure: false, motionApi: {} })).capabilities().motion.state).toBe('insecure');
    let grant!: (result: string) => void;
    const env = sensorEnv({ motionApi: { requestPermission: () => new Promise((resolve) => { grant = resolve; }) } });
    const source = new BrowserSensors(env);
    const receive = vi.fn();
    source.start({ motion: receive, orientation: vi.fn(), permissions: vi.fn() });
    source.stop();
    grant('granted');
    await later();
    env.target.dispatchEvent(motion());
    expect(receive).not.toHaveBeenCalled();
    source.stop();
  });
});

describe('camera preview adapter', () => {
  it('records callbacks, reports track settings, and releases tracks and pending callbacks', async () => {
    const fake = mockVideo();
    const state = vi.fn();
    const frame = vi.fn();
    const camera = new CameraPreview({ getUserMedia: fake.getUserMedia }, true);
    await camera.start(fake.video, { state, frame });
    expect(fake.getUserMedia).toHaveBeenCalledWith({
      audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
    });
    expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'playing', frameCallbacks: true, settings: { width: 1280, height: 720, frameRate: 30 } }));
    const first = fake.callbacks.get(1)!;
    first(120, { mediaTime: 0.2 } as VideoFrameCallbackMetadata);
    expect(frame).toHaveBeenCalledWith(120, { mediaTime: 0.2 });
    camera.stop();
    expect(fake.track.stop).toHaveBeenCalledTimes(1);
    expect(fake.video.cancelVideoFrameCallback).toHaveBeenCalledWith(2);
    expect(fake.video.srcObject).toBeNull();
    first(140, {} as VideoFrameCallbackMetadata);
    expect(frame).toHaveBeenCalledTimes(1);
  });

  it('handles a stopped permission request, absent frame API, and ended track', async () => {
    const fake = mockVideo(false);
    let resolve!: (stream: MediaStream) => void;
    const camera = new CameraPreview({ getUserMedia: () => new Promise((grant) => { resolve = grant; }) }, true);
    const handlers = { state: vi.fn(), frame: vi.fn() };
    const pending = camera.start(fake.video, handlers);
    camera.stop();
    resolve(fake.stream);
    await pending;
    expect(fake.track.stop).toHaveBeenCalledTimes(1);
    expect(fake.video.srcObject).toBeNull();

    const working = new CameraPreview({ getUserMedia: fake.getUserMedia }, true);
    await working.start(fake.video, handlers);
    expect(handlers.state).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'playing', frameCallbacks: false }));
    fake.track.dispatchEvent(new Event('ended'));
    expect(handlers.state).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'error' }));
    expect(fake.video.srcObject).toBeNull();
  });

  it('reports permissions failures and cleans up a playback failure', async () => {
    const fake = mockVideo();
    const state = vi.fn();
    const camera = new CameraPreview({ getUserMedia: async () => { throw new DOMException('Denied', 'NotAllowedError'); } }, true);
    await camera.start(fake.video, { state, frame: vi.fn() });
    expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'error', message: expect.stringContaining('許可') }));
    vi.mocked(fake.video.play).mockRejectedValueOnce(new Error('play failed'));
    await new CameraPreview({ getUserMedia: fake.getUserMedia }, true).start(fake.video, { state, frame: vi.fn() });
    expect(fake.track.stop).toHaveBeenCalledTimes(1);
    expect(fake.video.srcObject).toBeNull();
  });
});

function labWith(env: SensorEnvironment, camera = new CameraPreview(undefined, true), capacity?: number) {
  return new Lab(env, camera, (now, angle) => ({
    sessionId: 'fixture', sessionT0Ms: now, timeOriginMs: 0,
    startUtc: new Date(now).toISOString(), userAgent: 'test', language: 'ja', initialScreenAngleDeg: angle,
  }), capacity);
}

describe('measurement lifecycle', () => {
  afterEach(() => vi.useRealTimers());

  it('retains every emitted sample over 60 fake-clock seconds and allows append and reset', () => {
    vi.useFakeTimers();
    const lab = labWith(sensorEnv({ now: () => Date.now() }));
    lab.startSensors();
    lab.startSensors();
    vi.advanceTimersByTime(60_000);
    lab.stopSensors();
    vi.advanceTimersByTime(2_000);
    expect(lab.session?.motion.rows).toHaveLength(3001);
    expect(lab.session?.orientation.rows).toHaveLength(3001);
    expect(lab.session?.diagnostics().motion).toMatchObject({ hz: 50, gaps: 0 });
    lab.startSensors();
    expect(lab.session?.motion.rows.at(-1)?.quality).toBe('discontinuity');
    lab.stopSensors();
    lab.reset();
    expect(lab.session).toBeNull();
  });

  it('marks hidden, restored, lost and resumed sensor events', () => {
    let now = 10;
    const env = sensorEnv({ now: () => now, motionApi: {} });
    const lab = labWith(env);
    lab.selectMode('device');
    lab.startSensors();
    lab.handleVisibility('hidden');
    now += 2200;
    lab.handleVisibility('visible');
    lab.checkReception();
    expect(lab.receipt('motion')).toBe('silent');
    env.target.dispatchEvent(motion());
    expect(lab.receipt('motion')).toBe('receiving');
    expect(lab.session?.motion.rows[0].quality).toBe('discontinuity');
    expect(lab.session?.markers.map((mark) => mark.kind)).toEqual([
      'sensors-start', 'page-hidden', 'page-visible', 'motion-no-events', 'motion-receiving-again',
    ]);
    lab.handlePageHide();
    env.target.dispatchEvent(motion());
    expect(lab.session?.motion.rows).toHaveLength(1);
  });

  it('keeps the last live pose through page recovery and restarts in the same session, then clears it on reset', () => {
    let now = 10;
    const env = sensorEnv({ now: () => now, orientationApi: {} });
    const lab = labWith(env);
    const orient = (alpha: number | null) => env.target.dispatchEvent(Object.assign(new Event('deviceorientation'), {
      alpha, beta: 20, gamma: 10, absolute: false,
    }));
    lab.selectMode('device');
    lab.handleVisibility('visible');
    lab.startSensors();
    expect(lab.liveOrientation).toMatchObject({ awaitingUpdate: true, lastValid: undefined });
    orient(30);
    now += 2500;
    lab.checkReception();
    expect(lab.liveOrientation).toMatchObject({ awaitingUpdate: false, silent: true, lastValid: { seq: 1 } });
    lab.handleVisibility('hidden');
    expect(lab.liveOrientation).toBeNull();
    orient(null);
    lab.handleVisibility('visible');
    expect(lab.liveOrientation).toMatchObject({ awaitingUpdate: true, latest: { seq: 2 }, lastValid: { seq: 1 } });
    lab.stopSensors();
    expect(lab.liveOrientation).toBeNull();
    lab.startSensors();
    expect(lab.liveOrientation).toMatchObject({ awaitingUpdate: true, lastValid: { seq: 1 } });
    orient(50);
    expect(lab.liveOrientation).toMatchObject({ awaitingUpdate: false, lastValid: { seq: 3 } });
    lab.stopSensors();
    lab.reset();
    lab.startSensors();
    expect(lab.liveOrientation).toMatchObject({ awaitingUpdate: true, lastValid: undefined });
    lab.stopSensors();
  });

  it('reads synthetic pose and time together even if collection advances before rendering', () => {
    vi.useFakeTimers();
    const lab = labWith(sensorEnv({ now: () => Date.now() }));
    lab.startSensors();
    const before = lab.liveOrientation!;
    vi.advanceTimersByTime(120);
    const after = lab.liveOrientation!;
    expect(after.latest!.tMs).toBeGreaterThan(before.tMs);
    expect(livePoseView(before)).toMatchObject({ observation: before.latest, held: false });
    expect(livePoseView(after)).toMatchObject({ observation: after.latest, held: false });
    lab.stopSensors();
  });

  it('logs observed scrolling and receipt gaps without dropping or retiming motion events', () => {
    let now = 100;
    const env = sensorEnv({ now: () => now, motionApi: {} });
    const lab = labWith(env);
    const emitAt = (eventTimestamp: number) => {
      const event = motion();
      Object.defineProperty(event, 'timeStamp', { value: eventTimestamp });
      env.target.dispatchEvent(event);
    };
    lab.selectMode('device');
    lab.startSensors();
    emitAt(100);
    now += 20;
    lab.observeScroll();
    emitAt(120);
    now += 480;
    lab.observeScroll();
    lab.checkScroll();
    emitAt(140);
    now += 20;
    emitAt(160);
    now += 180;
    lab.checkScroll();
    lab.stopSensors();
    expect(lab.session?.motion.rows.map(({ tMs, callbackTMs }) => [tMs, callbackTMs])).toEqual([
      [0, 0], [20, 20], [40, 500], [60, 520],
    ]);
    expect(lab.session?.diagnostics().motion.gaps).toBe(0);
    expect(lab.session?.metadata().lastReceptionGaps).toEqual({ motion: { fromTMs: 20, toTMs: 500 }, orientation: null });
    expect(lab.session?.markers.filter((mark) => mark.kind.startsWith('scroll-'))).toEqual([
      { tMs: 20, kind: 'scroll-start', detail: undefined },
      { tMs: 700, kind: 'scroll-end', detail: { lastScrollTMs: 500 } },
    ]);
  });

  it('keeps camera and sensor stops independent and segments comparison intervals', async () => {
    vi.useFakeTimers();
    const fake = mockVideo();
    const lab = labWith(sensorEnv({ now: () => Date.now() }), new CameraPreview({ getUserMedia: fake.getUserMedia }, true));
    lab.startSensors();
    vi.advanceTimersByTime(100);
    lab.startCamera(fake.video);
    await later();
    vi.advanceTimersByTime(100);
    fake.callbacks.get(1)!(Date.now(), { width: 1280, height: 720, mediaTime: 1 } as VideoFrameCallbackMetadata);
    lab.stopSensors();
    expect(lab.cameraActive).toBe(true);
    lab.startSensors();
    lab.stopCamera();
    expect(lab.sensorsActive).toBe(true);
    vi.advanceTimersByTime(100);
    lab.stopSensors();
    const groups = lab.session?.comparison();
    expect(groups?.alone.motion).toMatchObject({ count: 11, intervalCount: 9, medianMs: 20 });
    expect(groups?.concurrent.motion.count).toBe(6);
    expect(lab.session?.camera).toHaveLength(1);
    expect(fake.track.stop).toHaveBeenCalledTimes(1);
  });

  it('stops both sources at the shared record limit without deleting recorded data', async () => {
    vi.useFakeTimers();
    const fake = mockVideo();
    const lab = labWith(sensorEnv({ now: () => Date.now() }), new CameraPreview({ getUserMedia: fake.getUserMedia }, true), 5);
    lab.startCamera(fake.video);
    await later();
    lab.startSensors();
    vi.advanceTimersByTime(100);
    expect(lab.session?.total).toBe(5);
    expect(lab.active).toBe(false);
    expect(lab.warning).toContain('上限');
    expect(lab.session?.metadata().capacityReached).toBe(true);
    expect(fake.track.stop).toHaveBeenCalledTimes(1);
  });
});
