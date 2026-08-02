import {App} from 'obsidian';
import {
  context,
  metrics,
  trace,
  type Span as OTELSpan,
} from '@opentelemetry/api';
import {StackContextManager} from '@opentelemetry/sdk-trace-web';
import type {WebTracerProvider} from '@opentelemetry/sdk-trace-web';
import type {MeterProvider} from '@opentelemetry/sdk-metrics';
import {FakeClock} from 'standard-ts-lib/src/clock';
import {BugCollectorApiImpl, registerPluginTelemetry} from '../src/api';
import {BugCollector} from '../src/collector';
import {CollectorSpanExporter} from '../src/telemetry/tracing/collector_span_exporter';
import {CollectorMetricExporter} from '../src/telemetry/metrics/collector_metric_exporter';
import {CreateTracerProvider} from '../src/telemetry/tracing/tracer';
import {CreateMeterProvider} from '../src/telemetry/metrics/meter';
import {SetTracerScope, Span} from '../src/telemetry/tracing/span.decorator';
import {TelemetryEnvelope} from '../src/telemetry/records';
import {logFilePathForDay} from '../src/telemetry_store';
import {installFakeVault, FakeVault} from './fake_vault';

const FOLDER = 'bug-collector';
const T0 = Date.UTC(2026, 0, 15, 12, 0, 0); // 1768478400000

