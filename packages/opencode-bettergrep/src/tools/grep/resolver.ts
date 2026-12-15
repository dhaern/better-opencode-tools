import { statSync } from 'node:fs';
import { createInstallFlight } from '@better-opencode/internal/rg/install-flight';
import {
  defaultFindExecutable,
  defaultIsSupportedGrep,
  defaultIsSupportedRipgrep,
  isSupportedVersion,
  probeExecutable,
  raceWithAbort,
} from './cli-probe';
import { GREP_BINARY, RG_BINARY } from './constants';
import { installLatestStableRipgrep } from './downloader';
import {
  getInstalledRipgrepPath,
  getInstalledRipgrepPathAsync,
  getRipgrepCacheDir,
} from './rg-cache';
import {
  AbortWaitError,
  createSearchAbortError,
  getAbortKind,
} from './runtime';

export interface ResolvedGrepCli {
  path: string;
  backend: 'rg' | 'grep';
  source: 'system-rg' | 'managed-rg' | 'system-gnu-grep' | 'missing-rg';
}

export interface BgrepCli {
  path: string;
  backend: 'bgrep';
  source: 'system-bgrep' | 'managed-bgrep';
}

export type SearchCli = ResolvedGrepCli | BgrepCli;

interface GrepResolverDependencies {
  findExecutable?: (name: string) => string | null;
  getInstalledRipgrepPath?: () => string | null;
  getInstalledRipgrepPathAsync?: (
    signal?: AbortSignal,
  ) => Promise<string | null>;
  installLatestStableRipgrep?: (signal?: AbortSignal) => Promise<string>;
  isSupportedRipgrep?: (path: string) => boolean;
  isSupportedGrep?: (path: string) => boolean;
}

const DEFAULT_DEPS: GrepResolverDependencies = {};
interface MemoizedCli {
  cli: ResolvedGrepCli;
  pathEnv: string | undefined;
  cwd: string;
  cacheDir: string;
  stamp: string;
  rgStamp?: string;
  createdAt: number;
}
let cliMemo = new WeakMap<GrepResolverDependencies, MemoizedCli>();
export const AUTO_INSTALL_RETRY_AFTER_MS = 10 * 60_000;
export const AUTO_INSTALL_TIMEOUT_MS = 30_000;
let failedInstallRetryAfter = new WeakMap<GrepResolverDependencies, number>();

function statStamp(binaryPath: string): string | undefined {
  try {
    const stat = statSync(binaryPath);
    return stat.isFile()
      ? `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.mode}`
      : undefined;
  } catch {
    return undefined;
  }
}

function rememberCli(
  deps: GrepResolverDependencies,
  cli: ResolvedGrepCli,
  rgStamp?: string,
): ResolvedGrepCli {
  if (cli.source !== 'missing-rg') {
    const stamp = statStamp(cli.path);
    if (stamp)
      cliMemo.set(deps, {
        cli,
        stamp,
        rgStamp,
        createdAt: Date.now(),
        pathEnv: process.env.PATH,
        cwd: process.cwd(),
        cacheDir: getRipgrepCacheDir(),
      });
  }
  return cli;
}

export function invalidateGrepCliResolverCache(): void {
  cliMemo = new WeakMap();
  failedInstallRetryAfter = new WeakMap();
}

function describeSystemBinary(label: string, path: string | null): string {
  return path
    ? `${label} at ${path} failed its --version check`
    : `${label} not found on PATH`;
}

function buildUnavailableBackendMessage(
  deps: GrepResolverDependencies,
  error?: unknown,
): string {
  const find = deps.findExecutable ?? defaultFindExecutable;
  const checked = [
    describeSystemBinary('system rg', find(RG_BINARY)),
    'no valid managed rg',
    describeSystemBinary('system grep', find(GREP_BINARY)),
  ].join('; ');
  return `Neither ripgrep (rg) nor GNU grep is available. Checked: ${checked}.${error instanceof Error && error.message ? ` Auto-install error: ${error.message}` : ''}`;
}

