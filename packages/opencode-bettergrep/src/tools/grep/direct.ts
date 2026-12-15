import { GrepAggregator, type RootHistory, sumSummaries } from './aggregate';
import { consumeRgJsonStream } from './json-stream';
import type { SearchCli } from './resolver';
import {
  applySuccessfulStderr,
  createEmptyResult,
  hasVisibleResults,
} from './result-utils';
import {
  collectFileEntries,
  finishResults,
  stabilizeFileOrder,
} from './results';
import { planRgSearch } from './rg-args';
import {
  classifySpawnError,
  isTimedOutAbort,
  isTransientFailure,
  isTransientStderr,
  killProcess,
  RetryableRipgrepError,
  remainingTimeout,
  runSearchProcess,
  spawnRipgrep,
  toErrorMessage,
} from './runtime';
import type {
  GrepFileMatch,
  GrepSearchResult,
  NormalizedGrepInput,
  RgInvocation,
} from './types';

export type RunRgOperation = (
  run: (timeoutMs: number) => Promise<GrepSearchResult>,
) => Promise<GrepSearchResult>;

function warnPartial(result: GrepSearchResult, cli: SearchCli, detail: string) {
  const engine = cli.backend === 'bgrep' ? 'bgrep' : 'ripgrep';
  result.truncated = true;
  result.warnings.push(`Partial ${engine} failure: ${detail}`);
}

export function stopPartialSearch(
  result: GrepSearchResult,
  signal: AbortSignal,
  error: unknown,
) {
  if (error instanceof RetryableRipgrepError) result.error = error.message;
  else if (!signal.aborted) throw error;
  result.cancelled = signal.aborted && !isTimedOutAbort(signal);
  result.timedOut = signal.aborted && !result.cancelled;
  result.truncated = true;
}

export async function executeDirectMode(
  input: NormalizedGrepInput,
  signal: AbortSignal,
  cli: SearchCli,
  {
    plan = planRgSearch(input, cli.path),
    spawn = spawnRipgrep,
    deadline = Date.now() + input.timeoutMs,
    withRetry = (run) => run(remainingTimeout(deadline)),
  }: {
    plan?: ReturnType<typeof planRgSearch>;
    spawn?: typeof spawnRipgrep;
    deadline?: number;
    withRetry?: RunRgOperation;
  } = {},
): Promise<GrepSearchResult> {
  const execute = (
    invocation: RgInvocation,
    maxResults: number,
    roots?: RootHistory,
  ) =>
    withRetry((timeoutMs) => {
      plan.invocations?.push(invocation);
      return runRoot(
        { ...input, timeoutMs, maxResults },
        signal,
        cli,
        invocation,
        spawn,
        roots,
      );
    });
  if (plan.invocation)
    return stabilizeFileOrder(
      input,
      await execute(plan.invocation, input.maxResults),
    );

  const result: GrepSearchResult = {
    ...createEmptyResult(input),
    backend: cli.backend,
    invocations: plan.invocations,
  };
  const roots: RootHistory = { seen: new Set(), summaries: [] };
  const rootFiles: GrepFileMatch[][] = [];
  const failures = new Set<string>();
  for (const invocation of plan.roots()) {
    if (!result.command) Object.assign(result, invocation);
    if (signal.aborted || Date.now() >= deadline) {
      result.cancelled = signal.aborted && !isTimedOutAbort(signal);
      result.timedOut = !result.cancelled;
      result.truncated = true;
      break;
    }
    const used =
      input.outputMode === 'content' ? result.totalMatches : result.totalFiles;
    let part: GrepSearchResult;
    try {
      part = await execute(invocation, input.maxResults - used, roots);
    } catch (error) {
      stopPartialSearch(result, signal, error);
      break;
    }
    if (input.sortBy === 'none') rootFiles.push(part.files);
    for (const file of part.files) {
      roots.seen.add(file.pathKey ?? file.absolutePath);
      result.files.push(file);
    }
    result.totalFiles = result.files.length;
    result.totalMatches += part.totalMatches;
    result.warnings.push(...part.warnings);
    if (part.error) failures.add(part.error);
    if (part.stderr && part.stderr !== part.error) result.stderr = part.stderr;
    result.truncated ||= part.truncated;
    if (part.limitReached || part.cancelled || part.timedOut) {
      result.limitReached = part.limitReached;
      result.cancelled = part.cancelled;
      result.timedOut = part.timedOut;
      result.exitCode = part.exitCode;
      break;
    }
    // A root without matches must not turn an earlier hit into exit 1.
    if (result.exitCode <= 1 && (part.exitCode !== 1 || !result.totalFiles))
      result.exitCode = part.exitCode;
  }
  if (
    !result.cancelled &&
    !result.timedOut &&
    roots.summaries.length &&
    roots.summaries.length === plan.invocations.length
  ) {
    result.summary = sumSummaries(roots.summaries);
  }
  if (failures.size) {
    if (result.error && !hasVisibleResults(result)) failures.add(result.error);
    const detail = [...failures].join('\n');
    if (!hasVisibleResults(result)) result.error = detail;
    else warnPartial(result, cli, detail);
  }
  return stabilizeFileOrder(input, result, rootFiles);
}