describe('End-to-End BugCollector Integration Test', () => {
  let app: App;
  let vault: FakeVault;
  let clock: FakeClock;
  let collector: BugCollector;
  let tracerProvider: WebTracerProvider;
  let meterProvider: MeterProvider;
  let originalDateNow: typeof Date.now;
  let originalPerformanceNow: typeof performance.now;

  beforeEach(() => {
    app = new App();
    vault = installFakeVault(app);
    clock = new FakeClock(T0);

    // Bind system time functions to FakeClock for deterministic OTel timestamps
    originalDateNow = Date.now;
    originalPerformanceNow = performance.now;
    Date.now = () => clock.now();
    performance.now = () => clock.now() - T0;

    collector = new BugCollector(app, {logFolderPath: FOLDER}, clock);
    window.bugCollector = new BugCollectorApiImpl(collector);

    tracerProvider = CreateTracerProvider({
      serviceName: 'obsidian-vault',
      exporters: [new CollectorSpanExporter(collector)],
    });
    trace.setGlobalTracerProvider(tracerProvider);
    context.setGlobalContextManager(new StackContextManager().enable());

    meterProvider = CreateMeterProvider({
      serviceName: 'obsidian-vault',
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
    delete window.bugCollector;
    Date.now = originalDateNow;
    performance.now = originalPerformanceNow;
  });

  /**
   * Replaces dynamic hex trace/span/group IDs with deterministic placeholders
   * (e.g. TRACE_1, SPAN_1, GROUP_1) so envelope data can be matched against a golden fixture.
   */
  function normalizeEnvelopes(envelopes: TelemetryEnvelope[]): unknown[] {
    const traceMap = new Map<string, string>();
    const spanMap = new Map<string, string>();
    const groupMap = new Map<string, string>();
    let traceSeq = 1;
    let spanSeq = 1;
    let groupSeq = 1;

    const getTraceId = (id: string) => {
      if (!traceMap.has(id)) traceMap.set(id, `TRACE_${traceSeq++}`);
      return traceMap.get(id)!;
    };

    const getSpanId = (id: string) => {
      if (!spanMap.has(id)) spanMap.set(id, `SPAN_${spanSeq++}`);
      return spanMap.get(id)!;
    };

    const getGroupId = (id: string) => {
      if (!groupMap.has(id)) groupMap.set(id, `GROUP_${groupSeq++}`);
      return groupMap.get(id)!;
    };

    return envelopes.map(env => {
      const copy = JSON.parse(JSON.stringify(env)) as Record<string, unknown>;
      if (copy['signal'] === 'log') {
        const log = copy['log'] as Record<string, unknown>;
        if (log['traceId'])
          log['traceId'] = getTraceId(log['traceId'] as string);
        if (log['spanId']) log['spanId'] = getSpanId(log['spanId'] as string);
        if (Array.isArray(log['groupPath'])) {
          log['groupPath'] = (log['groupPath'] as string[]).map(getGroupId);
        }
        if (log['group'] && typeof log['group'] === 'object') {
          const g = log['group'] as Record<string, unknown>;
          if (g['id']) g['id'] = getGroupId(g['id'] as string);
          if (g['parentId'])
            g['parentId'] = getGroupId(g['parentId'] as string);
        }
      } else if (copy['signal'] === 'span') {
        const span = copy['span'] as Record<string, unknown>;
        if (span['traceId'])
          span['traceId'] = getTraceId(span['traceId'] as string);
        if (span['spanId'])
          span['spanId'] = getSpanId(span['spanId'] as string);
        if (span['parentSpanId'])
          span['parentSpanId'] = getSpanId(span['parentSpanId'] as string);
      }
      return copy;
    });
  }

  it('runs complete lifecycle across plugins and matches golden debug telemetry output', async () => {
    // 1. BugCollector Plugin Self-Registration
    const selfTelemetryOpt = registerPluginTelemetry({
      pluginId: 'bug-collector',
      pluginVersion: '0.1.0',
    });
    expect(selfTelemetryOpt.some).toBe(true);
    if (!selfTelemetryOpt.some) throw new Error('expected Some');
    const selfTelemetry = selfTelemetryOpt.safeValue();
    selfTelemetry.start();

    // 2. External Plugin "drive-sync" Registration
    clock.addMillis(1000); // T0 + 1000 = 1768478401000
    const driveSyncOpt = registerPluginTelemetry({
      pluginId: 'drive-sync',
      pluginVersion: '2.1.0',
      baggage: {env: 'production', vaultId: 'vault-alpha'},
    });
    expect(driveSyncOpt.some).toBe(true);
    if (!driveSyncOpt.some) throw new Error('expected Some');
    const driveSync = driveSyncOpt.safeValue();

    // 3. Start drive-sync session and sub-group
    clock.addMillis(500); // 1768478401500
    driveSync.start();

    clock.addMillis(500); // 1768478402000
    const cycleGroupId = driveSync.startGroup('sync-cycle-001');

    // 4. Emit Logs across levels
    clock.addMillis(200); // 1768478402200
    const logger = driveSync.createLogger();
    logger.info('Drive sync cycle started', {totalFiles: 3});

    clock.addMillis(300); // 1768478402500
    logger.warn('High network latency detected', {pingMs: 450});

    clock.addMillis(300); // 1768478402800
    logger.error('Failed to sync item', {filename: 'doc.md', code: 504});

    // 5. Emit Metrics (Counter, UpDownCounter, Histogram)
    clock.addMillis(200); // 1768478403000
    const meter = driveSync.getMeter();

    const filesCounter = meter.createCounter('files_synced_total', {
      description: 'Total number of synced files',
    });
    filesCounter.add(3, {status: 'success'});

    const activeTransfers = meter.createUpDownCounter('active_transfers', {
      description: 'Number of active transfers',
    });
    activeTransfers.add(1, {protocol: 'https'});

    const syncHistogram = meter.createHistogram('sync_duration_ms', {
      description: 'Sync cycle duration histogram',
    });
    syncHistogram.record(250, {type: 'delta'});

    // 6. Trace Functions with Active Spans & Decorators
    clock.addMillis(200); // 1768478403200
    const tracer = driveSync.getTracer();

    // Trace manual span with child log
    tracer.startActiveSpan('fetchRemoteChanges', (span: OTELSpan) => {
      clock.addMillis(100); // 1768478403300
      driveSync.log('info', 'Fetched 2 changes from server');
      span.setAttribute('remote.changes', 2);
      span.end();
    });

    // Trace function via @Span decorator
    class SyncWorker {
      @Span('SyncWorker::uploadFile')
      uploadFile(file: string) {
        clock.addMillis(150); // 1768478403450
        return `uploaded_${file}`;
      }
    }
    SetTracerScope('drive-sync');
    const worker = new SyncWorker();
    worker.uploadFile('notes.md');

    // 7. End sub-group and plugin session
    clock.addMillis(200); // 1768478403650
    driveSync.endGroup(cycleGroupId);

    clock.addMillis(100); // 1768478403750
    driveSync.end();

    // 8. Flush providers and storage
    await tracerProvider.forceFlush();
    await meterProvider.forceFlush();
    await collector.flush();

    // 9. Read stored debug data from vault
    const filePath = logFilePathForDay(FOLDER, '2026-01-15');
    const rawContent = vault.readText(filePath).trim();
    expect(rawContent.length).toBeGreaterThan(0);

    const rawEnvelopes = rawContent
      .split('\n')
      .map(line => JSON.parse(line) as TelemetryEnvelope);

    const normalized = normalizeEnvelopes(rawEnvelopes);

    // 10. Golden Assertion: Compare normalized telemetry to golden structure
    expect(normalized).toEqual(GOLDEN_TELEMETRY);
  });
});

/**
 * Expected Golden Telemetry Envelopes for the E2E lifecycle run.
 * Contains exact deterministic timestamps, signal envelopes, baggage, metrics, and span structures.
 */
const GOLDEN_TELEMETRY = [
  // Plugin 1 (bug-collector) Registration Log
  {
    signal: 'log',
    log: {
      ts: 1768478400000,
      pluginId: 'bug-collector',
      level: 'event',
      severityNumber: 9,
      message: 'Plugin registered: bug-collector@0.1.0',
      baggage: {
        'plugin.id': 'bug-collector',
        'plugin.version': '0.1.0',
      },
      groupPath: [],
    },
  },
  // Plugin 1 Session Start Group Event
  {
    signal: 'log',
    log: {
      ts: 1768478400000,
      pluginId: 'bug-collector',
      level: 'event',
      severityNumber: 9,
      message: 'Group started: session',
      groupPath: ['GROUP_1'],
      group: {
        kind: 'group_start',
        id: 'GROUP_1',
        name: 'session',
        parentId: null,
      },
    },
  },
  // Plugin 2 (drive-sync) Registration Log
  {
    signal: 'log',
    log: {
      ts: 1768478401000,
      pluginId: 'drive-sync',
      level: 'event',
      severityNumber: 9,
      message: 'Plugin registered: drive-sync@2.1.0',
      baggage: {
        env: 'production',
        vaultId: 'vault-alpha',
        'plugin.id': 'drive-sync',
        'plugin.version': '2.1.0',
      },
      groupPath: [],
    },
  },
  // Plugin 2 Session Start Group Event
  {
    signal: 'log',
    log: {
      ts: 1768478401500,
      pluginId: 'drive-sync',
      level: 'event',
      severityNumber: 9,
      message: 'Group started: session',
      groupPath: ['GROUP_2'],
      group: {
        kind: 'group_start',
        id: 'GROUP_2',
        name: 'session',
        parentId: null,
      },
    },
  },
  // Plugin 2 Sub-Group "sync-cycle-001" Start Event
  {
    signal: 'log',
    log: {
      ts: 1768478402000,
      pluginId: 'drive-sync',
      level: 'event',
      severityNumber: 9,
      message: 'Group started: sync-cycle-001',
      groupPath: ['GROUP_2', 'GROUP_3'],
      group: {
        kind: 'group_start',
        id: 'GROUP_3',
        name: 'sync-cycle-001',
        parentId: 'GROUP_2',
      },
    },
  },
  // Log: Info "Drive sync cycle started"
  {
    signal: 'log',
    log: {
      ts: 1768478402200,
      pluginId: 'drive-sync',
      level: 'info',
      severityNumber: 9,
      message: 'Drive sync cycle started',
      data: {totalFiles: 3},
      baggage: {
        env: 'production',
        vaultId: 'vault-alpha',
        'plugin.id': 'drive-sync',
        'plugin.version': '2.1.0',
      },
      groupPath: ['GROUP_2', 'GROUP_3'],
    },
  },
  // Log: Warn "High network latency detected"
  {
    signal: 'log',
    log: {
      ts: 1768478402500,
      pluginId: 'drive-sync',
      level: 'warn',
      severityNumber: 13,
      message: 'High network latency detected',
      data: {pingMs: 450},
      baggage: {
        env: 'production',
        vaultId: 'vault-alpha',
        'plugin.id': 'drive-sync',
        'plugin.version': '2.1.0',
      },
      groupPath: ['GROUP_2', 'GROUP_3'],
    },
  },
  // Log: Error "Failed to sync item"
  {
    signal: 'log',
    log: {
      ts: 1768478402800,
      pluginId: 'drive-sync',
      level: 'error',
      severityNumber: 17,
      message: 'Failed to sync item',
      data: {filename: 'doc.md', code: 504},
      baggage: {
        env: 'production',
        vaultId: 'vault-alpha',
        'plugin.id': 'drive-sync',
        'plugin.version': '2.1.0',
      },
      groupPath: ['GROUP_2', 'GROUP_3'],
    },
  },
  // Log: Info "Fetched 2 changes from server" (inside span)
  {
    signal: 'log',
    log: {
      ts: 1768478403300,
      pluginId: 'drive-sync',
      level: 'info',
      severityNumber: 9,
      message: 'Fetched 2 changes from server',
      baggage: {
        env: 'production',
        vaultId: 'vault-alpha',
        'plugin.id': 'drive-sync',
        'plugin.version': '2.1.0',
      },
      groupPath: ['GROUP_2', 'GROUP_3'],
      traceId: 'TRACE_1',
      spanId: 'SPAN_1',
    },
  },
  // Plugin 2 Sub-Group End Event
  {
    signal: 'log',
    log: {
      ts: 1768478403650,
      pluginId: 'drive-sync',
      level: 'event',
      severityNumber: 9,
      message: 'Group ended: sync-cycle-001',
      groupPath: ['GROUP_2', 'GROUP_3'],
      group: {
        kind: 'group_end',
        id: 'GROUP_3',
        name: 'sync-cycle-001',
        parentId: 'GROUP_2',
      },
    },
  },
  // Plugin 2 Session End Event
  {
    signal: 'log',
    log: {
      ts: 1768478403750,
      pluginId: 'drive-sync',
      level: 'event',
      severityNumber: 9,
      message: 'Group ended: session',
      groupPath: ['GROUP_2'],
      group: {
        kind: 'group_end',
        id: 'GROUP_2',
        name: 'session',
        parentId: null,
      },
    },
  },
  // Span: "fetchRemoteChanges"
  {
    signal: 'span',
    span: {
      ts: 1768478403300,
      scope: 'drive-sync',
      traceId: 'TRACE_1',
      spanId: 'SPAN_1',
      name: 'fetchRemoteChanges',
      kind: 0,
      startTimeUnixNano: '1768478403200000000',
      endTimeUnixNano: '1768478403300000000',
      attributes: {
        env: 'production',
        vaultId: 'vault-alpha',
        'plugin.id': 'drive-sync',
        'plugin.version': '2.1.0',
        'remote.changes': 2,
      },
      status: {code: 0},
      events: [],
    },
  },
  // Span: "SyncWorker::uploadFile" (@Span decorator)
  {
    signal: 'span',
    span: {
      ts: 1768478403450,
      scope: 'drive-sync',
      traceId: 'TRACE_2',
      spanId: 'SPAN_2',
      name: 'SyncWorker::uploadFile',
      kind: 0,
      startTimeUnixNano: '1768478403300000000',
      endTimeUnixNano: '1768478403450000000',
      attributes: {
        env: 'production',
        vaultId: 'vault-alpha',
        'plugin.id': 'drive-sync',
        'plugin.version': '2.1.0',
      },
      status: {code: 0},
      events: [],
    },
  },
  // Metric: Counter "files_synced_total"
  {
    signal: 'metric',
    metric: {
      name: 'files_synced_total',
      description: 'Total number of synced files',
      type: 'sum',
      scope: 'drive-sync',
      ts: 1768478403750,
      isMonotonic: true,
      temporality: 'cumulative',
      dataPoints: [
        {
          attributes: {
            status: 'success',
            env: 'production',
            vaultId: 'vault-alpha',
            'plugin.id': 'drive-sync',
            'plugin.version': '2.1.0',
          },
          startTimeUnixNano: '1768478403000000000',
          timeUnixNano: '1768478403750000000',
          value: 3,
        },
      ],
    },
  },
  // Metric: UpDownCounter "active_transfers"
  {
    signal: 'metric',
    metric: {
      name: 'active_transfers',
      description: 'Number of active transfers',
      type: 'sum',
      scope: 'drive-sync',
      ts: 1768478403750,
      isMonotonic: false,
      temporality: 'cumulative',
      dataPoints: [
        {
          attributes: {
            protocol: 'https',
            env: 'production',
            vaultId: 'vault-alpha',
            'plugin.id': 'drive-sync',
            'plugin.version': '2.1.0',
          },
          startTimeUnixNano: '1768478403000000000',
          timeUnixNano: '1768478403750000000',
          value: 1,
        },
      ],
    },
  },
  // Metric: Histogram "sync_duration_ms"
  {
    signal: 'metric',
    metric: {
      name: 'sync_duration_ms',
      description: 'Sync cycle duration histogram',
      type: 'histogram',
      scope: 'drive-sync',
      ts: 1768478403750,
      temporality: 'cumulative',
      dataPoints: [
        {
          attributes: {
            type: 'delta',
            env: 'production',
            vaultId: 'vault-alpha',
            'plugin.id': 'drive-sync',
            'plugin.version': '2.1.0',
          },
          count: 1,
          sum: 250,
          min: 250,
          max: 250,
          startTimeUnixNano: '1768478403000000000',
          timeUnixNano: '1768478403750000000',
          bucketCounts: [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0],
          explicitBounds: [
            0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500,
            10000,
          ],
        },
      ],
    },
  },
];
