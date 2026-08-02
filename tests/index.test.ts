import * as BugCollectorLib from '../src/index';

describe('src/index re-exports', () => {
  it('exports all expected classes, constants and functions', () => {
    expect(BugCollectorLib.BUG_COLLECTOR_API_VERSION).toBe(3);
    expect(BugCollectorLib.BugCollector).toBeDefined();
    expect(BugCollectorLib.PluginTelemetry).toBeDefined();
    expect(BugCollectorLib.GroupRegistry).toBeDefined();
    expect(BugCollectorLib.LEVEL_SEVERITY_NUMBER).toBeDefined();
    expect(BugCollectorLib.DEFAULT_TRACER_SCOPE).toBe('obsidian-bug-collector');
    expect(typeof BugCollectorLib.SetTracerScope).toBe('function');
    expect(typeof BugCollectorLib.Span).toBe('function');
    expect(typeof BugCollectorLib.StartActiveSpan).toBe('function');
    expect(typeof BugCollectorLib.dayKeyForTs).toBe('function');
  });
});
