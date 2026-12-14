import { afterEach, expect, jest, spyOn, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createTempTracker } from '@better-opencode/internal/test/workspace';
import { PDF_COMMAND_TIMEOUT_MS } from './constants';
import { readPdf, runCommand } from './pdf-reader';

const posix = process.platform === 'win32' ? test.skip : test;
const { createDir } = createTempTracker();
const originalPath = process.env.PATH;
const hang = 'new MessageChannel().port1.on("message", () => {})';
afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  jest.useRealTimers();
});

function pdfinfo(script?: string) {
  const dir = createDir();
  const file = path.join(dir, 'sample.pdf');
  writeFileSync(file, '%PDF-1.4\n');
  process.env.PATH = dir;
  if (script)
    writeFileSync(path.join(dir, 'pdfinfo'), `#!/usr/bin/env node\n${script}`, {
      mode: 0o755,
    });
  if (script) process.env.PATH += path.delimiter + originalPath;
  return file;
}

posix(
  'keeps page count despite excess stdout and ignores stderr on failure',
  async () => {
    const file = pdfinfo(`
    if(process.argv[2]){
      process.stdout.write('Pages: 7\\n'+'x'.repeat(512*1024));
    } else {
      process.stderr.write('y'.repeat(512*1024));
      process.exitCode=1;
    }`);
    expect((await readPdf(file)).pageCount).toBe(7);
    await expect(runCommand('pdfinfo', [])).rejects.toThrow(/^pdfinfo failed$/);
  },
);

test('releases the timeout and still returns PDF metadata without pdfinfo', async () => {
  const file = pdfinfo();
  const clear = spyOn(globalThis, 'clearTimeout');
  expect(await readPdf(file)).toEqual({
    kind: 'pdf',
    path: file,
    pageCount: undefined,
  });
  expect(clear).toHaveBeenCalled();
});

posix('kills hung pdfinfo only at the deadline', async () => {
  const file = pdfinfo(hang);
  jest.useFakeTimers();
  const outcome = runCommand('pdfinfo', [file]).catch(
    (error: Error) => error.message,
  );
  jest.advanceTimersByTime(PDF_COMMAND_TIMEOUT_MS - 1);
  expect(await Promise.race([outcome, Promise.resolve('pending')])).toBe(
    'pending',
  );
  jest.advanceTimersByTime(1);
  expect(await outcome).toBe('pdfinfo timed out');
});

test('rethrows cancellation rather than hiding it as a missing page count', async () => {
  const controller = new AbortController();
  const pending = readPdf(
    pdfinfo(process.platform === 'win32' ? undefined : hang),
    controller.signal,
  );
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
});
