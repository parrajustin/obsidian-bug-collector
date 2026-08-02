import {App, requestUrl} from 'obsidian';
import {FakeClock} from 'standard-ts-lib/src/clock';
import {BugCollector} from '../src/collector';
import {logFilePathForDay} from '../src/telemetry_store';
import {TelemetryEnvelope} from '../src/telemetry/records';
import {installFakeVault, FakeVault} from './fake_vault';
import {makeMetricRecord, makeSpanRecord} from './records.test';

const FOLDER = 'bug-collector';
const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
const HOUR_MS = 60 * 60 * 1000;

describe('BugCollector', () => {
  let app: App;
  let vault: FakeVault;
  let clock: FakeClock;
  let collector: BugCollector;

  beforeEach(() => {
    app = new App();
    vault = installFakeVault(app);
    clock = new FakeClock(T0);
    collector = new BugCollector(app, {logFolderPath: FOLDER}, clock);
  });

  function storedEnvelopes(dayKey = '2026-01-15'): TelemetryEnvelope[] {
    return vault
      .readText(logFilePathForDay(FOLDER, dayKey))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as TelemetryEnvelope);
  }

  it('stamps log records with severity, group path and persists them on flush', async () => {
    const logger = collector.getLogger('sync-plugin');
    logger.start();
    const cycleId = logger.startGroup('cycle');
    logger.error('upload failed', {code: 500});
    expect((await collector.flush()).ok).toBe(true);

    const lines = storedEnvelopes();
    // session start event, cycle start event, then the log line.
    expect(lines).toHaveLength(3);
    expect(lines.every(line => line.signal === 'log')).toBe(true);
    const logLine = lines[2]!;
    if (logLine.signal !== 'log') throw new Error('expected log');
    expect(logLine.log.message).toBe('upload failed');
    expect(logLine.log.level).toBe('error');
    expect(logLine.log.severityNumber).toBe(17);
    expect(logLine.log.data).toEqual({code: 500});
    expect(logLine.log.groupPath).toHaveLength(2);
    expect(logLine.log.groupPath[1]).toBe(cycleId);
  });

  it('winston loggers from createLogger flow into the store', async () => {
    const logger = collector.createLogger('sync-plugin', {
      defaultMeta: {env: 'test'},
    });
    logger.warn('careful', {step: 2});
    await collector.flush();

    const lines = storedEnvelopes();
    expect(lines).toHaveLength(1);
    const record = lines[0]!;
    if (record.signal !== 'log') throw new Error('expected log');
    expect(record.log.pluginId).toBe('sync-plugin');
    expect(record.log.level).toBe('warn');
    expect(record.log.severityNumber).toBe(13);
    expect(record.log.data).toEqual({env: 'test', step: 2});
  });

  it('spans and metrics land in the store as their own signals', async () => {
    collector.emitSpan(makeSpanRecord({ts: T0}));
    collector.emitMetric(makeMetricRecord({ts: T0}));
    await collector.flush();

    const signals = storedEnvelopes().map(record => record.signal);
    expect(signals.sort()).toEqual(['metric', 'span']);
  });

  it('getRecordsForGroup returns group logs plus window spans/metrics', async () => {
    const logger = collector.getLogger('sync-plugin');
    logger.start();
    logger.info('outside any cycle');
    const cycleId = logger.startGroup('cycle');
    logger.info('inside the cycle');
    // Scope them to the group's plugin: reports are plugin-scoped, so a span
    // from another plugin would (correctly) be filtered out.
    collector.emitSpan(makeSpanRecord({ts: clock.now(), scope: 'sync-plugin'}));
    collector.emitMetric(
      makeMetricRecord({ts: clock.now(), scope: 'sync-plugin'}),
    );
    logger.endGroup(cycleId);
    logger.info('after the cycle');

    const result = await collector.getRecordsForGroup(cycleId);
    expect(result.ok).toBe(true);
    const records = result.unwrapOr([]);
    const logMessages = records.flatMap(record =>
      record.signal === 'log' ? [record.log.message] : [],
    );
    expect(logMessages).toContain('inside the cycle');
    expect(logMessages).toContain('Group started: cycle');
    expect(logMessages).toContain('Group ended: cycle');
    expect(logMessages).not.toContain('outside any cycle');
    expect(logMessages).not.toContain('after the cycle');
    expect(records.some(record => record.signal === 'span')).toBe(true);
    expect(records.some(record => record.signal === 'metric')).toBe(true);
  });

  it('errors for an unknown group id', async () => {
    expect((await collector.getRecordsForGroup('nope')).err).toBe(true);
  });

  it('a restart closes the previous session and its groups', async () => {
    collector.pluginStart('p');
    collector.startGroup('p', 'cycle');
    collector.pluginRestart('p');
    await collector.flush();

    const messages = storedEnvelopes().map(record =>
      record.signal === 'log' ? record.log.message : '?',
    );
    expect(messages).toEqual([
      'Group started: session',
      'Group started: cycle',
      'Group ended: cycle',
      'Group ended: session',
      'Group started: session (restarted)',
    ]);
    expect(collector.getGroups().filter(g => g.endTs === null)).toHaveLength(1);
  });

  it('pluginEnd closes every open group', () => {
    const logger = collector.getLogger('p');
    logger.start();
    logger.startGroup('cycle');
    logger.end();
    expect(collector.getGroups().every(g => g.endTs !== null)).toBe(true);
  });

  it('builds a bug report bundling logs, spans and metrics of a group', async () => {
    const logger = collector.getLogger('sync-plugin');
    logger.start();
    const cycleId = logger.startGroup('cycle');
    logger.critical('upload exploded', {code: 500});
    collector.emitSpan(
      makeSpanRecord({ts: clock.now(), name: 'upload', scope: 'sync-plugin'}),
    );
    collector.emitMetric(
      makeMetricRecord({ts: clock.now(), scope: 'sync-plugin'}),
    );

    const report = await collector.buildBugReport('it broke', cycleId);
    expect(report.ok).toBe(true);
    const built = report.unwrapOr(null)!;
    expect(built.description).toBe('it broke');
    expect(built.group?.id).toBe(cycleId);
    expect(built.logs.some(log => log.message === 'upload exploded')).toBe(
      true,
    );
    expect(built.spans.map(span => span.name)).toEqual(['upload']);
    expect(built.metrics.map(metric => metric.name)).toEqual(['sync.files']);
  });

  it('builds a no-group bug report from the last hour only', async () => {
    collector.log('p', 'info', 'ancient history');
    await collector.flush();
    clock.addMillis(2 * HOUR_MS);
    collector.log('p', 'info', 'fresh problem');
    collector.emitSpan(makeSpanRecord({ts: clock.now()}));

    const report = await collector.buildBugReport('something is off', null);
    expect(report.ok).toBe(true);
    const built = report.unwrapOr(null)!;
    const messages = built.logs.map(log => log.message);
    expect(messages).toContain('fresh problem');
    expect(messages).not.toContain('ancient history');
    expect(built.spans).toHaveLength(1);
  });

  it('saves a bug report into the reports folder', async () => {
    collector.log('p', 'warn', 'be careful');
    const report = await collector.buildBugReport('desc', null);
    const saved = await collector.saveBugReport(report.unwrapOr(null)!);
    expect(saved.ok).toBe(true);
    const bundle = saved.unwrapOr(null)!;
    // Reports are packaged archives now: <time>-<content hash>.tar.gz.
    expect(bundle.path).toBe(`${FOLDER}/reports/${bundle.fileName}`);
    expect(bundle.fileName).toMatch(
      /^bug-report-20260115T120000Z-[0-9a-f]{12}\.tar\.gz$/,
    );
    expect(vault.files.has(bundle.path)).toBe(true);
    // gzip magic bytes — a real archive, not JSON text.
    const written = vault.files.get(bundle.path)!;
    expect([written[0], written[1]]).toEqual([0x1f, 0x8b]);
  });

  it('scalar data on the direct log API is wrapped, objects stored as-is', async () => {
    collector.log('p', 'info', 'obj', {a: 1});
    collector.log('p', 'info', 'scalar', 42);
    await collector.flush();
    const [obj, scalar] = storedEnvelopes();
    if (obj!.signal !== 'log' || scalar!.signal !== 'log') {
      throw new Error('expected logs');
    }
    expect(obj!.log.data).toEqual({a: 1});
    expect(scalar!.log.data).toEqual({value: 42});
  });

  it('auto-flushes in the background once the buffer limit is hit', async () => {
    const small = new BugCollector(
      app,
      {logFolderPath: FOLDER, maxBufferedEntries: 3},
      clock,
    );
    small.log('p', 'info', 'one');
    small.log('p', 'info', 'two');
    small.log('p', 'info', 'three');
    await small.flush();
    expect(storedEnvelopes()).toHaveLength(3);
  });

  it('reports background flush failures through onFlushError', async () => {
    const failures: string[] = [];
    const small = new BugCollector(
      app,
      {logFolderPath: FOLDER, maxBufferedEntries: 1},
      clock,
    );
    small.onFlushError = error => void failures.push(error.message);
    (app.vault.createBinary as jest.Mock).mockImplementation(async () => {
      throw new Error('disk full');
    });
    small.log('p', 'info', 'doomed');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(failures.length).toBeGreaterThan(0);
  });

  it('forwards stored records over OTLP when a target is configured', async () => {
    (requestUrl as jest.Mock).mockResolvedValue({status: 200});
    const forwarding = new BugCollector(
      app,
      {
        logFolderPath: FOLDER,
        otlpTarget: () => ({endpoint: 'http://localhost:4318'}),
        resourceAttributes: {'service.name': 'test-vault'},
      },
      clock,
    );
    forwarding.log('p', 'info', 'forward me');
    forwarding.emitSpan(makeSpanRecord({ts: clock.now()}));
    expect((await forwarding.flush()).ok).toBe(true);

    const urls = (requestUrl as jest.Mock).mock.calls.map(call => call[0].url);
    expect(urls).toContain('http://localhost:4318/v1/logs');
    expect(urls).toContain('http://localhost:4318/v1/traces');
  });

  it('getTracer/getMeter hand back (no-op) instruments without a provider', () => {
    const tracer = collector.getTracer('p');
    const span = tracer.startSpan('noop');
    span.end();
    const meter = collector.getMeter('p');
    meter.createCounter('noop').add(1);
  });

  it('prunes via the store using the injected clock', async () => {
    vault.writeText(`${FOLDER}/bug-collector-logs-2025-11-01.ndjson`, 'old\n');
    const pruned = await collector.prune(14);
    expect(pruned.ok).toBe(true);
    expect(vault.files.size).toBe(0);
  });
});
