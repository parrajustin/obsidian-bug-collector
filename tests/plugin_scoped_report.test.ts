import {App} from 'obsidian';
import {FakeClock} from 'standard-ts-lib/src/clock';
import {BugCollector, scopeToPlugin} from '../src/collector';
import {installFakeVault, FakeVault} from './fake_vault';
import {makeMetricRecord, makeSpanRecord} from './records.test';

const FOLDER = 'bug-collector';
const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);

describe('scopeToPlugin', () => {
  it('keeps only the requested plugin across all three signals', () => {
    const scoped = scopeToPlugin(
      {
        logs: [
          {
            ts: T0,
            pluginId: 'hanzi-practice',
            level: 'info',
            severityNumber: 9,
            message: 'mine',
            groupPath: [],
          },
          {
            ts: T0,
            pluginId: 'drive-sync',
            level: 'info',
            severityNumber: 9,
            message: 'theirs',
            groupPath: [],
          },
        ],
        spans: [
          makeSpanRecord({scope: 'hanzi-practice', name: 'mine'}),
          makeSpanRecord({scope: 'drive-sync', name: 'theirs'}),
        ],
        metrics: [
          makeMetricRecord({scope: 'hanzi-practice', name: 'mine'}),
          makeMetricRecord({scope: 'drive-sync', name: 'theirs'}),
        ],
      },
      'hanzi-practice',
    );
    expect(scoped.logs.map(l => l.message)).toEqual(['mine']);
    expect(scoped.spans.map(s => s.name)).toEqual(['mine']);
    expect(scoped.metrics.map(m => m.name)).toEqual(['mine']);
  });

  it('rescues data points baggage-stamped for us under a shared scope', () => {
    const shared = makeMetricRecord({
      scope: 'shared-scope',
      name: 'shared.metric',
      dataPoints: [
        {
          attributes: {'plugin.id': 'hanzi-practice', kind: 'ours'},
          startTimeUnixNano: '0',
          timeUnixNano: '0',
          value: 1,
        },
        {
          attributes: {'plugin.id': 'drive-sync', kind: 'theirs'},
          startTimeUnixNano: '0',
          timeUnixNano: '0',
          value: 2,
        },
      ],
    });
    const scoped = scopeToPlugin(
      {logs: [], spans: [], metrics: [shared]},
      'hanzi-practice',
    );
    expect(scoped.metrics).toHaveLength(1);
    expect(scoped.metrics[0]!.dataPoints).toHaveLength(1);
    expect(scoped.metrics[0]!.dataPoints[0]!.attributes['kind']).toBe('ours');
  });

  it('drops a metric with no matching data points at all', () => {
    const scoped = scopeToPlugin(
      {logs: [], spans: [], metrics: [makeMetricRecord({scope: 'other'})]},
      'hanzi-practice',
    );
    expect(scoped.metrics).toEqual([]);
  });
});

describe('plugin-scoped bug reports', () => {
  let app: App;
  let vault: FakeVault;
  let clock: FakeClock;
  let collector: BugCollector;

  beforeEach(() => {
    app = new App();
    vault = installFakeVault(app);
    clock = new FakeClock(T0);
    collector = new BugCollector(app, {logFolderPath: FOLDER}, clock);
  });

  it('lists every registered plugin with its version', () => {
    collector.register({pluginId: 'drive-sync', pluginVersion: '3.0.0'});
    collector.register({pluginId: 'hanzi-practice', pluginVersion: '3.5.0'});
    expect(collector.getRegisteredPlugins()).toEqual([
      {pluginId: 'drive-sync', pluginVersion: '3.0.0'},
      {pluginId: 'hanzi-practice', pluginVersion: '3.5.0'},
    ]);
  });

  it('a group report no longer carries another plugin spans/metrics', async () => {
    const hanzi = collector.register({
      pluginId: 'hanzi-practice',
      pluginVersion: '3.5.0',
    });
    collector.register({pluginId: 'drive-sync', pluginVersion: '3.0.0'});
    hanzi.start();
    const groupId = hanzi.startGroup('practice');
    hanzi.getLogger().info('mine');

    // Both plugins emit telemetry during the same window.
    collector.emitSpan(
      makeSpanRecord({ts: clock.now(), scope: 'hanzi-practice', name: 'mine'}),
    );
    collector.emitSpan(
      makeSpanRecord({ts: clock.now(), scope: 'drive-sync', name: 'theirs'}),
    );
    collector.emitMetric(
      makeMetricRecord({
        ts: clock.now(),
        scope: 'hanzi-practice',
        name: 'mine',
      }),
    );
    collector.emitMetric(
      makeMetricRecord({ts: clock.now(), scope: 'drive-sync', name: 'theirs'}),
    );

    const report = await collector.buildBugReport('bug', groupId);
    expect(report.ok).toBe(true);
    const built = report.unwrapOr(null)!;
    expect(built.plugin).toBe('hanzi-practice');
    expect(built.spans.map(s => s.name)).toEqual(['mine']);
    expect(built.metrics.map(m => m.name)).toEqual(['mine']);
    expect(built.logs.every(log => log.pluginId === 'hanzi-practice')).toBe(
      true,
    );
  });

  it('builds an "everything from this plugin" report with no group', async () => {
    collector.register({pluginId: 'hanzi-practice', pluginVersion: '3.5.0'});
    collector.log('hanzi-practice', 'info', 'mine');
    collector.log('drive-sync', 'info', 'theirs');
    collector.emitSpan(makeSpanRecord({ts: clock.now(), scope: 'drive-sync'}));

    const report = await collector.buildBugReport(
      'everything please',
      null,
      'hanzi-practice',
    );
    const built = report.unwrapOr(null)!;
    expect(built.plugin).toBe('hanzi-practice');
    // The registration event is itself a hanzi-practice log, so it belongs
    // in the report; drive-sync's line must not.
    expect(built.logs.map(l => l.message)).toEqual([
      'Plugin registered: hanzi-practice@3.5.0',
      'mine',
    ]);
    expect(built.spans).toEqual([]);
  });

  it('keeps the all-plugins catch-all when no plugin is given', async () => {
    collector.log('hanzi-practice', 'info', 'mine');
    collector.log('drive-sync', 'info', 'theirs');
    const report = await collector.buildBugReport('everything', null);
    const built = report.unwrapOr(null)!;
    expect(built.plugin).toBeNull();
    expect(built.logs.map(l => l.message).sort()).toEqual(['mine', 'theirs']);
  });

  it('saves the report as a tar.gz named with the time and a hash', async () => {
    collector.log('p', 'warn', 'careful');
    const report = await collector.buildBugReport('desc', null);
    const saved = await collector.saveBugReport(report.unwrapOr(null)!, [
      {label: 'before', png: new Uint8Array([1, 2, 3]), capturedTs: T0},
    ]);
    expect(saved.ok).toBe(true);
    const bundle = saved.unwrapOr(null)!;
    expect(bundle.fileName).toMatch(
      /^bug-report-20260115T120000Z-[0-9a-f]{12}\.tar\.gz$/,
    );
    expect(bundle.path).toBe(`${FOLDER}/reports/${bundle.fileName}`);
    expect(bundle.sizeBytes).toBeGreaterThan(0);
    // The archive really landed in the vault.
    expect(vault.files.has(bundle.path)).toBe(true);
  });
});
