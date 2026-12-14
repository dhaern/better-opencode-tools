import { expect, test } from 'bun:test';
import path from 'node:path';
import { decodeRgPayload } from './json-stream';
import {
  buildPathFromBytes,
  resolveAbsolutePath,
  sanitizeTitle,
} from './path-utils';

test.skipIf(process.platform !== 'win32')(
  'normalizes mixed separators in absolute paths',
  () => {
    const cwd = process.cwd();
    expect(resolveAbsolutePath(`${cwd}\\src/example.ts`, cwd)).toBe(
      path.join(cwd, 'src', 'example.ts'),
    );
  },
);

// Latin-1 keeps the literal 0x80 byte in each otherwise ASCII fixture.
const bytes = (text: string) => Buffer.from(text, 'latin1');
function checkPath(
  cwd: string,
  raw: string,
  absolute: string,
  display = absolute,
) {
  const info = buildPathFromBytes(bytes(raw), cwd);
  const id = `bytes:base64:${bytes(absolute).toString('base64')}`;
  expect(info.nonUtf8Path).toBe(true);
  expect(info.replayPath).toBeUndefined();
  expect(info.pathKey).toBe(id);
  expect(info.absolutePath).toBe(id);
  expect(info.displayPath).toBe(`${display.replace('\x80', '\\x80')} [${id}]`);
}

test('does not shorten unrelated byte paths or treat POSIX backslashes as separators', () => {
  const cwd = '/tmp/repo';
  const sibling = '/tmp/repository/fo\x80';
  const lookalike = '/tmp/repo\\evil\x80';
  checkPath(cwd, sibling, sibling);
  checkPath(cwd, lookalike, lookalike);
  checkPath(cwd, '\\fo\x80', '/tmp/repo/\\fo\x80', '\\fo\x80');
  checkPath(cwd, 'src\\foo\x80', '/tmp/repo/src\\foo\x80', 'src\\foo\x80');
});

test('preserves raw file identity across trailing separators and relative displays', () => {
  const posix = 'src/fo\x80';
  const win = 'src\\fo\x80';
  checkPath('/tmp/repo', posix, `/tmp/repo/${posix}`, posix);
  checkPath('/tmp/repo/', posix, `/tmp/repo/${posix}`, posix);
  checkPath('C:\\repo', win, `C:\\repo\\${win}`, win);
  checkPath('C:\\repo\\', win, `C:\\repo\\${win}`, win);
  const absolute = 'C:\\repo\\bad_\x80.txt';
  checkPath('C:\\repo', absolute, absolute, 'bad_\x80.txt');
});

test('keeps absolute displays for POSIX, drive and UNC roots', () => {
  checkPath('/', '/tmp/bad\x80', '/tmp/bad\x80');
  checkPath('/', 'src/fo\x80', '/src/fo\x80');
  checkPath('C:\\', 'src\\fo\x80', 'C:\\src\\fo\x80');
  const unc = '\\\\srv\\share\\';
  checkPath(unc, `${unc}bad\x80`, `${unc}bad\x80`);
  checkPath(unc, 'src\\fo\x80', `${unc}src\\fo\x80`);
});

test('distinguishes non-UTF8 payloads from literal escapes and preserves whitespace', () => {
  const literal = decodeRgPayload({ text: 'bad\\x80.txt' });
  const nonUtf8 = decodeRgPayload({
    bytes: bytes('bad\x80.txt').toString('base64'),
  });
  expect(literal).toBe('bad\\x80.txt');
  expect(nonUtf8).toStartWith(`${literal} [bytes:base64:`);
  expect(
    decodeRgPayload({ bytes: bytes('fo\x80\n\t').toString('base64') }),
  ).toBe('fo\\x80\n\t [bytes:base64:Zm+ACgk=]');
});

test('sanitizeTitle escapes control characters without mangling normal backslashes', () => {
  expect(sanitizeTitle('foo\u001b[31mbar')).toContain('\\x1b[31m');
  expect(sanitizeTitle('C:\\repo\\file.ts')).toBe('C:\\repo\\file.ts');
});
