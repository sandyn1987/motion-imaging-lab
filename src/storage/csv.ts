import { qualityValues, timeSources } from '../core/samples';
import type { Axes, CameraFrame, MotionValue, OrientationValue, Sample } from '../core/samples';
import { MAX_CSV_BYTES, MAX_SAMPLES } from '../recording/limits';
import type { Recordings, StreamId } from '../recording/session';

const sensorColumns = ['seq', 't_ms', 'time_source', 'event_timestamp_ms', 'callback_t_ms', 'quality'];
export const csvColumns = {
  motion: [...sensorColumns,
    'gyro_x_deg_s', 'gyro_y_deg_s', 'gyro_z_deg_s', 'gyro_x_rad_s', 'gyro_y_rad_s', 'gyro_z_rad_s',
    'acc_x_m_s2', 'acc_y_m_s2', 'acc_z_m_s2', 'acc_g_x_m_s2', 'acc_g_y_m_s2', 'acc_g_z_m_s2', 'api_interval_ms'],
  orientation: [...sensorColumns, 'alpha_deg', 'beta_deg', 'gamma_deg', 'absolute', 'qx', 'qy', 'qz', 'qw', 'screen_angle_deg'],
  camera: ['seq', 't_ms', 'media_time_s', 'presented_frames', 'width_px', 'height_px'],
} as const;

type Cell = string | number | boolean | null;
const eventCells = (row: Sample<unknown>): Cell[] => [
  row.seq, row.tMs, row.timeSource, row.eventTimestampMs, row.callbackTMs, row.quality,
];

export function writeCsv(stream: StreamId, recordings: Recordings): string {
  const lines = [csvColumns[stream].join(',')];
  const push = (cells: Cell[]) => lines.push(cells.map((cell) => Object.is(cell, -0) ? '-0' : cell).join(','));
  if (stream === 'motion') {
    for (const row of recordings.motion) {
      const v = row.value;
      push([...eventCells(row), ...v.gyroDegS, ...v.gyroRadS, ...v.accel, ...v.accelWithGravity, v.apiIntervalMs]);
    }
  } else if (stream === 'orientation') {
    for (const row of recordings.orientation) {
      const v = row.value;
      push([...eventCells(row), ...v.angles, v.absolute, ...(v.qWorldFromDevice ?? [null, null, null, null]), v.screenAngleDeg]);
    }
  } else {
    for (const row of recordings.camera) {
      push([row.seq, row.tMs, row.mediaTimeS, row.presentedFrames, row.widthPx, row.heightPx]);
    }
  }
  return lines.join('\n') + '\n';
}

const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function columns(line: string): string[] {
  return line.split(',').map((cell) => {
    if (!cell.includes('"')) return cell.trim();
    if (!/^"[^"]*"$/.test(cell)) throw new Error('不正な引用符です。');
    return cell.slice(1, -1).trim();
  });
}

class CsvRow {
  constructor(private readonly cells: string[], private readonly headers: readonly string[]) {}

  private error(index: number, message: string): never { throw new Error(`${this.headers[index]}: ${message}`); }

  number(index: number): number | null {
    const text = this.cells[index];
    if (text === '') return null;
    const value = Number(text);
    if (!decimal.test(text) || !Number.isFinite(value)) this.error(index, '有限の10進数を指定してください。');
    return value;
  }

  nonNegative(index: number, optional: boolean, integer = false): number | null {
    const value = this.number(index);
    if (value === null && optional) return null;
    if (value === null || value < 0 || value > Number.MAX_SAFE_INTEGER || (integer && !Number.isSafeInteger(value))) {
      this.error(index, integer ? '非負の安全な整数を指定してください。' : '非負の時刻を指定してください。');
    }
    return value;
  }

  required(index: number, integer = false): number { return this.nonNegative(index, false, integer)!; }

  axes(start: number): Axes { return [this.number(start), this.number(start + 1), this.number(start + 2)]; }

  option<T extends string>(index: number, valid: readonly T[]): T {
    const value = valid.find((item) => item === this.cells[index]);
    if (value === undefined) this.error(index, '定義されていない値です。');
    return value;
  }

  boolean(index: number): boolean | null {
    if (!this.cells[index]) return null;
    return this.option(index, ['true', 'false']) === 'true';
  }

  quaternion(start: number): OrientationValue['qWorldFromDevice'] {
    const [x, y, z] = this.axes(start);
    const w = this.number(start + 3);
    if (x === null && y === null && z === null && w === null) return null;
    if (x === null || y === null || z === null || w === null || Math.abs(Math.hypot(x, y, z, w) - 1) > 1e-6) {
      this.error(start, '単位クォータニオンの4成分または4つの空欄を指定してください。');
    }
    return [x, y, z, w];
  }
}

export type ParsedCsv =
  | { stream: 'motion'; rows: Sample<MotionValue>[] }
  | { stream: 'orientation'; rows: Sample<OrientationValue>[] }
  | { stream: 'camera'; rows: CameraFrame[] };

export function readCsv(content: string): ParsedCsv {
  if (content.length > MAX_CSV_BYTES) throw new Error('CSV がサイズ上限を超えています。');
  const lines = content.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length > MAX_SAMPLES + 1) throw new Error('CSV が件数上限を超えています。');
  const header = columns(lines[0] ?? '').join(',');
  const stream = (Object.keys(csvColumns) as StreamId[]).find((key) => csvColumns[key].join(',') === header);
  if (!stream) throw new Error('1行目: Ver.0.1 の CSV ヘッダーと一致しません。');
  const result: ParsedCsv = stream === 'motion' ? { stream, rows: [] }
    : stream === 'orientation' ? { stream, rows: [] } : { stream, rows: [] };
  let previousSeq = -1;

  for (let line = 1; line < lines.length; line++) {
    try {
      const cells = columns(lines[line]);
      if (cells.length !== csvColumns[stream].length) throw new Error('列数が一致しません。');
      const row = new CsvRow(cells, csvColumns[stream]);
      const seq = row.required(0, true);
      if (seq <= previousSeq) throw new Error('seq: 前の行より大きい値を指定してください。');
      previousSeq = seq;
      const tMs = row.required(1);
      if (result.stream === 'camera') {
        result.rows.push({
          seq, tMs, mediaTimeS: row.nonNegative(2, true), presentedFrames: row.nonNegative(3, true, true),
          widthPx: row.nonNegative(4, true, true), heightPx: row.nonNegative(5, true, true),
        });
        continue;
      }
      const base = {
        seq, tMs, timeSource: row.option(2, timeSources), eventTimestampMs: row.number(3),
        callbackTMs: row.nonNegative(4, true), quality: row.option(5, qualityValues),
      };
      if (result.stream === 'motion') {
        result.rows.push({ ...base, value: {
          gyroDegS: row.axes(6), gyroRadS: row.axes(9), accel: row.axes(12), accelWithGravity: row.axes(15),
          apiIntervalMs: row.number(18),
        } });
      } else {
        result.rows.push({ ...base, value: {
          angles: row.axes(6), absolute: row.boolean(9), qWorldFromDevice: row.quaternion(10), screenAngleDeg: row.number(14),
        } });
      }
    } catch (error) {
      throw new Error(`${line + 1}行目: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}
