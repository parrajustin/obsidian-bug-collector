import {z} from 'zod';
import {Err, Ok, Result} from 'standard-ts-lib/src/result';
import {
  InvalidArgumentError,
  StatusError,
} from 'standard-ts-lib/src/status_error';
import {WrapToResult} from 'standard-ts-lib/src/wrap_to_result';
import {LOG_LEVELS} from './levels';

/**
 * The stored telemetry data model: one NDJSON line per record, enveloped by
 * signal (log | span | metric). Shapes stay close to the OTLP data model
 * (hex ids, unix-nano string timestamps) so records convert 1:1 for
 * forwarding to an OTel collector and read naturally in bug reports.
 */

// -- timestamp helpers (no BigInt: unix nanos exceed 2^53, so nano values
// are decimal STRINGS built by integer string math, as OTLP JSON requires).

/** Milliseconds since epoch -> unix-nano decimal string. */
export function msToNanoString(ms: number): string {
  const whole = Math.floor(ms);
  if (whole <= 0) return '0';
  return `${whole}000000`;
}

/** OTel HrTime ([seconds, nanos]) -> unix-nano decimal string. */
export function hrTimeToNanoString(hrTime: [number, number]): string {
  const [seconds, nanos] = hrTime;
  const wholeNanos = Math.floor(nanos);
  if (seconds <= 0) return String(wholeNanos);
  return `${Math.floor(seconds)}${String(wholeNanos).padStart(9, '0')}`;
}

/** Unix-nano decimal string -> milliseconds since epoch (approximate). */
export function nanoStringToMs(nanos: string): number {
  if (nanos.length <= 6) return 0;
  return Number(nanos.slice(0, -6));
}

const attributesSchema = z.record(z.unknown());
export type RecordAttributes = z.infer<typeof attributesSchema>;

/** Registered plugin context stamped onto records (see api.BaggageEntries). */
const baggageSchema = z.record(z.union([z.string(), z.number(), z.boolean()]));

/** A group lifecycle marker embedded in an 'event' log record. */
const groupEventSchema = z.object({
  kind: z.enum(['group_start', 'group_end']),
  id: z.string(),
  name: z.string(),
  parentId: z.string().nullable(),
});
export type GroupEvent = z.infer<typeof groupEventSchema>;

/**
 * One log record (winston-style level + OTel severity number, correlated to
 * the active span and the active debug-group chain when present).
 */
export const logRecordSchema = z.object({
  ts: z.number(),
  pluginId: z.string(),
  level: z.enum([...LOG_LEVELS, 'event']),
  severityNumber: z.number(),
  message: z.string(),
  data: z.unknown().optional(),
  /** The emitting plugin's registered baggage at emit time. */
  baggage: baggageSchema.optional(),
  groupPath: z.array(z.string()),
  group: groupEventSchema.optional(),
  traceId: z.string().optional(),
  spanId: z.string().optional(),
});
export type LogRecord = z.infer<typeof logRecordSchema>;

const spanStatusSchema = z.object({
  code: z.number(),
  message: z.string().optional(),
});

const spanEventSchema = z.object({
  name: z.string(),
  timeUnixNano: z.string(),
  attributes: attributesSchema.optional(),
});

/** One finished span, in an OTLP-adjacent shape. */
export const spanRecordSchema = z.object({
  /** End time in ms — decides which day file the span lands in. */
  ts: z.number(),
  /** InstrumentationScope name (the tracer name). */
  scope: z.string(),
  traceId: z.string(),
  spanId: z.string(),
  parentSpanId: z.string().optional(),
  name: z.string(),
  /** OTel API SpanKind (0=internal .. 4=consumer). */
  kind: z.number(),
  startTimeUnixNano: z.string(),
  endTimeUnixNano: z.string(),
  attributes: attributesSchema,
  status: spanStatusSchema,
  events: z.array(spanEventSchema),
});
export type SpanRecord = z.infer<typeof spanRecordSchema>;

