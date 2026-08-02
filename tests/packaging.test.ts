/**
 * @jest-environment node
 *
 * Node environment: the tar/gzip path uses CompressionStream and crypto, and
 * the produced archive is verified by decompressing it with node's zlib —
 * an INDEPENDENT implementation, so a bug in our writer cannot hide behind a
 * matching bug in our reader.
 */

import {gunzipSync} from 'zlib';
import {createTar, createTarGz, gzip} from '../src/packaging/tar';
import {contentHash, fileTimestamp, fnv1aHex} from '../src/packaging/hash';

const encode = (text: string) => new TextEncoder().encode(text);
const T0 = Date.UTC(2026, 7, 2, 13, 45, 1);

/** Read a NUL/space-terminated ASCII field out of a tar header. */
function field(block: Uint8Array, offset: number, length: number): string {
  const bytes = block.slice(offset, offset + length);
  const end = bytes.findIndex(b => b === 0 || b === 0x20);
  return new TextDecoder().decode(end === -1 ? bytes : bytes.slice(0, end));
}

describe('createTar', () => {
  it('writes a ustar header whose checksum validates', () => {
    const tar = createTar([
      {name: 'report.json', data: encode('{"a":1}'), mtimeSeconds: 1},
    ]).unwrapOr(new Uint8Array());
    const header = tar.slice(0, 512);

    expect(field(header, 0, 100)).toBe('report.json');
    expect(field(header, 257, 6)).toBe('ustar');
    expect(parseInt(field(header, 124, 12), 8)).toBe(7); // size
    expect(String.fromCharCode(header[156]!)).toBe('0'); // regular file

    // Recompute the checksum with the field blanked, as the format requires.
    const stored = parseInt(field(header, 148, 8), 8);
    const recomputed = header.reduce(
      (sum, byte, i) => sum + (i >= 148 && i < 156 ? 0x20 : byte),
      0,
    );
    expect(stored).toBe(recomputed);
  });

  it('pads entries to 512 bytes and terminates with two zero blocks', () => {
    const tar = createTar([
      {name: 'a.txt', data: encode('x'), mtimeSeconds: 0},
    ]).unwrapOr(new Uint8Array());
    // header + one padded data block + two terminator blocks
    expect(tar.length).toBe(512 * 4);
    expect(tar.slice(512 * 2).every(byte => byte === 0)).toBe(true);
  });

  it('rejects a name too long for the ustar header', () => {
    const result = createTar([
      {name: 'x'.repeat(101), data: encode('y'), mtimeSeconds: 0},
    ]);
    expect(result.err).toBe(true);
  });
});

describe('gzip / createTarGz', () => {
  it('produces output node can gunzip', async () => {
    const compressed = await gzip(encode('hello bug collector'));
    expect(compressed.ok).toBe(true);
    const round = gunzipSync(
      Buffer.from(compressed.unwrapOr(new Uint8Array())),
    );
    expect(round.toString('utf8')).toBe('hello bug collector');
  });

  it('produces a real .tar.gz whose members survive a round trip', async () => {
    const archive = await createTarGz([
      {name: 'report.json', data: encode('{"id":"abc"}'), mtimeSeconds: 10},
      {
        name: 'screenshots/before.png',
        data: new Uint8Array([1, 2, 3]),
        mtimeSeconds: 10,
      },
    ]);
    expect(archive.ok).toBe(true);

    const tar = new Uint8Array(
      gunzipSync(Buffer.from(archive.unwrapOr(new Uint8Array()))),
    );
    // First member: name + content.
    expect(field(tar, 0, 100)).toBe('report.json');
    expect(new TextDecoder().decode(tar.slice(512, 512 + 12))).toBe(
      '{"id":"abc"}',
    );
    // Second member starts on the next 512 boundary after the padded first.
    expect(field(tar, 1024, 100)).toBe('screenshots/before.png');
    expect([...tar.slice(1536, 1539)]).toEqual([1, 2, 3]);
  });
});

describe('hash + timestamp naming', () => {
  it('hashes content stably and differently for different content', async () => {
    const a = await contentHash(encode('one'));
    const b = await contentHash(encode('one'));
    const c = await contentHash(encode('two'));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{12}$/);
  });

  it('falls back to FNV-1a when SubtleCrypto is unavailable', async () => {
    const realCrypto = globalThis.crypto;
    // @ts-expect-error deliberately removing the global for this test
    delete globalThis.crypto;
    const hashed = await contentHash(encode('one'), 8);
    expect(hashed).toBe(fnv1aHex(encode('one')));
    // The fallback must honor the requested width, not silently return 8.
    expect(await contentHash(encode('one'), 12)).toHaveLength(12);
    globalThis.crypto = realCrypto;
  });

  it('formats a filename-safe UTC timestamp', () => {
    expect(fileTimestamp(T0)).toBe('20260802T134501Z');
    expect(fileTimestamp(T0)).not.toContain(':');
  });
});
