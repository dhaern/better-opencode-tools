import { expect, test } from 'bun:test';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeGlobInputAsync } from './normalize';
import { createDefaultRunnerDeps, createRipgrepRunner } from './runner';
import { createRepoContext, createTempTracker, within } from './test-helpers';
import type { GlobToolInput } from './types';

const temps = createTempTracker();
const rg = process.env.BETTERGLOB_TEST_RG;
if (!rg) throw new Error('Set BETTERGLOB_TEST_RG to run host tests');
const run = createRipgrepRunner({
  ...createDefaultRunnerDeps(),
  resolve: async () => ({ path: rg, backend: 'rg', source: 'system-rg' }),
});
async function search(
  dir: string,
  pattern: string,
  options: Omit<GlobToolInput, 'pattern'> = {},
) {
  const input = await normalizeGlobInputAsync(
    { pattern, sort_by: 'path', ...options },
    createRepoContext(dir),
  );
  const result = await within(run(input, new AbortController().signal));
  expect(result.error).toBeUndefined();
  return result;
}

test.skipIf(process.platform === 'win32')(
  'POSIX escapes and newlines survive rg --null',
  async () => {
    const dir = temps.createDir();
    const file = path.join(dir, 'odd\n[1].ts');
    writeFileSync(file, '');
    expect((await search(dir, 'odd*\\[1\\].ts')).files).toEqual([file]);
  },
);

test('rg orders by date or path before truncation', async () => {
  const dir = temps.createDir();
  const names = ['oldest.ts', 'middle.ts', 'newest.ts'];
  names.forEach((name, i) => {
    const file = path.join(dir, name);
    writeFileSync(file, '');
    const time = 1_700_000_000 + i * 10;
    utimesSync(file, time, time);
  });
  const ordered = async (
    sort_by: 'mtime' | 'path',
    sort_order: 'asc' | 'desc',
  ) => {
    const result = await search(dir, '*.ts', { sort_by, sort_order, limit: 2 });
    expect(result).toMatchObject({
      truncated: true,
      count: 2,
      incomplete: false,
    });
    return result.files.map((file) => path.basename(file));
  };
  expect(await ordered('mtime', 'desc')).toEqual(['newest.ts', 'middle.ts']);
  expect(await ordered('mtime', 'asc')).toEqual(['oldest.ts', 'middle.ts']);
  expect(await ordered('path', 'asc')).toEqual(['middle.ts', 'newest.ts']);
  expect(await ordered('path', 'desc')).toEqual(['oldest.ts', 'newest.ts']);
});

test('brace and bracket globs match on disk; limit one detects the extra row', async () => {
  const dir = temps.createRepo();
  const src = path.join(dir, 'src');
  writeFileSync(path.join(src, 'extra.tsx'), '');
  writeFileSync(path.join(src, 'plain.js'), '');
  expect((await search(src, '*.{ts,tsx}')).files).toEqual(
    ['a.ts', 'b.ts', 'extra.tsx'].map((f) => path.join(src, f)),
  );
  expect((await search(src, '*.[jt]s')).files).toEqual(
    ['a.ts', 'b.ts', 'plain.js'].map((f) => path.join(src, f)),
  );
  expect(
    await search(dir, '*.ts', { path: 'src', limit: 1, sort_by: 'none' }),
  ).toMatchObject({ count: 1, truncated: true, incomplete: false });
});

test('universal globs honor ignores without a repo; positives override them but never include .git', async () => {
  const dir = temps.createRepo();
  writeFileSync(path.join(dir, '.gitignore'), 'src/b.ts\n');
  for (const pattern of ['*', '**', path.join(dir, '**')]) {
    const { files, command } = await search(dir, pattern);
    expect(files.map((file) => path.relative(dir, file))).toEqual([
      '.gitignore',
      'README.md',
      path.join('src', 'a.ts'),
    ]);
    expect(command).toContain('--no-require-git');
    expect(command?.some((arg) => arg.startsWith('--ignore-file'))).toBe(false);
  }
  expect((await search(dir, '**', { hidden: false })).files).not.toContain(
    path.join(dir, '.gitignore'),
  );
  mkdirSync(path.join(dir, '.git'));
  writeFileSync(path.join(dir, '.git', 'HEAD'), '');
  const positive = await search(dir, '*.ts', { path: 'src' });
  expect(positive.files).toContain(path.join(dir, 'src', 'b.ts'));
  expect(await search(dir, 'HEAD')).toMatchObject({
    files: [],
    count: 0,
    truncated: false,
  });
});
