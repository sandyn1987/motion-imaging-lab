import type { Recordings } from '../recording/session';
import { DISPLAY_CAPACITY } from '../recording/limits';
import { sameSignal, sourceAxes, sourceSignal, sources } from '../pipeline/contracts';
import type { Pipeline, Signal, SignalPoint } from '../pipeline/contracts';
import type { WaveformProps } from '../visualization/Waveform';
import { format } from './Diagnostics';
import type { usePipelineRuns } from './usePipelineRuns';

const xyz = ['X', 'Y', 'Z'] as const;
const resultColors = ['#00786a', '#824eb2', '#b35d15'];
const rawColors = ['#485c68', '#65752b', '#a34563'];
const frameLabels = { device: '端末座標', world: 'ワールド座標', invariant: 'スカラー' };

interface Series {
  key: string;
  name: string;
  points: readonly SignalPoint[];
  color: string;
  dash: readonly number[];
}

interface Group { signal: Signal; series: Series[] }

interface Props {
  recordings: Recordings | undefined;
  pipelines: readonly Pipeline[];
  views: ReturnType<typeof usePipelineRuns>['views'];
  start: number;
  end: number;
  live: boolean;
  axis: 0 | 1 | 2;
}

interface ComparisonChart {
  readonly id: string;
  readonly props: WaveformProps;
  readonly legend: ReactNode;
  readonly scalar: boolean;
}

export function comparisonCharts({ recordings, pipelines, views, start, end, live, axis }: Props): ComparisonChart[] {
  const groups: Group[] = [];
  function add(signal: Signal, series: Series) {
    let group = groups.find((item) => sameSignal(item.signal, signal));
    if (!group) { group = { signal, series: [] }; groups.push(group); }
    group.series.push(series);
  }

  const sourceIds = [...new Set(pipelines.map(({ source }) => source))];
  const motion = recordings?.motion ?? [];
  const visibleMotion = (live ? motion.slice(-DISPLAY_CAPACITY) : motion)
    .filter((row) => row.tMs >= start && row.tMs <= end);
  sourceIds.forEach((id, index) => add(sourceSignal(id), {
    key: `source:${id}`, name: `元データ · ${sources[id].label}`, color: rawColors[index], dash: [4, 4],
    points: visibleMotion.map((row) => ({
      seq: row.seq, tMs: row.tMs, quality: row.quality,
      axes: row.timeSource === 'video-media' ? [null, null, null] : sourceAxes(row.value, id),
    })),
  }));

  views.forEach(({ definition, signal, points }) => {
    if (!signal) return;
    const position = pipelines.indexOf(definition);
    add(signal, {
      key: `pipeline:${definition.id}`, name: definition.name.trim() || '無題', points,
      color: resultColors[position], dash: [],
    });
  });

  return groups.map(({ signal, series }) => {
    const [base, ...overlays] = series;
    const scalar = signal.shape === 'scalar';
    const chosen = scalar ? 0 : axis;
    const title = scalar ? 'スカラー出力' : `${frameLabels[signal.frame]} · ${xyz[axis]}`;
    const legend = (
      <ul className="signal-legend" aria-label={`${title}の凡例と末尾の値`}>
        {series.map(({ key, name, color, dash, points }) => (
          <li key={key}><i style={{ borderColor: color, borderStyle: dash.length ? 'dashed' : 'solid' }} aria-hidden="true" />
            <span>{name}</span><strong>{format(points.at(-1)?.axes[chosen], 4)}</strong></li>
        ))}
      </ul>
    );
    return {
      id: `${signal.unit}:${signal.frame}:${signal.shape}`,
      props: {
        title, unit: signal.unit, labels: xyz, latest: undefined, showLatest: false,
        enabled: [chosen === 0, chosen === 1, chosen === 2], start, end,
        points: base.points, baseLine: base, overlays,
      },
      legend,
      scalar,
    };
  });
}
import type { ReactNode } from 'react';
