import { describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  unlinkSync,
  WriteStream,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { downloadArchive, findBinaryRecursive } from '../src/rg/archive';
import {
  bgrepCache,
  bgrepName,
  installBgrep,
  latestBgrep,
  newer,
} from '../src/rg/bgrep-release';
import { platformCandidates } from '../src/rg/release';
import { createTempTracker, trackRipgrepCache } from './workspace';

describe('ripgrep release and archive', () => {
  const temps = createTempTracker();
  const isolate = trackRipgrepCache(() => bgrepCache('grep').dir);

  test('bgrep checks numeric versions and matching release checksums before download', async () => {
    expect(newer('0.10.0', '0.9.99')).toBe(true);
    expect(newer('0.9.9', '0.9.9')).toBe(false);
    const base = 'https://blood-lang.org/releases/bgrep/v0.10.0';
    const archive = 'bgrep-0.10.0-linux-arm64.tar.gz';
    const targets = {
      'linux-arm64': {
        archive,
        url: `${base}/${archive}`,
        size: 1,
        sha256: 'a'.repeat(64),
      },
    };
    const fetch = spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({
          schema: 1,
          tool: 'bgrep',
          version: '0.10.0',
          sums_url: `${base}/SHA256SUMS.txt`,
          targets,
        }),
      )
      .mockResolvedValueOnce(new Response(`${'b'.repeat(64)}  ${archive}`));
    await expect(latestBgrep('0.9.99', 'linux-arm64')).rejects.toThrow(
      'SHA256SUMS',
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test('a bad staged version or a failed binary rename preserves the existing bgrep pair', async () => {
    isolate();
    const cache = bgrepCache('grep');
    const final = join(cache.dir, bgrepName),
      { metadata } = cache;
    writeFileSync(final, 'previous');
    writeFileSync(metadata, 'previous metadata');
    const release = {
      version: '0.1.7',
      assetName: 'test',
      url: 'https://example.invalid',
      extension: 'tar.gz' as const,
      size: 1,
      archiveSha256: createHash('sha256').update('a').digest('hex'),
    };
    spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('a'))
      .mockResolvedValueOnce(new Response('a'));
    let staged = '';
    const install = (version: string) =>
      installBgrep(
        cache,
        release,
        {
          extract: async (_, dest) =>
            writeFileSync(join(dest, bgrepName), 'next'),
          hash: async (file) => {
            staged = file;
            return createHash('sha256')
              .update(readFileSync(file))
              .digest('hex');
          },
          lock: async (_, publish) => {
            unlinkSync(staged);
            return publish();
          },
        },
        async () => version,
        async () => ({ version: '0.1.6' }),
      );
    await expect(install('0.1.6')).rejects.toThrow('staged bgrep version');
    expect(staged).toBe('');
    await expect(install('0.1.7')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(readFileSync(final, 'utf8')).toBe('previous');
    expect(readFileSync(metadata, 'utf8')).toBe('previous metadata');
  });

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
