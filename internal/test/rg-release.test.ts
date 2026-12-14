import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, watch } from 'node:fs';
import { join } from 'node:path';
import { downloadArchive, findBinaryRecursive } from '../src/rg/archive';
import { platformCandidates } from '../src/rg/release';
import { createTempTracker } from './workspace';

describe('ripgrep release and archive', () => {
  const temps = createTempTracker();

  test('maps the platform/arch/libc matrix without probing unsupported Linux arch', async () => {
    for (const [platform, arch, libc, primary] of [
      ['darwin', 'arm64', 'gnu', 'aarch64-apple-darwin'],
      ['darwin', 'x64', 'gnu', 'x86_64-apple-darwin'],
      ['win32', 'arm64', 'gnu', 'aarch64-pc-windows-msvc'],
      ['win32', 'x64', 'gnu', 'x86_64-pc-windows-msvc'],
      ['linux', 'arm64', 'gnu', 'aarch64-unknown-linux-gnu'],
      ['linux', 'arm64', 'musl', 'aarch64-unknown-linux-musl'],
      ['linux', 'x64', 'gnu', 'x86_64-unknown-linux-gnu'],
      ['linux', 'x64', 'musl', 'x86_64-unknown-linux-musl'],
      ['linux', 'mips64', 'gnu', ''],
    ] as const) {
      const candidates = await platformCandidates(
        async () => libc,
        undefined,
        platform,
        arch,
      );
      const targets = candidates.map((item) => item.target);
      expect(targets).toEqual(
        primary
          ? platform === 'linux'
            ? [
                primary,
                primary.replace(
                  /-(gnu|musl)$/,
                  libc === 'gnu' ? '-musl' : '-gnu',
                ),
              ]
            : [primary]
          : [],
      );
    }
    let probed = false;
    expect(
      await platformCandidates(
        async () => {
          probed = true;
          return 'gnu';
        },
        undefined,
        'linux',
        'mips64',
      ),
    ).toEqual([]);
    expect(probed).toBe(false);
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
    const writes = watch(dir, () => {
      if (statSync(file, { throwIfNoEntry: false })?.size === chunk.length)
        firstWrite.resolve();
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
      writes.close();
      server.stop(true);
    }
  });
});
