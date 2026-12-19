import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { toRadians } from '../core/samples';
import type { Lab } from '../recording/lab';
import { HybridTrace } from '../recording/hybridTrace';
import { APP_VERSION } from '../recording/session';
import type { Session } from '../recording/session';
import { ImuMotionEstimator, MarkerMotionEstimator, VioMotionEstimator } from '../estimation/motionEstimator';
import type { EstimatorId } from '../estimation/motionEstimator';
import { densities, studio } from '../scenes/testStudio';
import type { Density } from '../scenes/testStudio';
import { CameraController } from '../simulation/cameraController';
import type { MoveInput, RotationMode, Vec3 } from '../simulation/cameraController';
import { HybridPosition } from '../simulation/hybridPosition';
import type { HybridSettings } from '../simulation/hybridPosition';
import { aspect, clipping, createStudioRenderer, imageSize } from '../simulation/studioRenderer';
import type { StudioSettings } from '../simulation/studioRenderer';
import { livePoseView } from '../visualization/pose';
import { downloadFile } from '../storage/files';
import { artifactPaths } from '../storage/archive';
import type { MarkerRun } from '../vision/types';
import { format, permissionLabels } from './Diagnostics';
import { HybridControls } from './HybridControls';
import { MovementStick } from './MovementStick';

const defaultSettings: StudioSettings = { fovDeg: 55, density: 'medium', moving: false };
const keys = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'KeyQ', 'KeyE']);
const densityLabels: Record<Density, string> = { low: '低', medium: '標準', high: '高' };
const fixedPages = [
  { id: 'move', label: '移動' },
  { id: 'scene', label: '撮影条件' },
  { id: 'estimate-settings', label: '並進設定' },
  { id: 'estimate-controls', label: '並進操作' },
  { id: 'capture', label: '撮影・保存' },
] as const;
type FixedPage = typeof fixedPages[number]['id'];
type PreviewStatus = 'starting' | 'ready' | 'lost' | 'unsupported';
type Shot = { name: string; imageUrl: string; metadataUrl: string };

function readPose(lab: Lab) {
  const feed = lab.liveOrientation;
  const sessionId = lab.session?.identity.sessionId;
  const pose = feed && livePoseView(feed);
  const observation = sessionId && pose?.observation ? { sessionId, sample: pose.observation, held: pose.held } : null;
  return { observation, feed, pose };
}

function revoke(shot: Shot | null): void {
  if (!shot) return;
  URL.revokeObjectURL(shot.imageUrl);
  URL.revokeObjectURL(shot.metadataUrl);
}

interface StudioProps {
  visible: boolean;
  lab: Lab;
  imported: boolean;
  importing: boolean;
  markerRun: MarkerRun | null;
  markerActive: boolean;
  onEstimator: (estimator: EstimatorId) => void;
  onVioRotation: (active: boolean) => void;
  fixed: boolean;
  closeFixed: () => void;
  captureButton: ReactNode;
}

