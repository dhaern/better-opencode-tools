import { stat } from 'node:fs/promises';
import { MAX_MTIME_DISCOVERY_FILES } from './constants';
import {
  executeDirectMode,
  type RunRgOperation,
  stopPartialSearch,
} from './direct';
import type { ResolvedGrepCli } from './resolver';
import { createEmptyResult, hasVisibleResults } from './result-utils';
import { comparePathBytes, finishResults } from './results';
import { planRgSearch } from './rg-args';
import { isTimedOutAbort, remainingTimeout, toErrorMessage } from './runtime';
import type {
  GrepFileMatch,
  GrepSearchResult,
  NormalizedGrepInput,
} from './types';

export function planDiscovery(input: NormalizedGrepInput, binary: string) {
  const discovery: NormalizedGrepInput = {
    ...input,
    outputMode: 'files_with_matches',
    sortBy: 'none',
    sortOrder: 'asc',
    maxResults: MAX_MTIME_DISCOVERY_FILES,
    maxCountPerFile: undefined,
  };
  return { discovery, ...planRgSearch(discovery, binary) };
}

export async function executeMtimeMode(
  input: NormalizedGrepInput,
  signal: AbortSignal,
  cli: ResolvedGrepCli,
  plan = planDiscovery(input, cli.path),
  deadline = Date.now() + input.timeoutMs,
  withRetry?: RunRgOperation,
): Promise<GrepSearchResult> {
  const discovery = await executeDirectMode(plan.discovery, signal, cli, {
    plan,
    deadline,
    withRetry,
  });
  if (discovery.limitReached) {
    discovery.warnings.push(
      `mtime discovery capped at ${MAX_MTIME_DISCOVERY_FILES} matching files; ordering may be partial.`,
    );
  }
  if (discovery.error) {
    if (!hasVisibleResults(discovery)) throw new Error(discovery.error);
    discovery.truncated = true;
    discovery.warnings.push(`Partial discovery failure: ${discovery.error}`);
  }

  const metadata = {
    discoveryCommand: discovery.command,
    ...(discovery.invocations && {
      discoveryInvocations: discovery.invocations,
    }),
    discoveredFiles: discovery.files.length,
    mtimeDiscoveryCapped: discovery.limitReached,
  };
  const interruptedList =
    discovery.invocations &&
    input.outputMode === 'files_with_matches' &&
    discovery.files.length &&
    (discovery.cancelled || discovery.timedOut);
  const nonReplayable = discovery.files.filter(
    (file) => !file.replayPath,
  ).length;
  if (nonReplayable && !interruptedList) {
    const fallback = await executeDirectMode(
      {
        ...input,
        sortBy: 'none',
        sortOrder: 'asc',
      },
      signal,
      cli,
      { deadline, withRetry },
    );
    return {
      ...fallback,
      ...metadata,
      strategy: 'mtime-fallback',
      warnings: [
        ...discovery.warnings,
        `mtime ordering disabled: ${nonReplayable} non-UTF8 ${nonReplayable === 1 ? 'path is' : 'paths are'} not safely orderable; returned direct search results instead.`,
        ...fallback.warnings,
      ],
    };
  }

  const sorted = await sortFilesByMtime(
    interruptedList ? [] : discovery.files,
    input,
    signal,
    deadline,
  );
  const result: GrepSearchResult = {
    ...createEmptyResult(input),
    ...metadata,
    cwd: discovery.cwd,
    strategy: 'mtime-hybrid',
    sortedFiles: sorted.files.length,
    replayTargetCount: sorted.files.length,
    timedOut: discovery.timedOut || sorted.timedOut,
    cancelled: discovery.cancelled || sorted.cancelled,
    truncated:
      discovery.truncated ||
      sorted.hadMore ||
      sorted.timedOut ||
      sorted.cancelled,
    stderr: discovery.stderr,
    warnings: [...discovery.warnings, ...sorted.warnings],
    exitCode: discovery.exitCode,
    partialPhase:
      discovery.timedOut || discovery.cancelled
        ? 'discovery'
        : sorted.timedOut || sorted.cancelled
          ? 'mtime-sort'
          : undefined,
  };
  // Discovery reports its backend; replay leaves the tool's default in effect.
  if (input.outputMode === 'files_with_matches' || result.partialPhase)
    result.backend = discovery.backend;
  if (input.outputMode === 'files_with_matches') {
    if (interruptedList)
      result.warnings.push(
        'mtime discovery stopped before sorting; showing files in discovery order.',
      );
    return finishResults(
      result,
      interruptedList ? discovery.files : sorted.files,
      input.maxResults,
      discovery.files.length > input.maxResults,
    );
  }
  if (result.partialPhase) {
    const count = metadata.discoveredFiles;
    if (count) {
      result.warnings.push(
        `mtime ${sorted.timedOut || sorted.cancelled ? 'sorting' : 'discovery'} stopped after discovering ${count} candidate ${count === 1 ? 'file' : 'files'}.`,
      );
    }
    return result;
  }

  const countMode = input.outputMode === 'count';
  let remaining = input.maxResults;
  let attempts = 0;
  const stopped = () => {
    if (
      result.error ||
      result.limitReached ||
      result.timedOut ||
      result.cancelled
    )
      return true;
    if (signal.aborted) {
      result.timedOut = isTimedOutAbort(signal);
      result.cancelled = !result.timedOut;
    } else if (remainingTimeout(deadline) <= 1) result.timedOut = true;
    return result.timedOut || result.cancelled;
  };
  async function replay(targets: string[], retrying = false) {
    attempts++;
    const partial = await executeDirectMode(
      {
        ...input,
        searchTargets: targets,
        sortBy: 'none',
        sortOrder: 'asc',
        sequentialReplay: true,
        maxResults: countMode ? Number.MAX_SAFE_INTEGER : remaining,
      },
      signal,
      cli,
      { deadline, withRetry },
    ).catch((error: unknown) => {
      stopPartialSearch(result, signal, error);
      result.partialPhase = 'replay';
    });
    if (!partial) return false;
    // Discard a speculative failed batch's metadata if single-file retries recover it.
    if (partial.error && !retrying) return false;
    result.exitCode = Math.max(result.exitCode, partial.exitCode);
    if (partial.stderr) result.stderr = partial.stderr;
    result.warnings.push(...partial.warnings);
    if (partial.error) {
      result.partialPhase = 'replay';
      result.warnings.push(
        `Skipped mtime replay batch ${attempts}: ${partial.error}`,
      );
      return false;
    }
    if (partial.truncated && !partial.limitReached)
      result.partialPhase = 'replay';
    result.timedOut = partial.timedOut;
    result.cancelled = partial.cancelled;
    remaining -= countMode ? partial.totalFiles : partial.totalMatches;
    result.limitReached = partial.limitReached || remaining <= 0;
    if (partial.files.length > 1) {
      const order = new Map(targets.map((target, index) => [target, index]));
      const rank = (file: GrepFileMatch) =>
        order.get(file.replayPath ?? file.absolutePath) ?? Infinity;
      partial.files.sort((a, b) => rank(a) - rank(b));
    }
    result.files.push(...partial.files);
    return true;
  }

  for (let i = 0; i < sorted.files.length && !stopped(); i += 64) {
    const targets = sorted.files
      .slice(i, i + 64)
      .map((file) => file.replayPath as string);
    if (await replay(targets)) continue;
    for (const target of targets) {
      if (stopped()) break;
      await replay([target], true);
    }
  }
  result.replayBatchCount = attempts;
  result.replayedFiles = result.files.length;
  if (result.timedOut || result.cancelled) result.partialPhase = 'replay';
  result.truncated ||= !!result.partialPhase;
  return finishResults(
    result,
    result.files,
    input.maxResults,
    result.limitReached,
  );
}

