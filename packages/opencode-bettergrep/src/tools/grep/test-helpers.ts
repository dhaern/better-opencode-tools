/// <reference types="bun-types" />
import { test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import type { GrepSearchResult } from './types';

export {
  createExecutionContext,
  createRepoContext,
} from '@better-opencode/internal/test/host';
export {
  createTempDir,
  createTempTracker,
} from '@better-opencode/internal/test/workspace';

const grepVersion = spawnSync('grep', ['--version'], {
  encoding: 'utf8',
  windowsHide: true,
});
export const hasGnuGrep =
  grepVersion.status === 0 && /GNU grep/.test(grepVersion.stdout);
export const testGnuGrep = hasGnuGrep ? test : test.skip;

export function createTextStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

export function buildResult(directory: string): GrepSearchResult {
  return {
    files: [
      {
        file: 'src/example.ts',
        absolutePath: path.join(directory, 'src', 'example.ts'),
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
            after: [
              {
                lineNumber: 3,
                text: 'export { target };',
              },
            ],
          },
        ],
      },
    ],
    totalMatches: 1,
    totalFiles: 1,
    outputMode: 'content',
    matchKind: 'match',
    truncated: false,
    limitReached: false,
    timedOut: false,
    cancelled: false,
    exitCode: 0,
    retryCount: 0,
    command: [
      'rg',
      '--json',
      '--regexp',
      'createTool',
      path.join(directory, 'src'),
    ],
    cwd: directory,
    stderr: '',
    warnings: [],
  };
}
