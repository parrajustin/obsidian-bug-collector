import {FakeClock} from 'standard-ts-lib/src/clock';
import {GroupRegistry} from '../src/group_registry';

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);

describe('GroupRegistry', () => {
  let clock: FakeClock;
  let registry: GroupRegistry;

  beforeEach(() => {
    clock = new FakeClock(T0);
    registry = new GroupRegistry(clock);
  });

  it('starts a session as the root of the active path', () => {
    const {started, endedGroups} = registry.startSession('sync-plugin');
    expect(endedGroups).toEqual([]);
    expect(started.parentId).toBeNull();
    expect(started.startTs).toBe(T0);
    expect(started.endTs).toBeNull();
    expect(registry.activePath('sync-plugin')).toEqual([started]);
  });

  it('nests groups under the innermost active group', () => {
    const {started: session} = registry.startSession('sync-plugin');
    const cycle = registry.startGroup('sync-plugin', 'cycle');
    const upload = registry.startGroup('sync-plugin', 'upload');
    expect(cycle.parentId).toBe(session.id);
    expect(upload.parentId).toBe(cycle.id);
    expect(registry.activePath('sync-plugin').map(g => g.id)).toEqual([
      session.id,
      cycle.id,
      upload.id,
    ]);
    expect(registry.ancestry(upload)).toEqual([
      session.id,
      cycle.id,
      upload.id,
    ]);
  });

  it('auto-creates a session for a plugin that only starts a group', () => {
    const cycle = registry.startGroup('lazy-plugin', 'cycle');
    const path = registry.activePath('lazy-plugin');
    expect(path).toHaveLength(2);
    expect(path[0]!.name).toBe('session');
    expect(cycle.parentId).toBe(path[0]!.id);
  });

  it('ends only the innermost group by default', () => {
    registry.startSession('p');
    const cycle = registry.startGroup('p', 'cycle');
    clock.addSeconds(10);
    const ended = registry.endGroup('p');
    expect(ended.unwrapOr([]).map(g => g.id)).toEqual([cycle.id]);
    expect(ended.unwrapOr([])[0]!.endTs).toBe(T0 + 10_000);
    expect(registry.activePath('p')).toHaveLength(1);
  });

  it('ending an outer group ends everything nested inside it, deepest first', () => {
    registry.startSession('p');
    const cycle = registry.startGroup('p', 'cycle');
    const upload = registry.startGroup('p', 'upload');
    const ended = registry.endGroup('p', cycle.id);
    expect(ended.unwrapOr([]).map(g => g.id)).toEqual([upload.id, cycle.id]);
    expect(registry.activePath('p')).toHaveLength(1);
  });

  it('a new session force-closes the previous one', () => {
    const first = registry.startSession('p');
    registry.startGroup('p', 'cycle');
    const second = registry.startSession('p', 'session (restarted)');
    expect(second.endedGroups.map(g => g.name)).toEqual(['cycle', 'session']);
    expect(second.endedGroups.every(g => g.endTs !== null)).toBe(true);
    expect(registry.activePath('p')).toEqual([second.started]);
    expect(first.started.endTs).not.toBeNull();
  });

  it('errors when ending with no active group or an unknown id', () => {
    expect(registry.endGroup('nobody').err).toBe(true);
    registry.startSession('p');
    expect(registry.endGroup('p', 'bogus-id').err).toBe(true);
  });

  it('remembers ended groups (newest first) and finds them by id', () => {
    registry.startSession('p');
    const cycle = registry.startGroup('p', 'cycle');
    registry.endGroup('p', cycle.id);
    expect(registry.recentGroups().map(g => g.id)).toEqual([cycle.id]);
    expect(registry.getGroup(cycle.id).some).toBe(true);
    expect(registry.getGroup('missing').some).toBe(false);
    // Active groups come first in the combined listing.
    expect(registry.allGroups()[0]!.name).toBe('session');
  });

  it('bounds the ended-group ring buffer', () => {
    const small = new GroupRegistry(clock, /*maxEnded=*/ 2);
    small.startSession('p');
    for (let i = 0; i < 3; i++) {
      const group = small.startGroup('p', `cycle-${i}`);
      small.endGroup('p', group.id);
    }
    expect(small.recentGroups().map(g => g.name)).toEqual([
      'cycle-2',
      'cycle-1',
    ]);
  });
});
