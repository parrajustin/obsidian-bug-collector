/**
 * Winston-compatible TransportStream base, ported from obsidian-drive-sync's
 * hand-rolled winston (browser-safe: logform + triple-beam only, no Node
 * streams). Differences from the drive-sync original:
 * - no @Span decorator on write() — the collector's own span pipeline feeds
 *   back into transports, so tracing every log write would loop.
 * - transform errors surface through an injectable onError hook instead of a
 *   hardcoded Notice (this module is generic; the plugin wires the Notice).
 */

import {LEVEL} from 'triple-beam';
import type {Format, TransformableInfo} from 'logform';
import type {Logger} from './logger';
import {WrapOptional} from 'standard-ts-lib/src/optional';
import {WrapToResult} from 'standard-ts-lib/src/wrap_to_result';
import {LevelNumber, LogLevel} from '../levels';

export type Levels = LogLevel;

export interface ExtendedTransformableinfo extends TransformableInfo {
  [LEVEL]?: Levels;
}

export interface WritableStreamOptions {
  format?: Format;
  level?: Levels;
  silent?: boolean;
  handleExceptions?: boolean;

  log?(info: ExtendedTransformableinfo): void;
  close?(): void;
  /** Where format/transform failures surface (default: console.error). */
  onError?(message: string): void;
}

export class TransportStream {
  format?: Format;
  level?: Levels;
  handleExceptions?: boolean;
  silent?: boolean;
  parent?: Logger;
  onError: (message: string) => void;

  public log?: (info: ExtendedTransformableinfo) => void;
  public close?: () => void;

  constructor(options: WritableStreamOptions) {
    this.format = options.format;
    this.level = options.level;
    this.handleExceptions = options.handleExceptions;
    this.silent = options.silent;
    this.onError =
      options.onError ??
      ((message: string) => {
        console.error(message);
      });

    if (options.log) this.log = options.log;
    if (options.close) this.close = options.close;
  }

  /** Writes the info object to our transport instance. */
  public write(info: ExtendedTransformableinfo): undefined {
    if (
      this.silent === true ||
      (info['exception'] === true && !(this.handleExceptions ?? false))
    ) {
      return;
    }

    // Prefer any explicit level set on the transport itself, falling back to
    // any level set on the parent logger.
    const level = this.level ?? this.parent?.level;
    const levelThreshold = WrapOptional(level);
    const messageLevel = WrapOptional(info[LEVEL]);
    const levelThresholdNumber = levelThreshold.andThen(levelRaw =>
      WrapOptional(LevelNumber[levelRaw]),
    );
    const messageLevelNumber = messageLevel.andThen(levelRaw =>
      WrapOptional(LevelNumber[levelRaw]),
    );
    const levelPassesThreshold = messageLevelNumber.merge(
      levelThresholdNumber,
      (msgNumber, thresholdNumber) => msgNumber >= thresholdNumber,
    );
    const log = WrapOptional(this.log);

    if (
      log.some &&
      (levelThreshold.none || levelPassesThreshold.valueOr(false))
    ) {
      const format = WrapOptional(this.format);
      if (format.none) {
        log.safeValue()(info);
        return;
      }

      const transform = WrapToResult(
        () =>
          format
            .safeValue()
            .transform(structuredClone(info), format.safeValue().options) as
            ExtendedTransformableinfo | false,
        /*textForUnknown=*/ 'Failed to transform log entry',
      );

      if (transform.err) {
        this.onError(`Log transform error: ${transform.val.toString()}`);
        return;
      }
      const output = transform.safeUnwrap();
      if (output === false) {
        this.onError('Log transform error: transformer returned false');
        return;
      }

      log.safeValue()(output);
    }
  }
}
