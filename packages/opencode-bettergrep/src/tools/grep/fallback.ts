import { ensureGnuGrep } from './cli-probe';
import { buildGrepCommand } from './fallback-command';
import { consumeContentOutput, GREP_COLORS } from './fallback-content';
import type { ResolvedGrepCli } from './resolver';
import {
  applySuccessfulStderr,
  createEmptyResult,
  hasVisibleResults,
} from './result-utils';
import {
  collectFileEntries,
  finishResults,
  sortFiles,
  stabilizeFileOrder,
} from './results';
import {
  classifySpawnError,
  isTimedOutAbort,
  runSearchProcess,
  toErrorMessage,
} from './runtime';
import type { GrepSearchResult, NormalizedGrepInput } from './types';

export async function executeGrepFallback(
  input: NormalizedGrepInput,
  signal: AbortSignal,
  cli: ResolvedGrepCli,
  { command, warnings, patternError } = buildGrepCommand(input, cli.path),
): Promise<GrepSearchResult> {
  const base = {
    ...createEmptyResult(input, command),
    backend: 'grep' as const,
    warnings: [...warnings],
  };
  if (!signal.aborted) {
    const error =
      patternError || (await ensureGnuGrep(cli.path, signal, input.timeoutMs));
    if (error) return { ...base, error };
  }
  if (signal.aborted) {
    const timedOut = isTimedOutAbort(signal);
    return { ...base, truncated: true, timedOut, cancelled: !timedOut };
  }
  let binaryNotice = '';
  const execution = await runSearchProcess(
    {
      command,
      cwd: input.cwd,
      timeoutMs: input.timeoutMs,
      // glibc <2.39 still honours LANGUAGE under C.UTF-8.
      env: { ...process.env, LC_ALL: 'C.UTF-8', LANGUAGE: '', GREP_COLORS },
    },
    signal,
    async (proc) => {
      const stdout = proc.proc.stdout ?? undefined;
      return input.outputMode === 'content'
        ? consumeContentOutput(stdout, proc, input, (notice) => {
            binaryNotice ||= notice;
          })
        : collectFileEntries(
            proc,
            input,
            stdout,
            input.outputMode === 'count' ? 'count' : 'files',
            true,
          );
    },
  );
  if ('spawnError' in execution)
    return { ...base, error: classifySpawnError(execution.spawnError, cli) };

  const { status, parsed, stdoutError, exitError } = execution;
  const { files, skippedLines, limitReached } = parsed || {
    files: [],
    skippedLines: 0,
    limitReached: false,
  };
  const result = finishResults(
    { ...base, ...status },
    sortFiles(files, input),
    input.maxResults,
    limitReached,
  );
  const stopped = result.timedOut || result.cancelled;
  if (skippedLines > 0) {
    result.truncated = true;
    result.warnings.push(
      `GNU grep fallback skipped ${skippedLines} unparsable output line(s); results may be incomplete.`,
    );
  }
  applySuccessfulStderr(result);
  if (binaryNotice) result.warnings.push(binaryNotice);
  if (binaryNotice || /binary file.*matches/i.test(status.stderr)) {
    result.truncated = true;
    if (!hasVisibleResults(result)) {
      result.error =
        'GNU grep fallback cannot display matches inside binary files; rerun with output_mode=files_with_matches or count.';
      return result;
    }
  }
  if (stopped) return result;
  if (exitError || stdoutError) {
    result.error = toErrorMessage(exitError ?? stdoutError);
  } else if (
    skippedLines > 0 &&
    !hasVisibleResults(result) &&
    result.exitCode === 0
  ) {
    result.error = 'GNU grep fallback produced unparsable output.';
  } else if (
    !result.limitReached &&
    result.exitCode !== 0 &&
    !(result.exitCode === 1 && !hasVisibleResults(result) && !result.stderr)
  ) {
    result.error = result.stderr || `grep exited with code ${result.exitCode}`;
  }
  return stabilizeFileOrder(input, result);
}
