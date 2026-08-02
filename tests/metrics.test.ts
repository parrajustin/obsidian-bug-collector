import type {MeterProvider} from '@opentelemetry/sdk-metrics';
import {CollectorMetricExporter} from '../src/telemetry/metrics/collector_metric_exporter';
import {CreateMeterProvider} from '../src/telemetry/metrics/meter';
import {MetricRecord} from '../src/telemetry/records';

describe('metrics pipeline', () => {
  let records: MetricRecord[];
  let provider: MeterProvider;

  beforeEach(() => {
    records = [];
    provider = CreateMeterProvider({
      serviceName: 'test-vault',
      exporters: [
        new CollectorMetricExporter({emitMetric: r => void records.push(r)}),
      ],
      // Long interval: collections are driven by forceFlush in tests.
      exportIntervalMillis: 60 * 60 * 1000,
    });
  });

  afterEach(async () => {
    await provider.shutdown();
  });

  it('exports counters as cumulative monotonic sums', async () => {
    const meter = provider.getMeter('sync-plugin');
    const counter = meter.createCounter('sync.files', {
      description: 'Files synced',
      unit: 'files',
    });
    counter.add(3, {kind: 'upload'});
    counter.add(2, {kind: 'upload'});
    await provider.forceFlush();

    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record.scope).toBe('sync-plugin');
    expect(record.name).toBe('sync.files');
    expect(record.description).toBe('Files synced');
    expect(record.unit).toBe('files');
    expect(record.type).toBe('sum');
    expect(record.temporality).toBe('cumulative');
    expect(record.isMonotonic).toBe(true);
    expect(record.dataPoints).toHaveLength(1);
    expect(record.dataPoints[0]!.value).toBe(5);
    expect(record.dataPoints[0]!.attributes).toEqual({kind: 'upload'});
    expect(record.ts).toBeGreaterThan(0);
  });

  it('exports up-down counters as non-monotonic sums', async () => {
    const meter = provider.getMeter('sync-plugin');
    const upDown = meter.createUpDownCounter('sync.active');
    upDown.add(2);
    upDown.add(-1);
    await provider.forceFlush();

    const record = records.find(r => r.name === 'sync.active')!;
    expect(record.type).toBe('sum');
    expect(record.isMonotonic).toBe(false);
    expect(record.dataPoints[0]!.value).toBe(1);
  });

  it('exports gauges as last-value points', async () => {
    const meter = provider.getMeter('sync-plugin');
    const gauge = meter.createGauge('sync.queue_depth');
    gauge.record(7);
    gauge.record(4);
    await provider.forceFlush();

    const record = records.find(r => r.name === 'sync.queue_depth')!;
    expect(record.type).toBe('gauge');
    expect(record.dataPoints[0]!.value).toBe(4);
  });

  it('exports histograms with bucket statistics', async () => {
    const meter = provider.getMeter('sync-plugin');
    const histogram = meter.createHistogram('sync.duration', {unit: 'ms'});
    histogram.record(7);
    histogram.record(180);
    await provider.forceFlush();

    const record = records.find(r => r.name === 'sync.duration')!;
    expect(record.type).toBe('histogram');
    const point = record.dataPoints[0]!;
    expect(point.count).toBe(2);
    expect(point.sum).toBe(187);
    expect(point.min).toBe(7);
    expect(point.max).toBe(180);
    // Default explicit-bucket boundaries from the metrics SDK spec.
    expect(point.explicitBounds).toEqual([
      0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000,
    ]);
    expect(point.bucketCounts!.reduce((a, b) => a + b, 0)).toBe(2);
  });

  it('observable gauges are sampled at collection time', async () => {
    const meter = provider.getMeter('sync-plugin');
    let depth = 9;
    const observable = meter.createObservableGauge('sync.observed');
    observable.addCallback(result => {
      result.observe(depth);
    });
    await provider.forceFlush();
    depth = 11;
    await provider.forceFlush();

    const observed = records.filter(r => r.name === 'sync.observed');
    expect(observed).toHaveLength(2);
    expect(observed[0]!.dataPoints[0]!.value).toBe(9);
    expect(observed[1]!.dataPoints[0]!.value).toBe(11);
  });
});
