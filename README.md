# Bug Collector — Obsidian Plugin

Central telemetry collector for the other plugins in this vault, aligned with
the OpenTelemetry signal model: **logs** (winston-style loggers), **traces**
(real OTel spans via the globally registered tracer provider) and **metrics**
(counters/gauges/histograms via the global meter provider). Everything is
stored locally for 14 days in failure-tolerant daily files; bug reports
bundle a group's telemetry and upload to the bug service; optionally every
signal is also forwarded to an OTel collector over OTLP/HTTP JSON.

The telemetry layer is the generic port of obsidian-drive-sync's
`src/logging` module — same winston Logger/TransportStream, same `@Span`
decorator ergonomics — with this plugin as the sink instead of Loki/Tempo.

## Signals

- **Logs** — winston-compatible `Logger` (logform formats, level thresholds,
  `defaultMeta`) writing through a `CollectorTransport` that maps winston
  levels onto OTel SeverityNumbers (`critical`→FATAL(21) … `silly`→TRACE(1)),
  attaches the active span's trace/span ids, and stamps the active
  debug-group chain.
- **Traces** — `main.ts` registers a `WebTracerProvider` as the GLOBAL OTel
  provider, so any plugin that bundles `@opentelemetry/api` (the `@Span`
  decorator here, standard-obsidian-lib's `ResultSpanError` decorators, or
  hand-rolled `trace.getTracer(...)` calls) routes spans into the collector
  via a `BatchSpanProcessor` → `CollectorSpanExporter`. Context propagation
  is sync-only (browser StackContextManager, no zone.js) — pass spans
  explicitly across `await` boundaries.
- **Metrics** — a global `MeterProvider` (`@opentelemetry/sdk-metrics`) with
  a `PeriodicExportingMetricReader` (60s) → `CollectorMetricExporter`.
  Counters/up-down counters aggregate to cumulative sums, gauges to last
  values, histograms to the spec's default explicit buckets; observable
  instruments are sampled each collection.

## Storage, retention, uploads

- One NDJSON file per UTC day (`<log folder>/bug-collector-logs-YYYY-MM-DD
  .ndjson`); each line is an envelope `{signal: log|span|metric, ...}` in an
  OTLP-adjacent shape (hex ids, unix-nano string timestamps). Corrupt line =
  one line lost; corrupt file = one day lost. Files older than the retention
  window (default 14 days) are pruned; telemetry is buffered in memory and
  flushed every few seconds.
- **Bug reports** (`Create Bug Report` command): description textbox + a
  dropdown of current/recent groups. The report bundles the group's logs
  (including sub-groups) plus every span and metric in the group's time
  window, saves to `<log folder>/reports/`, and POSTs to the configured bug
  service URL (empty = local only).
- **OTLP forwarding**: when the settings' OTel collector endpoint is set
  (e.g. `http://localhost:4318`), all three signals are also forwarded to
  `/v1/logs`, `/v1/traces`, `/v1/metrics` via Obsidian's `requestUrl`
  (CORS-free, mobile-safe). Failed batches stay queued (bounded) and retry.

## Using it from another plugin

The entry point is the STATEFUL registration: build a per-plugin telemetry
handle once (plugin name + version are required; anything else you attach is
**baggage**, stamped on every record the plugin produces — logs carry it in
a `baggage` field, spans and metrics get it merged into their attributes),
then use the handle as the factory for all three signals:

```typescript
// In onload():
const telemetry = window.bugCollector?.register({
  pluginId: 'drive-sync',            // required
  pluginVersion: '3.0.0',            // required
  baggage: {env: 'prod', runId},     // optional context, on every record
});
telemetry?.start(); // opens this run's session group

// LOGS — winston-style logger from the factory:
const log = telemetry?.createLogger({console: true});
log?.info('sync starting', {fileCount: 12});

// GROUPS — sub-group per work cycle (powers the bug-report dropdown):
const cycle = telemetry?.startGroup('sync cycle');
// ... work ...
if (cycle !== undefined) telemetry?.endGroup(cycle);

// TRACES — tracer scoped to pluginId@pluginVersion:
telemetry?.getTracer().startActiveSpan('upload', span => {
  /* ... */
  span.end();
});

// METRICS — meter scoped the same way:
telemetry?.getMeter().createCounter('sync.files', {unit: 'files'})
  .add(12, {kind: 'upload'});

// Context can evolve (stateful — applies to all records from now on):
telemetry?.setBaggage({userId: 'u-42'});

// In onunload():
telemetry?.end();
```

