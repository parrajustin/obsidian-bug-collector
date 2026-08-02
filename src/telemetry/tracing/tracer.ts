/**
 * TracerProvider factory, ported from obsidian-drive-sync's tracer.ts but
 * generic: no hardcoded service constants or Tempo exporter — spans flow
 * through the given exporters (normally the CollectorSpanExporter into this
 * plugin's store/forwarder). `register()` publishes the provider through the
 * global OpenTelemetry API so every plugin that bundles @opentelemetry/api
 * (including the standard-obsidian-lib Result decorators) is routed here.
 */

import {resourceFromAttributes} from '@opentelemetry/resources';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import type {SpanExporter} from '@opentelemetry/sdk-trace-base';
import {BatchSpanProcessor} from '@opentelemetry/sdk-trace-base';
import {WebTracerProvider} from '@opentelemetry/sdk-trace-web';

export interface TracerPipelineOptions {
  serviceName: string;
  serviceVersion?: string;
  /** Extra resource attributes (environment, vault id, …). */
  resourceAttributes?: Record<string, string | number | boolean>;
  exporters: SpanExporter[];
  /** BatchSpanProcessor schedule delay (spec default: 5000ms). */
  scheduledDelayMillis?: number;
  /** BatchSpanProcessor queue bound (spec default: 2048). */
  maxQueueSize?: number;
  /**
   * Register the provider + context manager on the global OpenTelemetry
   * API (what makes tracing available to OTHER plugins). Leave false in
   * tests to avoid cross-test global state.
   */
  registerGlobal?: boolean;
}

export function CreateTracerProvider(
  options: TracerPipelineOptions,
): WebTracerProvider {
  const provider = new WebTracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: options.serviceName,
      ...(options.serviceVersion === undefined
        ? {}
        : {[ATTR_SERVICE_VERSION]: options.serviceVersion}),
      ...options.resourceAttributes,
    }),
    spanProcessors: options.exporters.map(
      exporter =>
        new BatchSpanProcessor(exporter, {
          maxQueueSize: options.maxQueueSize ?? 2048,
          scheduledDelayMillis: options.scheduledDelayMillis ?? 5000,
        }),
    ),
  });
  if (options.registerGlobal === true) {
    // Installs the global tracer provider, the browser StackContextManager
    // (sync-only context propagation — no zone.js), and the W3C propagator.
    provider.register();
  }
  return provider;
}