function isAbortLikeError(error: unknown): boolean {
  return (
    error instanceof AbortWaitError ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

function resolvedCli(
  path: string,
  source: ResolvedGrepCli['source'],
): ResolvedGrepCli {
  return {
    path,
    source,
    backend: source === 'system-gnu-grep' ? 'grep' : 'rg',
  };
}

function resolveSync(deps: GrepResolverDependencies = {}): ResolvedGrepCli {
  const findExecutable = deps.findExecutable ?? defaultFindExecutable;
  const getManagedRipgrepPath =
    deps.getInstalledRipgrepPath ?? getInstalledRipgrepPath;
  const isSupportedRipgrep =
    deps.isSupportedRipgrep ?? defaultIsSupportedRipgrep;
  const isSupportedGrep = deps.isSupportedGrep ?? defaultIsSupportedGrep;

  const systemRg = findExecutable(RG_BINARY);
  if (systemRg && isSupportedRipgrep(systemRg)) {
    return resolvedCli(systemRg, 'system-rg');
  }

  const managedRg = getManagedRipgrepPath();
  if (managedRg) return resolvedCli(managedRg, 'managed-rg');

  const systemGrep = findExecutable(GREP_BINARY);
  if (systemGrep && isSupportedGrep(systemGrep)) {
    return resolvedCli(systemGrep, 'system-gnu-grep');
  }

  return resolvedCli(RG_BINARY, 'missing-rg');
}

async function supportsBinary(
  binary: string,
  kind: 'rg' | 'grep',
  override: ((path: string) => boolean) | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (override) return override(binary) === true;
  const probe = await probeExecutable(binary, ['--version'], signal);
  if (probe.timedOut || probe.exitCode !== 0) return false;
  return isSupportedVersion(kind, probe.stdout, probe.stderr);
}

async function resolveAsync(
  deps: GrepResolverDependencies = DEFAULT_DEPS,
  signal?: AbortSignal,
): Promise<ResolvedGrepCli> {
  if (signal?.aborted) throw createSearchAbortError();
  const findExecutable = deps.findExecutable ?? defaultFindExecutable;
  const memo = cliMemo.get(deps);
  if (memo) {
    // GNU stays memoized only while the rejected rg candidate is unchanged
    // and the rejection is younger than the negative-cache TTL.
    if (
      memo.pathEnv === process.env.PATH &&
      memo.cwd === process.cwd() &&
      memo.cacheDir === getRipgrepCacheDir() &&
      statStamp(memo.cli.path) === memo.stamp &&
      (memo.cli.backend === 'rg' ||
        (memo.rgStamp === statStamp(findExecutable(RG_BINARY) ?? '') &&
          Date.now() - memo.createdAt < AUTO_INSTALL_RETRY_AFTER_MS))
    ) {
      return memo.cli;
    }
    cliMemo.delete(deps);
  }
  const systemRg = findExecutable(RG_BINARY);
  if (
    systemRg &&
    (await supportsBinary(systemRg, 'rg', deps.isSupportedRipgrep, signal))
  ) {
    return rememberCli(deps, resolvedCli(systemRg, 'system-rg'));
  }

  const managedRg = deps.getInstalledRipgrepPathAsync
    ? await deps.getInstalledRipgrepPathAsync(signal)
    : deps.getInstalledRipgrepPath
      ? deps.getInstalledRipgrepPath()
      : await getInstalledRipgrepPathAsync(signal);
  if (managedRg) {
    return rememberCli(deps, resolvedCli(managedRg, 'managed-rg'));
  }

  const systemGrep = findExecutable(GREP_BINARY);
  if (
    systemGrep &&
    (await supportsBinary(systemGrep, 'grep', deps.isSupportedGrep, signal))
  ) {
    return rememberCli(
      deps,
      resolvedCli(systemGrep, 'system-gnu-grep'),
      statStamp(systemRg ?? ''),
    );
  }

  return resolvedCli(RG_BINARY, 'missing-rg');
}

export function resolveGrepCli(
  deps: GrepResolverDependencies = {},
): ResolvedGrepCli {
  return resolveSync(deps);
}

const installs = createInstallFlight(
  installWithFallback,
  raceWithAbort,
  (deps, signal) => {
    if (
      signal?.aborted &&
      (getAbortKind(signal) === 'timeout' ||
        (signal.reason as { name?: unknown } | undefined)?.name ===
          'TimeoutError')
    ) {
      failedInstallRetryAfter.set(
        deps,
        Date.now() + AUTO_INSTALL_RETRY_AFTER_MS,
      );
    }
  },
);

async function installWithFallback(
  deps: GrepResolverDependencies,
  signal: AbortSignal,
): Promise<ResolvedGrepCli> {
  const install = deps.installLatestStableRipgrep ?? installLatestStableRipgrep;
  const timeout = new AbortController();
  let installTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      installTimer = setTimeout(() => {
        timeout.abort();
        reject(
          new Error(
            `ripgrep auto-install timed out after ${AUTO_INSTALL_TIMEOUT_MS}ms`,
          ),
        );
      }, AUTO_INSTALL_TIMEOUT_MS);
    });
    const installedPath = await raceWithAbort(
      Promise.race([
        install(AbortSignal.any([signal, timeout.signal])),
        deadline,
      ]),
      signal,
    );
    // A previously memoized GNU fallback must not shadow a new managed rg.
    cliMemo.delete(deps);
    failedInstallRetryAfter.delete(deps);
    return rememberCli(deps, resolvedCli(installedPath, 'managed-rg'));
  } catch (error) {
    if (
      signal.aborted ||
      (!timeout.signal.aborted && isAbortLikeError(error))
    ) {
      throw createSearchAbortError();
    }

    const fallback = await resolveAsync(deps, signal);
    if (fallback.backend === 'grep') {
      failedInstallRetryAfter.set(
        deps,
        Date.now() + AUTO_INSTALL_RETRY_AFTER_MS,
      );
      return fallback;
    }

    throw new Error(buildUnavailableBackendMessage(deps, error));
  } finally {
    clearTimeout(installTimer);
  }
}

export async function resolveGrepCliWithAutoInstall(
  deps: GrepResolverDependencies = DEFAULT_DEPS,
  signal?: AbortSignal,
): Promise<ResolvedGrepCli> {
  const current = await resolveAsync(deps, signal);
  if (current.backend === 'rg' && current.source !== 'missing-rg') {
    failedInstallRetryAfter.delete(deps);
    return current;
  }

  if (
    current.backend === 'grep' &&
    (failedInstallRetryAfter.get(deps) ?? 0) > Date.now()
  ) {
    return current;
  }

  return installs.wait(deps, signal);
}

export function resetGrepCliResolverForTests(): void {
  installs.reset();
  invalidateGrepCliResolverCache();
}
