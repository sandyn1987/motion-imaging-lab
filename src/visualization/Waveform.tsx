import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Axes } from '../core/samples';
import { GAP_MS } from '../core/time';
import type { SignalPoint } from '../pipeline/contracts';

export const axisColors = ['#007e77', '#ac571c', '#6d58ba'] as const;

type Line = { color: string; dash: readonly number[] };
type Overlay = Line & { points: readonly SignalPoint[] };

interface Props {
  title: string;
  unit: string;
  labels: readonly [string, string, string];
  latest: Axes | undefined;
  enabled: readonly boolean[];
  points: readonly SignalPoint[];
  start: number;
  end: number;
  baseLine?: Line;
  overlays?: readonly Overlay[];
  showLatest?: boolean;
  monitorLegend?: ReactNode;
}

function formatAxis(value: number): string {
  const size = Math.abs(value);
  return size >= 1e5 || (size > 0 && size < 0.01) ? value.toExponential(1) : String(Number(value.toFixed(2)));
}

function draw(canvas: HTMLCanvasElement, props: Props): void {
  const bounds = canvas.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  const width = bounds.width;
  const height = bounds.height;
  const pxWidth = Math.round(width * scale);
  const pxHeight = Math.round(height * scale);
  if (canvas.width !== pxWidth || canvas.height !== pxHeight) {
    canvas.width = pxWidth;
    canvas.height = pxHeight;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.setLineDash([]);

  const left = 55;
  const right = Math.max(left + 1, width - 15);
  const top = 11;
  const bottom = height - 24;
  let min = 0;
  let max = 0;
  let drawable = false;
  const series = [{ points: props.points, line: props.baseLine }, ...(props.overlays ?? []).map((line) => ({ points: line.points, line }))];
  for (const { points } of series) for (const point of points) {
    for (let axis = 0; axis < 3; axis++) {
      const value = point.axes[axis];
      if (value === null || !props.enabled[axis]) continue;
      min = Math.min(min, value);
      max = Math.max(max, value);
      drawable = true;
    }
  }
  if (min === max) { min = -1; max = 1; }
  const scaleValue = Math.max(Math.abs(min), Math.abs(max));
  const low = min / scaleValue;
  const high = max / scaleValue;
  const yAt = (value: number) => bottom - (value / scaleValue - low) / (high - low) * (bottom - top);
  const span = Math.max(1, props.end - props.start);
  const xAt = (time: number) => left + ((time - props.start) / span) * (right - left);

  ctx.font = '10px ui-monospace, Consolas, monospace';
  ctx.fillStyle = '#536264';
  ctx.strokeStyle = '#dce7e4';
  ctx.lineWidth = 1;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let tick = 0; tick <= 4; tick++) {
    const y = top + tick * (bottom - top) / 4;
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    if (tick % 2 === 0) ctx.fillText(formatAxis((high + (low - high) * tick / 4) * scaleValue), left - 8, y);
  }
  ctx.textBaseline = 'top';
  for (let tick = 0; tick <= 4; tick++) {
    const x = left + tick * (right - left) / 4;
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.stroke();
    if (tick % 2 === 0) {
      ctx.textAlign = tick === 0 ? 'left' : tick === 4 ? 'right' : 'center';
      ctx.fillText(`${formatAxis((props.start + span * tick / 4) / 1000)} s`, x, bottom + 8);
    }
  }

  for (const { points, line } of series) {
    ctx.setLineDash(line ? [...line.dash] : []);
    for (let axis = 0; axis < 3; axis++) {
      if (!props.enabled[axis]) continue;
      ctx.strokeStyle = line?.color ?? axisColors[axis];
      ctx.fillStyle = ctx.strokeStyle;
      ctx.lineWidth = 1.55;
      ctx.beginPath();
      let previous: SignalPoint | undefined;
      const dots: [number, number][] = [];
      let isolated: [number, number] | null = null;
      for (const point of points) {
        const value = point.axes[axis];
        if (value === null) {
          if (isolated) dots.push(isolated);
          isolated = null;
          previous = undefined;
          continue;
        }
        const x = xAt(point.tMs);
        const y = yAt(value);
        const dt = previous ? point.tMs - previous.tMs : 0;
        if (!previous || point.quality === 'discontinuity' || dt <= 0 || dt > GAP_MS || point.seq !== previous.seq + 1) {
          if (isolated) dots.push(isolated);
          isolated = [x, y];
          ctx.moveTo(x, y);
        } else {
          isolated = null;
          ctx.lineTo(x, y);
        }
        previous = point;
      }
      if (isolated) dots.push(isolated);
      ctx.stroke();
      for (const [x, y] of dots) {
        ctx.beginPath();
        ctx.arc(x, y, 1.9, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  if (!drawable) {
    ctx.fillStyle = '#536264';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '12px system-ui, sans-serif';
    const hint = props.enabled.some(Boolean) ? '表示範囲に有効なデータがありません' : '軸を選択してください';
    ctx.fillText(hint, (left + right) / 2, (top + bottom) / 2, right - left - 12);
  }
}

function WaveformCanvas({ props, paused = false }: { props: Props; paused?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const current = useRef(props);
  const requestDraw = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const element = canvas.current;
    if (!element || paused) return;
    let frame: number | null = null;
    let visible = false;
    const schedule = () => {
      if (!visible || frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (visible) draw(element, current.current);
      });
    };
    const resize = new ResizeObserver(schedule);
    const intersection = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      schedule();
    });
    requestDraw.current = schedule;
    resize.observe(element);
    intersection.observe(element);
    return () => {
      requestDraw.current = null;
      resize.disconnect();
      intersection.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [paused]);
  useLayoutEffect(() => {
    current.current = props;
    requestDraw.current?.();
  }, [props]);
  return <canvas ref={canvas} aria-label={`${props.title}の時系列グラフ（${props.unit}）`} role="img" />;
}

function LatestValues({ props }: { props: Props }) {
  if (props.showLatest === false) return null;
  return (
    <div className="latest" aria-label={`${props.title}の表示範囲末尾の値`}>
      {props.labels.map((axis, index) => props.enabled[index] && (
        <span key={axis}><b style={{ color: axisColors[index] }}>{axis}</b> {props.latest?.[index] == null ? '—' : formatAxis(props.latest[index])}</span>
      ))}
    </div>
  );
}

export function Waveform(props: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [monitor, setMonitor] = useState(false);
  const supportsMonitor = typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal === 'function';
  return (
    <article className="wave-card">
      <div className="wave-card-heading">
        <h3>{props.title} <span className="unit">{props.unit}</span></h3>
        {supportsMonitor && <button type="button" className="wave-monitor-button" aria-label={`${props.title}（${props.unit}）を固定表示`}
          onClick={() => { dialog.current?.showModal(); setMonitor(true); }}>固定表示</button>}
      </div>
      <WaveformCanvas props={props} paused={monitor} />
      <LatestValues props={props} />
      <dialog className="wave-monitor" ref={dialog} aria-label={`${props.title}の固定表示`} onClose={() => setMonitor(false)}>
        <div className="wave-monitor-heading">
          <h2>{props.title} <span className="unit">{props.unit}</span></h2>
          <button type="button" onClick={() => dialog.current?.close()}>閉じる</button>
        </div>
        {monitor && <>
          <WaveformCanvas props={props} />
          <LatestValues props={props} />
          {props.monitorLegend}
        </>}
      </dialog>
    </article>
  );
}