async function runRoot(
  input: NormalizedGrepInput,
  signal: AbortSignal,
  cli: SearchCli,
  invocation: RgInvocation,
  spawn: typeof spawnRipgrep,
  roots?: RootHistory,
): Promise<GrepSearchResult> {
  const base: GrepSearchResult = {
    ...createEmptyResult(input, invocation.command),
    cwd: invocation.cwd,
    backend: cli.backend,
  };
  if (signal.aborted) {
    const timedOut = isTimedOutAbort(signal);
    return { ...base, truncated: true, timedOut, cancelled: !timedOut };
  }

  const aggregator =
    input.outputMode === 'content'
      ? new GrepAggregator(input, roots)
      : undefined;
  const execution = await runSearchProcess(
    { ...invocation, timeoutMs: input.timeoutMs },
    signal,
    async (proc) => {
      const stdout = proc.proc.stdout ?? undefined;
      if (aggregator) {
        await consumeRgJsonStream(stdout, (event) => {
          aggregator.consume(event);
          if (!aggregator.isFull()) return true;
          killProcess(proc);
          return false;
        });
        return;
      }
      // Leave sort_by=path to the engine.
      return collectFileEntries(
        proc,
        { ...input, sortBy: 'none', seen: roots?.seen },
        stdout,
        input.outputMode === 'count' ? 'count' : 'files',
      );
    },
    spawn,
  );
  if ('spawnError' in execution)
    return { ...base, error: classifySpawnError(execution.spawnError, cli) };

  const { status, parsed, stdoutError, exitError } = execution;
  const result = parsed
    ? finishResults(
        { ...base, ...status },
        parsed.files,
        input.maxResults,
        parsed.limitReached,
      )
    : { ...base, ...status, ...aggregator?.snapshot() };
  const stopped = result.timedOut || result.cancelled || result.limitReached;
  result.truncated ||= stopped;
  // A failed spawn can also close the stdout pipe prematurely.
  if (exitError && !stopped)
    return { ...result, error: classifySpawnError(exitError, cli) };
  if (stdoutError && !stopped) {
    if (isTransientFailure(stdoutError))
      throw new RetryableRipgrepError(toErrorMessage(stdoutError));
    if (hasVisibleResults(result)) {
      result.truncated = true;
      result.warnings.push(
        `Partial output processing failure: ${toErrorMessage(stdoutError)}`,
      );
    } else {
      result.error =
        stdoutError instanceof Error
          ? stdoutError.message
          : `Failed to process ${cli.backend} output`;
    }
    return result;
  }

  applySuccessfulStderr(result);
  if (stopped) return result;
  if (
    result.exitCode === 0 ||
    (result.exitCode === 1 && !hasVisibleResults(result) && !result.stderr)
  )
    return result;

  const detail =
    result.stderr || `${cli.backend} exited with code ${result.exitCode}`;
  if (hasVisibleResults(result)) {
    warnPartial(result, cli, detail);
    result.stderr = '';
  } else if (isTransientStderr(result.stderr)) {
    throw new RetryableRipgrepError(result.stderr);
  } else {
    result.error = detail;
  }
  return result;
}
