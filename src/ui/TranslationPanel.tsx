import { useEffect, useMemo, useRef, useState } from 'react';
import { compareTranslation, methods, positionsFor, readReference } from '../analysis/translation';
import type { Alignment, Method, ReferencePoint } from '../analysis/translation';
import { inertialSettings, InertialRun } from '../estimation/inertial';
import type { InertialRow, InertialState, Vec3 } from '../estimation/inertial';
import type { Recordings } from '../recording/session';
import { downloadFile } from '../storage/files';
import { artifactPaths } from '../storage/archive';
import { readMarkerRun } from '../vision/types';
import type { MarkerRun } from '../vision/types';
import { format } from './Diagnostics';

const labels: Record<Method, string> = {
  baseline: '単純二重積分（端末軸）', corrected: '座標変換・バイアス補正', zupt: '座標変換・バイアス補正・ZUPT', marker: 'ArUco/PnP（カメラ中心）',
};

const status: Record<InertialRow['status'], string> = {
  'missing-motion': '加速度欠損', 'missing-pose': '対応する姿勢なし', 'missing-gyro': '角速度欠損',
  calibrating: '静止校正待ち', moving: '移動判定', stationary: '静止判定',
};

function estimateCsv(rows: readonly InertialRow[]) {
  const states = methods.filter((method) => method !== 'marker');
  const fields = states.flatMap((key) => [`${key}_segment`, ...['x', 'y', 'z'].map((axis) => `${key}_p${axis}_m`),
    ...['x', 'y', 'z'].map((axis) => `${key}_v${axis}_m_s`)]);
  const header = ['seq', 't_ms', 'time_source', 'status', 'bias_x_m_s2', 'bias_y_m_s2', 'bias_z_m_s2', ...fields].join(',');
  const cells = (state: InertialState | null) => state ? [state.segment, ...state.positionM, ...state.velocityMps] : Array<null>(7).fill(null);
  return [header, ...rows.map((row) => [
    row.seq, row.tMs, row.timeSource, row.status, ...(row.biasDevice ?? [null, null, null]), ...states.flatMap((key) => cells(row[key])),
  ].join(','))].join('\n') + '\n';
}

function PathView({ points, plane, method }: {
  points: ReturnType<typeof positionsFor>; plane: 'XY' | 'XZ' | 'YZ'; method: Method;
}) {
  const graphics = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = graphics.current;
    const ctx = canvas?.getContext('2d');
    if (!ctx || !canvas) return;
    const [a, b] = plane === 'XY' ? [0, 1] : plane === 'XZ' ? [0, 2] : [1, 2];
    const anchor = points.find(({ positionM }) => positionM)?.positionM;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!anchor) return;
    let range = 0.01;
    for (const { positionM } of points) if (positionM) {
      range = Math.max(range, Math.abs(positionM[a] - anchor[a]), Math.abs(positionM[b] - anchor[b]));
    }
    const [centerX, centerY] = [canvas.width / 2, canvas.height / 2];
    const scale = (centerY - 22) / range;
    ctx.strokeStyle = '#9db3a8';
    ctx.fillStyle = '#42574d';
    ctx.font = '13px sans-serif';
    ctx.beginPath();
    ctx.moveTo(10, centerY); ctx.lineTo(canvas.width - 10, centerY);
    ctx.moveTo(centerX, 10); ctx.lineTo(centerX, canvas.height - 10);
    ctx.stroke();
    ctx.fillText(`${plane[0]} (m)`, canvas.width - 50, centerY - 6);
    ctx.fillText(`${plane[1]} (m)`, centerX + 5, 18);
    ctx.fillText(`±${format(range, 3)} m`, 10, 18);
    ctx.strokeStyle = '#006d58';
    ctx.lineWidth = 2;
    ctx.beginPath();
    let segment: number | null = null;
    let previousT = -Infinity;
    for (const point of points) {
      if (!point.positionM) { segment = null; continue; }
      const x = centerX + (point.positionM[a] - anchor[a]) * scale;
      const y = centerY - (point.positionM[b] - anchor[b]) * scale;
      if (segment === null || point.segment !== segment || point.tMs <= previousT || point.tMs - previousT > 500) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      segment = point.segment;
      previousT = point.tMs;
    }
    ctx.stroke();
  }, [points, plane]);
  return <canvas ref={graphics} className="trajectory" width="560" height="260" aria-label={`${labels[method]}の${plane}平面投影`} />;
}

interface Props {
  recordings: Recordings | undefined;
  marker: MarkerRun | null;
  active: boolean;
  sessionId: string | null;
  inputKind: string | null;
  onArtifact: (path: string, content: string | null) => void;
}

