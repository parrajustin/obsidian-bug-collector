import {Clock} from 'standard-ts-lib/src/clock';
import {None, Optional, Some} from 'standard-ts-lib/src/optional';
import {Err, Ok, Result} from 'standard-ts-lib/src/result';
import {NotFoundError, StatusError} from 'standard-ts-lib/src/status_error';

/**
 * A logging group: a plugin run (root "session" group, opened by
 * pluginStart/pluginRestart) or a nested sub-scope inside it (e.g. one sync
 * cycle of a sync plugin). `endTs === null` means the group is still active.
 */
export interface LogGroup {
  id: string;
  pluginId: string;
  name: string;
  parentId: string | null;
  startTs: number;
  endTs: number | null;
}

export interface SessionStart {
  started: LogGroup;
  /** Groups force-closed because a new session replaces the previous one. */
  endedGroups: LogGroup[];
}

/**
 * In-memory tracker of every plugin's active group stack plus a bounded ring
 * of recently ended groups (so the bug-report dropdown can offer runs that
 * just finished). Persistence of group boundaries lives in the log files as
 * 'event' entries — this registry is only the live index.
 */
export class GroupRegistry {
  /** pluginId -> stack of active groups, index 0 = the root session. */
  private readonly active = new Map<string, LogGroup[]>();
  private ended: LogGroup[] = [];
  private counter = 0;

  constructor(
    private readonly clock: Clock,
    private readonly maxEnded = 100,
  ) {}

  /**
   * Open a fresh root session for a plugin, force-closing whatever was still
   * active (a plugin that restarts never leaves ghost groups behind).
   */
  startSession(pluginId: string, name = 'session'): SessionStart {
    const endedGroups = this.endAll(pluginId);
    return {started: this.push(pluginId, name, null), endedGroups};
  }

  /**
   * Open a (sub-)group nested under the plugin's current innermost group. A
   * plugin that never called startSession gets one implicitly so every group
   * always belongs to a session.
   */
  startGroup(pluginId: string, name: string): LogGroup {
    const stack = this.active.get(pluginId);
    if (stack === undefined || stack.length === 0) {
      this.startSession(pluginId);
    }
    const parent = this.active.get(pluginId)!;
    return this.push(pluginId, name, parent[parent.length - 1]!.id);
  }

  /**
   * End a group (default: the innermost). Ending an outer group also ends
   * everything nested inside it; the ended groups are returned deepest-first.
   */
  endGroup(
    pluginId: string,
    groupId?: string,
  ): Result<LogGroup[], StatusError> {
    const stack = this.active.get(pluginId) ?? [];
    if (stack.length === 0) {
      return Err(NotFoundError(`No active group for plugin "${pluginId}"`));
    }
    const index =
      groupId === undefined
        ? stack.length - 1
        : stack.findIndex(group => group.id === groupId);
    if (index < 0) {
      return Err(
        NotFoundError(`No active group "${groupId}" for plugin "${pluginId}"`),
      );
    }
    const removed = stack.splice(index).reverse();
    const now = this.clock.now();
    for (const group of removed) {
      group.endTs = now;
      this.remember(group);
    }
    return Ok(removed);
  }

  /** End every active group of a plugin (deepest first). */
  endAll(pluginId: string): LogGroup[] {
    const stack = this.active.get(pluginId) ?? [];
    const root = stack[0];
    if (root === undefined) return [];
    // The root always exists in its own stack, so this cannot fail.
    return this.endGroup(pluginId, root.id).unwrapOr([]);
  }

  /** The plugin's active group chain, root session first. */
  activePath(pluginId: string): LogGroup[] {
    return [...(this.active.get(pluginId) ?? [])];
  }

  /** Every currently active group across all plugins. */
  activeGroups(): LogGroup[] {
    return [...this.active.values()].flat();
  }

  /** Recently ended groups, newest first. */
  recentGroups(): LogGroup[] {
    return [...this.ended].reverse();
  }

  /** Active groups first, then recently ended ones (newest first). */
  allGroups(): LogGroup[] {
    return [...this.activeGroups(), ...this.recentGroups()];
  }

  getGroup(groupId: string): Optional<LogGroup> {
    for (const group of this.allGroups()) {
      if (group.id === groupId) return Some(group);
    }
    return None;
  }

  /** Root-first chain of ancestor ids ending in the group's own id. */
  ancestry(group: LogGroup): string[] {
    const ids = [group.id];
    let parentId = group.parentId;
    while (parentId !== null) {
      ids.unshift(parentId);
      const parent = this.getGroup(parentId);
      if (!parent.some) break;
      parentId = parent.safeValue().parentId;
    }
    return ids;
  }

  private push(
    pluginId: string,
    name: string,
    parentId: string | null,
  ): LogGroup {
    const now = this.clock.now();
    const group: LogGroup = {
      id: `${pluginId}:${(this.counter++).toString(36)}:${now.toString(36)}`,
      pluginId,
      name,
      parentId,
      startTs: now,
      endTs: null,
    };
    const stack = this.active.get(pluginId) ?? [];
    stack.push(group);
    this.active.set(pluginId, stack);
    return group;
  }

  private remember(group: LogGroup): void {
    this.ended.push(group);
    if (this.ended.length > this.maxEnded) {
      this.ended = this.ended.slice(this.ended.length - this.maxEnded);
    }
  }
}
