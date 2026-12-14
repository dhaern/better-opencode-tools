/// <reference types="bun-types" />

import { afterEach, describe, expect, jest, mock, test } from 'bun:test';
import { symlinkSync } from 'node:fs';
import path from 'node:path';
import { resolveOpenCodeEffect } from '@better-opencode/internal/host/effects';
import { Effect } from 'effect';
import { DEFAULT_GLOB_LIMIT, DEFAULT_GLOB_TIMEOUT_MS } from './constants';
import { MAX_TIMEOUT_MS } from './normalize';
import { getRipgrepCacheDir } from './rg-cache';
import {
  createExecutionContext,
  createTempTracker,
  within,
} from './test-helpers';
import { createGlobTool } from './tool';
import { permissionPath } from './tool-adapter';
import type { GlobRunner, GlobSearchResult } from './types';

describe('tools/glob/tool', () => {
  afterEach(() => jest.useRealTimers());
  const temps = createTempTracker();
  const resolveSystem = () => ({
    path: 'rg',
    backend: 'rg' as const,
    source: 'system-rg' as const,
  });

  function getAskInput(
    ctx: ReturnType<typeof createExecutionContext>,
    index = 0,
  ) {
    const call = ctx.ask.mock.calls[index] as unknown as
      | [
          {
            permission: string;
            patterns: string[];
            always: string[];
            metadata: Record<string, unknown>;
          },
        ]
      | undefined;

    if (!call) throw new Error('ask was not called');
    return call[0];
  }

  function getMetadataInput(ctx: ReturnType<typeof createExecutionContext>) {
    const call = ctx.metadata.mock.calls[0] as unknown as
      | [
          {
            title: string;
            metadata: Record<string, unknown>;
          },
        ]
      | undefined;

    if (!call) throw new Error('metadata was not called');
    return call[0];
  }

  test('asks permission, runs rg, returns output text, and emits metadata', async () => {
    const repoDir = temps.createRepo();
    const run: GlobRunner = mock(async (input) => {
      expect(input.searchPath).toBe(path.join(repoDir, 'src'));
      return {
        files: [path.join(repoDir, 'src', 'a.ts')],
        count: 1,
        backend: 'rg' as const,
        truncated: false,
        incomplete: false,
        timedOut: false,
        cancelled: false,
        exitCode: 0,
        command: ['rg', '--files'],
        cwd: input.searchPath,
        stderr: '',
      };
    });
    const glob = createGlobTool(
      { directory: repoDir, worktree: repoDir, client: {} } as any,
      { run, resolveCli: resolveSystem },
    );
    const ctx = createExecutionContext(repoDir);

    const result = await glob.execute(
      { pattern: '*.ts', path: 'src' },
      ctx as any,
    );

    expect(result).toEqual({
      title: '*.ts',
      output: path.join(repoDir, 'src', 'a.ts'),
      metadata: expect.objectContaining({ count: 1, truncated: false }),
    });
    expect(ctx.ask).toHaveBeenCalledTimes(1);
    expect(ctx.metadata).toHaveBeenCalledTimes(1);

    const ask = getAskInput(ctx);
    expect(ask).toEqual({
      permission: 'glob',
      patterns: ['*.ts'],
      always: ['*'],
      metadata: {
        backend: 'rg',
        pattern: '*.ts',
        path: 'src',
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
    });

    const metadata = getMetadataInput(ctx);
    expect(metadata.title).toBe('*.ts');
    expect(metadata.metadata.count).toBe(1);
    expect(metadata.metadata.truncated).toBe(false);
    expect(metadata.metadata.sort_by).toBe('mtime');
    expect(metadata.metadata.sort_order).toBe('desc');
  });

  test('emits metadata when normalization fails', async () => {
    const repoDir = temps.createRepo();
    const glob = createGlobTool({
      directory: repoDir,
      worktree: repoDir,
      client: {},
    } as any);
    const ctx = createExecutionContext(repoDir);

    await expect(
      glob.execute({ pattern: '*.ts', path: 'missing' }, ctx as any),
    ).rejects.toThrow(/Search path does not exist/);

    const metadata = getMetadataInput(ctx);
    expect(metadata.title).toBe('*.ts');
    expect(metadata.metadata.error_stage).toBe('normalize');
    expect(metadata.metadata.count).toBe(0);
  });

  test('rejects an excessive deadline before requesting permission', async () => {
    const repoDir = temps.createRepo();
    const glob = createGlobTool({
      directory: repoDir,
      worktree: repoDir,
      client: {},
    } as any);
    const ctx = createExecutionContext(repoDir);
    await expect(
      glob.execute(
        { pattern: '*.ts', path: 'src', timeout_ms: MAX_TIMEOUT_MS + 1 },
        ctx as any,
      ),
    ).rejects.toThrow(/timeout_ms must not exceed/);
    expect(ctx.ask).not.toHaveBeenCalled();
    expect(getMetadataInput(ctx).metadata.error_stage).toBe('normalize');
  });

  test('keeps normalization stage when a CPU-bound resolver exhausts the deadline', async () => {
    const repoDir = temps.createRepo();
    const ctx = createExecutionContext(repoDir);
    const run: GlobRunner = mock(async () => {
      throw new Error('runner must not be called');
    });
    const glob = createGlobTool(
      { directory: repoDir, worktree: repoDir, client: {} } as any,
      {
        run,
        resolveCli: () => {
          const until = performance.now() + 80;
          while (performance.now() < until) {}
          return resolveSystem();
        },
      },
    );

    await expect(
      glob.execute(
        { pattern: '*.ts', path: 'src', timeout_ms: 20 },
        ctx as any,
      ),
    ).rejects.toThrow();
    expect(getMetadataInput(ctx).metadata.error_stage).toBe('normalize');
    expect(run).not.toHaveBeenCalled();
  });

  test('classifies a rejected permission prompt as permission failure', async () => {
    const repoDir = temps.createRepo();
    const ctx = createExecutionContext(repoDir);
    ctx.ask.mockImplementation(async () => {
      throw new Error('permission refused');
    });
    const run: GlobRunner = mock(async () => {
      throw new Error('runner must not be called');
    });
    const glob = createGlobTool(
      { directory: repoDir, worktree: repoDir, client: {} } as any,
      { run, resolveCli: resolveSystem },
    );

    await expect(
      glob.execute({ pattern: '*.ts', path: 'src' }, ctx as any),
    ).rejects.toThrow('permission refused');
    expect(getMetadataInput(ctx).metadata.error_stage).toBe('permission');
    expect(run).not.toHaveBeenCalled();
  });

  test('does not let metadata failure break successful glob output', async () => {
    const repoDir = temps.createRepo();
    const run: GlobRunner = mock(async (input) => ({
      files: [path.join(repoDir, 'src', 'a.ts')],
      count: 1,
      backend: 'rg' as const,
      truncated: false,
      incomplete: false,
      timedOut: false,
      cancelled: false,
      exitCode: 0,
      cwd: input.searchPath,
      stderr: '',
    }));
    const glob = createGlobTool(
      { directory: repoDir, worktree: repoDir, client: {} } as any,
      { run, resolveCli: resolveSystem },
    );
    const ctx = {
      ...createExecutionContext(repoDir),
      metadata: mock(() => {
        throw new Error('metadata channel failed');
      }),
    };

    const result = await glob.execute(
      { pattern: '*.ts', path: 'src' },
      ctx as any,
    );

    expect(result).toEqual({
      title: '*.ts',
      output: path.join(repoDir, 'src', 'a.ts'),
      metadata: expect.objectContaining({ count: 1 }),
    });
  });

  test('asks external_directory permission for searches outside the worktree', async () => {
    const worktree = temps.createRepo();
    const outside = temps.createRepo();
    const run: GlobRunner = mock(async (input) => ({
      files: [path.join(outside, 'src', 'a.ts')],
      count: 1,
      backend: 'rg' as const,
      truncated: false,
      incomplete: false,
      timedOut: false,
      cancelled: false,
      exitCode: 0,
      cwd: input.searchPath,
      stderr: '',
    }));
    const tool = createGlobTool(
      { directory: worktree, worktree, client: {} } as any,
      { run, resolveCli: resolveSystem },
    );
    const ctx = createExecutionContext(worktree);

    await tool.execute({ pattern: '*.ts', path: outside }, ctx as any);

    expect(ctx.ask).toHaveBeenCalledTimes(2);
    const external = getAskInput(ctx, 1);
    const pattern = `${outside.replace(/\\/g, '/')}/*`;
    expect(external).toEqual({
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
  });

  test('rejects unsupported symlink traversal before filesystem permissions', async () => {
    const worktree = temps.createRepo();
    const run: GlobRunner = mock(async () => {
      throw new Error('runner must not be called');
    });
    const tool = createGlobTool(
      { directory: worktree, worktree, client: {} } as any,
      { run, resolveCli: resolveSystem },
    );
    const ctx = createExecutionContext(worktree);

    await expect(
      tool.execute({ pattern: '*.ts', follow_symlinks: true }, ctx as any),
    ).rejects.toThrow(/follow_symlinks:true is unsupported/);
    expect(run).not.toHaveBeenCalled();
    expect(ctx.ask).not.toHaveBeenCalled();
    expect(
      ctx.ask.mock.calls.some(
        (call) =>
          (call as unknown as [{ permission: string }])[0].permission ===
          'external_directory',
      ),
    ).toBe(false);
  });

  test('does not treat filesystem root worktree as an allowed boundary', async () => {
    const projectDir = temps.createRepo();
    const outside = temps.createRepo();
    const run: GlobRunner = mock(async (input) => ({
      files: [path.join(outside, 'src', 'a.ts')],
      count: 1,
      backend: 'rg' as const,
      truncated: false,
      incomplete: false,
      timedOut: false,
      cancelled: false,
      exitCode: 0,
      cwd: input.searchPath,
      stderr: '',
    }));
    const tool = createGlobTool(
      { directory: projectDir, worktree: '/', client: {} } as any,
      { run, resolveCli: resolveSystem },
    );
    const ctx = createExecutionContext(projectDir, '/');

    await tool.execute({ pattern: '*.ts', path: outside }, ctx as any);

    expect(ctx.ask).toHaveBeenCalledTimes(2);
    const external = getAskInput(ctx, 1);
    expect(external.permission).toBe('external_directory');
  });

  test('asks external_directory before probing missing external paths', async () => {
    const repoDir = temps.createRepo();
    const outsideRoot = temps.createDir('opencode-betterglob-outside');
    const missing = path.join(outsideRoot, 'missing');
    const tool = createGlobTool({
      directory: repoDir,
      worktree: repoDir,
      client: {},
    } as any);
    const ctx = createExecutionContext(repoDir);

    await expect(
      tool.execute({ pattern: '*.ts', path: missing }, ctx as any),
    ).rejects.toThrow(/Search path does not exist/);

    expect(ctx.ask).toHaveBeenCalledTimes(2);
    const external = getAskInput(ctx, 1);
    expect(external.permission).toBe('external_directory');
  });

  test('rejects follow_symlinks even when the search stays inside the worktree', async () => {
    const repoDir = temps.createRepo();
    const run: GlobRunner = mock(async (input) => ({
      files: [path.join(repoDir, 'src', 'a.ts')],
      count: 1,
      backend: 'rg' as const,
      truncated: false,
      incomplete: false,
      timedOut: false,
      cancelled: false,
      exitCode: 0,
      cwd: input.searchPath,
      stderr: '',
    }));
    const tool = createGlobTool(
      { directory: repoDir, worktree: repoDir, client: {} } as any,
      { run, resolveCli: resolveSystem },
    );
    const ctx = createExecutionContext(repoDir);

    await expect(
      tool.execute(
        { pattern: '*.ts', path: 'src', follow_symlinks: true },
        ctx as any,
      ),
    ).rejects.toThrow(/follow_symlinks:true is unsupported/);
    expect(run).not.toHaveBeenCalled();
  });

  test('cancels a pending permission request without leaving execute pending', async () => {
    const repoDir = temps.createRepo();
    const controller = new AbortController();
    const pendingAsk = new Promise<void>(() => undefined);
    const run: GlobRunner = mock(async () => {
      throw new Error('runner must not be called');
    });
    const tool = createGlobTool(
      { directory: repoDir, worktree: repoDir, client: {} } as any,
      { run, resolveCli: resolveSystem },
    );
    const ctx = {
      ...createExecutionContext(repoDir),
      abort: controller.signal,
      ask: mock(() => pendingAsk),
    };

    const pending = tool.execute({ pattern: '*.ts' }, ctx as any);
    await Promise.resolve();
    controller.abort();

    await expect(pending).rejects.toThrow(/aborted|abort/i);
    expect(run).not.toHaveBeenCalled();
  });

  test('asks external_directory after normalization when an internal symlink resolves outside', async () => {
    const repoDir = temps.createRepo();
    const outside = temps.createRepo();
    const linked = path.join(repoDir, 'linked');
    symlinkSync(outside, linked, 'dir');
    const run: GlobRunner = mock(async (input) => ({
      files: [path.join(outside, 'src', 'a.ts')],
      count: 1,
      backend: 'rg' as const,
      truncated: false,
      incomplete: false,
      timedOut: false,
      cancelled: false,
      exitCode: 0,
      cwd: input.searchPath,
      stderr: '',
    }));
    const tool = createGlobTool(
      { directory: repoDir, worktree: repoDir, client: {} } as any,
      { run, resolveCli: resolveSystem },
    );
    const ctx = createExecutionContext(repoDir);

    await tool.execute({ pattern: '*.ts', path: 'linked' }, ctx as any);

    expect(ctx.ask).toHaveBeenCalledTimes(2);
    const external = getAskInput(ctx, 1);
    expect(external.permission).toBe('external_directory');
    expect(external.metadata.filepath).toBe(outside);
  });

  test('interrupts a resolver that exceeds the automatic deadline', async () => {
    const repoDir = temps.createRepo();
    const run: GlobRunner = mock(async () => {
      throw new Error('runner must not be called');
    });
    const never = new Promise<ReturnType<typeof resolveSystem>>(
      () => undefined,
    );
    const tool = createGlobTool(
      { directory: repoDir, worktree: repoDir, client: {} } as any,
      { run, resolveCli: () => never },
    );
    const ctx = createExecutionContext(repoDir);

    await expect(
      within(
        tool.execute(
          { pattern: '*.ts', path: 'src', timeout_ms: 10 },
          ctx as any,
        ),
      ),
    ).rejects.toThrow(/deadline|aborted/i);
    expect(run).not.toHaveBeenCalled();
  });

  test('passes the outer deadline to the runner and keeps its partial result', async () => {
    const repoDir = temps.createRepo();
    let receivedSignal: AbortSignal | undefined;
    const run: GlobRunner = mock(
      async (input, signal) =>
        new Promise<GlobSearchResult>((resolve) => {
          receivedSignal = signal;
          const finish = () =>
            resolve({
              files: [path.join(repoDir, 'src', 'a.ts')],
              count: 1,
              backend: 'rg' as const,
              truncated: false,
              incomplete: true,
              timedOut: true,
              cancelled: false,
              exitCode: 124,
              cwd: input.searchPath,
              stderr: '',
            });
          if (signal.aborted) finish();
          else signal.addEventListener('abort', finish, { once: true });
        }),
    );
    const tool = createGlobTool(
      { directory: repoDir, worktree: repoDir, client: {} } as any,
      { run, resolveCli: resolveSystem },
    );
    const ctx = createExecutionContext(repoDir);

    const result = await within(
      tool.execute(
        { pattern: '*.ts', path: 'src', timeout_ms: 50 },
        ctx as any,
      ),
    );

    expect(result).toBeDefined();
    if (!result) return;
    expect(receivedSignal?.aborted).toBe(true);
    expect(result).toEqual({
      title: '*.ts',
      output: expect.stringContaining(path.join(repoDir, 'src', 'a.ts')),
      metadata: expect.objectContaining({
        timed_out: true,
        incomplete: true,
        count: 1,
      }),
    });
  });

  test('waits for bounded runner cleanup after the execution deadline', async () => {
    const repoDir = temps.createRepo();
    let receivedSignal: AbortSignal | undefined;
    const started = Promise.withResolvers<void>();
    const run: GlobRunner = mock(
      async (input, signal) =>
        new Promise<GlobSearchResult>((resolve) => {
          receivedSignal = signal;
          started.resolve();
          signal.addEventListener(
            'abort',
            () => {
              setTimeout(
                () =>
                  resolve({
                    files: [path.join(repoDir, 'src', 'a.ts')],
                    count: 1,
                    backend: 'rg' as const,
                    truncated: false,
                    incomplete: true,
                    timedOut: true,
                    cancelled: false,
                    exitCode: 124,
                    cwd: input.searchPath,
                    stderr: 'cleanup completed',
                  }),
                1_100,
              );
            },
            { once: true },
          );
        }),
    );
    const tool = createGlobTool(
      { directory: repoDir, worktree: repoDir, client: {} } as any,
      { run, resolveCli: resolveSystem },
    );
    const ctx = createExecutionContext(repoDir);
    jest.useFakeTimers();
    const pending = tool.execute(
      { pattern: '*.ts', path: 'src', timeout_ms: 20 },
      ctx as any,
    );
    await started.promise;
    jest.advanceTimersByTime(20);
    await Promise.resolve();
    jest.advanceTimersByTime(1100);
    jest.useRealTimers();
    const result = await within(pending);
    expect(result).toBeDefined();
    if (!result) return;
    expect(receivedSignal?.aborted).toBe(true);
    expect(result).toEqual({
      title: '*.ts',
      output: expect.stringContaining(path.join(repoDir, 'src', 'a.ts')),
      metadata: expect.objectContaining({
        timed_out: true,
        incomplete: true,
        count: 1,
        error: undefined,
      }),
    });
  });

  test('asks permission before auto-installing ripgrep when missing', async () => {
    const repoDir = temps.createRepo();
    const toolPath = '/tmp/fake-rg';
    const run: GlobRunner = mock(async (input) => ({
      files: [path.join(repoDir, 'src', 'a.ts')],
      count: 1,
      backend: 'rg' as const,
      truncated: false,
      incomplete: false,
      timedOut: false,
      cancelled: false,
      exitCode: 0,
      command: [toolPath, '--files'],
      cwd: input.searchPath,
      stderr: '',
    }));
    const tool = createGlobTool(
      { directory: repoDir, worktree: repoDir, client: {} } as any,
      {
        run,
        resolveCli: () => ({
          path: 'rg',
          backend: 'rg',
          source: 'missing-rg',
        }),
      },
    );
    const ctx = createExecutionContext(repoDir);

    await tool.execute({ pattern: '*.ts', path: 'src' }, ctx as any);

    expect(ctx.ask).toHaveBeenCalledTimes(2);
    const install = getAskInput(ctx, 1);
    expect(install.permission).toBe('install_ripgrep');
    expect(install.metadata.action).toBe('auto_install_ripgrep');
    const cacheDir = permissionPath(getRipgrepCacheDir());
    expect(install).toEqual({
      permission: 'install_ripgrep',
      patterns: [cacheDir],
      always: [cacheDir],
      metadata: {
        tool: 'glob',
        action: 'auto_install_ripgrep',
        cache_dir: cacheDir,
      },
    });
  });

  test('supports ask implementations that return Effect', async () => {
    const repoDir = temps.createRepo();
    const run: GlobRunner = mock(async (input) => ({
      files: [path.join(repoDir, 'src', 'a.ts')],
      count: 1,
      backend: 'rg' as const,
      truncated: false,
      incomplete: false,
      timedOut: false,
      cancelled: false,
      exitCode: 0,
      cwd: input.searchPath,
      stderr: '',
    }));
    const tool = createGlobTool(
      { directory: repoDir, worktree: repoDir, client: {} } as any,
      { run, resolveCli: resolveSystem },
    );
    let calls = 0;
    const ctx = {
      ...createExecutionContext(repoDir),
      ask: mock(() =>
        Effect.sync(() => {
          calls += 1;
        }),
      ),
    };

    const result = await tool.execute(
      { pattern: '*.ts', path: 'src' },
      ctx as any,
    );

    expect(result).toEqual({
      title: '*.ts',
      output: path.join(repoDir, 'src', 'a.ts'),
      metadata: expect.objectContaining({ count: 1 }),
    });
    expect(calls).toBe(1);
    await expect(
      resolveOpenCodeEffect(Effect.fail(new Error('effect failed'))),
    ).rejects.toThrow('effect failed');
  });

  test('normalizes Windows permission separators without altering POSIX paths', () => {
    expect(permissionPath('C:\\src\\cache', 'win32')).toBe('C:/src/cache');
    expect(permissionPath('C:\\src\\cache', 'linux')).toBe('C:\\src\\cache');
  });
});
