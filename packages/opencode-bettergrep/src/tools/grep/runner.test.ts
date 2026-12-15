import { expect, spyOn, test } from 'bun:test';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  mkdirSync,
  openSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { bgrepCache } from '@better-opencode/internal/rg/bgrep-release';
import {
  executable,
  writeTestMetadata,
} from '@better-opencode/internal/test/workspace';
import which from 'which';
import { executeDirectMode } from './direct';
import { runRipgrep } from './runner';
import * as runtime from './runtime';
import { createGlobalAbortState, setAbortKind } from './runtime';
import {
  createExecutionContext,
  createTempTracker,
  hasGnuGrep,
  inputFor,
  stubProcess,
} from './test-helpers';
import { createGrepTool } from './tool';
import type { GrepToolInput } from './types';

const posix = process.platform === 'win32' ? test.skip : test;
const posixGnu = process.platform === 'win32' || !hasGnuGrep ? test.skip : test;
const temps = createTempTracker();
const rg = which.sync('rg', { nothrow: false });

function run(
  root: string,
  options: Partial<GrepToolInput> = {},
  signal = new AbortController().signal,
) {
  return runRipgrep(
    inputFor(root, { pattern: 'createTool', ...options }),
    signal,
  );
}

async function withBin(dir: string, search: () => Promise<void>) {
  const { PATH, XDG_CACHE_HOME, LOCALAPPDATA } = process.env;
  const fetch = globalThis.fetch;
  try {
    process.env.PATH = dir;
    process.env.XDG_CACHE_HOME = process.env.LOCALAPPDATA = temps.createDir();
    globalThis.fetch = Object.assign(
      async () => {
        throw new Error('offline auto-install');
      },
      { preconnect: fetch.preconnect },
    );
    await search();
  } finally {
    Object.assign(process.env, { PATH, XDG_CACHE_HOME, LOCALAPPDATA });
    globalThis.fetch = fetch;
  }
}

posix(
  'new bgrep precedes a cached rg except for PCRE2 and capped multiline context',
  async () => {
    const root = temps.createRepo();
    const dir = temps.createDir();
    const ctx = createExecutionContext(root);
    const grep = createGrepTool(ctx as never);
    const search = (flags = {}) =>
      grep.execute({ pattern: 'createTool', ...flags }, ctx);
    symlinkSync(rg, path.join(dir, 'rg'));
    await withBin(dir, async () => {
      expect(await search()).toMatchObject({ metadata: { backend: 'rg' } });
      const binary = path.join(dir, 'bgrep');
      const script = (version: string) =>
        `if [ "$1" = "--version" ]; then printf 'bgrep ${version}\\r\\n'; exit; fi
exec ${JSON.stringify(rg)} "$@"`;
      executable(binary, script('0.1.7'));
      expect(await search({ pcre2: true })).toMatchObject({
        metadata: { backend: 'rg' },
      });
      expect(
        await search({
          multiline_dotall: true,
          max_count_per_file: 1,
          after_context: 3,
          sort_by: 'mtime',
        }),
      ).toMatchObject({ metadata: { backend: 'rg' } });
      expect(await search()).toMatchObject({
        metadata: { backend: 'bgrep', matches: 2 },
        output: expect.stringContaining('bgrep elapsed:'),
      });
      expect(await search({ sort_by: 'mtime' })).toMatchObject({
        metadata: { backend: 'bgrep', matches: 2 },
      });
      const cache = bgrepCache('grep');
      mkdirSync(cache.dir, { recursive: true });
      const managed = path.join(cache.dir, cache.binary);
      const body = script('0.1.10');
      executable(managed, body);
      writeTestMetadata(cache.metadata, managed, '0.1.10');
      expect(await search()).toMatchObject({
        metadata: { command: expect.arrayContaining([managed]) },
      });
      executable(managed, `${body}\n`);
      expect(await search()).toMatchObject({
        metadata: { command: expect.arrayContaining([binary]) },
      });
      executable(managed, body);
      unlinkSync(binary);
      expect(await search()).toMatchObject({ metadata: { backend: 'rg' } });
    });
  },
);

