import { expect, test } from 'bun:test';
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { containsPath } from '@better-opencode/internal/host/paths';
import { DEFAULT_GLOB_LIMIT, DEFAULT_GLOB_TIMEOUT_MS } from './constants';
import {
  MAX_TIMEOUT_MS,
  normalizeGlobInputAsync,
  resolveGlobScope,
} from './normalize';
import { buildRgArgs } from './rg-args';
import { createRepoContext, createTempTracker } from './test-helpers';

const temps = createTempTracker();
test('defaults and leading ./ produce the native search without symlink traversal', async () => {
  const dir = temps.createRepo();
  const input = await normalizeGlobInputAsync(
    { pattern: './src/*.ts' },
    createRepoContext(dir),
  );
  expect(input).toMatchObject({
    pattern: './src/*.ts',
    relativePattern: 'src/*.ts',
    requestedPath: '.',
    searchPath: dir,
    limit: DEFAULT_GLOB_LIMIT,
    sortBy: 'mtime',
    sortOrder: 'desc',
    hidden: true,
    timeoutMs: DEFAULT_GLOB_TIMEOUT_MS,
  });
  const args = buildRgArgs(input);
  expect(args).toEqual(
    expect.arrayContaining([
      '--no-mmap',
      '--no-config',
      '--hidden',
      '--sortr',
      'modified',
    ]),
  );
  expect(args).not.toContain('--follow');
});

test('preflight survives a cwd change and realpaths both worktree and search path', async () => {
  const dir = temps.createRepo();
  const alias = path.join(temps.createDir(), 'link');
  symlinkSync(dir, alias, 'dir');
  const args = { pattern: '*.ts', path: 'src' };
  const scope = resolveGlobScope(args, createRepoContext(alias));
  expect(
    await normalizeGlobInputAsync(
      args,
      createRepoContext(temps.createRepo()),
      undefined,
      scope,
    ),
  ).toMatchObject({
    worktree: realpathSync(dir),
    searchPath: realpathSync(path.join(dir, 'src')),
    relativePattern: '*.ts',
  });
  expect(containsPath(dir, path.join(dir, '..bar'))).toBe(true);
  expect(containsPath(dir, path.dirname(dir))).toBe(false);
});

test('absolute patterns override path and anchor from the first opening metacharacter', async () => {
  const dir = temps.createRepo();
  const ctx = createRepoContext(temps.createRepo());
  const normalize = (pattern: string) =>
    normalizeGlobInputAsync({ pattern, path: ctx.directory }, ctx);
  const literal = path.join(dir, 'src]literal');
  mkdirSync(literal);
  expect(await normalize(path.join(literal, '*.ts'))).toMatchObject({
    searchPath: literal,
    relativePattern: '/*.ts',
  });
  expect(
    await normalize(`${dir.replaceAll('\\', '/')}/src/*.ts`),
  ).toMatchObject({
    searchPath: path.join(dir, 'src'),
    relativePattern: '/*.ts',
  });
  expect(await normalize(path.join(dir, 'pkg-*', '*.ts'))).toMatchObject({
    searchPath: dir,
    relativePattern: '/pkg-*/*.ts',
  });
});

test('rejects file roots and accepts the largest timer supported by the host', async () => {
  const ctx = createRepoContext(temps.createRepo());
  await expect(
    normalizeGlobInputAsync({ pattern: '*.ts', path: 'README.md' }, ctx),
  ).rejects.toThrow('must be a directory');
  expect(
    resolveGlobScope({ pattern: '*.ts', timeout_ms: MAX_TIMEOUT_MS }, ctx)
      .timeoutMs,
  ).toBe(2_147_483_647);
});
