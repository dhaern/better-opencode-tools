import { access } from 'node:fs/promises';
import { muslLoaders } from '@better-opencode/internal/rg/release';
import { createAbortError, throwIfAborted } from '../../utils/abort';
import {
  isMissingExecutableError,
  runProcess,
} from '../../utils/process-output';
import { isSupervisorError } from '../../utils/process-supervisor';

export async function detectLinuxLibcAsync(
  signal?: AbortSignal,
  deps: {
    exists?: (file: string) => Promise<boolean>;
    run?: typeof runProcess;
  } = {},
): Promise<'gnu' | 'musl'> {
  throwIfAborted(signal);
  for (const file of muslLoaders) {
    const exists = await (deps.exists?.(file) ??
      access(file).then(
        () => true,
        () => false,
      ));
    throwIfAborted(signal);
    if (exists) return 'musl';
  }
  try {
    const result = await (deps.run ?? runProcess)(
      ['ldd', '--version'],
      { killGraceMs: 250, postCloseDrainMs: 250 },
      signal,
    );
    if (signal?.aborted) throw createAbortError();
    if (result.aborted) return 'gnu';
    return /musl/i.test(`${result.stdout}\n${result.stderr}`) ? 'musl' : 'gnu';
  } catch (error) {
    if (isSupervisorError(error)) throw error;
    if (signal?.aborted) throw createAbortError();
    if (isMissingExecutableError(error)) return 'gnu';
    throw error;
  }
}
