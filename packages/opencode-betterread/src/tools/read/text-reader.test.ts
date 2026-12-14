/// <reference types="bun-types" />
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FAST_PATH_MAX_BYTES, MAX_LINE_LENGTH } from './constants';
import { readTextWindow } from './text-reader';

const tempDirs: string[] = [];

async function createTempFile(contents: string): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'betterread-text-'));
  tempDirs.push(directory);
  const filePath = path.join(directory, 'sample.txt');
  await writeFile(filePath, contents, 'utf8');
  return filePath;
}

async function createLargeTempFile(): Promise<string> {
  const filler = 'x'.repeat(2048);
  const sampleLine = `line-1:${filler}`;
  const bytesPerLine = Buffer.byteLength(`${sampleLine}\n`, 'utf8');
  const lineCount = Math.ceil(
    (FAST_PATH_MAX_BYTES + bytesPerLine) / bytesPerLine,
  );
  const contents = `${Array.from(
    { length: lineCount },
    (_, index) => `line-${index + 1}:${filler}`,
  ).join('\n')}\n`;

  return createTempFile(contents);
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function readWindowFromFile(
  filePath: string,
  offset: number,
  limit: number,
  options: { countAll?: boolean } = {},
) {
  const handle = await open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    return await readTextWindow(handle, offset, limit, {
      size,
      countAll: options.countAll ?? size <= FAST_PATH_MAX_BYTES,
    });
  } finally {
    await handle.close();
  }
}

async function readWindow(
  contents: string,
  offset: number,
  limit: number,
  options: { countAll?: boolean } = {},
) {
  return readWindowFromFile(
    await createTempFile(contents),
    offset,
    limit,
    options,
  );
}

