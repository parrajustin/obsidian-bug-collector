/**
 * Content hashing for bug-report archive names.
 *
 * SubtleCrypto is the web standard and is available in Electron and mobile
 * webviews (Obsidian's origin is a secure context). It can still be absent
 * (older webviews, non-secure contexts), so a pure-JS FNV-1a fallback keeps
 * naming working — a report must never fail to be written over its filename.
 */

import {WrapPromise} from 'standard-ts-lib/src/wrap_promise';
import {WrapToResult} from 'standard-ts-lib/src/wrap_to_result';

/** FNV-1a 32-bit, as 8 hex chars. Same construction as hanzi's card ids. */
export function fnv1aHex(data: Uint8Array, seed = 0x811c9dc5): string {
  let hash = seed >>> 0;
  for (const byte of data) {
    hash ^= byte;
    // Multiply by the FNV prime with 32-bit wraparound.
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Extend FNV-1a to an arbitrary number of hex chars by re-hashing with a
 * fresh seed per round — one 32-bit round only yields 8, and a report's file
 * name must not silently change width depending on which hash was used.
 */
function fnv1aHexOfLength(data: Uint8Array, length: number): string {
  let hex = '';
  let seed = 0x811c9dc5;
  while (hex.length < length) {
    const round = fnv1aHex(data, seed);
    hex += round;
    // Vary the seed so each round contributes different bits.
    seed = (parseInt(round, 16) ^ 0x9e3779b9) >>> 0;
  }
  return hex.slice(0, length);
}

/**
 * A short content hash: the first `length` hex chars of SHA-256, falling
 * back to FNV-1a. Never throws.
 */
export async function contentHash(
  data: Uint8Array,
  length = 12,
): Promise<string> {
  const subtle = WrapToResult(
    () => globalThis.crypto?.subtle,
    /*textForUnknown=*/ 'crypto.subtle unavailable',
  );
  if (subtle.ok && subtle.safeUnwrap() !== undefined) {
    const digest = await WrapPromise(
      subtle.safeUnwrap()!.digest('SHA-256', data as unknown as BufferSource),
      /*textForUnknown=*/ 'SHA-256 digest failed',
    );
    if (digest.ok) {
      const bytes = new Uint8Array(digest.safeUnwrap());
      let hex = '';
      for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
      return hex.slice(0, length);
    }
  }
  return fnv1aHexOfLength(data, length);
}

/**
 * Filename-safe UTC timestamp: `20260802T134501Z`. Colons and dots are not
 * safe across every sync target, so the ISO punctuation is stripped.
 */
export function fileTimestamp(ts: number): string {
  return new Date(ts).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
}
