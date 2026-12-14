import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { resolveOpenCodeEffect } from '@better-opencode/internal/host/effects';
import {
  containsPath,
  isEffectiveBoundary,
  slash,
} from '@better-opencode/internal/host/paths';
import type { ToolContext } from '@opencode-ai/plugin';
import { createSearchAbortError } from './runtime';
import type { NormalizedGrepInput } from './types';

function isWithinProjectBoundary(
  directory: string,
  worktree: string,
  target: string,
): boolean {
  return (
    (isEffectiveBoundary(directory) && containsPath(directory, target)) ||
    (isEffectiveBoundary(worktree) && containsPath(worktree, target))
  );
}

const SYMLINK_WALK_ENTRY_LIMIT = 10_000;

export class SymlinkWalkLimitError extends Error {
  constructor() {
    super(
      'follow_symlinks search scope is too large to authorize external symlink destinations; restrict the search path or disable follow_symlinks.',
    );
    this.name = 'SymlinkWalkLimitError';
  }
}

export class SymlinkWalkUnsafeNameError extends Error {
  constructor(entryName: string) {
    super(
      `follow_symlinks cannot authorize a directory containing the non-UTF-8 name "${entryName}"; the backend could follow symlinks this walk cannot resolve. Restrict the search path or disable follow_symlinks.`,
    );
    this.name = 'SymlinkWalkUnsafeNameError';
  }
}

function assertSafeResolvedPath(resolvedPath: string): void {
  // fs.realpath() decodes raw directory entries as UTF-8 with replacement.
  // Never authorize or stat that lossy spelling: the backend may resolve the
  // original bytes to a different destination.
  if (resolvedPath.includes('\uFFFD')) {
    throw new SymlinkWalkUnsafeNameError(resolvedPath);
  }
}

interface ExternalSymlinkDestination {
  target: string;
  kind: 'directory' | 'file';
}

export async function collectExternalSymlinkDestinations(
  roots: string[],
  directory: string,
  worktree: string,
  signal: AbortSignal | undefined,
): Promise<ExternalSymlinkDestination[]> {
  const externals = new Map<string, 'file' | 'directory'>();
  const visitedDirs = new Set<string>();
  let budget = SYMLINK_WALK_ENTRY_LIMIT;

  const walk = async (dirPath: string): Promise<void> => {
    if (signal?.aborted) {
      throw createSearchAbortError();
    }

    let realDir: string;
    try {
      realDir = await realpath(dirPath);
    } catch {
      return;
    }
    assertSafeResolvedPath(realDir);
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      budget -= 1;
      if (budget < 0) {
        throw new SymlinkWalkLimitError();
      }

      // readdir decodes names as UTF-8 strings: a non-UTF-8 filename becomes
      // replacement characters, so realpath would resolve a DIFFERENT name
      // than the backend (which matches by raw bytes). Fail closed instead
      // of authorizing an incomplete destination set.
      if (entry.name.includes('\uFFFD')) {
        throw new SymlinkWalkUnsafeNameError(entry.name);
      }

      const entryPath = path.join(dirPath, entry.name);

      if (entry.isSymbolicLink()) {
        let dest: string;
        try {
          dest = await realpath(entryPath);
        } catch {
          continue;
        }
        assertSafeResolvedPath(dest);

        if (
          !isWithinProjectBoundary(directory, worktree, dest) &&
          !visitedDirs.has(dest)
        ) {
          externals.set(dest, 'file');
        }

        let destStat: import('node:fs').Stats;
        try {
          destStat = await stat(dest);
        } catch {
          continue;
        }
        if (destStat.isDirectory()) {
          // Keep the destination authorized as a directory (the walk below
          // discovers further symlink targets, not authorization for this
          // one).
          externals.set(dest, 'directory');
          await walk(entryPath);
        }
        continue;
      }

      if (entry.isDirectory()) {
        await walk(entryPath);
      }
    }
  };

  for (const root of roots) {
    let rootStat: import('node:fs').Stats;
    try {
      rootStat = await stat(root);
    } catch {
      continue;
    }
    if (rootStat.isDirectory()) {
      await walk(root);
    }
  }

  return [...externals].map(([target, kind]) => ({ target, kind }));
}

export async function askExternalDirectoryPermissions(
  ctx: Pick<ToolContext, 'ask'>,
  normalized: NormalizedGrepInput,
  directory: string,
  worktree: string,
  extraExternals: ExternalSymlinkDestination[] = [],
): Promise<void> {
  type Destination = {
    filepath: string;
    parentDir: string;
    kind: 'directory' | 'file';
  };
  const groups = new Map<string, Map<string, Destination>>();

  function add(filepath: string, kind: Destination['kind']) {
    if (isWithinProjectBoundary(directory, worktree, filepath)) return;
    const parentDir = kind === 'directory' ? filepath : path.dirname(filepath);
    const parent = slash(parentDir);
    const glob = parent.endsWith('/') ? `${parent}*` : `${parent}/*`;
    const group = groups.get(glob) ?? new Map<string, Destination>();
    group.set(filepath, { filepath, parentDir, kind });
    groups.set(glob, group);
  }

  const targets = normalized.searchTargets ?? [normalized.searchPath];
  for (const [index, target] of targets.entries()) {
    add(target, normalized.searchTargetKinds[index] ?? 'directory');
  }
  for (const external of extraExternals) add(external.target, external.kind);

  for (const [glob, group] of groups) {
    const destinations = [...group.values()];
    await resolveOpenCodeEffect(
      ctx.ask({
        permission: 'external_directory',
        patterns: [glob],
        always: [glob],
        metadata:
          destinations.length === 1
            ? destinations[0]
            : { ...destinations[0], targets: destinations },
      }),
    );
  }
}
