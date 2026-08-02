/**
 * PushMetricExporter that feeds collected metrics into this plugin's
 * collector core. Sum/gauge/histogram points convert to OTLP-adjacent
 * MetricRecords; exponential histograms are not produced by our default
 * aggregations and are skipped if ever encountered.
 */

import type {ExportResult} from '@opentelemetry/core';
import {ExportResultCode} from '@opentelemetry/core';
import {
  AggregationTemporality,
  DataPointType,
  type DataPoint,
  type Histogram,
  type MetricData,
  type PushMetricExporter,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import {
  MetricDataPoint,
  MetricRecord,
  hrTimeToNanoString,
  nanoStringToMs,
} from '../records';

export interface MetricSink {
  emitMetric(record: MetricRecord): void;
}

export function metricDataToRecord(
  scope: string,
  metric: MetricData,
): MetricRecord | null {
  const temporality =
    metric.aggregationTemporality === AggregationTemporality.DELTA
      ? ('delta' as const)
      : ('cumulative' as const);
  const base = {
    scope,
    name: metric.descriptor.name,
    ...(metric.descriptor.description === ''
      ? {}
      : {description: metric.descriptor.description}),
    ...(metric.descriptor.unit === '' ? {} : {unit: metric.descriptor.unit}),
    temporality,
  };
  switch (metric.dataPointType) {
    case DataPointType.SUM: {
      const dataPoints = metric.dataPoints.map(numberDataPoint);
      return {
        ...base,
        ts: latestTs(dataPoints),
        type: 'sum',
        isMonotonic: metric.isMonotonic,
        dataPoints,
      };
    }
    case DataPointType.GAUGE: {
      const dataPoints = metric.dataPoints.map(numberDataPoint);
      return {...base, ts: latestTs(dataPoints), type: 'gauge', dataPoints};
    }
    case DataPointType.HISTOGRAM: {
      const dataPoints = metric.dataPoints.map(histogramDataPoint);
      return {
        ...base,
        ts: latestTs(dataPoints),
        type: 'histogram',
        dataPoints,
      };
    }
    default:
      // Exponential histograms are never produced by our aggregations.
      return null;
  }
}

function numberDataPoint(point: DataPoint<number>): MetricDataPoint {
  return {
    attributes: {...point.attributes},
    startTimeUnixNano: hrTimeToNanoString(point.startTime),
    timeUnixNano: hrTimeToNanoString(point.endTime),
    value: point.value,
  };
}

function histogramDataPoint(point: DataPoint<Histogram>): MetricDataPoint {
  return {
    attributes: {...point.attributes},
    startTimeUnixNano: hrTimeToNanoString(point.startTime),
    timeUnixNano: hrTimeToNanoString(point.endTime),
    count: point.value.count,
    ...(point.value.sum === undefined ? {} : {sum: point.value.sum}),
    ...(point.value.min === undefined ? {} : {min: point.value.min}),
    ...(point.value.max === undefined ? {} : {max: point.value.max}),
    bucketCounts: [...point.value.buckets.counts],
    explicitBounds: [...point.value.buckets.boundaries],
  };
}

function latestTs(dataPoints: MetricDataPoint[]): number {
  let latest = 0;
  for (const point of dataPoints) {
    latest = Math.max(latest, nanoStringToMs(point.timeUnixNano));
  }
  return latest;
}

export class CollectorMetricExporter implements PushMetricExporter {
  constructor(private readonly sink: MetricSink) {}

  export(
    metrics: ResourceMetrics,
    resultCallback: (result: ExportResult) => void,
  ): void {
    for (const scopeMetrics of metrics.scopeMetrics) {
      for (const metric of scopeMetrics.metrics) {
        const record = metricDataToRecord(scopeMetrics.scope.name, metric);
        if (record !== null && record.dataPoints.length > 0) {
          this.sink.emitMetric(record);
        }
      }
    }
    resultCallback({code: ExportResultCode.SUCCESS});
  }

  selectAggregationTemporality(): AggregationTemporality {
    // OTLP default preference.
    return AggregationTemporality.CUMULATIVE;
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
