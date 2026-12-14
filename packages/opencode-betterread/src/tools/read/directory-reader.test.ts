import { expect, test } from 'bun:test';
import { type Dirent, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createTempTracker } from '@better-opencode/internal/test/workspace';
import { readDirectory } from './directory-reader';
import { buildDirectoryMetadata } from './formatter';

const { createDir } = createTempTracker();
const entry = (name: string) =>
  ({ name, isDirectory: () => false, isSymbolicLink: () => false }) as Dirent;

test('escapes paths and entry names after sorting by UTF-16 rather than locale', async () => {
  const names = [
    'éclair',
    'zeta',
    'alpha',
    'Alpha',
    '_meta',
    '😀.txt',
    '（１）.txt',
    'a\\b\n<&>\r',
  ];
  const result = await readDirectory('/tmp/<dir>&', 1, 10, {
    scanDirectoryEntries: async () => ({
      entries: names.map(entry),
      totalEntries: names.length,
      totalEntriesKnown: true,
    }),
  });
  expect(result.entries).toEqual([
    'Alpha',
    '_meta',
    'a\\b\n<&>\r',
    'alpha',
    'zeta',
    'éclair',
    '😀.txt',
    '（１）.txt',
  ]);
  expect(result.formattedOutput).toContain('&lt;dir&gt;&amp;</path>');
  const escaped = 'a\\\\b\\n&lt;&amp;&gt;\\r';
  expect(result.formattedOutput).toContain(`\n${escaped}\n`);
  expect(
    buildDirectoryMetadata({ filePath: result.path }, result).preview,
  ).toContain(escaped);
});

test('keeps window order and symlink slashes across stat batches', async () => {
  const directory = createDir(),
    outside = createDir();
  for (let i = 0; i < 600; i++)
    symlinkSync(
      outside,
      path.join(directory, `link-${String(i).padStart(3, '0')}`),
      'dir',
    );
  writeFileSync(path.join(directory, 'link-300x'), 'file');
  const { entries } = await readDirectory(directory, 1, 1000);
  expect(entries).toHaveLength(601);
  expect(entries[0]).toBe('link-000/');
  expect(entries[301]).toBe('link-300x');
  expect(entries.at(-1)).toBe('link-599/');
  expect(entries.filter((name) => name.endsWith('/'))).toHaveLength(600);
});

test('paginates globally sorted entries with exact totals, including empty and out-of-range pages', async () => {
  const dir = createDir();
  expect((await readDirectory(dir, 1, 2)).formattedOutput).toContain(
    '(End of directory - 0 entries)',
  );
  mkdirSync(path.join(dir, 'subdir'));
  writeFileSync(path.join(dir, 'b.txt'), 'b');
  writeFileSync(path.join(dir, 'a.txt'), 'a');
  const first = await readDirectory(dir, 1, 2);
  const second = await readDirectory(dir, 3, 2);
  expect(first).toMatchObject({
    entries: ['a.txt', 'b.txt'],
    totalEntries: 3,
    totalEntriesKnown: true,
    hasMore: true,
  });
  expect(first.formattedOutput).toContain('Use offset=3');
  expect(second).toMatchObject({
    entries: ['subdir/'],
    hasMore: false,
    totalEntries: 3,
  });
  expect((await readDirectory(dir, 10, 2)).formattedOutput).toContain(
    'Offset 10 is out of range for this directory (3 entries)',
  );
});

test('marks bounded scans as incomplete and refuses inaccurate pagination', async () => {
  const dir = '/tmp/huge';
  const entries = Array.from({ length: 65536 }, (_, i) =>
    entry(`entry-${String(65535 - i).padStart(5, '0')}`),
  );
  const scanDirectoryEntries = async () => ({
    entries,
    totalEntries: 65536,
    totalEntriesKnown: false,
  });
  const result = await readDirectory(dir, 1, 2, { scanDirectoryEntries });
  expect(result.entries).toEqual(['entry-00000', 'entry-00001']);
  expect(result.formattedOutput).toContain(
    'Showing entries 1-2 of at least 65536',
  );
  expect(buildDirectoryMetadata({ filePath: dir }, result)).toMatchObject({
    total_entries_known: false,
    scanned_entries: 65536,
    has_more: true,
    truncated: true,
  });
  await expect(
    readDirectory(dir, 2, 2, { scanDirectoryEntries }),
  ).rejects.toThrow(/Only offset=1 is supported/);
  entries.length = 0;
  expect(
    (await readDirectory(dir, 1, 2, { scanDirectoryEntries })).formattedOutput,
  ).toContain('No entries returned from a bounded directory scan');
});
