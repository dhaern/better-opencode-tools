import {
  defaultZipCommand,
  zipArgs,
  zipProbe,
} from '@better-opencode/internal/rg/zip';
import { createAbortError } from './abort';
import { isMissingExecutableError, runProcess } from './process-output';
import { isSupervisorError } from './process-supervisor';

export async function commandSucceeds(
  command: string,
  args: string[] = ['--version'],
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) throw createAbortError();

  try {
    const result = await runProcess(
      [command, ...args],
      {
        stdout: 'pipe',
        stderr: 'pipe',
        killGraceMs: 250,
        postCloseDrainMs: 250,
      },
      signal,
    );
    if (signal?.aborted) throw createAbortError();
    return !result.aborted && result.exitCode === 0;
  } catch (error) {
    if (signal?.aborted) throw createAbortError();
    if (isSupervisorError(error)) throw error;
    if (isMissingExecutableError(error)) return false;
    throw error;
  }
}

async function zipCommand(signal?: AbortSignal) {
  if (signal?.aborted) throw createAbortError();
  return (
    defaultZipCommand() ??
    ((await commandSucceeds('pwsh', ['-v'], signal)) ? 'pwsh' : 'powershell')
  );
}

export async function getZipExtractionSupportErrorAsync(
  signal?: AbortSignal,
): Promise<string | undefined> {
  const command = await zipCommand(signal);
  const { args, error } = zipProbe(command, '-v');
  return (await commandSucceeds(command, args, signal)) ? undefined : error;
}

export async function extractZip(
  archivePath: string,
  destDir: string,
  signal?: AbortSignal,
): Promise<void> {
  const command = await zipCommand(signal);
  if (signal?.aborted) throw createAbortError();
  const { exitCode, stderr } = await runProcess(
    zipArgs(command, archivePath, destDir),
    { stdout: 'ignore', stderr: 'pipe' },
    signal,
  );

  if (signal?.aborted) throw createAbortError();

  if (exitCode !== 0) {
    throw new Error(`zip extraction failed (exit ${exitCode}): ${stderr}`);
  }
}
