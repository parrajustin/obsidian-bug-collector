/**
 * The assertion vocabulary other plugins verify their telemetry with. Its own
 * failure messages are part of the contract: a test that fails must say which
 * expectation went unmet, what the count actually was, and what WAS logged.
 */

import {
  Absent,
  Any,
  AnyNumber,
  AtLeast,
  AtMost,
  Between,
  Contains,
  CountMatching,
  DescribeLogs,
  Eq,
  ExpectLog,
  Exactly,
  LogsFrom,
  MatchesLogSpec,
  MatchesRegex,
  Never,
  Satisfies,
  VerifyLogExpectations,
} from '../src/testing/log_expectations';
import {LogRecord, TelemetryEnvelope} from '../src/telemetry/records';

function logRecord(overrides: Partial<LogRecord> = {}): LogRecord {
  return {
    ts: 1_700_000_000_000,
    pluginId: 'hanzi-practice',
    level: 'info',
    severityNumber: 9,
    message: 'User clicked',
    data: {
      surface: 'practice-view',
      classes: ['flash-card-flip'],
      data: {score: '4'},
    },
    groupPath: ['hanzi-practice:0:abc'],
    ...overrides,
  };
}

describe('matching one record against a spec', () => {
  it('matches on plugin, level and message', () => {
    const record = logRecord();
    expect(MatchesLogSpec(record, {pluginId: 'hanzi-practice'})).toBe(true);
    expect(MatchesLogSpec(record, {level: 'info'})).toBe(true);
    expect(MatchesLogSpec(record, {message: 'User clicked'})).toBe(true);
    expect(MatchesLogSpec(record, {message: 'Card graded'})).toBe(false);
    expect(MatchesLogSpec(record, {pluginId: 'other-plugin'})).toBe(false);
  });

  it('an empty spec matches anything, and every named field must hold', () => {
    expect(MatchesLogSpec(logRecord(), {})).toBe(true);
    expect(
      MatchesLogSpec(logRecord(), {message: 'User clicked', level: 'debug'}),
    ).toBe(false);
  });

  it('matches data as a SUBSET so new fields cannot break assertions', () => {
    const record = logRecord();
    expect(MatchesLogSpec(record, {data: {surface: 'practice-view'}})).toBe(
      true,
    );
    // A field the record does not carry.
    expect(MatchesLogSpec(record, {data: {surface: 'settings-tab'}})).toBe(
      false,
    );
    // Nested objects are subsets too.
    expect(MatchesLogSpec(record, {data: {data: {score: '4'}}})).toBe(true);
    expect(MatchesLogSpec(record, {data: {data: {score: '5'}}})).toBe(false);
  });

  it('compares arrays whole, and Contains gives membership', () => {
    const record = logRecord();
    expect(MatchesLogSpec(record, {data: {classes: ['flash-card-flip']}})).toBe(
      true,
    );
    expect(
      MatchesLogSpec(record, {data: {classes: ['flash-card-flip', 'extra']}}),
    ).toBe(false);
    expect(
      MatchesLogSpec(record, {data: {classes: Contains('flash-card-flip')}}),
    ).toBe(true);
    expect(
      MatchesLogSpec(record, {data: {classes: Contains('mc-option')}}),
    ).toBe(false);
  });

  it('a record with no data cannot satisfy a data spec', () => {
    const record = logRecord({data: undefined});
    expect(MatchesLogSpec(record, {data: {surface: 'practice-view'}})).toBe(
      false,
    );
    expect(MatchesLogSpec(record, {message: 'User clicked'})).toBe(true);
  });

  it('matches baggage as a subset', () => {
    const record = logRecord({
      baggage: {'plugin.id': 'hanzi-practice', 'plugin.version': '4.0.0'},
    });
    expect(MatchesLogSpec(record, {baggage: {'plugin.version': '4.0.0'}})).toBe(
      true,
    );
    expect(MatchesLogSpec(record, {baggage: {'plugin.version': '3.0.0'}})).toBe(
      false,
    );
  });

  describe('value matchers', () => {
    it('Any matches anything, including an absent field', () => {
      expect(MatchesLogSpec(logRecord(), {data: {surface: Any}})).toBe(true);
      expect(MatchesLogSpec(logRecord(), {data: {nope: Any}})).toBe(true);
    });

    it('Absent matches only a missing field', () => {
      expect(MatchesLogSpec(logRecord(), {data: {nope: Absent}})).toBe(true);
      expect(MatchesLogSpec(logRecord(), {data: {surface: Absent}})).toBe(
        false,
      );
    });

    it('Eq does deep equality', () => {
      expect(
        MatchesLogSpec(logRecord(), {data: {classes: Eq(['flash-card-flip'])}}),
      ).toBe(true);
      expect(MatchesLogSpec(logRecord(), {data: {classes: Eq([])}})).toBe(
        false,
      );
    });

    it('Contains does substring on strings', () => {
      expect(MatchesLogSpec(logRecord(), {message: Contains('clicked')})).toBe(
        true,
      );
      expect(MatchesLogSpec(logRecord(), {message: Contains('graded')})).toBe(
        false,
      );
      // Non-string, non-array values never "contain" anything.
      expect(
        MatchesLogSpec(logRecord({data: {n: 5}}), {data: {n: Contains(5)}}),
      ).toBe(false);
    });

    it('MatchesRegex matches string fields only', () => {
      expect(
        MatchesLogSpec(logRecord(), {message: MatchesRegex(/^User /)}),
      ).toBe(true);
      expect(
        MatchesLogSpec(logRecord(), {data: {classes: MatchesRegex(/flip/)}}),
      ).toBe(false);
    });

    it('Satisfies takes an arbitrary predicate', () => {
      const evenScore = Satisfies(
        value => typeof value === 'string' && Number(value) % 2 === 0,
        'an even score',
      );
      expect(
        MatchesLogSpec(logRecord(), {data: {data: {score: evenScore}}}),
      ).toBe(true);
      expect(evenScore.describe).toBe('an even score');
    });
  });
});

