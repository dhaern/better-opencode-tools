/// <reference types="bun-types" />
import { describe, expect, jest, test } from 'bun:test';
import { stubProcess } from '../tools/grep/test-helpers';
import { crossSpawn, waitForProcessOutputWithAbortGrace } from './compat';

describe('utils/compat', () => {
  test('collects stdout lazily and bounds retained process output', async () => {
    const child = crossSpawn(
      [process.execPath, '-e', "process.stdout.write('x'.repeat(2_000_000))"],
      { stdout: 'pipe', stderr: 'ignore' },
    );

    expect(
      (child.proc.stdout as { readableFlowing?: boolean | null })
        .readableFlowing,
    ).toBe(null);
    const output = await child.stdout();
    expect(await child.exited).toBe(0);

    expect(output.length).toBeLessThan(1_000_050);
    expect(output).toContain('[process output truncated]');
  });

  test('aborted output waits destroy pipes after the cleanup grace', async () => {
    jest.useFakeTimers();
    const { proc, stdout, stderr, exit, kill } = stubProcess();
    const controller = new AbortController();

    const pendingOutput = new Promise<never>(() => undefined);
    const resultPromise = waitForProcessOutputWithAbortGrace(
      proc,
      pendingOutput,
      controller.signal,
    );
    try {
      controller.abort();
      exit.resolve(0);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stdout.destroyed).toBe(false);
      jest.runAllTimers();
      expect(await resultPromise).toBe('aborted');
      expect(stdout.destroyed).toBe(true);
      expect(stderr.destroyed).toBe(true);
      expect(kill.mock.calls).toEqual([[undefined]]);
    } finally {
      jest.useRealTimers();
    }
  });
});
