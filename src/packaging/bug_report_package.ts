/**
 * Packages a composed bug report into a single `.tar.gz` artifact:
 *
 *   bug-report-<UTC timestamp>-<content hash>.tar.gz
 *     report.json        the report minus the bulk signal arrays
 *     logs.json          every log record in scope
 *     spans.json         every span record in scope
 *     metrics.json       every metric collection in scope
 *     screenshots/before.png, screenshots/after.png   (desktop only)
 *
 * Signals are split into their own members so a reader can open just the one
 * they care about, and so a huge metric dump does not bury the description.
 * The name carries the time (when) and a content hash (which report) so two
 * archives can never collide or be confused for one another.
 */

import {Ok, Result} from 'standard-ts-lib/src/result';
import {StatusError} from 'standard-ts-lib/src/status_error';
import {WrapToResult} from 'standard-ts-lib/src/wrap_to_result';
import {BugReport} from '../collector';
import {contentHash, fileTimestamp} from './hash';
import {Screenshot} from './screenshot';
import {TarEntry, createTarGz} from './tar';

export interface PackagedBugReport {
  /** File name, `bug-report-<time>-<hash>.tar.gz`. */
  fileName: string;
  archive: Uint8Array;
  /** The hash embedded in the name, for logging/correlation. */
  hash: string;
}

function jsonEntry(
  name: string,
  value: unknown,
  mtimeSeconds: number,
): Result<TarEntry, StatusError> {
  const json = WrapToResult(
    () => JSON.stringify(value, null, 2),
    /*textForUnknown=*/ `Failed to serialize ${name}`,
  );
  if (json.err) return json;
  return Ok({
    name,
    data: new TextEncoder().encode(json.safeUnwrap()),
    mtimeSeconds,
  });
}

/**
 * Build the archive for a report. Screenshots are optional — a report
 * without them (mobile, or a failed capture) still packages fine.
 */
export async function PackageBugReport(
  report: BugReport,
  screenshots: Screenshot[],
): Promise<Result<PackagedBugReport, StatusError>> {
  const mtimeSeconds = Math.floor(report.createdTs / 1000);
  // The manifest omits the bulk arrays — they are their own members — but
  // keeps their counts so a reader knows what to expect.
  const manifest = {
    id: report.id,
    createdTs: report.createdTs,
    createdIso: new Date(report.createdTs).toISOString(),
    description: report.description,
    group: report.group,
    plugin: report.plugin ?? null,
    counts: {
      logs: report.logs.length,
      spans: report.spans.length,
      metrics: report.metrics.length,
      screenshots: screenshots.length,
    },
    diagnostics: {
      malformedLines: report.malformedLines,
      unreadableFiles: report.unreadableFiles,
    },
  };

  const entries: TarEntry[] = [];
  for (const [name, value] of [
    ['report.json', manifest],
    ['logs.json', report.logs],
    ['spans.json', report.spans],
    ['metrics.json', report.metrics],
  ] as const) {
    const entry = jsonEntry(name, value, mtimeSeconds);
    if (entry.err) return entry;
    entries.push(entry.safeUnwrap());
  }
  for (const screenshot of screenshots) {
    entries.push({
      name: `screenshots/${screenshot.label}.png`,
      data: screenshot.png,
      mtimeSeconds: Math.floor(screenshot.capturedTs / 1000),
    });
  }

  const archive = await createTarGz(entries);
  if (archive.err) return archive;
  const bytes = archive.safeUnwrap();
  const hash = await contentHash(bytes);
  return Ok({
    fileName: `bug-report-${fileTimestamp(report.createdTs)}-${hash}.tar.gz`,
    archive: bytes,
    hash,
  });
}
