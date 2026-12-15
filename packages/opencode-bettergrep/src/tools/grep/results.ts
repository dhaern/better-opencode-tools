import {
  consumeNullCountPairsBytes,
  consumeNullItemsBytes,
} from './json-stream';
import { buildPathFromBytes } from './path-utils';
import { createFileMatch } from './result-utils';
import { type GrepProcess, killProcess } from './runtime';
import type {
  GrepFileMatch,
  GrepSearchResult,
  NormalizedGrepInput,
} from './types';

type FileListInput = Pick<
  NormalizedGrepInput,
  'cwd' | 'maxResults' | 'sortBy' | 'sortOrder'
> & { seen?: ReadonlySet<string> };

const PATH_KEY_BYTES_PREFIX = 'bytes:base64:';

/**
 * Recovers the ORIGINAL absolute path bytes: non-UTF-8 paths carry their
 * bytes base64-encoded in pathKey, so sorting must decode them instead of
 * comparing the identity string, which orders non-UTF-8 paths incorrectly.
 */
function absolutePathSortBytes(file: GrepFileMatch): Buffer {
  const key = file.pathKey ?? file.absolutePath;
  if (key.startsWith(PATH_KEY_BYTES_PREFIX)) {
    return Buffer.from(key.slice(PATH_KEY_BYTES_PREFIX.length), 'base64');
  }
  return Buffer.from(file.absolutePath, 'utf8');
}

// Sort keys are precomputed once per file: admission and final sorting share
// them instead of allocating two Buffers per comparison.
const sortKeyCache = new WeakMap<GrepFileMatch, Buffer>();

export function getPathSortKey(file: GrepFileMatch): Buffer {
  const cached = sortKeyCache.get(file);
  if (cached) return cached;
  const key = absolutePathSortBytes(file);
  sortKeyCache.set(file, key);
  return key;
}

export function comparePathBytes(
  left: GrepFileMatch,
  right: GrepFileMatch,
): number {
  return Buffer.compare(getPathSortKey(left), getPathSortKey(right));
}

type Admission = ReturnType<typeof createSortedAdmission>;

/**
 * Bounded admission for sort_by=path: keeps at most `capacity` files that are
 * the best under bytewise path order, evicting the worst as better paths
 * arrive. The retained set stays ranked, so admission costs O(log capacity)
 * comparisons instead of rescanning the set, and eviction needs no rescan.
 */
export function createSortedAdmission(
  files: Map<string, GrepFileMatch>,
  capacity: number,
  direction: 1 | -1,
  onEvict?: (file: GrepFileMatch) => void,
): {
  admit: (file: GrepFileMatch) => boolean;
  dropped: () => boolean;
} {
  let dropped = false;
  const ranked: GrepFileMatch[] = [];
  const keyOf = (file: GrepFileMatch): string =>
    file.pathKey ?? file.absolutePath;
  const outranks = (candidate: GrepFileMatch, current: GrepFileMatch) =>
    comparePathBytes(candidate, current) * direction < 0;
  const rankOf = (file: GrepFileMatch): number => {
    let low = 0;
    let high = ranked.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (outranks(file, ranked[mid] as GrepFileMatch)) high = mid;
      else low = mid + 1;
    }
    return low;
  };

  return {
    admit(file) {
      const key = keyOf(file);
      if (files.has(key)) {
        return true;
      }

      if (ranked.length === capacity) {
        dropped = true;
        const worst = ranked[ranked.length - 1];
        if (!outranks(file, worst)) return false;
        ranked.pop();
        files.delete(keyOf(worst));
        onEvict?.(worst);
      }
      ranked.splice(rankOf(file), 0, file);
      files.set(key, file);
      return true;
    },
    dropped: () => dropped,
  };
}

export function admitFileBytes(
  files: Map<string, GrepFileMatch>,
  admission: Admission | null,
  rawPath: Uint8Array,
  input: Pick<FileListInput, 'cwd' | 'seen'>,
  // GNU fallback results omit a false nonUtf8Path while ripgrep results
  // carry it explicitly; each backend keeps its exact observable shape.
  dropFalseNonUtf8 = false,
): GrepFileMatch | null {
  const pathInfo = buildPathFromBytes(rawPath, input.cwd);
  if (input.seen?.has(pathInfo.pathKey)) return null;
  const existing = files.get(pathInfo.pathKey);
  if (existing) return existing;

  const created = createFileMatch({
    file: pathInfo.displayPath,
    absolutePath: pathInfo.absolutePath,
    replayPath: pathInfo.replayPath,
    nonUtf8Path:
      dropFalseNonUtf8 && !pathInfo.nonUtf8Path
        ? undefined
        : pathInfo.nonUtf8Path,
    pathKey: pathInfo.pathKey,
  });
  if (!admission) {
    files.set(pathInfo.pathKey, created);
    return created;
  }
  return admission.admit(created) ? created : null;
}

