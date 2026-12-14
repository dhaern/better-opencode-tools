/// <reference types="bun-types" />
import { createTempTracker as track } from '@better-opencode/internal/test/workspace';

export {
  createExecutionContext,
  createRepoContext,
} from '@better-opencode/internal/test/host';

export function createTempTracker() {
  return track({
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': 'export const b = 1;\n',
    'README.md': '# repo\n',
  });
}

export function within<T>(pending: Promise<T>, ms = 2_500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    pending,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Test promise did not settle within ${ms} ms`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}
