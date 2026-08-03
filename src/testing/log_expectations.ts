/**
 * gMock-style expectations over collected LOG records.
 *
 * A plugin's telemetry is only trustworthy if something asserts it actually
 * fires. Reading `getRecords()` by hand means narrowing envelopes, filtering by
 * plugin, and hand-rolling a count — per assertion. This is that boilerplate,
 * shaped like googletest's mock expectations:
 *
 * ```ts
 * //  EXPECT_CALL(stub, Echo(_, _, _)).Times(AtLeast(1));
 * const verdict = VerifyLogExpectations(LogsFrom(envelopes, 'my-plugin'), [
 *   ExpectLog({message: 'User clicked', data: {classes: Contains('flip')}})
 *     .times(AtLeast(1)),
 *   ExpectLog({level: 'error'}).times(Never()),
 * ]);
 * if (verdict.err) throw new Error(verdict.val.message); // reads like gMock
 * ```
 *
 * Two deliberate choices:
 *   - `data` matches as a SUBSET (nested objects too), so an expectation names
 *     only the fields it cares about and survives new fields being logged.
 *   - a failure renders the unmet expectations AND a sample of the log records
 *     that were actually present — gMock prints the actual calls for the same
 *     reason: the count alone never explains itself.
 *
 * Verification returns a `StatusResult` rather than throwing, so it composes
 * with the monorepo's error model; the caller decides how to surface it (jest
 * `expect`, an E2E runner's `assert`, a Notice).
 */

import {Ok, Err, StatusResult} from 'standard-ts-lib/src/result';
import {
  FailedPreconditionError,
  StatusError,
} from 'standard-ts-lib/src/status_error';
import {LogLevel} from '../telemetry/levels';
import {LogRecord, TelemetryEnvelope} from '../telemetry/records';

// --------------------------------------------------------------- matchers

/**
 * A value matcher — googletest's `_`, `Eq(x)`, `HasSubstr(s)` family. Anywhere
 * a spec takes a literal value, one of these may be used instead.
 */
export interface ValueMatcher {
  /** Human-readable, rendered into the failure message. */
  readonly describe: string;
  matches(value: unknown): boolean;
}

function isValueMatcher(value: unknown): value is ValueMatcher {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ValueMatcher).matches === 'function' &&
    typeof (value as ValueMatcher).describe === 'string'
  );
}

/** googletest's `_`: matches any value, including a missing one. */
export const Any: ValueMatcher = {
  describe: '_',
  matches: () => true,
};

/** Deep structural equality (the default when a spec names a bare value). */
export function Eq(expected: unknown): ValueMatcher {
  return {
    describe: render(expected),
    matches: value => deepEquals(value, expected),
  };
}

/**
 * Membership for arrays, substring for strings — the one matcher a log
 * assertion reaches for constantly (`classes` arrays, message fragments).
 */
export function Contains(needle: unknown): ValueMatcher {
  return {
    describe: `contains ${render(needle)}`,
    matches: value => {
      if (Array.isArray(value)) {
        return value.some(item => deepEquals(item, needle));
      }
      if (typeof value === 'string' && typeof needle === 'string') {
        return value.includes(needle);
      }
      return false;
    },
  };
}

/** Regular-expression match against a string value. */
export function MatchesRegex(pattern: RegExp): ValueMatcher {
  return {
    describe: `matches ${pattern.toString()}`,
    matches: value => typeof value === 'string' && pattern.test(value),
  };
}

/** Escape hatch: an arbitrary predicate, with the description it deserves. */
export function Satisfies(
  predicate: (value: unknown) => boolean,
  describe: string,
): ValueMatcher {
  return {describe, matches: predicate};
}

/** Matches when the field is absent (or explicitly undefined). */
export const Absent: ValueMatcher = {
  describe: 'absent',
  matches: value => value === undefined,
};

// ------------------------------------------------------------ cardinality

/** googletest's `Times(...)` argument. */
export interface Cardinality {
  readonly describe: string;
  satisfiedBy(count: number): boolean;
}