const dataPointSchema = z.object({
  attributes: attributesSchema,
  startTimeUnixNano: z.string(),
  timeUnixNano: z.string(),
  /** Sum/gauge value. */
  value: z.number().optional(),
  /** Histogram statistics. */
  count: z.number().optional(),
  sum: z.number().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  bucketCounts: z.array(z.number()).optional(),
  explicitBounds: z.array(z.number()).optional(),
});
export type MetricDataPoint = z.infer<typeof dataPointSchema>;

/** One exported metric collection (all data points of one instrument). */
export const metricRecordSchema = z.object({
  /** Collection time in ms — decides the day file. */
  ts: z.number(),
  /** InstrumentationScope name (the meter name). */
  scope: z.string(),
  name: z.string(),
  description: z.string().optional(),
  unit: z.string().optional(),
  type: z.enum(['sum', 'gauge', 'histogram']),
  temporality: z.enum(['cumulative', 'delta']),
  isMonotonic: z.boolean().optional(),
  dataPoints: z.array(dataPointSchema),
});
export type MetricRecord = z.infer<typeof metricRecordSchema>;

export const telemetryEnvelopeSchema = z.discriminatedUnion('signal', [
  z.object({signal: z.literal('log'), log: logRecordSchema}),
  z.object({signal: z.literal('span'), span: spanRecordSchema}),
  z.object({signal: z.literal('metric'), metric: metricRecordSchema}),
]);
export type TelemetryEnvelope = z.infer<typeof telemetryEnvelopeSchema>;

/** The timestamp that places an envelope into a day file. */
export function envelopeTs(envelope: TelemetryEnvelope): number {
  switch (envelope.signal) {
    case 'log':
      return envelope.log.ts;
    case 'span':
      return envelope.span.ts;
    case 'metric':
      return envelope.metric.ts;
  }
}

/**
 * Serialize an envelope to its NDJSON line. Never fails: when caller-supplied
 * log `data` is unserializable (circular refs, BigInt, …) it is replaced with
 * its string form so the record itself is never lost.
 */
export function serializeEnvelope(envelope: TelemetryEnvelope): string {
  const direct = WrapToResult(
    () => JSON.stringify(envelope),
    /*textForUnknown=*/ 'Failed to serialize telemetry record',
  );
  if (direct.ok) return direct.safeUnwrap();
  if (envelope.signal === 'log') {
    return JSON.stringify({
      ...envelope,
      log: {...envelope.log, data: String(envelope.log.data)},
    });
  }
  // Span/metric records are built from JSON-clean SDK data; this fallback
  // only guards attribute values smuggled in by callers.
  return JSON.stringify({signal: envelope.signal});
}

/** Parse one NDJSON line back into a validated envelope. */
export function parseEnvelopeLine(
  line: string,
): Result<TelemetryEnvelope, StatusError> {
  const json = WrapToResult(
    () => JSON.parse(line) as unknown,
    /*textForUnknown=*/ 'Failed to parse telemetry line',
  );
  if (json.err) return json;
  const parsed = telemetryEnvelopeSchema.safeParse(json.safeUnwrap());
  if (!parsed.success) {
    return Err(
      InvalidArgumentError(
        `Malformed telemetry record: ${parsed.error.message}`,
      ),
    );
  }
  return Ok(parsed.data);
}

export interface ParsedTelemetryFile {
  records: TelemetryEnvelope[];
  /**
   * Lines that failed to parse. A partially written / corrupted line (e.g. a
   * crash mid-flush) only costs that line, never the file — that is the
   * failure-tolerance contract of the NDJSON format.
   */
  malformedLines: number;
}

/** Parse a whole telemetry file's content, skipping blank/corrupt lines. */
export function parseTelemetryFileContent(
  content: string,
): ParsedTelemetryFile {
  const records: TelemetryEnvelope[] = [];
  let malformedLines = 0;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const parsed = parseEnvelopeLine(trimmed);
    if (parsed.ok) {
      records.push(parsed.safeUnwrap());
    } else {
      malformedLines++;
    }
  }
  return {records, malformedLines};
}
