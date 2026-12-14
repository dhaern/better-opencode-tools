import { afterEach, expect, jest, test } from 'bun:test';
import { executeDirectMode } from './direct';
import { normalizeGrepInput } from './normalize';
import {
  attachTerminationHandlers,
  createFriendlySpawnError,
  killProcess,
  setAbortKind,
  type spawnRipgrep,
  waitForExitAndStderr,
} from './runtime';
import { createRepoContext, stubProcess } from './test-helpers';

afterEach(() => jest.useRealTimers());

test('repeated termination escalates once at 500ms, never after exit', async () => {
  jest.useFakeTimers();
  const child = stubProcess();
  const controller = new AbortController();
  const termination = attachTerminationHandlers(
    child.proc,
    20,
    controller.signal,
  );
  jest.advanceTimersByTime(20);
  controller.abort();
  killProcess(child.proc);
  expect(termination.state).toEqual({ timedOut: true, cancelled: false });
  expect(child.kill.mock.calls).toEqual([[undefined]]);
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersByTime(499);
  expect(child.kill).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(1);
  expect(child.kill.mock.calls).toEqual([[undefined], ['SIGKILL']]);
  child.exit.resolve(1);
  termination.cleanup();

  const early = stubProcess();
  killProcess(early.proc);
  early.exit.resolve(0);
  await early.proc.exited;
  jest.advanceTimersByTime(500);
  expect(early.kill).toHaveBeenCalledTimes(1);
});

test('termination preserves an upstream timeout versus cancellation', () => {
  jest.useFakeTimers();
  const stop = (timeout: boolean) => {
    const { proc, exit, kill } = stubProcess();
    const controller = new AbortController();
    if (timeout) setAbortKind(controller.signal, 'timeout');
    const termination = attachTerminationHandlers(
      proc,
      5000,
      controller.signal,
    );
    controller.abort();
    jest.advanceTimersByTime(5000);
    expect(kill.mock.calls).toEqual([[undefined], ['SIGKILL']]);
    exit.resolve(1);
    termination.cleanup();
    return termination.state;
  };
  expect(stop(false)).toEqual({ timedOut: false, cancelled: true });
  expect(stop(true)).toEqual({ timedOut: true, cancelled: false });
});

const cli = {
  path: '/definitely-not-installed/rg',
  backend: 'rg',
  source: 'system-rg',
} as const;
function direct(spawn?: typeof spawnRipgrep) {
  const input = normalizeGrepInput(
    { pattern: 'needle' },
    createRepoContext(process.cwd()),
  );
  return executeDirectMode(
    input,
    new AbortController().signal,
    cli,
    undefined,
    spawn,
  );
}

test('synchronous and asynchronous ENOENT report the actual missing backend', async () => {
  const failure = Object.assign(new Error('spawn failed'), { code: 'ENOENT' });
  expect(
    createFriendlySpawnError(failure, { backend: 'grep', path: 'grep' }),
  ).toBe(
    'grep is not available. ripgrep was unavailable or auto-install failed, and GNU grep could not be executed.',
  );
  const asyncFailure = await direct();
  expect(asyncFailure.error).toBe(
    'rg is not available. Install ripgrep or allow the managed ripgrep installer to run.',
  );
  const syncFailure = await direct(() => {
    throw failure;
  });
  expect(syncFailure.error).toBe(asyncFailure.error);
  expect(syncFailure.backend).toBe('rg');
  expect(syncFailure.command?.[0]).toBe(cli.path);
});

test('a rejected exit is observed and EMFILE remains retryable', async () => {
  const { proc, exit, stdout, stderr } = stubProcess();
  const failure = Object.assign(new Error('too many files'), {
    code: 'EMFILE',
  });
  exit.reject(failure);
  stdout.end();
  stderr.end();
  expect((await waitForExitAndStderr(proc, Promise.resolve(''))).error).toBe(
    failure,
  );
  await expect(direct(() => proc)).rejects.toThrow('too many files');
  killProcess(proc);
});

test('invalid JSON destroys a Node pipe without waiting for EOF or a timeout', async () => {
  const { proc, exit, stdout, stderr } = stubProcess();
  stdout.write('not JSON\n');
  stderr.end();
  exit.resolve(0);
  const result = await direct(() => proc);
  expect(result.error).toContain('invalid JSON');
  expect(result.timedOut).toBe(false);
  expect(stdout.destroyed).toBe(true);
});
