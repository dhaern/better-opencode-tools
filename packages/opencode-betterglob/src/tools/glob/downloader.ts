import {
  installRelease,
  TAR_REQUIRED,
  tarArgs,
} from '@better-opencode/internal/rg/archive';
import type { BgrepInstall } from '@better-opencode/internal/rg/bgrep-release';
import { latestRelease } from '@better-opencode/internal/rg/release';
import { createAbortError, throwIfAborted } from '../../utils/abort';
import { runProcess } from '../../utils/process-output';
import {
  commandSucceeds,
  extractZip,
  getZipExtractionSupportErrorAsync,
} from '../../utils/zip-extractor';
import {
  computeSha256Async,
  MAX_ARCHIVE_BYTES,
  MAX_EXTRACTED_ENTRIES,
} from './install-io';
import {
  getInstalledRipgrepPathAsync,
  validateInstalledBinaryAsync,
} from './rg-cache';
import { publishStagedBinary, withInstallLock } from './rg-publication';
import { detectLinuxLibcAsync } from './rg-release';

export async function extractTarGz(
  archive: string,
  dir: string,
  signal?: AbortSignal,
  killProcessGroup?: boolean,
): Promise<void> {
  throwIfAborted(signal);
  const { exitCode, stderr } = await runProcess(
    tarArgs(archive, dir),
    { stdout: 'ignore', stderr: 'pipe', killProcessGroup },
    signal,
  );
  if (signal?.aborted) throw createAbortError();
  if (exitCode !== 0)
    throw new Error(`ripgrep extraction failed (exit ${exitCode}): ${stderr}`);
}

const archiveIO = {
  hash: computeSha256Async,
  maxArchiveBytes: MAX_ARCHIVE_BYTES,
  maxEntries: MAX_EXTRACTED_ENTRIES,
};

/** @internal */
export const bgrepInstall: BgrepInstall = {
  ...archiveIO,
  lock: withInstallLock,
  extract:
    process.platform === 'win32'
      ? extractZip
      : (archive, dir, signal) => extractTarGz(archive, dir, signal, false),
};

export async function installLatestStableRipgrep(
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  const existing = await getInstalledRipgrepPathAsync(signal);
  if (existing) return existing;

  const release = await latestRelease('glob', detectLinuxLibcAsync, signal);
  const zip = release.extension === 'zip';
  if (zip) {
    const error = await getZipExtractionSupportErrorAsync(signal);
    if (error) throw new Error(error);
  } else if (!(await commandSucceeds('tar', ['--version'], signal))) {
    throw new Error(TAR_REQUIRED);
  }

  return installRelease(
    'glob',
    release,
    {
      ...archiveIO,
      extract: zip ? extractZip : extractTarGz,
      validate: validateInstalledBinaryAsync,
      async publish(input, signal) {
        await publishStagedBinary(input, signal);
        const installed = await getInstalledRipgrepPathAsync(signal);
        if (!installed)
          throw new Error('ripgrep binary was not installed successfully.');
        return installed;
      },
    },
    signal,
  );
}
