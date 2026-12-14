import { expect, test } from 'bun:test';
import { symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeGrepInput } from './normalize';
import { planRgSearch } from './rg-args';
import { createRepoContext, createTempTracker } from './test-helpers';
import type { GrepToolInput, NormalizedGrepInput } from './types';

const temps = createTempTracker();
function buildRgArgs(input: NormalizedGrepInput) {
  const { invocation } = planRgSearch(input);
  if (!invocation) throw new Error('Expected one rg command');
  return invocation.command;
}
const normalize = (args: Partial<GrepToolInput>, root = temps.createRepo()) =>
  normalizeGrepInput(
    { pattern: 'createTool', ...args },
    createRepoContext(root),
  );

test('relative targets use the session directory, not the worktree', () => {
  const repo = temps.createRepo();
  const directory = path.dirname(repo);
  const input = normalizeGrepInput(
    { pattern: 'needle', path: path.basename(repo) },
    createRepoContext(directory, repo),
  );
  expect(input).toMatchObject({
    searchPath: repo,
    resolvedPath: repo,
    worktree: repo,
  });
});

test('nonexistent worktrees retain their resolved absolute path', () => {
  const root = temps.createRepo();
  const input = normalizeGrepInput(
    { pattern: 'needle' },
    createRepoContext(root, 'missing'),
  );
  expect(input.worktree).toBe(path.join(root, 'missing'));
});

test('keeps the lexical symlink path but uses its destination for permission and search', () => {
  const root = temps.createRepo();
  const external = temps.createDir();
  const alias = path.join(root, 'alias');
  symlinkSync(external, alias, 'dir');
  const single = normalize({ path: 'alias' }, root);
  expect(single).toMatchObject({
    resolvedPath: alias,
    searchPath: external,
    permissionPatterns: [external],
  });
  const file = path.join(root, 'README.md');
  writeFileSync(file, 'createTool\n');
  const paths = ['src', file, 'alias', 'src/', external];
  const mixed = normalize({ paths }, root);
  const targets = [path.join(root, 'src'), file, external];
  expect(mixed).toMatchObject({
    requestedPath: paths.join(', '),
    searchPath: targets[0],
    searchTargets: targets,
    permissionPatterns: targets,
    searchTargetKinds: ['directory', 'file', 'directory'],
  });
  expect(buildRgArgs(mixed).slice(-5)).toEqual([
    '--regexp',
    'createTool',
    ...targets,
  ]);
});

test('rejects array-valued path and dangling search symlinks', () => {
  const root = temps.createRepo();
  expect(() => normalize({ path: ['src'] as never }, root)).toThrow(
    'path must be a string; use paths for multiple search targets',
  );
  symlinkSync(path.join(root, 'absent'), path.join(root, 'dangling'));
  expect(() => normalize({ path: 'dangling' }, root)).toThrow(
    /Search path does not exist|Failed to resolve search path/,
  );
});

test('emits advanced search filters and engine flags together', () => {
  const input = normalize({
    globs: ['*.ts', '!**/*.test.ts'],
    exclude_globs: ['dist/**'],
    smart_case: true,
    pcre2: true,
    max_filesize: '1M',
    sort_by: 'path',
    sort_order: 'desc',
    multiline_dotall: true,
  });
  expect(input.multiline).toBe(true);
  expect(buildRgArgs(input)).toEqual(
    expect.arrayContaining([
      '--no-config',
      '--no-mmap',
      '--json',
      '--smart-case',
      '--pcre2',
      '--multiline',
      '--multiline-dotall',
      '--max-filesize',
      '1M',
      '--sortr',
      'path',
      '*.ts',
      '!**/*.test.ts',
      '!dist/**',
    ]),
  );
});

test('explicit insensitive matching wins over smart_case and keeps asymmetric context and type order', () => {
  const input = normalize({
    case_sensitive: false,
    smart_case: true,
    context: 3,
    before_context: 1,
    file_type: 'ts',
    file_types: ['tsx', 'ts', 'js'],
    exclude_file_types: ['md', 'json', 'md'],
    invert_match: true,
    max_count_per_file: 7,
  });
  expect(input).toMatchObject({
    caseSensitive: false,
    smartCase: false,
    beforeContext: 1,
    afterContext: 3,
    fileType: 'ts',
    fileTypes: ['ts', 'tsx', 'js'],
    excludeFileTypes: ['md', 'json'],
  });
  const args = buildRgArgs(input);
  expect(args).toEqual(
    expect.arrayContaining([
      '-i',
      '-B',
      '1',
      '-A',
      '3',
      '--invert-match',
      '--max-count',
      '7',
    ]),
  );
  expect(
    args.slice(args.indexOf('--type'), args.indexOf('--type') + 10),
  ).toEqual([
    '--type',
    'ts',
    '--type',
    'tsx',
    '--type',
    'js',
    '--type-not',
    'md',
    '--type-not',
    'json',
  ]);
  expect(args).not.toContain('-C');
  expect(args).not.toContain('--smart-case');
});

test('count and file list commands use NUL records, not JSON', () => {
  const count = buildRgArgs(
    normalize({
      output_mode: 'count',
      fixed_strings: true,
      follow_symlinks: true,
      multiline: true,
    }),
  );
  expect(count).toEqual(
    expect.arrayContaining([
      '--null',
      '--count-matches',
      '--fixed-strings',
      '--follow',
      '--multiline',
    ]),
  );
  expect(count).not.toContain('--multiline-dotall');
  expect(count).not.toContain('--json');
  const files = buildRgArgs(
    normalize({ output_mode: 'files_with_matches', sort_by: 'path' }),
  );
  expect(files).toEqual(
    expect.arrayContaining(['--null', '--files-with-matches', '--sort']),
  );
  expect(files).not.toContain('--json');
});
