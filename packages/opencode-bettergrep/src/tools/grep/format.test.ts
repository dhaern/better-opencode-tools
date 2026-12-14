import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseGrepSummary } from '../../hooks/grep-render-metadata';
import { GrepAggregator } from './aggregate';
import { executeDirectMode } from './direct';
import { executeGrepFallback } from './fallback';
import { formatGrepResult } from './format';
import { normalizeGrepInput } from './normalize';
import { createEmptyResult, createFileMatch } from './result-utils';
import {
  buildResult,
  createRepoContext,
  createTempTracker,
  hasGnuGrep,
} from './test-helpers';
import type { GrepSearchResult, GrepToolInput } from './types';

const temps = createTempTracker();
const cwd = process.cwd();
const inputFor = (args: Partial<GrepToolInput> = {}) =>
  normalizeGrepInput({ pattern: 'needle', ...args }, createRepoContext(cwd));

test('escapes before cutting, preserves surrogate pairs and shows the first distant UTF-8 hit', async () => {
  const dir = temps.createDir();
  const file = path.join(dir, 'long.txt');
  writeFileSync(
    file,
    [
      `needle${'a'.repeat(1991)}\t\x01`,
      `needle${'b'.repeat(1992)}\t\x01`,
      `needle${'c'.repeat(1993)}\t\x01`,
      `needle${'d'.repeat(1993)}\t\x01🦊${'e'.repeat(2996)}\r`,
      `needle${'f'.repeat(1993)}🦊`,
      `${'🦊é\t'.repeat(2500)}hit-1${'x'.repeat(5000)}hit-2\n`,
    ].join('\n'),
  );
  const input = normalizeGrepInput(
    { pattern: 'needle|hit-[0-9]', path: file },
    createRepoContext(dir),
  );
  const signal = new AbortController().signal;
  const results = [
    await executeDirectMode(input, signal, {
      path: 'rg',
      backend: 'rg',
      source: 'system-rg',
    }),
  ];
  if (hasGnuGrep)
    results.push(
      await executeGrepFallback(input, signal, {
        path: 'grep',
        backend: 'grep',
        source: 'system-gnu-grep',
      }),
    );
  for (const result of results) {
    const output = formatGrepResult(input, result);
    expect(output).toContain(`needle${'a'.repeat(1991)}\\t\\...`);
    expect(output).toContain(`needle${'b'.repeat(1992)}\\t...`);
    expect(output).toContain(`needle${'c'.repeat(1993)}\\...`);
    expect(output).toContain(`needle${'d'.repeat(1993)}\\...`);
    expect(output).toContain(`needle${'f'.repeat(1993)}...`);
    expect(output).toContain('é\\thit-1');
    expect(output).not.toContain('hit-2');
    expect(output).not.toContain('\\x1b');
  }
});

test('rg normalizes multiline CRLF before the visible cut', () => {
  const input = inputFor();
  const agg = new GrepAggregator(input);
  agg.consume({
    type: 'match',
    data: {
      path: { text: 'boundary.txt' },
      line_number: 1,
      lines: { text: 'needle\r\n'.repeat(2002) },
      submatches: [],
    },
  });
  const output = formatGrepResult(input, {
    ...createEmptyResult(input),
    ...agg.snapshot(),
  });
  expect(
    output.endsWith(
      `1: needle${'\n         needle'.repeat(284)}\n         needl...`,
    ),
  ).toBe(true);
});

