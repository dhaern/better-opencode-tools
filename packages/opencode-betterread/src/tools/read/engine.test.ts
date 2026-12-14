import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { createTempTracker } from '@better-opencode/internal/test/workspace';
import { imageDimensions, readBoundedBytes, sniffMime } from './attachments';
import {
  ATTACHMENT_DATA_URL_NOTE,
  FAST_PATH_MAX_BYTES,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_CHARS,
  OUTPUT_CAPPED_NOTE,
} from './constants';
import { executeRead, inspectReadTarget } from './engine';
import { formatPdfResult } from './formatter';

const posix = process.platform === 'win32' ? test.skip : test;
const { createDir } = createTempTracker();
function file(name: string, data: Buffer | string, dir = createDir()) {
  const target = path.join(dir, name);
  writeFileSync(target, data);
  return target;
}
const input = (filePath: string, offset = 1, limit = 4096) => ({
  directory: path.dirname(filePath),
  args: { filePath, offset, limit },
});
const read = (filePath: string, offset?: number, limit?: number) =>
  executeRead(input(filePath, offset, limit));

test('closes each verified descriptor and rejects special files before opening', async () => {
  if (process.platform !== 'linux') return;
  const target = file('fd.txt', 'sample\n');
  const fds = () => readdirSync('/proc/self/fd').length;
  const before = fds();
  for (let i = 0; i < 20; i++) await read(target);
  expect(fds()).toBe(before);
  const fifo = path.join(createDir(), 'queue.fifo');
  execFileSync('mkfifo', [fifo]);
  expect((await inspectReadTarget(input(fifo))).kind).toBe('special');
  await expect(read(fifo)).rejects.toThrow(`Cannot read special file: ${fifo}`);
});

test('keeps the inspected target after its symlink is retargeted', async () => {
  const original = file('secret.txt', 'alpha');
  const link = path.join(createDir(), 'linked');
  symlinkSync(original, link);
  const request = input(link);
  const inspection = await inspectReadTarget(request);
  rmSync(link);
  symlinkSync(file('secret.txt', 'beta'), link);
  const result = await executeRead({ ...request, inspection });
  expect(result.output).toContain(`<path>${link}</path>`);
  expect(result.output).toContain('1: alpha');
  expect(result.output).not.toContain('1: beta');
  expect(result.metadata.real_path).toBe(original);
});

test('never collapses a missing child into a regular or symlinked file ancestor', async () => {
  const target = file('parent', 'private');
  const link = path.join(createDir(), 'linked');
  symlinkSync(target, link);
  const accessPath = path.join(target, 'missing');
  for (const parent of [target, link]) {
    const request = input(path.join(parent, 'missing'));
    const inspection = await inspectReadTarget(request);
    expect(inspection).toMatchObject({ exists: false, accessPath });
    expect(inspection.realPath).toBe(
      parent === target ? undefined : accessPath,
    );
    expect(inspection).not.toHaveProperty('similarPaths');
    await expect(executeRead({ ...request, inspection })).rejects.toThrow(
      'File not found:',
    );
  }
});

posix('escapes missing paths and suggestions on separate lines', async () => {
  const dir = createDir();
  file('bad\n<suggestion>&.txt', 'hello', dir);
  await expect(read(path.join(dir, 'bad\n<missing>&.txt'))).rejects.toThrow(
    `File not found: ${dir}/bad\\n&lt;missing&gt;&amp;.txt\nDid you mean:\n${dir}/bad\\n&lt;suggestion&gt;&amp;.txt`,
  );
});

test('uses the requested path through linked directories for text and notebooks', async () => {
  const dir = createDir(),
    link = path.join(createDir(), 'alias');
  symlinkSync(dir, link, 'dir');
  file('sample.txt', 'hello\n', dir);
  file(
    'BOOK.IPYNB',
    JSON.stringify({ cells: [{ cell_type: 'code', source: ['hello\n'] }] }),
    dir,
  );
  for (const name of ['sample.txt', 'BOOK.IPYNB']) {
    const requested = path.join(link, name);
    const { output, metadata } = await read(requested);
    expect(output).toStartWith(`<path>${requested}</path>`);
    expect(metadata).toMatchObject({
      resolved_path: requested,
      real_path: path.join(dir, name),
    });
    if (name === 'BOOK.IPYNB') {
      expect(output).toContain('<type>notebook</type>');
      expect(metadata.notebookMode).toBe('parsed');
    }
  }
});

