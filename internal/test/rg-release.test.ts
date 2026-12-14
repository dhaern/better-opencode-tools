import { describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, WriteStream } from 'node:fs';
import { join } from 'node:path';
import { downloadArchive, findBinaryRecursive } from '../src/rg/archive';
import { platformCandidates } from '../src/rg/release';
import { createTempTracker } from './workspace';

describe('ripgrep release and archive', () => {
  const temps = createTempTracker();

  test('selects platform archives and probes libc only for supported Linux CPUs', async () => {
    const noProbe = async () => {
      throw new Error('Unexpected libc probe');
    };
    expect(
      await platformCandidates(noProbe, undefined, 'linux', 'mips64'),
    ).toEqual([]);
    expect(
      await platformCandidates(noProbe, undefined, 'darwin', 'arm64'),
    ).toEqual([{ target: 'aarch64-apple-darwin', extension: 'tar.gz' }]);
    expect(
      await platformCandidates(noProbe, undefined, 'win32', 'x64'),
    ).toEqual([{ target: 'x86_64-pc-windows-msvc', extension: 'zip' }]);
    const linux = async (arch: string, libc: 'gnu' | 'musl') =>
      (
        await platformCandidates(async () => libc, undefined, 'linux', arch)
      ).map((entry) => entry.target);
    expect(await linux('arm64', 'gnu')).toEqual([
      'aarch64-unknown-linux-gnu',
      'aarch64-unknown-linux-musl',
    ]);
    expect(await linux('x64', 'musl')).toEqual([
      'x86_64-unknown-linux-musl',
      'x86_64-unknown-linux-gnu',
    ]);
  });

  test('distinguishes an unrelated too-many-files error from the entry limit', async () => {
    const unavailable = (async () => {
      throw new Error('EMFILE: too many open files, scandir');
    }) as typeof import('node:fs/promises').readdir;
    await expect(
      findBinaryRecursive('/not-read', 'rg', undefined, undefined, unavailable),
    ).resolves.toBeNull();
    const oneEntry = (async () => [
      { name: 'anything', isFile: () => true },
    ]) as unknown as typeof import('node:fs/promises').readdir;
    await expect(
      findBinaryRecursive('/not-read', 'rg', undefined, 0, oneEntry),
    ).rejects.toThrow('ripgrep archive contains too many extracted entries.');
  });

  test('bounds a live archive stream before EOF and deletes partial output', async () => {
    const dir = temps.createDir();
    const file = join(dir, 'incomplete.tar.gz');
    const maxBytes = 1024;
    const chunk = new Uint8Array(400);
    const firstWrite = Promise.withResolvers<void>();
    // Windows may defer file size notifications until the writer closes.
    const write = WriteStream.prototype._write;
    spyOn(WriteStream.prototype, '_write').mockImplementationOnce(function (
      this: WriteStream,
      data,
      encoding,
      done,
    ) {
      write.call(this, data, encoding, (error) => {
        if (!error) firstWrite.resolve();
        done(error);
      });
    });
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        if (request.url.endsWith('/exact'))
          return new Response(new Uint8Array(maxBytes));
        if (request.url.endsWith('/oversize'))
          return new Response(new Uint8Array(maxBytes + 1));
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(chunk);
              // Even if fetch coalesces the last two writes they cannot exceed maxBytes.
              void firstWrite.promise.then(() => {
                controller.enqueue(chunk);
                controller.enqueue(chunk);
              });
              // Leave the stream open: the limit must interrupt the transfer.
            },
          }),
        );
      },
    });
    try {
      await expect(
        downloadArchive(`${server.url}archive`, file, undefined, maxBytes),
      ).rejects.toThrow(`Cached file exceeds its size limit: ${file}`);
      expect(existsSync(file)).toBe(false);
      const exact = join(dir, 'exact.tar.gz');
      const digest = await downloadArchive(
        `${server.url}exact`,
        exact,
        undefined,
        maxBytes,
      );
      expect(digest).toBe(
        createHash('sha256').update(readFileSync(exact)).digest('hex'),
      );
      await expect(
        downloadArchive(`${server.url}exact`, dir),
      ).rejects.toMatchObject({
        code: 'EISDIR',
      });
      expect(readFileSync(exact).byteLength).toBe(maxBytes);
      const oversized = join(dir, 'oversized.tar.gz');
      const rejected = downloadArchive(
        `${server.url}oversize`,
        oversized,
        undefined,
        maxBytes,
      );
      await expect(rejected).rejects.toThrow(
        `Cached file exceeds its size limit: ${oversized}`,
      );
      expect(existsSync(oversized)).toBe(false);
    } finally {
      server.stop(true);
    }
  });
});
