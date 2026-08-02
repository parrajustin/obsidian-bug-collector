/**
 * @Span decorator + StartActiveSpan, ported from obsidian-drive-sync's
 * tracing module — made generic: instead of a module-const TRACER bound to a
 * hardcoded provider, the tracer is resolved lazily through the global
 * OpenTelemetry API. When this plugin's provider is registered (main.ts),
 * every plugin bundling @opentelemetry/api routes here automatically; with
 * no provider registered the API returns a no-op tracer and decorated
 * methods run unchanged.
 */

import {context, ROOT_CONTEXT, trace} from '@opentelemetry/api';
import type {
  SpanOptions as OTELSpanOptions,
  Span as OTELSpan,
  Tracer,
} from '@opentelemetry/api';

/** Scope name spans created by these helpers are attributed to. */
export const DEFAULT_TRACER_SCOPE = 'obsidian-bug-collector';

let tracerScope = DEFAULT_TRACER_SCOPE;

/** Override the scope name used by @Span/StartActiveSpan (per plugin). */
export function SetTracerScope(scope: string): void {
  tracerScope = scope;
}

function getTracer(): Tracer {
  return trace.getTracer(tracerScope);
}

export interface SpanOptions extends OTELSpanOptions {
  /**
   * If true, the span will be a root span, even if there is a parent span.
   * Useful for message handlers.
   */
  newContext?: boolean;
}

/**
 * Starts an active span: `fn` runs with the span set as the active context
 * (sync-only propagation — browser context does not survive `await`, so
 * nest child spans inside the synchronous extent or pass spans explicitly).
 */
export function StartActiveSpan<T>(
  name: string,
  fn: (parentSpan: OTELSpan) => T,
  options?: SpanOptions,
): T {
  const tracer = getTracer();
  const parentContext = context.active();
  const currentSpan = tracer.startSpan(
    name,
    options,
    options?.newContext === true ? ROOT_CONTEXT : context.active(),
  );

  return context.with(
    trace.setSpan(parentContext, currentSpan),
    fn,
    undefined,
    currentSpan,
  );
}

/**
 * Decorator to start a span around a method. The span name is
 * ClassName::methodName when no name is provided. Promise-returning methods
 * end their span when the promise settles.
 * @example
 * ```typescript
 *  class MyClass {
 *    @Span()
 *    myMethod() {
 *      // do something
 *    }
 *  }
 * ```
 */
export function Span(options?: SpanOptions): MethodDecorator;
export function Span(name?: string, options?: SpanOptions): MethodDecorator;
export function Span(
  nameOrOptions?: string | SpanOptions,
  options?: SpanOptions,
): MethodDecorator {
  return (
    _target: unknown,
    _propertyKey: string | symbol,
    descriptor: PropertyDescriptor,
  ) => {
    const name = typeof nameOrOptions === 'string' ? nameOrOptions : undefined;

    if (typeof nameOrOptions === 'object') {
      options = nameOrOptions;
    }

    let spanName = name ?? String(_propertyKey);
    if (name === undefined) {
      // On a STATIC method the decorator target IS the constructor, so the
      // class name is target.name; reading target.constructor.name there
      // would yield the useless "Function". On an instance method the target
      // is the prototype and the name lives on its constructor.
      const className =
        typeof _target === 'function'
          ? ((_target as {name?: string}).name ?? '')
          : ((_target as {constructor?: {name?: string}} | undefined)
              ?.constructor?.name ?? '');
      if (className !== '') {
        spanName = className + '::' + spanName;
      }
    }

    const originalMethod = descriptor.value;

    descriptor.value = function (...args: unknown[]) {
      return StartActiveSpan(
        spanName,
        span => {
          let result: unknown;
          try {
            result = originalMethod.apply(this, args);
            if (result instanceof Promise) {
              return result.finally(() => {
                span.end();
              });
            }

            return result;
          } finally {
            if (!(result instanceof Promise)) {
              span.end();
            }
          }
        },
        options ?? {},
      );
    };

    return descriptor;
  };
}
