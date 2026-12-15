import { expect, jest, spyOn, test } from 'bun:test';
import { once } from 'node:events';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import * as cliProbe from './cli-probe';
import { executeDirectMode } from './direct';
import { executeGrepFallback } from './fallback';
import { buildGrepCommand } from './fallback-command';
import { parseContentLine } from './fallback-content';
import { translatePatternToEre } from './fallback-ere';
import {
  createTempTracker,
  testGnuGrep as gnu,
  hasGnuGrep,
  inputFor,
} from './test-helpers';
import type { GrepToolInput } from './types';

const temps = createTempTracker();
const posix = process.platform === 'win32' ? test.skip : test;
const posixGnu = process.platform === 'win32' || !hasGnuGrep ? test.skip : test;

function search(
  root: string,
  options: Partial<GrepToolInput> = {},
  binary = 'grep',
  signal = new AbortController().signal,
  script?: string,
) {
  const input = inputFor(root, options);
  const built = buildGrepCommand(input, binary);
  if (script) built.command = [binary, '-e', script];
  return executeGrepFallback(
    input,
    signal,
    { path: binary, backend: 'grep', source: 'system-gnu-grep' },
    built,
  );
}

function wrapper(body: string, probe = '') {
  const file = path.join(temps.createDir(), 'grep');
  writeFileSync(
    file,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  ${probe}
  echo 'grep (GNU grep) 3.11'
  exit 0
fi
${body}
`,
    { mode: 0o755 },
  );
  return file;
}

test('old GNU binary notices can be interleaved with text on stdout', async () => {
  const root = temps.createDir();
  const first = path.join(root, 'first.txt');
  const second = path.join(root, 'second.txt');
  const notice = 'Binary file binary.dat matches';
  spyOn(cliProbe, 'ensureGnuGrep').mockResolvedValue(undefined);
  const emit = (output: string) =>
    search(
      root,
      {},
      process.execPath,
      undefined,
      `process.stdout.write(${JSON.stringify(output)})`,
    );
  const mixed = await emit(
    `${first}\x001:needle\n${notice}\n${second}\x002:needle\n`,
  );
  expect(mixed.files.map((file) => file.absolutePath)).toEqual([first, second]);
  expect(mixed.totalMatches).toBe(2);
  expect(mixed.truncated).toBe(true);
  expect(mixed.warnings).toContain(notice);
  const only = await emit(`${notice}\n`);
  expect(only.totalMatches).toBe(0);
  expect(only.truncated).toBe(true);
  expect(only.error).toContain('binary files');
  expect(only.warnings).toContain(notice);
});

posix(
  'forces a UTF-8 locale, clears LANGUAGE and accepts an empty exit 1',
  async () => {
    const root = temps.createDir();
    const marker = path.join(root, 'locale');
    const executable = wrapper(
      `printf '%s|%s' "$LC_ALL" "\${LANGUAGE-<unset>}" > "${marker}"\nexit 1`,
    );
    const { LC_ALL, LANGUAGE } = process.env;
    try {
      process.env.LC_ALL = 'C';
      process.env.LANGUAGE = 'es';
      const result = await search(root, {}, executable);
      expect(result.error).toBeUndefined();
      expect(result.totalMatches).toBe(0);
      expect(readFileSync(marker, 'utf8')).toBe('C.UTF-8|');
    } finally {
      if (LC_ALL === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = LC_ALL;
      if (LANGUAGE === undefined) delete process.env.LANGUAGE;
      else process.env.LANGUAGE = LANGUAGE;
    }
  },
);

posix(
  'distinguishes stderr, partial records, binary and malformed output',
  async () => {
    const root = temps.createDir();
    const run = (script: string) => search(root, {}, wrapper(script));
    expect((await run('echo "permission denied" >&2; exit 1')).error).toContain(
      'permission denied',
    );
    const partial = await run(
      `printf 'file\\0002:needle\\n'; echo 'partial failure' >&2; exit 2`,
    );
    expect(partial.totalMatches).toBe(1);
    expect(partial.error).toContain('partial failure');
    const binary = await run(
      `echo 'grep: /usr/bin/grep: binary file matches' >&2`,
    );
    expect(binary.error).toContain('binary files');
    expect(binary.truncated).toBe(true);
    expect(binary.totalMatches).toBe(0);
    const invalid = await run(`printf 'file\\000not-a-record\\n'`);
    expect(invalid.error).toBe('GNU grep fallback produced unparsable output.');
    expect(invalid.warnings.join(' ')).toContain('skipped 1');
    expect(invalid.totalMatches).toBe(0);
  },
);

posix('never retries a transient search error', async () => {
  const root = temps.createDir();
  const log = path.join(root, 'searches');
  const binary = wrapper(
    `echo search >> "${log}"; echo 'resource temporarily unavailable' >&2; exit 2`,
  );
  const result = await search(root, {}, binary);
  expect(result.error).toContain('resource temporarily unavailable');
  expect(readFileSync(log, 'utf8')).toBe('search\n');
});

posixGnu('re-probes after a transient validation error', async () => {
  const root = temps.createRepo();
  const marker = path.join(root, 'validated');
  const binary = wrapper(
    'exec grep "$@"',
    `if [ ! -f "${marker}" ]; then
    : > "${marker}"
    echo 'resource temporarily unavailable' >&2
    exit 1
  fi`,
  );
  const run = () =>
    search(
      root,
      { pattern: 'createTool', output_mode: 'files_with_matches' },
      binary,
    );
  expect((await run()).error).toContain('resource temporarily unavailable');
  const result = await run();
  expect(result.error).toBeUndefined();
  expect(result.files[0].absolutePath).toBe(
    path.join(root, 'src', 'example.ts'),
  );
});

posix.each(['cancel', 'timeout'] as const)(
  '%s retains a partial GNU match',
  async (cause) => {
    const root = temps.createDir();
    const watcher = watch(root);
    const ready = once(watcher, 'change');
    const controller = new AbortController();
    spyOn(cliProbe, 'ensureGnuGrep').mockResolvedValue(undefined);
    const kill = spyOn(process, 'kill');
    // The creation event can arrive before the marker's contents are written.
    const script = `process.stdout.write('sample\\x002:needle\\n', () => require('fs').mkdirSync(String(process.pid)));setInterval(()=>{},1000)`;
    jest.useFakeTimers();
    try {
      const pending = search(
        root,
        { timeout_ms: 1000 },
        process.execPath,
        controller.signal,
        script,
      );
      await ready;
      if (cause === 'timeout') jest.advanceTimersByTime(1000);
      else controller.abort();
      const result = await pending;
      expect(kill).toHaveBeenCalledWith(
        -Number(readdirSync(root)[0]),
        'SIGTERM',
      );
      expect(result.totalMatches).toBe(1);
      expect(result.files[0].matches[0].lineText).toBe('needle');
      expect(result.cancelled).toBe(cause === 'cancel');
      expect(result.timedOut).toBe(cause === 'timeout');
      expect(result.truncated).toBe(true);
    } finally {
      controller.abort();
      watcher.close();
      jest.useRealTimers();
    }
  },
);

gnu(
  'a NUL pattern fails without losing the GNU command and warnings',
  async () => {
    const result = await search(temps.createRepo(), {
      pattern: 'needle\0tail',
      fixed_strings: true,
    });
    expect(result.backend).toBe('grep');
    expect(result.error).toContain('null bytes');
    expect(result.command?.[0]).toBe('grep');
    expect(result.warnings.join(' ')).toContain(
      'does not apply ripgrep ignore rules',
    );
  },
);

test('parses CRLF and bounds the raw record before display normalization', () => {
  const parse = (text: string) =>
    parseContentLine(Buffer.from('file'), Buffer.from(`12:${text}`), false);
  expect(parse('foo\r')).toMatchObject({
    lineNumber: 12,
    text: 'foo',
    isMatch: true,
  });
  expect(parse('x'.repeat(10000))?.text.length).toBe(4004);
});

gnu('Unicode separators and interior CR agree with rg', async () => {
  const root = temps.createDir();
  writeFileSync(
    path.join(root, 'separators.txt'),
    'needle\u2028a\nneedle\u2029b\nneedle\rmid\n',
  );
  const fallback = await search(root);
  const direct = await executeDirectMode(
    inputFor(root),
    new AbortController().signal,
    { path: 'rg', backend: 'rg', source: 'system-rg' },
  );
  const lines = (result: typeof direct) =>
    result.files[0].matches.map((match) => match.lineText);
  expect(lines(fallback)).toEqual([
    'needle\u2028a',
    'needle\u2029b',
    'needle\nmid',
  ]);
  expect(lines(fallback)).toEqual(lines(direct));
  expect(fallback.warnings.join(' ')).not.toContain('skipped');
});

gnu(
  'CRLF context groups preserve text and exclude separators from paths',
  async () => {
    const root = temps.createDir();
    const paths = ['b.txt', 'a.txt'];
    for (const name of paths)
      writeFileSync(path.join(root, name), 'before\r\nneedle\r\nafter\r\n');
    const result = await search(root, { paths, context: 1 });
    expect(result.files.map((file) => file.file)).toEqual(['a.txt', 'b.txt']);
    expect(result.totalMatches).toBe(2);
    for (const file of result.files)
      expect(file.matches[0]).toMatchObject({
        lineNumber: 2,
        lineText: 'needle',
        before: [{ lineNumber: 1, text: 'before' }],
        after: [{ lineNumber: 3, text: 'after' }],
      });
    expect(result.warnings.join(' ')).not.toContain('unparsable');
    const eof = await search(root, {
      path: paths[0],
      sort_by: 'none',
      context: 2,
      max_results: 1,
    });
    expect(eof).toMatchObject({
      totalMatches: 1,
      limitReached: true,
      truncated: true,
    });
    expect(eof.files[0].matches[0].after).toEqual([
      { lineNumber: 3, text: 'after' },
    ]);
  },
);

gnu(
  'hidden files and explicit .git targets follow different rules',
  async () => {
    const root = temps.createRepo();
    writeFileSync(path.join(root, '.hidden'), 'createTool\n');
    for (const dir of ['.git', path.join('site.git', '.git')]) {
      mkdirSync(path.join(root, dir), { recursive: true });
      writeFileSync(path.join(root, dir, 'marker.txt'), 'createTool\n');
    }
    const files = async (hidden: boolean, ...paths: string[]) =>
      (
        await search(root, {
          pattern: 'createTool',
          output_mode: 'files_with_matches',
          paths,
          hidden,
          sort_by: 'path',
        })
      ).files.map((file) => file.file);
    expect(await files(false)).toEqual([path.join('src', 'example.ts')]);
    expect(await files(true)).toEqual([
      '.hidden',
      path.join('src', 'example.ts'),
    ]);
    expect(await files(true, '.git')).toEqual([
      path.join('.git', 'marker.txt'),
    ]);
    expect(await files(true, 'site.git', '.git/marker.txt')).toEqual([
      path.join('.git', 'marker.txt'),
    ]);
  },
);

posixGnu(
  'NUL framing preserves colons, newlines, non-UTF8 names and followed links',
  async () => {
    const root = temps.createDir();
    const name = 'odd\nname:1:b.txt';
    writeFileSync(path.join(root, name), 'needle\n');
    const raw = Buffer.concat([
      Buffer.from(`${root}/bad`),
      Buffer.from([0xff]),
    ]);
    writeFileSync(raw, 'needle\n');
    const external = path.join(temps.createDir(), 'outside');
    writeFileSync(external, 'café needle\n');
    symlinkSync(external, path.join(root, 'link'));
    const result = await search(root, { follow_symlinks: true });
    expect(result.files.find((f) => f.nonUtf8Path)).toMatchObject({
      file: expect.stringContaining('bytes:base64:'),
      matches: [expect.objectContaining({ lineText: 'needle' })],
    });
    expect(result.files.find((f) => f.file === name)?.matches[0].lineText).toBe(
      'needle',
    );
    expect(
      result.files.find((f) => f.file === 'link')?.matches[0].lineText,
    ).toBe('café needle');
    const files = await search(root, { output_mode: 'files_with_matches' });
    expect(files.files.map((f) => f.file)).toContain(name);
    expect(files.files.map((f) => f.file)).not.toContain('odd');
  },
);

gnu(
  'inverted counts omit zeroes and report selected lines, not occurrences',
  async () => {
    const root = temps.createDir();
    writeFileSync(path.join(root, 'sample'), 'needle\nbar\nbaz\n');
    writeFileSync(path.join(root, 'zero'), 'needle\n');
    const result = await search(root, {
      output_mode: 'count',
      invert_match: true,
      sort_by: 'mtime',
      fixed_strings: true,
    });
    expect(result.files).toMatchObject([{ file: 'sample', matchCount: 2 }]);
    expect(result.totalMatches).toBe(2);
    expect(result.command).toEqual(
      expect.arrayContaining(['grep', '-H', '-c', '-v']),
    );
    expect(result.command).not.toContain('-o');
    expect(result.command).not.toContain('-b');
    expect(result.warnings.join(' ')).toContain(
      'count mode reports matching lines per file',
    );
    expect(result.warnings.join(' ')).toContain('ignores sort_by=mtime');
  },
);

gnu('expands basename braces and passes alternation through ERE', async () => {
  const root = temps.createDir();
  writeFileSync(path.join(root, 'a.ts'), 'alpha\nbeta\ngamma\n');
  writeFileSync(path.join(root, 'a.md'), 'alpha\n');
  const result = await search(root, {
    pattern: 'alpha|gamma',
    include: '*.{ts,tsx}',
  });
  expect(result.error).toBeUndefined();
  expect(result.totalMatches).toBe(2);
  expect(result.command).toEqual(
    expect.arrayContaining(['-E', '--include', '*.ts', '*.tsx']),
  );
});

test('warns instead of pretending to honor path globs', () => {
  const built = buildGrepCommand(
    inputFor(temps.createDir(), {
      globs: ['src/**/*.ts'],
      exclude_globs: ['dist/**'],
    }),
  );
  expect(built.warnings.join(' ')).toContain(
    'ignores path-aware glob patterns',
  );
  expect(built.command).not.toContain('src/**/*.ts');
  expect(built.command).not.toContain('dist/**');
});

gnu(
  'sorted top-K admits a later better path and preserves byte order',
  async () => {
    const root = temps.createDir();
    const paths = ['package.json', 'README.md', 'LICENSE'];
    for (const file of paths) writeFileSync(path.join(root, file), 'needle\n');
    const run = (max_results: number) =>
      search(root, {
        paths,
        output_mode: 'files_with_matches',
        sort_by: 'path',
        max_results,
      });
    const all = await run(3);
    expect(all.files.map((file) => file.file)).toEqual([
      'LICENSE',
      'README.md',
      'package.json',
    ]);
    const two = await run(2);
    expect(two.files).toEqual(all.files.slice(0, 2));
    expect(two.limitReached).toBe(true);
  },
);

gnu(
  'content eviction refunds the displaced match and its context even with overlapping roots',
  async () => {
    const root = temps.createDir();
    mkdirSync(path.join(root, 'client'));
    const better = path.join('client', 'README.md'),
      worse = 'package.json';
    writeFileSync(path.join(root, better), 'needle\n');
    const run = (paths: string[], context: number) =>
      search(root, { paths, sort_by: 'path', max_results: 2, context });
    writeFileSync(
      path.join(root, worse),
      'needle\nplain\nneedle\nplain\nplain\n',
    );
    const displaced = await run([worse, better], 2);
    const ordered = await run(['client', better, worse], 2);
    expect(displaced.files).toEqual(ordered.files);
    expect(displaced.files.map((file) => [file.file, file.matchCount])).toEqual(
      [
        [better, 1],
        [worse, 1],
      ],
    );
    expect(displaced.files[1].matches[0].after).toHaveLength(2);
    expect(displaced.totalMatches).toBe(2);
    expect(displaced.limitReached).toBe(ordered.limitReached);
    expect(displaced.truncated).toBe(ordered.truncated);
    writeFileSync(path.join(root, worse), 'needle\nneedle\n');
    const plain = await run([worse, better], 0);
    const reverse = await run([better, worse, 'client'], 0);
    expect(plain.files).toEqual(reverse.files);
    expect(plain.files[0].file).toBe(better);
    expect(plain.files[0].matches).toHaveLength(1);
    expect(plain).toMatchObject({
      totalMatches: 2,
      limitReached: true,
      truncated: true,
    });
    expect(reverse).toMatchObject({
      totalMatches: 2,
      limitReached: true,
      truncated: true,
    });
  },
);

gnu(
  'keeps an adjacent match as context after the budget is exhausted',
  async () => {
    const root = temps.createDir();
    writeFileSync(path.join(root, 'adjacent'), 'import a\nimport b\nplain\n');
    const result = await search(root, {
      pattern: '^import',
      after_context: 1,
      sort_by: 'path',
      max_results: 1,
    });
    expect(result.files[0].matches).toHaveLength(1);
    expect(result.files[0].matches[0].after).toEqual([
      { lineNumber: 2, text: 'import b' },
    ]);
  },
);

test('rejects regexes without an equivalent ERE rather than approximating them', async () => {
  const root = temps.createDir();
  expect((await search(root, { pattern: '\\d+\\.\\d+' })).error).toContain(
    'escape sequence \\d',
  );
  expect((await search(root, { pattern: 'foo(?=bar)' })).error).toContain(
    'Cannot reproduce this regex',
  );
  for (const pattern of [
    '[a&&b]',
    '[a~~a]',
    '[[a]]',
    '[[:alpha:]]',
    '[\\]]',
    'version\\nAUDIT_ABSENT',
    'version\nAUDIT_ABSENT',
    'a\\>',
  ]) {
    const result = await search(root, { pattern });
    expect(result.error).toBeDefined();
    expect(result.totalMatches).toBe(0);
  }
  for (const pattern of [
    '[a-z]',
    '[0-9_]',
    '^import|^# ',
    'foo.*bar',
    'a{2,}',
    '\\t',
    '\\.',
  ])
    expect(translatePatternToEre(pattern).error).toBeUndefined();
});

test('does not silently change word, case or fixed-string semantics', () => {
  const root = temps.createDir();
  const reject = (
    options: Partial<GrepToolInput>,
    message: string,
    flag: string,
  ) => {
    const built = buildGrepCommand(inputFor(root, options));
    expect(built.patternError).toContain(message);
    expect(built.command).not.toContain(flag);
  };
  reject({ word_regexp: true }, 'word_regexp', '-w');
  reject({ case_sensitive: false }, 'case-insensitive', '-i');
  reject({ smart_case: true }, 'case-insensitive', '-i');
  reject(
    { pattern: 'GNU\nAUDIT_ABSENT', fixed_strings: true },
    'line breaks',
    '-F',
  );
});

gnu(
  'binary matches truncate mixed text results without losing the text',
  async () => {
    const root = temps.createDir();
    writeFileSync(path.join(root, 'text'), 'needle\n');
    writeFileSync(path.join(root, 'binary'), 'needle\0binary');
    const result = await search(root, {
      paths: ['text', 'binary'],
      fixed_strings: true,
    });
    expect(result).toMatchObject({
      totalMatches: 1,
      totalFiles: 1,
      truncated: true,
      limitReached: false,
    });
    expect(result.error).toBeUndefined();
    expect(result.warnings.join(' ')).toMatch(/binary file.*matches/i);
  },
);
