import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { inputModes } from '../core/samples';
import type { InputMode } from '../core/samples';
import type { EstimatorId } from '../estimation/motionEstimator';
import { browserLab } from '../recording/lab';
import { APP_VERSION, csvNames } from '../recording/session';
import type { Capture } from '../recording/media';
import { artifactPaths, readArchive, sessionArchive, writeArchive } from '../storage/archive';
import type { SessionArchive } from '../storage/archive';
import { writeCsv } from '../storage/csv';
import { downloadBlob, downloadFile, importFiles, metadataFromImport } from '../storage/files';
import type { ImportedSession } from '../storage/files';
import type { MarkerRun } from '../vision/types';
import { readMarkerRun } from '../vision/types';
import { format, SensorStatus } from './Diagnostics';
import { FixedMonitor } from './FixedMonitor';
import type { MonitorDestination, MonitorSection, MonitorSlot } from './FixedMonitor';
import { Measurement } from './Measurement';
import { PipelinePanel } from './PipelinePanel';
import { CameraPanel, FilesPanel } from './SidePanels';
import type { FileKind } from './SidePanels';

const modes: Record<InputMode, string> = { device: '端末センサー', still: '疑似入力 · 静止', sine: '疑似入力 · 正弦波' };
const tabs = { measure: '計測', processing: '演算', camera: 'カメラ診断', files: '記録', translation: '並進評価', fusion: '統合推定', studio: '模擬撮影', replay: '再生' };
const TranslationPanel = lazy(() => import('./TranslationPanel'));
const VioPanel = lazy(() => import('./VioPanel'));
const StudioPanel = lazy(() => import('./StudioPanel'));
const ReplayPanel = lazy(() => import('./ReplayPanel'));
const mobileLayout = '(max-width: 900px), (hover: none) and (pointer: coarse) and (max-width: 1100px)';

