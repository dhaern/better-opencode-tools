import { spawnSync } from 'node:child_process';
import {
  defaultZipCommand,
  zipArgs,
  zipProbe,
} from '@better-opencode/internal/rg/zip';
import { createAbortError, throwIfAborted } from './abort';
import { crossSpawn, waitForProcessOutputWithAbortGrace } from './compat';

const SUPPORT_PROBE_TIMEOUT_MS = 5_000;

function hasCommand(command: string, args: string[]): boolean {
  try {
    return (
      spawnSync(command, args, {
        stdio: 'ignore',
        timeout: SUPPORT_PROBE_TIMEOUT_MS,
        windowsHide: true,
      }).status === 0
    );
  } catch {
    return false;
  }
}

function zipCommand() {
  return (
    defaultZipCommand() ??
    (hasCommand('where', ['pwsh']) ? 'pwsh' : 'powershell')
  );
}

export function getZipExtractionSupportError(): string | undefined {
  const command = zipCommand();
  const { args, error } = zipProbe(command, '--version');
  return hasCommand(command, args) ? undefined : error;
}

export async function extractZip(
  archivePath: string,
  destDir: string,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const proc = crossSpawn(zipArgs(zipCommand(), archivePath, destDir), {
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const stderrPromise = proc.stderr().catch(() => '');
  // The cleanup grace only starts on abort, never on a slow extraction.
  const exitCode = await waitForProcessOutputWithAbortGrace(
    proc,
    Promise.all([proc.exited.catch(() => 1), stderrPromise]).then(
      ([code]) => code as number,
    ),
    signal,
  );
  if (exitCode === 'aborted') throw createAbortError();
  throwIfAborted(signal);
  if (exitCode !== 0) {
    throw new Error(
      `zip extraction failed (exit ${exitCode}): ${await stderrPromise}`,
    );
  }
}
