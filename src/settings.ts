import {App, Plugin, PluginSettingTab, Setting} from 'obsidian';
import {SchemaManager} from 'standard-obsidian-lib/src/schema/schema';
import {Ok} from 'standard-ts-lib/src/result';
import {z} from 'zod';

const v0Schema = z.object({
  version: z.literal(0),
  /** Vault folder holding the day-partitioned log files + reports/. */
  logFolderPath: z.string(),
  /** Days a log file is kept before it is pruned. */
  retentionDays: z.number(),
  /** Bug-report upload endpoint; empty string disables uploading. */
  serverUrl: z.string(),
  /** How often buffered entries are written to disk. */
  flushIntervalSeconds: z.number(),
});
type V0Settings = z.infer<typeof v0Schema>;

const v1Schema = z.object({
  version: z.literal(1),
  logFolderPath: z.string(),
  retentionDays: z.number(),
  serverUrl: z.string(),
  flushIntervalSeconds: z.number(),
  /**
   * OTel collector base URL (OTLP/HTTP JSON, e.g. http://localhost:4318).
   * Telemetry is forwarded to /v1/logs, /v1/traces and /v1/metrics while
   * set; empty string disables forwarding.
   */
  otlpEndpoint: z.string(),
});

export type BugCollectorSettings = z.infer<typeof v1Schema>;

export const SETTINGS_SCHEMA = new SchemaManager<
  [V0Settings, BugCollectorSettings],
  1
>(
  'BugCollectorSettings',
  [v0Schema, v1Schema],
  [
    // v0 -> v1: OTLP forwarding was introduced; older configs have it off.
    (data: V0Settings) => Ok({...data, version: 1 as const, otlpEndpoint: ''}),
  ],
  () => ({
    version: 1,
    logFolderPath: 'bug-collector',
    retentionDays: 14,
    serverUrl: '',
    flushIntervalSeconds: 5,
    otlpEndpoint: '',
  }),
);

export class BugCollectorSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    plugin: Plugin,
    private settings: BugCollectorSettings,
    private saveSettings: (settings: BugCollectorSettings) => Promise<void>,
  ) {
    super(app, plugin);
  }

  display(): void {
    const {containerEl} = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName('Log folder path')
      .setDesc(
        'Vault folder where daily log files and bug reports are stored. ' +
          'Takes effect after the plugin reloads.',
      )
      .addText(text => {
        text.inputEl.addClass('bug-log-folder');
        text
          .setPlaceholder('bug-collector')
          .setValue(this.settings.logFolderPath)
          .onChange(async value => {
            this.settings.logFolderPath = value;
            await this.saveSettings(this.settings);
          });
      });

    new Setting(containerEl)
      .setName('Retention days')
      .setDesc('Log files older than this many days are deleted.')
      .addText(text => {
        text.inputEl.addClass('bug-retention-days');
        text
          .setPlaceholder('14')
          .setValue(String(this.settings.retentionDays))
          .onChange(async value => {
            const days = Number.parseInt(value, 10);
            // Ignore junk input; the field keeps whatever the user typed but
            // only a positive number of days is persisted.
            if (Number.isNaN(days) || days <= 0) return;
            this.settings.retentionDays = days;
            await this.saveSettings(this.settings);
          });
      });

    new Setting(containerEl)
      .setName('Bug report server URL')
      .setDesc(
        'Bug reports are POSTed here as JSON when created. Leave empty to ' +
          'keep reports local-only. Continuous logs are never uploaded.',
      )
      .addText(text => {
        text.inputEl.addClass('bug-server-url');
        text
          .setPlaceholder('https://example.com/bug-reports')
          .setValue(this.settings.serverUrl)
          .onChange(async value => {
            this.settings.serverUrl = value.trim();
            await this.saveSettings(this.settings);
          });
      });

    new Setting(containerEl)
      .setName('OTel collector endpoint')
      .setDesc(
        'OTLP/HTTP base URL of an OpenTelemetry collector (e.g. ' +
          'http://localhost:4318). Logs, traces and metrics are forwarded ' +
          'to its /v1/* endpoints while set. Leave empty to keep telemetry ' +
          'local-only.',
      )
      .addText(text => {
        text.inputEl.addClass('bug-otlp-url');
        text
          .setPlaceholder('http://localhost:4318')
          .setValue(this.settings.otlpEndpoint)
          .onChange(async value => {
            this.settings.otlpEndpoint = value.trim();
            await this.saveSettings(this.settings);
          });
      });

    new Setting(containerEl)
      .setName('Flush interval (seconds)')
      .setDesc(
        'How often buffered log entries are written to disk. Takes effect ' +
          'after the plugin reloads.',
      )
      .addText(text => {
        text.inputEl.addClass('bug-flush-interval');
        text
          .setPlaceholder('5')
          .setValue(String(this.settings.flushIntervalSeconds))
          .onChange(async value => {
            const seconds = Number.parseInt(value, 10);
            if (Number.isNaN(seconds) || seconds <= 0) return;
            this.settings.flushIntervalSeconds = seconds;
            await this.saveSettings(this.settings);
          });
      });
  }
}
