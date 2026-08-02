import type {Meter, Tracer} from '@opentelemetry/api';
import {None, Optional, Some, WrapOptional} from 'standard-ts-lib/src/optional';
import {Result, StatusResult} from 'standard-ts-lib/src/result';
import {StatusError} from 'standard-ts-lib/src/status_error';
import {LogGroup} from './group_registry';
import {LogLevel} from './telemetry/levels';
import {TelemetryEnvelope} from './telemetry/records';
import type {ReadTelemetry} from './telemetry_store';
import type {Logger} from './telemetry/winston/logger';

export const BUG_COLLECTOR_API_VERSION = 3;

/**
 * Context entries attached to every record a plugin emits (the OTel baggage
 * idea, applied at the collector: baggage is NOT auto-copied to telemetry by
 * OTel itself, so the collector stamps it — logs carry it in a dedicated
 * `baggage` field, spans and metrics get it merged into their attributes).
 */
export type BaggageEntries = Record<string, string | number | boolean>;

/** Required identity + optional context for `register()`. */
export interface PluginTelemetryConfig {
  /** The registering plugin's id — becomes scope/pluginId on every record. */
  pluginId: string;
  /** The registering plugin's version — baggage `plugin.version`. */
  pluginVersion: string;
  /** Additional context stamped on every record (env, runId, vault, …). */
  baggage?: BaggageEntries;
}

export interface CreateLoggerOptions {
  /** Also mirror entries to the devtools console. */
  console?: boolean;
  /** Minimum level (winston semantics). Default: everything. */
  level?: LogLevel;
  /** Meta merged into every entry (in addition to the registered baggage). */
  defaultMeta?: Record<string, string | number | boolean>;
}

/**
 * Level methods bound to the registered plugin. The thin handle behind
 * `PluginTelemetryApi.getLogger()`; for logform formats, thresholds and
 * console mirroring use `createLogger` instead.
 */
export interface BugLogger {
  critical(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  verbose(message: string, data?: unknown): void;
  debug(message: string, data?: unknown): void;
  silly(message: string, data?: unknown): void;
  /** Call from onload: opens this run's root session group. */
  start(): void;
  /** Like start, but labels the session as a restart. */
  restart(): void;
  /** Call from onunload: closes every group this plugin still has open. */
  end(): void;
  /**
   * Open a nested group (e.g. one sync cycle inside a sync plugin's
   * session). Returns the group id to pass to endGroup.
   */
  startGroup(name: string): string;
  /** End a group (default: the innermost one). */
  endGroup(groupId?: string): StatusResult<StatusError>;
}

/**
 * THE telemetry API. `register()` builds one of these from the required
 * identity/context, and everything else happens through it: it is the
 * factory for the plugin's three signal APIs — loggers, tracer, meter —
 * plus session/group controls and read access to the stored telemetry.
 * Because every path runs through this stateful handle, the plugin id,
 * plugin version and any custom baggage are shared across metrics, traces
 * and logs automatically.
 */
export interface PluginTelemetryApi {
  readonly pluginId: string;
  readonly pluginVersion: string;

  // ------------------------------------------------------------- baggage

  /** The full baggage: `plugin.id`, `plugin.version` + custom entries. */
  getBaggage(): BaggageEntries;
  /**
   * Merge additional baggage entries (stateful — applies to every record
   * emitted OR exported from now on; `plugin.id`/`plugin.version` cannot be
   * overridden).
   */
  setBaggage(entries: BaggageEntries): void;

  // ---------------------------------------------------------------- logs

  /** Full winston-style logger wired into the collector. */
  createLogger(options?: CreateLoggerOptions): Logger;
  /** Thin level-method handle (also carries session/group controls). */
  getLogger(): BugLogger;
  /** One-off log without building a logger. */
  log(level: LogLevel, message: string, data?: unknown): void;

  // -------------------------------------------------------------- traces

  /**
   * Tracer scoped to this plugin (name = pluginId, version =
   * pluginVersion) from the globally registered provider. Finished spans
   * are stamped with the CURRENT baggage when they reach the collector.
   */
  getTracer(): Tracer;

