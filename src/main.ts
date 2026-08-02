import {Plugin} from 'obsidian';
import {context, metrics, propagation, trace} from '@opentelemetry/api';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import type {MeterProvider} from '@opentelemetry/sdk-metrics';
import type {WebTracerProvider} from '@opentelemetry/sdk-trace-web';
import {RealTimeClock} from 'standard-ts-lib/src/clock';
import {BugCollector} from './collector';
import {BugReportModal} from './commands/bug_report_modal';
import {CaptureScreenshot} from './packaging/screenshot';
import {CreateTracerProvider} from './telemetry/tracing/tracer';
import {CollectorSpanExporter} from './telemetry/tracing/collector_span_exporter';
import {CreateMeterProvider} from './telemetry/metrics/meter';
import {CollectorMetricExporter} from './telemetry/metrics/collector_metric_exporter';
import {SetTracerScope} from './telemetry/tracing/span.decorator';
import {BugCollectorApi, BugCollectorApiImpl} from './api';
import {
  BugCollectorSettings,
  BugCollectorSettingTab,
  SETTINGS_SCHEMA,
} from './settings';

/** The collector's own plugin id, used for its self-logging. */
export const PLUGIN_ID = 'bug-collector';

/** service.name on forwarded telemetry; per-plugin ids live on the scope. */
export const SERVICE_NAME = 'obsidian-vault';

const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const METRICS_EXPORT_INTERVAL_MS = 60 * 1000;

export default class BugCollectorPlugin extends Plugin {
  settings!: BugCollectorSettings;
  collector!: BugCollector;
  api!: BugCollectorApi;
  private tracerProvider!: WebTracerProvider;
  private meterProvider!: MeterProvider;

  async onload() {
    await this.loadSettings();

    const resourceAttributes = {
      [ATTR_SERVICE_NAME]: SERVICE_NAME,
      [ATTR_SERVICE_VERSION]: this.manifest.version,
    };

    this.collector = new BugCollector(
      this.app,
      {
        logFolderPath: this.settings.logFolderPath,
        resourceAttributes,
        otlpTarget: () =>
          this.settings.otlpEndpoint === ''
            ? null
            : {endpoint: this.settings.otlpEndpoint},
      },
      new RealTimeClock(),
    );
    // Top-level surface for background flush failures: the console. A Notice
    // per failed background flush would spam the user.
    this.collector.onFlushError = error => {
      console.error(`[${PLUGIN_ID}] background flush failed`, error.toString());
    };

    // Register the GLOBAL OTel providers: any plugin bundling
    // @opentelemetry/api (spans via the @Span decorator, the
    // standard-obsidian-lib Result decorators, meters, …) routes into this
    // collector from here on.
    this.tracerProvider = CreateTracerProvider({
      serviceName: SERVICE_NAME,
      serviceVersion: this.manifest.version,
      exporters: [new CollectorSpanExporter(this.collector)],
      registerGlobal: true,
    });
    this.meterProvider = CreateMeterProvider({
      serviceName: SERVICE_NAME,
      serviceVersion: this.manifest.version,
      exporters: [new CollectorMetricExporter(this.collector)],
      exportIntervalMillis: METRICS_EXPORT_INTERVAL_MS,
      registerGlobal: true,
    });
    SetTracerScope(PLUGIN_ID);

    // Bug reports must see telemetry that is still queued in the pipelines,
    // so give the collector a way to drain them on demand.
    this.collector.flushPipelines = async () => {
      await this.tracerProvider.forceFlush();
      await this.meterProvider.forceFlush();
    };

    // The global API instance exposed on window.bugCollector and this plugin instance.
    this.api = new BugCollectorApiImpl(this.collector);
    window.bugCollector = this.api;

    // Dogfood the stateful API for our own telemetry.
    const telemetry = this.api.register({
      pluginId: PLUGIN_ID,
      pluginVersion: this.manifest.version,
    });
    telemetry.start();
    telemetry.getLogger().info('Bug collector loaded');

    this.registerInterval(
      window.setInterval(() => {
        void this.collector.flush().then(result => {
          if (result.err) {
            console.error(`[${PLUGIN_ID}] flush failed`, result.val.toString());
          }
        });
      }, this.settings.flushIntervalSeconds * 1000),
    );

    const prune = () => {
      void this.collector.prune(this.settings.retentionDays).then(result => {
        if (result.err) {
          console.error(`[${PLUGIN_ID}] prune failed`, result.val.toString());
        }
      });
    };
    prune();
    this.registerInterval(window.setInterval(prune, PRUNE_INTERVAL_MS));

    this.addCommand({
      id: 'create-bug-report',
      name: 'Create Bug Report',
      callback: () => {
        // Capture the screen BEFORE the modal covers it — that frame is the
        // one showing the bug. Capture is best-effort (desktop only) and
        // never blocks the modal from opening.
        void CaptureScreenshot('before', Date.now()).then(before => {
          new BugReportModal(
            this.app,
            this.collector,
            this.settings,
            before,
          ).open();
        });
      },
    });

    this.addSettingTab(
      new BugCollectorSettingTab(this.app, this, this.settings, async s => {
        this.settings = s;
        await this.saveData(s);
      }),
    );
  }

  onunload() {
    this.collector.pluginEnd(PLUGIN_ID);
    // Shut the pipelines down (they force-flush pending spans/metrics into
    // the collector), then persist what arrived.
    void this.tracerProvider
      .shutdown()
      .then(() => this.meterProvider.shutdown())
      .then(() => this.collector.flush())
      .then(result => {
        if (result.err) {
          console.error(
            `[${PLUGIN_ID}] final flush failed`,
            result.val.toString(),
          );
        }
      });
    // Unregister the global API objects so a disabled collector leaves
    // other plugins on clean no-op providers.
    trace.disable();
    metrics.disable();
    context.disable();
    propagation.disable();
    if (window.bugCollector === this.api) {
      delete window.bugCollector;
    }
  }

  async loadSettings() {
    const data = (await this.loadData()) as
      {version: unknown} | null | undefined;
    const result = SETTINGS_SCHEMA.updateSchema(data);
    if (result.ok) {
      this.settings = result.val;
      return;
    }
    console.error(
      `[${PLUGIN_ID}] failed to parse settings, using defaults`,
      result.val.toString(),
    );
    const defaults = SETTINGS_SCHEMA.getDefault();
    this.settings = defaults.ok
      ? defaults.val
      : {
          version: 1,
          logFolderPath: 'bug-collector',
          retentionDays: 14,
          serverUrl: '',
          flushIntervalSeconds: 5,
          otlpEndpoint: '',
        };
  }
}
