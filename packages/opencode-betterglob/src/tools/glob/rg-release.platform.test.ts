import { expect, test } from 'bun:test';
import { detectLinuxLibcAsync } from './rg-release';

test('detects libc from ldd output when no musl loader exists', async () => {
  for (const [stdout, stderr, expected] of [
    ['ldd (GNU libc) 2.39', '', 'gnu'],
    ['', 'musl libc (aarch64)', 'musl'],
  ] as const) {
    const actual = await detectLinuxLibcAsync(undefined, {
      exists: async () => false,
      run: async () => ({ exitCode: 0, stdout, stderr, aborted: false }),
    });
    expect(actual).toBe(expected);
  }
});
