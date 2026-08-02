import {App} from 'obsidian';
import {context, metrics, trace} from '@opentelemetry/api';
import {StackContextManager} from '@opentelemetry/sdk-trace-web';
import type {WebTracerProvider} from '@opentelemetry/sdk-trace-web';
import type {MeterProvider} from '@opentelemetry/sdk-metrics';
import {FakeClock} from 'standard-ts-lib/src/clock';
import {BugCollector} from '../src/collector';
import {CollectorSpanExporter} from '../src/telemetry/tracing/collector_span_exporter';
import {CollectorMetricExporter} from '../src/telemetry/metrics/collector_metric_exporter';
import {CreateTracerProvider} from '../src/telemetry/tracing/tracer';
import {CreateMeterProvider} from '../src/telemetry/metrics/meter';
import {LogRecord, TelemetryEnvelope} from '../src/telemetry/records';
import {logFilePathForDay} from '../src/telemetry_store';
import {installFakeVault, FakeVault} from './fake_vault';
import {makeMetricRecord, makeSpanRecord} from './records.test';

const FOLDER = 'bug-collector';
const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);

describe('register() / PluginTelemetry', () => {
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

  function storedEnvelopes(): TelemetryEnvelope[] {
    return vault
      .readText(logFilePathForDay(FOLDER, '2026-01-15'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as TelemetryEnvelope);
  }

  function storedLogs(): LogRecord[] {
    return storedEnvelopes().flatMap(record =>
      record.signal === 'log' ? [record.log] : [],
    );
  }

  it('requires identity and exposes it plus the full baggage', () => {
    const telemetry = collector.register({
      pluginId: 'drive-sync',
      pluginVersion: '3.0.0',
      baggage: {env: 'prod', runId: 'r1'},
    });
    expect(telemetry.pluginId).toBe('drive-sync');
    expect(telemetry.pluginVersion).toBe('3.0.0');
    expect(telemetry.getBaggage()).toEqual({
      env: 'prod',
      runId: 'r1',
      'plugin.id': 'drive-sync',
      'plugin.version': '3.0.0',
    });
  });

  it('writes a registration event carrying the baggage', async () => {
    collector.register({pluginId: 'drive-sync', pluginVersion: '3.0.0'});
    await collector.flush();
    const logs = storedLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]!.level).toBe('event');
    expect(logs[0]!.message).toBe('Plugin registered: drive-sync@3.0.0');
    expect(logs[0]!.baggage).toEqual({
      'plugin.id': 'drive-sync',
      'plugin.version': '3.0.0',
    });
  });

  it('stamps baggage on logs from the factory loggers', async () => {
    const telemetry = collector.register({
      pluginId: 'drive-sync',
      pluginVersion: '3.0.0',
      baggage: {env: 'prod'},
    });
    telemetry.getLogger().warn('via handle');
    telemetry.createLogger().error('via winston', {code: 500});
    await collector.flush();

    const logs = storedLogs().filter(log => log.level !== 'event');
    expect(logs).toHaveLength(2);
    for (const log of logs) {
      expect(log.baggage).toEqual({
        env: 'prod',
        'plugin.id': 'drive-sync',
        'plugin.version': '3.0.0',
      });
    }
    expect(logs[1]!.data).toEqual({code: 500});
  });

  it('setBaggage is stateful: later records carry the merged entries', async () => {
    const telemetry = collector.register({
      pluginId: 'drive-sync',
      pluginVersion: '3.0.0',
    });
    const logger = telemetry.createLogger();
    logger.info('before');
    telemetry.setBaggage({userId: 'u-42', 'plugin.id': 'spoofed'});
    logger.info('after');
    await collector.flush();

    const logs = storedLogs().filter(log => log.level !== 'event');
    expect(logs[0]!.baggage).not.toHaveProperty('userId');
    expect(logs[1]!.baggage).toEqual({
      userId: 'u-42',
      // The identity keys cannot be overridden by custom entries.
      'plugin.id': 'drive-sync',
      'plugin.version': '3.0.0',
    });
  });

  it('stamps baggage into span attributes (explicit attributes win)', async () => {
    collector.register({
      pluginId: 'drive-sync',
      pluginVersion: '3.0.0',
      baggage: {env: 'prod', step: 'default'},
    });
    collector.emitSpan(
      makeSpanRecord({scope: 'drive-sync', attributes: {step: 'explicit'}}),
    );
    collector.emitSpan(makeSpanRecord({scope: 'unregistered-plugin'}));
    await collector.flush();

    const spans = storedEnvelopes().flatMap(record =>
      record.signal === 'span' ? [record.span] : [],
    );
    expect(spans[0]!.attributes).toEqual({
      env: 'prod',
      step: 'explicit',
      'plugin.id': 'drive-sync',
      'plugin.version': '3.0.0',
    });
    expect(spans[1]!.attributes).toEqual({step: 1});
  });

  it('stamps baggage into metric data-point attributes', async () => {
    collector.register({
      pluginId: 'drive-sync',
      pluginVersion: '3.0.0',
      baggage: {env: 'prod'},
    });
    collector.emitMetric(makeMetricRecord({scope: 'drive-sync'}));
    await collector.flush();

    const metricRecords = storedEnvelopes().flatMap(record =>
      record.signal === 'metric' ? [record.metric] : [],
    );
    expect(metricRecords[0]!.dataPoints[0]!.attributes).toEqual({
      kind: 'upload',
      env: 'prod',
      'plugin.id': 'drive-sync',
      'plugin.version': '3.0.0',
    });
  });

  it('re-registering updates version and merges baggage into the same state', async () => {
    const first = collector.register({
      pluginId: 'drive-sync',
      pluginVersion: '3.0.0',
      baggage: {env: 'prod'},
    });
    const second = collector.register({
      pluginId: 'drive-sync',
      pluginVersion: '3.1.0',
      baggage: {runId: 'r2'},
    });
    expect(second.getBaggage()).toEqual({
      env: 'prod',
      runId: 'r2',
      'plugin.id': 'drive-sync',
      'plugin.version': '3.1.0',
    });
    // Both handles share the state — the first one sees the new version.
    expect(first.pluginVersion).toBe('3.1.0');
    await collector.flush();
    const messages = storedLogs().map(log => log.message);
    expect(messages).toContain('Plugin re-registered: drive-sync@3.1.0');
  });

  it('drives sessions and groups through the handle', () => {
    const telemetry = collector.register({
      pluginId: 'drive-sync',
      pluginVersion: '3.0.0',
    });
    telemetry.start();
    const cycle = telemetry.startGroup('cycle');
    expect(telemetry.getGroups().some(group => group.id === cycle)).toBe(true);
    expect(telemetry.endGroup(cycle).ok).toBe(true);
    telemetry.restart();
    telemetry.end();
    expect(telemetry.getGroups().every(group => group.endTs !== null)).toBe(
      true,
    );
  });

  it('the handle carries the whole storage API (log/flush/getRecords*)', async () => {
    const telemetry = collector.register({
      pluginId: 'drive-sync',
      pluginVersion: '3.0.0',
      baggage: {env: 'prod'},
    });
    telemetry.start();
    const cycle = telemetry.startGroup('cycle');
    telemetry.log('error', 'one-off', {code: 7});
    collector.emitSpan(makeSpanRecord({ts: clock.now()}));
    expect((await telemetry.flush()).ok).toBe(true);

    const windowed = await telemetry.getRecords(T0 - 1000, T0 + 1000);
    expect(windowed.ok).toBe(true);
    const signals = windowed
      .unwrapOr(null)!
      .records.map(record => record.signal);
    expect(signals).toContain('log');
    expect(signals).toContain('span');

    const grouped = await telemetry.getRecordsForGroup(cycle);
    expect(grouped.ok).toBe(true);
    const groupLogs = grouped
      .unwrapOr([])
      .flatMap(record => (record.signal === 'log' ? [record.log] : []));
    const oneOff = groupLogs.find(log => log.message === 'one-off')!;
    expect(oneOff.data).toEqual({code: 7});
    // The one-off path is baggage-stamped like everything else.
    expect(oneOff.baggage).toEqual({
      env: 'prod',
      'plugin.id': 'drive-sync',
      'plugin.version': '3.0.0',
    });
  });
});

