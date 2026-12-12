import { useMemo, useState } from 'react';
import type { Session } from '../recording/session';
import type { ImportedSession } from '../storage/files';
import { axisColors, Waveform, WaveformDisplay } from '../visualization/Waveform';
import type { WaveformProps } from '../visualization/Waveform';
import { diagnosticStreams, Diagnostics, FixedStatistics, format, sensorNames } from './Diagnostics';
import { MonitorPages } from './FixedMonitor';
import type { MonitorSlot } from './FixedMonitor';

const xyz = ['X', 'Y', 'Z'] as const;
const angles = ['α', 'β', 'γ'] as const;

interface Props {
  className: string;
  input: ImportedSession | null;
  session: Session | null;
  elapsed: number;
  active: boolean;
  cursor: number | null;
  setCursor: (value: number | null) => void;
  total: number;
  stats: Parameters<typeof Diagnostics>[0]['stats'];
  monitor?: MonitorSlot;
  monitorOpen: boolean;
  onMonitor?: (page: string) => void;
}

export function Measurement({ className, input, session, elapsed, active, cursor, setCursor, total, stats, monitor, monitorOpen, onMonitor }: Props) {
  const [windowMs, setWindowMs] = useState(10_000);
  const [axes, setAxes] = useState([true, true, true]);
  const latestEnd = Math.max(windowMs, elapsed);
  const end = !active && cursor !== null ? Math.max(windowMs, Math.min(cursor, latestEnd)) : latestEnd;
  const start = end - windowMs;
  const view = useMemo(() => {
    if (input) return {
      motion: input.recordings.motion.filter((row) => row.tMs >= start && row.tMs <= end),
      orientation: input.recordings.orientation.filter((row) => row.tMs >= start && row.tMs <= end),
    };
    if (!active && session) return {
      motion: session.motion.rows.filter((row) => row.tMs >= start && row.tMs <= end),
      orientation: session.orientation.rows.filter((row) => row.tMs >= start && row.tMs <= end),
    };
    // Counts can change while the right edge is stationary during the first window.
    return {
      motion: session?.motion.display.window(start, end) ?? [],
      orientation: session?.orientation.display.window(start, end) ?? [],
    };
  }, [input, session, active, start, end, total]);
  const motion = view.motion.at(-1)?.value;
  const motionPlot = (key: 'gyroRadS' | 'accel' | 'accelWithGravity') =>
    view.motion.map(({ tMs, seq, quality, value }) => ({ tMs, seq, quality, axes: value[key] }));
  const graphProps = { enabled: axes, start, end };
  const waveforms: { id: string; props: WaveformProps }[] = [
    { id: 'gyro', props: { ...graphProps, title: '角速度', unit: 'rad/s', labels: xyz, points: motionPlot('gyroRadS'), latest: motion?.gyroRadS } },
    { id: 'orientation', props: { ...graphProps, title: '端末姿勢', unit: '°', labels: angles,
      points: view.orientation.map(({ tMs, seq, quality, value }) => ({ tMs, seq, quality, axes: value.angles })),
      latest: view.orientation.at(-1)?.value.angles } },
    { id: 'accel', props: { ...graphProps, title: '加速度', unit: 'm/s²', labels: xyz, points: motionPlot('accel'), latest: motion?.accel } },
    { id: 'accel-g', props: { ...graphProps, title: '加速度（重力あり）', unit: 'm/s²', labels: xyz,
      points: motionPlot('accelWithGravity'), latest: motion?.accelWithGravity } },
  ];
  return (
    <div id="measure" className={className}>
      <section className="panel wave-panel" aria-labelledby="wave-heading">
        <div className="panel-heading wave-heading">
          <h2 id="wave-heading">センサー波形</h2>
          <label className="window-control">表示範囲 <select value={windowMs} onChange={(e) => setWindowMs(Number(e.currentTarget.value))}>
            {[5, 10, 20, 30].map((s) => <option key={s} value={s * 1000}>{s} 秒</option>)}
          </select></label>
        </div>
        <div className="axis-controls" role="group" aria-label="表示軸">
          {xyz.map((axis, i) => <label key={axis} style={{ color: axisColors[i] }}>
            <input type="checkbox" checked={axes[i]} onChange={(e) => {
              const checked = e.currentTarget.checked;
              setAxes((previous) => previous.map((on, j) => i === j ? checked : on));
            }} /> {axis} / {angles[i]}
          </label>)}
        </div>
        {!active && latestEnd > windowMs && <label className="seek">表示末端 {format(end / 1000)} s
          <input type="range" min={windowMs} max={latestEnd} step="any" value={end} onChange={(e) => setCursor(Number(e.currentTarget.value))} />
        </label>}
        <div className="wave-grid">
          {waveforms.map(({ id, props }) => <Waveform key={id} props={props} paused={monitorOpen}
            onMonitor={onMonitor && (() => onMonitor(id))} />)}
        </div>
      </section>
      <Diagnostics stats={stats} onMonitor={onMonitor && (() => onMonitor('stats:motion'))} />
      {monitor && <MonitorPages slot={monitor} pages={[
        ...waveforms.map(({ id, props }) => ({
          id, title: `${props.title} · ${props.unit}`, content: <WaveformDisplay props={props} />,
        })),
        ...diagnosticStreams.map((key) => ({
          id: `stats:${key}`, title: `取得統計 · ${sensorNames[key]}`, content: <FixedStatistics stats={stats?.[key]} />,
        })),
      ]} />}
    </div>
  );
}
