import {SpanStatusCode, context, trace} from '@opentelemetry/api';
import {StackContextManager} from '@opentelemetry/sdk-trace-web';
import type {WebTracerProvider} from '@opentelemetry/sdk-trace-web';
import {CollectorSpanExporter} from '../src/telemetry/tracing/collector_span_exporter';
import {CreateTracerProvider} from '../src/telemetry/tracing/tracer';
import {Span, StartActiveSpan} from '../src/telemetry/tracing/span.decorator';
import {
  setAttributeOnActiveSpan,
  setAttributesOnActiveSpan,
} from '../src/telemetry/tracing/set_attributes_on_active_span';
import {SpanRecord} from '../src/telemetry/records';

describe('tracing pipeline', () => {
  let records: SpanRecord[];
  let provider: WebTracerProvider;

  beforeEach(() => {
    records = [];
    provider = CreateTracerProvider({
      serviceName: 'test-vault',
      serviceVersion: '1.2.3',
      exporters: [
        new CollectorSpanExporter({emitSpan: r => void records.push(r)}),
      ],
    });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new StackContextManager().enable());
  });

  afterEach(async () => {
    await provider.shutdown();
    trace.disable();
    context.disable();
  });

  it('exports finished spans as OTLP-adjacent records', async () => {
    const tracer = trace.getTracer('sync-plugin');
    const span = tracer.startSpan('upload');
    span.setAttribute('files', 12);
    span.setStatus({code: SpanStatusCode.ERROR, message: 'boom'});
    span.addEvent('retry', {attempt: 2});
    span.end();
    await provider.forceFlush();

    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record.scope).toBe('sync-plugin');
    expect(record.name).toBe('upload');
    expect(record.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(record.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(record.attributes['files']).toBe(12);
    expect(record.status).toEqual({code: 2, message: 'boom'});
    expect(record.events).toEqual([
      expect.objectContaining({name: 'retry', attributes: {attempt: 2}}),
    ]);
    expect(record.endTimeUnixNano.length).toBeGreaterThan(15);
    expect(record.ts).toBeGreaterThan(0);
    expect(record.parentSpanId).toBeUndefined();
  });

  it('StartActiveSpan nests children under the active span', async () => {
    StartActiveSpan('parent', parentSpan => {
      setAttributeOnActiveSpan('who', 'parent');
      StartActiveSpan('child', childSpan => {
        setAttributesOnActiveSpan({who: 'child', depth: 2});
        childSpan.end();
      });
      parentSpan.end();
    });
    await provider.forceFlush();

    const child = records.find(record => record.name === 'child')!;
    const parent = records.find(record => record.name === 'parent')!;
    expect(child.parentSpanId).toBe(parent.spanId);
    expect(child.traceId).toBe(parent.traceId);
    expect(child.attributes).toEqual({who: 'child', depth: 2});
    expect(parent.attributes['who']).toBe('parent');
  });

  it('newContext starts a fresh root trace', async () => {
    StartActiveSpan('outer', outerSpan => {
      StartActiveSpan(
        'detached',
        span => {
          span.end();
        },
        {newContext: true},
      );
      outerSpan.end();
    });
    await provider.forceFlush();

    const detached = records.find(record => record.name === 'detached')!;
    const outer = records.find(record => record.name === 'outer')!;
    expect(detached.parentSpanId).toBeUndefined();
    expect(detached.traceId).not.toBe(outer.traceId);
  });

  it('@Span wraps sync methods with a ClassName::method span', async () => {
    class Worker {
      @Span()
      doWork(): number {
        return 41 + 1;
      }
    }
    expect(new Worker().doWork()).toBe(42);
    await provider.forceFlush();
    expect(records.map(record => record.name)).toEqual(['Worker::doWork']);
  });

  it('@Span names STATIC method spans ClassName::method', async () => {
    class Worker {
      @Span()
      static doWork(): number {
        return 7;
      }
    }
    expect(Worker.doWork()).toBe(7);
    await provider.forceFlush();
    // Not "Function::doWork" — the decorator target of a static method is the
    // constructor itself.
    expect(records.map(record => record.name)).toEqual(['Worker::doWork']);
  });

  it('@Span ends the span when a returned promise settles', async () => {
    class Worker {
      @Span('async-work')
      async doWork(): Promise<string> {
        return Promise.resolve('done');
      }
    }
    await expect(new Worker().doWork()).resolves.toBe('done');
    await provider.forceFlush();
    expect(records.map(record => record.name)).toEqual(['async-work']);
  });
});
