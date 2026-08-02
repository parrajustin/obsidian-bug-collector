/**
 * Queues telemetry records and POSTs them to an OTel collector's OTLP/HTTP
 * JSON endpoints (/v1/logs, /v1/traces, /v1/metrics) via Obsidian's
 * requestUrl (CORS-free, mobile-safe). Disabled while no endpoint is
 * configured; failed batches stay queued (bounded) and retry on the next
 * flush.
 */

import {requestUrl} from 'obsidian';
import {Err, Ok, StatusResult} from 'standard-ts-lib/src/result';
import {StatusError, UnavailableError} from 'standard-ts-lib/src/status_error';
import {WrapPromise} from 'standard-ts-lib/src/wrap_promise';
import {WrapToResult} from 'standard-ts-lib/src/wrap_to_result';
import {TelemetryEnvelope} from '../records';
import {logsToOtlp, metricsToOtlp, spansToOtlp} from './convert';

export interface OtlpTarget {
  /** Collector base URL, e.g. http://localhost:4318 — '' disables. */
  endpoint: string;
  headers?: Record<string, string>;
}

/** Per-signal queue bound (mirrors the batch-processor spec default). */
const MAX_QUEUE = 2048;

export class OtlpForwarder {
  private logs: TelemetryEnvelope[] = [];
  private spans: TelemetryEnvelope[] = [];
  private metrics: TelemetryEnvelope[] = [];

  constructor(
    private readonly getTarget: () => OtlpTarget | null,
    private readonly resourceAttributes: Record<string, unknown>,
  ) {}

  /** Queue a record for forwarding. No-op while forwarding is disabled. */
  enqueue(envelope: TelemetryEnvelope): void {
    if (this.getTarget() === null) return;
    const queue = this.queueFor(envelope.signal);
    queue.push(envelope);
    if (queue.length > MAX_QUEUE) queue.shift();
  }

  pendingCount(): number {
    return this.logs.length + this.spans.length + this.metrics.length;
  }

  /**
   * POST every queued batch to its OTLP endpoint. On failure the batch
   * stays queued (bounded) for the next flush; the first error is returned.
   */
  async flush(): Promise<StatusResult<StatusError>> {
    const target = this.getTarget();
    if (target === null) return Ok();
    let firstError: StatusError | null = null;

    const sends: Array<{
      queue: TelemetryEnvelope[];
      path: string;
      build: (records: TelemetryEnvelope[]) => unknown;
    }> = [
      {
        queue: this.logs,
        path: '/v1/logs',
        build: records =>
          logsToOtlp(
            records.flatMap(r => (r.signal === 'log' ? [r.log] : [])),
            this.resourceAttributes,
          ),
      },
      {
        queue: this.spans,
        path: '/v1/traces',
        build: records =>
          spansToOtlp(
            records.flatMap(r => (r.signal === 'span' ? [r.span] : [])),
            this.resourceAttributes,
          ),
      },
      {
        queue: this.metrics,
        path: '/v1/metrics',
        build: records =>
          metricsToOtlp(
            records.flatMap(r => (r.signal === 'metric' ? [r.metric] : [])),
            this.resourceAttributes,
          ),
      },
    ];

    for (const send of sends) {
      if (send.queue.length === 0) continue;
      const batch = [...send.queue];
      const posted = await this.post(target, send.path, send.build(batch));
      if (posted.err) {
        if (firstError === null) firstError = posted.val;
        continue;
      }
      // Only drop what we sent; entries enqueued mid-flight stay.
      send.queue.splice(0, batch.length);
    }

    return firstError === null ? Ok() : Err(firstError);
  }

  private queueFor(signal: TelemetryEnvelope['signal']): TelemetryEnvelope[] {
    switch (signal) {
      case 'log':
        return this.logs;
      case 'span':
        return this.spans;
      case 'metric':
        return this.metrics;
    }
  }

  private async post(
    target: OtlpTarget,
    path: string,
    payload: unknown,
  ): Promise<StatusResult<StatusError>> {
    const body = WrapToResult(
      () => JSON.stringify(payload),
      /*textForUnknown=*/ 'Failed to serialize OTLP payload',
    );
    if (body.err) return body;
    const endpoint = target.endpoint.replace(/\/+$/, '');
    const url = `${endpoint}${path}`;
    const response = await WrapPromise(
      requestUrl({
        url,
        method: 'POST',
        contentType: 'application/json',
        body: body.safeUnwrap(),
        headers: target.headers,
        throw: false,
      }),
      /*textForUnknown=*/ `Failed to POST OTLP payload to "${url}"`,
    );
    if (response.err) return response;
    const status = response.safeUnwrap().status;
    if (status < 200 || status >= 300) {
      return Err(UnavailableError(`OTLP export failed with HTTP ${status}`));
    }
    return Ok();
  }
}
