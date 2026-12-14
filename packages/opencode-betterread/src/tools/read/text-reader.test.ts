import { expect, test } from 'bun:test';
import { type FileHandle, open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createTempTracker } from '@better-opencode/internal/test/workspace';
import { FAST_PATH_MAX_BYTES, MAX_LINE_LENGTH } from './constants';
import { readTextWindow } from './text-reader';

const { createDir } = createTempTracker();
async function read(
  contents: string,
  offset: number,
  limit: number,
  countAll = false,
) {
  const file = path.join(createDir(), 'text');
  await writeFile(file, contents);
  const handle = await open(file, 'r');
  try {
    return await readTextWindow(handle, offset, limit, {
      size: Buffer.byteLength(contents),
      countAll,
    });
  } finally {
    await handle.close();
  }
}

test('counts a split CRLF once and bounds negative windows at the counted EOF', async () => {
  const file = `${'x'.repeat(FAST_PATH_MAX_BYTES - 1)}\r\nβ\r\n\nlast`;
  expect(await read(file, -3, 2)).toMatchObject({
    lines: ['β', ''],
    startLine: 2,
    endLine: 3,
    totalLines: 4,
    hasMore: true,
  });
  expect((await read(file, -1, 1)).lines).toEqual(['last']);
  expect((await read('one\r', Number.MIN_SAFE_INTEGER, 1)).lines).toEqual([
    'one',
  ]);

  const initial = Buffer.from('one\nlast');
  const changed = (after: string) => {
    let source = initial;
    const handle = {
      read: async (
        buffer: Buffer,
        start: number,
        length: number,
        position: number,
      ) => {
        const bytesRead = source.copy(
          buffer,
          start,
          position,
          position + length,
        );
        if (!bytesRead) source = Buffer.from(after);
        return { bytesRead };
      },
    } as FileHandle;
    return readTextWindow(handle, -1, 4096, { size: initial.length });
  };
  expect(await changed('one\nlast extended\nmore\n')).toMatchObject({
    lines: ['last'],
    endLine: 2,
    totalLines: 2,
    hasMore: false,
  });
  await expect(changed('one\n')).rejects.toThrow(/file changed/i);
});

test('stops after an abort during the first read', async () => {
  const controller = new AbortController();
  let reads = 0;
  const handle = {
    read: async (buffer: Buffer) => {
      reads++;
      buffer[0] = 0x61;
      controller.abort();
      return { bytesRead: 1 };
    },
  } as FileHandle;
  await expect(
    readTextWindow(handle, 1, 10, { size: 4 }, controller.signal),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(reads).toBe(1);
});

test('counts all fast-path lines without a phantom final line', async () => {
  const file = 'one\rtwo\rthree\rfour\r';
  expect(await read(file, 2, 2, true)).toMatchObject({
    lines: ['two', 'three'],
    endLine: 3,
    totalLines: 4,
    hasMore: true,
  });
  expect(await read(file, 4, 1)).toMatchObject({
    lines: ['four'],
    totalLines: 4,
    hasMore: false,
  });
});

test('streams a deep window without duplicating records or decoding a giant suffix', async () => {
  const lines = Array.from(
    { length: 520 },
    (_, i) => `line-${i + 1}:${'x'.repeat(2048)}`,
  );
  expect(await read(lines.join('\n'), 510, 3)).toMatchObject({
    lines: lines.slice(509, 512),
    endLine: 512,
    totalLines: undefined,
    hasMore: true,
  });
  const giant = await read(
    `${'x'.repeat(FAST_PATH_MAX_BYTES + 4096)}\nsecond\n`,
    1,
    1,
  );
  expect(giant.lines).toEqual([`${'x'.repeat(MAX_LINE_LENGTH)}…`]);
  expect(giant).toMatchObject({
    truncatedByLineLength: true,
    truncatedByBytes: false,
    hasMore: true,
    totalLines: undefined,
  });
});

test('keeps line breaks and UTF-8 sequences split across short reads', async () => {
  const bytes = Buffer.from(
    `a€\r\nb😀\r\r\n${'€'.repeat(MAX_LINE_LENGTH + 4)}\ntail\r`,
  );
  const size = bytes.length;
  for (const step of [1, 2, 3]) {
    const handle = {
      read: async (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ) => ({
        bytesRead: bytes.copy(
          buffer,
          offset,
          position,
          position + Math.min(length, step),
        ),
      }),
    } as FileHandle;
    const all = await readTextWindow(handle, 1, 10, { countAll: true, size });
    expect(all.lines).toEqual([
      'a€',
      'b😀',
      '',
      `${'€'.repeat(MAX_LINE_LENGTH)}…`,
      'tail',
    ]);
    expect(all).toMatchObject({ totalLines: 5, truncatedByLineLength: true });
    const page = await readTextWindow(handle, 2, 2, { size });
    expect(page).toMatchObject({
      lines: ['b😀', ''],
      hasMore: true,
      totalLines: undefined,
    });
  }
});

test('scans sparse line-break kinds in linear time', async () => {
  for (const [contents, total] of [
    ['\n'.repeat(8 * 1024 * 1024), 8 * 1024 * 1024],
    [`${'\n'.repeat(65535)}\r`.repeat(64), 64 * 65535 + 1],
    [`${'\r'.repeat(65535)}\n`.repeat(64), 64 * 65535],
  ] as const) {
    const result = await read(contents, total - 1, 5);
    expect(result).toMatchObject({
      lines: ['', ''],
      totalLines: total,
      hasMore: false,
    });
  }
}, 4000);
