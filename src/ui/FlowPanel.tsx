import { useEffect, useState } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { Lab } from '../recording/lab';
import { artifactPaths } from '../storage/archive';
import { downloadFile } from '../storage/files';
import { frameGeometry } from '../vision/browser';
import { trackFlow } from '../vision/flowBrowser';
import { featureCsv, flowCsv, resultJson, rotationPairs } from '../vision/flowRecording';
import type { FlowRun } from '../vision/flowRecording';
import { flowCalibration, maxFlowFrames } from '../vision/flowTypes';
import type { FlowObservation } from '../vision/flowTypes';
import { alignmentHoldout, AlignmentError, compensatedTracks, eligibleRotationPairs, evaluateAlignment, gyroRotationFor, GyroTimeline,
  minAlignmentPairs } from '../vision/gyroAlignment';
import type { GyroAlignment } from '../vision/gyroAlignment';
import { sameGeometry } from '../vision/types';
import type { Intrinsics } from '../vision/types';
import { correspondences } from '../vision/twoView';
import { format } from './Diagnostics';
import { validLeverArm, VioRun, vioSettings } from '../estimation/vio';
import { leverArmJson, readLeverArm, vioJson } from '../estimation/vioRecording';
import { vioStatusLabels } from './vioLabels';

const labels: Record<FlowObservation['status'], string> = {
  initializing: '特徴点の取得', 'frame-gap': 'フレーム不連続・再初期化', ok: '方向・相対位置を取得',
  'few-tracks': '追跡点不足', 'weak-consensus': '低品質・動体や外れ値の可能性',
  'rotation-only': '回転で説明可能・並進を保留', 'low-parallax': '視差不足', planar: '平面優勢・並進を保留',
  'pose-ambiguous': '相対姿勢が不定', 'map-lost': '相対軌跡の追跡喪失',
};
const graphs = { flow: '補償前のフロー', residual: '補償後の残差', path: '相対軌跡 XZ' } as const;
type Graph = keyof typeof graphs;
const layouts = { equal: '均等に表示', camera: '映像を拡大', result: '結果を拡大' } as const;
type Layout = keyof typeof layouts;

function FlowGraphic({ run, graph }: { run: FlowRun; graph: Graph }) {
  const last = run.rows.at(-1);
  if (!last) return <p className="hint">画像を処理中…</p>;
  if (graph === 'path') {
    const latest = [...run.rows].reverse().find(({ observation }) => observation.location)?.observation.location;
    if (!latest) return <p className="hint">有効な相対軌跡がありません。</p>;
    const points = run.rows.flatMap(({ observation }) => observation.location?.segment === latest.segment ?
      [observation.location.position] : []);
    const extent = Math.max(1, ...points.map(([x, , z]) => Math.max(Math.abs(x), Math.abs(z))));
    const xy = ([x, , z]: readonly number[]) => [180 + x * 66 / extent, 80 - z * 66 / extent];
    let connected = false;
    const commands = run.rows.flatMap(({ observation }) => {
      const position = observation.location?.segment === latest.segment ? observation.location.position : null;
      if (!position) { connected = false; return []; }
      const command = (connected ? 'L' : 'M') + xy(position).join(',');
      connected = true;
      return [command];
    });
    return <svg className="flow-graphic" viewBox="0 0 360 160" role="img" aria-label="単眼VOの相対軌跡 XZ">
      <path d="M12 80H348 M180 10V148" stroke="#a6bbb5" />
      <path d={commands.join(' ')} stroke="#007e77" fill="none" strokeWidth="2" />
      <circle cx={xy(latest.position)[0]} cy={xy(latest.position)[1]} r="4" fill="#ac571c" />
      <text x="310" y="72">+X</text><text x="186" y="20">+Z</text>
      <text x="8" y="151">区間 {latest.segment} · ±{format(extent, 2)} 相対単位</text>
    </svg>;
  }
  const { width, height } = run.calibration.geometry;
  if (graph === 'residual' && !last.compensation) return <p className="hint">このフレームのジャイロ補償は利用できません。</p>;
  const modelInliers = new Set(last.observation.inlierIds);
  const lines = graph === 'residual'
    ? (last.compensation?.tracks.map(({ id, predicted, to }) => ({ id, start: predicted, to })) ?? [])
    : correspondences(last.observation.tracks, run.calibration).map(({ id, pixel1, pixel2 }) => ({ id, start: pixel1, to: pixel2 }));
  return <svg className="flow-graphic" viewBox={`0 0 ${width} ${height}`} role="img"
    aria-label={graph === 'residual' ? 'ジャイロ回転補償後の残差' : '回転補償前のオプティカルフロー'}>
    {lines.map(({ id, start, to }) => <g key={id} stroke={modelInliers.has(id) ? '#146b5a' : '#a2663c'} strokeWidth="1.5">
      <line x1={start[0]} y1={start[1]} x2={to[0]} y2={to[1]} />
      <circle cx={to[0]} cy={to[1]} r="1.4" />
    </g>)}
  </svg>;
}