describe('cardinalities', () => {
  it.each([
    [Exactly(2), [2], [0, 1, 3]],
    [AtLeast(2), [2, 3, 99], [0, 1]],
    [AtMost(2), [0, 1, 2], [3, 4]],
    [Between(1, 3), [1, 2, 3], [0, 4]],
    [Never(), [0], [1, 2]],
    [AnyNumber(), [0, 1, 99], []],
  ])('%s accepts and rejects the right counts', (cardinality, ok, bad) => {
    for (const count of ok as number[]) {
      expect(cardinality.satisfiedBy(count)).toBe(true);
    }
    for (const count of bad as number[]) {
      expect(cardinality.satisfiedBy(count)).toBe(false);
    }
    expect(cardinality.describe.length).toBeGreaterThan(0);
  });
});

describe('narrowing envelopes', () => {
  const envelopes: TelemetryEnvelope[] = [
    {signal: 'log', log: logRecord()},
    {
      signal: 'log',
      log: logRecord({pluginId: 'bug-collector', level: 'event'}),
    },
    {
      signal: 'span',
      span: {
        ts: 1_700_000_000_000,
        scope: 'hanzi-practice',
        traceId: 't',
        spanId: 's',
        name: 'span',
        kind: 1,
        startTimeUnixNano: '1',
        endTimeUnixNano: '2',
        attributes: {},
        status: {code: 0},
        events: [],
      },
    },
  ];

  it('keeps only log records', () => {
    expect(LogsFrom(envelopes)).toHaveLength(2);
  });

  it('filters by plugin — the collector logs into the same file', () => {
    const logs = LogsFrom(envelopes, 'hanzi-practice');
    expect(logs).toHaveLength(1);
    expect(logs[0].pluginId).toBe('hanzi-practice');
  });
});

