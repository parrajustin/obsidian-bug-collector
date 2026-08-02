import {App} from 'obsidian';
import {metrics, trace, type Meter, type Tracer} from '@opentelemetry/api';
import {Clock} from 'standard-ts-lib/src/clock';
import {None, Optional, Some} from 'standard-ts-lib/src/optional';
import {Err, Ok, Result, StatusResult} from 'standard-ts-lib/src/result';
import {NotFoundError, StatusError} from 'standard-ts-lib/src/status_error';
import {WrapToResult} from 'standard-ts-lib/src/wrap_to_result';
import {
  FileSystemType,
  FileUtil,
} from 'standard-obsidian-lib/src/filesystem/file_util';
import {
  BUG_COLLECTOR_API_VERSION,
  BaggageEntries,
  BugCollectorApi,
  BugLogger,
  CollectorRegisterHost,
  CreateLoggerOptions,
  PluginTelemetryConfig,
} from './api';
import {
  PluginTelemetry,
  RegistrationState,
  fullBaggage,
} from './plugin_telemetry';
import {GroupRegistry, LogGroup} from './group_registry';
import {LEVEL_SEVERITY_NUMBER, LogLevel} from './telemetry/levels';
import {
  LogRecord,
  MetricRecord,
  SpanRecord,
  TelemetryEnvelope,
} from './telemetry/records';
import {BrowserConsole} from './telemetry/browser_transport';
import {
  CollectorTransport,
  LogEmit,
  LogSink,
} from './telemetry/collector_transport';
import {SpanSink} from './telemetry/tracing/collector_span_exporter';
import {MetricSink} from './telemetry/metrics/collector_metric_exporter';
import {OtlpForwarder, OtlpTarget} from './telemetry/otlp/forwarder';
import {Logger} from './telemetry/winston/logger';
import {TransportStream} from './telemetry/winston/transport';
import {ReadTelemetry, TelemetryStore, dayKeyForTs} from './telemetry_store';

/** How far back "no group selected" bug reports reach. */
const NO_GROUP_REPORT_WINDOW_MS = 60 * 60 * 1000;

/**
 * A composed bug report: the user's description plus the debug info of the
 * chosen group — its logs, and every span/metric collected in its time
 * window. This is what gets written to the reports folder and uploaded to
 * the bug service; day-to-day telemetry never leaves the vault on its own
 * (OTLP forwarding is separate and opt-in).
 */
export interface BugReport {
  id: string;
  createdTs: number;
  description: string;
  /** The group the report was filed against; null = recent logs overall. */
  group: LogGroup | null;
  logs: LogRecord[];
  spans: SpanRecord[];
  metrics: MetricRecord[];
  malformedLines: number;
  unreadableFiles: string[];
}

export interface BugCollectorOptions {
  logFolderPath: string;
  /** Buffered records that trigger an early background flush. */
  maxBufferedEntries?: number;
  /** Resource attributes stamped on OTLP-forwarded payloads. */
  resourceAttributes?: Record<string, unknown>;
  /** Live OTLP target lookup; return null while forwarding is disabled. */
  otlpTarget?: () => OtlpTarget | null;
}

/**
 * The heart of the plugin: the sink for all three telemetry signals. Logs
 * arrive through winston transports (or the direct log API), spans through
 * the CollectorSpanExporter, metrics through the CollectorMetricExporter.
 * Everything lands in the day-partitioned local store (14-day retention)
 * and, when configured, in the OTLP forwarder's queues.
 */
