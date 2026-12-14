import { expect, mock, test } from 'bun:test';
import { mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_GREP_LIMIT, DEFAULT_GREP_TIMEOUT_MS } from './constants';
import {
  buildResult,
  createExecutionContext,
  createTempTracker,
} from './test-helpers';
import { createGrepTool } from './tool';
import type { GrepRunner } from './types';

const temps = createTempTracker();

function fixture() {
  const repo = temps.createRepo();
  const ctx = createExecutionContext(repo);
  const result = buildResult(repo);
  const run = mock<GrepRunner>(async () => result);
  const grep = createGrepTool(ctx as never, { run });
  return { repo, ctx, run, grep, result, src: path.join(repo, 'src') };
}

test('passes normalized options to grep, permission, progress and final metadata', async () => {
  const { ctx, run, grep, result, repo, src } = fixture();
  const output = await grep.execute(
    {
      pattern: 'createTool',
      path: 'ignored',
      paths: ['src', 'src'],
      include: '*.ts',
      globs: ['*.ts', '*.ts', ''],
      context: 2,
      before_context: 3,
      max_results: 3.8,
      smart_case: true,
      case_sensitive: false,
      multiline_dotall: true,
    },
    ctx,
  );
  expect(run.mock.calls[0][0]).toMatchObject({
    searchPath: src,
    include: '*.ts',
    maxResults: 3,
  });
  expect(ctx.ask).toHaveBeenCalledTimes(1);
  const [ask] = ctx.ask.mock.calls[0];
  expect(ask).toMatchObject({
    permission: 'grep',
    patterns: ['createTool'],
    always: ['*'],
  });
  expect(ask.metadata).toEqual({
    backend: 'rg',
    pattern: 'createTool',
    path: 'src',
    paths: [src],
    resolved_path: src,
    real_path: src,
    include: '*.ts',
    globs: ['*.ts', '*.ts'],
    exclude_globs: [],
    output_mode: 'content',
    case_sensitive: false,
    smart_case: false,
    word_regexp: false,
    context: 2,
    context_requested: 2,
    context_effective: undefined,
    before_context: 3,
    after_context: 2,
    max_results: 3,
    timeout_ms: DEFAULT_GREP_TIMEOUT_MS,
    hidden: true,
    follow_symlinks: false,
    real_path_exhaustive: true,
    fixed_strings: false,
    invert_match: false,
    multiline: true,
    multiline_dotall: true,
    pcre2: false,
    file_types: [],
    exclude_file_types: [],
    sort_by: 'none',
    sort_order: 'asc',
  });
  const metadata = {
    ...ask.metadata,
    matches: 1,
    match_kind: 'match',
    files: 1,
    truncated: false,
    search_truncated: false,
    limit_reached: false,
    timed_out: false,
    cancelled: false,
    retry_count: 0,
    exit_code: 0,
    cwd: repo,
    command: result.command,
    strategy: 'direct',
  };
  if (typeof output === 'string')
    throw new Error('expected a structured grep result');
  expect(output.title).toBe('createTool');
  expect(output.metadata).toEqual(metadata);
  expect(output.output).toContain('Found 1 match across 1 file.');
  expect(output.output).toContain('2: const target = createTool();');
  expect(ctx.metadata.mock.calls).toEqual([
    [{ title: 'createTool', metadata }],
  ]);
});

test('reports the normalized title, defaults and partial mtime replay', async () => {
  const { ctx, grep, result, src } = fixture();
  const discovery = ['rg', '--files-with-matches', 'needle', src];
  Object.assign(result, {
    strategy: 'mtime-hybrid',
    discoveryCommand: discovery,
    command: undefined,
    replayBatchCount: 2,
    replayTargetCount: 5,
    discoveredFiles: 5,
    sortedFiles: 5,
    replayedFiles: 1,
    partialPhase: 'replay',
    mtimeDiscoveryCapped: true,
  });
  await grep.execute(
    { pattern: 'first line\nsecond line', path: 'src', sort_by: 'mtime' },
    ctx,
  );
  expect(ctx.metadata.mock.calls[0][0]).toMatchObject({
    title: 'first line second line',
    metadata: {
      real_path: src,
      resolved_path: src,
      max_results: DEFAULT_GREP_LIMIT,
      case_sensitive: true,
      context: 0,
      context_effective: 0,
      before_context: 0,
      after_context: 0,
      sort_order: 'desc',
      strategy: 'mtime-hybrid',
      command: undefined,
      discovery_command: discovery,
      replay_batch_count: 2,
      replay_target_count: 5,
      discovered_files: 5,
      sorted_files: 5,
      replayed_files: 1,
      partial_phase: 'replay',
      mtime_discovery_capped: true,
    },
  });
});

