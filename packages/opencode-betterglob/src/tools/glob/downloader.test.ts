/// <reference types="bun-types" />

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs, {
  chmodSync,
  existsSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { InvalidCachedBinaryError } from '@better-opencode/internal/rg/cache-paths';
import { createTempTracker } from '@better-opencode/internal/test/workspace';
import { lock } from 'proper-lockfile';
import { runProcess } from '../../utils/process-output';
import { extractZip } from '../../utils/zip-extractor';
import { extractTarGz, installLatestStableRipgrep } from './downloader';
import { computeSha256Async, fileStamp, readRegularFile } from './install-io';
import {
  getInstalledRipgrepPathAsync,
  getRipgrepBinaryName,
  getRipgrepCacheDir,
} from './rg-cache';
import {
  type PublishStagedBinaryInput,
  publishStagedBinary,
} from './rg-publication';

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function writeFakeRipgrep(binary: string): void {
  const script = '#!/bin/sh\necho ripgrep 14.1.1\n';
  writeFileSync(binary, script);
  chmodSync(binary, 0o755);
}

const deferred = () => Promise.withResolvers<void>();

describe('tools/glob/downloader', () => {
  const originalCacheHome = process.env.XDG_CACHE_HOME;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  const { createDir } = createTempTracker();

  afterEach(() => {
    if (originalCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = originalCacheHome;
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
  });

  const testPosix = process.platform === 'win32' ? test.skip : test;

  function setupCache(): { binary: string; metadata: string } {
    const cacheRoot = createDir();
    process.env.XDG_CACHE_HOME = cacheRoot;
    process.env.LOCALAPPDATA = cacheRoot;

    const dir = getRipgrepCacheDir();
    mkdirSync(dir, { recursive: true });

    return {
      binary: path.join(dir, getRipgrepBinaryName()),
      metadata: path.join(dir, '.ripgrep-metadata.json'),
    };
  }

  function stage(
    binary: string,
    metadata: string,
    name = 'staged-rg',
  ): PublishStagedBinaryInput {
    const dir = path.dirname(binary);
    const staged = path.join(dir, name);
    writeFakeRipgrep(staged);
    return {
      dir,
      final: binary,
      metadata,
      staged,
      version: '14.1.1',
      assetName: 'ripgrep.tar.gz',
      archiveSha256: 'a'.repeat(64),
      binarySha256: sha256(staged),
    };
  }

  test('reads and hashes bounded regular files, rejecting excess and non-files', async () => {
    const dir = createDir();
    const file = path.join(dir, 'fixture');
    writeFileSync(file, 'hello');
    expect((await readRegularFile(file, 5)).toString()).toBe('hello');
    expect(await computeSha256Async(file)).toBe(
      '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
    );
    expect(await fileStamp(file)).toMatch(/^[^:]+:[^:]+:5:/);
    await expect(readRegularFile(file, 4)).rejects.toThrow(
      'Cached file exceeds its size limit:',
    );
    await expect(computeSha256Async(file, undefined, 4)).rejects.toBeInstanceOf(
      InvalidCachedBinaryError,
    );
    if (process.platform !== 'win32')
      await expect(readRegularFile(dir, 1024)).rejects.toThrow(
        'Cached file is not a regular file:',
      );
  });

  (process.platform === 'linux' && ['arm64', 'x64'].includes(process.arch)
    ? test
    : test.skip)(
    'installs through the real automatic path without synchronous filesystem I/O',
    async () => {
      const { binary } = setupCache();
      const dir = path.dirname(binary);
      const source = path.join(dir, 'archive-source');
      mkdirSync(source);
      writeFakeRipgrep(path.join(source, getRipgrepBinaryName()));
      const archive = path.join(dir, 'fixture.tar.gz');
      await promisify(execFile)('tar', [
        '-czf',
        archive,
        '-C',
        source,
        getRipgrepBinaryName(),
      ]);
      const bytes = readFileSync(archive);
      const digest = `sha256:${sha256(archive)}`;
      const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
      const fetchMock = spyOn(globalThis, 'fetch').mockImplementation(
        Object.assign(
          async (url: Parameters<typeof fetch>[0]) => {
            if (String(url).endsWith('/releases/latest')) {
              return Response.json({
                tag_name: '14.1.1',
                assets: ['gnu', 'musl'].map((libc) => ({
                  name: `ripgrep-14.1.1-${arch}-unknown-linux-${libc}.tar.gz`,
                  browser_download_url:
                    'https://fixture.invalid/ripgrep.tar.gz',
                  digest,
                })),
              });
            }
            expect(String(url)).toBe('https://fixture.invalid/ripgrep.tar.gz');
            return new Response(bytes);
          },
          { preconnect: () => undefined },
        ),
      );
      const syncCalls = [
        spyOn(fs, 'existsSync'),
        spyOn(fs, 'statSync'),
        spyOn(fs, 'lstatSync'),
        spyOn(fs, 'accessSync'),
        spyOn(fs, 'openSync'),
        spyOn(fs, 'fstatSync'),
        spyOn(fs, 'readSync'),
        spyOn(fs, 'readFileSync'),
        spyOn(fs, 'renameSync'),
        spyOn(fs, 'rmSync'),
      ];
      try {
        expect(await installLatestStableRipgrep()).toBe(binary);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        for (const call of syncCalls) expect(call).not.toHaveBeenCalled();
        const invalid = path.join(dir, 'invalid-archive');
        writeFileSync(invalid, 'not an archive');
        for (const [command, extract, message] of [
          [
            ['tar', '-xzf', invalid, '-C', source],
            extractTarGz,
            'ripgrep extraction failed (exit',
          ],
          [
            ['unzip', '-o', invalid, '-d', source],
            extractZip,
            'zip extraction failed (exit',
          ],
        ] as const) {
          const output = await runProcess([...command], { stdout: 'ignore' });
          expect(output.stderr.trim().length).toBeGreaterThan(0);
          const error = await extract(invalid, source).catch(
            (failure: Error) => failure,
          );
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toContain(message);
          expect((error as Error).message).toContain(output.stderr.trim());
        }
      } finally {
        for (const call of syncCalls) call.mockRestore();
        fetchMock.mockRestore();
      }
    },
  );

  testPosix(
    'recovers orphan metadata temporaries only under the lock',
    async () => {
      const { binary, metadata } = setupCache();
      const input = stage(binary, metadata, 'staged-rg');
      const orphans = [`${metadata}.tmp`, `${metadata}.tmp-${randomUUID()}`];
      const staleTime = new Date(Date.now() - 120_000);
      for (const orphan of orphans) {
        writeFileSync(orphan, 'orphan');
        utimesSync(orphan, staleTime, staleTime);
      }
      const unrelated = `${metadata}.tmp-not-an-install-attempt`;
      writeFileSync(unrelated, 'keep');

      expect(await getInstalledRipgrepPathAsync()).toBeNull();
      for (const orphan of orphans) expect(existsSync(orphan)).toBe(true);
      let checkedUnderLock = false;
      input.acquireLock = async (file, options) => {
        const release = await lock(file, options);
        for (const orphan of orphans) expect(existsSync(orphan)).toBe(true);
        checkedUnderLock = true;
        return release;
      };
      await publishStagedBinary(input);

      expect(checkedUnderLock).toBe(true);
      for (const orphan of orphans) expect(existsSync(orphan)).toBe(false);
      expect(readFileSync(unrelated, 'utf8')).toBe('keep');
      expect(await getInstalledRipgrepPathAsync()).toBe(binary);
    },
  );

  test('removes only install directories older than 24 hours under the lock', async () => {
    const { binary, metadata } = setupCache();
    const dir = path.dirname(binary);
    const input = stage(binary, metadata, 'staged-rg');
    const stale = path.join(dir, `.install-${Date.now()}-abc123`);
    const fresh = path.join(dir, '.install-1000000000000-def456');
    const unrelated = path.join(dir, '.install-unrelated');
    const staleFile = path.join(dir, '.install-1000000000000-ghi789');
    const staleLink = path.join(dir, '.install-1000000000000-jkl012');
    for (const entry of [stale, fresh, unrelated]) {
      mkdirSync(entry);
      writeFileSync(path.join(entry, 'archive'), 'preserve or cleanup');
    }
    writeFileSync(staleFile, 'not a directory');
    symlinkSync(unrelated, staleLink);
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const recent = new Date(Date.now() - 23 * 60 * 60 * 1000);
    utimesSync(stale, old, old);
    utimesSync(fresh, recent, recent);
    utimesSync(unrelated, old, old);
    utimesSync(staleFile, old, old);
    lutimesSync(staleLink, old, old);
    input.acquireLock = async (file, options) => {
      const release = await lock(file, options);
      expect(existsSync(stale)).toBe(true);
      expect(existsSync(fresh)).toBe(true);
      return release;
    };

    await publishStagedBinary(input);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(staleFile)).toBe(true);
    expect(existsSync(staleLink)).toBe(true);
  });

  testPosix(
    'serializes simultaneous publishers through a directory alias',
    async () => {
      const { binary, metadata } = setupCache();
      const first = stage(binary, metadata, 'first-rg');
      const aliasDir = `${first.dir}-alias`;
      symlinkSync(first.dir, aliasDir, 'dir');
      const second = stage(
        path.join(aliasDir, path.basename(binary)),
        path.join(aliasDir, path.basename(metadata)),
        'second-rg',
      );
      const writing = deferred();
      const finish = deferred();
      const acquiring = deferred();
      let writes = 0;
      first.writeMetadata = async (file, contents) => {
        writes += 1;
        await writeFile(file, contents, { flag: 'wx' });
        writing.resolve();
        await finish.promise;
      };
      second.acquireLock = (file, options) => {
        expect(file).toBe(first.dir);
        acquiring.resolve();
        return lock(file, options);
      };
      second.writeMetadata = async () => {
        writes += 1;
        throw new Error('second publisher must reuse the valid cache');
      };
      const a = publishStagedBinary(first);
      await writing.promise;
      const b = publishStagedBinary(second);
      await acquiring.promise;
      expect(existsSync(binary)).toBe(false);
      finish.resolve();
      await Promise.all([a, b]);
      expect(writes).toBe(1);
      expect(existsSync(first.staged)).toBe(false);
      expect(existsSync(second.staged)).toBe(true);
      expect(await getInstalledRipgrepPathAsync()).toBe(binary);
      expect(
        readdirSync(first.dir).filter((name) => name.includes('.tmp')),
      ).toEqual([]);
    },
  );

  testPosix(
    'compromised publisher never removes its successor temporary',
    async () => {
      const { binary, metadata } = setupCache();
      const first = stage(binary, metadata, 'first-rg');
      const second = stage(binary, metadata, 'second-rg');
      const writingFirst = deferred();
      const writingSecond = deferred();
      const finishFirst = deferred();
      const finishSecond = deferred();
      const compromised = Object.assign(new Error('lock ownership lost'), {
        code: 'ECOMPROMISED',
      });
      let loseLock!: () => Promise<void>;
      let firstTmp = '';
      let secondTmp = '';
      first.acquireLock = async (file, options) => {
        const release = await lock(file, options);
        let lost = false;
        loseLock = async () => {
          await release();
          lost = true;
          // Simulate proper-lockfile's heartbeat callback without wall-clock waits.
          expect(() => options?.onCompromised?.(compromised)).not.toThrow();
        };
        return async () => {
          if (!lost) await release();
          else throw new Error('Lock is already released');
        };
      };
      first.writeMetadata = async (file, contents) => {
        firstTmp = file;
        await writeFile(file, contents, { flag: 'wx' });
        writingFirst.resolve();
        await finishFirst.promise;
      };
      second.writeMetadata = async (file, contents) => {
        secondTmp = file;
        await writeFile(file, contents, { flag: 'wx' });
        writingSecond.resolve();
        await finishSecond.promise;
      };
      const a = publishStagedBinary(first);
      const outcome = a.then(
        () => null,
        (error: unknown) => error,
      );
      await writingFirst.promise;
      await loseLock();
      const b = publishStagedBinary(second);
      await writingSecond.promise;
      expect(secondTmp).not.toBe(firstTmp);
      finishFirst.resolve();
      expect(await outcome).toBe(compromised);
      expect(existsSync(firstTmp)).toBe(false);
      expect(existsSync(secondTmp)).toBe(true);
      expect(existsSync(first.staged)).toBe(true);
      expect(existsSync(metadata)).toBe(false);
      finishSecond.resolve();
      await b;
      expect(existsSync(secondTmp)).toBe(false);
      expect(await getInstalledRipgrepPathAsync()).toBe(binary);
    },
  );

  test('observes compromise during acquisition and releases a late lock', async () => {
    const { binary, metadata } = setupCache();
    const input = stage(binary, metadata, 'staged-rg');
    const acquiring = deferred();
    const acquired = deferred();
    const released = deferred();
    const error = Object.assign(new Error('acquisition compromised'), {
      code: 'ECOMPROMISED',
    });
    let compromise!: () => void;
    input.acquireLock = async (_file, options) => {
      compromise = () => options?.onCompromised?.(error);
      acquiring.resolve();
      await acquired.promise;
      return async () => released.resolve();
    };
    const pending = publishStagedBinary(input);
    await acquiring.promise;
    expect(compromise).not.toThrow();
    await expect(pending).rejects.toThrow('acquisition compromised');
    acquired.resolve();
    await released.promise;
    expect(existsSync(binary)).toBe(false);
    expect(existsSync(metadata)).toBe(false);
    expect(existsSync(input.staged)).toBe(true);
  });

  test('invalid metadata and mismatched hashes are read-only until locked publication', async () => {
    const { binary, metadata } = setupCache();
    writeFakeRipgrep(binary);
    writeFileSync(metadata, 'null');
    expect(await getInstalledRipgrepPathAsync()).toBeNull();
    const staging = path.join(path.dirname(binary), 'staging');
    mkdirSync(staging);
    const input = stage(binary, metadata, path.join('staging', 'rg'));
    const bad = JSON.stringify({ ...input, binarySha256: 'b'.repeat(64) });
    writeFileSync(metadata, bad);
    expect(await getInstalledRipgrepPathAsync()).toBeNull();
    expect(existsSync(binary)).toBe(true);
    expect(readFileSync(metadata, 'utf8')).toBe(bad);
    if (process.platform === 'win32') return;
    await publishStagedBinary(input);
    expect(await getInstalledRipgrepPathAsync()).toBe(binary);
    expect(existsSync(input.staged)).toBe(false);
  });

  test('refuses to publish after an abort while waiting for the lock', async () => {
    const { binary, metadata } = setupCache();
    const input = stage(binary, metadata);
    const started = deferred(),
      unblock = deferred(),
      released = deferred();
    input.acquireLock = async (file, options) => {
      started.resolve();
      await unblock.promise;
      const release = await lock(file, options);
      return async () => {
        await release();
        released.resolve();
      };
    };
    const controller = new AbortController();
    const pending = publishStagedBinary(input, controller.signal);
    await started.promise;
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted|abort/i);
    unblock.resolve();
    await released.promise;
    expect(existsSync(binary)).toBe(false);
    expect(existsSync(metadata)).toBe(false);
  });

  test('does not rename a staged binary after metadata write aborts', async () => {
    const { binary, metadata } = setupCache();
    const input = stage(binary, metadata);
    const started = deferred(),
      finish = deferred();
    input.writeMetadata = async (file, contents) => {
      started.resolve();
      await finish.promise;
      writeFileSync(file, contents);
    };
    const controller = new AbortController();
    const pending = publishStagedBinary(input, controller.signal);
    await started.promise;
    controller.abort();
    finish.resolve();

    await expect(pending).rejects.toThrow(/aborted|abort/i);
    expect(existsSync(binary)).toBe(false);
    expect(existsSync(metadata)).toBe(false);
    expect(existsSync(input.staged)).toBe(true);
    expect(
      readdirSync(input.dir).filter((name) => name.includes('.tmp')),
    ).toEqual([]);
  });
});
