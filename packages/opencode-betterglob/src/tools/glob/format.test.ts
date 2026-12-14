import { expect, test } from 'bun:test';
import path from 'node:path';
import {
  createGlobRenderMetadataHook,
  parseGlobOutputSummary,
} from '../../hooks/glob-render-metadata';
import { formatGlobResult } from './format';
import { normalizeGlobInputAsync } from './normalize';
import { createRepoContext, createTempTracker } from './test-helpers';
import type { GlobSearchResult } from './types';

const temps = createTempTracker();
test('empty, interrupted and failed output round trips through the fallback parser', async () => {
  const dir = temps.createRepo();
  const input = await normalizeGlobInputAsync(
    { pattern: '*.ts', limit: 1 },
    createRepoContext(dir),
  );
  const file = path.join(dir, 'src', 'a.ts');
  const render = (changes: Partial<GlobSearchResult>) =>
    formatGlobResult(input, {
      files: [],
      count: 0,
      backend: 'rg',
      truncated: false,
      incomplete: false,
      timedOut: false,
      cancelled: false,
      exitCode: 0,
      cwd: dir,
      stderr: '',
      ...changes,
    });
  const empty = render({});
  expect(empty).toBe('No files found');
  const timed = render({ timedOut: true, incomplete: true });
  expect(timed).toBe('Search timed out before completing.');
  expect(parseGlobOutputSummary(`${empty}\n\n${timed}`).count).toBe(0);
  expect(render({ cancelled: true, incomplete: true })).toBe(
    'Search was cancelled before completing.',
  );
  const partial = render({
    files: [file],
    count: 1,
    truncated: true,
    incomplete: true,
  });
  expect(partial).toBe(
    `${file}\n\n(Results are truncated: reached the 1-result limit. Consider using a more specific path or pattern.)\n\nSearch stopped before completing.`,
  );
  expect(parseGlobOutputSummary(partial)).toEqual({
    count: 1,
    truncated: true,
  });
  const failure = render({ error: 'backend failed', timedOut: true });
  expect(failure).toBe('glob search failed.\nbackend failed');
  expect(parseGlobOutputSummary(failure)).toEqual({
    count: 0,
    truncated: false,
  });
});

test('the glob hook hydrates legacy output but trusts metadata over newline-containing paths', async () => {
  const after = createGlobRenderMetadataHook()['tool.execute.after'];
  const input = { tool: 'glob', args: { pattern: '**/*.ts' } };
  const output =
    '/a.ts\n/b.ts\n\n(Results are truncated: showing first 2 results. Consider using a more specific path or pattern.)';
  const fallback = { output, title: '', metadata: { truncated: false } };
  await after({ ...input, tool: 'grep' }, fallback);
  expect(fallback.title).toBe('');
  await after(input, fallback);
  expect(fallback.title).toBe('**/*.ts');
  expect(fallback.metadata).toMatchObject({
    count: 2,
    truncated: true,
    search_truncated: true,
  });
  const actual = {
    output,
    title: 'existing',
    metadata: { count: 1, truncated: true, search_truncated: false },
  };
  await after(input, actual);
  expect(actual.title).toBe('existing');
  expect(actual.metadata).toEqual({
    count: 1,
    truncated: true,
    search_truncated: false,
  });
});
