import {App} from 'obsidian';
import {TelemetryEnvelope, serializeEnvelope} from '../src/telemetry/records';
import {
  TelemetryStore,
  dayKeyForTs,
  logFilePathForDay,
} from '../src/telemetry_store';
import {installFakeVault, FakeVault} from './fake_vault';
import {makeLogRecord, makeSpanRecord} from './records.test';

const FOLDER = 'bug-collector';
const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;

function logEnvelope(ts: number, message: string): TelemetryEnvelope {
  return {signal: 'log', log: makeLogRecord({ts, message, groupPath: []})};
}

describe('dayKeyForTs / logFilePathForDay', () => {
  it('uses the UTC calendar day', () => {
    expect(dayKeyForTs(T0)).toBe('2026-01-15');
    expect(dayKeyForTs(T0 + DAY_MS)).toBe('2026-01-16');
    expect(logFilePathForDay(FOLDER, '2026-01-15')).toBe(
      'bug-collector/bug-collector-logs-2026-01-15.ndjson',
    );
  });
});

describe('TelemetryStore', () => {
  let app: App;
  let vault: FakeVault;
  let store: TelemetryStore;

  beforeEach(() => {
    app = new App();
    vault = installFakeVault(app);
    store = new TelemetryStore(app, FOLDER);
  });

  it('flushes buffered records into the day file and appends on later flushes', async () => {
    store.append(logEnvelope(T0, 'first'));
    expect(store.pendingCount()).toBe(1);
    expect((await store.flush()).ok).toBe(true);
    expect(store.pendingCount()).toBe(0);

    store.append({signal: 'span', span: makeSpanRecord({ts: T0 + 1000})});
    expect((await store.flush()).ok).toBe(true);

    const content = vault.readText(logFilePathForDay(FOLDER, '2026-01-15'));
    const lines = content.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).signal).toBe('log');
    expect(JSON.parse(lines[1]!).signal).toBe('span');
  });

  it('a flush with nothing buffered writes nothing', async () => {
    expect((await store.flush()).ok).toBe(true);
    expect(vault.files.size).toBe(0);
  });

  it('splits records across midnight into separate day files', async () => {
    store.append(logEnvelope(T0, 'today'));
    store.append(logEnvelope(T0 + DAY_MS, 'tomorrow'));
    expect((await store.flush()).ok).toBe(true);
    expect(vault.readText(logFilePathForDay(FOLDER, '2026-01-15'))).toContain(
      'today',
    );
    expect(vault.readText(logFilePathForDay(FOLDER, '2026-01-16'))).toContain(
      'tomorrow',
    );
  });

  it('re-queues records when a write fails so nothing is lost', async () => {
    store.append(logEnvelope(T0, 'precious'));
    (app.vault.createBinary as jest.Mock).mockImplementationOnce(async () => {
      throw new Error('disk full');
    });
    expect((await store.flush()).err).toBe(true);
    expect(store.pendingCount()).toBe(1);

    expect((await store.flush()).ok).toBe(true);
    expect(store.pendingCount()).toBe(0);
    expect(vault.readText(logFilePathForDay(FOLDER, '2026-01-15'))).toContain(
      'precious',
    );
  });

  it('reads records across several days, filtered to the time range', async () => {
    store.append(logEnvelope(T0, 'day one'));
    store.append(logEnvelope(T0 + DAY_MS, 'day two'));
    store.append(logEnvelope(T0 + 2 * DAY_MS, 'day three'));
    await store.flush();

    const read = await store.readRecordsBetween(T0 + DAY_MS, T0 + 2 * DAY_MS);
    const messages = read.records.map(record =>
      record.signal === 'log' ? record.log.message : '?',
    );
    expect(messages).toEqual(['day two', 'day three']);
    expect(read.malformedLines).toBe(0);
    expect(read.unreadableFiles).toEqual([]);
  });

  it('skips corrupt lines but keeps the rest of the file', async () => {
    const good = serializeEnvelope(logEnvelope(T0, 'survivor'));
    vault.writeText(
      logFilePathForDay(FOLDER, '2026-01-15'),
      `${good}\n{"half-written`,
    );
    const read = await store.readRecordsBetween(T0 - 1000, T0 + 1000);
    expect(read.records).toHaveLength(1);
    expect(read.malformedLines).toBe(1);
  });

  it('prunes only log files older than the retention window', async () => {
    const oldKey = dayKeyForTs(T0 - 20 * DAY_MS);
    const borderKey = dayKeyForTs(T0 - 14 * DAY_MS);
    const newKey = dayKeyForTs(T0);
    vault.writeText(logFilePathForDay(FOLDER, oldKey), 'old\n');
    vault.writeText(logFilePathForDay(FOLDER, borderKey), 'border\n');
    vault.writeText(logFilePathForDay(FOLDER, newKey), 'new\n');
    vault.writeText(`${FOLDER}/reports/bug-report-x.json`, '{}');

    const pruned = await store.pruneOldFiles(/*retentionDays=*/ 14, T0);
    expect(pruned.ok).toBe(true);
    expect(pruned.unwrapOr({deletedFiles: []}).deletedFiles).toEqual([
      logFilePathForDay(FOLDER, oldKey),
    ]);
    expect(vault.files.has(logFilePathForDay(FOLDER, borderKey))).toBe(true);
    expect(vault.files.has(logFilePathForDay(FOLDER, newKey))).toBe(true);
    expect(vault.files.has(`${FOLDER}/reports/bug-report-x.json`)).toBe(true);
  });

  it('pruning a not-yet-created folder is a no-op', async () => {
    const pruned = await store.pruneOldFiles(14, T0);
    expect(pruned.ok).toBe(true);
    expect(pruned.unwrapOr({deletedFiles: ['x']}).deletedFiles).toEqual([]);
  });
});