posix(
  'ENOENT invalidates the memoized probe and preserves the absolute command',
  async () => {
    const root = temps.createRepo();
    const dir = temps.createDir();
    const log = path.join(dir, 'probes');
    const binary = path.join(dir, 'rg');
    executable(
      binary,
      `if [ "$1" = "--version" ]; then
  echo probe >> "${log}"
  echo 'ripgrep 15.2.0'
  exit 0
fi
echo 'spawn failed: ENOENT' >&2
exit 2`,
    );
    await withBin(path.relative(process.cwd(), dir), async () => {
      const first = await run(root);
      expect(first.command?.[0]).toBe(binary);
      expect(first.error).toContain('ENOENT');
      expect((await run(root)).error).toContain('ENOENT');
      expect(readFileSync(log, 'utf8')).toBe('probe\nprobe\n');
    });
  },
);

posixGnu(
  're-probes after chmod and retains the GNU backend on synchronous spawn failure',
  async () => {
    const root = temps.createRepo();
    const dir = temps.createDir();
    const binary = path.join(dir, 'rg');
    const fallback = path.join(dir, 'grep');
    executable(binary, `exec ${JSON.stringify(rg)} "$@"`);
    copyFileSync(which.sync('grep', { nothrow: false }), fallback);
    chmodSync(fallback, 0o755);
    await withBin(dir, async () => {
      const direct = await run(root);
      expect(direct.command?.[0]).toBe(binary);
      expect(direct.totalMatches).toBe(2);
      const search = () => run(root, { sort_by: 'mtime', fixed_strings: true });
      expect((await search()).totalMatches).toBe(2);
      chmodSync(binary, 0o644);
      expect(await search()).toMatchObject({
        backend: 'grep',
        totalMatches: 2,
      });
      const writer = openSync(fallback, 'r+');
      try {
        const busy = await run(root, { fixed_strings: true });
        expect(busy.backend).toBe('grep');
        expect(busy.error).toContain('ETXTBSY');
      } finally {
        closeSync(writer);
      }
    });
  },
);

async function files(root: string, options: Partial<GrepToolInput>) {
  const result = await run(root, {
    output_mode: 'files_with_matches',
    sort_by: 'path',
    ...options,
  });
  expect(result.error).toBeUndefined();
  return result.files.map((file) => file.file);
}

test('universal globs honor ignore files; explicit and anchored filters still override', async () => {
  const root = temps.createRepo();
  writeFileSync(path.join(root, '.ignore'), 'ignored.ts\n');
  writeFileSync(path.join(root, 'src', 'ignored.ts'), 'createTool\n');
  writeFileSync(path.join(root, 'src', 'notes.md'), 'createTool\n');
  const example = path.join('src', 'example.ts'),
    notes = path.join('src', 'notes.md');
  for (const include of ['*', '**', '/**'])
    expect(await files(root, { include })).toEqual([example, notes]);
  expect(await files(root, { include: '*.ts', globs: ['*.md'] })).toEqual([
    example,
    path.join('src', 'ignored.ts'),
    notes,
  ]);
  expect(await files(root, { path: 'src', include: '/example.ts' })).toEqual([
    example,
  ]);
  expect(
    await files(root, { path: 'src', exclude_globs: ['/example.ts'] }),
  ).toEqual([notes]);
});

test('paths are reusable from a nested session without changing file identity', async () => {
  const root = temps.createRepo();
  const dir = path.join(root, 'src');
  const sibling = path.join(root, 'outside.ts');
  writeFileSync(sibling, 'createTool\n');
  const input = inputFor(
    dir,
    {
      pattern: 'createTool',
      paths: ['.', sibling],
      include: '**/*',
      sort_by: 'path',
    },
    root,
  );
  const result = await runRipgrep(input, new AbortController().signal);
  expect(result.command?.slice(-2)).toEqual([dir, sibling]);
  expect(result.invocations).toBeUndefined();
  expect(new Set(result.files.map((f) => f.file))).toEqual(
    new Set([sibling, 'example.ts']),
  );
  for (const file of result.files)
    expect(path.resolve(dir, file.file)).toBe(file.absolutePath);

  const other = path.join(temps.createRepo(), 'src');
  const full = await run(dir, { paths: [dir, other], include: '/example.ts' });
  expect(full.summary?.stats).toMatchObject({ searches: 2, matches: 4 });
  expect(full.summary?.elapsedTotalHuman).toMatch(/^\d+\.\d{6}s$/);
  const paths = [dir, path.join(dir, 'example.ts'), other, sibling];
  const limited = await run(dir, {
    paths,
    globs: ['/example.ts'],
    max_results: 3,
    after_context: 1,
    sort_by: 'path',
  });
  expect(limited.invocations?.map((call) => call.command.at(-1))).toEqual(
    paths.slice(0, 3),
  );
  expect(limited.files.map((f) => f.file)).toEqual([
    'example.ts',
    path.join(other, 'example.ts'),
  ]);
  expect(limited).toMatchObject({ totalMatches: 3, limitReached: true });
  expect(limited.summary).toBeUndefined();
  expect(limited.files[1].matches[0].after).toMatchObject([{ lineNumber: 2 }]);
  const spawn = runtime.spawnRipgrep;
  spyOn(runtime, 'spawnRipgrep')
    .mockImplementationOnce(spawn)
    .mockImplementationOnce(() => {
      throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    });
  spyOn(runtime, 'sleepWithSignal').mockResolvedValue(undefined);
  const counts = await run(root, {
    paths,
    include: '/example.ts',
    output_mode: 'count',
    max_results: 2,
  });
  expect(counts).toMatchObject({
    totalFiles: 2,
    totalMatches: 4,
    limitReached: true,
    retryCount: 1,
  });
  expect(counts.invocations?.map(({ command }) => command.at(-1))).toEqual([
    dir,
    paths[1],
    paths[1],
    other,
  ]);
  expect(counts.files.map((f) => f.file)).toEqual([
    path.join('src', 'example.ts'),
    path.join(other, 'example.ts'),
  ]);
});