export default function App() {
  const [lab] = useState(browserLab);
  const [revision, update] = useState(0);
  const [, tick] = useState(0);
  const [tab, setTab] = useState<keyof typeof tabs>('measure');
  const [showTranslation, setShowTranslation] = useState(false);
  const [showFusion, setShowFusion] = useState(false);
  const [showStudio, setShowStudio] = useState(false);
  const [markerRun, setMarkerRun] = useState<MarkerRun | null>(null);
  const [markerActive, setMarkerActive] = useState(false);
  const [studioEstimator, setStudioEstimator] = useState<EstimatorId>('imu');
  const [studioVioRotation, setStudioVioRotation] = useState(false);
  const [inputRevision, setInputRevision] = useState(0);
  const [input, setInput] = useState<ImportedSession | null>(null);
  const [archive, setArchive] = useState<SessionArchive | null>(null);
  const [liveReplay, setLiveReplay] = useState<SessionArchive | null>(null);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState('');
  const [cursor, setCursor] = useState<number | null>(null);
  const [monitor, setMonitor] = useState<MonitorDestination | null>(null);
  const [monitorContainer, setMonitorContainer] = useState<HTMLDivElement | null>(null);
  const monitorDialog = useRef<HTMLDialogElement>(null);
  const workspaceDialog = useRef<HTMLDialogElement>(null);
  const workspaceOpener = useRef<HTMLButtonElement>(null);
  const [fixedWorkspace, setFixedWorkspace] = useState<'studio' | 'replay' | null>(null);
  const [workspaceInlineHeight, setWorkspaceInlineHeight] = useState(0);

  useEffect(() => {
    const unsubscribe = lab.subscribe(() => update((n) => n + 1));
    const visible = () => lab.handleVisibility(document.visibilityState);
    const pageHide = () => lab.handlePageHide();
    const screenChange = () => lab.handleScreenChange();
    const scroll = () => lab.observeScroll();
    document.addEventListener('visibilitychange', visible);
    document.addEventListener('scroll', scroll, { capture: true, passive: true });
    window.addEventListener('pagehide', pageHide);
    const screenTarget = screen.orientation ?? window;
    const screenEvent = screen.orientation ? 'change' : 'orientationchange';
    screenTarget.addEventListener(screenEvent, screenChange);
    visible();
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', visible);
      document.removeEventListener('scroll', scroll, true);
      window.removeEventListener('pagehide', pageHide);
      screenTarget.removeEventListener(screenEvent, screenChange);
      pageHide();
    };
  }, [lab]);

  const active = lab.active && !input;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      if (document.hidden) return;
      lab.checkScroll();
      lab.checkReception();
      tick((n) => n + 1);
    }, 100);
    return () => clearInterval(timer);
  }, [lab, active]);

  const session = lab.session;
  const time = lab.time;
  const second = active ? Math.floor(time / 1000) : 0;
  const stats = useMemo(() => input?.diagnostics ?? session?.diagnostics(), [input, session, second, revision]);
  const comparison = useMemo(() => input ? undefined : session?.comparison(), [input, session, second, revision]);
  const recordings = input?.recordings ?? session?.recordings;
  const last = input?.endMs ?? Math.max(session?.lastTime ?? 0, session?.captures.items.at(-1)?.endMs ?? 0);
  const elapsed = active ? Math.max(last, time) : last;
  const total = recordings ? recordings.motion.length + recordings.orientation.length + recordings.camera.length : 0;
  const captureLabel = input ? '読み込み済み' : lab.waiting ? 'センサー許可待ち' :
    lab.video.stopping ? '動画を確定中' : lab.shooting ? '静止画を取得中' :
    lab.sensorsActive || lab.cameraStatus.state === 'playing' || lab.video.source ? '記録中' :
    lab.cameraActive ? 'カメラ開始待ち' : session ? '停止中' : '待機中';
  const originalKind = input?.metadata?.inputKind;
  const sourceKind = input ? typeof originalKind === 'string' ? originalKind : null :
    session?.sensorMode === 'device' ? 'browser-api' : session?.sensorMode ? 'synthetic' : null;
  const analysisSession = input ? typeof input.metadata?.sessionId === 'string' ? input.metadata.sessionId : null : session?.identity.sessionId ?? null;
  const currentMarker = !input && markerRun?.sessionId === analysisSession ? markerRun : null;
  const loadedMarker = useMemo(() => {
    const saved = archive?.artifacts.get(artifactPaths.marker);
    if (!analysisSession || !saved) return null;
    try { return readMarkerRun(JSON.parse(saved), analysisSession); }
    catch { return null; }
  }, [archive, analysisSession]);
  const replay = archive ?? (input ? { input, captures: [], artifacts: new Map() } : liveReplay);
  const studioTracksMarker = !input && tab === 'studio' && studioEstimator === 'marker';
  const studioTracksVio = !input && tab === 'studio' && (studioEstimator === 'vio' || studioVioRotation);
  const studioShowsCamera = tab === 'studio' && (studioTracksMarker || studioTracksVio || lab.cameraActive);
  const importLabel = originalKind === 'synthetic' ? '読み込んだ疑似入力' : originalKind === 'browser-api' ? '読み込んだ端末入力' : '読み込んだデータ';
  const classFor = (key: keyof typeof tabs, base: string) => tab === key ? base : `${base} mobile-inactive`;
  const warning = input ? input.warning : lab.warning;
  const canMonitor = typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal === 'function';
  const monitorSlot: MonitorSlot | undefined = monitor && monitorContainer ? {
    container: monitorContainer,
    page: monitor.page,
    select: (page) => setMonitor({ section: monitor.section, page }),
  } : undefined;
  const openMonitor = (section: MonitorSection, page?: string) => {
    const dialog = monitorDialog.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    setMonitor({ section, page });
  };

  function openWorkspaceFixed(workspace: 'studio' | 'replay'): void {
    const dialog = workspaceDialog.current;
    if (!dialog || fixedWorkspace) return;
    const height = dialog.offsetHeight;
    // Keep the current media elements and playback state when entering the top layer.
    dialog.close();
    try {
      dialog.showModal();
      setWorkspaceInlineHeight(height);
      setFixedWorkspace(workspace);
    } catch {
      dialog.show();
    }
  }

  function closeWorkspaceFixed(): void {
    const dialog = workspaceDialog.current;
    if (dialog?.open) dialog.close();
    if (dialog && !dialog.open) dialog.show();
    setWorkspaceInlineHeight(0);
    setFixedWorkspace(null);
    requestAnimationFrame(() => workspaceOpener.current?.focus({ preventScroll: true }));
  }

  const captureButton = !input && <button className={lab.sensorsActive ? 'stop' : 'primary'}
    disabled={importing || !!session?.full} onClick={() => {
      if (lab.sensorsActive) lab.stopSensors();
      else { setCursor(null); lab.startSensors(); }
    }}>{lab.sensorsActive ? '計測停止' : '計測開始'}</button>;

  async function loadFiles(files: File[]): Promise<void> {
    if (!files.length || lab.active || importing) return;
    setError('');
    setImporting(true);
    try {
      const zip = files.find((file) => /\.zip$/i.test(file.name));
      if (zip && files.length !== 1) throw new Error('セッションZIPは1つずつ選択してください。');
      const next = zip ? await readArchive(zip) : null;
      const loaded = next?.input ?? await importFiles(files, input);
      setInput(loaded);
      setArchive(next ?? (archive && loaded.recordings === input?.recordings ? { ...archive, input: loaded } : null));
      setLiveReplay(null);
      setInputRevision((value) => value + 1);
      setCursor(null);
      setTab(next ? 'replay' : 'measure');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setImporting(false);
    }
  }

  function storeArtifact(path: string, content: string | null): void {
    const updateFiles = (files: Map<string, string>) => {
      if (content === null) files.delete(path);
      else files.set(path, content);
    };
    if (input) setArchive((current) => {
      if (current && current.input.recordings !== input.recordings) return current;
      const artifacts = new Map(current?.artifacts);
      updateFiles(artifacts);
      return { input, captures: current?.captures ?? [], artifacts };
    });
    else if (session) updateFiles(session.artifacts);
  }

  async function download(kind: FileKind): Promise<void> {
    if (lab.active || importing || !recordings) return;
    setError('');
    try {
      if (kind === 'archive') {
        const source = input ? replay : session && sessionArchive(session);
        if (!source) return;
        setImporting(true);
        try {
          const blob = await writeArchive(source);
          downloadBlob('motion-imaging-session.zip', blob);
        } finally { setImporting(false); }
      } else if (kind === 'metadata') {
        const metadata = input ? metadataFromImport(input) : session?.metadata();
        downloadFile('metadata.json', JSON.stringify(metadata, null, 2) + '\n', 'application/json');
      } else downloadFile(csvNames[kind], writeCsv(kind, recordings), 'text/csv;charset=utf-8');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  function adjustCapture(capture: Capture): void {
    if (!replay) return;
    const captures = replay.captures.map((item) => item.id === capture.id ? capture : item);
    if (input) setArchive({ ...replay, captures });
    else if (session) {
      const i = session.captures.items.findIndex(({ id }) => id === capture.id);
      if (i >= 0) session.captures.items[i] = capture;
      setLiveReplay({ ...replay, captures });
    }
  }

  return (
    <>
      <header className="site-header">
        <div className="shell header-inner">
          <div className="wordmark"><span className="brand-mark" aria-hidden="true">∿</span><span>Motion &amp; Imaging Lab</span></div>
          <span className="version">v{APP_VERSION}</span>
        </div>
      </header>
      <main className="shell">
        <div className="workspace-heading">
          <h1>計測ワークスペース</h1>
          <div className="workspace-actions">
            <span className={`status ${active ? 'status-live' : ''}`} role="status"><i aria-hidden="true" />{captureLabel}</span>
            {canMonitor && tab !== 'studio' && tab !== 'replay' && <button type="button" className="wave-monitor-button" onClick={() => openMonitor(tab === 'processing' ? 'processing' : 'measure')}>固定表示</button>}
            {canMonitor && (tab === 'studio' || tab === 'replay' && replay && !active) &&
              <button ref={workspaceOpener} type="button" className="wave-monitor-button" onClick={() =>
                openWorkspaceFixed(tab === 'studio' ? 'studio' : 'replay')}>固定表示</button>}
          </div>
        </div>
        <section className="panel controls" aria-label="計測の操作">
          <div className="input-field">
            {input ? <span className="field-label">入力元</span> : <label htmlFor="input-mode">入力元</label>}
            {input ? <div className="import-label">{importLabel}</div> : (
              <select id="input-mode" value={lab.mode} disabled={importing || !lab.canChangeMode} onChange={(e) => {
                const mode = inputModes.find((key) => key === e.currentTarget.value);
                if (mode) lab.selectMode(mode);
              }}>
                {inputModes.map((mode) => <option key={mode} value={mode}>{modes[mode]}</option>)}
              </select>
            )}
          </div>
          <div className="control-buttons">
            {input ? <button disabled={importing} onClick={() => {
              setInput(null); setArchive(null); setCursor(null); setError(''); setTab('measure');
            }}>ライブ計測に戻る</button> : <>
              {captureButton}
              <button disabled={active || importing || !session} onClick={() => { lab.reset(); setLiveReplay(null); setCursor(null); setError(''); }}>リセット</button>
            </>}
          </div>
          <dl className="totals">
            <div><dt>セッション時刻</dt><dd>{format(elapsed / 1000)} <small>s</small></dd></div>
            <div><dt>記録件数</dt><dd>{format(total, 0)} <small>件</small></dd></div>
          </dl>
          {!input && <SensorStatus lab={lab} />}
        </section>
        {error && <p className="notice error" role="alert">{error}</p>}
        {!input && lab.video.error && <p className="notice error" role="alert">{lab.video.error}</p>}
        {warning && <p className="notice" role="status">{warning}</p>}
        {!window.isSecureContext && <p className="notice">カメラと端末センサーには HTTPS が必要です。疑似入力とファイル読み込みを使用できます。</p>}
        <nav className="workspace-nav" aria-label="ワークスペース">
          {(Object.keys(tabs) as (keyof typeof tabs)[]).map((key) => <button key={key} aria-controls={key}
            className={key === 'camera' || key === 'files' ? 'mobile-only' : undefined}
            aria-pressed={tab === key} disabled={key === 'replay' && (active || importing || (!input && !session))} onClick={() => {
              setTab(key);
              if (key === 'translation') setShowTranslation(true);
              if (key === 'fusion') setShowFusion(true);
              if (key === 'studio') setShowStudio(true);
              if (key === 'replay' && !input && session) setLiveReplay(sessionArchive(session));
            }}>{tabs[key]}</button>)}
        </nav>
        {workspaceInlineHeight > 0 && <div style={{ height: workspaceInlineHeight }} aria-hidden="true" />}
        <dialog ref={workspaceDialog} open className={`workspace-display${studioShowsCamera ? ' studio-with-tracking' : ''}${fixedWorkspace === 'replay' ? ' replay-fixed' : ''}`}
          role={fixedWorkspace ? undefined : 'presentation'} aria-label={fixedWorkspace ? `${tabs[fixedWorkspace]}の固定表示` : undefined}
          onKeyDown={(event) => {
            if (!fixedWorkspace || event.key !== 'Escape' || event.currentTarget.querySelector('dialog:modal')) return;
            event.preventDefault();
            closeWorkspaceFixed();
          }}
          onCancel={(event) => {
            if (event.target !== event.currentTarget) return;
            event.preventDefault();
            closeWorkspaceFixed();
          }}
          onClose={(event) => {
            if (event.target === event.currentTarget && !event.currentTarget.open) closeWorkspaceFixed();
          }}>
          <div className="workspace-region" hidden={tab === 'translation' || tab === 'fusion' || tab === 'replay' || tab === 'studio' && !studioShowsCamera}>
            <div className={tab === 'processing' ? 'workspace processing-active' : 'workspace'}>
              <Measurement className={classFor('measure', 'measurement')} input={input} session={session}
                active={active} elapsed={elapsed} cursor={cursor} setCursor={setCursor} total={total} stats={stats}
                monitor={monitor?.section === 'measure' ? monitorSlot : undefined} monitorOpen={!!monitor}
                onMonitor={canMonitor ? (page) => openMonitor('measure', page) : undefined} />
              <aside className="side-panels" aria-label="カメラと記録">
                <CameraPanel className={studioShowsCamera ? 'panel camera-panel studio-camera-panel' : classFor('camera', 'panel camera-panel')} lab={lab} input={input}
                  importing={importing} recordings={recordings} onStart={() => setCursor(null)} comparison={comparison}
                  acquire={!input && (studioTracksMarker || studioTracksVio || tab === 'camera' || (tab === 'measure' && !matchMedia(mobileLayout).matches))}
                  onMarkerRun={(run) => {
                    setMarkerRun(run);
                    if (session?.identity.sessionId === run.sessionId) {
                      session.artifacts.delete(artifactPaths.marker);
                      session.artifactSources.set(artifactPaths.marker, () => JSON.stringify(run));
                      session.artifacts.set(artifactPaths.intrinsics, JSON.stringify(run.calibration));
                    }
                  }} onMarkerTracking={setMarkerActive} capture={captureButton}
                  compact={studioShowsCamera} keepTracking={studioTracksMarker} keepVioTracking={studioTracksVio} />
                <FilesPanel className={classFor('files', 'panel files-panel')} lab={lab} active={active} importing={importing}
                  input={input} recordings={recordings} total={total} onDownload={(kind) => void download(kind)} onImport={(files) => void loadFiles(files)} />
              </aside>
            </div>
            <div id="processing" hidden={tab !== 'processing'}>
              <PipelinePanel visible={tab === 'processing'} recordings={recordings} elapsed={elapsed} live={active}
                saveSettingsTo={input ? undefined : session ?? undefined}
                liveOrientation={!input && (tab === 'processing' || monitor?.section === 'processing') ? lab.liveOrientation : null}
                monitor={monitor?.section === 'processing' ? monitorSlot : undefined} monitorOpen={!!monitor}
                onMonitor={canMonitor ? (page) => openMonitor('processing', page) : undefined} />
            </div>
          </div>
          {showTranslation && <div hidden={tab !== 'translation'}><Suspense fallback={<p className="hint">並進評価を準備中…</p>}>
            <TranslationPanel key={input ? `import-${inputRevision}` : analysisSession ?? 'empty'}
              recordings={recordings} marker={currentMarker ?? loadedMarker} active={active} sessionId={analysisSession} inputKind={sourceKind}
              onArtifact={storeArtifact} />
          </Suspense></div>}
          {showFusion && <div hidden={tab !== 'fusion'}><Suspense fallback={<p className="hint">統合推定を準備中…</p>}>
            <VioPanel key={input ? `import-${inputRevision}` : analysisSession ?? 'empty'}
              recordings={recordings} active={active} sessionId={analysisSession} inputKind={sourceKind}
              getArtifact={(path) => input ? archive?.artifacts.get(path) :
                session?.artifacts.get(path) ?? session?.artifactSources.get(path)?.()} onArtifact={storeArtifact} />
          </Suspense></div>}
          {tab === 'replay' && replay && !active && <Suspense fallback={<div>
            <p className="hint">再生画面を準備中…</p>
            {fixedWorkspace === 'replay' && <button type="button" onClick={closeWorkspaceFixed}>閉じる</button>}
          </div>}>
            <ReplayPanel key={input ? `import-${inputRevision}` : analysisSession ?? 'live'} archive={replay}
              onCapture={adjustCapture} onSave={() => void download('archive')}
              fixed={fixedWorkspace === 'replay'} closeFixed={closeWorkspaceFixed} />
          </Suspense>}
          {showStudio && <div id="studio" hidden={tab !== 'studio'}><Suspense fallback={<div>
            <p className="hint">模擬撮影を準備中…</p>
            {fixedWorkspace === 'studio' && <button type="button" onClick={closeWorkspaceFixed}>閉じる</button>}
          </div>}>
            <StudioPanel visible={tab === 'studio'} lab={lab} imported={!!input} importing={importing}
              markerRun={currentMarker} markerActive={markerActive} onEstimator={setStudioEstimator} onVioRotation={setStudioVioRotation}
              fixed={fixedWorkspace === 'studio'} closeFixed={closeWorkspaceFixed} captureButton={captureButton} />
          </Suspense></div>}
        </dialog>
        {canMonitor && <FixedMonitor dialogRef={monitorDialog} slotRef={setMonitorContainer} section={monitor?.section}
          selectSection={(section) => { if (section !== monitor?.section) openMonitor(section); }}
          close={() => monitorDialog.current?.close()}
          onClose={() => { if (!monitorDialog.current?.open) setMonitor(null); }}
          capture={captureButton && <>
            <span>記録 {format(total, 0)} 件</span>
            {captureButton}
          </>} />}
      </main>
    </>
  );
}