interface Props {
  lab: Lab;
  video: RefObject<HTMLVideoElement | null>;
  calibration: Intrinsics | null;
  resultHost: HTMLDivElement | null;
  enabled: boolean;
  keepVioTracking: boolean;
}

export default function FlowPanel({ lab, video, calibration, resultHost, enabled, keepVioTracking }: Props) {
  const [active, setActive] = useState<FlowRun | null>(null);
  const [run, setRun] = useState<FlowRun | null>(null);
  const [evaluated, setEvaluated] = useState<GyroAlignment | null>(null);
  const [count, setCount] = useState(0);
  const [message, setMessage] = useState('');
  const [graph, setGraph] = useState<Graph>('flow');
  const [layout, setLayout] = useState<Layout>('equal');
  const [setup, setSetup] = useState(false);
  const [liveVio, setLiveVio] = useState(false);
  const [leverDraft, setLeverDraft] = useState(['', '', '', '']);
  const [fusion, setFusion] = useState<{ id: string; run: VioRun } | null>(null);
  const [holdout, setHoldout] = useState<ReturnType<typeof alignmentHoldout>>(null);
  const session = lab.session;
  const savedRun = run?.sessionId === session?.identity.sessionId ? run : null;
  const alignment = evaluated && evaluated.sessionId === session?.identity.sessionId &&
    evaluated.calibrationId === calibration?.id ? evaluated : null;
  const latest = savedRun?.rows.at(-1);
  const imageCheck = latest?.observation.alignmentImage;
  const rotationSupport = latest?.observation.rotationSupport;
  const eligiblePairs = setup && savedRun ? eligibleRotationPairs(rotationPairs(savedRun)).length : 0;
  const evaluation = savedRun?.alignmentEvaluation;
  const lever = session && calibration ? readLeverArm(session.artifacts.get(artifactPaths.leverArm),
    session.identity.sessionId, calibration.id) : null;
  const liveFit = fusion?.id === savedRun?.id ? fusion?.run.rows.at(-1) : null;
  const activeVio = !!active && active.id === fusion?.id;
  const acquire = (enabled || keepVioTracking && activeVio) && (!activeVio || lab.sensorsActive);

  useEffect(() => {
    if (!active) return;
    const current = video.current;
    if (!current || !acquire || !session || !calibration || session.identity.sessionId !== active.sessionId) {
      setActive(null);
      return;
    }
    try {
      const fit = active.alignment;
      const vio = fusion?.id === active.id ? fusion.run : null;
      const feed = vio ? { id: active.id, row: null as ReturnType<VioRun['observe']> | null } : null;
      session.vioLive = feed;
      const release = trackFlow(current, session.identity.sessionT0Ms, calibration, active.calibration, active.id, {
        purpose: active.purpose, diagnostics: active.capture, rotation: fit ? {
          offsetMs: fit.cameraToGyroOffsetMs, read: (previous, frame) => session.sensorMode === 'device' ?
            gyroRotationFor(previous, frame, fit, new GyroTimeline(session.motion.rows.slice(-500))) : null,
        } : null,
      }, (observation, rotation) => {
          if (!active.rows.length) {
            if (active.purpose === 'alignment') {
              session.artifactSources.set(artifactPaths.rotationEvaluation, () => resultJson(active));
            } else {
              session.artifacts.delete(artifactPaths.vio);
              session.artifactSources.delete(artifactPaths.vio);
              session.artifactSources.set(artifactPaths.visualOdometry, () => resultJson(active));
              session.artifactSources.set(artifactPaths.features, () => featureCsv(active));
              session.artifactSources.set(artifactPaths.opticalFlow, () => flowCsv(active));
              if (vio) {
                session.artifactSources.set(artifactPaths.vio, () => vioJson({ id: active.id, sessionId: active.sessionId,
                  calibrationId: active.calibration.id }, vio, holdout));
              }
            }
          }
          const compensation = rotation ? compensatedTracks(observation.tracks, active.calibration, rotation, observation.direction !== null) : null;
          const receivedTMs = performance.now() - session.identity.sessionT0Ms;
          active.rows.push({ observation, compensation, deliveryLagMs: Math.max(0, receivedTMs - observation.frame.tMs) });
          if (feed && vio && lab.sensorsActive) feed.row = vio.observe(observation, receivedTMs);
          setCount(active.rows.length);
        }, (reason) => { setMessage(reason); setActive(null); });
      return () => {
        release();
        if (session.vioLive === feed) session.vioLive = null;
      };
    } catch (cause) {
      session.vioLive = null;
      setMessage(cause instanceof Error ? cause.message : String(cause));
      setActive(null);
    }
  }, [active, acquire, session, calibration, video, lab, fusion, holdout]);

  function begin(): void {
    const current = video.current && frameGeometry(video.current);
    if (!session || !calibration || !current || !sameGeometry(current, calibration.geometry)) {
      setMessage('内部校正と同じカメラ・向き・解像度でプレビューを開始してください。');
      return;
    }
    if (setup && (session.sensorMode !== 'device' || !lab.sensorsActive)) {
      setMessage('「端末センサー」を選び、計測開始を押してから回転を記録してください。');
      return;
    }
    if (setup && typeof video.current?.requestVideoFrameCallback !== 'function') {
      setMessage('フレーム通知APIを利用できないため、時刻差と軸を評価できません。');
      return;
    }
    if (!setup && liveVio && (!alignment || !lever || !lab.sensorsActive || session.sensorMode !== 'device' ||
      (holdout?.corrected.rms ?? 0) > vioSettings.maxTimingHoldoutRmsDeg)) {
      setMessage('端末センサーの計測、同じセッションでの有効な時刻・軸の評価、中心間距離の登録が必要です。');
      return;
    }
    const next: FlowRun = { id: globalThis.crypto.randomUUID(), sessionId: session.identity.sessionId,
      purpose: setup ? 'alignment' : 'odometry', calibration: flowCalibration(calibration), alignment: setup ? null : alignment,
      leverArm: !setup && liveVio ? lever ?? undefined : undefined,
      capture: { notifications: 0, repeatedSamples: 0, samplesWithoutFrameTiming: 0, lastNotification: null, stopped: null }, rows: [] };
    session.artifacts.set(artifactPaths.intrinsics, JSON.stringify(calibration));
    setMessage('');
    setCount(0);
    setRun(next);
    setFusion(!setup && liveVio ? { id: next.id, run: new VioRun(session.recordings, alignment, lever) } : null);
    setActive(next);
  }

  function saveLever(): void {
    if (!session || !calibration || leverDraft.some((value) => !value.trim())) return;
    const [x, y, z, sigma] = leverDraft.map((value) => Number(value) / 1000);
    const next = { deviceM: [x, y, z] as const, sigmaM: sigma };
    if (!validLeverArm(next)) { setMessage('中心間距離は400 mm以内、不確かさは0より大きく400 mm以下で入力してください。'); return; }
    session.artifacts.set(artifactPaths.leverArm, leverArmJson(next, session.identity.sessionId, calibration.id));
    setMessage('中心間距離をこのセッションの校正に登録しました。');
    setLeverDraft(['', '', '', '']);
  }

  function stop(): void {
    if (!active) return;
    active.capture.stopped = '操作で記録を停止しました。';
    if (setup && active.rows.length < 2) {
      setMessage('処理済みの画像が2枚未満です。カメラ通知の件数を確認し、診断JSONを保存してください。');
    }
    setActive(null);
  }

  function evaluate(): void {
    if (!savedRun || !session || !calibration || session.sensorMode !== 'device') {
      setMessage('端末センサーを計測しながら、静止したシーンで回転を記録してください。');
      return;
    }
    if (savedRun.calibration.id !== calibration.id) {
      setMessage('現在の内部校正で画像とジャイロを記録してください。');
      return;
    }
    if (savedRun.alignment) {
      setMessage('この画面の「評価用の回転を記録」で、再評価用のデータを取得してください。');
      return;
    }
    if (savedRun.rows.at(-1)?.observation.frame.clock === 'video-poll') {
      setMessage('フレーム通知APIを利用できないため、時刻差と軸を評価できません。');
      return;
    }
    setMessage('');
    try {
      const result = evaluateAlignment(rotationPairs(savedRun), new GyroTimeline(session.motion.rows), calibration.id, session.identity.sessionId);
      const check = alignmentHoldout(result, new GyroTimeline(session.motion.rows));
      savedRun.alignmentEvaluation = result.diagnostics;
      session.artifacts.set(artifactPaths.frameAlignment, JSON.stringify({ ...result, holdout: check, evaluationRunId: savedRun.id }, null, 2));
      setHoldout(check);
      setEvaluated(result);
    } catch (cause) {
      savedRun.alignmentEvaluation = cause instanceof AlignmentError ? cause.diagnostics : undefined;
      setEvaluated(null);
      setHoldout(null);
      setMessage(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const direction = latest?.observation.direction;
  const gyroDirection = latest?.compensation?.direction;
  const graphic = savedRun ? <FlowGraphic run={savedRun} graph={graph} /> : <p className="hint">画像推定の結果待ち</p>;
  const comparison = resultHost && !setup ? createPortal(
    <figure className="flow-comparison-result" data-layout={layout}>
      <figcaption>{graphs[graph]}</figcaption>
      {graphic}
    </figure>,
    resultHost,
  ) : null;
  return <div className="flow-panel">
    {comparison}
    <div className="vision-buttons">
      <button type="button" className={active ? 'stop' : 'primary'} disabled={!active && (!enabled || !calibration)}
        onClick={() => active ? stop() : begin()}>{active ?
          (active.purpose === 'alignment' ? '評価用の記録を停止' : '画像推定を停止') :
          setup ? '評価用の回転を記録' : '画像推定を開始'}</button>
      <button type="button" disabled={!!active} onClick={() => setSetup(!setup)}>{setup ? '結果へ戻る' : '時刻・軸の評価'}</button>
      {!setup && <button type="button" disabled={!!active || !savedRun?.rows.length}
        onClick={() => savedRun && downloadFile('monocular_vo.json', resultJson(savedRun), 'application/json')}>推定結果を保存</button>}
    </div>
    {setup ? <div className="flow-alignment">
      <p className="hint">端末センサーの計測を先に開始します。評価用の回転を記録し、離れた静止物にカメラを向けて、位置を保ちつつ左右・上下に回します。</p>
      <div className="vision-buttons">
        <button type="button" disabled={!!active || (savedRun?.rows.length ?? 0) < 2 || session?.sensorMode !== 'device'} onClick={evaluate}>時刻差と軸を評価</button>
        {alignment && <button type="button" onClick={() => {
          setEvaluated(null);
          setHoldout(null);
        }}>補償を解除</button>}
      </div>
      <p className="hint">{alignment ? `フレーム時刻への加算 ${alignment.cameraToGyroOffsetMs} ms · 候補範囲 ${alignment.plausibleOffsetMs.join('〜')} ms · 回転 RMS ${format(alignment.rmsDeg, 2)}° · ${alignment.pairCount} 区間。次回の画像推定から適用。` :
        '未評価 · ジャイロ補償は無効。内部校正があれば画像のみで推定できます。'}</p>
      {alignment && <details open>
        <summary>同期残差と中心間距離</summary>
        <p className="hint">{alignment.gyroClock} · 探索比較範囲 {alignment.comparisonOffsetMs.join('〜')} ms · 回転残差 P90 {format(alignment.p90Deg, 2)}°</p>
        <p className="hint">{holdout ? `後半 ${holdout.testPairs} 区間の回転RMS 補正前 ${format(holdout.uncorrected?.rms, 2)}° → 補正後 ${format(holdout.corrected.rms, 2)}° · 前半のみの最適時刻差 ${holdout.offsetMs} ms · 全区間との軸角差 ${format(holdout.rotationDifferenceDeg, 2)}°` :
          '前半と後半を分けた検証には、両軸の回転と連続したジャイロ区間が必要です。'}</p>
        <p className="hint">{lever ? `登録値 XYZ ${lever.deviceM.map((x) => format(x * 1000, 1)).join(' / ')} mm · 不確かさ ${format(lever.sigmaM * 1000, 1)} mm` :
          '端末座標でIMU中心から光学中心へのベクトルを入力します。位置が不明な場合は未登録のままにしてください。'}</p>
        <div className="vio-inputs">
          {['X mm', 'Y mm', 'Z mm', '不確かさ mm'].map((label, index) =>
            <label key={label}>{label}<input type="number" step="any" value={leverDraft[index]} onChange={(event) => {
              const next = event.currentTarget.value;
              setLeverDraft((values) => values.map((value, i) => i === index ? next : value));
            }} /></label>)}
        </div>
        <button type="button" disabled={leverDraft.some((value) => !value.trim())} onClick={saveLever}>中心間距離を登録</button>
      </details>}
      {savedRun && <p className="hint">カメラ通知 {savedRun.capture.notifications} 件 · 処理済み画像 {savedRun.rows.length} 枚
        {' · '}回転候補 {eligiblePairs} 区間（最低 {minAlignmentPairs}）</p>}
      {imageCheck && <p className="hint">直近 {Math.round(imageCheck.spanMs)} ms · 校正済み対応点 {imageCheck.calibratedTracks} 点
        {' · '}回転モデル一致 {rotationSupport == null ? '—' : `${format(rotationSupport * 100, 0)}%`}
        {' · '}画像回転 {format(imageCheck.rotationDeg, 2)}°</p>}
      {evaluation && <p className="hint">有効なジャイロ {evaluation.gyroSamples} 件 · {evaluation.timingEvaluated ?
        `ジャイロ対応 最大 ${evaluation.maxMatchedPairs} 区間 · 時刻差を比較可能 最大 ${evaluation.maxComparablePairs} 区間` :
        '時刻差の比較は未実行'}</p>}
      {savedRun && !active ? <button type="button" onClick={() =>
        downloadFile('monocular_vo.json', resultJson(savedRun), 'application/json')}>診断JSONを保存</button> : null}
    </div> : <>
      <label className="vio-live-toggle"><input type="checkbox" checked={liveVio} disabled={!!active}
        onChange={(event) => setLiveVio(event.currentTarget.checked)} />画像推定と同時にVIOを実行</label>
      {liveFit && <p className="hint" role="status">VIO · {vioStatusLabels[liveFit.status]}
        {liveFit.positionM && ` · XYZ ${liveFit.positionM.map((x) => format(x, 2)).join(' / ')} m`}</p>}
      <div className="vision-buttons flow-display-controls">
        <select aria-label="画像推定の表示" value={graph} onChange={(event) => setGraph(event.currentTarget.value as Graph)}>
          {Object.entries(graphs).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        {resultHost && <select className="flow-layout-select" aria-label="映像と結果の表示幅" value={layout}
          onChange={(event) => setLayout(event.currentTarget.value as Layout)}>
          {Object.entries(layouts).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>}
      </div>
      {latest ? <div className="flow-readout">
        <p className="hint" role="status">{labels[latest.observation.status]} · {count}/{maxFlowFrames} フレーム</p>
        <p className="hint">フロー {format(latest.compensation?.rawPx ?? latest.observation.flowPx, 2)} px
          {' → '}残差 {format(latest.compensation?.residualPx, 2)} px</p>
        <details className="flow-readout-detail">
          <summary>追跡品質・並進方向</summary>
          <p className="hint">追跡 {latest.observation.tracks.length} / インライア {latest.observation.inlierIds.length}
            {latest.observation.location?.source === 'pnp' && ` · PnP ${latest.observation.location.inliers} 点`}
            {' · '}{format(latest.observation.processingMs, 1)} ms/処理</p>
          <p className="hint">再投影 {format(latest.observation.location?.reprojectionPx ?? latest.observation.reprojectionPx, 2)} px
            {' · '}視差 {format(latest.observation.parallaxDeg, 2)}°</p>
          <p className="hint">並進方向（前フレームのカメラ座標） {direction?.map((x) => format(x, 2)).join(' / ') ?? '—'}
            {gyroDirection && ` · 補償後 ${gyroDirection.map((x) => format(x, 2)).join(' / ')}`}</p>
        </details>
      </div> : <p className="hint">{calibration ? 'ジャイロ補償を使う場合は時刻・軸を先に評価します。' : 'カメラの内部校正が必要です。'}</p>}
      {savedRun && !comparison && graphic}
      {graph === 'path' && <p className="hint">単眼VOのスケールは不明です。相対軌跡の区間ごとに原点とスケールが異なります。</p>}
    </>}
    {message && <p className="notice" role="status">{message}</p>}
  </div>;
}
