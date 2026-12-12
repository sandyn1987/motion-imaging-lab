import { describe, expect, it } from 'vitest';
import { Session, csvNames, importedStatistics } from '../src/recording/session';
import { readCsv, writeCsv } from '../src/storage/csv';
import { importFiles, metadataFromImport, readMetadata } from '../src/storage/files';
import { syntheticValues } from '../src/sources/synthetic';
import type { SessionIdentity, StreamId } from '../src/recording/session';

export const identity: SessionIdentity = {
  sessionId: 'fixture', sessionT0Ms: 100, startUtc: '2025-01-01T00:00:00.100Z',
  timeOriginMs: 1735689600000, userAgent: 'test', language: 'ja', initialScreenAngleDeg: null,
};

const data = syntheticValues('sine', 42);
function fixture() {
  const session = new Session(identity);
  session.sensorMode = 'device';
  const first = { tMs: 20, eventTimestampMs: 120, callbackTMs: 21, timeSource: 'event-timestamp' } as const;
  session.addMotion(first, { ...data.motion, gyroDegS: [1.234567890123, -0, null], gyroRadS: [0.0215472745243, -0, null] }, false);
  session.addMotion({ ...first, tMs: 19 }, data.motion, false);
  session.addOrientation(first, data.orientation, false);
  session.addOrientation({ ...first, tMs: 80 }, { ...data.orientation, angles: [null, null, null], qWorldFromDevice: null }, true);
  session.addFrame(160, { mediaTime: 1.2, presentedFrames: 4, width: 1280, height: 720 } as VideoFrameCallbackMetadata);
  return session;
}

const file = (name: string, content: string) => new File([content], name);

describe('recording interchange', () => {
  it.each(['motion', 'orientation', 'camera'] as const)('round-trips %s CSV with exact values, blanks, timing and optional BOM', (key: StreamId) => {
    const session = fixture();
    const content = writeCsv(key, session.recordings);
    const parsed = readCsv('\uFEFF' + content.replace(/\n/g, '\r\n'));
    expect(parsed.stream).toBe(key);
    expect(parsed.rows).toEqual(session.recordings[key]);
  });

  it('counts comparable presentation diagnostics across callbacks without bridging a camera interruption', () => {
    const session = new Session(identity);
    const frame = (t: number, presentedFrames: number) =>
      session.addFrame(t, { mediaTime: (t - identity.sessionT0Ms) / 1000, presentedFrames, width: 640, height: 480 } as VideoFrameCallbackMetadata);
    frame(110, 1);
    frame(120, 4);
    frame(130, 4);
    session.breakCamera();
    frame(140, 20);
    frame(150, 21);
    expect(session.presentationDiagnostics).toEqual({ compared: 3, skipped: 2, repeated: 1 });
    expect(session.metadata().camera.presentation).toEqual(session.presentationDiagnostics);
  });

  it('validates header, row location, numerics, order, and quaternion shape', () => {
    const { recordings } = fixture();
    expect(() => readCsv('seq,t_ms\n1,2')).toThrow('1行目');
    const lines = writeCsv('motion', recordings).trimEnd().split('\n');
    expect(() => readCsv([lines[0], lines[1].replace('1.234567890123', 'Infinity')].join('\n'))).toThrow('2行目: gyro_x_deg_s');
    expect(() => readCsv([lines[0], lines[1], lines[1]].join('\n'))).toThrow('3行目: seq');
    expect(() => readCsv([lines[0], '1,2'].join('\n'))).toThrow('2行目: 列数');
    const orientation = writeCsv('orientation', recordings).trimEnd().split('\n');
    const cells = orientation[1].split(',');
    cells[10] = '';
    expect(() => readCsv([orientation[0], cells.join(',')].join('\n'))).toThrow('2行目: qx');
  });

  it('keeps source provenance and recomputes diagnostics for loaded data', async () => {
    const session = fixture();
    const files = (Object.keys(csvNames) as StreamId[]).map((key) => file(csvNames[key], writeCsv(key, session.recordings)));
    const csvOnly = await importFiles(files, null);
    expect(csvOnly.metadata).toBeNull();
    expect(csvOnly.recordings).toEqual(session.recordings);
    expect(csvOnly.diagnostics.motion).toEqual(session.diagnostics().motion);
    expect(csvOnly.diagnostics.orientation).toEqual(session.diagnostics().orientation);
    expect(importedStatistics(csvOnly.recordings).motion).toMatchObject({ partial: 1, nonIncreasing: 1 });
    const imported = await importFiles([file('metadata.json', JSON.stringify(session.metadata()))], csvOnly);
    expect(imported.warning).toBeNull();
    expect(metadataFromImport(imported)).toMatchObject({ sessionId: identity.sessionId, inputKind: 'browser-api' });
    const subset = await importFiles([files[0], file('metadata.json', JSON.stringify(session.metadata()))], null);
    expect(subset.warning).toContain('orientation.csv');
    expect(metadataFromImport(subset).manifest['orientation.csv']).toEqual({ count: 0, present: false });
  });

  it('rejects duplicate CSV and unsupported metadata', async () => {
    const dataFile = file('motion.csv', writeCsv('motion', fixture().recordings));
    await expect(importFiles([dataFile, dataFile], null)).rejects.toThrow('同じストリーム');
    await expect(importFiles([file('metadata.json', '{"schemaVersion":1}')], null)).rejects.toThrow('少なくとも1つ');
    expect(() => readMetadata('{"schemaVersion":2}')).toThrow('schemaVersion');
    expect(() => readMetadata('{"schemaVersion":1,"sessionT0Ms":1e999}')).toThrow('sessionT0Ms');
    expect(() => readMetadata('{"schemaVersion":1,"extra":{"value":1e999}}')).toThrow('非有限値');
    expect(() => readMetadata('{"schemaVersion":1,"manifest":{"motion.csv":{"count":-1,"present":true}}}')).toThrow('manifest');
    const invalidUtf8 = new File([new Uint8Array([0xc3, 0x28])], 'motion.csv');
    await expect(importFiles([invalidUtf8], null)).rejects.toThrow('UTF-8');
  });
});
