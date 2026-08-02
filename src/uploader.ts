import {requestUrl} from 'obsidian';
import {Err, Ok, StatusResult} from 'standard-ts-lib/src/result';
import {StatusError, UnavailableError} from 'standard-ts-lib/src/status_error';
import {WrapPromise} from 'standard-ts-lib/src/wrap_promise';
import {WrapToResult} from 'standard-ts-lib/src/wrap_to_result';
import {BugReport} from './collector';

/**
 * POST a bug report to the configured server. Uses Obsidian's `requestUrl`
 * (no CORS restrictions, works on mobile). Only bug reports are ever
 * uploaded — continuous debug logs stay local until they age out.
 */
export async function uploadBugReport(
  serverUrl: string,
  report: BugReport,
): Promise<StatusResult<StatusError>> {
  const body = WrapToResult(
    () => JSON.stringify(report),
    /*textForUnknown=*/ 'Failed to serialize bug report for upload',
  );
  if (body.err) return body;
  const response = await WrapPromise(
    requestUrl({
      url: serverUrl,
      method: 'POST',
      contentType: 'application/json',
      body: body.safeUnwrap(),
      throw: false,
    }),
    /*textForUnknown=*/ `Failed to upload bug report to "${serverUrl}"`,
  );
  if (response.err) return response;
  const status = response.safeUnwrap().status;
  if (status < 200 || status >= 300) {
    return Err(
      UnavailableError(`Bug report upload failed with HTTP ${status}`),
    );
  }
  return Ok();
}