describe('readTextWindow', () => {
  test('counts a split CRLF once and pages forward from a negative offset', async () => {
    const file = await createTempFile(
      `${'x'.repeat(FAST_PATH_MAX_BYTES - 1)}\r\nβ\r\n\nlast`,
    );
    const page = await readWindowFromFile(file, -3, 2);
    expect(page).toMatchObject({
      lines: ['β', ''],
      startLine: 2,
      endLine: 3,
      totalLines: 4,
      hasMore: true,
    });
    expect((await readWindowFromFile(file, -1, 1)).lines).toEqual(['last']);
    expect(
      (await readWindow('one\r', Number.MIN_SAFE_INTEGER, 1)).lines,
    ).toEqual(['one']);
  });

  test('stops reading immediately when aborted during the first read', async () => {
    const controller = new AbortController();
    let reads = 0;
    const handle = {
      read: async (buffer: Buffer) => {
        reads += 1;
        if (reads === 1) controller.abort();
        const bytesRead = reads < 4 ? 1 : 0;
        if (bytesRead) buffer[0] = 0x61;
        return { buffer, bytesRead };
      },
    } as any;
    const error = await readTextWindow(
      handle,
      1,
      10,
      { size: 4 },
      controller.signal,
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(reads).toBe(1);
    expect(error).toMatchObject({ name: 'AbortError' });
  });

  test('reads a selected window with total lines on fast path', async () => {
    const result = await readWindow('one\ntwo\nthree\nfour\n', 2, 2);

    expect(result.startLine).toBe(2);
    expect(result.endLine).toBe(3);
    expect(result.totalLines).toBe(4);
    expect(result.lines).toEqual(['two', 'three']);
    expect(result.hasMore).toBe(true);
  });

  test('does not invent a phantom final line for trailing newlines', async () => {
    const result = await readWindow('one\ntwo\n', 2, 2);

    expect(result.startLine).toBe(2);
    expect(result.endLine).toBe(2);
    expect(result.totalLines).toBe(2);
    expect(result.lines).toEqual(['two']);
    expect(result.hasMore).toBe(false);
  });

  test('preserves blank lines and trailing spaces inside the selected window', async () => {
    const result = await readWindow(' alpha  \n\n beta  \n', 1, 3);

    expect(result.lines).toEqual([' alpha  ', '', ' beta  ']);
    expect(result.endLine).toBe(3);
    expect(result.totalLines).toBe(3);
  });

  test('supports CR-only line endings in the fast path', async () => {
    const result = await readWindow('one\rtwo\rthree\r', 2, 2);

    expect(result.lines).toEqual(['two', 'three']);
    expect(result.startLine).toBe(2);
    expect(result.endLine).toBe(3);
    expect(result.totalLines).toBe(3);
  });

  test('truncates very long lines for model safety', async () => {
    const result = await readWindow(`${'x'.repeat(5000)}\n`, 1, 1);
    const [line] = result.lines;

    expect(line.length).toBeGreaterThan(4000);
    expect(line.endsWith('…')).toBe(true);
    expect(result.truncatedByLineLength).toBe(true);
    expect(result.truncatedByBytes).toBe(false);
    expect(result.hasMore).toBe(false);
  });

  test('streams large files without duplicating lines and respects offset and limit', async () => {
    const filePath = await createLargeTempFile();
    const result = await readWindowFromFile(filePath, 120, 3);
    const filler = 'x'.repeat(2048);

    expect(result.lines).toEqual([
      `line-120:${filler}`,
      `line-121:${filler}`,
      `line-122:${filler}`,
    ]);
    expect(result.startLine).toBe(120);
    expect(result.endLine).toBe(122);
    expect(result.hasMore).toBe(true);
    expect(result.totalLines).toBeUndefined();
  });

  test('supports CRLF, LF, and CR line endings in the streaming path', async () => {
    const result = await readWindow('one\r\ntwo\nthree\rfour\r\n', 2, 3, {
      countAll: false,
    });

    expect(result.lines).toEqual(['two', 'three', 'four']);
    expect(result.startLine).toBe(2);
    expect(result.endLine).toBe(4);
    expect(result.totalLines).toBe(4);
    expect(result.hasMore).toBe(false);
  });

  test('streams giant physical lines without retaining the whole line', async () => {
    const result = await readWindow(
      `${'x'.repeat(FAST_PATH_MAX_BYTES + 4096)}\nsecond\n`,
      1,
      1,
    );

    expect(result.lines).toEqual([`${'x'.repeat(MAX_LINE_LENGTH)}…`]);
    expect(result.truncatedByLineLength).toBe(true);
    expect(result.hasMore).toBe(true);
    expect(result.totalLines).toBeUndefined();
  });

  test('keeps line breaks and UTF-8 sequences split across short reads', async () => {
    const filePath = await createTempFile(
      `a€\r\nb😀\r\r\n${'€'.repeat(MAX_LINE_LENGTH + 4)}\ntail\r`,
    );
    const file = await open(filePath, 'r');
    try {
      for (const step of [1, 2, 3]) {
        const handle = {
          read: (
            buffer: Buffer,
            offset: number,
            length: number,
            position: number,
          ) => file.read(buffer, offset, Math.min(length, step), position),
        } as any;

        const size = (await file.stat()).size;
        const all = await readTextWindow(handle, 1, 10, {
          countAll: true,
          size,
        });
        expect(all.lines.join('\n')).toBe(
          `a€\nb😀\n\n${'€'.repeat(MAX_LINE_LENGTH)}…\ntail`,
        );
        expect(all.totalLines).toBe(5);
        expect(all.truncatedByLineLength).toBe(true);

        const window = await readTextWindow(handle, 2, 2, { size });
        expect(window.lines).toEqual(['b😀', '']);
        expect(window.hasMore).toBe(true);
        expect(window.totalLines).toBeUndefined();
      }
    } finally {
      await file.close();
    }
  });

  test('scans sparse line-break kinds in linear time', async () => {
    for (const [contents, total] of [
      ['\n'.repeat(8 * 1024 * 1024), 8 * 1024 * 1024],
      [`${'\n'.repeat(65535)}\r`.repeat(64), 64 * 65535 + 1],
      [`${'\r'.repeat(65535)}\n`.repeat(64), 64 * 65535],
    ] as const) {
      const result = await readWindow(contents, total - 1, 5, {
        countAll: false,
      });
      expect(result.lines).toEqual(['', '']);
      expect(result.totalLines).toBe(total);
      expect(result.hasMore).toBe(false);
    }
  }, 4000);
});
