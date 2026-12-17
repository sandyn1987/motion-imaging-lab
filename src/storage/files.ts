import { MAX_CSV_BYTES, MAX_METADATA_BYTES, MAX_SAMPLES } from '../recording/limits';
import { APP_VERSION, csvNames, importedStatistics } from '../recording/session';
import type { Recordings, StreamId } from '../recording/session';
import { readCsv } from './csv';

type Metadata = Record<string, unknown> & { schemaVersion: 1 };
const streamIds = Object.keys(csvNames) as StreamId[];

export interface ImportedSession {
  recordings: Recordings;
  loaded: ReadonlySet<StreamId>;
  metadata: Metadata | null;
  warning: string | null;
  diagnostics: ReturnType<typeof importedStatistics>;
  endMs: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteJson(value: unknown, depth = 0): boolean {
  if (depth > 24) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isFiniteJson(item, depth + 1));
  if (isObject(value)) return Object.values(value).every((item) => isFiniteJson(item, depth + 1));
  return true;
}

export function readMetadata(text: string): Metadata {
  if (text.length > MAX_METADATA_BYTES) throw new Error('metadata.json がサイズ上限を超えています。');
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!isObject(value) || value.schemaVersion !== 1) throw new Error('metadata.json の schemaVersion は 1 が必要です。');
  for (const key of ['sessionId', 'startUtc', 'appVersion', 'inputKind']) {
    if (value[key] != null && typeof value[key] !== 'string') throw new Error(`metadata.json の ${key} は文字列が必要です。`);
  }
  for (const key of ['timeOriginMs', 'sessionT0Ms']) {
    const field = value[key];
    if (field != null && (typeof field !== 'number' || !Number.isFinite(field))) {
      throw new Error(`metadata.json の ${key} は有限値が必要です。`);
    }
  }
  if (value.manifest != null) {
    if (!isObject(value.manifest)) throw new Error('metadata.json の manifest が不正です。');
    for (const [name, entry] of Object.entries(value.manifest)) {
      if (!isObject(entry) || typeof entry.present !== 'boolean' || typeof entry.count !== 'number' ||
        !Number.isSafeInteger(entry.count) || entry.count < 0 || entry.count > MAX_SAMPLES) {
        throw new Error(`metadata.json の manifest 内の ${name} が不正です。`);
      }
    }
  }
  if (!isFiniteJson(value)) throw new Error('metadata.json に非有限値または深すぎる入れ子があります。');
  return { ...value, schemaVersion: 1 };
}

function mismatch(recordings: Recordings, loaded: ReadonlySet<StreamId>, metadata: Metadata | null): string | null {
  const manifest = metadata?.manifest;
  if (!isObject(manifest)) return null;
  const differences = streamIds.filter((key) => {
    const entry = manifest[csvNames[key]];
    if (!isObject(entry)) return false;
    return loaded.has(key) ? entry.present !== true || entry.count !== recordings[key].length : entry.present === true;
  });
  return differences.length ? `メタデータと読み込んだ CSV のファイル構成または件数が異なります（${differences.map((key) => csvNames[key]).join('、')}）。` : null;
}

async function readUtf8(file: File): Promise<string> {
  const bytes = await file.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('ファイルを UTF-8 として読み込めません。'); }
}

export async function importFiles(files: readonly File[], current: ImportedSession | null, allowMetadataOnly = false): Promise<ImportedSession> {
  if (!files.length || files.length > 4) throw new Error('CSV と JSON を合わせて1〜4ファイル選択してください。');
  const data = { motion: [], orientation: [], camera: [] } as {
    motion: Recordings['motion']; orientation: Recordings['orientation']; camera: Recordings['camera'];
  };
  const loaded = new Set<StreamId>();
  let metadata: Metadata | null = null;
  for (const file of files) {
    try {
      if (/\.json$/i.test(file.name)) {
        if (metadata || file.size > MAX_METADATA_BYTES) throw new Error('JSON の個数またはサイズが上限を超えています。');
        metadata = readMetadata(await readUtf8(file));
      } else if (/\.csv$/i.test(file.name)) {
        if (file.size > MAX_CSV_BYTES) throw new Error('CSV がサイズ上限を超えています。');
        const csv = readCsv(await readUtf8(file));
        if (loaded.has(csv.stream)) throw new Error('同じストリームの CSV が複数あります。');
        loaded.add(csv.stream);
        if (csv.stream === 'motion') data.motion = csv.rows;
        else if (csv.stream === 'orientation') data.orientation = csv.rows;
        else data.camera = csv.rows;
        if (data.motion.length + data.orientation.length + data.camera.length > MAX_SAMPLES) {
          throw new Error('全ストリームの合計が60,000件を超えています。');
        }
      } else throw new Error('CSV または JSON を選択してください。');
    } catch (error) {
      throw new Error(`${file.name} — ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!loaded.size && !allowMetadataOnly) {
    if (!metadata || !current) throw new Error('少なくとも1つの CSV を選択してください。');
    return { ...current, metadata, warning: mismatch(current.recordings, current.loaded, metadata) };
  }
  const endMs = streamIds.reduce((end, key) => data[key].reduce((max, row) => Math.max(max, row.tMs), end), 0);
  return { recordings: data, loaded, metadata, warning: mismatch(data, loaded, metadata), diagnostics: importedStatistics(data), endMs };
}

export function metadataFromImport(source: ImportedSession) {
  const original = source.metadata;
  return {
    schemaVersion: 1, appVersion: APP_VERSION, sessionId: null, startUtc: null, sessionT0Ms: null,
    timeOriginMs: null, inputKind: null,
    ...original,
    manifest: Object.fromEntries(streamIds.map((key) => [csvNames[key], {
      count: source.recordings[key].length, present: source.loaded.has(key),
    }])),
    importedView: {
      appVersion: APP_VERSION, loadedFiles: [...source.loaded].map((key) => csvNames[key]),
      diagnostics: source.diagnostics, warning: source.warning,
      sourceManifest: isObject(original?.importedView) ? original.importedView.sourceManifest : original?.manifest,
    },
  };
}

export function downloadFile(name: string, content: string, type: string): void {
  downloadBlob(name, new Blob([content], { type }));
}

export function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  try { link.click(); }
  finally {
    link.remove();
    // Safari may consume the URL asynchronously after the click.
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
}
