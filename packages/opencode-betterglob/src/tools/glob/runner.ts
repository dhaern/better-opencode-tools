import { spawn as nodeSpawn } from 'node:child_process';
import { AbortWaitError, raceSignal } from '../../utils/abort';
import {
  adaptDirectSearch,
  cleanupBudget,
  DEFAULT_SEARCH_KILL_GRACE_MS,
  type ManagedSearch,
  type SearchExit,
  toErrorMessage,
  waitForManagedCleanup,
  watchCappedStream,
  watchSearchCompletion,
} from '../../utils/process-output';
import { resolveGlobCliWithAutoInstall } from './resolver';
import { buildRgCommand } from './rg-args';
import { collectMatchedPaths } from './runner-output';
import { AutoClock } from './tool-deadline';
import type {
  GlobRunner,
  GlobSearchResult,
  NormalizedGlobInput,
} from './types';

interface SpawnOptions {
  cwd: string;
  stdio: ['ignore', 'pipe', 'pipe'];
  killGraceMs?: number;
  postExitDrainMs?: number;
}

export interface RunnerDeps {
  resolve: typeof resolveGlobCliWithAutoInstall;
  spawn: (cmd: string, args: string[], opts: SpawnOptions) => ManagedSearch;
  killGraceMs?: number;
  postExitDrainMs?: number;
  cleanupWaitMs?: number;
}

export function createDefaultRunnerDeps(): RunnerDeps {
  // Stop POSIX wrappers and their children together, without a supervisor.
  const group = process.platform !== 'win32';
  return {
    killGraceMs: DEFAULT_SEARCH_KILL_GRACE_MS,
    resolve: resolveGlobCliWithAutoInstall,
    spawn: (cmd, args, options) =>
      adaptDirectSearch(
        nodeSpawn(cmd, args, {
          cwd: options.cwd,
          stdio: options.stdio,
          detached: group,
          windowsHide: true,
        }),
        {
          killProcessGroup: group,
          killGraceMs: options.killGraceMs,
          postCloseDrainMs: options.postExitDrainMs,
        },
      ),
  };
}

const interruptCode = { timeout: 124, cancel: 130, limit: 0 } as const;
const reason = (signal: AbortSignal) =>
  signal.reason instanceof Error && signal.reason.name === 'TimeoutError'
    ? 'timeout'
    : 'cancel';

async function collectSearch(
  input: NormalizedGlobInput,
  signal: AbortSignal,
  search: ManagedSearch,
  deps: RunnerDeps,
  command: string[],
  backend: GlobSearchResult['backend'],
): Promise<GlobSearchResult> {
  const interrupted = Promise.withResolvers<keyof typeof interruptCode>();
  let stoppedAt: number | undefined;
  const stop = () => {
    if (stoppedAt !== undefined) return;
    stoppedAt = performance.now();
    search.stop();
  };
  const interrupt = (why: keyof typeof interruptCode) => {
    interrupted.resolve(why);
    stop();
  };
  const onAbort = () => interrupt(reason(signal));
  const completion = watchSearchCompletion(search, stop);
  const stdout = collectMatchedPaths(input, search.child.stdout, () =>
    interrupt('limit'),
  );
  const stderr = watchCappedStream(search.child.stderr, 'stderr');
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal.aborted) onAbort();
    const ended = await Promise.race([completion.done, interrupted.promise]);
    const early = typeof ended === 'string';
    // Cleanup may add a diagnostic, but cannot reclassify the first stop.
    let exit: SearchExit | undefined;
    if (early) {
      signal.removeEventListener('abort', onAbort);
      const budget = cleanupBudget({
        ...deps,
        postCloseDrainMs: deps.postExitDrainMs,
      });
      const elapsed = performance.now() - (stoppedAt ?? performance.now());
      exit = await waitForManagedCleanup(
        completion.done,
        Math.max(0, budget - elapsed),
      );
    } else exit = ended;
    const files = stdout.read();
    const err = stderr.read();
    const exitCode =
      exit?.code ??
      (early ? (search.readExit()?.code ?? interruptCode[ended]) : 1);
    const partial = !early && exitCode === 2 && files.length > 0;
    let error = exit?.error;
    if (!exit)
      error = 'Search cleanup unconfirmed: cleanup wait deadline exceeded';
    else if (!early && !error) {
      if (exit.signal) error = `${backend} terminated by signal ${exit.signal}`;
      else if (!partial && exitCode !== 0 && exitCode !== 1)
        error = err.trim() || `${backend} exited with code ${exitCode}`;
    }
    return {
      files,
      count: files.length,
      backend,
      command,
      cwd: input.searchPath,
      truncated: stdout.overflowed(),
      timedOut: ended === 'timeout',
      cancelled: ended === 'cancel',
      incomplete:
        ended === 'timeout' || ended === 'cancel' || partial || Boolean(error),
      exitCode,
      stderr: err,
      ...(error ? { error } : {}),
    };
  } finally {
    signal.removeEventListener('abort', onAbort);
    completion.clear();
    stdout.stop();
    stderr.stop();
  }
}

export function createRipgrepRunner(
  deps: RunnerDeps = createDefaultRunnerDeps(),
): GlobRunner {
  return async (input, abort, prepared) => {
    const clock = prepared?.clock ?? new AutoClock(input.timeoutMs, abort);
    const { signal } = clock;
    const command = buildRgCommand(input);
    let backend = prepared?.cli.backend ?? 'rg';
    try {
      signal.throwIfAborted();
      const cli = await raceSignal(
        deps.resolve(undefined, signal, {
          candidate: prepared?.cli,
          allowAutoInstall: input.allowAutoInstall === true,
        }),
        signal,
      );
      command[0] = cli.path;
      backend = cli.backend;
      signal.throwIfAborted();
      const search = deps.spawn(command[0], command.slice(1), {
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: input.searchPath,
        killGraceMs: deps.killGraceMs,
        postExitDrainMs: deps.postExitDrainMs,
      });
      return await collectSearch(input, signal, search, deps, command, backend);
    } catch (error) {
      const stopped = signal.aborted || error instanceof AbortWaitError;
      const why = stopped ? reason(signal) : undefined;
      return {
        files: [],
        count: 0,
        backend,
        command,
        cwd: input.searchPath,
        stderr: '',
        truncated: false,
        incomplete: stopped,
        timedOut: why === 'timeout',
        cancelled: why === 'cancel',
        exitCode: why ? interruptCode[why] : 1,
        ...(stopped ? {} : { error: toErrorMessage(error) }),
      };
    } finally {
      clock.dispose();
    }
  };
}

export const runRipgrep = createRipgrepRunner();