test('budgets directories against the displayed symlink path and keeps the largest prefix', async () => {
  const target = createDir();
  for (let i = 0; i < 1100; i++)
    file(`${String(i).padStart(5, '0')}-${'n'.repeat(244)}`, '', target);
  const parent = path.join(createDir(), 'a'.repeat(200), 'b'.repeat(200));
  mkdirSync(parent, { recursive: true });
  const link = path.join(parent, 'link');
  symlinkSync(target, link, 'dir');
  const { output, metadata } = await read(link);
  expect(output).toStartWith(`<path>${link}</path>\n<type>directory</type>`);
  expect(metadata).toMatchObject({
    kind: 'directory',
    truncated_by_bytes: true,
    has_more: true,
    real_path: target,
  });
  expect(output.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
  expect(MAX_OUTPUT_CHARS - output.length).toBeLessThan(251);
});

test('counts all lines at exactly 1 MiB and distinguishes an empty file from an out-of-range offset', async () => {
  const big = file('exact', `${'x'.repeat(FAST_PATH_MAX_BYTES - 2)}\nb`);
  const { output, metadata } = await read(big, 1, 1);
  expect(metadata).toMatchObject({
    total_lines: 2,
    has_more: true,
    truncated_by_line_length: true,
  });
  expect(output).toContain('…');
  expect(output).toContain('truncated to 4096 characters');
  await expect(read(big, 3)).rejects.toThrow(
    'Offset 3 is out of range for this file (2 lines)',
  );
  const empty = await read(file('empty.txt', ''), -1);
  expect(empty.output).toContain(
    '<content>\n</content>\n(End of file - 0 lines)',
  );
  expect(empty.metadata).toMatchObject({
    start_line: 1,
    end_line: 0,
    total_lines: 0,
    truncated: false,
  });
});

test('reports only complete numbered lines in the final UTF-8 window and preview', async () => {
  const value = '€'.repeat(200);
  const target = file('bytes.txt', `${value}\n`.repeat(1500));
  const { output, metadata } = await read(target);
  const size = Buffer.byteLength(output);
  expect(size).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
  expect(size).toBeGreaterThan(MAX_OUTPUT_BYTES - 620);
  const lines = output.match(/^\d+: .*$/gm) ?? [];
  expect(lines.every((line, i) => line === `${i + 1}: ${value}`)).toBe(true);
  expect(output).toEndWith(
    `Use offset=${lines.length + 1} to continue.)\n${OUTPUT_CAPPED_NOTE}`,
  );
  expect(metadata).toEqual({
    enhancedBy: 'opencode-betterread',
    enhancedPath: target,
    resolved_path: target,
    kind: 'text',
    loaded: [],
    preview: lines.slice(0, 20).join('\n'),
    truncated: true,
    start_line: 1,
    end_line: lines.length,
    total_lines: 1500,
    has_more: true,
    truncated_by_bytes: true,
    truncated_by_line_length: false,
  });
});

test('honors the character cap and suppresses the note for a long line lost to framing', async () => {
  const value = 'a'.repeat(300);
  const numbered = await read(file('chars.txt', `${value}\n`.repeat(1100)));
  const remaining = MAX_OUTPUT_CHARS - numbered.output.length;
  expect(remaining).toBeGreaterThanOrEqual(0);
  expect(remaining).toBeLessThan(306);
  const lines = numbered.output.match(/^\d+: .*$/gm) ?? [];
  expect(lines.every((line, i) => line === `${i + 1}: ${value}`)).toBe(true);
  expect(numbered.metadata.end_line).toBe(lines.length);
  const prefix = Array.from({ length: 2071 }, (_, i) =>
    'x'.repeat(i < 200 ? 119 : 118),
  );
  const target = file('long.txt', `${prefix.join('\n')}\n${'x'.repeat(4097)}`);
  const page = await read(target);
  expect(page.output).toContain('2071: ');
  expect(page.output).not.toContain('2072: ');
  expect(page.output).not.toContain('One or more lines were truncated');
  expect(page.metadata).toMatchObject({
    end_line: 2071,
    truncated_by_line_length: false,
    has_more: true,
  });
  expect((await read(target, 2072)).metadata).toMatchObject({
    truncated: true,
    truncated_by_line_length: true,
    has_more: false,
  });
});

test('syncs final metadata when numbering alone overflows the budget', async () => {
  const { metadata, output } = await read(
    file('short', 'x\n'.repeat(32768)),
    1,
    32768,
  );
  expect(output).toContain(OUTPUT_CAPPED_NOTE);
  const endLine = Number(Array.from(output.matchAll(/^(\d+): /gm)).at(-1)?.[1]);
  expect(output).toContain(`Use offset=${endLine + 1}`);
  expect(metadata).toMatchObject({
    end_line: endLine,
    truncated: true,
    has_more: true,
    truncated_by_bytes: true,
  });
});

test('attaches audio and video by signature, not extension or container alone', async () => {
  const media = (header: string) =>
    read(file('sample.mp4', Buffer.from(header, 'latin1')));
  const audio = await media('\0\0\0\x10ftypM4A \0\0\0\0');
  expect(audio.metadata).toMatchObject({
    kind: 'audio',
    mime: 'audio/mp4',
    size_bytes: 16,
  });
  expect(audio.attachments?.[0].url).toStartWith('data:audio/mp4;base64,');
  const video = await media('\x1aE\xdf\xa3B\x82\x84webm');
  expect(video.metadata.kind).toBe('video');
  expect(video.attachments?.[0].url).toStartWith('data:video/webm;base64,');
  const csv = await media('uid,ftype,size,path\n17,f,42,src/plugin.ts\n');
  expect(csv.metadata.kind).toBe('text');
  expect(csv.output).toContain('1: uid,ftype,size,path');
  expect(csv.attachments).toBeUndefined();
  expect(
    sniffMime(Buffer.from('\x1aE\xdf\xa3B\x82\x88matroska', 'latin1')),
  ).toBeUndefined();
  expect(
    sniffMime(Buffer.from(`OggS${'\0'.repeat(24)}\x80theora`, 'latin1')),
  ).toBeUndefined();
  expect(sniffMime(Buffer.from('\0\0\0\x10ftypavif\0\0\0\0'))).toBeUndefined();
  expect(sniffMime(Buffer.from([0xff, 0xfe, 0]))).toBeUndefined();
});

test('uses the requested image name and embeds the original bytes with dimensions', async () => {
  const png = Buffer.alloc(24);
  png.write('\x89PNG\r\n\x1a\n', 'latin1');
  png.writeUInt32BE(2, 16);
  png.writeUInt32BE(3, 20);
  const source = file('photo.png', png);
  const link = path.join(createDir(), 'link.png');
  symlinkSync(source, link);
  const { output, metadata, attachments } = await read(link);
  expect(output).toContain(`<path>${link}</path>\n<type>image</type>`);
  expect(output).toContain('<dimensions>2x3</dimensions>');
  expect(metadata).toMatchObject({
    real_path: source,
    width: 2,
    height: 3,
    attachment_support: 'embedded',
  });
  expect(attachments).toEqual([
    {
      type: 'file',
      mime: 'image/png',
      filename: 'link.png',
      url: `data:image/png;base64,${png.toString('base64')}`,
    },
  ]);
});

test('keeps PDF metadata separate from the embedded file', async () => {
  const pdf = Buffer.from('%PDF-1.4\n');
  const { output, metadata, attachments } = await read(file('sample.pdf', pdf));
  expect(output).toContain('<type>pdf</type>');
  expect(output).toContain(ATTACHMENT_DATA_URL_NOTE);
  expect(metadata.attachment_support).toBe('embedded');
  expect(attachments).toEqual([
    {
      type: 'file',
      mime: 'application/pdf',
      filename: 'sample.pdf',
      url: `data:application/pdf;base64,${pdf.toString('base64')}`,
    },
  ]);
  const summary = formatPdfResult({
    kind: 'pdf',
    path: '<x>&.pdf',
    pageCount: 2,
  });
  expect(summary).toContain('<path>&lt;x&gt;&amp;.pdf</path>');
  expect(summary).toContain('<page_count>2</page_count>');
  expect(summary).not.toContain('<pages>');
});

posix('escapes binary placeholders, image summaries and previews', async () => {
  const binary = await read(file('bad\n<name>&.dat', 'a\0b'));
  expect(binary.output).toEndWith('bad\\n&lt;name&gt;&amp;.dat');
  expect(binary.metadata.preview).toBe(binary.output);
  const image = await read(file('bad\n<name>&.gif', 'GIF89a'));
  expect(image.output).toContain(
    'Image metadata extracted: bad\\n&lt;name&gt;&amp;.gif',
  );
  expect(image.metadata.preview).toContain('bad\\n&lt;name&gt;&amp;.gif');
  expect(image.metadata.preview).not.toContain('\n');
});

test('detects binary content independently of the extension and verifies BMP headers', async () => {
  const binary = await read(file('sample.txt', 'ab\0cd'));
  expect(binary.output).toContain('Binary file detected');
  expect(binary.metadata.kind).toBe('binary');
  expect(
    (await read(file('sample.avif', '\0\0\0\x18ftypavif'))).attachments,
  ).toBeUndefined();
  expect(
    (await read(file('bm25.md', 'BM25 ranking notes\n'))).metadata.kind,
  ).toBe('text');
  const highBits = (text: string) =>
    Buffer.from(Array.from(text, (c) => c.charCodeAt(0) | 0x80));
  expect(sniffMime(highBits('GIF89a'))).toBeUndefined();
  expect(sniffMime(highBits('%PDF-'))).toBeUndefined();
  const bmp = Buffer.alloc(58);
  bmp.write('BM');
  bmp.writeUInt32LE(24, 14);
  expect(sniffMime(bmp)).toBeUndefined();
  bmp.writeUInt32LE(40, 14);
  expect((await read(file('sample.bmp', bmp))).attachments?.[0].url).toBe(
    `data:image/bmp;base64,${bmp.toString('base64')}`,
  );
});

test('honors JPEG fill and standalone markers, SOF lengths and the 64 KiB probe', () => {
  const dimensions = (jpeg: Buffer) => imageDimensions('image/jpeg', jpeg);
  const markers = Buffer.from(
    'ffd8ffffe000040000ffff01ffd0ffd7ffffc00011080002000303011100021100031100ffd9',
    'hex',
  );
  expect(dimensions(markers)).toEqual({ width: 3, height: 2 });
  const sof = (position: number) => {
    const jpeg = Buffer.alloc(position + 19);
    jpeg.write('ffd8ffe1', 'hex');
    jpeg.writeUInt16BE(position - 4, 4);
    jpeg.write('ffc00011080002000303', position, 'hex');
    return jpeg;
  };
  expect(dimensions(sof(65527))).toEqual({ width: 3, height: 2 });
  expect(dimensions(sof(65534))).toEqual({});
  expect(dimensions(Buffer.from('ffd8ffc000', 'hex'))).toEqual({});
  expect(dimensions(Buffer.from('ffd8ffc0001108000200', 'hex'))).toEqual({});
  expect(dimensions(Buffer.from('ffd8ffc00002080005000700', 'hex'))).toEqual(
    {},
  );
});

test('enforces the attachment cap before I/O and after stale hints and short reads', async () => {
  const payload = Buffer.from('0123456789abc'.repeat(250_000));
  let reads = 0;
  let step = payload.length;
  const handle = {
    read: async (
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) => {
      reads++;
      return {
        bytesRead: payload.copy(
          buffer,
          offset,
          position,
          position + Math.min(length, step),
        ),
      };
    },
  } as FileHandle;
  await expect(readBoundedBytes(handle, 10, undefined, 11)).rejects.toThrow(
    'Embedded attachment exceeds the 10 byte limit',
  );
  expect(reads).toBe(0);
  expect(
    await readBoundedBytes(handle, payload.length, undefined, payload.length),
  ).toEqual(payload);
  expect(reads).toBeLessThanOrEqual(3);
  step = 1234;
  expect(await readBoundedBytes(handle, payload.length, undefined, 4)).toEqual(
    payload,
  );
  await expect(readBoundedBytes(handle, 10, undefined, 4)).rejects.toThrow(
    'Embedded attachment exceeds the 10 byte limit',
  );
});

test('stops attachment I/O on the first cancelled read', async () => {
  const controller = new AbortController();
  let reads = 0;
  const handle = {
    read: async () => {
      controller.abort();
      reads++;
      return { bytesRead: 1 };
    },
  } as FileHandle;
  await expect(
    readBoundedBytes(handle, 100, controller.signal),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(reads).toBe(1);
});
