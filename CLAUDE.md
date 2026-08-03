# Bug Collector — Obsidian Plugin

Read `README.md` first — it documents the concepts (the three OTel signals,
groups, retention, bug reports, OTLP forwarding), the public API, and the
module layout. This file only adds contributor notes.

## Telemetry-specific notes

- `src/telemetry/` is the generic port of obsidian-drive-sync's
  `src/logging` (winston Logger/TransportStream, @Span decorator,
  StartActiveSpan) with this plugin as the sink. Keep the ported APIs
  drop-in compatible with the drive-sync originals where possible.
- The stored NDJSON envelopes (`src/telemetry/records.ts`) stay
  OTLP-adjacent on purpose: `src/telemetry/otlp/convert.ts` must remain a
  1:1 mapping. Unix-nano timestamps are decimal STRINGS (they exceed 2^53) —
  string math only, no BigInt (tsconfig lib has no ES2020).
- main.ts registers the GLOBAL tracer/meter providers
  (`@opentelemetry/api` global registration): that is the contract other
  plugins rely on. Never register globals in module scope — only from
  main.ts / tests that clean up (`trace.disable()` etc. in afterEach).
- Browser context propagation is sync-only (StackContextManager, no
  zone.js): spans do not stay active across `await`. Pass spans/context
  explicitly in async code.
- The winston TransportStream deliberately has NO @Span on write() (the
  drive-sync original had one): our span pipeline feeds back into the store,
  so tracing every log write would loop.

## Rules

- Modeled on `../obsidian-hanzi-practice` (the reference plugin). Same
  toolchain: esbuild bundle, gts/eslint flat config, prettier via gts,
  jest + @swc/jest with the `obsidian` module mocked
  (`tests/__mocks__/obsidian.ts`).
- All TS follows the monorepo error-handling rules (see the root
  `CLAUDE.md`): no `try/catch`, fallible functions return
  `Result<T, StatusError>`, wrap throwing calls in `WrapToResult`, external
  promises in `WrapPromise`, absent values are `Optional<T>`.
- **No Node.js APIs in `src/`** — Obsidian mobile has no Node runtime. Web
  standards only (`TextEncoder`, `requestUrl`, …).
- Time is always read through the injected `Clock`
  (`standard-ts-lib/src/clock`) — never `Date.now()` — so tests drive it
  with `FakeClock`.
- The NDJSON line format is a compatibility surface: old log files must keep
  parsing. Change `logEntrySchema` additively and keep
  `parseLogFileContent`'s skip-corrupt-lines behavior.
- `window.bugCollector` / `BugCollectorApi` is consumed by other plugins —
  breaking changes require bumping `BUG_COLLECTOR_API_VERSION`.

## Testing helpers other plugins consume

`src/testing/log_expectations.ts` is a TEST-ONLY module (never imported by
`src/main.ts`, so it is not in the shipped bundle): gMock-style expectations
over stored log records, for plugins that want to assert their telemetry
actually fires. `ExpectLog({message, data}).times(AtLeast(1))` +
`VerifyLogExpectations(LogsFrom(envelopes, pluginId), [...])` returning a
`StatusResult` whose failure message names each unmet expectation with its
actual count AND prints the logs that were present. Deep-import it
(`obsidian-bug-collector/src/testing/log_expectations`) — it is deliberately
NOT re-exported from `src/index.ts`, so consumers cannot pull test code into a
production bundle by importing the package root. `data`/`baggage` match as
SUBSETS (nested objects too) so expectations survive new fields being logged.
Live consumer: `../obsidian-hanzi-practice` STEP 14 of its E2E, which drives
real clicks in real Obsidian and asserts the resulting records.

## Testing

- `npm test` = `tsc --noEmit` → `eslint .` → `jest` (coverage ≥65% every
  metric; `src/main.ts` excluded as lifecycle glue).
- `tests/fake_vault.ts` wires the obsidian mock's jest.fn's to an in-memory
  Map so `FileUtil` behaves like a real vault — use it instead of hand-mocking
  read/write calls.
- Run `npm run format` before `npm run lint:fix` (lint-fixing unformatted
  code can produce broken output from overlapping fixes).
- No E2E harness yet — if one is added, copy the docker/Xvfb approach from
  `../obsidian-hanzi-practice` (see its `CLAUDE.md` gotchas before touching
  anything).
