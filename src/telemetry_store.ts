import {App} from 'obsidian';
import {
  FileSystemType,
  FileUtil,
} from 'standard-obsidian-lib/src/filesystem/file_util';
import {Ok, Result, StatusResult} from 'standard-ts-lib/src/result';
import {ErrorCode, StatusError} from 'standard-ts-lib/src/status_error';
import {InjectStatusMsg} from 'standard-ts-lib/src/status_util/inject_status_msg';
import {WrapPromise} from 'standard-ts-lib/src/wrap_promise';
import {
  TelemetryEnvelope,
  envelopeTs,
  parseTelemetryFileContent,
  serializeEnvelope,
} from './telemetry/records';

export const LOG_FILE_PREFIX = 'bug-collector-logs-';
export const LOG_FILE_SUFFIX = '.ndjson';
const LOG_FILE_REGEX = /^bug-collector-logs-(\d{4}-\d{2}-\d{2})\.ndjson$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC calendar day (YYYY-MM-DD) a timestamp falls on. */
export function dayKeyForTs(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export function logFilePathForDay(folderPath: string, dayKey: string): string {
  return `${folderPath}/${LOG_FILE_PREFIX}${dayKey}${LOG_FILE_SUFFIX}`;
}

export interface ReadTelemetry {
  records: TelemetryEnvelope[];
  /** Corrupt lines skipped while parsing. */
  malformedLines: number;
  /** Files that exist but could not be read; their records are lost. */
  unreadableFiles: string[];
}

export interface PruneResult {
  deletedFiles: string[];
}

/**
 * Buffered, day-partitioned NDJSON storage for telemetry records (logs,
 * spans and metrics share the day files, enveloped by signal).
 *
 * Records buffer in memory and are appended to their UTC day's file on
 * `flush()`. One file per day keeps the store failure tolerant: a corrupted
 * file costs at most one day of telemetry, and retention is a cheap
 * delete-by-filename (`pruneOldFiles`).
 */
export class TelemetryStore {
  private buffer: TelemetryEnvelope[] = [];
  // Flushes chain behind each other so two concurrent flushes can never
  // interleave their read-modify-write cycles on the same day file.
  private flushChain: Promise<StatusResult<StatusError>> =
    Promise.resolve(Ok());

  constructor(
    private readonly app: App,
    private readonly folderPath: string,
  ) {}

  append(record: TelemetryEnvelope): void {
    this.buffer.push(record);
  }

  pendingCount(): number {
    return this.buffer.length;
  }

  /** Write all buffered records to their day files. */
  flush(): Promise<StatusResult<StatusError>> {
    this.flushChain = this.flushChain.then(() => this.flushNow());
    return this.flushChain;
  }

  /**
   * Read every stored record whose timestamp falls in [startTs, endTs].
   * Best-effort by design: a missing/unreadable day file is reported in the
   * result instead of failing the whole read — a bug report built from a
   * partially damaged archive is still a useful bug report.
   */
  async readRecordsBetween(
    startTs: number,
    endTs: number,
  ): Promise<ReadTelemetry> {
    const records: TelemetryEnvelope[] = [];
    let malformedLines = 0;
    const unreadableFiles: string[] = [];
    const startDay = Math.floor(startTs / DAY_MS);
    const endDay = Math.floor(endTs / DAY_MS);
    for (let day = startDay; day <= endDay; day++) {
      const path = logFilePathForDay(
        this.folderPath,
        dayKeyForTs(day * DAY_MS),
      );
      const content = await FileUtil.fetchFile(
        this.app,
        path,
        FileSystemType.OBSIDIAN,
      );
      if (content.err) {
        // Days with no telemetry simply have no file.
        if (content.val.errorCode !== ErrorCode.NOT_FOUND) {
          unreadableFiles.push(path);
        }
        continue;
      }
      const parsed = parseTelemetryFileContent(
        new TextDecoder().decode(content.safeUnwrap()),
      );
      malformedLines += parsed.malformedLines;
      for (const record of parsed.records) {
        const ts = envelopeTs(record);
        if (ts >= startTs && ts <= endTs) records.push(record);
      }
    }
    return {records, malformedLines, unreadableFiles};
  }

  /**
   * Delete telemetry files whose day is older than `retentionDays` before
   * `nowTs`. This is the 14-day retention: debug info is never uploaded by
   * itself and is dropped entirely once it ages out.
   */
  async pruneOldFiles(
    retentionDays: number,
    nowTs: number,
  ): Promise<Result<PruneResult, StatusError>> {
    const listing = await WrapPromise(
      this.app.vault.adapter.list(this.folderPath),
      /*textForUnknown=*/ `Failed to list log folder "${this.folderPath}"`,
    );
    if (listing.err) {
      // The folder does not exist until the first flush creates it — there
      // is nothing to prune yet.
      return Ok({deletedFiles: []});
    }
    const cutoffKey = dayKeyForTs(nowTs - retentionDays * DAY_MS);
    const deletedFiles: string[] = [];
    for (const filePath of listing.safeUnwrap().files) {
      const baseName = filePath.split('/').pop() ?? '';
      const match = LOG_FILE_REGEX.exec(baseName);
      if (match === null || match[1]! >= cutoffKey) continue;
      const deletion = await FileUtil.deleteFile(
        this.app,
        filePath,
        FileSystemType.OBSIDIAN,
      );
      if (deletion.err) {
        return deletion.mapErr(error =>
          error.with(InjectStatusMsg('Failed to prune old log file')),
        );
      }
      deletedFiles.push(filePath);
    }
    return Ok({deletedFiles});
  }

  private async flushNow(): Promise<StatusResult<StatusError>> {
    if (this.buffer.length === 0) return Ok();
    const pending = this.buffer;
    this.buffer = [];
    const byDay = new Map<string, TelemetryEnvelope[]>();
    for (const record of pending) {
      const dayKey = dayKeyForTs(envelopeTs(record));
      const dayRecords = byDay.get(dayKey) ?? [];
      dayRecords.push(record);
      byDay.set(dayKey, dayRecords);
    }
    const days = [...byDay.keys()].sort();
    for (let i = 0; i < days.length; i++) {
      const dayRecords = byDay.get(days[i]!)!;
      const written = await this.appendToDayFile(days[i]!, dayRecords);
      if (written.err) {
        // Re-queue everything not yet written (this day and later ones) so a
        // transient write failure loses nothing; the next flush retries.
        const requeue = days.slice(i).flatMap(day => byDay.get(day)!);
        this.buffer = [...requeue, ...this.buffer];
        return written;
      }
    }
    return Ok();
  }

  private async appendToDayFile(
    dayKey: string,
    records: TelemetryEnvelope[],
  ): Promise<StatusResult<StatusError>> {
    const path = logFilePathForDay(this.folderPath, dayKey);
    const existing = await FileUtil.fetchFile(
      this.app,
      path,
      FileSystemType.OBSIDIAN,
    );
    let previousContent = '';
    if (existing.ok) {
      previousContent = new TextDecoder().decode(existing.safeUnwrap());
    } else if (existing.val.errorCode !== ErrorCode.NOT_FOUND) {
      return existing.mapErr(error =>
        error.with(InjectStatusMsg('Failed to read log file before append')),
      );
    }
    const lines = records.map(serializeEnvelope).join('\n') + '\n';
    return FileUtil.writeToFile(
      this.app,
      path,
      new TextEncoder().encode(previousContent + lines),
      FileSystemType.OBSIDIAN,
    );
  }
}
