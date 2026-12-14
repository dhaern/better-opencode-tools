import { expect, spyOn, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createTempTracker } from '@better-opencode/internal/test/workspace';
import * as processOutput from './process-output';
import {
  commandSucceeds,
  extractZip,
  getZipExtractionSupportErrorAsync,
} from './zip-extractor';

const { createDir } = createTempTracker();

test.skipIf(process.platform !== 'win32')(
  'uses System32 tar for the probe and extraction',
  async () => {
    const root = process.env.SystemRoot;
    const run = spyOn(processOutput, 'runProcess').mockResolvedValue({
      exitCode: 0,
      stdout: '',
      stderr: '',
      aborted: false,
    });
    try {
      expect(await getZipExtractionSupportErrorAsync()).toBeUndefined();
      await extractZip('archive.zip', 'destination');
      const tar = path.join(
        process.env.SystemRoot as string,
        'System32',
        'tar.exe',
      );
      expect(run.mock.calls.map(([command]) => command[0])).toEqual([tar, tar]);
      delete process.env.SystemRoot;
      expect(await getZipExtractionSupportErrorAsync()).toBeUndefined();
      await extractZip('archive.zip', 'destination');
      expect(run.mock.calls.slice(2).map(([command]) => command[0])).toEqual([
        'pwsh',
        'pwsh',
        'pwsh',
        'pwsh',
      ]);
    } finally {
      if (root === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = root;
      run.mockRestore();
    }
  },
);

test('rejects pre-aborted probes and extraction before spawning', async () => {
  const signal = AbortSignal.abort();
  await expect(commandSucceeds('unused', [], signal)).rejects.toThrow(
    /aborted/i,
  );
  await expect(getZipExtractionSupportErrorAsync(signal)).rejects.toThrow(
    /aborted/i,
  );
  await expect(extractZip('unused.zip', 'unused', signal)).rejects.toThrow(
    /aborted/i,
  );
});

(process.platform === 'win32' ? test.skip : test)(
  'probes unzip asynchronously using its supported version option',
  async () => {
    const dir = createDir('betterglob-unzip');
    const previous = process.env.PATH;
    await writeFile(path.join(dir, 'unzip'), '#!/bin/sh\n[ "$1" = "-v" ]\n', {
      mode: 0o755,
    });
    process.env.PATH = previous ? `${dir}${path.delimiter}${previous}` : dir;
    try {
      expect(await getZipExtractionSupportErrorAsync()).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    }
  },
);

test('cancels an in-flight command probe while observing both output pipes', async () => {
  const controller = new AbortController();
  const pending = commandSucceeds(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)'],
    controller.signal,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort();
  await expect(pending).rejects.toThrow(/aborted/i);
});