export function Exactly(times: number): Cardinality {
  return {
    describe: `exactly ${times} time(s)`,
    satisfiedBy: count => count === times,
  };
}

export function AtLeast(times: number): Cardinality {
  return {
    describe: `at least ${times} time(s)`,
    satisfiedBy: count => count >= times,
  };
}

export function AtMost(times: number): Cardinality {
  return {
    describe: `at most ${times} time(s)`,
    satisfiedBy: count => count <= times,
  };
}

export function Between(min: number, max: number): Cardinality {
  return {
    describe: `between ${min} and ${max} time(s)`,
    satisfiedBy: count => count >= min && count <= max,
  };
}

/** The assertion that a log must NOT happen — as load-bearing as the rest. */
export function Never(): Cardinality {
  return {describe: 'never', satisfiedBy: count => count === 0};
}

export function AnyNumber(): Cardinality {
  return {describe: 'any number of times', satisfiedBy: () => true};
}

// ------------------------------------------------------------------ specs

/**
 * What makes a log record "the one". Every field is optional; an omitted field
 * is not constrained. `data` matches as a subset, so naming one key does not
 * require spelling out the whole payload.
 */
export interface LogSpec {
  pluginId?: string | ValueMatcher;
  level?: LogLevel | 'event' | ValueMatcher;
  message?: string | ValueMatcher;
  /** Subset match over the record's `data` (nested objects included). */
  data?: Record<string, unknown>;
  /** Subset match over the record's registered baggage. */
  baggage?: Record<string, unknown>;
}

/** One expectation: a spec plus how often it must be met. */
export interface LogExpectation {
  readonly spec: LogSpec;
  readonly cardinality: Cardinality;
  /** googletest's `.Times(...)`; returns a new expectation. */
  times(cardinality: Cardinality): LogExpectation;
}

function makeExpectation(
  spec: LogSpec,
  cardinality: Cardinality,
): LogExpectation {
  return {
    spec,
    cardinality,
    times: next => makeExpectation(spec, next),
  };
}

/**
 * Declare an expected log. Defaults to `AtLeast(1)` — the overwhelmingly
 * common case for logs, where the point is "this happened", not "this happened
 * exactly once" (a re-render or a retry legitimately logs twice).
 */
export function ExpectLog(spec: LogSpec): LogExpectation {
  return makeExpectation(spec, AtLeast(1));
}

// ------------------------------------------------------------- evaluation

/** Narrow stored envelopes to log records, optionally of one plugin. */
export function LogsFrom(
  envelopes: readonly TelemetryEnvelope[],
  pluginId?: string,
): LogRecord[] {
  const logs: LogRecord[] = [];
  for (const envelope of envelopes) {
    if (envelope.signal !== 'log') continue;
    if (pluginId !== undefined && envelope.log.pluginId !== pluginId) continue;
    logs.push(envelope.log);
  }
  return logs;
}

/** Whether one record satisfies one spec. */
export function MatchesLogSpec(record: LogRecord, spec: LogSpec): boolean {
  if (
    spec.pluginId !== undefined &&
    !fieldMatches(record.pluginId, spec.pluginId)
  ) {
    return false;
  }
  if (spec.level !== undefined && !fieldMatches(record.level, spec.level)) {
    return false;
  }
  if (
    spec.message !== undefined &&
    !fieldMatches(record.message, spec.message)
  ) {
    return false;
  }
  if (spec.data !== undefined && !subsetMatches(record.data, spec.data)) {
    return false;
  }
  if (
    spec.baggage !== undefined &&
    !subsetMatches(record.baggage, spec.baggage)
  ) {
    return false;
  }
  return true;
}

/** How many of these records match the spec. */
export function CountMatching(
  logs: readonly LogRecord[],
  spec: LogSpec,
): number {
  return logs.filter(log => MatchesLogSpec(log, spec)).length;
}

/** How many records to print when an expectation fails. */
const MAX_REPORTED_LOGS = 40;

/**
 * Check every expectation. `Ok` when all hold; otherwise a
 * `FAILED_PRECONDITION` error whose message names each unmet expectation with
 * its actual count, followed by the records that WERE seen (capped) — the
 * information needed to fix the test or the code without a second run.
 */
