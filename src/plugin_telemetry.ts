import {metrics, trace, type Meter, type Tracer} from '@opentelemetry/api';
import {Result, StatusResult} from 'standard-ts-lib/src/result';
import {StatusError} from 'standard-ts-lib/src/status_error';
import {
  BaggageEntries,
  BugLogger,
  CreateLoggerOptions,
  PluginTelemetryApi,
} from './api';
import type {LogGroup} from './group_registry';
import type {LogLevel} from './telemetry/levels';
import type {TelemetryEnvelope} from './telemetry/records';
import type {ReadTelemetry} from './telemetry_store';
import type {Logger} from './telemetry/winston/logger';

/** Baggage keys the collector owns; custom entries cannot override them. */
export const BAGGAGE_PLUGIN_ID = 'plugin.id';
export const BAGGAGE_PLUGIN_VERSION = 'plugin.version';

/**
 * The mutable per-plugin registration state the collector keeps (keyed by
 * pluginId). The PluginTelemetry handle and the collector's emit paths share
 * this object, so `setBaggage` immediately affects every signal.
 */
export interface RegistrationState {
  pluginVersion: string;
  baggage: BaggageEntries;
}

/**
 * What PluginTelemetry needs from the collector — a narrow interface so this
 * module never imports the collector (no dependency cycle).
 */
export interface TelemetryHost {
  createLogger(pluginId: string, options?: CreateLoggerOptions): Logger;
  getLogger(pluginId: string): BugLogger;
  log(pluginId: string, level: LogLevel, message: string, data?: unknown): void;
  pluginStart(pluginId: string): void;
  pluginRestart(pluginId: string): void;
  pluginEnd(pluginId: string): void;
  startGroup(pluginId: string, name: string): string;
  endGroup(pluginId: string, groupId?: string): StatusResult<StatusError>;
  getGroups(): LogGroup[];
  getRecordsForGroup(
    groupId: string,
  ): Promise<Result<TelemetryEnvelope[], StatusError>>;
  getRecords(
    startTs: number,
    endTs: number,
  ): Promise<Result<ReadTelemetry, StatusError>>;
  flush(): Promise<StatusResult<StatusError>>;
}

/** Compose the full baggage for a registration (identity + custom). */
export function fullBaggage(
  pluginId: string,
  state: RegistrationState,
): BaggageEntries {
  return {
    ...state.baggage,
    [BAGGAGE_PLUGIN_ID]: pluginId,
    [BAGGAGE_PLUGIN_VERSION]: state.pluginVersion,
  };
}

/**
 * The stateful telemetry handle built by `bugCollector.register()`: holds a
 * plugin's identity + baggage and acts as the factory for its loggers,
 * tracer and meter. See PluginTelemetryApi for the contract.
 */
export class PluginTelemetry implements PluginTelemetryApi {
  constructor(
    private readonly host: TelemetryHost,
    readonly pluginId: string,
    private readonly state: RegistrationState,
  ) {}

  get pluginVersion(): string {
    return this.state.pluginVersion;
  }

  getBaggage(): BaggageEntries {
    return fullBaggage(this.pluginId, this.state);
  }

  setBaggage(entries: BaggageEntries): void {
    // The identity keys are re-applied by fullBaggage, so a custom entry
    // under plugin.id/plugin.version can never win.
    Object.assign(this.state.baggage, entries);
  }

  createLogger(options?: CreateLoggerOptions): Logger {
    return this.host.createLogger(this.pluginId, options);
  }

  getLogger(): BugLogger {
    return this.host.getLogger(this.pluginId);
  }

  getTracer(): Tracer {
    return trace.getTracer(this.pluginId, this.state.pluginVersion);
  }

  getMeter(): Meter {
    return metrics.getMeter(this.pluginId, this.state.pluginVersion);
  }

  start(): void {
    this.host.pluginStart(this.pluginId);
  }

  restart(): void {
    this.host.pluginRestart(this.pluginId);
  }

  end(): void {
    this.host.pluginEnd(this.pluginId);
  }

  startGroup(name: string): string {
    return this.host.startGroup(this.pluginId, name);
  }

  endGroup(groupId?: string): StatusResult<StatusError> {
    return this.host.endGroup(this.pluginId, groupId);
  }

  log(level: LogLevel, message: string, data?: unknown): void {
    this.host.log(this.pluginId, level, message, data);
  }

  getGroups(): LogGroup[] {
    return this.host.getGroups();
  }

  getRecordsForGroup(
    groupId: string,
  ): Promise<Result<TelemetryEnvelope[], StatusError>> {
    return this.host.getRecordsForGroup(groupId);
  }

  getRecords(
    startTs: number,
    endTs: number,
  ): Promise<Result<ReadTelemetry, StatusError>> {
    return this.host.getRecords(startTs, endTs);
  }

  flush(): Promise<StatusResult<StatusError>> {
    return this.host.flush();
  }
}
