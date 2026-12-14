import { existsSync } from 'node:fs';
import { muslLoaders } from '@better-opencode/internal/rg/release';
import { createAbortError } from '../../utils/abort';
import { probeExecutable } from './cli-probe';

export async function detectLinuxLibc(
  signal?: AbortSignal,
): Promise<'gnu' | 'musl'> {
  if (muslLoaders.some((candidate) => existsSync(candidate))) return 'musl';
  try {
    const { stdout, stderr } = await probeExecutable(
      'ldd',
      ['--version'],
      signal,
      undefined,
      undefined,
      createAbortError,
    );
    if (/musl/i.test(`${stdout}\n${stderr}`)) return 'musl';
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  return 'gnu';
}
