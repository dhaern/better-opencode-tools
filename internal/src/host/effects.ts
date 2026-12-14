import type { ToolContext } from '@opencode-ai/plugin';
import type { Effect } from 'effect';

export async function resolveOpenCodeEffect<T>(
  value: T | Promise<T> | Effect.Effect<T, unknown>,
  loadEffect: () => Promise<typeof import('effect')> = () => import('effect'),
): Promise<T> {
  // Older hosts return Effects. Promise-based hosts never need the runtime.
  if (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    '~effect/Effect' in value
  ) {
    const { Effect: runtime } = await loadEffect();
    return runtime.runPromise(value as Effect.Effect<T, unknown>);
  }
  return value as T;
}

export async function emitMetadataSafely(
  ctx: Pick<ToolContext, 'metadata'>,
  title: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  try {
    await resolveOpenCodeEffect(ctx.metadata({ title, metadata }));
  } catch {
    // A progress failure must not mask the result or a permission rejection.
  }
}
