/// <reference types="bun-types" />
import { afterEach, expect, jest, spyOn, test } from 'bun:test';
import * as childProcess from 'node:child_process';
import { once } from 'node:events';
import { watch, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createTempTracker, stubProcess } from '../tools/grep/test-helpers';
import * as compat from './compat';
import { extractZip, getZipExtractionSupportError } from './zip-extractor';

const originalPath = process.env.PATH;
const { createDir } = createTempTracker();

afterEach(() => {
  process.env.PATH = originalPath;
  jest.useRealTimers();
});

test.skipIf(process.platform !== 'win32')(
  'uses System32 tar for the probe and extraction',
  async () => {
    const root = process.env.SystemRoot;
    const probe = spyOn(childProcess, 'spawnSync');
    const spawn = spyOn(compat, 'crossSpawn').mockReturnValue({
      stderr: async () => '',
      exited: Promise.resolve(0),
    } as never);
    try {
      expect(getZipExtractionSupportError()).toBeUndefined();
      await extractZip('archive.zip', 'destination');
      const tar = path.join(
        process.env.SystemRoot as string,
        'System32',
        'tar.exe',
      );
      expect(probe.mock.calls[0]?.[0]).toBe(tar);
      expect(spawn.mock.calls[0]?.[0][0]).toBe(tar);
      delete process.env.SystemRoot;
      probe.mockReturnValue({ status: 0 } as never);
      expect(getZipExtractionSupportError()).toBeUndefined();
      await extractZip('archive.zip', 'destination');
      expect(probe.mock.calls.slice(1).map(([command]) => command)).toEqual([
        'where',
        'pwsh',
        'where',
      ]);
      expect(spawn.mock.calls[1]?.[0][0]).toBe('pwsh');
    } finally {
      if (root === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = root;
      probe.mockRestore();
      spawn.mockRestore();
    }
  },
);

test('a healthy extraction has no cleanup deadline', async () => {
  jest.useFakeTimers();
  const { proc, kill, exit } = stubProcess();
  spyOn(compat, 'crossSpawn').mockReturnValue(proc);
  const pending = extractZip(
    'archive.zip',
    'dest',
    new AbortController().signal,
  );
  jest.runAllTimers();
  expect(kill).not.toHaveBeenCalled();
  exit.resolve(0);
  await pending;
});

test.skipIf(process.platform === 'win32')(
  'aborting reaps a TERM-resistant extractor',
  async () => {
    const dir = createDir();
    writeFileSync(
      path.join(dir, 'unzip'),
      '#!/bin/sh\ntrap "" TERM\n: > "$4/ready"\nread line\n',
      { mode: 0o755 },
    );
    process.env.PATH = dir;
    const marker = watch(dir);
    const ready = once(marker, 'change');
    const spawn = compat.crossSpawn;
    let child!: childProcess.ChildProcess;
    spyOn(compat, 'crossSpawn').mockImplementation((cmd, opts) => {
      const running = spawn(cmd, { ...opts, stdin: 'pipe' });
      child = running.proc;
      return running;
    });
    const controller = new AbortController();
    const pending = extractZip('archive.zip', dir, controller.signal);
    try {
      await ready;
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(child.signalCode).toBe('SIGKILL');
    } finally {
      marker.close();
      child.stdin?.end();
    }
  },
);
