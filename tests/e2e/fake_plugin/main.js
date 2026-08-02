/*
 * A FAKE Obsidian plugin used only by the E2E.
 *
 * It exercises the Bug Collector's public API exactly as a real consumer
 * would: register with an id + version + baggage, open a session group and a
 * couple of sub-groups, then emit logs, spans and metrics into them. The E2E
 * then files a bug report against one of those groups and checks the packaged
 * archive.
 *
 * Deliberately hand-written ES5-ish JS (no build step): the E2E installs it
 * verbatim into the throwaway vault, so what runs is exactly what is read
 * here. Everything is defensive — if the collector is missing, the plugin
 * still loads and the E2E fails with a clear assertion instead of a crash.
 */

const {Plugin} = require('obsidian');

const PLUGIN_ID = 'fake-telemetry-plugin';
const PLUGIN_VERSION = '9.9.9';

module.exports = class FakeTelemetryPlugin extends Plugin {
  async onload() {
    // Expose what happened so the E2E can assert against it from the page.
    window.fakePluginState = {registered: false, groups: {}, error: null};

    const collector = window.bugCollector;
    if (!collector) {
      window.fakePluginState.error = 'window.bugCollector missing';
      return;
    }

    const telemetry = collector.register({
      pluginId: PLUGIN_ID,
      pluginVersion: PLUGIN_VERSION,
      baggage: {env: 'e2e', runId: 'fixed-run-id'},
    });
    window.fakePluginState.registered = true;

    // Root session group, then two sub-groups so the modal's dropdown has
    // several entries to choose between.
    telemetry.start();
    const logger = telemetry.createLogger();

    const uploadCycle = telemetry.startGroup('upload cycle');
    window.fakePluginState.groups.uploadCycle = uploadCycle;
    logger.info('upload cycle started', {files: 3});
    logger.debug('uploading file', {name: 'notes.md', bytes: 1024});

    // A span inside the cycle (goes through the globally registered provider).
    telemetry.getTracer().startActiveSpan('upload-file', span => {
      span.setAttribute('file.name', 'notes.md');
      span.end();
    });

    // Metrics: a counter and a histogram, both scoped to this plugin.
    const meter = telemetry.getMeter();
    meter
      .createCounter('fake.files_uploaded', {unit: 'files'})
      .add(3, {kind: 'upload'});
    meter
      .createHistogram('fake.upload_duration', {unit: 'ms'})
      .record(42, {kind: 'upload'});

    // A failure, with structured data — the kind of record a bug report is
    // filed about.
    logger.error('upload failed', {
      code: 500,
      file: 'notes.md',
      retryable: true,
    });
    telemetry.endGroup(uploadCycle);

    const cleanupCycle = telemetry.startGroup('cleanup cycle');
    window.fakePluginState.groups.cleanupCycle = cleanupCycle;
    logger.warn('cleanup skipped a locked file', {name: 'locked.md'});
    telemetry.endGroup(cleanupCycle);

    // Force everything to disk so the report never races the flush interval.
    await collector.register({
      pluginId: PLUGIN_ID,
      pluginVersion: PLUGIN_VERSION,
    });
    window.fakePluginState.ready = true;
  }
};
