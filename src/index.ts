export {
  BUG_COLLECTOR_API_VERSION,
  BugCollectorApiImpl,
  getBugCollectorApi,
  registerPluginTelemetry,
  type BaggageEntries,
  type BugCollectorApi,
  type BugLogger,
  type CollectorRegisterHost,
  type CreateLoggerOptions,
  type PluginTelemetryApi,
  type PluginTelemetryConfig,
} from './api';
export {
  BugCollector,
  type BugCollectorOptions,
  type BugReport,
} from './collector';
export {PluginTelemetry, type RegistrationState} from './plugin_telemetry';
export {GroupRegistry, type LogGroup} from './group_registry';
export {LEVEL_SEVERITY_NUMBER, type LogLevel} from './telemetry/levels';
export {
  DEFAULT_TRACER_SCOPE,
  SetTracerScope,
  Span,
  StartActiveSpan,
  type SpanOptions,
} from './telemetry/tracing/span.decorator';
export {
  type LogRecord,
  type MetricRecord,
  type SpanRecord,
  type TelemetryEnvelope,
} from './telemetry/records';
export {type ReadTelemetry, dayKeyForTs} from './telemetry_store';
