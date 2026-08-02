/**
 * Convert stored telemetry records to OTLP/HTTP JSON payloads
 * (https://opentelemetry.io/docs/specs/otlp/): lowerCamelCase field names,
 * trace/span ids as hex strings, 64-bit integers as decimal strings, enums
 * as integers.
 */

import {LogRecord, MetricRecord, SpanRecord, msToNanoString} from '../records';
import {severityText} from '../levels';

type JsonObject = Record<string, unknown>;

interface AnyValue {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: string;
  doubleValue?: number;
  arrayValue?: {values: AnyValue[]};
}

interface KeyValue {
  key: string;
  value: AnyValue;
}

export function toAnyValue(value: unknown): AnyValue {
  if (typeof value === 'string') return {stringValue: value};
  if (typeof value === 'boolean') return {boolValue: value};
  if (typeof value === 'number') {
    return Number.isInteger(value)
      ? {intValue: String(value)}
      : {doubleValue: value};
  }
  if (Array.isArray(value)) {
    return {arrayValue: {values: value.map(toAnyValue)}};
  }
  // Objects and anything exotic flatten to their JSON/string form.
  return {stringValue: stringifyUnknown(value)};
}

function stringifyUnknown(value: unknown): string {
  if (value !== null && typeof value === 'object') {
    // A cycle-safe stringify: circular references and BigInts are the only
    // things JSON.stringify chokes on, and the replacer neutralizes both.
    const seen = new Set<object>();
    return JSON.stringify(value, (_key, val: unknown) => {
      if (typeof val === 'object' && val !== null) {
        if (seen.has(val)) return '[circular]';
        seen.add(val);
      }
      if (typeof val === 'bigint') return String(val);
      return val;
    });
  }
  return String(value);
}

export function toKeyValues(
  attributes: Record<string, unknown> | undefined,
): KeyValue[] {
  if (attributes === undefined) return [];
  return Object.entries(attributes).map(([key, value]) => ({
    key,
    value: toAnyValue(value),
  }));
}

function resourceJson(resourceAttributes: Record<string, unknown>): JsonObject {
  return {attributes: toKeyValues(resourceAttributes)};
}

function groupByScope<T extends {scope?: string; pluginId?: string}>(
  records: T[],
  scopeOf: (record: T) => string,
): Map<string, T[]> {
  const byScope = new Map<string, T[]>();
  for (const record of records) {
    const scope = scopeOf(record);
    const list = byScope.get(scope) ?? [];
    list.push(record);
    byScope.set(scope, list);
  }
  return byScope;
}

/** Logs -> {resourceLogs: [...]} for POST /v1/logs. */
export function logsToOtlp(
  records: LogRecord[],
  resourceAttributes: Record<string, unknown>,
): JsonObject {
  const byScope = groupByScope(records, record => record.pluginId);
  return {
    resourceLogs: [
      {
        resource: resourceJson(resourceAttributes),
        scopeLogs: [...byScope.entries()].map(([scope, logs]) => ({
          scope: {name: scope},
          logRecords: logs.map(log => ({
            timeUnixNano: msToNanoString(log.ts),
            observedTimeUnixNano: msToNanoString(log.ts),
            severityNumber: log.severityNumber,
            severityText: severityText(log.level),
            body: {stringValue: log.message},
            attributes: [
              ...toKeyValues(
                log.data === undefined
                  ? undefined
                  : (log.data as Record<string, unknown>),
              ),
              ...toKeyValues(log.baggage),
              ...(log.groupPath.length > 0
                ? [
                    {
                      key: 'bugcollector.group_path',
                      value: toAnyValue(log.groupPath),
                    },
                  ]
                : []),
            ],
            ...(log.traceId === undefined ? {} : {traceId: log.traceId}),
            ...(log.spanId === undefined ? {} : {spanId: log.spanId}),
          })),
        })),
      },
    ],
  };
}

/** Spans -> {resourceSpans: [...]} for POST /v1/traces. */
export function spansToOtlp(
  records: SpanRecord[],
  resourceAttributes: Record<string, unknown>,
): JsonObject {
  const byScope = groupByScope(records, record => record.scope ?? '');
  return {
    resourceSpans: [
      {
        resource: resourceJson(resourceAttributes),
        scopeSpans: [...byScope.entries()].map(([scope, spans]) => ({
          scope: {name: scope},
          spans: spans.map(span => ({
            traceId: span.traceId,
            spanId: span.spanId,
            ...(span.parentSpanId === undefined
              ? {}
              : {parentSpanId: span.parentSpanId}),
            name: span.name,
            // OTLP kind = API SpanKind + 1 (0 is UNSPECIFIED in OTLP).
            kind: span.kind + 1,
            startTimeUnixNano: span.startTimeUnixNano,
            endTimeUnixNano: span.endTimeUnixNano,
            attributes: toKeyValues(span.attributes),
            events: span.events.map(event => ({
              name: event.name,
              timeUnixNano: event.timeUnixNano,
              attributes: toKeyValues(event.attributes),
            })),
            status: span.status,
          })),
        })),
      },
    ],
  };
}

const TEMPORALITY_CODE = {delta: 1, cumulative: 2} as const;

/** Metrics -> {resourceMetrics: [...]} for POST /v1/metrics. */
export function metricsToOtlp(
  records: MetricRecord[],
  resourceAttributes: Record<string, unknown>,
): JsonObject {
  const byScope = groupByScope(records, record => record.scope ?? '');
  return {
    resourceMetrics: [
      {
        resource: resourceJson(resourceAttributes),
        scopeMetrics: [...byScope.entries()].map(([scope, metrics]) => ({
          scope: {name: scope},
          metrics: metrics.map(metricToOtlp),
        })),
      },
    ],
  };
}

function numberPointToOtlp(point: MetricRecord['dataPoints'][number]) {
  return {
    attributes: toKeyValues(point.attributes),
    startTimeUnixNano: point.startTimeUnixNano,
    timeUnixNano: point.timeUnixNano,
    asDouble: point.value ?? 0,
  };
}

function metricToOtlp(metric: MetricRecord): JsonObject {
  const base: JsonObject = {
    name: metric.name,
    ...(metric.description === undefined
      ? {}
      : {description: metric.description}),
    ...(metric.unit === undefined ? {} : {unit: metric.unit}),
  };
  const temporality = TEMPORALITY_CODE[metric.temporality];
  if (metric.type === 'gauge') {
    return {
      ...base,
      gauge: {dataPoints: metric.dataPoints.map(numberPointToOtlp)},
    };
  }
  if (metric.type === 'sum') {
    return {
      ...base,
      sum: {
        dataPoints: metric.dataPoints.map(numberPointToOtlp),
        aggregationTemporality: temporality,
        isMonotonic: metric.isMonotonic ?? false,
      },
    };
  }
  return {
    ...base,
    histogram: {
      dataPoints: metric.dataPoints.map(point => ({
        attributes: toKeyValues(point.attributes),
        startTimeUnixNano: point.startTimeUnixNano,
        timeUnixNano: point.timeUnixNano,
        // uint64/fixed64 fields are decimal strings in OTLP JSON.
        count: String(point.count ?? 0),
        ...(point.sum === undefined ? {} : {sum: point.sum}),
        ...(point.min === undefined ? {} : {min: point.min}),
        ...(point.max === undefined ? {} : {max: point.max}),
        bucketCounts: (point.bucketCounts ?? []).map(String),
        explicitBounds: point.explicitBounds ?? [],
      })),
      aggregationTemporality: temporality,
    },
  };
}
