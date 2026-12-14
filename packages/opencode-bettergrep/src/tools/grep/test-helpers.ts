import { mock, test } from 'bun:test';
import { type ChildProcess, spawnSync } from 'node:child_process';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createRepoContext } from '@better-opencode/internal/test/host';
import { normalizeGrepInput } from './normalize';
import { createEmptyResult } from './result-utils';
import type { GrepProcess } from './runtime';
import type { GrepSearchResult, GrepToolInput } from './types';

export { createExecutionContext } from '@better-opencode/internal/test/host';
export { createTempTracker } from '@better-opencode/internal/test/workspace';

const grepVersion = spawnSync('grep', ['--version'], {
  encoding: 'utf8',
  windowsHide: true,
});
export const hasGnuGrep =
  grepVersion.status === 0 && /GNU grep/.test(grepVersion.stdout);
export const testGnuGrep = hasGnuGrep ? test : test.skip;

export function stubProcess() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exit = Promise.withResolvers<number>();
  const kill = mock<GrepProcess['kill']>(() => true);
  const pipes: Pick<
    ChildProcess,
    'stdout' | 'stderr' | 'exitCode' | 'signalCode'
  > = { stdout, stderr, exitCode: null, signalCode: null };
  const proc: GrepProcess = {
    proc: pipes as ChildProcess,
    exitCode: null,
    exited: exit.promise,
    kill,
    stdout: async () => '',
    stderr: async () => '',
  };
  return { proc, stdout, stderr, exit, kill };
}

export function inputFor(
  root: string,
  args: Partial<GrepToolInput> = {},
  worktree = root,
) {
  return normalizeGrepInput(
    { pattern: 'needle', ...args },
    createRepoContext(root, worktree),
  );
}

export function buildResult(directory: string): GrepSearchResult {
  const input = inputFor(directory, { pattern: 'createTool' });
  const src = path.join(directory, 'src');
  return {
    ...createEmptyResult(input, [
      'rg',
      '--json',
      '--regexp',
      input.pattern,
      src,
    ]),
    totalMatches: 1,
    totalFiles: 1,
    files: [
      {
        file: 'src/example.ts',
        absolutePath: path.join(src, 'example.ts'),
        matchCount: 1,
        matches: [
          {
            lineNumber: 2,
            lineText: 'const target = createTool();',
            submatches: ['createTool'],
            before: [
              {
                lineNumber: 1,
                text: "import { createTool } from './tool';",
              },
            ],
            after: [{ lineNumber: 3, text: 'export { target };' }],
          },
        ],
      },
    ],
  };
}
