/**
 * MeterProvider factory: periodic-exporting readers over the given
 * exporters (normally the CollectorMetricExporter into this plugin's
 * store/forwarder). Mirrors tracing/tracer.ts for metrics.
 */

import {metrics} from '@opentelemetry/api';
import {resourceFromAttributes} from '@opentelemetry/resources';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from '@opentelemetry/sdk-metrics';

export interface MeterPipelineOptions {
  serviceName: string;
  serviceVersion?: string;
  resourceAttributes?: Record<string, string | number | boolean>;
  exporters: PushMetricExporter[];
  /** Collect/export interval (spec default: 60000ms). */
  exportIntervalMillis?: number;
  /** Publish as the global meter provider (for other plugins). */
  registerGlobal?: boolean;
}

export function CreateMeterProvider(
  options: MeterPipelineOptions,
): MeterProvider {
  const provider = new MeterProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: options.serviceName,
      ...(options.serviceVersion === undefined
        ? {}
        : {[ATTR_SERVICE_VERSION]: options.serviceVersion}),
      ...options.resourceAttributes,
    }),
    readers: options.exporters.map(
      exporter =>
        new PeriodicExportingMetricReader({
          exporter,
          exportIntervalMillis: options.exportIntervalMillis ?? 60_000,
        }),
    ),
  });
  if (options.registerGlobal === true) {
    metrics.setGlobalMeterProvider(provider);
  }
  return provider;
}
