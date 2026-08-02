import {requestUrl} from 'obsidian';
import {
  logsToOtlp,
  metricsToOtlp,
  spansToOtlp,
} from '../src/telemetry/otlp/convert';
import {OtlpForwarder} from '../src/telemetry/otlp/forwarder';
import {msToNanoString} from '../src/telemetry/records';
import {makeLogRecord, makeMetricRecord, makeSpanRecord} from './records.test';

const RESOURCE = {'service.name': 'test-vault'};
const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);

describe('OTLP JSON conversion', () => {
  it('converts log records (severity, body, correlation, group path)', () => {
    const payload = logsToOtlp(
      [
        makeLogRecord({
          level: 'error',
          severityNumber: 17,
          data: {code: 500},
          traceId: 'a'.repeat(32),
          spanId: 'b'.repeat(16),
        }),
      ],
      RESOURCE,
    ) as any;

    const resourceLogs = payload.resourceLogs[0];
    expect(resourceLogs.resource.attributes).toEqual([
      {key: 'service.name', value: {stringValue: 'test-vault'}},
    ]);
    const scopeLogs = resourceLogs.scopeLogs[0];
    expect(scopeLogs.scope.name).toBe('test-plugin');
    const logRecord = scopeLogs.logRecords[0];
    expect(logRecord.timeUnixNano).toBe(msToNanoString(T0));
    expect(logRecord.severityNumber).toBe(17);
    expect(logRecord.severityText).toBe('ERROR');
    expect(logRecord.body).toEqual({stringValue: 'hello'});
    expect(logRecord.traceId).toBe('a'.repeat(32));
    expect(logRecord.spanId).toBe('b'.repeat(16));
    expect(logRecord.attributes).toEqual(
      expect.arrayContaining([
        {key: 'code', value: {intValue: '500'}},
        {
          key: 'bugcollector.group_path',
          value: {arrayValue: {values: [{stringValue: 'test-plugin:0:abc'}]}},
        },
      ]),
    );
  });

  it('converts span records (kind offset, hex ids, events, status)', () => {
    const payload = spansToOtlp(
      [
        makeSpanRecord({
          kind: 0,
          parentSpanId: 'c'.repeat(16),
          status: {code: 2, message: 'boom'},
          events: [
            {
              name: 'retry',
              timeUnixNano: msToNanoString(T0),
              attributes: {attempt: 2},
            },
          ],
        }),
      ],
      RESOURCE,
    ) as any;

    const span = payload.resourceSpans[0].scopeSpans[0].spans[0];
    // OTLP kind 1 = INTERNAL (API kind 0 + 1).
    expect(span.kind).toBe(1);
    expect(span.traceId).toBe('a'.repeat(32));
    expect(span.parentSpanId).toBe('c'.repeat(16));
    expect(span.status).toEqual({code: 2, message: 'boom'});
    expect(span.events[0].name).toBe('retry');
    expect(span.attributes).toEqual([{key: 'step', value: {intValue: '1'}}]);
  });

  it('converts metric records (temporality codes, uint64 strings)', () => {
    const payload = metricsToOtlp(
      [
        makeMetricRecord(),
        makeMetricRecord({
          name: 'sync.duration',
          type: 'histogram',
          isMonotonic: undefined,
          dataPoints: [
            {
              attributes: {},
              startTimeUnixNano: msToNanoString(T0 - 1000),
              timeUnixNano: msToNanoString(T0),
              count: 2,
              sum: 187,
              min: 7,
              max: 180,
              bucketCounts: [1, 1],
              explicitBounds: [100],
            },
          ],
        }),
        makeMetricRecord({name: 'sync.depth', type: 'gauge'}),
      ],
      RESOURCE,
    ) as any;

    const metrics = payload.resourceMetrics[0].scopeMetrics[0].metrics;
    const sum = metrics.find((m: any) => m.name === 'sync.files');
    expect(sum.sum.aggregationTemporality).toBe(2); // CUMULATIVE
    expect(sum.sum.isMonotonic).toBe(true);
    expect(sum.sum.dataPoints[0].asDouble).toBe(3);

    const histogram = metrics.find((m: any) => m.name === 'sync.duration');
    expect(histogram.histogram.dataPoints[0].count).toBe('2');
    expect(histogram.histogram.dataPoints[0].bucketCounts).toEqual(['1', '1']);
    expect(histogram.histogram.dataPoints[0].explicitBounds).toEqual([100]);

    const gauge = metrics.find((m: any) => m.name === 'sync.depth');
    expect(gauge.gauge.dataPoints[0].asDouble).toBe(3);
  });
});

describe('OtlpForwarder', () => {
  it('does nothing while no endpoint is configured', async () => {
    const forwarder = new OtlpForwarder(() => null, RESOURCE);
    forwarder.enqueue({signal: 'log', log: makeLogRecord()});
    expect(forwarder.pendingCount()).toBe(0);
    expect((await forwarder.flush()).ok).toBe(true);
    expect(requestUrl).not.toHaveBeenCalled();
  });

  it('POSTs each signal to its own endpoint and clears the queues', async () => {
    (requestUrl as jest.Mock).mockResolvedValue({status: 200});
    const forwarder = new OtlpForwarder(
      () => ({endpoint: 'http://localhost:4318/', headers: {'X-Auth': 'k'}}),
      RESOURCE,
    );
    forwarder.enqueue({signal: 'log', log: makeLogRecord()});
    forwarder.enqueue({signal: 'span', span: makeSpanRecord()});
    forwarder.enqueue({signal: 'metric', metric: makeMetricRecord()});
    expect(forwarder.pendingCount()).toBe(3);

    expect((await forwarder.flush()).ok).toBe(true);
    expect(forwarder.pendingCount()).toBe(0);

    const urls = (requestUrl as jest.Mock).mock.calls.map(call => call[0].url);
    expect(urls.sort()).toEqual([
      'http://localhost:4318/v1/logs',
      'http://localhost:4318/v1/metrics',
      'http://localhost:4318/v1/traces',
    ]);
    const logCall = (requestUrl as jest.Mock).mock.calls.find(
      call => call[0].url === 'http://localhost:4318/v1/logs',
    )![0];
    expect(logCall.headers).toEqual({'X-Auth': 'k'});
    expect(JSON.parse(logCall.body).resourceLogs).toHaveLength(1);
  });

  it('keeps failed batches queued for the next flush', async () => {
    (requestUrl as jest.Mock).mockResolvedValue({status: 503});
    const forwarder = new OtlpForwarder(
      () => ({endpoint: 'http://localhost:4318'}),
      RESOURCE,
    );
    forwarder.enqueue({signal: 'log', log: makeLogRecord()});

    expect((await forwarder.flush()).err).toBe(true);
    expect(forwarder.pendingCount()).toBe(1);

    (requestUrl as jest.Mock).mockResolvedValue({status: 200});
    expect((await forwarder.flush()).ok).toBe(true);
    expect(forwarder.pendingCount()).toBe(0);
  });
});
