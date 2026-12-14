import { expect, jest, test } from 'bun:test';
import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import which from 'which';
import { executeMtimeMode, sortFilesByMtime } from './mtime';
import { createFileMatch } from './result-utils';
import { setAbortKind } from './runtime';
import { createTempTracker, inputFor } from './test-helpers';
import type { GrepToolInput } from './types';

const temps = createTempTracker();
const posix = process.platform === 'win32' ? test.skip : test;
const rg = which.sync('rg', { nothrow: false });

function seed(count: number) {
  const root = temps.createDir();
  for (let index = 0; index < count; index++) {
    const file = path.join(root, `f${String(index).padStart(3, '0')}.txt`);
    writeFileSync(file, `needle ${index}\n`);
    const stamp = new Date(Date.UTC(2021, 0, 2, 0, 0, index));
    utimesSync(file, stamp, stamp);
  }
  return root;
}

function search(
  root: string,
  args: Partial<GrepToolInput> = {},
  binary = rg,
  signal = new AbortController().signal,
) {
  const input = inputFor(root, {
    sort_by: 'mtime',
    fixed_strings: true,
    ...args,
  });
  return executeMtimeMode(input, signal, {
    path: binary,
    backend: 'rg',
    source: 'system-rg',
  });
}

function wrapper(script = '') {
  const dir = temps.createDir();
  const binary = path.join(dir, 'rg');
  const log = path.join(dir, 'calls');
  writeFileSync(
    binary,
    `#!/bin/sh
echo "$*" >> "${log}"
${script}
exec ${JSON.stringify(rg)} "$@"
`,
    { mode: 0o755 },
  );
  return { binary, calls: () => readFileSync(log, 'utf8').trim().split('\n') };
}

posix.each(['content', 'count'] as const)(
  'replays 130 %s files in 64-file batches in discovery-independent order',
  async (output_mode) => {
    const { binary, calls } = wrapper();
    const result = await search(seed(130), { output_mode }, binary);
    expect(result).toMatchObject({
      totalFiles: 130,
      totalMatches: 130,
      replayBatchCount: 3,
      replayedFiles: 130,
    });
    expect(result.files.map((f) => f.file)).toEqual(
      Array.from(
        { length: 130 },
        (_, i) => `f${String(129 - i).padStart(3, '0')}.txt`,
      ),
    );
    expect(calls()).toHaveLength(4);
    for (const call of calls().slice(1)) expect(call).toContain('-j1');
  },
);

test('discovery and replay use timestamps rather than name order before limiting', async () => {
  const root = seed(4);
  utimesSync(path.join(root, 'f002.txt'), 100, 100);
  const result = await search(root, {
    output_mode: 'files_with_matches',
    sort_order: 'asc',
    max_results: 2,
  });
  expect(result.files.map((file) => file.file)).toEqual([
    'f002.txt',
    'f000.txt',
  ]);
  expect(result).toMatchObject({
    backend: 'rg',
    strategy: 'mtime-hybrid',
    discoveredFiles: 4,
    sortedFiles: 4,
    limitReached: true,
    truncated: true,
  });
  expect(result.replayBatchCount).toBeUndefined();
  const other = seed(1);
  const newest = path.join(other, 'f000.txt');
  utimesSync(newest, 2_000_000_000, 2_000_000_000);
  const replay = await search(root, {
    paths: [root, path.join(root, 'f001.txt'), other],
    include: '/f*.txt',
  });
  expect(replay).toMatchObject({
    discoveredFiles: 5,
    sortedFiles: 5,
    replayBatchCount: 1,
  });
  expect(replay.discoveryInvocations?.map((call) => call.cwd)).toEqual([
    root,
    root,
    other,
  ]);
  expect(replay.files.map((file) => file.file)).toEqual([
    newest,
    'f003.txt',
    'f001.txt',
    'f000.txt',
    'f002.txt',
  ]);
  expect(replay.command).toBeUndefined();
  expect(replay.backend).toBeUndefined();
});

posix(
  'recovered batches discard speculative stderr and stop retries at the global budget',
  async () => {
    const { binary, calls } = wrapper(
      'case "$*" in *f009.txt*f008.txt*) echo boom >&2; exit 2;; esac',
    );
    const root = seed(10);
    const recovered = await search(root, {}, binary);
    expect(recovered).toMatchObject({
      totalFiles: 10,
      totalMatches: 10,
      truncated: false,
      warnings: [],
      exitCode: 0,
      stderr: '',
      retryCount: 0,
      replayBatchCount: 11,
    });
    expect(recovered.partialPhase).toBeUndefined();
    const before = calls().length;
    const limited = await search(
      root,
      { output_mode: 'count', max_results: 2 },
      binary,
    );
    expect(limited).toMatchObject({
      totalMatches: 2,
      limitReached: true,
      replayedFiles: 2,
      replayBatchCount: 3,
    });
    expect(calls().length - before).toBe(4);
  },
);

