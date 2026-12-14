import { afterEach, expect, jest, mock, spyOn, test } from 'bun:test';
import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { resolveOpenCodeEffect } from '@better-opencode/internal/host/effects';
import type { PluginInput } from '@opencode-ai/plugin';
import { Effect } from 'effect';
import { DEFAULT_GLOB_LIMIT, DEFAULT_GLOB_TIMEOUT_MS } from './constants';
import { MAX_TIMEOUT_MS } from './normalize';
import { getRipgrepCacheDir } from './rg-cache';
import { createExecutionContext, createTempTracker } from './test-helpers';
import { createGlobTool } from './tool';
import { permissionPath } from './tool-adapter';
import type { GlobRunner, GlobSearchResult } from './types';

const temps = createTempTracker();
const system = { path: 'rg', backend: 'rg', source: 'system-rg' } as const;
const args = { pattern: '*.ts', path: 'src' };
afterEach(() => jest.useRealTimers());

function result(cwd: string): GlobSearchResult {
  return {
    files: [path.join(cwd, 'a.ts')],
    count: 1,
    backend: 'rg',
    truncated: false,
    incomplete: false,
    timedOut: false,
    cancelled: false,
    exitCode: 0,
    cwd,
    stderr: '',
  };
}
function setup(
  options: Parameters<typeof createGlobTool>[1] = {},
  worktree?: string,
) {
  const dir = temps.createRepo();
  const ctx = createExecutionContext(dir, worktree);
  const run = mock<GlobRunner>(
    options.run ?? (async (input) => result(input.searchPath)),
  );
  const tool = createGlobTool(
    { directory: dir, worktree: ctx.worktree } as PluginInput,
    { run, resolveCli: options.resolveCli ?? (() => system) },
  );
  return { tool, dir, run, ctx };
}

test('glob requests permission once and preserves title, defaults and host metadata', async () => {
  const { dir, tool, ctx, run } = setup();
  const response = await tool.execute(args, ctx);
  expect(ctx.ask.mock.calls).toEqual([
    [
      {
        permission: 'glob',
        patterns: ['*.ts'],
        always: ['*'],
        metadata: {
          backend: 'rg',
          ...args,
          resolved_path: undefined,
          real_path: undefined,
          relative_pattern: undefined,
          limit: DEFAULT_GLOB_LIMIT,
          sort_by: 'mtime',
          sort_order: 'desc',
          hidden: true,
          follow_symlinks: false,
          timeout_ms: DEFAULT_GLOB_TIMEOUT_MS,
        },
      },
    ],
  ]);
  const [input, signal, prepared] = run.mock.calls[0];
  expect(input.searchPath).toBe(path.join(dir, 'src'));
  expect(prepared?.cli).toBe(system);
  expect(prepared?.clock.signal).toBe(signal);
  expect(ctx.metadata).toHaveBeenCalledTimes(1);
  const [progress] = ctx.metadata.mock.calls[0];
  expect(progress).toMatchObject({
    title: '*.ts',
    metadata: {
      count: 1,
      truncated: false,
      sort_by: 'mtime',
      sort_order: 'desc',
    },
  });
  expect(response).toEqual({
    ...progress,
    output: path.join(dir, 'src', 'a.ts'),
  });
});

test('invalid deadlines and traversal fail before permissions; missing external paths are authorized before stat', async () => {
  const { tool, ctx, run } = setup();
  await expect(
    tool.execute({ ...args, timeout_ms: MAX_TIMEOUT_MS + 1 }, ctx),
  ).rejects.toThrow('timeout_ms must not exceed');
  await expect(
    tool.execute({ ...args, follow_symlinks: true }, ctx),
  ).rejects.toThrow('follow_symlinks:true is unsupported');
  expect(ctx.ask).not.toHaveBeenCalled();
  const missing = path.join(temps.createDir(), 'missing');
  await expect(tool.execute({ ...args, path: missing }, ctx)).rejects.toThrow(
    'Search path does not exist',
  );
  expect(ctx.ask.mock.calls[1][0].permission).toBe('external_directory');
  expect(ctx.metadata.mock.calls.at(-1)?.[0]).toMatchObject({
    title: '*.ts',
    metadata: { error_stage: 'normalize', count: 0 },
  });
  expect(run).not.toHaveBeenCalled();
});

test('denial and a cancelled prompt never reach execution', async () => {
  const { tool, ctx, run } = setup();
  const rejected = new Error('permission refused');
  ctx.ask.mockRejectedValueOnce(rejected);
  await expect(tool.execute(args, ctx)).rejects.toBe(rejected);
  expect(ctx.metadata.mock.calls[0][0].metadata?.error_stage).toBe(
    'permission',
  );
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  ctx.ask.mockImplementation(() => {
    started.resolve();
    return new Promise(() => {});
  });
  const pending = tool.execute(args, { ...ctx, abort: controller.signal });
  await started.promise;
  controller.abort();
  await expect(pending).rejects.toThrow(/abort/i);
  expect(run).not.toHaveBeenCalled();
});

