import { expect, test } from 'bun:test';
import { symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createTempTracker } from '@better-opencode/internal/test/workspace';
import { listSimilarPaths, resolveAccessPath } from './path-utils';

const { createDir } = createTempTracker();

test('fails closed on a symlink loop', async () => {
  const loop = path.join(createDir(), 'loop');
  symlinkSync(loop, loop);
  await expect(resolveAccessPath(loop)).rejects.toMatchObject({
    code: 'ELOOP',
  });
});

test('suggests nearby siblings but never lists a filesystem root', async () => {
  const dir = createDir();
  const similar = path.join(dir, 'alpha.txt');
  writeFileSync(similar, 'alpha\n');
  writeFileSync(path.join(dir, 'beta.txt'), 'beta\n');
  expect(await listSimilarPaths(path.join(dir, 'alpah.txt'))).toEqual([
    similar,
  ]);
  expect(await listSimilarPaths(path.parse(dir).root)).toEqual([]);
});
