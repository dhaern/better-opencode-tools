import { DEFAULT_GREP_RETRY_COUNT, RG_BINARY } from './constants';
import { executeDirectMode, type RunRgOperation } from './direct';
import { executeGrepFallback } from './fallback';
import { buildGrepCommand } from './fallback-command';
import { executeMtimeMode, planDiscovery } from './mtime';
import {
  invalidateGrepCliResolverCache,
  type ResolvedGrepCli,
  resolveGrepCliWithAutoInstall,
} from './resolver';
import { createEmptyResult } from './result-utils';
import { planRgSearch } from './rg-args';
import {
  AbortWaitError,
  createGlobalAbortState,
  getRetryBackoffMs,
  RetryableRipgrepError,
  RUNNER_SEMAPHORE,
  remainingTimeout,
  sleepWithSignal,
  toErrorMessage,
} from './runtime';
import type {
  GrepRunner,
  GrepSearchResult,
  NormalizedGrepInput,
} from './types';

function planSearch(input: NormalizedGrepInput, cli: ResolvedGrepCli) {
  if (cli.backend === 'grep') {
    return {
      kind: 'grep',
      cli,
      invocation: buildGrepCommand(input, cli.path),
    } as const;
  }
  if (input.sortBy === 'mtime') {
    return { kind: 'mtime', cli, ...planDiscovery(input, cli.path) } as const;
  }
  return {
    kind: 'direct',
    cli,
    ...planRgSearch(input, cli.path),
  } as const;
}

export const runRipgrep: GrepRunner = async (input, signal) => {
  const deadline = Date.now() + input.timeoutMs;
  const abort = createGlobalAbortState(signal, input.timeoutMs);
  let plan: ReturnType<typeof planSearch> | undefined;
  let attempt = 0;
  let result: GrepSearchResult;

  // The whole search has one retry budget, but only the failed process repeats.
  const withRetry: RunRgOperation = async (run) => {
    while (true) {
      const remaining = remainingTimeout(deadline);
      if (remaining <= 1) abort.timeout();
      abort.signal.throwIfAborted();
      try {
        return await run(remaining);
      } catch (error) {
        if (
          abort.signal.aborted ||
          !(error instanceof RetryableRipgrepError) ||
          attempt >= DEFAULT_GREP_RETRY_COUNT
        )
          throw error;
        try {
          await sleepWithSignal(getRetryBackoffMs(deadline), abort.signal);
        } catch (interruption) {
          // Keep the spawn diagnostic alongside the cancellation reason.
          throw interruption instanceof AbortWaitError ? error : interruption;
        }
        attempt++;
      }
    }
  };

  try {
    result = await RUNNER_SEMAPHORE.use(async () => {
      const cli = await resolveGrepCliWithAutoInstall(undefined, abort.signal);
      plan = planSearch(input, cli);
      if (plan.kind === 'grep') {
        return executeGrepFallback(
          { ...input, timeoutMs: remainingTimeout(deadline) },
          abort.signal,
          cli,
          plan.invocation,
        );
      }

      return plan.kind === 'mtime'
        ? executeMtimeMode(input, abort.signal, cli, plan, deadline, withRetry)
        : executeDirectMode(input, abort.signal, cli, {
            plan,
            deadline,
            withRetry,
          });
    }, abort.signal);
  } catch (error) {
    const preview =
      plan ??
      planSearch(input, {
        path: RG_BINARY,
        backend: 'rg',
        source: 'missing-rg',
      });
    const discovery = preview.kind === 'mtime';
    const invocations =
      preview.kind !== 'grep' ? preview.invocations : undefined;
    const first =
      preview.kind === 'grep'
        ? undefined
        : (invocations?.[0] ?? preview.roots?.().next().value);
    const command = preview.invocation?.command ?? first?.command;
    result = {
      ...createEmptyResult(input, discovery ? undefined : command),
      strategy: discovery ? 'mtime-hybrid' : 'direct',
      discoveryCommand: discovery ? command : undefined,
      ...(first && { cwd: first.cwd }),
      ...(invocations?.length && {
        ...(discovery
          ? { discoveryInvocations: invocations }
          : { invocations }),
      }),
      truncated: abort.signal.aborted,
      timedOut: abort.getTimedOut(),
      cancelled: abort.getCancelled(),
    };
    if (!(error instanceof AbortWaitError) && !abort.signal.aborted) {
      result.error = toErrorMessage(error);
      if (preview.kind === 'grep') result.backend = preview.cli.backend;
    }
  } finally {
    abort.cleanup();
  }
  result.retryCount = attempt;
  if (result.error && /\b(?:ENOENT|EACCES)\b|not available/i.test(result.error))
    invalidateGrepCliResolverCache();
  return result;
};
