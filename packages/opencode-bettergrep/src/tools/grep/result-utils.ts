import type {
  GrepContextLine,
  GrepFileMatch,
  GrepSearchResult,
  NormalizedGrepInput,
} from './types';

export function createEmptyResult(
  input: NormalizedGrepInput,
  command?: string[],
): GrepSearchResult {
  return {
    files: [],
    totalMatches: 0,
    totalFiles: 0,
    outputMode: input.outputMode,
    matchKind:
      input.outputMode === 'content'
        ? 'match'
        : input.outputMode === 'count'
          ? 'occurrence'
          : 'file',
    truncated: false,
    limitReached: false,
    timedOut: false,
    cancelled: false,
    exitCode: 0,
    retryCount: 0,
    command,
    cwd: input.cwd,
    stderr: '',
    warnings: [],
  };
}

export function createFileMatch({
  file,
  absolutePath,
  replayPath,
  nonUtf8Path,
  pathKey,
}: Omit<GrepFileMatch, 'matches' | 'matchCount'>): GrepFileMatch {
  return {
    file,
    absolutePath,
    ...(replayPath !== undefined ? { replayPath } : {}),
    ...(nonUtf8Path !== undefined ? { nonUtf8Path } : {}),
    ...(pathKey !== undefined ? { pathKey } : {}),
    matchCount: 0,
    matches: [],
  };
}

export function appendContextLine(
  target: GrepContextLine[],
  line: GrepContextLine,
  maxItems: number,
  keepFirst: boolean,
  dedupeAdjacent: boolean,
): void {
  if (maxItems <= 0 || (keepFirst && target.length >= maxItems)) return;
  const last = target.at(-1);
  if (
    dedupeAdjacent &&
    last?.lineNumber === line.lineNumber &&
    last.text === line.text
  )
    return;
  target.push(line);
  if (target.length > maxItems) target.splice(0, target.length - maxItems);
}

export function hasVisibleResults(result: GrepSearchResult): boolean {
  return result.totalFiles > 0 || result.totalMatches > 0;
}

export function applySuccessfulStderr(result: GrepSearchResult): void {
  if (result.stderr && result.exitCode === 0) {
    result.warnings.push(result.stderr);
    result.stderr = '';
  }
}