Plain `@opentelemetry/api` users (e.g. the standard-obsidian-lib Result
decorators, the ported `@Span` decorator) need no registration at all — the
global providers route their spans/metrics here; registering adds the
identity/baggage stamping and the rest of the API.

All emit paths are synchronous fire-and-forget. The global
`window.bugCollector` (`BugCollectorApi`, apiVersion 3) is deliberately
ONLY the registration entry point — the returned handle
(`PluginTelemetryApi` in `src/api.ts`) carries the entire surface: signal
factories, one-off `log()`, sessions/groups, and read access to the
storage — `getGroups()`, `getRecordsForGroup(id)`,
`getRecords(startTs, endTs)` and `flush()`.

## Repo layout

- `src/main.ts` — lifecycle: builds the collector, registers the global
  tracer/meter providers, flush + prune intervals, the `create-bug-report`
  command, settings tab; unregisters the globals on unload.
- `src/collector.ts` — `BugCollector`: the sink for all three signals;
  registrations + baggage stamping, groups, bug-report building/saving,
  flush/prune orchestration.
- `src/api.ts` — the public `BugCollectorApi`/`PluginTelemetryApi`/
  `BugLogger` interfaces.
- `src/plugin_telemetry.ts` — the stateful per-plugin handle `register()`
  builds (identity + baggage state, signal factories).
- `src/telemetry/records.ts` — zod-validated envelope data model + NDJSON
  (de)serialization + nano-timestamp helpers.
- `src/telemetry/levels.ts` — winston levels ↔ OTel severity mapping.
- `src/telemetry/winston/` — the ported Logger + TransportStream.
- `src/telemetry/browser_transport.ts` — console transport.
- `src/telemetry/collector_transport.ts` — winston → collector bridge.
- `src/telemetry/tracing/` — `@Span`/`StartActiveSpan` (ported),
  active-span attribute helpers, `CreateTracerProvider`,
  `CollectorSpanExporter`.
- `src/telemetry/metrics/` — `CreateMeterProvider`,
  `CollectorMetricExporter`.
- `src/telemetry/otlp/` — OTLP/HTTP JSON converters + the forwarder.
- `src/telemetry_store.ts` — buffered day-partitioned NDJSON store.
- `src/group_registry.ts` — in-memory group/session tracking.
- `src/uploader.ts` — bug-report POST to the bug service.
- `src/settings.ts` / `src/commands/bug_report_modal.ts` — config + UI.

Depends on the sibling repos `../standard-ts-lib` / `../standard-obsidian-lib`
(pnpm `file:` deps) and bundles `@opentelemetry/api`, `sdk-trace-base/web`,
`sdk-metrics`, `resources`, `semantic-conventions`, `logform`, `triple-beam`
(browser builds — no Node APIs in the bundle; verify with
`grep -o 'require("[a-z]*")' main.js`).

## Commands

- `pnpm install` — install (pnpm required for the `file:` deps).
- `npm test` — type check (`tsc --noEmit`) → lint (gts flat config) → jest
  (coverage floor 65% on every metric).
- `npm run build` — esbuild bundle → `main.js`, assembles `dist/`
  (`main.js`, `manifest.json`, `styles.css`) and the BRAT release tarball
  `dist/bug-collector-<version>.tar.gz`.
- `npm run format` then `npm run lint:fix` to auto-fix style.

## Releasing (BRAT)

`./release.sh [patch|minor|major|<version>]` (default `patch`) cuts a
release installable by the BRAT fork — see
[PACKAGE.md](../../PACKAGE.md) for what BRAT reads:

1. preflight: `gh`/`pnpm` present and authenticated, clean working tree, on
   `main` (`ALLOW_BRANCH=1` to override), tag not already taken;
2. `pnpm install --frozen-lockfile` + `pnpm run test` (`SKIP_TESTS=1` skips);
3. bumps `manifest.json`, `package.json` and `versions.json` — reverted
   automatically if anything downstream fails;
4. `pnpm run build`, then verifies the tarball actually contains `main.js`,
   `manifest.json` and `styles.css` at its root, that its manifest carries
   the new version, and that the bundle pulls in no Node builtins (which
   would break Obsidian mobile);
5. commits, tags with the **bare** version (BRAT matches the release tag
   against `manifest.version` verbatim — no `v` prefix), pushes;
6. `gh release create` with the tarball as the primary asset plus loose
   `main.js`/`manifest.json`/`styles.css` for stock-BRAT clients.

Install it on a client with the BRAT fork → *Add Beta plugin* →
`parrajustin/obsidian-bug-collector`.