  // ------------------------------------------------------------- metrics

  /** Meter scoped to this plugin; data points are baggage-stamped. */
  getMeter(): Meter;

  // ---------------------------------------------------- sessions/groups

  /** Call from onload: opens this run's root session group. */
  start(): void;
  /** Like start, but labels the session as a restart. */
  restart(): void;
  /** Call from onunload: closes every group this plugin still has open. */
  end(): void;
  startGroup(name: string): string;
  endGroup(groupId?: string): StatusResult<StatusError>;

  // -------------------------------------------------------------- storage

  /** Active groups first, then recently ended ones (ALL plugins). */
  getGroups(): LogGroup[];
  /**
   * Stored records for a group: its logs (and sub-group logs) plus every
   * span and metric collected during the group's time window.
   */
  getRecordsForGroup(
    groupId: string,
  ): Promise<Result<TelemetryEnvelope[], StatusError>>;
  /**
   * Every stored record in [startTs, endTs] (all plugins, all signals) —
   * flushes buffers first so the read is complete. Best-effort on damaged
   * files (see ReadTelemetry).
   */
  getRecords(
    startTs: number,
    endTs: number,
  ): Promise<Result<ReadTelemetry, StatusError>>;
  /** Force-write buffered records to disk (and forward) now. */
  flush(): Promise<StatusResult<StatusError>>;
}

/**
 * The global bug-collector API, exposed as `window.bugCollector` (and as the
 * `collector` field of the plugin instance at
 * `app.plugins.plugins['bug-collector']`).
 *
 * Deliberately minimal: it is ONLY the registration entry point. A plugin
 * uploads its identity (id + version) and any additional context (baggage)
 * once, and the returned {@link PluginTelemetryApi} carries the entire
 * telemetry surface — that is what guarantees every log, span and metric is
 * attributable to a known plugin/version with its context attached.
 *
 * (Traces/metrics from plain `@opentelemetry/api` users — e.g. the
 * standard-obsidian-lib Result decorators — still flow in through the
 * GLOBAL OTel providers this plugin registers; registering adds the
 * identity/baggage stamping and the rest of the API.)
 *
 * The collector behind it is the STORAGE for all three signals:
 * day-partitioned local files with 14-day retention, queryable through the
 * handle, bundled into bug reports, and optionally forwarded to an OTel
 * collector (OTLP/HTTP JSON).
 */
export interface BugCollectorApi {
  readonly apiVersion: number;

  /**
   * Build the stateful telemetry handle for a plugin. pluginId and
   * pluginVersion are REQUIRED; baggage is stamped on every record.
   * Re-registering the same pluginId updates its version/baggage and
   * returns a fresh handle bound to the same state.
   */
  register(config: PluginTelemetryConfig): PluginTelemetryApi;
}

/**
 * Delegate host interface for registration.
 */
export interface CollectorRegisterHost {
  register(config: PluginTelemetryConfig): PluginTelemetryApi;
}

/**
 * Concrete implementation of the global BugCollectorApi.
 * Instantiated by BugCollectorPlugin and attached to `window.bugCollector`.
 */
export class BugCollectorApiImpl implements BugCollectorApi {
  readonly apiVersion = BUG_COLLECTOR_API_VERSION;

  constructor(private readonly host: CollectorRegisterHost) {}

  register(config: PluginTelemetryConfig): PluginTelemetryApi {
    return this.host.register(config);
  }
}

/**
 * Helper function to safely retrieve `window.bugCollector` wrapped in an `Optional`.
 */
export function getBugCollectorApi(): Optional<BugCollectorApi> {
  return typeof window !== 'undefined'
    ? WrapOptional(window.bugCollector)
    : None;
}

/**
 * Helper function for other Obsidian plugins to register telemetry in a single call.
 */
export function registerPluginTelemetry(
  config: PluginTelemetryConfig,
): Optional<PluginTelemetryApi> {
  const api = getBugCollectorApi();
  if (api.none) return None;
  return Some(api.safeValue().register(config));
}

declare global {
  interface Window {
    bugCollector?: BugCollectorApi;
  }
}