test('partial content keeps its body and escapes headers and diagnostics', () => {
  const input = inputFor({
    pattern: 'create\nTool\t\x1b',
    include: 'weird\x07*.ts',
    max_results: 1,
  });
  const output = formatGrepResult(input, {
    ...buildResult(cwd),
    truncated: true,
    limitReached: true,
    retryCount: 1,
    warnings: ['warn\nline'],
    stderr: 'stderr\tline',
    error: 'partial\rerror',
    strategy: 'mtime-hybrid',
    summary: { elapsedTotalHuman: '9.9s' },
  });
  expect(parseGrepSummary(output)).toEqual({ matches: 1, files: 1 });
  expect(output).toContain('Pattern: create\\nTool\\t\\x1b');
  expect(output).toContain('Include: weird\\x07*.ts');
  expect(output).toContain('src/example.ts');
  expect(output).toContain('Stopped after collecting 1 match');
  expect(output).toContain('Retried 1 transient failure.');
  expect(output).toContain('Partial error: partial\\rerror');
  expect(output).toContain('warn\\nline\nstderr\\tline');
  expect(output).not.toContain('rg elapsed:');
  expect(output).not.toContain('grep search failed.');
});

test('file summaries and Windows separators survive escaping', () => {
  const input = inputFor({ output_mode: 'files_with_matches' });
  const file = 'C:\\repo\\odd\nname\r\t\x1b.ts';
  const output = formatGrepResult(input, {
    ...createEmptyResult(input),
    files: [createFileMatch({ file, absolutePath: file })],
    totalMatches: 1,
    totalFiles: 1,
  });
  expect(output).toContain(
    'Found 1 matching file.\n\nC:\\repo\\odd\\nname\\r\\t\\x1b.ts',
  );
  expect(parseGrepSummary(output)).toEqual({ matches: 1, files: 1 });
});

test('count preserves file order and displays the supplied absolute and relative paths', () => {
  const input = inputFor({ output_mode: 'count' });
  const absolute = path.join(cwd, 'z-last.ts');
  const files = [absolute, 'src/example.ts'].map((file, index) => ({
    ...createFileMatch({ file, absolutePath: path.resolve(cwd, file) }),
    matchCount: index + 2,
  }));
  const output = formatGrepResult(input, {
    ...createEmptyResult(input),
    files,
    totalMatches: 5,
    totalFiles: 2,
  });
  expect(output).toContain('Found 5 total matches across 2 files.');
  expect(output).toContain(`2: ${absolute}\n       3: src/example.ts`);
  expect(parseGrepSummary(output)).toEqual({ matches: 5, files: 2 });
});

test('empty, stopped and incomplete searches parse as zero, not failures', () => {
  const empty = (overrides: Partial<GrepSearchResult>, message: string) => {
    const input = inputFor({ output_mode: overrides.outputMode });
    const output = formatGrepResult(input, {
      ...createEmptyResult(input),
      ...overrides,
    });
    expect(output.startsWith(message)).toBe(true);
    expect(parseGrepSummary(output)).toEqual({ matches: 0, files: 0 });
    if (overrides.timedOut)
      expect(output).toContain(`Timed out after ${input.timeoutMs}ms`);
    if (overrides.cancelled) expect(output).toContain('Search was cancelled');
    if (overrides.error)
      expect(output).toContain(`Partial error: ${overrides.error}`);
  };
  empty({}, 'No matches found.');
  empty({ outputMode: 'files_with_matches' }, 'No files found.');
  empty(
    { timedOut: true, error: 'spawn rg EMFILE' },
    'No visible results were collected',
  );
  empty(
    { timedOut: true, partialPhase: 'discovery', discoveredFiles: 3 },
    'Search stopped during mtime discovery',
  );
  empty(
    {
      cancelled: true,
      error: 'spawn rg EMFILE',
      partialPhase: 'replay',
      discoveredFiles: 2,
    },
    'Search stopped during mtime replay',
  );
  empty(
    { partialPhase: 'replay', discoveredFiles: 2 },
    'mtime replay could not produce visible results',
  );
  empty(
    { partialPhase: 'mtime-sort', discoveredFiles: 3 },
    'mtime sorting could not produce visible results',
  );
  const input = inputFor();
  const failure = formatGrepResult(input, {
    ...createEmptyResult(input),
    error: 'boom',
  });
  expect(failure.startsWith('grep search failed.')).toBe(true);
  expect(parseGrepSummary(failure)).toBeNull();
});