test('complete count results sort within each root; a later limit keeps arrival order', async () => {
  const root = temps.createRepo();
  mkdirSync(path.join(root, 'aaa'));
  const search = (max_results: number) =>
    executeDirectMode(
      inputFor(root, {
        paths: ['src', 'aaa'],
        include: 'sub/*.ts',
        output_mode: 'count',
        max_results,
      }),
      new AbortController().signal,
      { path: rg, backend: 'rg', source: 'system-rg' },
      {
        spawn: (_command, cwd) => {
          const { proc, stdout, stderr, exit } = stubProcess();
          for (const file of ['z.ts', 'a.ts'])
            stdout.write(`${path.join(cwd, file)}\x004\n`);
          stdout.end();
          stderr.end();
          exit.resolve(0);
          return proc;
        },
      },
    );
  const paths = (result: Awaited<ReturnType<typeof search>>) =>
    result.files.map(({ absolutePath }) =>
      path.relative(root, absolutePath).replaceAll('\\', '/'),
    );
  const complete = await search(5);
  expect(complete).toMatchObject({
    totalMatches: 16,
    totalFiles: 4,
    limitReached: false,
  });
  expect(paths(complete)).toEqual([
    'src/a.ts',
    'src/z.ts',
    'aaa/a.ts',
    'aaa/z.ts',
  ]);
  const limited = await search(4);
  expect(limited.limitReached).toBe(true);
  expect(paths(limited)).toEqual([
    'src/z.ts',
    'src/a.ts',
    'aaa/z.ts',
    'aaa/a.ts',
  ]);
});

test('.git is pruned after user globs unless it is explicitly targeted', async () => {
  const root = temps.createRepo();
  const nested = path.join('site.github.io', '.git');
  for (const dir of ['.git', nested]) {
    mkdirSync(path.join(root, dir), { recursive: true });
    writeFileSync(path.join(root, dir, 'marker.txt'), 'createTool\n');
  }
  expect(await files(root, {})).toEqual([path.join('src', 'example.ts')]);
  expect(await files(root, { globs: ['**/.git', '**/.git/**'] })).toEqual([]);
  expect(await files(root, { path: 'site.github.io' })).toEqual([]);
  expect(await files(root, { path: nested })).toEqual([
    path.join(nested, 'marker.txt'),
  ]);
  expect(await files(root, { paths: ['site.github.io', '.git'] })).toEqual([
    path.join('.git', 'marker.txt'),
  ]);
});

posix(
  'NUL-delimited names, binary filtering and symlink display survive real rg searches',
  async () => {
    const root = temps.createDir();
    const name = 'odd\nname.ts';
    writeFileSync(path.join(root, name), 'createTool createTool\n');
    writeFileSync(path.join(root, 'binary.dat'), 'createTool\0createTool\n');
    const external = path.join(temps.createDir(), 'outside');
    writeFileSync(external, 'café createTool\r\n');
    symlinkSync(external, path.join(root, 'link'));
    expect(await files(root, {})).toEqual([name]);
    const counts = await run(root, { output_mode: 'count' });
    expect(counts.files).toMatchObject([{ file: name, matchCount: 2 }]);
    const content = await run(root, { follow_symlinks: true, sort_by: 'path' });
    expect(content.files.map((file) => file.file)).toEqual(['link', name]);
    expect(content.files[0].matches[0]).toMatchObject({
      lineText: 'café createTool',
      submatches: ['createTool'],
    });
  },
);