type StatFile = (filePath: string) => Promise<{ mtimeMs: number }>;

export async function sortFilesByMtime(
  files: GrepFileMatch[],
  input: Pick<NormalizedGrepInput, 'sortOrder'>,
  signal: AbortSignal,
  deadline: number,
  statFile: StatFile = stat,
) {
  const entries: Array<{ file: GrepFileMatch; mtimeMs?: number }> = [];
  const warnings: string[] = [];
  let reason: 'cancelled' | 'timeout' | undefined;
  const stopped = Promise.withResolvers<undefined>();
  const stop = (cause: 'cancelled' | 'timeout') => {
    reason ??= cause;
    stopped.resolve(undefined);
  };
  const onAbort = () => stop(isTimedOutAbort(signal) ? 'timeout' : 'cancelled');
  const timer = setTimeout(() => stop('timeout'), remainingTimeout(deadline));
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });

  // Healthy workers keep dispatching while any one stat is stuck.
  let next = 0;
  async function worker() {
    while (!reason && next < files.length) {
      if (Date.now() >= deadline) return stop('timeout');
      const file = files[next++];
      try {
        const info = await Promise.race([
          statFile(file.replayPath as string),
          stopped.promise,
        ]);
        if (!info) return;
        entries.push({ file, mtimeMs: info.mtimeMs });
      } catch (error) {
        warnings.push(
          `Could not stat ${file.file} for mtime ordering: ${toErrorMessage(error)}`,
        );
        entries.push({ file });
      }
    }
  }
  try {
    await Promise.all(
      Array.from({ length: Math.min(16, files.length) }, worker),
    );
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
  entries.sort((a, b) => {
    if (a.mtimeMs === b.mtimeMs) return comparePathBytes(a.file, b.file);
    if (a.mtimeMs === undefined) return 1;
    if (b.mtimeMs === undefined) return -1;
    const delta = a.mtimeMs - b.mtimeMs;
    return input.sortOrder === 'desc' ? -delta : delta;
  });
  return {
    files: entries.map((entry) => entry.file),
    timedOut: reason === 'timeout',
    cancelled: reason === 'cancelled',
    hadMore: entries.length < files.length,
    warnings,
  };
}
