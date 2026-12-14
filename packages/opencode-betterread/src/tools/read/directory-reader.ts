import type { Dirent } from 'node:fs';
import { opendir, stat } from 'node:fs/promises';
import path from 'node:path';
import { OUTPUT_CAPPED_NOTE } from './constants';
import {
  escapeDirectoryEntry,
  escapeStructuredSingleLineValue,
  renderPage,
} from './formatter';
import type { ReadOutputLimits } from './limits';
import { getDirectoryLimit, LEGACY_OUTPUT_LIMITS } from './limits';
import type { DirectoryReadResult } from './types';

const MAX_DIRECTORY_SCAN_ENTRIES = 65_536;
// Bound concurrent symlink stats so wide windows do not flood the thread pool.
const STAT_BATCH_SIZE = 256;

type DirectoryScanResult = {
  entries: Dirent[];
  totalEntries: number;
  totalEntriesKnown: boolean;
};

type ReadDirectoryOptions = {
  scanDirectoryEntries?: (resolvedPath: string) => Promise<DirectoryScanResult>;
  displayPath?: string;
  outputLimits?: ReadOutputLimits;
};

function directoryPaginationLimitMessage(resolvedPath: string): string {
  return [
    `Directory exceeds the exact scan limit of ${MAX_DIRECTORY_SCAN_ENTRIES} entries: ${escapeStructuredSingleLineValue(path.normalize(resolvedPath))}.`,
    'Only offset=1 is supported when the scan is bounded; exact pagination beyond the first window is not supported.',
    'Use a more specific path.',
  ].join(' ');
}

async function scanDirectoryEntries(
  resolvedPath: string,
  signal?: AbortSignal,
): Promise<DirectoryScanResult> {
  signal?.throwIfAborted();
  const directory = await opendir(resolvedPath);
  const entries: Dirent[] = [];
  let totalEntriesKnown = true;
  try {
    while (entries.length < MAX_DIRECTORY_SCAN_ENTRIES) {
      signal?.throwIfAborted();
      const entry = await directory.read();
      if (!entry) break;
      entries.push(entry);
    }
    if (entries.length === MAX_DIRECTORY_SCAN_ENTRIES)
      totalEntriesKnown = !(await directory.read());
  } finally {
    await directory.close();
  }
  return { entries, totalEntries: entries.length, totalEntriesKnown };
}

// Trailing "/" for real directories and for symlinks that resolve to a
// directory, matching the native read tool. Only called for entries in the
// visible window so the extra stat cost stays bounded.
async function formatDirectoryEntry(
  resolvedPath: string,
  entry: Dirent,
): Promise<string> {
  if (entry.isDirectory()) return `${entry.name}/`;
  if (entry.isSymbolicLink()) {
    try {
      if ((await stat(path.join(resolvedPath, entry.name))).isDirectory()) {
        return `${entry.name}/`;
      }
    } catch {
      // Broken symlink: render without decoration.
    }
  }
  return entry.name;
}

type DirectoryFooterInput = {
  offset: number;
  entriesCount: number;
  totalEntries: number;
  totalEntriesKnown?: boolean;
  hasMore: boolean;
  truncatedByBytes: boolean;
};

export function buildDirectoryFooter(input: DirectoryFooterInput): string {
  const known = input.totalEntriesKnown ?? true;
  if (
    input.entriesCount === 0 &&
    known &&
    input.offset > Math.max(input.totalEntries, 1)
  ) {
    return `(Offset ${input.offset} is out of range for this directory (${input.totalEntries} entries))`;
  }
  if (known && input.truncatedByBytes && !input.entriesCount) {
    const next = input.hasMore
      ? `Use offset=${input.offset + 1} to continue.`
      : 'End of directory.';
    return `(Entry ${input.offset} exceeds budget. ${next})\n${OUTPUT_CAPPED_NOTE}`;
  }
  if (known && !input.hasMore) {
    return `(End of directory - ${input.totalEntries} entries)`;
  }
  const range = `${input.offset}-${input.offset + input.entriesCount - 1}`;
  const message = known
    ? `(Showing entries ${range} of ${input.totalEntries}. Use offset=${input.offset + input.entriesCount} to continue.)`
    : input.entriesCount === 0
      ? `(No entries returned from a bounded directory scan of at least ${input.totalEntries} entries. Exact pagination beyond the first window is not supported; use a more specific path.)`
      : `(Showing entries ${range} of at least ${input.totalEntries} from a bounded directory scan. Exact pagination beyond the first window is not supported; use a more specific path.)`;
  return input.truncatedByBytes ? `${message}\n${OUTPUT_CAPPED_NOTE}` : message;
}

export async function readDirectory(
  resolvedPath: string,
  offset: number,
  limit: number,
  options: ReadDirectoryOptions = {},
  signal?: AbortSignal,
): Promise<DirectoryReadResult> {
  signal?.throwIfAborted();
  const outputLimits = options.outputLimits ?? LEGACY_OUTPUT_LIMITS;
  const directoryLimit = Math.min(
    getDirectoryLimit(limit),
    outputLimits.maxLines,
  );
  const startIndex = Math.max(offset - 1, 0);
  const scan = await (options.scanDirectoryEntries ?? scanDirectoryEntries)(
    resolvedPath,
    signal,
  );
  signal?.throwIfAborted();

  if (!scan.totalEntriesKnown && offset > 1) {
    throw new Error(directoryPaginationLimitMessage(resolvedPath));
  }

  // UTF-16 code units: matches LC_ALL=C for UTF-8 except astrals vs U+E000–U+FFFF.
  // Invalid UTF-8 filenames decode with U+FFFD.
  const sortedEntries = scan.entries.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  const visibleDirents = sortedEntries.slice(
    startIndex,
    startIndex + directoryLimit,
  );
  const visible: string[] = [];
  for (let index = 0; index < visibleDirents.length; index += STAT_BATCH_SIZE) {
    signal?.throwIfAborted();
    visible.push(
      ...(await Promise.all(
        visibleDirents
          .slice(index, index + STAT_BATCH_SIZE)
          .map((entry) => formatDirectoryEntry(resolvedPath, entry)),
      )),
    );
  }
  signal?.throwIfAborted();
  const normalizedPath = path.normalize(options.displayPath ?? resolvedPath);
  const hasMore = (count: number, truncated: boolean): boolean => {
    const consumed = truncated && count === 0 ? 1 : count;
    return (
      !scan.totalEntriesKnown || startIndex + consumed < scan.entries.length
    );
  };

  const page = renderPage(
    normalizedPath,
    'directory',
    visible.map(escapeDirectoryEntry),
    (entriesCount, truncated) =>
      buildDirectoryFooter({
        offset,
        entriesCount,
        totalEntries: scan.totalEntries,
        totalEntriesKnown: scan.totalEntriesKnown,
        hasMore: hasMore(entriesCount, truncated),
        truncatedByBytes: truncated,
      }),
    outputLimits,
  );

  return {
    kind: 'directory',
    path: normalizedPath,
    entries: visible.slice(0, page.visible.length),
    offset,
    limit: directoryLimit,
    totalEntries: scan.totalEntries,
    totalEntriesKnown: scan.totalEntriesKnown,
    hasMore: hasMore(page.visible.length, page.capped),
    truncatedByBytes: page.capped,
    formattedOutput: page.output,
  };
}
