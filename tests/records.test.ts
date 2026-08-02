import {
  LogRecord,
  MetricRecord,
  SpanRecord,
  TelemetryEnvelope,
  envelopeTs,
  hrTimeToNanoString,
  msToNanoString,
  nanoStringToMs,
  parseEnvelopeLine,
  parseTelemetryFileContent,
  serializeEnvelope,
} from '../src/telemetry/records';

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);

export function makeLogRecord(overrides: Partial<LogRecord> = {}): LogRecord {
  return {
    ts: T0,
    pluginId: 'test-plugin',
    level: 'info',
    severityNumber: 9,
    message: 'hello',
    groupPath: ['test-plugin:0:abc'],
    ...overrides,
  };
}

export function makeSpanRecord(
  overrides: Partial<SpanRecord> = {},
): SpanRecord {
  return {
    ts: T0,
    scope: 'test-plugin',
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    name: 'DoWork',
    kind: 0,
    startTimeUnixNano: msToNanoString(T0 - 50),
    endTimeUnixNano: msToNanoString(T0),
    attributes: {step: 1},
    status: {code: 0},
    events: [],
    ...overrides,
  };
}

export function makeMetricRecord(
  overrides: Partial<MetricRecord> = {},
): MetricRecord {
  return {
    ts: T0,
    scope: 'test-plugin',
    name: 'sync.files',
    type: 'sum',
    temporality: 'cumulative',
    isMonotonic: true,
    dataPoints: [
      {
        attributes: {kind: 'upload'},
        startTimeUnixNano: msToNanoString(T0 - 1000),
        timeUnixNano: msToNanoString(T0),
        value: 3,
      },
    ],
    ...overrides,
  };
}

describe('nano timestamp helpers', () => {
  it('converts ms to unix-nano strings without precision loss', () => {
    expect(msToNanoString(T0)).toBe(`${T0}000000`);
    expect(msToNanoString(0)).toBe('0');
    expect(nanoStringToMs(msToNanoString(T0))).toBe(T0);
  });

  it('converts HrTime to unix-nano strings', () => {
    expect(hrTimeToNanoString([1234, 5])).toBe('1234000000005');
    expect(hrTimeToNanoString([0, 500])).toBe('500');
    expect(hrTimeToNanoString([1700000000, 123456789.9])).toBe(
      '1700000000123456789',
    );
  });
});

describe('envelope round-trips', () => {
  it('round-trips a log envelope', () => {
    const envelope: TelemetryEnvelope = {
      signal: 'log',
      log: makeLogRecord({
        data: {step: 3},
        traceId: 'a'.repeat(32),
        spanId: 'b'.repeat(16),
      }),
    };
    const parsed = parseEnvelopeLine(serializeEnvelope(envelope));
    expect(parsed.unwrapOr(null)).toEqual(envelope);
    expect(envelopeTs(envelope)).toBe(T0);
  });

  it('round-trips a span envelope', () => {
    const envelope: TelemetryEnvelope = {
      signal: 'span',
      span: makeSpanRecord({
        parentSpanId: 'c'.repeat(16),
        events: [{name: 'retry', timeUnixNano: msToNanoString(T0 - 20)}],
        status: {code: 2, message: 'boom'},
      }),
    };
    const parsed = parseEnvelopeLine(serializeEnvelope(envelope));
    expect(parsed.unwrapOr(null)).toEqual(envelope);
    expect(envelopeTs(envelope)).toBe(T0);
  });

  it('round-trips a metric envelope', () => {
    const envelope: TelemetryEnvelope = {
      signal: 'metric',
      metric: makeMetricRecord(),
    };
    const parsed = parseEnvelopeLine(serializeEnvelope(envelope));
    expect(parsed.unwrapOr(null)).toEqual(envelope);
    expect(envelopeTs(envelope)).toBe(T0);
  });

  it('serializes circular log data by stringifying it instead of losing the record', () => {
    const circular: Record<string, unknown> = {name: 'loop'};
    circular['self'] = circular;
    const line = serializeEnvelope({
      signal: 'log',
      log: makeLogRecord({data: circular}),
    });
    const parsed = parseEnvelopeLine(line);
    expect(parsed.ok).toBe(true);
    const envelope = parsed.unwrapOr(null)!;
    expect(envelope.signal).toBe('log');
    if (envelope.signal === 'log') {
      expect(typeof envelope.log.data).toBe('string');
    }
  });

  it('rejects non-JSON lines and JSON that is not an envelope', () => {
    expect(parseEnvelopeLine('not json').err).toBe(true);
    expect(parseEnvelopeLine('{"signal": "log"}').err).toBe(true);
    expect(parseEnvelopeLine('{"foo": 1}').err).toBe(true);
  });
});

describe('parseTelemetryFileContent', () => {
  it('parses every valid line and counts corrupt ones', () => {
    const good1 = serializeEnvelope({signal: 'log', log: makeLogRecord()});
    const good2 = serializeEnvelope({signal: 'span', span: makeSpanRecord()});
    const content = `${good1}\n{"trunca\n\n${good2}\n`;
    const parsed = parseTelemetryFileContent(content);
    expect(parsed.records.map(record => record.signal)).toEqual([
      'log',
      'span',
    ]);
    expect(parsed.malformedLines).toBe(1);
  });

  it('handles an empty file', () => {
    expect(parseTelemetryFileContent('')).toEqual({
      records: [],
      malformedLines: 0,
    });
  });
});
