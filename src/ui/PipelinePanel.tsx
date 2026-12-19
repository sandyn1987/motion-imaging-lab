import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { MAX_PIPELINES } from '../pipeline/contracts';
import type { Pipeline } from '../pipeline/contracts';
import { initialPipelines, MAX_PRESET_BYTES, readPresets, writePresets } from '../pipeline/presets';
import type { Recordings, Session } from '../recording/session';
import type { LiveOrientation } from '../recording/lab';
import { downloadFile } from '../storage/files';
import { artifactPaths } from '../storage/archive';
import { livePoseView, poseAngleIssue, recordedPoseAt } from '../visualization/pose';
import { Waveform, WaveformDisplay } from '../visualization/Waveform';
import { format, permissionLabels } from './Diagnostics';
import { MonitorPages } from './FixedMonitor';
import type { MonitorSlot } from './FixedMonitor';
import { comparisonCharts } from './PipelineComparison';
import { PipelineEditor } from './PipelineEditor';
import { usePipelineRuns } from './usePipelineRuns';
import { SpectrumPanel } from './SpectrumPanel';

const PoseCanvas = lazy(() => import('../visualization/PoseCanvas').catch(() => ({
  default: () => <div className="pose-canvas"><p role="status">3D表示を読み込めませんでした。</p></div>,
})));

interface Props {
  visible: boolean;
  recordings: Recordings | undefined;
  elapsed: number;
  live: boolean;
  liveOrientation: LiveOrientation | null;
  monitor?: MonitorSlot;
  monitorOpen: boolean;
  onMonitor?: (page: string) => void;
  saveSettingsTo?: Session;
}

