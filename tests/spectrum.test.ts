import { expect, it } from 'vitest';
import { spectrum } from '../src/processors/spectrum';
import type { FrequencySample } from '../src/processors/spectrum';

const tone = (length: number, jitter = false): FrequencySample[] => Array.from({ length }, (_, i) => {
  const tMs = i * 10 + (jitter ? Math.sin(i * 0.7) * 1.1 : 0);
  return { seq: i + 1, tMs, value: 3 + 2 * Math.sin(2 * Math.PI * 6.25 * tMs / 1000),
    timeSource: 'event-timestamp', discontinuity: false };
});

it('recovers the frequency, amplitude and one-sided PSD power with the mean removed', () => {
  const result = spectrum(tone(2048))!;
  expect(result.peakHz).toBe(6.25);
  expect(result.bins.find(({ hz }) => hz === 6.25)?.amplitude).toBeCloseTo(2, 8);
  expect(result.bins[0].amplitude).toBeLessThan(1e-8);
  expect(result.bins.reduce((sum, { density }) => sum + density * result.resolutionHz, 0)).toBeCloseTo(2, 8);
  expect(result.windows).toBe(3);
  expect(spectrum(tone(2048, true))?.peakHz).toBeCloseTo(6.25, 1);
});

it('uses a continuous run without bridging gaps, clocks or nulls', () => {
  const cut = tone(200).map((point, i) => ({ ...point, value: i % 25 === 0 ? null : point.value }));
  expect(spectrum(cut)).toBeNull();
  const split = tone(202).map((point, i) => ({ ...point, tMs: point.tMs + (i < 61 ? 0 : 600),
    timeSource: i < 61 ? 'synthetic' as const : 'callback-monotonic' as const }));
  expect(spectrum(split)).toMatchObject({ firstMs: 1210, length: 141, timeSource: 'callback-monotonic' });
});
