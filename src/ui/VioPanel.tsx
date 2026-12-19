import { useState } from 'react';
import type { Vec3 } from '../estimation/inertial';
import { analyzeVio, compareVio, readLeverArm, readVioInput, vioJson } from '../estimation/vioRecording';
import type { VioRow } from '../estimation/vio';
import type { Recordings } from '../recording/session';
import { artifactPaths } from '../storage/archive';
import { downloadFile } from '../storage/files';
import { format } from './Diagnostics';
import { vioStatusLabels } from './vioLabels';

interface Props {
  active: boolean;
  sessionId: string | null;
  inputKind: string | null;
  recordings: Recordings | undefined;
  getArtifact: (path: string) => string | undefined;
  onArtifact: (path: string, content: string) => void;
}

const xyz = (v: Vec3 | null) => v?.map((x) => format(x, 3)).join(' / ') ?? '—';

function Trajectory({ rows, row }: { rows: readonly VioRow[]; row: VioRow }) {
  const sameOrigin = rows.filter((sample) => sample.origin === row.origin && row.origin !== null);
  const anchor = sameOrigin.find((sample) => sample.positionM && sample.imuPositionM);
  const curves: { label: string; tint: string; points: (Vec3 | null)[] }[] = anchor ? [
    { label: 'IMU＋ZUPT', tint: '#306399', points: sameOrigin.map((sample) => sample.imuPositionM && [
      sample.imuPositionM[0] - anchor.imuPositionM![0] + anchor.positionM![0],
      sample.imuPositionM[1] - anchor.imuPositionM![1] + anchor.positionM![1],
      sample.imuPositionM[2] - anchor.imuPositionM![2] + anchor.positionM![2],
    ]) },
    { label: '換算した画像位置', tint: '#a65b31', points: sameOrigin.map((sample) => sample.scaledPositionM) },
    { label: 'VIO', tint: '#00796c', points: sameOrigin.map((sample) => sample.positionM) },
  ] : [];
  if (!curves.length) return null;
  const radius = Math.max(0.1, ...curves.flatMap((curve) => curve.points.flatMap((point) => point ?
    [Math.abs(point[0]), Math.abs(point[2])] : [])));
  return <figure className="vio-trajectory">
    <figcaption>局所軌跡 XZ · ±{format(radius, 2)} m</figcaption>
    <svg viewBox="0 0 320 220" role="img" aria-label="同一座標にそろえたIMU・画像・VIOの軌跡">
      <path d="M60 110H260 M160 10V210" stroke="#a6bbb5" />
      <text x="267" y="114">+X</text><text x="165" y="16">+Z</text>
      {curves.map(({ label, tint, points }) => {
        let draw = false;
        const path = points.flatMap((p) => {
          if (!p) { draw = false; return []; }
          const command = draw ? 'L' : 'M';
          draw = true;
          return [command + (160 + p[0] * 95 / radius) + ',' + (110 - p[2] * 95 / radius)];
        }).join(' ');
        return <path key={label} d={path} stroke={tint} fill="none" strokeWidth="2" />;
      })}
    </svg>
    <ul>{curves.map(({ label, tint }) => <li key={label} style={{ color: tint }}>{label}</li>)}</ul>
    <p className="hint">最初の有効な統合推定位置にIMUの原点を合わせて比較。</p>
  </figure>;
}

