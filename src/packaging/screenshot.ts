/**
 * Screenshot capture for bug reports.
 *
 * Desktop Obsidian is Electron, whose webContents can capture the window;
 * mobile is a Capacitor webview with no such API. So this is strictly
 * best-effort: it is reached only via `window.require` behind a
 * `Platform.isDesktop` guard (the same escape hatch BRAT uses for `os`), the
 * whole path is wrapped, and any failure yields None rather than blocking
 * the bug report. A report without screenshots is still a useful report.
 */

import {Platform} from 'obsidian';
import {None, Optional, Some} from 'standard-ts-lib/src/optional';
import {WrapPromise} from 'standard-ts-lib/src/wrap_promise';
import {WrapToResult} from 'standard-ts-lib/src/wrap_to_result';

/** The slice of Electron's API we need, structurally typed. */
interface CapturableWebContents {
  capturePage(): Promise<{toPNG(): Uint8Array}>;
}
interface ElectronLike {
  remote?: {getCurrentWebContents?: () => CapturableWebContents};
  getCurrentWebContents?: () => CapturableWebContents;
}

export interface Screenshot {
  /** Archive-friendly label, e.g. 'before' / 'after'. */
  label: string;
  png: Uint8Array;
  capturedTs: number;
}

/**
 * Capture the Obsidian window as PNG bytes. Returns None on mobile, when
 * Electron's remote bridge is unavailable, or on any capture failure.
 */
export async function CaptureScreenshot(
  label: string,
  nowTs: number,
): Promise<Optional<Screenshot>> {
  if (!Platform.isDesktop) return None;

  // window.require is Obsidian's desktop-only bridge; it does not exist on
  // mobile, which is why this is unreachable there.
  const electronResult = WrapToResult(
    () =>
      (window as unknown as {require?: (id: string) => ElectronLike}).require?.(
        'electron',
      ),
    /*textForUnknown=*/ 'electron module unavailable',
  );
  if (electronResult.err) return None;
  const electron = electronResult.safeUnwrap();
  if (electron === undefined) return None;

  // Obsidian has exposed the remote bridge in both shapes across versions.
  const getWebContents =
    electron.remote?.getCurrentWebContents ?? electron.getCurrentWebContents;
  if (getWebContents === undefined) return None;

  const webContents = WrapToResult(
    () => getWebContents(),
    /*textForUnknown=*/ 'getCurrentWebContents() failed',
  );
  if (webContents.err) return None;

  const captured = await WrapPromise(
    webContents.safeUnwrap().capturePage(),
    /*textForUnknown=*/ 'capturePage() failed',
  );
  if (captured.err) return None;

  const png = WrapToResult(
    () => captured.safeUnwrap().toPNG(),
    /*textForUnknown=*/ 'toPNG() failed',
  );
  if (png.err) return None;
  const bytes = png.safeUnwrap();
  if (bytes.length === 0) return None;

  return Some({label, png: new Uint8Array(bytes), capturedTs: nowTs});
}