export class BugCollector
  implements
    BugCollectorApi,
    CollectorRegisterHost,
    LogSink,
    SpanSink,
    MetricSink
{
  readonly apiVersion = BUG_COLLECTOR_API_VERSION;
  /**
   * Where a background (size-triggered) flush reports failure — set by the
   * top-level plugin, which decides how to surface it. Interval flushes call
   * `flush()` directly and surface errors themselves.
   */
  onFlushError: ((error: StatusError) => void) | null = null;

  private readonly registry: GroupRegistry;
  private readonly store: TelemetryStore;
  private readonly forwarder: OtlpForwarder;
  private readonly maxBufferedEntries: number;
  /** Stateful per-plugin registrations from register(), keyed by pluginId. */
  private readonly registrations = new Map<string, RegistrationState>();
  private reportCounter = 0;

  constructor(
    private readonly app: App,
    private readonly options: BugCollectorOptions,
    private readonly clock: Clock,
  ) {
    this.registry = new GroupRegistry(clock);
    this.store = new TelemetryStore(app, options.logFolderPath);
    this.forwarder = new OtlpForwarder(
      options.otlpTarget ?? (() => null),
      options.resourceAttributes ?? {},
    );
    this.maxBufferedEntries = options.maxBufferedEntries ?? 200;
  }

  // ---------------------------------------------------------- registration

  /**
   * Build the stateful telemetry handle for a plugin (see
   * BugCollectorApi.register). The registered identity + baggage is stamped
   * on every record the plugin emits from now on — logs get a `baggage`
   * field, spans and metrics get the entries merged into their attributes
   * (explicit attributes win on key conflicts).
   */
  register(config: PluginTelemetryConfig): PluginTelemetry {
    const existing = this.registrations.get(config.pluginId);
    const state: RegistrationState = existing ?? {
      pluginVersion: config.pluginVersion,
      baggage: {},
    };
    state.pluginVersion = config.pluginVersion;
    Object.assign(state.baggage, config.baggage ?? {});
    this.registrations.set(config.pluginId, state);
    this.appendEnvelope({
      signal: 'log',
      log: {
        ts: this.clock.now(),
        pluginId: config.pluginId,
        level: 'event',
        severityNumber: LEVEL_SEVERITY_NUMBER['event'],
        message: `Plugin ${existing === undefined ? 'registered' : 're-registered'}: ${config.pluginId}@${config.pluginVersion}`,
        baggage: fullBaggage(config.pluginId, state),
        groupPath: this.registry
          .activePath(config.pluginId)
          .map(group => group.id),
      },
    });
    return new PluginTelemetry(this, config.pluginId, state);
  }

  /** The current full baggage for a plugin id / scope, if registered. */
  private baggageFor(pluginId: string): Optional<BaggageEntries> {
    const state = this.registrations.get(pluginId);
    if (state === undefined) return None;
    return Some(fullBaggage(pluginId, state));
  }

  // ------------------------------------------------------------------ logs

  createLogger(pluginId: string, options?: CreateLoggerOptions): Logger {
    const transports: TransportStream[] = [
      new CollectorTransport({pluginId, sink: this}),
    ];
    if (options?.console === true) {
      transports.push(new BrowserConsole({}));
    }
    return new Logger({
      level: options?.level,
      defaultMeta: options?.defaultMeta,
      transports,
    });
  }

  log(pluginId: string, level: LogLevel, message: string, data?: unknown) {
    const spanContext = trace.getActiveSpan()?.spanContext();
    // Plain objects store as-is; scalars/arrays wrap so data stays a record.
    const dataRecord =
      data === undefined
        ? undefined
        : typeof data === 'object' && data !== null && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {value: data};
    this.emitLog({
      pluginId,
      level,
      message,
      ...(dataRecord === undefined ? {} : {data: dataRecord}),
      ...(spanContext === undefined
        ? {}
        : {traceId: spanContext.traceId, spanId: spanContext.spanId}),
    });
  }

  /** LogSink: every winston CollectorTransport funnels through here. */
  emitLog(emit: LogEmit): void {
    const baggageOpt = this.baggageFor(emit.pluginId);
    const record: LogRecord = {
      ts: this.clock.now(),
      pluginId: emit.pluginId,
      level: emit.level,
      severityNumber: LEVEL_SEVERITY_NUMBER[emit.level],
      message: emit.message,
      ...(emit.data === undefined ? {} : {data: emit.data}),
      ...(baggageOpt.some ? {baggage: baggageOpt.safeValue()} : {}),
      groupPath: this.registry.activePath(emit.pluginId).map(group => group.id),
      ...(emit.traceId === undefined ? {} : {traceId: emit.traceId}),
      ...(emit.spanId === undefined ? {} : {spanId: emit.spanId}),
    };
    this.appendEnvelope({signal: 'log', log: record});
  }

  // ---------------------------------------------------------------- spans

  /**
   * SpanSink: the tracing pipeline's exporter lands spans here. The span's
   * scope is its tracer name — the pluginId for registered plugins — so the
   * CURRENT registered baggage is merged into the span's attributes
   * (explicit span attributes win).
   */
  emitSpan(record: SpanRecord): void {
    const baggageOpt = this.baggageFor(record.scope);
    this.appendEnvelope({
      signal: 'span',
      span: baggageOpt.none
        ? record
        : {
            ...record,
            attributes: {
              ...baggageOpt.safeValue(),
              ...record.attributes,
            },
          },
    });
  }

  getTracer(name: string, version?: string): Tracer {
    return trace.getTracer(name, version);
  }

  // -------------------------------------------------------------- metrics

  /**
   * MetricSink: the metrics pipeline's exporter lands collections here.
   * Like spans, data points of a registered plugin's meter (scope =
   * pluginId) get the current baggage merged into their attributes.
   */
  emitMetric(record: MetricRecord): void {
    const baggageOpt = this.baggageFor(record.scope);
    this.appendEnvelope({
      signal: 'metric',
      metric: baggageOpt.none
        ? record
        : {
            ...record,
            dataPoints: record.dataPoints.map(point => ({
              ...point,
              attributes: {
                ...baggageOpt.safeValue(),
                ...point.attributes,
              },
            })),
          },
    });
  }

  getMeter(name: string, version?: string): Meter {
    return metrics.getMeter(name, version);
  }

  // ----------------------------------------------------- sessions/groups

  pluginStart(pluginId: string): void {
    this.beginSession(pluginId, 'session');
  }

  pluginRestart(pluginId: string): void {
    this.beginSession(pluginId, 'session (restarted)');
  }

  pluginEnd(pluginId: string): void {
    for (const group of this.registry.endAll(pluginId)) {
      this.appendGroupEvent('group_end', group);
    }
  }

  startGroup(pluginId: string, name: string): string {
    const group = this.registry.startGroup(pluginId, name);
    this.appendGroupEvent('group_start', group);
    return group.id;
  }

  endGroup(pluginId: string, groupId?: string): StatusResult<StatusError> {
    const ended = this.registry.endGroup(pluginId, groupId);
    if (ended.err) return ended;
    for (const group of ended.safeUnwrap()) {
      this.appendGroupEvent('group_end', group);
    }
    return Ok();
  }

  getLogger(pluginId: string): BugLogger {
    const logAt = (level: LogLevel) => (message: string, data?: unknown) =>
      this.log(pluginId, level, message, data);
    return {
      critical: logAt('critical'),
      error: logAt('error'),
      warn: logAt('warn'),
      info: logAt('info'),
      verbose: logAt('verbose'),
      debug: logAt('debug'),
      silly: logAt('silly'),
      start: () => this.pluginStart(pluginId),
      restart: () => this.pluginRestart(pluginId),
      end: () => this.pluginEnd(pluginId),
      startGroup: name => this.startGroup(pluginId, name),
      endGroup: groupId => this.endGroup(pluginId, groupId),
    };
  }

  getGroups(): LogGroup[] {
    return this.registry.allGroups();
  }

  async getRecordsForGroup(
    groupId: string,
  ): Promise<Result<TelemetryEnvelope[], StatusError>> {
    const collected = await this.collectGroupTelemetry(groupId);
    if (collected.err) return collected;
    const {logs, spans, metrics: metricRecords} = collected.safeUnwrap();
    return Ok([
      ...logs.map(log => ({signal: 'log' as const, log})),
      ...spans.map(span => ({signal: 'span' as const, span})),
      ...metricRecords.map(metric => ({signal: 'metric' as const, metric})),
    ]);
  }

  /**
   * Every stored record in [startTs, endTs] across all plugins/signals.
   * Flushes buffers first so the read is complete.
   */
  async getRecords(
    startTs: number,
    endTs: number,
  ): Promise<Result<ReadTelemetry, StatusError>> {
    const flushed = await this.store.flush();
    if (flushed.err) return flushed;
    return Ok(await this.store.readRecordsBetween(startTs, endTs));
  }

  // ------------------------------------------------------ flush/prune/report

  async flush(): Promise<StatusResult<StatusError>> {
    const stored = await this.store.flush();
    const forwarded = await this.forwarder.flush();
    if (stored.err) return stored;
    return forwarded;
  }

  prune(retentionDays: number) {
    return this.store.pruneOldFiles(retentionDays, this.clock.now());
  }

  /**
   * Compose a bug report from the user's description and the chosen group's
   * debug info (or, with no group, everything from the last hour).
   */
  async buildBugReport(
    description: string,
    groupId: string | null,
  ): Promise<Result<BugReport, StatusError>> {
    const createdTs = this.clock.now();
    const id = `${createdTs.toString(36)}-${(this.reportCounter++).toString(36)}`;
    if (groupId === null) {
      const flushed = await this.store.flush();
      if (flushed.err) return flushed;
      const read = await this.store.readRecordsBetween(
        createdTs - NO_GROUP_REPORT_WINDOW_MS,
        createdTs,
      );
      return Ok({
        id,
        createdTs,
        description,
        group: null,
        ...splitBySignal(read.records),
        malformedLines: read.malformedLines,
        unreadableFiles: read.unreadableFiles,
      });
    }
    const collected = await this.collectGroupTelemetry(groupId);
    if (collected.err) return collected;
    const {
      group,
      logs,
      spans,
      metrics: metricRecords,
      ...diag
    } = collected.safeUnwrap();
    return Ok({
      id,
      createdTs,
      description,
      group,
      logs,
      spans,
      metrics: metricRecords,
      ...diag,
    });
  }

  /** Write a bug report into the reports folder; returns the file path. */
  async saveBugReport(report: BugReport): Promise<Result<string, StatusError>> {
    const path =
      `${this.options.logFolderPath}/reports/` +
      `bug-report-${dayKeyForTs(report.createdTs)}-${report.id}.json`;
    // Records were re-read from NDJSON so the report is JSON-clean, but keep
    // the no-throw rule airtight anyway.
    const json = WrapToResult(
      () => JSON.stringify(report, null, 2),
      /*textForUnknown=*/ 'Failed to serialize bug report',
    );
    if (json.err) return json;
    const written = await FileUtil.writeToFile(
      this.app,
      path,
      new TextEncoder().encode(json.safeUnwrap()),
      FileSystemType.OBSIDIAN,
    );
    if (written.err) return written;
    return Ok(path);
  }

  // -------------------------------------------------------------- private

  private beginSession(pluginId: string, name: string): void {
    const {started, endedGroups} = this.registry.startSession(pluginId, name);
    for (const group of endedGroups) {
      this.appendGroupEvent('group_end', group);
    }
    this.appendGroupEvent('group_start', started);
  }

  /**
   * A group's telemetry: its own (and sub-groups') log records, plus every
   * span and metric collected during the group's time window — spans and
   * metrics have no group affiliation, so the window IS the association.
   */
  private async collectGroupTelemetry(groupId: string): Promise<
    Result<
      {
        group: LogGroup;
        logs: LogRecord[];
        spans: SpanRecord[];
        metrics: MetricRecord[];
        malformedLines: number;
        unreadableFiles: string[];
      },
      StatusError
    >
  > {
    const groupOpt = this.registry.getGroup(groupId);
    if (!groupOpt.some) {
      return Err(NotFoundError(`Unknown group "${groupId}"`));
    }
    const group = groupOpt.safeValue();
    const flushed = await this.store.flush();
    if (flushed.err) return flushed;
    const read = await this.store.readRecordsBetween(
      group.startTs,
      group.endTs ?? this.clock.now(),
    );
    const {logs, spans, metrics: metricRecords} = splitBySignal(read.records);
    return Ok({
      group,
      logs: logs.filter(
        log => log.groupPath.includes(groupId) || log.group?.id === groupId,
      ),
      spans,
      metrics: metricRecords,
      malformedLines: read.malformedLines,
      unreadableFiles: read.unreadableFiles,
    });
  }

  private appendEnvelope(envelope: TelemetryEnvelope): void {
    this.store.append(envelope);
    this.forwarder.enqueue(envelope);
    if (this.store.pendingCount() >= this.maxBufferedEntries) {
      // Fire-and-forget early flush; the emit APIs must stay synchronous.
      void this.store.flush().then(result => {
        if (result.err && this.onFlushError !== null) {
          this.onFlushError(result.val);
        }
      });
    }
  }

  private appendGroupEvent(
    kind: 'group_start' | 'group_end',
    group: LogGroup,
  ): void {
    const verb = kind === 'group_start' ? 'started' : 'ended';
    this.appendEnvelope({
      signal: 'log',
      log: {
        ts: this.clock.now(),
        pluginId: group.pluginId,
        level: 'event',
        severityNumber: LEVEL_SEVERITY_NUMBER['event'],
        message: `Group ${verb}: ${group.name}`,
        // Ancestry (not the live stack) so end-events of already-popped
        // nested groups still carry their full chain.
        groupPath: this.registry.ancestry(group),
        group: {
          kind,
          id: group.id,
          name: group.name,
          parentId: group.parentId,
        },
      },
    });
  }
}

function splitBySignal(records: TelemetryEnvelope[]): {
  logs: LogRecord[];
  spans: SpanRecord[];
  metrics: MetricRecord[];
} {
  const logs: LogRecord[] = [];
  const spans: SpanRecord[] = [];
  const metricRecords: MetricRecord[] = [];
  for (const record of records) {
    switch (record.signal) {
      case 'log':
        logs.push(record.log);
        break;
      case 'span':
        spans.push(record.span);
        break;
      case 'metric':
        metricRecords.push(record.metric);
        break;
    }
  }
  return {logs, spans, metrics: metricRecords};
}