export function VerifyLogExpectations(
  logs: readonly LogRecord[],
  expectations: readonly LogExpectation[],
): StatusResult<StatusError> {
  const failures: string[] = [];
  for (const expectation of expectations) {
    const count = CountMatching(logs, expectation.spec);
    if (expectation.cardinality.satisfiedBy(count)) continue;
    failures.push(
      `  expected ${expectation.cardinality.describe}, got ${count}: ` +
        describeSpec(expectation.spec),
    );
  }
  if (failures.length === 0) return Ok();
  return Err(
    FailedPreconditionError(
      `${failures.length} log expectation(s) not met:\n${failures.join('\n')}\n` +
        `actual logs (${logs.length}):\n${DescribeLogs(logs)}`,
    ),
  );
}

/** Render records for a failure message (or for eyeballing a run). */
export function DescribeLogs(
  logs: readonly LogRecord[],
  limit = MAX_REPORTED_LOGS,
): string {
  const shown = logs.slice(0, limit).map(log => {
    const data = log.data === undefined ? '' : ` ${render(log.data)}`;
    return `  [${log.pluginId}/${log.level}] ${log.message}${data}`;
  });
  if (logs.length > limit) {
    shown.push(`  … ${logs.length - limit} more`);
  }
  return shown.join('\n');
}

// --------------------------------------------------------------- internals

function fieldMatches(actual: unknown, expected: unknown): boolean {
  return isValueMatcher(expected)
    ? expected.matches(actual)
    : deepEquals(actual, expected);
}

/**
 * Subset semantics: every key the spec names must match, extra keys on the
 * record are fine. Nested plain objects recurse (so `{a: {b: 1}}` matches a
 * record whose `a` also carries `c`), while arrays compare whole — an array
 * spec means "these elements, in this order"; use `Contains` for membership.
 */
function subsetMatches(
  actual: unknown,
  expected: Record<string, unknown>,
): boolean {
  if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) {
    return false;
  }
  const record = actual as Record<string, unknown>;
  for (const [key, expectedValue] of Object.entries(expected)) {
    const actualValue = record[key];
    if (isValueMatcher(expectedValue)) {
      if (!expectedValue.matches(actualValue)) return false;
      continue;
    }
    if (isPlainObject(expectedValue)) {
      if (!subsetMatches(actualValue, expectedValue)) return false;
      continue;
    }
    if (!deepEquals(actualValue, expectedValue)) return false;
  }
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length && a.every((item, i) => deepEquals(item, b[i]))
    );
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    return (
      aKeys.length === bKeys.length &&
      aKeys.every(key => deepEquals(a[key], b[key]))
    );
  }
  return false;
}

/**
 * Compact rendering for descriptions. Deliberately NOT `JSON.stringify`:
 * matcher descriptions must read as themselves (`classes: contains "flip"`),
 * and stringify would escape them into unreadable `"contains \"flip\""`.
 * Cycles render as `[circular]` rather than throwing.
 */
function render(value: unknown, seen: WeakSet<object> = new WeakSet()): string {
  if (isValueMatcher(value)) return value.describe;
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'object') {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    if (Array.isArray(value)) {
      return `[${value.map(item => render(item, seen)).join(', ')}]`;
    }
    if (isPlainObject(value)) {
      const entries = Object.entries(value).map(
        ([key, item]) => `${key}: ${render(item, seen)}`,
      );
      return `{${entries.join(', ')}}`;
    }
  }
  return String(value);
}

function describeSpec(spec: LogSpec): string {
  const parts: string[] = [];
  if (spec.pluginId !== undefined)
    parts.push(`pluginId ${render(spec.pluginId)}`);
  if (spec.level !== undefined) parts.push(`level ${render(spec.level)}`);
  if (spec.message !== undefined) parts.push(`message ${render(spec.message)}`);
  if (spec.data !== undefined) parts.push(`data ${render(spec.data)}`);
  if (spec.baggage !== undefined) parts.push(`baggage ${render(spec.baggage)}`);
  return parts.length > 0 ? parts.join(', ') : 'any log';
}
