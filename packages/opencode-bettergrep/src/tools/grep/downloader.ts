import { renameSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import {
  installRelease,
  type StagedBinary,
  TAR_REQUIRED,
  tarArgs,
} from '@better-opencode/internal/rg/archive';
import { serializeMetadata } from '@better-opencode/internal/rg/cache-paths';
import { latestRelease } from '@better-opencode/internal/rg/release';
import { createAbortError, throwIfAborted } from '../../utils/abort';
import {
  crossSpawn,
  waitForProcessOutputWithAbortGrace,
} from '../../utils/compat';
import {
  extractZip,
  getZipExtractionSupportError,
} from '../../utils/zip-extractor';
import { hasExecutable } from './cli-probe';
import {
  acquireInstallLock,
  computeSha256Async,
  getInstalledPathWhileLocked,
  getInstalledRipgrepPathAsync,
  validateCachedBinaryAsync,
  validateInstalledBinaryAsync,
} from './rg-cache';
import { detectLinuxLibc } from './rg-release';
import { waitForExitAndStderr } from './runtime';

export async function extractTarGz(
  archive: string,
  dir: string,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const proc = crossSpawn(tarArgs(archive, dir), {
    stdout: 'ignore',
    stderr: 'pipe',
  });
  // Only a real abort starts the termination and pipe-drain grace.
  const output = await waitForProcessOutputWithAbortGrace(
    proc,
    waitForExitAndStderr(proc, proc.stderr()),
    signal,
  );
  if (output === 'aborted' || signal?.aborted) throw createAbortError();
  const { exitCode, stderr } = output;
  if (exitCode !== 0)
    throw new Error(`ripgrep extraction failed (exit ${exitCode}): ${stderr}`);
}

async function publish(
  input: StagedBinary,
  signal?: AbortSignal,
): Promise<string> {
  const { staged, final, metadata } = input;
  const releaseLock = await acquireInstallLock(signal);
  try {
    const existing = await getInstalledPathWhileLocked(final, signal);
    if (existing) return existing;
    throwIfAborted(signal);
    renameSync(staged, final);
    const temporary = `${metadata}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await writeFile(temporary, serializeMetadata(input));
      rmSync(metadata, { force: true });
      renameSync(temporary, metadata);
    } finally {
      rmSync(temporary, { force: true });
    }
    await validateCachedBinaryAsync(final, signal);
    return final;
  } finally {
    releaseLock();
  }
}

export async function installLatestStableRipgrep(
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  const existing = await getInstalledRipgrepPathAsync(signal);
  if (existing) return existing;

  const release = await latestRelease('grep', detectLinuxLibc, signal);
  const zip = release.extension === 'zip';
  if (zip) {
    const error = getZipExtractionSupportError();
    if (error) throw new Error(error);
  } else if (!hasExecutable('tar')) throw new Error(TAR_REQUIRED);

  return installRelease(
    'grep',
    release,
    {
      extract: zip ? extractZip : extractTarGz,
      validate: validateInstalledBinaryAsync,
      hash: computeSha256Async,
      publish,
    },
    signal,
  );
}
