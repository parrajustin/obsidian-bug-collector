/**
 * The winston transport that feeds this plugin's collector core — the
 * generic replacement for drive-sync's LokiTransport. Every log entry
 * becomes an OTel-shaped LogRecord: winston level mapped to a
 * SeverityNumber, remaining meta kept as structured data, and the active
 * span's trace/span ids attached for correlation.
 */

import {trace} from '@opentelemetry/api';
import {LEVEL, MESSAGE} from 'triple-beam';
import type {
  ExtendedTransformableinfo,
  WritableStreamOptions,
} from './winston/transport';
import {TransportStream} from './winston/transport';
import {LOG_LEVELS, LogLevel} from './levels';

/** What the transport hands the collector core per log entry. */
export interface LogEmit {
  pluginId: string;
  level: LogLevel;
  message: string;
  data?: Record<string, unknown>;
  traceId?: string;
  spanId?: string;
}

export interface LogSink {
  emitLog(emit: LogEmit): void;
}

export interface CollectorTransportOptions extends WritableStreamOptions {
  /** The plugin this logger belongs to; becomes the record's pluginId. */
  pluginId: string;
  sink: LogSink;
}

/** Keys consumed by the pipeline itself — everything else is meta/data. */
const NON_META_KEYS = new Set(['level', 'message', 'timestamp']);

export class CollectorTransport extends TransportStream {
  private readonly pluginId: string;
  private readonly sink: LogSink;

  constructor(options: CollectorTransportOptions) {
    super(options);
    this.pluginId = options.pluginId;
    this.sink = options.sink;
  }

  public override log = (info: ExtendedTransformableinfo) => {
    const level = normalizeLevel(info[LEVEL] ?? info.level);
    const message =
      typeof info.message === 'string'
        ? info.message
        : String(info[MESSAGE] ?? '');

    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(info)) {
      if (!NON_META_KEYS.has(key)) data[key] = value;
    }

    const spanContext = trace.getActiveSpan()?.spanContext();
    this.sink.emitLog({
      pluginId: this.pluginId,
      level,
      message,
      ...(Object.keys(data).length > 0 ? {data} : {}),
      ...(spanContext === undefined
        ? {}
        : {traceId: spanContext.traceId, spanId: spanContext.spanId}),
    });
  };
}

function normalizeLevel(level: unknown): LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(String(level))
    ? (level as LogLevel)
    : 'info';
}
