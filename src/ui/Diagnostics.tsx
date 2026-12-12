import type { StreamStatistics } from '../core/statistics';
import type { Lab } from '../recording/lab';
import type { SensorId } from '../recording/session';
import type { PermissionState } from '../sources/sensors';

export const sensorNames = { motion: 'モーション', orientation: '端末姿勢', camera: 'カメラフレーム' };

export const permissionLabels: Record<PermissionState, string> = {
  idle: '未要求', requesting: '許可待ち', granted: '許可済み', implicit: '許可要求 API なし',
  denied: '許可が拒否されました', unsupported: 'API 非対応', insecure: 'HTTPS が必要', error: '許可の要求に失敗',
};

export const format = (n: number | null | undefined, digits = 1): string => n == null ? '—' : n.toLocaleString('ja-JP', { maximumFractionDigits: digits });

export function SensorStatus({ lab }: { lab: Lab }) {
  const keys = ['motion', 'orientation'] as const;
  if (lab.mode !== 'device') return null;
  return (
    <div className="sensor-status" aria-live="polite">
      {keys.map((key) => {
        const { state, detail } = lab.permissions[key];
        const receipt = lab.receipt(key);
        const log = lab.session?.[key];
        const values = log?.rows.at(-1);
        const gap = log?.lastReceptionGap;
        const coverage = values && (key === 'motion'
          ? ('gyroDegS' in values.value && [...values.value.gyroDegS, ...values.value.accel, ...values.value.accelWithGravity])
          : ('angles' in values.value && values.value.angles));
        const data = coverage && coverage.every((axis) => axis === null) ? '全軸欠損' :
          coverage && coverage.some((axis) => axis === null) ? '一部の軸が欠損' : '';
        const notes = [permissionLabels[state], detail,
          receipt === 'waiting' ? 'イベント待ち' : receipt === 'silent'
            ? key === 'orientation' ? '新しいイベントなし' : 'イベント未受信・中断'
            : receipt === 'receiving' ? '受信中' : null,
          data || null,
          values && 'qWorldFromDevice' in values.value && values.value.qWorldFromDevice === null ? '姿勢変換なし（角度欠損または範囲外）' : null,
        ].filter(Boolean);
        return <p key={key}><b>{sensorNames[key]}</b> {notes.join(' · ')}
          {log && <> · {format(log.rows.length, 0)} 件</>}
          {gap && <> · 直近の受信空白 {format(gap.toTMs - gap.fromTMs, 0)} ms（{format(gap.toTMs / 1000, 2)} s に再受信）</>}
        </p>;
      })}
    </div>
  );
}

type DiagnosticsData = Record<keyof typeof sensorNames, StreamStatistics>;
export const diagnosticStreams = ['motion', 'orientation', 'camera'] as const;

// Whole-session statistics are separate from the 10 Hz rendering data.
export function Diagnostics({ stats, onMonitor }: { stats: DiagnosticsData | undefined; onMonitor?: () => void }) {
  return (
    <section className="panel stats-panel" aria-labelledby="diagnostics-heading">
      <div className="panel-heading"><h2 id="diagnostics-heading">取得統計</h2>
        <div className="panel-actions"><span className="subtle">全記録</span>
          {onMonitor && <button type="button" className="wave-monitor-button" aria-label="取得統計を固定表示" onClick={onMonitor}>固定表示</button>}
        </div>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th scope="col">ストリーム</th><th scope="col">件数</th><th scope="col">周波数<br />(Hz)</th><th scope="col">中央値<br />(ms)</th><th scope="col">標準偏差<br />(ms)</th><th scope="col">最小 / 最大<br />(ms)</th><th scope="col">ギャップ / 逆行・同値 / 境界</th><th scope="col">欠損 / 部分欠損</th></tr></thead>
          <tbody>{diagnosticStreams.map((key) => {
            const s = stats?.[key];
            return <tr key={key}><th scope="row">{sensorNames[key]}</th><td>{format(s?.count ?? 0, 0)}</td>
              <td>{format(s?.hz)}</td><td>{format(s?.medianMs)}</td><td>{format(s?.deviationMs)}</td>
              <td>{format(s?.minMs)} / {format(s?.maxMs)}</td>
              <td>{s?.gaps ?? 0} / {s?.nonIncreasing ?? 0} / {s?.boundaries ?? 0}</td>
              <td>{s?.missing ?? 0} / {s?.partial ?? 0}</td></tr>;
          })}</tbody>
        </table>
      </div>
      <p className="hint">周期は連続したサンプル間の実測間隔から計算します。250 ms 超をギャップとして数えます。失われた件数は不明です。</p>
    </section>
  );
}

export function FixedStatistics({ stats }: { stats: StreamStatistics | undefined }) {
  const metrics = [
    ['件数', format(stats?.count ?? 0, 0)],
    ['周波数 (Hz)', format(stats?.hz)],
    ['周期中央値 (ms)', format(stats?.medianMs)],
    ['周期の標準偏差 (ms)', format(stats?.deviationMs)],
    ['最小 / 最大 (ms)', `${format(stats?.minMs)} / ${format(stats?.maxMs)}`],
    ['ギャップ / 逆行・同値 / 境界', `${stats?.gaps ?? 0} / ${stats?.nonIncreasing ?? 0} / ${stats?.boundaries ?? 0}`],
    ['欠損 / 部分欠損', `${stats?.missing ?? 0} / ${stats?.partial ?? 0}`],
  ];
  return <dl className="monitor-stats">
    {metrics.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>;
}

type ComparisonData = Record<'alone' | 'concurrent', Record<SensorId, StreamStatistics>>;

export function Comparison({ stats }: { stats: ComparisonData | undefined }) {
  if (!stats) return null;
  return (
    <details className="compare" open>
      <summary>カメラ有無での周期比較</summary>
      <div className="table-wrap">
        <table>
          <thead><tr><th scope="col">条件 / 入力</th><th scope="col">件数</th><th scope="col">周期 ms<br />中央値 ± σ</th><th scope="col">ギャップ</th></tr></thead>
          <tbody>{(['alone', 'concurrent'] as const).flatMap((group) =>
            (['motion', 'orientation'] as const).map((key) => {
              const s = stats[group][key];
              const mode = group === 'alone' ? '単独' : '同時';
              return <tr key={group + key}><th scope="row">{mode} · {sensorNames[key]}</th><td>{format(s.count, 0)}</td>
                <td>{format(s.medianMs)} ± {format(s.deviationMs)}</td><td>{s.gaps}</td></tr>;
            }))}</tbody>
        </table>
      </div>
      <p className="hint">周期の集計はカメラの状態が切り替わった箇所で区切ります。</p>
    </details>
  );
}
