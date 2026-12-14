import { DEFAULT_GREP_RETRY_COUNT, RG_BINARY } from './constants';
import { executeDirectMode } from './direct';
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

      while (true) {
        const remaining = remainingTimeout(deadline);
        if (remaining <= 1) abort.timeout();
        abort.signal.throwIfAborted();
        const scoped = { ...input, timeoutMs: remaining };
        try {
          return plan.kind === 'mtime'
            ? await executeMtimeMode(scoped, abort.signal, cli, plan, deadline)
            : await executeDirectMode(scoped, abort.signal, cli, {
                plan,
                deadline,
              });
        } catch (error) {
          if (
            abort.signal.aborted ||
            !(error instanceof RetryableRipgrepError) ||
            attempt >= DEFAULT_GREP_RETRY_COUNT
          )
            throw error;
          attempt++;
          await sleepWithSignal(getRetryBackoffMs(deadline), abort.signal);
        }
      }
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
    const command = preview.invocation?.command ?? invocations?.[0]?.command;
    result = {
      ...createEmptyResult(input, discovery ? undefined : command),
      strategy: discovery ? 'mtime-hybrid' : 'direct',
      discoveryCommand: discovery ? command : undefined,
      ...(invocations?.length && {
        cwd: invocations[0].cwd,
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
