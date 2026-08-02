/**
 * SpanExporter that feeds finished spans into this plugin's collector core
 * (which stores them locally and forwards them to an OTel collector when
 * configured). This is the local-first replacement for drive-sync's direct
 * OTLPTraceExporter-to-Tempo pipeline.
 */

import type {ExportResult} from '@opentelemetry/core';
import {ExportResultCode} from '@opentelemetry/core';
import type {ReadableSpan, SpanExporter} from '@opentelemetry/sdk-trace-base';
import {SpanRecord, hrTimeToNanoString, nanoStringToMs} from '../records';

export interface SpanSink {
  emitSpan(record: SpanRecord): void;
}

export function readableSpanToRecord(span: ReadableSpan): SpanRecord {
  const spanContext = span.spanContext();
  const endTimeUnixNano = hrTimeToNanoString(span.endTime);
  return {
    ts: nanoStringToMs(endTimeUnixNano),
    scope: span.instrumentationScope.name,
    traceId: spanContext.traceId,
    spanId: spanContext.spanId,
    ...(span.parentSpanContext === undefined
      ? {}
      : {parentSpanId: span.parentSpanContext.spanId}),
    name: span.name,
    kind: span.kind,
    startTimeUnixNano: hrTimeToNanoString(span.startTime),
    endTimeUnixNano,
    attributes: {...span.attributes},
    status: {
      code: span.status.code,
      ...(span.status.message === undefined
        ? {}
        : {message: span.status.message}),
    },
    events: span.events.map(event => ({
      name: event.name,
      timeUnixNano: hrTimeToNanoString(event.time),
      ...(event.attributes === undefined
        ? {}
        : {attributes: {...event.attributes}}),
    })),
  };
}

export class CollectorSpanExporter implements SpanExporter {
  constructor(private readonly sink: SpanSink) {}

  export(
    spans: ReadableSpan[],
    resultCallback: (result: ExportResult) => void,
  ): void {
    for (const span of spans) {
      this.sink.emitSpan(readableSpanToRecord(span));
    }
    resultCallback({code: ExportResultCode.SUCCESS});
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}
