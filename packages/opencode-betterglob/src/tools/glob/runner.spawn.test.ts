import { afterEach, expect, jest, mock, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { adaptDirectSearch, type SearchExit } from '../../utils/process-output';
import { normalizeGlobInputAsync } from './normalize';
import {
  createDefaultRunnerDeps,
  createRipgrepRunner,
  type RunnerDeps,
} from './runner';
import { collectMatchedPaths } from './runner-output';
import { createRepoContext, createTempTracker, within } from './test-helpers';

const temps = createTempTracker();
const posix = process.platform === 'win32' ? test.skip : test;
const cli = {
  path: 'injected-rg',
  backend: 'rg',
  source: 'system-rg',
} as const;
const resolve = async () => cli;
const timeout = new DOMException('deadline', 'TimeoutError');
afterEach(() => jest.useRealTimers());

async function fixture(limit = 1) {
  const root = temps.createRepo();
  const input = await normalizeGlobInputAsync(
    { pattern: '*.ts', path: 'src', limit },
    createRepoContext(root),
  );
  const controller = new AbortController();
  const child = new EventEmitter() as ChildProcess;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const kill = mock(() => true);
  child.kill = kill;
  const started = Promise.withResolvers<void>();
  const run = (deps: Partial<RunnerDeps> = {}) =>
    createRipgrepRunner({
      resolve,
      spawn: () => {
        started.resolve();
        return adaptDirectSearch(child, {});
      },
      ...deps,
    })(input, controller.signal);
  return {
    root,
    input,
    controller,
    child,
    kill,
    run,
    started: started.promise,
    file: path.join(input.searchPath, 'a.ts'),
  };
}

test('direct spawn errors wait for close and stop through the child only once', async () => {
  const { child, run, kill, started } = await fixture();
  const pending = run();
  await started;
  child.emit('error', new Error('spawn failed'));
  expect(kill).toHaveBeenCalledTimes(1);
  child.stderr?.emit('data', 'late diagnostic');
  child.emit('close', null, null);
  expect(await pending).toMatchObject({
    error: 'spawn failed',
    stderr: 'late diagnostic',
    incomplete: true,
  });
});

test.each(['stdout', 'stderr'] as const)(
  'direct %s errors retain collected rows and destroy both readers',
  async (stream) => {
    const { child, run, kill, started, file } = await fixture();
    const pending = run();
    await started;
    child.stdout?.emit('data', 'a.ts\0');
    child[stream]?.emit('error', new Error('read failed'));
    child.emit('close', 0, null);
    expect(await pending).toMatchObject({
      files: [file],
      exitCode: 0,
      error: 'read failed',
      incomplete: true,
    });
    expect(kill).toHaveBeenCalledTimes(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const pipe of [child.stdout, child.stderr]) {
      expect(pipe?.destroyed).toBe(true);
      expect(pipe?.listenerCount('data')).toBe(0);
      expect(pipe?.listenerCount('error')).toBe(0);
    }
  },
);

test('cancel retains late rows and diagnostics and uses 130 without an exit status', async () => {
  const { child, run, controller, started, file } = await fixture();
  const pending = run();
  await started;
  controller.abort();
  child.stdout?.emit('data', 'a.ts\0b.ts\0unfinished');
  child.stderr?.emit('data', 'late');
  child.emit('close', null, null);
  expect(await pending).toMatchObject({
    cancelled: true,
    truncated: true,
    exitCode: 130,
    incomplete: true,
    files: [file],
    stderr: 'late',
  });
});

test('a limit stop keeps its classification through timeout and failed cleanup', async () => {
  const { child, run, input, controller, file } = await fixture();
  const done = Promise.withResolvers<SearchExit>();
  const stopped = Promise.withResolvers<void>();
  const stop = mock(() => stopped.resolve());
  const pending = run({
    spawn: () => {
      queueMicrotask(() => child.stdout?.emit('data', 'a.ts\0b.ts\0'));
      return {
        child,
        stop,
        readExit: () => undefined,
        completed: done.promise,
      };
    },
  });
  await stopped.promise;
  controller.abort(timeout);
  child.stderr?.emit('data', 'late cleanup diagnostic');
  done.resolve({
    code: 2,
    signal: null,
    error: 'cleanup unconfirmed: watchdog',
  });
  expect(await pending).toMatchObject({
    files: [file],
    truncated: true,
    cancelled: false,
    timedOut: false,
    incomplete: true,
    error: 'cleanup unconfirmed: watchdog',
    exitCode: 2,
    stderr: 'late cleanup diagnostic',
    cwd: input.searchPath,
  });
  expect(stop).toHaveBeenCalledTimes(1);
});

test('a stalled cleanup preserves the timeout and ignores late completion', async () => {
  const { run, child, controller, file } = await fixture();
  const done = Promise.withResolvers<SearchExit>();
  const pending = run({
    cleanupWaitMs: 0,
    spawn: () => {
      queueMicrotask(() => {
        child.stdout?.emit('data', 'a.ts\0');
        controller.abort(timeout);
        child.stdout?.emit('data', 'b.ts\0');
      });
      return {
        child,
        completed: done.promise,
        readExit: () => ({ code: 0, signal: null }),
        stop: () => {},
      };
    },
  });
  const result = await within(pending);
  done.resolve({ code: 0, signal: null });
  await done.promise;
  expect(result).toMatchObject({
    files: [file],
    exitCode: 0,
    timedOut: true,
    truncated: true,
    incomplete: true,
    error: expect.stringContaining('cleanup wait deadline exceeded'),
  });
  expect(child.listenerCount('error')).toBe(0);
});

posix(
  'the default search stops the entire wrapper group at the limit without waiting out grace',
  async () => {
    const { root, file, run } = await fixture();
    const executable = path.join(root, 'fake-rg');
    writeFileSync(
      executable,
      `#!/bin/sh\nnode -e 'process.stdout.write("a.ts\\0b.ts\\0"); setInterval(()=>{},1000)' &\nwait\n`,
      { mode: 0o755 },
    );
    // The wrapper's child inherits the pipe. Only group termination closes it before drain.
    const result = await within(
      run({
        ...createDefaultRunnerDeps(),
        killGraceMs: 10_000,
        postExitDrainMs: 10_000,
        resolve: async () => ({ ...cli, path: executable }),
      }),
    );
    expect(result).toMatchObject({
      files: [file],
      truncated: true,
      incomplete: false,
      timedOut: false,
    });
  },
);

posix(
  'the default search escalates when a running executable ignores TERM',
  async () => {
    const { root, file, run, controller } = await fixture();
    const executable = path.join(root, 'fake-rg');
    writeFileSync(
      executable,
      `#!/usr/bin/env node\nprocess.on('SIGTERM',()=>{});process.stdout.write('a.ts\\0');setInterval(()=>{},1000);`,
      { mode: 0o755 },
    );
    const deps = createDefaultRunnerDeps();
    const result = await within(
      run({
        ...deps,
        resolve: async () => ({ ...cli, path: executable }),
        spawn: (...args) => {
          const search = deps.spawn(...args);
          search.child.stdout?.once('data', () => controller.abort(timeout));
          return search;
        },
      }),
    );
    expect(result).toMatchObject({
      files: [file],
      timedOut: true,
      incomplete: true,
    });
    expect(result.error).toBeUndefined();
  },
);

test('pre-abort skips resolution, and cancellation after resolution skips spawn', async () => {
  const { controller, run } = await fixture();
  const spawn = mock(() => {
    throw new Error('unexpected spawn');
  });
  const resolved = mock(async () => ({
    ...cli,
    get path() {
      controller.abort();
      return cli.path;
    },
  }));
  expect(await run({ resolve: resolved, spawn })).toMatchObject({
    cancelled: true,
    exitCode: 130,
    incomplete: true,
  });
  await run({ resolve: resolved, spawn });
  expect(resolved).toHaveBeenCalledTimes(1);
  expect(spawn).not.toHaveBeenCalled();
});

test('resolution and spawn failures do not wait for the search deadline', async () => {
  const { run } = await fixture();
  jest.useFakeTimers();
  expect(
    (
      await run({
        resolve: async () => {
          throw new Error('resolve failed');
        },
      })
    ).error,
  ).toBe('resolve failed');
  expect(
    (
      await run({
        spawn: () => {
          throw new Error('spawn threw');
        },
      })
    ).error,
  ).toBe('spawn threw');
});

test('the automatic deadline also bounds a stalled resolver', async () => {
  const { run, input } = await fixture();
  jest.useFakeTimers();
  const pending = run({ resolve: () => new Promise(() => {}) });
  jest.advanceTimersByTime(input.timeoutMs);
  expect(await pending).toMatchObject({
    timedOut: true,
    incomplete: true,
    exitCode: 124,
  });
});

test('exit 2 is partial only when a complete row survived', async () => {
  const finish = async (rows: string, diagnostic: string) => {
    const { run, child, started } = await fixture();
    const pending = run();
    await started;
    child.stdout?.emit('data', rows);
    child.stderr?.emit('data', diagnostic);
    child.emit('close', 2, null);
    return pending;
  };
  expect((await finish('', '')).error).toBe('rg exited with code 2');
  expect((await finish('unfinished', 'denied')).error).toBe('denied');
  const partial = await finish('a.ts\0', 'x'.repeat(8193));
  expect(partial).toMatchObject({
    count: 1,
    truncated: false,
    incomplete: true,
    exitCode: 2,
  });
  expect(partial.error).toBeUndefined();
  expect(partial.stderr).toEndWith('[stderr truncated at 8192 bytes]');
});

test('only complete NUL records count, including across UTF-8 and overflow splits', async () => {
  const { input } = await fixture(2);
  const stream = new PassThrough();
  const overflow = mock(() => {});
  const collected = collectMatchedPaths(input, stream, overflow);
  for (const byte of Buffer.from('é.ts\0odd\nname.ts\0\0unfinished'))
    stream.write(Buffer.from([byte]));
  expect(overflow).not.toHaveBeenCalled();
  expect(collected.overflowed()).toBe(false);
  const end = once(stream, 'end');
  stream.end('\0more\0fragment');
  await end;
  expect(overflow).toHaveBeenCalledTimes(1);
  expect(collected.overflowed()).toBe(true);
  expect(collected.read()).toEqual(
    ['é.ts', 'odd\nname.ts'].map((name) => path.join(input.searchPath, name)),
  );
});