posix(
  'reports a permanently failed retry or a partially successful batch as incomplete replay',
  async () => {
    const { binary } = wrapper(
      'case "$*" in *f009.txt*f008.txt*|*f003.txt*) echo boom >&2; exit 2;; esac',
    );
    const result = await search(seed(10), { output_mode: 'count' }, binary);
    expect(result).toMatchObject({
      totalFiles: 9,
      totalMatches: 9,
      warnings: ['Skipped mtime replay batch 8: boom'],
      truncated: true,
      partialPhase: 'replay',
      replayBatchCount: 11,
      exitCode: 2,
      stderr: 'boom',
    });
    const root = seed(2);
    const removed = path.join(root, 'f000.txt');
    const { binary: racing } = wrapper(
      `case " $* " in *" -j1 "*) rm "${removed}";; esac`,
    );
    const partial = await search(root, {}, racing);
    expect(partial).toMatchObject({
      totalMatches: 1,
      replayBatchCount: 1,
      truncated: true,
      limitReached: false,
      partialPhase: 'replay',
    });
    expect(partial.warnings.join(' ')).toContain(removed);
  },
);

posix('a mid-batch line limit prevents another replay process', async () => {
  const { binary, calls } = wrapper();
  const root = seed(70);
  const result = await search(root, { max_results: 5 }, binary);
  expect(result).toMatchObject({
    totalMatches: 5,
    limitReached: true,
    truncated: true,
  });
  expect(result.partialPhase).toBeUndefined();
  expect(calls()).toHaveLength(2);
});

function entry(file: string, dir = '/virtual') {
  const absolutePath = path.join(dir, file);
  return createFileMatch({ file, absolutePath, replayPath: absolutePath });
}

test.each(['asc', 'desc'] as const)(
  'mtime %s breaks ties by bytes and orders deleted files last',
  async (sortOrder) => {
    const root = temps.createDir();
    const live = entry('a', root);
    const gone = entry('Z', root);
    writeFileSync(live.absolutePath, 'needle\n');
    const signal = new AbortController().signal;
    const sorted = await sortFilesByMtime(
      [gone, live],
      { sortOrder },
      signal,
      Date.now() + 10000,
    );
    expect(sorted.files).toEqual([live, gone]);
    expect(sorted.warnings.join(' ')).toContain('Could not stat');
    const names = ['ñ', 'á', 'b', 'a', 'Z', 'café', 'cafe\u0301'];
    const files = names.map((name) => entry(name));
    const ties = await sortFilesByMtime(
      files,
      { sortOrder },
      signal,
      Date.now() + 10000,
      async () => ({ mtimeMs: 1000 }),
    );
    expect(ties.files.map((f) => f.file)).toEqual([
      'Z',
      'a',
      'b',
      'cafe\u0301',
      'café',
      'á',
      'ñ',
    ]);
    const failed = await sortFilesByMtime(
      files.reverse(),
      { sortOrder },
      signal,
      Date.now() + 10000,
      async () => {
        throw new Error('deleted');
      },
    );
    expect(failed.files).toEqual(ties.files);
  },
);

test('expired deadlines and upstream timeout signals keep their cause', async () => {
  const controller = new AbortController();
  const expired = await sortFilesByMtime(
    [entry('a')],
    { sortOrder: 'asc' },
    controller.signal,
    Date.now() - 1,
  );
  expect(expired.timedOut).toBe(true);
  setAbortKind(controller.signal, 'timeout');
  controller.abort();
  const result = await search(seed(1), {}, rg, controller.signal);
  expect(result).toMatchObject({
    timedOut: true,
    cancelled: false,
    partialPhase: 'discovery',
  });
});

test('healthy stat workers keep dispatching past a stuck worker until the deadline', async () => {
  jest.useFakeTimers();
  try {
    const files = Array.from({ length: 32 }, (_, i) => entry(`f${i}`));
    const dispatched = Promise.withResolvers<void>();
    let calls = 0;
    const pending = sortFilesByMtime(
      files,
      { sortOrder: 'asc' },
      new AbortController().signal,
      Date.now() + 100,
      async (file) => {
        if (++calls === files.length) dispatched.resolve();
        if (file === files[0].absolutePath) return new Promise<never>(() => {});
        return { mtimeMs: Number(path.basename(file).slice(1)) };
      },
    );
    await dispatched.promise;
    jest.advanceTimersByTime(100);
    const sorted = await pending;
    expect(sorted.timedOut).toBe(true);
    expect(sorted.files).toEqual(files.slice(1));
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test('aborting pending stat cancels without leaving listeners or timers', async () => {
  jest.useFakeTimers();
  const controller = new AbortController();
  const add = jest.spyOn(controller.signal, 'addEventListener');
  const remove = jest.spyOn(controller.signal, 'removeEventListener');
  try {
    const started = Promise.withResolvers<void>();
    const pending = sortFilesByMtime(
      [entry('pending')],
      { sortOrder: 'asc' },
      controller.signal,
      Date.now() + 100,
      () => {
        started.resolve();
        return new Promise<never>(() => {});
      },
    );
    await started.promise;
    controller.abort();
    expect(await pending).toMatchObject({ cancelled: true, timedOut: false });
    expect(jest.getTimerCount()).toBe(0);
    expect(add.mock.calls.filter(([name]) => name === 'abort')).toHaveLength(1);
    expect(remove.mock.calls.filter(([name]) => name === 'abort')).toHaveLength(
      1,
    );
  } finally {
    add.mockRestore();
    remove.mockRestore();
    jest.useRealTimers();
  }
});
