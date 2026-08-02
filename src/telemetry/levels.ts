/**
 * Winston-style log levels (ported from obsidian-drive-sync) plus their
 * mapping onto the OpenTelemetry SeverityNumber ranges:
 * TRACE 1-4, DEBUG 5-8, INFO 9-12, WARN 13-16, ERROR 17-20, FATAL 21-24.
 */

export const LOG_LEVELS = [
  'critical',
  'error',
  'warn',
  'info',
  'verbose',
  'debug',
  'silly',
] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Threshold ordering used by the winston-style logger/transports. */
export enum LevelNumber {
  critical = 6,

  error = 5,

  warn = 4,

  info = 3,

  debug = 2,

  verbose = 1,

  silly = 0,
}

/**
 * OTel SeverityNumber per level ('event' marks group/session lifecycle
 * records written by the collector itself — informational).
 */
export const LEVEL_SEVERITY_NUMBER: Record<LogLevel | 'event', number> = {
  silly: 1, // TRACE
  verbose: 4, // TRACE4
  debug: 5, // DEBUG
  info: 9, // INFO
  warn: 13, // WARN
  error: 17, // ERROR
  critical: 21, // FATAL
  event: 9, // INFO
};

export function severityText(level: LogLevel | 'event'): string {
  return level.toUpperCase();
}