test('mtime limits a single file by matching lines, not file count', async () => {
  const root = temps.createDir();
  writeFileSync(path.join(root, 'sample'), 'needle\nneedle\nneedle\n');
  const result = await run(root, {
    pattern: 'needle',
    path: 'sample',
    sort_by: 'mtime',
    max_results: 1,
  });
  expect(result).toMatchObject({
    totalMatches: 1,
    limitReached: true,
    truncated: true,
  });
  expect(result.command).toBeUndefined();
  expect(result.files[0].matches).toHaveLength(1);
});

posix(
  'a non-UTF8 candidate switches the entire mtime search back to direct mode',
  async () => {
    const root = temps.createDir();
    const raw = Buffer.concat([
      Buffer.from(`${root}/bad`),
      Buffer.from([0xff]),
    ]);
    writeFileSync(raw, 'needle needle\n');
    const single = await run(root, { pattern: 'needle', sort_by: 'mtime' });
    expect(single).toMatchObject({
      strategy: 'mtime-fallback',
      totalMatches: 1,
    });
    expect(single.files[0].nonUtf8Path).toBe(true);
    expect(single.files[0].absolutePath).toBe(
      `bytes:base64:${raw.toString('base64')}`,
    );
    expect(single.command).toBeDefined();
    expect(single.discoveryCommand).toBeDefined();
    expect(single.error).toBeUndefined();
    expect(single.partialPhase).toBeUndefined();
    expect(single.warnings.join(' ')).toContain(
      'mtime ordering disabled: 1 non-UTF8 path is not safely orderable; returned direct search results instead.',
    );
    const other = temps.createDir();
    writeFileSync(path.join(other, 'good.txt'), 'needle\n');
    const count = await run(root, {
      pattern: 'needle',
      sort_by: 'mtime',
      output_mode: 'count',
      paths: [root, other],
      include: '/*',
    });
    expect(count).toMatchObject({
      strategy: 'mtime-fallback',
      totalFiles: 2,
      totalMatches: 3,
    });
    expect(count.discoveryInvocations?.map((call) => call.cwd)).toEqual([
      root,
      other,
    ]);
    expect(count.invocations?.map((call) => call.cwd)).toEqual([root, other]);
  },
);

test('pre-abort preserves the first cause and mtime discovery metadata', async () => {
  const root = temps.createRepo();
  const split = { paths: ['src', root], include: '/example.ts' };
  const cancelled = await run(root, split, AbortSignal.abort());
  expect(cancelled).toMatchObject({
    cancelled: true,
    truncated: true,
    timedOut: false,
  });
  expect(cancelled.error).toBeUndefined();
  expect(cancelled.command?.at(-1)).toBe(path.join(root, 'src'));
  expect(cancelled.invocations ?? []).toEqual([]);
  const timeout = new AbortController();
  setAbortKind(timeout.signal, 'timeout');
  timeout.abort();
  const result = await run(
    root,
    { ...split, sort_by: 'mtime' },
    timeout.signal,
  );
  expect(result).toMatchObject({
    strategy: 'mtime-hybrid',
    timedOut: true,
    cancelled: false,
    truncated: true,
  });
  expect(result.discoveryCommand).toContain('--files-with-matches');
  expect(result.discoveryCommand?.at(-1)).toBe(path.join(root, 'src'));
  expect(result.discoveryInvocations ?? []).toEqual([]);
  expect(result.command).toBeUndefined();
  const input = inputFor(root, {
    pattern: 'x',
    output_mode: 'files_with_matches',
  });
  expect(
    await executeDirectMode(input, timeout.signal, {
      path: rg,
      backend: 'rg',
      source: 'system-rg',
    }),
  ).toMatchObject({ timedOut: true, cancelled: false, truncated: true });
});

test('global cancellation and timeout never overwrite each other', () => {
  const controller = new AbortController();
  const cancel = createGlobalAbortState(controller.signal, 5000);
  const timeout = createGlobalAbortState(controller.signal, 5000);
  timeout.timeout();
  controller.abort();
  cancel.timeout();
  expect(cancel.getCancelled()).toBe(true);
  expect(cancel.getTimedOut()).toBe(false);
  expect(timeout.getTimedOut()).toBe(true);
  expect(timeout.getCancelled()).toBe(false);
  cancel.cleanup();
  timeout.cleanup();
});
