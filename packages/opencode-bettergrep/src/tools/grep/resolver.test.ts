import { afterEach, expect, jest, mock, test } from 'bun:test';
import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { probeExecutable } from './cli-probe';
import {
  invalidateGrepCliResolverCache,
  resetGrepCliResolverForTests,
  resolveGrepCliWithAutoInstall as resolve,
  resolveGrepCli,
} from './resolver';
import { setAbortKind } from './runtime';
import { createTempTracker, stubProcess } from './test-helpers';

const temps = createTempTracker();
const noCli = {
  findExecutable: () => null,
  getInstalledRipgrepPath: () => null,
};
const gnu = {
  findExecutable: (name: string) => (name === 'grep' ? process.execPath : null),
  getInstalledRipgrepPath: () => null,
  isSupportedGrep: () => true,
};
const managed = {
  path: '/tmp/managed-rg',
  backend: 'rg',
  source: 'managed-rg',
} as const;
const cancelled = /cancelled before execution started/i;
afterEach(() => {
  resetGrepCliResolverForTests();
  jest.useRealTimers();
});

test.skipIf(process.platform === 'win32')(
  'memoizes per deps and invalidates on stat, PATH or cache changes',
  async () => {
    const dir = temps.createDir();
    const binary = path.join(dir, 'rg');
    const calls = path.join(dir, 'calls');
    const script = (tag: string) =>
      `#!/bin/sh\necho hit >> "${calls}"\necho 'ripgrep ${tag}'\n`;
    writeFileSync(binary, script('v1'), { mode: 0o755 });
    const deps = { findExecutable: () => binary };
    const count = () => readFileSync(calls, 'utf8').trim().split('\n').length;
    expect((await resolve(deps)).path).toBe(binary);
    expect((await resolve(deps)).path).toBe(binary);
    expect(count()).toBe(1);
    writeFileSync(binary, script('v222222'));
    utimesSync(binary, 100, 100);
    await resolve(deps);
    expect(count()).toBe(2);
    const { PATH, XDG_CACHE_HOME, LOCALAPPDATA } = process.env;
    try {
      process.env.PATH = dir;
      await resolve(deps);
      expect(count()).toBe(3);
      process.env.XDG_CACHE_HOME = dir;
      process.env.LOCALAPPDATA = dir;
      await resolve(deps);
      expect(count()).toBe(4);
    } finally {
      Object.assign(process.env, { PATH, XDG_CACHE_HOME, LOCALAPPDATA });
    }
    await resolve(deps);
    expect(count()).toBe(5);
    await resolve({ ...deps });
    expect(count()).toBe(6);
  },
);

test('sync resolution prefers system rg, managed rg, then supported GNU grep', () => {
  const deps = {
    findExecutable: (name: string) => `/usr/bin/${name}`,
    getInstalledRipgrepPath: () => managed.path,
    isSupportedRipgrep: () => true,
    isSupportedGrep: () => true,
  };
  expect(resolveGrepCli(deps)).toEqual({
    path: '/usr/bin/rg',
    backend: 'rg',
    source: 'system-rg',
  });
  const rejected = { ...deps, isSupportedRipgrep: () => false };
  expect(resolveGrepCli(rejected)).toEqual(managed);
  expect(
    resolveGrepCli({
      ...gnu,
      getInstalledRipgrepPath: deps.getInstalledRipgrepPath,
    }),
  ).toEqual(managed);
  const missing = { ...rejected, getInstalledRipgrepPath: () => null };
  expect(resolveGrepCli(missing)).toEqual({
    path: '/usr/bin/grep',
    backend: 'grep',
    source: 'system-gnu-grep',
  });
  expect(resolveGrepCli({ ...missing, isSupportedGrep: () => false })).toEqual({
    path: 'rg',
    backend: 'rg',
    source: 'missing-rg',
  });
});

test('GNU memo survives rejected rg until its stamp changes', async () => {
  const file = path.join(temps.createDir(), 'rg');
  writeFileSync(file, '');
  const probe = mock(() => readFileSync(file, 'utf8') === 'rg');
  const deps = {
    ...gnu,
    findExecutable: (name: string) => (name === 'rg' ? file : process.execPath),
    isSupportedRipgrep: probe,
    installLatestStableRipgrep: async () => {
      throw Error('offline');
    },
  };
  expect((await resolve(deps)).backend).toBe('grep');
  expect((await resolve(deps)).backend).toBe('grep');
  expect(probe).toHaveBeenCalledTimes(1);
  writeFileSync(file, 'rg');
  expect((await resolve(deps)).backend).toBe('rg');
});

test('probe timeout escalates even when inherited pipes stay open', async () => {
  jest.useFakeTimers();
  const { stdout, stderr, proc, kill } = stubProcess();
  const pending = probeExecutable('stub', [], undefined, 500, () => proc);
  jest.advanceTimersByTime(499);
  expect(kill).not.toHaveBeenCalled();
  jest.advanceTimersByTime(1);
  expect(kill).toHaveBeenCalledTimes(1);
  // Let the stop notification start the independent pipe drain.
  await new Promise<void>((resolve) => setImmediate(resolve));
  jest.runAllTimers();
  expect((await pending).timedOut).toBe(true);
  expect(stdout.destroyed).toBe(true);
  expect(stderr.destroyed).toBe(true);
});

test('can cancel a live executable probe', async () => {
  const controller = new AbortController();
  const pending = probeExecutable(
    process.execPath,
    ['-e', 'setInterval(()=>{},1000)'],
    controller.signal,
  );
  controller.abort();
  await expect(pending).rejects.toThrow(cancelled);
});

