import type { Capture } from '../recording/media';

export function videoTimeAt(clip: Capture, tMs: number, durationS?: number): number | null {
  if (clip.startMs === null) return null;
  const relative = tMs - clip.startMs - clip.offsetMs;
  const duration = (durationS && Number.isFinite(durationS)) ? durationS * 1000 :
    clip.endMs !== null ? clip.endMs - clip.startMs : Infinity;
  return relative >= 0 && relative <= duration ? relative / 1000 : null;
}

export function afterTime<T extends { tMs: number }>(rows: readonly T[], tMs: number): number {
  let from = 0;
  let to = rows.length;
  while (from < to) {
    const middle = (from + to) >>> 1;
    if (rows[middle].tMs <= tMs) from = middle + 1;
    else to = middle;
  }
  return from;
}
