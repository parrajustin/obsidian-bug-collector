/**
 * A minimal TAR writer plus gzip, built on web standards only.
 *
 * Obsidian mobile has no Node runtime, so `zlib`/`tar` are unavailable —
 * gzip comes from `CompressionStream('gzip')`, which exists in Electron and
 * in mobile webviews. Output is a plain ustar archive: the same shape the
 * BRAT fork's extractor reads, and what `tar -xzf` expects.
 */

import {Err, Ok, Result} from 'standard-ts-lib/src/result';
import {
  StatusError,
  UnimplementedError,
} from 'standard-ts-lib/src/status_error';
import {WrapPromise} from 'standard-ts-lib/src/wrap_promise';
import {WrapToResult} from 'standard-ts-lib/src/wrap_to_result';

const BLOCK_SIZE = 512;

export interface TarEntry {
  /** Path inside the archive (≤100 bytes; longer names are rejected). */
  name: string;
  data: Uint8Array;
  /** Modification time in SECONDS since epoch. */
  mtimeSeconds: number;
}

/** Write an octal field, NUL-terminated, exactly as ustar expects. */
function writeOctal(
  header: Uint8Array,
  offset: number,
  length: number,
  value: number,
): void {
  // length-1 digits + a trailing NUL.
  const text = value.toString(8).padStart(length - 1, '0');
  for (let i = 0; i < length - 1; i++) {
    header[offset + i] = text.charCodeAt(i);
  }
  header[offset + length - 1] = 0;
}

function writeAscii(
  header: Uint8Array,
  offset: number,
  length: number,
  value: string,
): void {
  for (let i = 0; i < value.length && i < length; i++) {
    header[offset + i] = value.charCodeAt(i);
  }
}

/**
 * Build one 512-byte ustar header. The checksum is computed over the header
 * with its own checksum field read as spaces — the format's quirk.
 */
function buildHeader(entry: TarEntry): Result<Uint8Array, StatusError> {
  const nameBytes = new TextEncoder().encode(entry.name);
  if (nameBytes.length > 100) {
    return Err(
      UnimplementedError(
        `Archive entry name too long (${nameBytes.length} > 100): ${entry.name}`,
      ),
    );
  }
  const header = new Uint8Array(BLOCK_SIZE);
  header.set(nameBytes, 0);
  writeOctal(header, 100, 8, 0o644); // mode
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, entry.data.length); // size
  writeOctal(header, 136, 12, Math.max(0, Math.floor(entry.mtimeSeconds)));
  // checksum field starts as spaces while the sum is taken
  for (let i = 148; i < 156; i++) header[i] = 0x20;
  header[156] = '0'.charCodeAt(0); // typeflag: regular file
  writeAscii(header, 257, 6, 'ustar');
  header[263] = '0'.charCodeAt(0); // version "00"
  header[264] = '0'.charCodeAt(0);

  let checksum = 0;
  for (const byte of header) checksum += byte;
  // 6 octal digits, NUL, then a space — the historical layout.
  const checksumText = checksum.toString(8).padStart(6, '0');
  for (let i = 0; i < 6; i++) {
    header[148 + i] = checksumText.charCodeAt(i);
  }
  header[154] = 0;
  header[155] = 0x20;
  return Ok(header);
}

/** Pack entries into an uncompressed TAR archive. */
export function createTar(
  entries: TarEntry[],
): Result<Uint8Array, StatusError> {
  const blocks: Uint8Array[] = [];
  let total = 0;
  for (const entry of entries) {
    const header = buildHeader(entry);
    if (header.err) return header;
    blocks.push(header.safeUnwrap());
    blocks.push(entry.data);
    const remainder = entry.data.length % BLOCK_SIZE;
    if (remainder !== 0) {
      blocks.push(new Uint8Array(BLOCK_SIZE - remainder));
    }
    total += BLOCK_SIZE + entry.data.length;
    if (remainder !== 0) total += BLOCK_SIZE - remainder;
  }
  // Two zero blocks terminate the archive.
  blocks.push(new Uint8Array(BLOCK_SIZE * 2));
  total += BLOCK_SIZE * 2;

  const archive = new Uint8Array(total);
  let offset = 0;
  for (const block of blocks) {
    archive.set(block, offset);
    offset += block.length;
  }
  return Ok(archive);
}

/**
 * Gzip a buffer with the web-standard CompressionStream. Do NOT await the
 * writer before draining the readable — the write promise only settles once
 * the output is consumed, so awaiting first deadlocks (the same gotcha the
 * hanzi plugin hit inflating its dictionary).
 */
export async function gzip(
  data: Uint8Array,
): Promise<Result<Uint8Array, StatusError>> {
  const streamResult = WrapToResult(
    () => new CompressionStream('gzip'),
    /*textForUnknown=*/ 'CompressionStream("gzip") is unavailable',
  );
  if (streamResult.err) return streamResult;
  const stream = streamResult.safeUnwrap();

  const writer = stream.writable.getWriter();
  // Errors surface through the read side; swallow here so a failure cannot
  // double-fire as an unhandled rejection.
  void writer.write(data as unknown as BufferSource).catch(() => {});
  void writer.close().catch(() => {});

  const chunks: Uint8Array[] = [];
  const reader = stream.readable.getReader();
  for (;;) {
    const next = await WrapPromise(
      reader.read(),
      /*textForUnknown=*/ 'Failed to read gzip output',
    );
    if (next.err) return next;
    const {done, value} = next.safeUnwrap();
    if (done) break;
    if (value !== undefined) chunks.push(value);
  }

  let length = 0;
  for (const chunk of chunks) length += chunk.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return Ok(out);
}

/** Pack entries into a gzipped TAR archive. */
export async function createTarGz(
  entries: TarEntry[],
): Promise<Result<Uint8Array, StatusError>> {
  const tar = createTar(entries);
  if (tar.err) return tar;
  return gzip(tar.safeUnwrap());
}