export async function collectFileEntries(
  proc: GrepProcess,
  input: FileListInput,
  stdout: NodeJS.ReadableStream | ReadableStream<Uint8Array> | undefined,
  mode: 'count' | 'files',
  dropFalseNonUtf8 = false,
): Promise<{
  files: GrepFileMatch[];
  skippedLines: number;
  limitReached: boolean;
}> {
  const files = new Map<string, GrepFileMatch>();
  let limitReached = false;
  let skippedLines = 0;
  const sorted = input.sortBy === 'path';
  const admission = sorted
    ? createSortedAdmission(
        files,
        input.maxResults,
        input.sortOrder === 'desc' ? -1 : 1,
      )
    : null;

  const yieldFile = (filePath: Uint8Array, matchCount: number): boolean => {
    const file = admitFileBytes(
      files,
      admission,
      filePath,
      input,
      dropFalseNonUtf8,
    );
    if (!file) {
      return true;
    }
    file.matchCount = matchCount;
    if (!admission && files.size >= input.maxResults) {
      limitReached = true;
      killProcess(proc);
      return false;
    }
    return true;
  };

  if (mode === 'count') {
    await consumeNullCountPairsBytes(stdout, (filePath, countText) => {
      if (!/^\d+$/.test(countText)) {
        skippedLines += 1;
        return true;
      }

      const count = Number.parseInt(countText, 10);
      if (count === 0) {
        return true;
      }
      return yieldFile(filePath, count);
    });
  } else {
    await consumeNullItemsBytes(stdout, (filePath) => {
      if (filePath.length === 0) {
        return true;
      }
      return yieldFile(filePath, 1);
    });
  }

  return {
    files: [...files.values()],
    skippedLines,
    limitReached: limitReached || !!admission?.dropped(),
  };
}

export function sortFiles(
  files: GrepFileMatch[],
  input: Pick<NormalizedGrepInput, 'sortBy' | 'sortOrder'>,
): GrepFileMatch[] {
  if (input.sortBy !== 'path') {
    return files;
  }

  // Byte-wise ordering over the raw path matches ripgrep's path sort; a
  // locale-aware compare would reorder paths like package.json vs README.md.
  const direction = input.sortOrder === 'desc' ? -1 : 1;
  return files.sort((left, right) => comparePathBytes(left, right) * direction);
}

function comparePathKeys(left: GrepFileMatch, right: GrepFileMatch): number {
  const a = left.pathKey ?? left.absolutePath;
  const b = right.pathKey ?? right.absolutePath;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function stabilizeFileOrder(
  input: NormalizedGrepInput,
  result: GrepSearchResult,
  roots?: GrepFileMatch[][],
): GrepSearchResult {
  if (
    input.sortBy === 'none' &&
    !result.limitReached &&
    !result.truncated &&
    !result.timedOut &&
    !result.cancelled &&
    !result.error &&
    !result.partialPhase
  ) {
    result.files = roots
      ? roots.flatMap((files) => files.sort(comparePathKeys))
      : result.files.sort(comparePathKeys);
  }
  return result;
}

export function finishResults(
  result: GrepSearchResult,
  files: GrepFileMatch[],
  maxResults: number,
  limitReached: boolean,
): GrepSearchResult {
  let totalMatches = 0;
  let visible: GrepFileMatch[];
  if (result.outputMode === 'content') {
    visible = [];
    for (const file of files) {
      const remaining = maxResults - totalMatches;
      if (remaining <= 0) break;
      const matches = file.matches;
      if (matches.length > remaining) {
        limitReached = true;
        visible.push({
          ...file,
          matchCount: remaining,
          matches: matches.slice(0, remaining),
        });
        totalMatches += remaining;
        break;
      }
      // Sorted GNU admission may have displaced some of the original hits.
      visible.push(
        file.matchCount === matches.length
          ? file
          : { ...file, matchCount: matches.length },
      );
      totalMatches += matches.length;
    }
  } else {
    visible = files.length > maxResults ? files.slice(0, maxResults) : files;
    totalMatches =
      result.outputMode === 'count'
        ? visible.reduce((sum, file) => sum + file.matchCount, 0)
        : visible.length;
  }
  limitReached ||= visible.length < files.length;
  return {
    ...result,
    files: visible,
    totalMatches,
    totalFiles: visible.length,
    truncated:
      result.truncated || limitReached || result.timedOut || result.cancelled,
    limitReached,
  };
}