test('failed install with GNU grep retries only after the TTL or explicit invalidation', async () => {
  jest.useFakeTimers();
  const install = mock(async () => {
    throw new Error('offline');
  });
  const probe = mock(() => false);
  const file = path.join(temps.createDir(), 'grep');
  writeFileSync(file, 'fake');
  const deps = {
    ...gnu,
    findExecutable: (name: string) => (name === 'rg' ? process.execPath : file),
    isSupportedRipgrep: probe,
    installLatestStableRipgrep: install,
  };
  expect(await resolve(deps)).toEqual({
    path: file,
    backend: 'grep',
    source: 'system-gnu-grep',
  });
  await resolve(deps);
  expect(install).toHaveBeenCalledTimes(1);
  expect(probe).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(600001);
  expect((await resolve(deps)).backend).toBe('grep');
  expect(install).toHaveBeenCalledTimes(2);
  expect(probe).toHaveBeenCalledTimes(2);
  invalidateGrepCliResolverCache();
  await resolve(deps);
  expect(install).toHaveBeenCalledTimes(3);
});

function pendingInstall() {
  const started = Promise.withResolvers<AbortSignal>();
  const pending = Promise.withResolvers<string>();
  const installLatestStableRipgrep = mock((signal?: AbortSignal) => {
    if (!signal) throw new Error('missing installer signal');
    started.resolve(signal);
    signal.addEventListener(
      'abort',
      () => pending.reject(new Error('aborted')),
      { once: true },
    );
    return pending.promise;
  });
  return {
    started: started.promise,
    finish: pending.resolve,
    installLatestStableRipgrep,
  };
}

test('runner timeout and public TimeoutError cache a failed install; user cancellation permits retry', async () => {
  for (const reason of ['runner-timeout', 'public-timeout', 'cancel']) {
    const { started, installLatestStableRipgrep } = pendingInstall();
    const deps = { ...gnu, installLatestStableRipgrep };
    const controller = new AbortController();
    const first = resolve(deps, controller.signal);
    await started;
    if (reason === 'runner-timeout') setAbortKind(controller.signal, 'timeout');
    controller.abort(
      reason === 'public-timeout'
        ? new DOMException('deadline', 'TimeoutError')
        : undefined,
    );
    await expect(first).rejects.toThrow(cancelled);
    expect((await resolve(deps)).backend).toBe('grep');
    expect(installLatestStableRipgrep).toHaveBeenCalledTimes(
      reason === 'cancel' ? 2 : 1,
    );
  }
});

test('a hung installer has its own deadline and falls back to GNU', async () => {
  jest.useFakeTimers();
  const started = Promise.withResolvers<AbortSignal>();
  const pending = resolve({
    ...gnu,
    installLatestStableRipgrep(signal) {
      if (!signal) throw new Error('missing installer signal');
      started.resolve(signal);
      return new Promise<string>(() => {});
    },
  });
  const signal = await started.promise;
  jest.advanceTimersByTime(30000);
  expect(signal.aborted).toBe(true);
  expect((await pending).backend).toBe('grep');
});

test('without GNU a failed install retries immediately, then reuses the installed rg', async () => {
  let installed: string | null = null;
  const install = mock(async () => {
    if (install.mock.calls.length === 1) throw new Error('offline');
    installed = managed.path;
    return installed;
  });
  const deps = {
    ...noCli,
    getInstalledRipgrepPath: () => installed,
    installLatestStableRipgrep: install,
  };
  await expect(resolve(deps)).rejects.toThrow(
    /Neither ripgrep \(rg\) nor GNU grep is available\..*offline/,
  );
  expect(await resolve(deps)).toEqual(managed);
  expect(await resolve(deps)).toEqual(managed);
  expect(install).toHaveBeenCalledTimes(2);
});

test('one caller cannot abort the shared install for another waiter', async () => {
  const { started, finish, installLatestStableRipgrep } = pendingInstall();
  const deps = { ...noCli, installLatestStableRipgrep };
  const controller = new AbortController();
  const first = resolve(deps, controller.signal);
  const signal = await started;
  const second = resolve(deps);
  controller.abort();
  await expect(first).rejects.toThrow(cancelled);
  expect(signal.aborted).toBe(false);
  finish(managed.path);
  expect(await second).toEqual(managed);
  expect(signal.aborted).toBe(false);
  expect(installLatestStableRipgrep).toHaveBeenCalledTimes(1);
});

test('pre-abort skips installation; the last waiter aborts it without blocking the next attempt', async () => {
  const { started, installLatestStableRipgrep } = pendingInstall();
  const deps = { ...noCli, installLatestStableRipgrep };
  await expect(resolve(deps, AbortSignal.abort())).rejects.toThrow(cancelled);
  expect(installLatestStableRipgrep).not.toHaveBeenCalled();
  const controller = new AbortController();
  const first = resolve(deps, controller.signal);
  const signal = await started;
  controller.abort();
  await expect(first).rejects.toThrow(cancelled);
  expect(signal.aborted).toBe(true);
  installLatestStableRipgrep.mockResolvedValueOnce(managed.path);
  expect(await resolve(deps)).toEqual(managed);
  expect(installLatestStableRipgrep).toHaveBeenCalledTimes(2);
});

test('reports the actual diagnostic for each unavailable backend', async () => {
  await expect(
    resolve({
      ...noCli,
      findExecutable: (name) => (name === 'rg' ? '/opt/bin/rg' : null),
      isSupportedRipgrep: () => false,
      installLatestStableRipgrep: async () => {
        throw new Error('network down');
      },
    }),
  ).rejects.toThrow(
    'Checked: system rg at /opt/bin/rg failed its --version check; no valid managed rg; system grep not found on PATH. Auto-install error: network down',
  );
});
