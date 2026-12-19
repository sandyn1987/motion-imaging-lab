import type { TimeSource } from '../core/samples';
import { median } from '../vision/voMath';

export interface FrequencySample {
  seq: number;
  tMs: number;
  timeSource: TimeSource;
  value: number | null;
  discontinuity: boolean;
}

function fftPower(real: Float64Array): Float64Array {
  const length = real.length;
  const imaginary = new Float64Array(length);
  for (let i = 1, j = 0; i < length; i++) {
    let bit = length >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) [real[i], real[j]] = [real[j], real[i]];
  }
  for (let size = 2; size <= length; size *= 2) {
    for (let k = 0; k < size / 2; k++) {
      const angle = -2 * Math.PI * k / size;
      const c = Math.cos(angle), s = Math.sin(angle);
      for (let i = k; i < length; i += size) {
        const j = i + size / 2;
        const x = c * real[j] - s * imaginary[j], y = s * real[j] + c * imaginary[j];
        real[j] = real[i] - x;
        imaginary[j] = imaginary[i] - y;
        real[i] += x;
        imaginary[i] += y;
      }
    }
  }
  return real.slice(0, length / 2 + 1).map((x, i) => x * x + imaginary[i] ** 2);
}

export function spectrum(samples: readonly FrequencySample[]) {
  const intervals = samples.slice(1).flatMap((point, i) => {
    const previous = samples[i];
    const dt = point.tMs - previous.tMs;
    return !point.discontinuity && point.seq === previous.seq + 1 && point.timeSource === previous.timeSource && dt > 0 && dt <= 100 ? [dt] : [];
  });
  const nominal = median(intervals);
  if (nominal === null) return null;
  const eligible = (point: FrequencySample) => point.timeSource !== 'video-media' && Number.isFinite(point.tMs) &&
    point.value !== null && Number.isFinite(point.value);
  let bestStart = 0, bestEnd = 0, start = 0;
  for (let i = 0; i < samples.length; i++) {
    const point = samples[i], previous = samples[i - 1];
    if (!eligible(point)) { start = i + 1; continue; }
    const dt = point.tMs - (previous?.tMs ?? -Infinity);
    if (point.discontinuity || previous?.seq !== point.seq - 1 || previous?.timeSource !== point.timeSource ||
      dt <= 0 || dt > Math.min(100, nominal * 2.5)) start = i;
    if (i + 1 - start >= bestEnd - bestStart) { bestStart = start; bestEnd = i + 1; }
  }
  const run = samples.slice(Math.max(bestStart, bestEnd - 4096), bestEnd);
  if (run.length < 64) return null;
  const dtMs = median(run.slice(1).map((point, i) => point.tMs - run[i].tMs))!;
  const first = run[0].tMs;
  const last = run[run.length - 1].tMs;
  const length = Math.min(4096, Math.floor((last - first) / dtMs + 1e-9) + 1);
  if (length < 64) return null;
  const uniform = new Float64Array(length);
  let index = 1;
  for (let i = 0; i < length; i++) {
    const tMs = first + i * dtMs;
    while (index < run.length - 1 && run[index].tMs < tMs) index++;
    const a = run[index - 1], b = run[index];
    uniform[i] = a.value! + (b.value! - a.value!) * (tMs - a.tMs) / (b.tMs - a.tMs);
  }
  const frequencyHz = 1_000 / dtMs;
  const size = 2 ** Math.floor(Math.log2(Math.min(length, 1024)));
  const weights = Float64Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / size));
  const gain = weights.reduce((sum, x) => sum + x, 0);
  const energy = weights.reduce((sum, x) => sum + x * x, 0);
  const weighting = (i: number) => i === 0 || i === size / 2 ? 1 : 2;
  function transform(offset: number) {
    const frame = uniform.slice(offset, offset + size);
    const mean = frame.reduce((sum, x) => sum + x, 0) / size;
    for (let i = 0; i < size; i++) frame[i] = weights[i] * (frame[i] - mean);
    return fftPower(frame);
  }
  const amplitude = transform(length - size).map((power, i) => weighting(i) * Math.sqrt(power) / gain);
  const density = new Float64Array(amplitude.length);
  let windows = 0;
  for (let offset = length - size; offset >= 0; offset -= size / 2) {
    const power = transform(offset);
    for (let i = 0; i < density.length; i++) density[i] += weighting(i) * power[i] / (energy * frequencyHz);
    windows++;
  }
  const bins = Array.from(amplitude, (value, i) => ({ hz: i * frequencyHz / size, amplitude: value, density: density[i] / windows }));
  if (!bins.every((bin) => [bin.amplitude, bin.density].every(Number.isFinite))) return null;
  const peak = bins.slice(1).reduce((a, b) => a.amplitude >= b.amplitude ? a : b);
  return { frequencyHz, resolutionHz: frequencyHz / size, windows, length, size, firstMs: first, lastMs: first + (length - 1) * dtMs,
    timeSource: run[0].timeSource, bins, peakHz: peak.amplitude > 1e-10 ? peak.hz : null };
}