export function PipelinePanel({ visible, recordings, elapsed, live, liveOrientation, monitor, monitorOpen, onMonitor, saveSettingsTo }: Props) {
  const [pipelines, setPipelines] = useState<readonly Pipeline[]>(initialPipelines);
  const [selected, setSelected] = useState(initialPipelines[0].id);
  const [windowMs, setWindowMs] = useState(10_000);
  const [cursor, setCursor] = useState<{ motion: Recordings['motion'] | undefined; tMs: number } | null>(null);
  const [axis, setAxis] = useState<0 | 1 | 2>(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const counter = useRef(0);
  const file = useRef<HTMLInputElement>(null);
  const motion = recordings?.motion;
  const seeked = !live && cursor && cursor.motion === motion ? Math.min(elapsed, cursor.tMs) : null;
  const end = seeked ?? Math.max(windowMs, elapsed);
  const start = Math.max(0, end - windowMs);
  const { views, computing } = usePipelineRuns(pipelines, recordings, start, end, live, visible || !!monitor);
  useEffect(() => {
    if (live) setCursor(null);
  }, [live]);
  useEffect(() => {
    if (saveSettingsTo) saveSettingsTo.artifacts.set(artifactPaths.pipelines, writePresets(pipelines));
  }, [pipelines, saveSettingsTo]);
  if (!visible && !monitor) return null;

  const selectedPipeline = pipelines.find(({ id }) => id === selected) ?? pipelines[0];
  const selectedRun = views.find(({ definition }) => definition === selectedPipeline);
  const livePose = liveOrientation ? livePoseView(liveOrientation) : null;
  const orientation = livePose
    ? livePose.observation
    : recordedPoseAt(recordings?.orientation ?? [], Math.min(end, elapsed));
  const q = orientation?.value.qWorldFromDevice ?? null;
  const absolute = orientation?.value.absolute;
  const ageMs = livePose?.ageMs ?? null;
  const poseReference = absolute === true ? '絶対属性あり' : absolute === false ? '相対姿勢' : '絶対属性不明';
  let poseStatus = q ? poseReference : poseAngleIssue(orientation) ?? '姿勢データなし';
  if (livePose?.blocked && liveOrientation?.permission) poseStatus = permissionLabels[liveOrientation.permission.state];
  else if (livePose?.held) poseStatus = '最終観測を保持';
  else if (livePose) poseStatus = livePose.detail ?? livePose.unavailable ?? poseStatus;
  const charts = comparisonCharts({ recordings, pipelines, views, start, end, live, axis });
  const counts = views.length > 0 ? <ul className="pipeline-counts">
    {views.map(({ definition, counts: result, error: issue }) => <li key={definition.id}>
      <b>{definition.name.trim() || '無題'}</b> {issue ? '設定エラー' :
        `${format(result?.total, 0)} 件 · 全成分有効 ${format(result?.valid, 0)} · 全成分欠損 ${format(result?.missing, 0)}`}
    </li>)}
  </ul> : null;
  const poseCanvas = <Suspense fallback={<div className="pose-canvas"><p>3D表示を準備中…</p></div>}><PoseCanvas q={q} /></Suspense>;
  const poseReadout = <>
    <div className="pose-readout">
      <span>画面側 +Z</span><span>長辺 +Y</span>
      {livePose?.held && ageMs !== null && <span>観測から {format(ageMs / 1000, 2)} 秒経過</span>}
      {livePose?.held && livePose.detail && <span>{livePose.detail}</span>}
      {liveOrientation && <span>姿勢イベント {format(liveOrientation.latest?.seq ?? 0, 0)} 件</span>}
      {q && <span className="quat-readout">q [x, y, z, w] = [{q.map((n) => format(n, 3)).join(', ')}]</span>}
    </div>
    <p className="hint">ブラウザが観測した端末姿勢です。赤・緑・青は X・Y・Z 軸を示します。</p>
  </>;
  const axisControl = <label className="monitor-axis">表示軸
    <select aria-label="表示軸" value={axis} onChange={(e) => setAxis(Number(e.target.value) as 0 | 1 | 2)}>
      {['X', 'Y', 'Z'].map((name, i) => <option key={name} value={i}>{name}</option>)}
    </select>
  </label>;
  const atLimit = pipelines.length >= MAX_PIPELINES;
  const newId = () => {
    const used = new Set(pipelines.flatMap(({ id, steps }) => [
      id, ...steps.flatMap((step) => step.other && 'step' in step.other ? [step.id, step.other.step] : [step.id]),
    ]));
    let id: string;
    do { id = `edit-${++counter.current}`; } while (used.has(id));
    return id;
  };

  function add(copy?: Pipeline) {
    if (atLimit) return;
    const id = newId();
    const next = copy
      ? { ...copy, id, name: `${copy.name.slice(0, 36)} の複製` }
      : { id, name: `パイプライン ${pipelines.length + 1}`, source: 'gyroRadS' as const, steps: [] };
    setPipelines([...pipelines, next]);
    setSelected(id);
    setError('');
  }

  async function loadSettings(source: File | undefined) {
    if (!source || loading) return;
    setError('');
    setLoading(true);
    try {
      if (source.size > MAX_PRESET_BYTES) throw new Error('設定ファイルが 32 KiB を超えています。');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await source.arrayBuffer());
      const next = readPresets(text);
      setPipelines(next);
      setSelected(next[0].id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }

  const processingPanel = visible && (
    <div className="processing-layout">
      <section className="panel processing-editor" aria-labelledby="pipelines-heading">
        <div className="panel-heading"><h2 id="pipelines-heading">パイプライン</h2>
          <span className="subtle">{pipelines.length} / {MAX_PIPELINES}</span></div>
        <label className="pipeline-select">編集するパイプライン
          <select aria-label="編集するパイプライン" value={selectedPipeline.id} onChange={(e) => setSelected(e.target.value)}>
            {pipelines.map(({ id, name }) => <option key={id} value={id}>{name.trim() || '無題'}</option>)}
          </select>
        </label>
        <div className="pipeline-actions">
          <button type="button" disabled={atLimit} onClick={() => add()}>新規</button>
          <button type="button" disabled={atLimit} onClick={() => add(selectedPipeline)}>複製</button>
          <button type="button" disabled={pipelines.length === 1} onClick={() => {
            const remaining = pipelines.filter(({ id }) => id !== selectedPipeline.id);
            setPipelines(remaining);
            setSelected(remaining[0].id);
          }}>パイプラインを削除</button>
        </div>
        <PipelineEditor value={selectedPipeline} newId={newId} error={selectedRun?.error}
          onChange={(value) => setPipelines(pipelines.map((pipeline) => pipeline.id === value.id ? value : pipeline))} />
        <div className="pipeline-actions preset-actions">
          <button type="button" onClick={() => {
            setError('');
            try { downloadFile('pipelines.json', writePresets(pipelines), 'application/json'); }
            catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
          }}>設定を保存</button>
          <button type="button" disabled={loading} onClick={() => file.current?.click()}>設定を読み込む</button>
          <input hidden ref={file} type="file" accept=".json,application/json" onChange={(e) => {
            const chosen = e.target.files?.[0];
            e.target.value = '';
            void loadSettings(chosen);
          }} />
        </div>
        {error && <p className="notice error" role="alert">{error}</p>}
      </section>
      <div className="processing-results">
        <section className="panel processing-comparison" aria-labelledby="comparison-heading">
          <div className="panel-heading"><h2 id="comparison-heading">波形比較</h2>
            {computing && <span className="status" role="status">演算中</span>}
          </div>
          <div className="pipeline-actions compare-controls">
            <label>表示範囲 <select aria-label="表示範囲" value={windowMs} onChange={(e) => setWindowMs(Number(e.target.value))}>
              {[5, 10, 20, 30].map((s) => <option key={s} value={s * 1000}>{s} 秒</option>)}
            </select></label>
            {axisControl}
          </div>
          {!live && elapsed > 0 && <label className="seek">表示末端 {format((seeked ?? elapsed) / 1000)} s
            <input type="range" min={0} max={elapsed} step="any" value={seeked ?? elapsed}
              onChange={(e) => setCursor({ motion, tMs: Number(e.target.value) })} />
          </label>}
          {!motion?.length && <p className="hint">計測を開始するか、記録タブからモーション CSV を読み込んでください。</p>}
          <div className="pipeline-plots">
            {charts.map(({ id, props, legend }) => <div key={id}>
              <Waveform props={props} paused={monitorOpen} onMonitor={onMonitor && (() => onMonitor(id))} />
              {legend}
            </div>)}
          </div>
          {counts}
        </section>
        <SpectrumPanel motion={motion} source={selectedPipeline.source} points={selectedRun?.points} outputUnit={selectedRun?.signal?.unit}
          axis={axis} outputAxis={selectedRun?.signal?.shape === 'scalar' ? 0 : axis} start={start} end={end} unavailable={live || computing} />
        <section className="panel pose-panel" aria-labelledby="pose-heading">
          <div className="panel-heading"><h2 id="pose-heading">端末の3D姿勢</h2>
            <div className="panel-actions">
              <span className="status">{poseStatus}</span>
              {onMonitor && <button type="button" className="wave-monitor-button" aria-label="端末の3D姿勢を固定表示"
                onClick={() => onMonitor('pose')}>固定表示</button>}
            </div>
          </div>
          {monitorOpen ? <div className="pose-canvas" aria-hidden="true" /> : poseCanvas}
          {poseReadout}
        </section>
      </div>
    </div>
  );
  return (
    <>
      {processingPanel}
      {monitor && <MonitorPages slot={monitor} pages={[
        ...charts.map(({ id, props, legend, scalar }) => ({
          id, title: `${props.title} · ${props.unit}`,
          controls: scalar ? null : axisControl,
          content: <><WaveformDisplay props={props} />{legend}</>,
        })),
        { id: 'pose', title: '端末の3D姿勢', content: <><span className="status">{poseStatus}</span>{poseCanvas}{poseReadout}</> },
        { id: 'counts', title: '演算結果の件数', content: counts ?? <p className="hint">演算結果を待機中</p> },
      ]} />}
    </>
  );
}
