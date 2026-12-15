import { resolve } from 'node:path';
import { createInstallFlight } from '@better-opencode/internal/rg/install-flight';
import which from 'which';
import { AbortWaitError, raceSignal } from '../../utils/abort';
import { logAsync } from '../../utils/logger';
import {
  ensureSupervisorRuntime,
  isMissingExecutableError,
  runProcess,
} from '../../utils/process-output';
import { isSupervisorError } from '../../utils/process-supervisor';
import { validatedStamps } from '../../utils/stamped-probe';
import { RG_BINARY } from './constants';
import { installLatestStableRipgrep } from './downloader';
import { fileStamp } from './install-io';
import {
  cacheStamp,
  getInstalledRipgrepAsync,
  probeRipgrepVersion,
} from './rg-cache';

export interface ResolvedGlobCli {
  path: string;
  backend: 'rg' | 'bgrep';
  source:
    | 'system-rg'
    | 'managed-rg'
    | 'missing-rg'
    | 'system-bgrep'
    | 'managed-bgrep';
  current?: () => boolean;
  refresh?: (signal?: AbortSignal) => Promise<ResolvedGlobCli | undefined>;
  stamp?: string;
}

interface GlobResolverDependencies {
  ensureSupervisorRuntimeAsync?: (signal?: AbortSignal) => Promise<void>;
  findExecutableAsync?: (
    name: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  getInstalledRipgrepPathAsync?: (
    signal?: AbortSignal,
  ) => Promise<string | null>;
  installLatestStableRipgrep?: (signal?: AbortSignal) => Promise<string>;
  validateExecutableAsync?: (
    file: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  logger?: (
    message: string,
    data?: unknown,
    signal?: AbortSignal,
  ) => void | Promise<void>;
}

const installs = createInstallFlight(installWithDiagnostics, race);
const PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_DEPS: GlobResolverDependencies = {};

export async function probeBgrep(file: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const result = await runProcess(
    [file, '--version'],
    { killProcessGroup: false, killGraceMs: 250, postCloseDrainMs: 250 },
    signal ? AbortSignal.any([signal, timeout]) : timeout,
  );
  return result.aborted || timeout.aborted
    ? { exitCode: 1, stdout: '' }
    : result;
}

async function defaultFindExecutableAsync(
  name: string,
): Promise<string | null> {
  try {
    const file = await which(name, { nothrow: true });
    return file ? resolve(file) : null;
  } catch (error) {
    if (isMissingExecutableError(error)) return null;
    throw error;
  }
}

async function defaultValidateExecutableAsync(
  file: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) {
    throw new AbortWaitError();
  }
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

  try {
    const result = await probeRipgrepVersion(file, probeSignal);

    if (signal?.aborted) {
      throw new AbortWaitError();
    }
    if (result.aborted || timeout.aborted) return false;
    return result.valid;
  } catch (error) {
    if (isSupervisorError(error)) throw error;
    if (signal?.aborted) {
      throw new AbortWaitError();
    }
    if (timeout.aborted) return false;
    if (isMissingExecutableError(error)) return false;
    throw error;
  }
}

export async function resolveGlobCliAsync(
  deps: GlobResolverDependencies = DEFAULT_DEPS,
  signal?: AbortSignal,
  bgrep?: (signal?: AbortSignal) => Promise<ResolvedGlobCli | undefined>,
): Promise<ResolvedGlobCli> {
  if (signal?.aborted) {
    throw new AbortWaitError();
  }

  if (bgrep) {
    const cli = await bgrep(signal);
    if (cli) return { ...cli, refresh: bgrep };
  }
  const find = deps.findExecutableAsync ?? defaultFindExecutableAsync;
  const validate =
    deps.validateExecutableAsync ?? defaultValidateExecutableAsync;
  const system = await race(find(RG_BINARY, signal), signal);
  const stamp =
    system && deps === DEFAULT_DEPS ? await fileStamp(system) : undefined;
  const key = stamp && `system:${system}:${stamp}`;
  if (signal?.aborted) throw new AbortWaitError();
  // Validation and installation run supervised; a validated search does not.
  const cached = key && validatedStamps.has(key);
  if (!cached) {
    await race(
      (deps.ensureSupervisorRuntimeAsync ?? ensureSupervisorRuntime)(signal),
      signal,
    );
  }
  if (system && (cached || (await race(validate(system, signal), signal)))) {
    const cli: ResolvedGlobCli = {
      path: system,
      backend: 'rg',
      source: 'system-rg',
    };
    if (key && (cached || stamp === (await fileStamp(system)))) {
      validatedStamps.add(key);
      cli.stamp = stamp;
    }
    return cli;
  }

  if (deps.getInstalledRipgrepPathAsync) {
    const path = await race(deps.getInstalledRipgrepPathAsync(signal), signal);
    if (path) return { path, backend: 'rg', source: 'managed-rg' };
  } else {
    const installed = await getInstalledRipgrepAsync(signal);
    if (installed) return { ...installed, backend: 'rg', source: 'managed-rg' };
  }

  return { path: RG_BINARY, backend: 'rg', source: 'missing-rg' };
}

function isAbortLike(error: unknown): boolean {
  return (
    error instanceof AbortWaitError ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

function race<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  return raceSignal(promise, signal, { reason: () => new AbortWaitError() });
}

async function installWithDiagnostics(
  deps: GlobResolverDependencies,
  signal: AbortSignal,
): Promise<ResolvedGlobCli> {
  const install = deps.installLatestStableRipgrep ?? installLatestStableRipgrep;
  try {
    return {
      path: await install(signal),
      backend: 'rg',
      source: 'managed-rg',
    };
  } catch (error) {
    if (isSupervisorError(error)) throw error;
    if (isAbortLike(error) || signal.aborted) throw new AbortWaitError();

    const logger = deps.logger ?? logAsync;
    try {
      const detail = error instanceof Error ? error.message : String(error);
      const logged = logger(
        'ripgrep auto-install failed and no fallback is allowed.',
        { error: detail },
        signal,
      );
      await race(Promise.resolve(logged), signal);
    } catch {
      // Logging must not mask the installation failure; late failures are
      // observed by race even when the last waiter has cancelled.
    }
    let checked = '';
    try {
      const find = deps.findExecutableAsync ?? defaultFindExecutableAsync;
      const system = await race(find(RG_BINARY, signal), signal);
      checked = ` Checked: ${system ? `system rg at ${system} failed its --version check` : 'system rg not found on PATH'}; no valid managed rg.`;
    } catch {
      // The lookup only adds detail; the installation failure is reported regardless.
    }
    throw new Error(
      `ripgrep (rg) is required for glob search and auto-install failed.${checked}${error instanceof Error && error.message.length > 0 ? ` Auto-install error: ${error.message}` : ''}`,
    );
  }
}

export async function resolveGlobCliWithAutoInstall(
  deps: GlobResolverDependencies = DEFAULT_DEPS,
  signal?: AbortSignal,
  options: { allowAutoInstall?: boolean; candidate?: ResolvedGlobCli } = {},
): Promise<ResolvedGlobCli> {
  if (signal?.aborted) {
    throw new AbortWaitError();
  }

  const cli = options.candidate;
  if (cli?.current?.()) return cli;
  if (cli?.stamp && cli.source !== 'missing-rg') {
    const stamp =
      cli.source === 'system-rg'
        ? await fileStamp(cli.path)
        : await cacheStamp(cli.path);
    if (signal?.aborted) throw new AbortWaitError();
    if (stamp === cli.stamp) return cli;
  }
  const current = await resolveGlobCliAsync(deps, signal, cli?.refresh);
  if (current.source !== 'missing-rg') return current;

  // The install_ripgrep permission is asked once per execution by the tool.
  // If it was not granted (e.g. a preflight found a system rg that then
  // vanished), fail closed instead of downloading or mutating the cache.
  if (options.allowAutoInstall !== true) {
    throw new Error(
      'ripgrep (rg) is required for glob search and auto-install was not authorized for this execution.',
    );
  }

  return installs.wait(deps, signal);
}

export function resetGlobCliResolverForTests(): void {
  installs.reset();
}