export default function TranslationPanel({ recordings, marker, active, sessionId, inputKind, onArtifact }: Props) {
  const [rows, setRows] = useState<readonly InertialRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [method, setMethod] = useState<Method>('zupt');
  const [plane, setPlane] = useState<'XY' | 'XZ' | 'YZ'>('XY');
  const [refText, setRefText] = useState('');
  const [notes, setNotes] = useState('');
  const [tolerance, setTolerance] = useState('150');
  const [offset, setOffset] = useState('0');
  const [rpy, setRpy] = useState('');
  const [comparison, setComparison] = useState<{ reference: ReferencePoint[]; alignment: Alignment; metrics: ReturnType<typeof compareTranslation> } | null>(null);
  const [restored, setRestored] = useState<MarkerRun | null>(null);
  const [error, setError] = useState('');
  const timer = useRef<number | null>(null);

  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);
  const markerRun = restored ?? marker;
  const latest = rows.at(-1);
  const current = rows.length === (recordings?.motion.length ?? 0);
  const axes = (value: Vec3 | null) => value ? value.map((component) => format(component, 4)).join(' / ') : '—';
  const settings = comparison?.alignment;
  const markerRowCount = markerRun?.rows.length;
  useEffect(() => { setComparison(null); }, [markerRun, markerRowCount]);
  const trajectory = useMemo(() => positionsFor(rows, markerRun, method, settings ??
    { cameraOffsetMs: 0, toleranceMs: 150, markerToWorldDeg: null }), [rows, markerRun, method, settings, markerRowCount]);

  function calculate(): void {
    if (!recordings || active || busy) return;
    const run = new InertialRun({ motion: recordings.motion.slice(), orientation: recordings.orientation.slice() });
    setBusy(true);
    setError('');
    setComparison(null);
    const step = () => {
      if (run.advance(512)) { timer.current = window.setTimeout(step, 0); return; }
      timer.current = null;
      setRows(run.rows);
      onArtifact(artifactPaths.inertial, estimateCsv(run.rows));
      onArtifact(artifactPaths.inertialSettings, JSON.stringify({
        schemaVersion: 1, algorithmVersion: 1, sessionId, inputKind, settings: inertialSettings,
        source: 'motion.csv + orientation.csv', motionCount: run.rows.length,
        lastMotionTMs: run.rows.at(-1)?.tMs ?? null,
      }));
      setBusy(false);
    };
    step();
  }

  function evaluate(): void {
    try {
      const toleranceMs = Number(tolerance);
      const cameraOffsetMs = Number(offset);
      const degrees = rpy.trim() ? rpy.split(',').map((value) => value.trim()) : null;
      const markerToWorldDeg = degrees?.map(Number) as unknown as Vec3 | undefined;
      if (!tolerance.trim() || !offset.trim() || !Number.isFinite(toleranceMs) || toleranceMs < 1 || toleranceMs > 1000 ||
        !Number.isFinite(cameraOffsetMs) || Math.abs(cameraOffsetMs) > 10_000 ||
        (degrees && (degrees.length !== 3 || degrees.some((value) => !value || !Number.isFinite(Number(value)) || Math.abs(Number(value)) > 360)))) {
        throw new Error('時刻許容幅、補正値、回転の入力を確認してください。');
      }
      const reference = readReference(refText);
      const alignment = { toleranceMs, cameraOffsetMs, markerToWorldDeg: markerToWorldDeg ?? null };
      const next = { reference, alignment, metrics: compareTranslation(rows, markerRun, reference, alignment) };
      setComparison(next);
      onArtifact(artifactPaths.evaluation, evaluationJson(next));
      setError('');
    } catch (cause) {
      setComparison(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  function evaluationJson(result: NonNullable<typeof comparison>): string {
    return JSON.stringify({
      schemaVersion: 1, algorithmVersion: 1, sessionId, inputKind, settings: inertialSettings, notes, ...result,
      referenceSource: 'independent-manual-measurement', calibrationId: markerRun?.calibration.id ?? null,
      markerTimeSources: [...new Set(markerRun?.rows.map((row) => row.timeSource) ?? [])],
    }, null, 2);
  }

  return <section id="translation" className="panel translation-panel" aria-labelledby="translation-heading">
    <h2 id="translation-heading">並進評価</h2>
    <p className="hint">計測を止めるか、モーションと姿勢のCSVを読み込んで演算します。補正方式は各連続区間の先頭で約2秒の静止が必要です。</p>
    <div className="pipeline-actions">
      <button className="primary" disabled={active || busy || !recordings?.motion.length} onClick={calculate}>{busy ? '演算中…' : 'IMU並進を計算'}</button>
      <button disabled={active || busy || !rows.length || !current} onClick={() => downloadFile('imu_translation.csv', estimateCsv(rows), 'text/csv;charset=utf-8')}>位置・速度CSVを保存</button>
    </div>
    {latest && <p className="hint">{rows.length} 件 · 最終行 {status[latest.status]} · 端末軸バイアス {axes(latest.biasDevice)} m/s²</p>}
    {latest && !current && <p className="hint">記録が更新されました。現在の記録に対応する値を取得するには、もう一度計算してください。</p>}
    {latest && current && <div className="table-wrap"><table className="translation-results">
      <thead><tr><th scope="col">方式</th><th scope="col">最終位置 X/Y/Z (m)</th><th scope="col">最終速度 X/Y/Z (m/s)</th><th scope="col">区間</th></tr></thead>
      <tbody>{methods.filter((key) => key !== 'marker').map((key) => <tr key={key}>
        <th scope="row">{labels[key]}</th><td>{axes(latest[key]?.positionM ?? null)}</td><td>{axes(latest[key]?.velocityMps ?? null)}</td>
        <td>{latest[key]?.segment ?? '—'}</td>
      </tr>)}</tbody>
    </table></div>}
    {markerRun && <p className="hint">マーカー ID {markerRun.markerId} · 有効 {markerRun.rows.filter(({ status }) => status === 'ok').length}/{markerRun.rows.length} 件
      · 校正 RMS {format(markerRun.calibration.rmsPx, 3)} px</p>}
    {sessionId && <label className="file-input">同一セッションのマーカー記録を読み込む
      <input disabled={active || busy} type="file" accept=".json,application/json" onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        void (async () => {
          try {
            if (file.size > 4 * 1024 * 1024) throw new Error('マーカー記録が4 MiBを超えています。');
            const next = readMarkerRun(JSON.parse(await file.text()), sessionId);
            setRestored(next);
            onArtifact(artifactPaths.marker, JSON.stringify(next));
            onArtifact(artifactPaths.intrinsics, JSON.stringify(next.calibration));
            setComparison(null);
            setError('');
          } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
        })();
      }} />
    </label>}
    {((rows.length > 0 && current) || markerRun) && <>
      <div className="vision-fields">
        <label>軌跡 <select value={method} onChange={(event) => setMethod(event.target.value as Method)}>
          {methods.map((key) => <option key={key} value={key}>{labels[key]}</option>)}</select></label>
        <label>投影面 <select value={plane} onChange={(event) => setPlane(event.target.value as typeof plane)}>
          <option>XY</option><option>XZ</option><option>YZ</option></select></label>
      </div>
      {trajectory.some(({ positionM }) => positionM)
        ? <PathView points={trajectory} plane={plane} method={method} />
        : <p className="hint">この方式に有効な位置データがありません。</p>}
      <p className="hint">表示原点は最初の有効点です。欠損、時刻不連続、区間の切り替えでは軌跡をつなぎません。</p>
    </>}
    <h3>独立した実測基準との比較</h3>
    <p className="hint">定規やガイドで測った位置をワールド軸で入力します。最初の行を原点合わせに使い、時刻はセッション開始からのmsを指定します。</p>
    <label className="reference-input">実測点 (t_ms, x_m, y_m, z_m)
      <textarea rows={4} maxLength={12_000} value={refText} placeholder={'2500,0,0,0\n4500,0.3,0,0\n6500,0,0,0'}
        onChange={(event) => { setRefText(event.target.value); setComparison(null); }} />
    </label>
    <div className="vision-fields">
      <label>時刻の許容幅 (ms)<input type="number" min="1" max="1000" value={tolerance} onChange={(event) => { setTolerance(event.target.value); setComparison(null); }} /></label>
      <label>カメラ時刻に加える補正 (ms)<input type="number" min="-10000" max="10000" value={offset} onChange={(event) => { setOffset(event.target.value); setComparison(null); }} /></label>
      <label>マーカー→ワールド回転 (X, Y, Z°)<input value={rpy} placeholder="未指定なら距離のみ" maxLength={80}
        onChange={(event) => { setRpy(event.target.value); setComparison(null); }} /></label>
    </div>
    <label className="reference-input">評価条件・時間の不確かさ
      <textarea value={notes} maxLength={2000} rows={2} placeholder="測定方法・回転中心・IMUとカメラの位置差など"
        onChange={(event) => setNotes(event.target.value)} /></label>
    <div className="pipeline-actions">
      <button disabled={active || busy || (rows.length > 0 && !current) || (!rows.length && !markerRun) || !refText.trim()} onClick={evaluate}>誤差を比較</button>
      <button disabled={active || busy || (rows.length > 0 && !current) || !comparison} onClick={() => {
        if (!comparison) return;
        const content = evaluationJson(comparison);
        onArtifact(artifactPaths.evaluation, content);
        downloadFile('translation_evaluation.json', content, 'application/json');
      }}>評価結果を保存</button>
    </div>
    {error && <p className="notice error" role="alert">{error}</p>}
    {comparison && (!rows.length || current) && <div className="table-wrap"><table className="translation-results">
      <thead><tr><th>推定方式</th><th>対応点</th><th>最大時刻残差 ms</th><th>終点距離差 m</th><th>終点位置誤差 m</th><th>復帰誤差 m</th><th>静止ドリフト m</th><th>RMSE m</th></tr></thead>
      <tbody>{methods.map((key) => {
        const value = comparison.metrics[key];
        return <tr key={key}><th scope="row">{labels[key]}</th><td>{value.matched}/{comparison.reference.length}</td>
          <td>{format(value.maxTimeResidualMs, 1)}</td><td>{format(value.endDistanceErrorM, 3)}</td><td>{format(value.endpointErrorM, 3)}</td>
          <td>{format(value.returnErrorM, 3)}</td><td>{format(value.staticDriftM, 3)}</td><td>{format(value.rmseM, 3)}</td></tr>;
      })}</tbody>
    </table></div>}
  </section>;
}
