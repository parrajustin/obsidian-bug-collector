/**
 * Winston-compatible Logger, ported from obsidian-drive-sync's hand-rolled
 * winston. Formats come from logform; transports are TransportStream
 * subclasses. Generic: errors surface through the onError hook (the plugin
 * wires it to a Notice), never through throws.
 */

import type {Format} from 'logform';
import {LEVEL, MESSAGE} from 'triple-beam';
import {
  type ExtendedTransformableinfo,
  type TransportStream,
} from './transport';
import {LevelNumber, LogLevel} from '../levels';
import {WrapOptional} from 'standard-ts-lib/src/optional';
import {WrapToResult} from 'standard-ts-lib/src/wrap_to_result';

export interface LoggerOptions {
  silent?: boolean;
  format?: Format;
  level?: LogLevel;
  defaultMeta?: Record<string, string | number | boolean>;
  transports: TransportStream[];
  /** Where format/transform failures surface (default: console.error). */
  onError?(message: string): void;
}

export class Logger {
  public silent?: boolean;
  public format?: Format;
  public level?: LogLevel;
  public defaultMeta?: Record<string, string | number | boolean>;
  public transports: TransportStream[];
  public onError: (message: string) => void;

  constructor(options: LoggerOptions) {
    this.silent = options.silent;
    this.format = options.format;
    this.level = options.level;
    this.defaultMeta = options.defaultMeta;
    this.transports = options.transports;
    this.onError =
      options.onError ??
      ((message: string) => {
        console.error(message);
      });

    for (const transport of this.transports) {
      transport.parent = this;
    }
  }

  public critical(message: string, meta?: Record<string, unknown>): void {
    this.log('critical', message, meta);
  }
  public crit(message: string, meta?: Record<string, unknown>): void {
    this.critical(message, meta);
  }

  public error(message: string, meta?: Record<string, unknown>): void {
    this.log('error', message, meta);
  }

  public warn(message: string, meta?: Record<string, unknown>): void {
    this.log('warn', message, meta);
  }

  public info(message: string, meta?: Record<string, unknown>): void {
    this.log('info', message, meta);
  }

  public verbose(message: string, meta?: Record<string, unknown>): void {
    this.log('verbose', message, meta);
  }

  public debug(message: string, meta?: Record<string, unknown>): void {
    this.log('debug', message, meta);
  }

  public silly(message: string, meta?: Record<string, unknown>): void {
    this.log('silly', message, meta);
  }

  public log(
    level: LogLevel,
    message: string,
    meta?: Record<string, unknown>,
  ): void {
    if (this.silent === true) {
      return;
    }

    const levelThreshold = WrapOptional(this.level);
    const levelThresholdNumber = levelThreshold.andThen(levelRaw =>
      WrapOptional(LevelNumber[levelRaw]),
    );
    const currentLevelNumber = LevelNumber[level];
    const passesLevel = levelThresholdNumber.andThen(
      threshold => currentLevelNumber >= threshold,
    );
    if (!passesLevel.valueOr(true)) {
      // This logging level does not pass the threshold.
      return;
    }

    const info = {
      level,
      message,
      ...this.defaultMeta,
      ...meta,
      [LEVEL]: level,
      [MESSAGE]: message,
    };
    let formattedInfo = info as ExtendedTransformableinfo;
    const format = WrapOptional(this.format);
    if (format.some) {
      const transform = WrapToResult(
        () =>
          format
            .safeValue()
            .transform(structuredClone(info), format.safeValue().options) as
            false | ExtendedTransformableinfo,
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
      formattedInfo = output;
      // structuredClone drops symbol keys; restore them so transports can
      // read the message level.
      formattedInfo[LEVEL] = level;
      if (formattedInfo[MESSAGE] === undefined) {
        formattedInfo[MESSAGE] = message;
      }
    }

    for (const transport of this.transports) {
      transport.write(formattedInfo);
    }
  }
}
