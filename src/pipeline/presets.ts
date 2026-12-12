import { initialParams, modules, stepKinds } from '../processors/signal';
import { MAX_PIPELINES, MAX_STEPS, sourceIds } from './contracts';
import type { Pipeline, Reference, SourceId, Step, StepKind } from './contracts';
import { compilePipeline } from './runtime';

export const PIPELINE_ALGORITHM_VERSION = 1;
export const MAX_PRESET_BYTES = 32 * 1024;

export function createStep(id: string, kind: StepKind, source: SourceId): Step {
  const other = modules[kind].secondInput ? { source } : undefined;
  return { id, kind, params: initialParams(kind), other };
}

export const initialPipelines: readonly Pipeline[] = [
  { id: 'p1', name: 'ローパス', source: 'gyroRadS', steps: [createStep('s1', 'lpf', 'gyroRadS')] },
  { id: 'p2', name: '移動平均', source: 'gyroRadS', steps: [createStep('s1', 'average', 'gyroRadS')] },
];

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(value)) throw new Error('ID が不正です。');
  return value;
}

function readReference(value: unknown): Reference | undefined {
  if (value === undefined) return;
  if (!object(value)) throw new Error('第2入力が不正です。');
  const source = sourceIds.find((key) => key === value.source);
  if (source && !Object.hasOwn(value, 'step')) return { source };
  if (!Object.hasOwn(value, 'source')) return { step: id(value.step) };
  throw new Error('第2入力が不正です。');
}

function readStep(value: unknown): Step {
  if (!object(value) || !object(value.params)) throw new Error('演算の設定形式が不正です。');
  const kind = stepKinds.find((key) => key === value.kind);
  if (!kind) throw new Error('未対応の演算です。');
  const params = Object.fromEntries(Object.entries(value.params).map(([key, number]) => {
    if (typeof number !== 'number' || !Number.isFinite(number)) throw new Error('演算のパラメータは有限値が必要です。');
    return [key, number];
  }));
  return { id: id(value.id), kind, params, other: readReference(value.other) };
}

function readPipeline(value: unknown): Pipeline {
  if (!object(value) || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 40 ||
    !Array.isArray(value.steps) || value.steps.length > MAX_STEPS) throw new Error('パイプラインの設定形式が不正です。');
  const source = sourceIds.find((key) => key === value.source);
  if (!source) throw new Error('未対応の入力信号です。');
  const pipeline = { id: id(value.id), name: value.name, source, steps: value.steps.map(readStep) };
  compilePipeline(pipeline);
  return pipeline;
}

export function readPresets(text: string): Pipeline[] {
  if (text.length > MAX_PRESET_BYTES) throw new Error('設定ファイルが 32 KiB を超えています。');
  const value: unknown = JSON.parse(text);
  if (!object(value) || value.schemaVersion !== 1 || value.algorithmVersion !== PIPELINE_ALGORITHM_VERSION ||
    !Array.isArray(value.pipelines) || value.pipelines.length < 1 || value.pipelines.length > MAX_PIPELINES) {
    throw new Error('パイプライン設定のスキーマまたは件数が不正です。');
  }
  const pipelines = value.pipelines.map(readPipeline);
  if (new Set(pipelines.map(({ id: key }) => key)).size !== pipelines.length) throw new Error('パイプライン ID が重複しています。');
  return pipelines;
}

export function writePresets(pipelines: readonly Pipeline[]): string {
  const text = JSON.stringify({ schemaVersion: 1, algorithmVersion: PIPELINE_ALGORITHM_VERSION, pipelines }, null, 2);
  readPresets(text);
  return text + '\n';
}
