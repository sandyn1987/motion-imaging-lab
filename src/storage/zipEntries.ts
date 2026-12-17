import { Inflate, zipSync } from 'fflate';
import { MiB } from '../recording/media';

export const maxZipBytes = 128 * MiB;
const maxEntries = 128;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let bit = 0; bit < 8; bit++) i = (i >>> 1) ^ ((i & 1) ? 0xedb88320 : 0);
  return i;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

function invalid(): never {
  throw new Error('ZIPの構造、サイズ、またはチェックサムが不正です。');
}

export function packEntries(entries: Record<string, Uint8Array>, limitFor: (name: string) => number): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const [name, data] of Object.entries(entries)) {
    total += data.length;
    if (data.length > limitFor(name) || total > maxZipBytes) throw new Error(`ZIP の容量上限を超えています（${name}）。`);
  }
  if (Object.keys(entries).length > maxEntries) invalid();
  const packed = zipSync(entries, { level: 0 });
  if (packed.length > maxZipBytes) invalid();
  return packed.buffer instanceof ArrayBuffer
    ? new Uint8Array(packed.buffer, packed.byteOffset, packed.byteLength)
    : Uint8Array.from(packed);
}

export function readEntries(bytes: Uint8Array<ArrayBuffer>, limitFor: (name: string) => number): Map<string, Uint8Array<ArrayBuffer>> {
  if (bytes.length < 22 || bytes.length > maxZipBytes) invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  let end = bytes.length - 22;
  while (end >= Math.max(0, bytes.length - 65557)) {
    if (u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === bytes.length) break;
    end--;
  }
  if (end < Math.max(0, bytes.length - 65557)) invalid();
  const count = u16(end + 10);
  const centralStart = u32(end + 16);
  if (!count || count > maxEntries || u16(end + 4) || u16(end + 6) || count !== u16(end + 8) ||
    centralStart + u32(end + 12) !== end) invalid();

  const entries = new Map<string, { method: number; crc: number; start: number; compressed: number; size: number }>();
  const regions: [number, number][] = [];
  let cursor = centralStart;
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || u32(cursor) !== 0x02014b50) invalid();
    const flags = u16(cursor + 8), method = u16(cursor + 10);
    const crc = u32(cursor + 16), compressed = u32(cursor + 20), size = u32(cursor + 24);
    const nameSize = u16(cursor + 28), local = u32(cursor + 42);
    const next = cursor + 46 + nameSize + u16(cursor + 30) + u16(cursor + 32);
    const mode = u32(cursor + 38) >>> 16 & 0xf000;
    if (next > end || (flags & ~0x080e) || (method !== 0 && method !== 8) || u16(cursor + 34) ||
      (mode && mode !== 0x8000 && mode !== 0x4000) || local + 30 > centralStart || u32(local) !== 0x04034b50 ||
      u16(local + 6) !== flags || u16(local + 8) !== method) invalid();
    const name = utf8.decode(bytes.subarray(cursor + 46, cursor + 46 + nameSize));
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    if (start + compressed > centralStart || u16(local + 26) !== nameSize ||
      utf8.decode(bytes.subarray(local + 30, local + 30 + nameSize)) !== name ||
      (method === 0 && size !== compressed) || (entries.has(name))) invalid();
    const limit = limitFor(name);
    total += size;
    if (limit < 0 || size > limit || total > maxZipBytes) throw new Error(`ZIP のパスまたはサイズが許可範囲外です（${name.slice(0, 100)}）。`);
    entries.set(name, { method, crc, start, compressed, size });
    regions.push([local, start + compressed]);
    cursor = next;
  }
  regions.sort((a, b) => a[0] - b[0]);
  if (cursor !== end || regions.some(([start], index) => index > 0 && start < regions[index - 1][1])) invalid();

  const result = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const [name, entry] of entries) {
    const compressed = bytes.subarray(entry.start, entry.start + entry.compressed);
    let output = compressed;
    if (entry.method === 8) {
      output = new Uint8Array(entry.size);
      let written = 0;
      // Bound the inflation of each input chunk before accepting any decoded bytes.
      const inflate = new Inflate((chunk) => {
        if (written + chunk.length > output.length) invalid();
        output.set(chunk, written);
        written += chunk.length;
      });
      if (!compressed.length) invalid();
      for (let at = 0; at < compressed.length; at += 4096) {
        inflate.push(compressed.subarray(at, at + 4096), at + 4096 >= compressed.length);
      }
      if (written !== output.length) invalid();
    }
    if (crc32(output) !== entry.crc) invalid();
    result.set(name, output);
  }
  return result;
}