export default function StudioPanel({
  visible, lab, imported, importing, markerRun, markerActive, onEstimator, onVioRotation, fixed, closeFixed, captureButton,
}: StudioProps) {
  const [controls] = useState(() => new CameraController(studio.initialCamera));
  const [hybrid] = useState(() => new HybridPosition(controls.position));
  const [estimators] = useState(() => ({ imu: new ImuMotionEstimator(), marker: new MarkerMotionEstimator(), vio: new VioMotionEstimator() }));
  const [local, setLocal] = useState(() => hybrid.snapshot);
  const [hasTrace, setHasTrace] = useState(false);
  const acquisition = useRef({ imported, markerRun, markerActive });
  acquisition.current = { imported, markerRun, markerActive };
  const trace = useRef<HybridTrace | null>(null);
  const [mode, setMode] = useState<RotationMode>('manual');
  const [settings, setSettings] = useState(defaultSettings);
  const [status, setStatus] = useState<PreviewStatus>('starting');
  const [position, setPosition] = useState<Vec3>(controls.snapshot.positionM);
  const [shot, setShot] = useState<Shot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [page, setPage] = useState<FixedPage>('move');
  const viewport = useRef<HTMLDivElement>(null);
  const renderer = useRef<ReturnType<typeof createStudioRenderer> | null>(null);
  const recordingCanvas = useRef<CanvasRenderingContext2D | null>(null);
  const traceSession = useRef<Session | null>(null);
  const settingRef = useRef(settings);
  const shotRef = useRef<Shot | null>(null);
  const pressed = useRef(new Set<string>());
  const stick = useRef<MoveInput>({ right: 0, forward: 0, up: 0 });
  const lookDrag = useRef<{ id: number; x: number; y: number } | null>(null);
  const sceneTime = useRef(0);
  const dirty = useRef(true);
  const capturing = useRef(false);
  const alive = useRef(false);

  function appendTrace(event?: string): void {
    const current = trace.current;
    if (!current) return;
    const session = acquisition.current.imported ? null : lab.session;
    const sessionId = session?.identity.sessionId ?? null;
    if (session && sessionId && traceSession.current !== session) {
      traceSession.current = session;
      session.artifactSources.set(artifactPaths.hybrid, () => current.export(APP_VERSION, sessionId));
    }
    current.append(hybrid.snapshot, performance.now(), sessionId, sessionId ? lab.time : null, event);
  }

  function syncLocal(event: string): void {
    const snapshot = hybrid.snapshot;
    setLocal(snapshot);
    setPosition(snapshot.cameraPositionM);
    appendTrace(event);
    dirty.current = true;
  }

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; revoke(shotRef.current); shotRef.current = null; };
  }, []);

  useEffect(() => {
    pressed.current.clear();
    stick.current = { right: 0, forward: 0, up: 0 };
    lookDrag.current = null;
    if (!fixed) setPage('move');
  }, [fixed, page]);

  useEffect(() => {
    const host = viewport.current;
    if (!visible || !host) return;
    setStatus('starting');
    let view: ReturnType<typeof createStudioRenderer>;
    try {
      view = createStudioRenderer(host, (next) => {
        if (next === 'lost') lab.video.stop('virtual', 'graphics-interrupted');
        dirty.current = true;
        setStatus(next);
      });
    } catch {
      setStatus('unsupported');
      return;
    }
    renderer.current = view;
    dirty.current = true;
    setStatus('ready');
    hybrid.setSuspended(document.hidden);
    setLocal(hybrid.snapshot);
    let animation = 0;
    let last = 0;
    let lastReadout = 0;
    let lastCopy = -Infinity;
    let positionChanged = false;
    function release() {
      pressed.current.clear();
      stick.current = { right: 0, forward: 0, up: 0 };
      lookDrag.current = null;
      last = 0;
    }
    const releaseKeyboard = () => pressed.current.clear();
    const visibility = () => {
      release();
      hybrid.setSuspended(document.hidden);
      syncLocal(document.hidden ? 'page-hidden' : 'page-visible');
    };
    const animate = (now: number) => {
      animation = window.requestAnimationFrame(animate);
      if (document.hidden) return;
      const dt = last ? (now - last) / 1000 : 0;
      last = now;
      const inputs = acquisition.current;
      const estimatorInput = {
        session: inputs.imported ? null : lab.session, sessionTMs: lab.time, sensorsActive: lab.sensorsActive,
        markerRun: inputs.markerRun, markerActive: inputs.markerActive,
      };
      const fused = controls.mode === 'vio' ? estimators.vio.read(estimatorInput) : null;
      const poseChanged = controls.mode === 'vio' ? controls.observeVio(fused?.sample?.orientationWorldFromDevice && !fused.issue ?
        { origin: fused.sample.originId, seq: fused.sample.seq, q: fused.sample.orientationWorldFromDevice } : null) :
        controls.mode === 'sensor' && controls.observe(readPose(lab).observation);
      const has = (...codes: string[]) => Number(codes.some((code) => pressed.current.has(code)));
      const input = {
        right: stick.current.right + has('KeyD', 'ArrowRight') - has('KeyA', 'ArrowLeft'),
        forward: stick.current.forward + has('KeyW', 'ArrowUp') - has('KeyS', 'ArrowDown'),
        up: has('KeyE') - has('KeyQ'),
      };
      const manual = input.right !== 0 || input.forward !== 0 || input.up !== 0;
      const generation = hybrid.generation;
      hybrid.setManual(manual);
      const moved = controls.move(input, dt);
      if (moved) hybrid.manualPositionChanged();
      let tracked = false;
      if (hybrid.requested) {
        const reading = hybrid.settings.estimator === 'vio' && fused ? fused :
          estimators[hybrid.settings.estimator].read(estimatorInput, hybrid.generation);
        tracked = hybrid.step(reading, controls.rotation, dt);
      }
      if (trace.current) appendTrace(generation === hybrid.generation ? undefined : manual ? 'manual-start' : 'manual-end');
      positionChanged ||= moved || tracked;
      const config = settingRef.current;
      if (config.moving && dt > 0 && dt <= 0.1) sceneTime.current += dt;
      const context = recordingCanvas.current;
      const copy = context && !lab.video.stopping && now - lastCopy >= 1000 / 30 - 2;
      if (dirty.current || poseChanged || moved || tracked || config.moving || copy) {
        view.render(controls, config, sceneTime.current);
        dirty.current = false;
      }
      if (copy) {
        view.copyFrame(context);
        lastCopy = now;
        const { positionM, qThreeWorldFromCamera } = controls.snapshot;
        lab.video.frame('virtual', { mediaTimeS: null, presentedFrames: null, pose: {
          positionM, qThreeWorldFromCamera, fovDeg: config.fovDeg, density: config.density,
          sceneTimeS: sceneTime.current, moving: config.moving,
        } });
      }
      if ((positionChanged || hybrid.settings.mode !== 'off') && now - lastReadout >= 100) {
        if (positionChanged) {
          setPosition(controls.snapshot.positionM);
          positionChanged = false;
        }
        if (hybrid.settings.mode !== 'off') setLocal(hybrid.snapshot);
        lastReadout = now;
      }
    };
    animation = window.requestAnimationFrame(animate);
    window.addEventListener('blur', release);
    document.addEventListener('visibilitychange', visibility);
    host.addEventListener('blur', releaseKeyboard);
    return () => {
      lab.video.stop('virtual', 'studio-hidden');
      window.cancelAnimationFrame(animation);
      window.removeEventListener('blur', release);
      document.removeEventListener('visibilitychange', visibility);
      host.removeEventListener('blur', releaseKeyboard);
      release();
      hybrid.setSuspended(true);
      appendTrace('studio-hidden');
      renderer.current = null;
      view.dispose();
    };
  }, [visible, controls, lab, hybrid, estimators]);

  function changeSettings(next: StudioSettings): void {
    if (!next.moving && settings.moving) sceneTime.current = 0;
    settingRef.current = next;
    setSettings(next);
    dirty.current = true;
  }

  function nudge(up: number): void {
    hybrid.setManual(true);
    controls.move({ right: 0, forward: 0, up }, 0.1);
    hybrid.manualPositionChanged();
    hybrid.setManual(false);
    syncLocal('manual-height');
  }

  function configureLocal(settings: HybridSettings): void {
    if (!trace.current && settings.mode !== 'off') {
      trace.current = new HybridTrace(new Date().toISOString(), performance.now());
      setHasTrace(true);
    }
    const sameEstimator = settings.estimator === hybrid.settings.estimator;
    hybrid.configure(settings);
    if (!sameEstimator) onEstimator(settings.estimator);
    syncLocal(sameEstimator ? 'settings' : 'estimator-switch');
  }

  async function capture(): Promise<void> {
    const view = renderer.current;
    if (capturing.current || !view || importing || status !== 'ready') return;
    capturing.current = true;
    setBusy(true);
    setError('');
    const pending = imported ? null : lab.beginStill();
    try {
      const session = pending?.session;
      const requestMs = pending?.startMs ?? null;
      const feed = readPose(lab);
      controls.observe(feed.observation);
      const stamp = new Date();
      const name = `studio-${stamp.toISOString().replace(/[:.]/g, '-')}`;
      const timeS = sceneTime.current;
      const config = settingRef.current;
      const { observation, ...pose } = controls.snapshot;
      const observationHeld = Boolean(observation && (!feed.observation || feed.observation.held ||
        observation.sessionId !== feed.observation.sessionId || observation.sample.seq !== feed.observation.sample.seq));
      const metadata = {
        schemaVersion: 1, appVersion: APP_VERSION, image: `${name}.png`, createdUtc: stamp.toISOString(),
        sessionId: session?.identity.sessionId ?? null,
        sessionTimeMs: requestMs,
        scene: { id: studio.id, version: studio.version, featureDensity: config.density, movingTarget: config.moving, elapsedS: timeS },
        imageSize, projection: { type: 'perspective', verticalFovDeg: config.fovDeg, aspect,
          horizontalFovDeg: 2 * Math.atan(aspect * Math.tan(toRadians(config.fovDeg) / 2)) * 180 / Math.PI, ...clipping },
        camera: { coordinates: 'three-world', quaternionOrder: 'xyzw', ...pose },
        translation: hybrid.snapshot,
        orientationInput: observation ? {
          sessionId: observation.sessionId, seq: observation.sample.seq, tMs: observation.sample.tMs,
          timeSource: observation.sample.timeSource, absolute: observation.sample.value.absolute,
          screenAngleDeg: observation.sample.value.screenAngleDeg, held: observationHeld,
        } : null,
      };
      const png = await view.png(controls, config, timeS);
      if (!alive.current) return;
      if (session && lab.session === session) {
        session.captures.add(png, { source: 'virtual', kind: 'image', startMs: requestMs, endMs: lab.time,
          clock: 'image-request', offsetMs: 0, method: 'studio-png', details: metadata });
      }
      const next = { name, imageUrl: URL.createObjectURL(png),
        metadataUrl: URL.createObjectURL(new Blob([JSON.stringify(metadata, null, 2) + '\n'], { type: 'application/json' })) };
      revoke(shotRef.current);
      shotRef.current = next;
      setShot(next);
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending?.finish();
      capturing.current = false;
      if (alive.current) setBusy(false);
    }
  }

  function toggleVideo(): void {
    if (lab.video.source === 'virtual') { lab.video.stop('virtual'); return; }
    const view = renderer.current;
    if (!view || imported || importing || lab.video.source) return;
    setError('');
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 960;
      canvas.height = 540;
      const context = canvas.getContext('2d', { alpha: false });
      if (!context || typeof canvas.captureStream !== 'function') throw new Error('このブラウザは仮想カメラの動画記録に対応していません。');
      view.render(controls, settingRef.current, sceneTime.current);
      view.copyFrame(context);
      const stream = canvas.captureStream(30);
      recordingCanvas.current = context;
      lab.startVideo('virtual', stream, { widthPx: canvas.width, heightPx: canvas.height, requestedFps: 30,
        sceneId: studio.id, sceneVersion: studio.version, projection: { type: 'perspective', aspect, ...clipping },
        cameraCoordinates: 'three-world', quaternionOrder: 'xyzw' }, () => {
        recordingCanvas.current = null;
        stream.getTracks().forEach((track) => track.stop());
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const { feed, pose } = mode === 'sensor' ? readPose(lab) : { feed: null, pose: null };
  const fusedView = mode === 'vio' ? estimators.vio.read({ session: imported ? null : lab.session, sessionTMs: lab.time,
    sensorsActive: lab.sensorsActive, markerRun, markerActive }) : null;
  const tracking = mode === 'manual' ? '手動視点' : fusedView ? fusedView.issue ? 'VIO姿勢の更新待ち · 最終姿勢を保持' : 'VIO姿勢同期中' :
    !feed ? '計測を開始してください' : pose?.blocked && feed.permission ? permissionLabels[feed.permission.state] :
      pose?.held ? '最終観測を保持' : pose?.observation ? '姿勢同期中' : pose?.detail ?? pose?.unavailable ?? '姿勢待ち';
  const pageIndex = fixedPages.findIndex(({ id }) => id === page);
  const hybridPage = page === 'estimate-settings' || page === 'estimate-controls' || page === 'capture' ? page : undefined;
  const virtualRecording = lab.video.source === 'virtual';
  const shotControls = <div className="studio-shot">
    <button className="primary" disabled={busy || importing || status !== 'ready'} onClick={() => { void capture(); }}>
      {busy ? '撮影中…' : '静止画を撮る'}
    </button>
    <button type="button" className={virtualRecording ? 'stop' : undefined}
      disabled={virtualRecording ? lab.video.stopping : imported || importing || busy || status !== 'ready' || !!lab.video.source}
      onClick={toggleVideo}>
      {virtualRecording ? (lab.video.stopping ? '動画を確定中…' : '仮想カメラの動画を停止') : '仮想カメラの動画を開始'}
    </button>
    {shot && <>
      <a href={shot.imageUrl} download={`${shot.name}.png`}>PNGを保存</a>
      <a href={shot.metadataUrl} download={`${shot.name}.json`}>撮影情報を保存</a>
    </>}
    {error && <p className="notice error" role="alert">{error}</p>}
    {fixed && lab.video.error && <p className="notice error" role="alert">{lab.video.error}</p>}
  </div>;

  return <section className="panel studio-panel" aria-labelledby="studio-heading">
    <div className="studio-heading"><h2 id="studio-heading">模擬撮影</h2>
      <span className="status" role="status">{tracking}</span>
      {fixed && <div className="studio-fixed-actions">{captureButton}<button type="button" onClick={closeFixed}>閉じる</button></div>}
    </div>
    {fixed && <nav className="monitor-pages studio-pages" aria-label="模擬撮影の表示切り替え">
      <button type="button" disabled={pageIndex === 0} onClick={() => setPage(fixedPages[pageIndex - 1].id)}>前へ</button>
      <select aria-label="表示を選択" value={page} onChange={(event) => setPage(event.target.value as FixedPage)}>
        {fixedPages.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select>
      <button type="button" disabled={pageIndex === fixedPages.length - 1} onClick={() => setPage(fixedPages[pageIndex + 1].id)}>次へ</button>
    </nav>}
    <div className="studio-layout">
      <div className="studio-view">
        <div className="studio-viewport" ref={viewport} tabIndex={0} aria-label="仮想カメラのプレビュー"
          onKeyDown={(event) => {
            if (!keys.has(event.code) || event.ctrlKey || event.metaKey || event.altKey) return;
            event.preventDefault();
            pressed.current.add(event.code);
          }}
          onKeyUp={(event) => {
            if (!pressed.current.delete(event.code)) return;
            event.preventDefault();
          }}
          onPointerDown={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            if (event.button !== 0 || mode !== 'manual' || lookDrag.current) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            lookDrag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
          }}
          onPointerMove={(event) => {
            const from = lookDrag.current;
            if (!from || from.id !== event.pointerId) return;
            if (controls.look((from.x - event.clientX) * 0.005, (event.clientY - from.y) * 0.005)) dirty.current = true;
            from.x = event.clientX;
            from.y = event.clientY;
          }}
          onLostPointerCapture={() => { lookDrag.current = null; }}>
          {status !== 'ready' && <p role="status">{status === 'lost' ? 'WebGLの復帰を待っています。' :
            status === 'unsupported' ? 'この環境ではWebGL 2を利用できません。' : 'シーンを読み込み中…'}</p>}
        </div>
        <div className="studio-readout">
          <span>カメラ位置 XYZ · {position.map((value) => format(value, 2)).join(' / ')} m</span>
          <span>PNG · {imageSize.width} × {imageSize.height}</span>
        </div>
        {!fixed && shotControls}
      </div>
      <div className="studio-controls">
        {(!fixed || page === 'scene') && <div className="studio-options">
          <label>視点の操作<select value={mode} onChange={(event) => {
            const value = event.target.value as RotationMode;
            controls.setMode(value);
            setMode(value);
            onVioRotation(value === 'vio');
          }}><option value="manual">手動</option><option value="sensor">姿勢同期</option><option value="vio">VIO姿勢（試作）</option></select></label>
          <label>垂直画角<select value={settings.fovDeg} onChange={(event) => changeSettings({ ...settings, fovDeg: Number(event.target.value) })}>
            {[40, 55, 70].map((fov) => <option key={fov} value={fov}>{fov}°</option>)}
          </select></label>
          <label>特徴点密度<select value={settings.density} onChange={(event) => changeSettings({ ...settings, density: event.target.value as Density })}>
            {densities.map((density) => <option key={density} value={density}>{densityLabels[density]}</option>)}
          </select></label>
          <label className="studio-motion"><input type="checkbox" checked={settings.moving}
            onChange={(event) => changeSettings({ ...settings, moving: event.target.checked })} />動くターゲット</label>
        </div>}
        {(!fixed || page === 'move') && <>
          <div className="studio-move">
            <MovementStick onMove={(right, forward) => { stick.current = { right, forward, up: 0 }; }} />
            <div><button onClick={() => nudge(1)}>上昇</button><button onClick={() => nudge(-1)}>下降</button></div>
          </div>
          <div className="studio-reset">
            <button onClick={() => {
              controls.resetPosition();
              hybrid.reinitialize();
              syncLocal('home-position');
            }}>位置をリセット</button>
            <button onClick={() => { controls.resetRotation(); dirty.current = true; }}>向きをリセット</button>
          </div>
          {!fixed && <p className="hint">プレビュー上で WASD／矢印キーで水平移動、Q／Eで昇降。手動視点はドラッグで回転します。</p>}
        </>}
        {fixed && page === 'capture' && shotControls}
        {(!fixed || hybridPage) && <HybridControls snapshot={local} configure={configureLocal} hasTrace={hasTrace}
          page={fixed ? hybridPage : undefined}
          toggle={() => { hybrid.toggle(); syncLocal(local.buttonRunning ? 'button-stop' : 'button-start'); }}
          rebase={() => { hybrid.reinitialize(); syncLocal('local-rebase'); }}
          saveTrace={() => { if (trace.current?.size) downloadFile('hybrid_control.json', trace.current.export(APP_VERSION), 'application/json'); }} />}
      </div>
    </div>
  </section>;
}
