/**
 * Console transport, ported from obsidian-drive-sync. Writes formatted log
 * lines to the devtools console (or any injected console-like interface).
 */

import type {
  ExtendedTransformableinfo,
  WritableStreamOptions,
} from './winston/transport';
import {TransportStream} from './winston/transport';
import {WrapOptional} from 'standard-ts-lib/src/optional';
import {LEVEL, MESSAGE} from 'triple-beam';

interface OutputInterface {
  debug: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export interface BrowserConsoleOptions extends WritableStreamOptions {
  outputInterface?: OutputInterface;
}

const CONSOLE_METHODS: Record<string, keyof OutputInterface> = {
  critical: 'error',
  error: 'error',
  warn: 'warn',
  info: 'info',
  verbose: 'debug',
  debug: 'debug',
  silly: 'debug',
};

export class BrowserConsole extends TransportStream {
  private outputInterface: OutputInterface;

  constructor(opts: BrowserConsoleOptions = {}) {
    super(opts);

    this.outputInterface = opts.outputInterface ?? {
      debug: console.debug.bind(console),

      error: console.error.bind(console),

      info: console.info.bind(console),

      warn: console.warn.bind(console),
    };
  }

  public override log = (logEntry: ExtendedTransformableinfo) => {
    const message = logEntry[MESSAGE];
    const level = logEntry[LEVEL];
    const mappedMethod = WrapOptional(CONSOLE_METHODS[level ?? 'debug']);
    this.outputInterface[mappedMethod.valueOr('debug')](message);
  };
}