export default function VioPanel({ active, sessionId, inputKind, recordings, getArtifact, onArtifact }: Props) {
  const [result, setResult] = useState<ReturnType<typeof analyzeVio> | null>(null);
  const [report, setReport] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [index, setIndex] = useState(0);

  function evaluate(): void {
    setResult(null);
    setReport(null);
    setError('');
    if (active || !sessionId || !recordings) return;
    try {
      const file = getArtifact(artifactPaths.visualOdometry);
      if (!file) throw new Error('同じセッションで画像推定を記録するか、画像推定を含むセッションZIPを読み込んでください。');
      const input = readVioInput(file, sessionId);
      const lever = readLeverArm(getArtifact(artifactPaths.leverArm), sessionId, input.calibrationId);
      const next = analyzeVio(input, recordings, lever);
      const json = vioJson(input, next.run, next.holdout);
      onArtifact(artifactPaths.vio, json);
      const lastValid = next.run.rows.reduce((last, row, i) => row.status === 'valid' ? i : last, -1);
      setIndex(lastValid < 0 ? Math.max(0, next.run.rows.length - 1) : lastValid);
      setResult(next);
      setReport(json);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const row = result?.run.rows[index];
  const metrics = result ? compareVio(result.run) : null;
  const holdout = result?.holdout;
  return <section id="fusion" className="panel vio-panel" aria-labelledby="vio-heading">
    <div className="panel-heading"><h2 id="vio-heading">画像・IMU統合評価</h2></div>
    <p className="hint">同じ画像フレーム時刻のIMU＋ZUPT、単眼VO、VIOを比較します。カメラと計測を停止してから実行します。</p>
    <div className="vision-buttons">
      <button type="button" className="primary" onClick={evaluate} disabled={active || !sessionId || !recordings || inputKind !== 'browser-api'}>
        同一セッションを比較
      </button>
      <button type="button" disabled={!report} onClick={() => report && downloadFile('vio.json', report, 'application/json')}>統合推定JSONを保存</button>
    </div>
    {active && <p className="hint">計測・カメラ停止後に比較できます。</p>}
    {inputKind && inputKind !== 'browser-api' && <p className="hint">比較には端末センサーで取得したセッションが必要です。</p>}
    {error && <p className="notice error" role="alert">{error}</p>}
    {metrics && <p className="hint" role="status">画像 {metrics.total} 件 · 時刻対応 {metrics.clockMatched} · IMU {metrics.imuAvailable}
      {' · '}VO {metrics.voAvailable} · VIO {metrics.vioAvailable} · フレーム間隔中央値 {format(metrics.framePeriodMs, 1)} ms · 画像の途切れ {metrics.frameGaps}
      {' · '}処理 P90 画像 {format(metrics.imageP90Ms, 1)} / 統合 {format(metrics.fusionP90Ms, 1)} ms
      {' · '}画像通知から結果まで P90 {format(metrics.deliveryP90Ms, 1)} ms</p>}
    {result?.run.alignment && <p className="hint">時刻補正 {result.run.alignment.cameraToGyroOffsetMs} ms
      {' · '}候補範囲 {result.run.alignment.plausibleOffsetMs.join('〜')} ms
      {holdout && ` · 後半 ${holdout.testPairs} 区間の回転RMS ${format(holdout.uncorrected?.rms, 2)}° → ${format(holdout.corrected.rms, 2)}°`}</p>}
    {row && result && <>
      <label className="vio-frame">比較フレーム {row.frame.seq} · {format(row.frame.tMs / 1000, 2)} s
        <input type="range" min={0} max={Math.max(0, result.run.rows.length - 1)} value={index}
          onChange={(event) => setIndex(Number(event.target.value))} />
      </label>
      <p className="hint" role="status">{vioStatusLabels[row.status]} · 対応IMU時刻 {format(row.tMs, 1)} ms</p>
      <div className="table-wrap"><table>
        <thead><tr><th scope="col">推定器</th><th scope="col">区間</th><th scope="col">XYZ</th><th scope="col">単位</th></tr></thead>
        <tbody>
          <tr><th scope="row">IMU＋ZUPT</th><td>{row.imuSegment ?? '—'}</td><td>{xyz(row.imuPositionM)}</td><td>m</td></tr>
          <tr><th scope="row">単眼VO</th><td>{row.voSegment ?? '—'}</td><td>{xyz(row.visualPositionUnits)}</td><td>相対</td></tr>
          <tr><th scope="row">VIO</th><td>{row.origin ?? '—'}</td><td>{xyz(row.positionM)}</td><td>m</td></tr>
        </tbody>
      </table></div>
      {row.metric && <p className="hint">スケール {format(row.metric.metersPerUnit, 3)} m/相対単位
        {' · '}不確かさ {format(row.metric.sigmaMPerUnit, 3)} m/相対単位
        {' · '}後半の照合RMS {format(row.metric.holdoutRmsM, 3)} m · {row.metric.samples} 点
        {' · '}局所位置標準偏差の目安 {xyz(row.positionSigmaM)} m</p>}
      <Trajectory rows={result.run.rows} row={row} />
    </>}
  </section>;
}