test('a root worktree does not authorize external paths; a symlink also requires its real target', async () => {
  const outside = temps.createRepo();
  const { tool, ctx, dir } = setup({}, '/');
  await tool.execute({ ...args, path: outside }, ctx);
  const pattern = `${permissionPath(outside)}/*`;
  expect(ctx.ask.mock.calls[1][0]).toEqual({
    permission: 'external_directory',
    patterns: [pattern],
    always: [pattern],
    metadata: {
      filepath: outside,
      parentDir: outside,
      follow_symlinks: false,
      may_traverse_outside_worktree: false,
    },
  });
  symlinkSync(outside, path.join(dir, 'linked'), 'dir');
  ctx.ask.mockClear();
  await tool.execute({ ...args, path: 'linked' }, { ...ctx, worktree: dir });
  expect(ctx.ask.mock.calls.map(([a]) => a.permission)).toEqual([
    'glob',
    'external_directory',
  ]);
  expect(ctx.ask.mock.calls[1][0].metadata.filepath).toBe(outside);
});

test('the automatic budget excludes the install prompt and authorizes only that execution', async () => {
  const { tool, ctx, run } = setup({
    resolveCli: () => ({ ...system, source: 'missing-rg' }),
  });
  jest.useFakeTimers();
  ctx.ask.mockImplementation(async ({ permission }) => {
    if (permission === 'install_ripgrep') jest.advanceTimersByTime(1_000);
  });
  await tool.execute({ ...args, timeout_ms: 100 }, ctx);
  const dir = permissionPath(getRipgrepCacheDir());
  expect(ctx.ask.mock.calls[1][0]).toEqual({
    permission: 'install_ripgrep',
    patterns: [dir],
    always: [dir],
    metadata: { tool: 'glob', action: 'auto_install_ripgrep', cache_dir: dir },
  });
  expect(run.mock.calls[0][0].allowAutoInstall).toBe(true);
  ctx.ask.mockImplementation(async ({ permission }) => {
    if (permission === 'install_ripgrep') throw new Error('declined');
  });
  await expect(tool.execute(args, ctx)).rejects.toThrow('declined');
  expect(run).toHaveBeenCalledTimes(1);
});

test('synchronous work exhausting the budget fails at normalization, before runner launch', async () => {
  const { tool, ctx, run } = setup({
    resolveCli: () => {
      const after = performance.now() + 1_000;
      spyOn(performance, 'now').mockReturnValue(after);
      return system;
    },
  });
  await expect(tool.execute({ ...args, timeout_ms: 100 }, ctx)).rejects.toThrow(
    /deadline/,
  );
  expect(ctx.metadata.mock.calls[0][0].metadata?.error_stage).toBe('normalize');
  expect(run).not.toHaveBeenCalled();
});

test('preflight that never settles is interrupted by the same deadline', async () => {
  const started = Promise.withResolvers<void>();
  const { tool, ctx, run } = setup({
    resolveCli: () => {
      started.resolve();
      return new Promise(() => {});
    },
  });
  jest.useFakeTimers();
  const pending = tool.execute({ ...args, timeout_ms: 100 }, ctx);
  await started.promise;
  jest.advanceTimersByTime(100);
  await expect(pending).rejects.toThrow(/deadline/);
  expect(run).not.toHaveBeenCalled();
});

test('runner cleanup can return partial results after the automatic deadline', async () => {
  const started = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  const { tool, ctx, dir } = setup({
    run: async (input, signal) => {
      started.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      await cleanup.promise;
      return {
        ...result(input.searchPath),
        timedOut: true,
        incomplete: true,
        exitCode: 124,
      };
    },
  });
  jest.useFakeTimers();
  const pending = tool.execute({ ...args, timeout_ms: 100 }, ctx);
  await started.promise;
  jest.advanceTimersByTime(100);
  jest.advanceTimersByTime(1_100);
  cleanup.resolve();
  expect(await pending).toMatchObject({
    output: expect.stringContaining(path.join(dir, 'src', 'a.ts')),
    metadata: { timed_out: true, incomplete: true, count: 1, exit_code: 124 },
  });
});

test('Effect permissions run once and a broken metadata channel does not discard output', async () => {
  const { tool, ctx, dir } = setup();
  const ask = mock(() => {});
  ctx.metadata.mockImplementation(() => {
    throw new Error('channel failed');
  });
  const response = await tool.execute(args, {
    ...ctx,
    // @ts-expect-error The v1 declaration only describes Promise-based hosts.
    ask: () => Effect.sync(ask),
  });
  expect(ask).toHaveBeenCalledTimes(1);
  expect(response).toMatchObject({
    output: path.join(dir, 'src', 'a.ts'),
    metadata: { count: 1 },
  });
  await expect(
    resolveOpenCodeEffect(Effect.fail(new Error('effect failed'))),
  ).rejects.toThrow('effect failed');
});

test('normalizes Windows permission separators without altering POSIX paths', () => {
  expect(permissionPath('C:\\src\\cache', 'win32')).toBe('C:/src/cache');
  expect(permissionPath('C:\\src\\cache', 'linux')).toBe('C:\\src\\cache');
});