test('asks external_directory before grep for an explicit outside target', async () => {
  const { ctx, run, grep } = fixture();
  const external = temps.createDir();
  const pattern = `${external.replaceAll('\\', '/')}/*`;
  await grep.execute({ pattern: 'needle', path: external }, ctx);
  expect(ctx.ask.mock.calls.map(([ask]) => ask)).toMatchObject([
    {
      permission: 'external_directory',
      patterns: [pattern],
      always: [pattern],
    },
    { permission: 'grep', patterns: ['needle'], always: ['*'] },
  ]);
  expect(run.mock.calls[0][0].searchPath).toBe(external);
});

const follow = { pattern: 'needle', path: 'src', follow_symlinks: true };
test('allows or rejects the external destination before following a link', async () => {
  const { ctx, grep, run, src } = fixture();
  const external = temps.createDir();
  symlinkSync(external, path.join(src, 'link'), 'dir');
  ctx.ask.mockRejectedValueOnce(new Error('external directory denied'));
  await expect(grep.execute(follow, ctx)).rejects.toThrow(
    'external directory denied',
  );
  expect(ctx.ask.mock.calls[0][0]).toMatchObject({
    permission: 'external_directory',
    patterns: [`${external.replaceAll('\\', '/')}/*`],
  });
  expect(run).not.toHaveBeenCalled();
  await grep.execute(follow, ctx);
  expect(run).toHaveBeenCalledTimes(1);
});

test.skipIf(process.platform === 'win32')(
  'fails closed on non-UTF8 entries and link destinations',
  async () => {
    const { ctx, grep, run, src } = fixture();
    const raw = (dir: string) =>
      Buffer.concat([Buffer.from(`${dir}/raw`), Buffer.from([0xff])]);
    const destination = raw(temps.createDir());
    mkdirSync(destination);
    symlinkSync(
      temps.createDir(),
      Buffer.concat([destination, Buffer.from('/nested')]),
      'dir',
    );
    symlinkSync(destination, path.join(src, 'link'), 'dir');
    await expect(grep.execute(follow, ctx)).rejects.toThrow(/non-UTF-8 name/);
    const other = temps.createDir();
    mkdirSync(raw(other));
    await expect(grep.execute({ ...follow, path: other }, ctx)).rejects.toThrow(
      /non-UTF-8 name/,
    );
    expect(run).not.toHaveBeenCalled();
  },
);

test('permission errors propagate without running grep, including missing host context', async () => {
  const { ctx, grep, run, src } = fixture();
  const args = { pattern: 'createTool', path: 'src' };
  ctx.ask.mockImplementationOnce(() => {
    throw new Error('Service not found: InstanceRef not provided');
  });
  await expect(grep.execute(args, ctx)).rejects.toThrow(
    'InstanceRef not provided',
  );
  ctx.ask.mockRejectedValueOnce(new Error('permission denied'));
  await expect(grep.execute(args, ctx)).rejects.toThrow('permission denied');
  expect(ctx.metadata.mock.calls[1][0].metadata).toMatchObject({
    error_stage: 'permission',
    real_path: src,
  });
  expect(run).not.toHaveBeenCalled();
});

test('normalization failure reports the requested path without running or asking', async () => {
  const { ctx, grep, run } = fixture();
  const args = { pattern: 'createTool', path: 'missing-path' };
  await expect(grep.execute(args, ctx)).rejects.toThrow(
    /Search path does not exist/,
  );
  expect(ctx.metadata.mock.calls[0][0]).toMatchObject({
    title: args.pattern,
    metadata: {
      ...args,
      error_stage: 'normalize',
      error: 'Search path does not exist: missing-path',
      truncated: false,
      timed_out: false,
      cancelled: false,
      retry_count: 0,
      limit_reached: false,
    },
  });
  expect(ctx.ask).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

test('a broken metadata channel cannot replace the output or the original error', async () => {
  const { ctx, grep } = fixture();
  ctx.metadata
    .mockImplementationOnce(async () => {
      throw new Error('metadata rejected');
    })
    .mockImplementation(() => {
      throw new Error('metadata failed');
    });
  expect(await grep.execute({ pattern: 'createTool' }, ctx)).toMatchObject({
    title: 'createTool',
    output: expect.stringContaining('Found 1 match across 1 file.'),
  });
  await expect(
    grep.execute({ pattern: 'createTool', path: 'missing' }, ctx),
  ).rejects.toThrow(/Search path does not exist/);
  expect(ctx.metadata).toHaveBeenCalledTimes(2);
});