describe('verifying expectations', () => {
  const logs = [
    logRecord(),
    logRecord({message: 'Card graded', data: {score: 4, passed: true}}),
    logRecord({message: 'Card graded', data: {score: 0, passed: false}}),
  ];

  it('passes when every expectation holds', () => {
    const verdict = VerifyLogExpectations(logs, [
      ExpectLog({message: 'User clicked'}),
      ExpectLog({message: 'Card graded'}).times(Exactly(2)),
      ExpectLog({level: 'error'}).times(Never()),
    ]);
    expect(verdict.ok).toBe(true);
  });

  it('defaults to AtLeast(1) — the common "this happened" assertion', () => {
    expect(ExpectLog({message: 'User clicked'}).cardinality.describe).toBe(
      AtLeast(1).describe,
    );
    expect(VerifyLogExpectations([], [ExpectLog({message: 'nope'})]).err).toBe(
      true,
    );
  });

  it('times() returns a new expectation, leaving the original alone', () => {
    const base = ExpectLog({message: 'User clicked'});
    const never = base.times(Never());
    expect(base.cardinality.describe).toBe(AtLeast(1).describe);
    expect(never.cardinality.describe).toBe(Never().describe);
    expect(never.spec).toBe(base.spec);
  });

  it('counts matches independently of the expectations', () => {
    expect(CountMatching(logs, {message: 'Card graded'})).toBe(2);
    expect(CountMatching(logs, {data: {passed: true}})).toBe(1);
  });

  it('reports EVERY unmet expectation, with counts and the actual logs', () => {
    const verdict = VerifyLogExpectations(logs, [
      ExpectLog({message: 'Card graded'}).times(Exactly(1)),
      ExpectLog({message: 'Never logged'}),
      ExpectLog({message: 'User clicked'}), // holds — must not be reported
    ]);
    expect(verdict.err).toBe(true);
    if (!verdict.err) throw new Error('expected the verification to fail');
    const message = verdict.val.message;
    expect(message).toContain('2 log expectation(s) not met');
    expect(message).toContain('expected exactly 1 time(s), got 2');
    expect(message).toContain('expected at least 1 time(s), got 0');
    expect(message).toContain('message "Never logged"');
    // The actual records travel with the failure — a count alone is unusable.
    expect(message).toContain('actual logs (3)');
    expect(message).toContain('[hanzi-practice/info] Card graded');
    expect(message).not.toContain('message "User clicked"');
  });

  it('renders matchers in the failure message, not "[object Object]"', () => {
    const verdict = VerifyLogExpectations(
      [],
      [
        ExpectLog({
          message: 'User clicked',
          data: {classes: Contains('mc-option'), surface: Any},
        }),
      ],
    );
    expect(verdict.err).toBe(true);
    if (!verdict.err) throw new Error('expected the verification to fail');
    expect(verdict.val.message).toContain('contains "mc-option"');
    expect(verdict.val.message).toContain('_');
  });
});

describe('DescribeLogs', () => {
  it('renders plugin, level, message and data on one line each', () => {
    expect(DescribeLogs([logRecord({data: {a: 1}})])).toBe(
      '  [hanzi-practice/info] User clicked {a: 1}',
    );
  });

  it('omits data when the record has none', () => {
    expect(DescribeLogs([logRecord({data: undefined})])).toBe(
      '  [hanzi-practice/info] User clicked',
    );
  });

  it('caps the listing and says how many were dropped', () => {
    const many = Array.from({length: 5}, (_unused, i) =>
      logRecord({message: `m${i}`, data: undefined}),
    );
    const rendered = DescribeLogs(many, 2);
    expect(rendered).toContain('m0');
    expect(rendered).toContain('m1');
    expect(rendered).not.toContain('m2');
    expect(rendered).toContain('… 3 more');
  });

  it('survives circular data instead of throwing', () => {
    const circular: Record<string, unknown> = {name: 'loop'};
    circular['self'] = circular;
    expect(DescribeLogs([logRecord({data: circular})])).toContain('[circular]');
  });
});