describe('PluginTelemetry with live OTel pipelines', () => {
  let app: App;
  let vault: FakeVault;
  let collector: BugCollector;
  let tracerProvider: WebTracerProvider;
  let meterProvider: MeterProvider;

  beforeEach(() => {
    app = new App();
    vault = installFakeVault(app);
    collector = new BugCollector(
      app,
      {logFolderPath: FOLDER},
      new FakeClock(T0),
    );
    tracerProvider = CreateTracerProvider({
      serviceName: 'test-vault',
      exporters: [new CollectorSpanExporter(collector)],
    });
    trace.setGlobalTracerProvider(tracerProvider);
    context.setGlobalContextManager(new StackContextManager().enable());
    meterProvider = CreateMeterProvider({
      serviceName: 'test-vault',
      exporters: [new CollectorMetricExporter(collector)],
      exportIntervalMillis: 60 * 60 * 1000,
    });
    metrics.setGlobalMeterProvider(meterProvider);
  });

  afterEach(async () => {
    await tracerProvider.shutdown();
    await meterProvider.shutdown();
    trace.disable();
    context.disable();
    metrics.disable();
  });

  it('handle tracer/meter scope to the plugin and records carry baggage', async () => {
    const telemetry = collector.register({
      pluginId: 'drive-sync',
      pluginVersion: '3.0.0',
      baggage: {env: 'prod'},
    });

    const span = telemetry.getTracer().startSpan('upload');
    span.end();
    await tracerProvider.forceFlush();

    telemetry.getMeter().createCounter('sync.files').add(2);
    await meterProvider.forceFlush();
    await collector.flush();

    const records = vault
      .readText(logFilePathForDay(FOLDER, dayKey()))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as TelemetryEnvelope);

    const spanRecord = records.find(record => record.signal === 'span');
    if (spanRecord?.signal !== 'span') throw new Error('expected span');
    expect(spanRecord.span.scope).toBe('drive-sync');
    expect(spanRecord.span.attributes['plugin.version']).toBe('3.0.0');
    expect(spanRecord.span.attributes['env']).toBe('prod');

    const metricRecord = records.find(record => record.signal === 'metric');
    if (metricRecord?.signal !== 'metric') throw new Error('expected metric');
    expect(metricRecord.metric.scope).toBe('drive-sync');
    expect(metricRecord.metric.dataPoints[0]!.attributes['env']).toBe('prod');
  });

  function dayKey(): string {
    // Spans/metrics are stamped with REAL SDK time (the provider clocks are
    // not injectable), so the record lands on today's real date.
    return new Date().toISOString().slice(0, 10);
  }
});
