import { useMemo, useState } from 'react';
import type { SignalPoint, SourceId } from '../pipeline/contracts';
import { sourceAxes, sources } from '../pipeline/contracts';
import { spectrum } from '../processors/spectrum';
import type { Recordings } from '../recording/session';
import { format } from './Diagnostics';

interface Props {
  motion: Recordings['motion'] | undefined;
  source: SourceId;
  points: readonly SignalPoint[] | undefined;
  outputUnit: string | undefined;
  axis: 0 | 1 | 2;
  outputAxis: 0 | 1 | 2;
  start: number;
  end: number;
  unavailable: boolean;
}

export function SpectrumPanel({ motion, source, points, outputUnit, axis, outputAxis, start, end, unavailable }: Props) {
  const [signal, setSignal] = useState<'raw' | 'processed'>('raw');
  const [graph, setGraph] = useState<'amplitude' | 'density'>('amplitude');
  const [show, setShow] = useState(false);
  const unit = signal === 'processed' ? outputUnit : sources[source].unit;
  const result = useMemo(() => {
    if (!show || unavailable || !motion) return null;
    const output = signal === 'processed' ? new Map(points?.map((point) => [point.seq, point])) : null;
    return spectrum(motion.flatMap((row) => {
      if (row.tMs < start || row.tMs > end) return [];
      const point = output?.get(row.seq);
      const value = output ? point?.axes[outputAxis] ?? null : sourceAxes(row.value, source)[axis];
      return [{ seq: row.seq, tMs: row.tMs, timeSource: row.timeSource, value,
        discontinuity: row.quality === 'discontinuity' || point?.quality === 'discontinuity' }];
    }));
  }, [show, unavailable, motion, source, points, signal, axis, outputAxis, start, end]);
  const peak = result ? Math.max(...result.bins.map((bin) => bin[graph]), 1e-15) : 1;
  const chart = graph === 'amplitude' ? 'FFT振幅' : 'Welch PSD';
  return <section className="panel spectrum-panel" aria-labelledby="spectrum-heading">
    <div className="panel-heading"><h2 id="spectrum-heading">周波数分析</h2></div>
    <div className="pipeline-actions">
      <label>信号 <select aria-label="周波数分析の信号" value={signal} onChange={(e) => setSignal(e.target.value as typeof signal)}>
        <option value="raw">選択中の元データ</option><option value="processed">選択中の演算出力</option>
      </select></label>
      <label>表示 <select aria-label="周波数分析の表示" value={graph} onChange={(e) => setGraph(e.target.value as typeof graph)}>
        <option value="amplitude">FFT振幅</option><option value="density">Welch PSD</option>
      </select></label>
      <button type="button" disabled={unavailable} onClick={() => setShow(!show)}>{show ? 'グラフを閉じる' : '周波数を分析'}</button>
    </div>
    {unavailable && <p className="hint">計測の停止と演算の完了後に分析できます。</p>}
    {show && !unavailable && (result ? <>
      <svg className="spectrum-plot" viewBox="0 0 480 152" role="img" aria-label={chart + 'の周波数グラフ'}>
        <path d="M48 10V121H460" stroke="#a6bbb5" fill="none" />
        <path d={result.bins.map((bin, i) => `${i === 0 ? 'M' : 'L'}${48 + bin.hz / (result.frequencyHz / 2) * 412},${121 - bin[graph] / peak * 103}`).join(' ')}
          fill="none" stroke="#00796c" strokeWidth="2" />
        <text x="5" y="17">{format(peak, 3)}</text><text x="47" y="142">0</text>
        <text x="459" y="142" textAnchor="end">{format(result.frequencyHz / 2, 1)} Hz</text>
      </svg>
      <p className="hint">{chart} [{graph === 'density' ? `(${unit ?? '—'})²/Hz` : unit ?? '—'}]
        {' · '}入力 {format(result.firstMs / 1000, 2)}〜{format(result.lastMs / 1000, 2)} s
        {' · '}再標本化 {format(result.frequencyHz, 2)} Hz · 刻み {format(result.resolutionHz, 3)} Hz
        {' · '}FFT最大ピーク {format(result.peakHz, 2)} Hz · PSD平均 {result.windows} 窓</p>
    </> : <p className="hint">表示範囲内に連続した有効サンプルが64件以上必要です。</p>)}
  </section>;
}
