import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  binaryName,
  cacheDir,
  type InstalledRipgrepMetadata,
  InvalidCachedBinaryError,
  metadataPath,
  type SearchTool,
} from './cache-paths';
import type { Release } from './release';

export const TAR_REQUIRED =
  'ripgrep auto-install requires tar to extract .tar.gz archives.';

export function tarArgs(archive: string, dir: string): string[] {
  return ['tar', '-xzf', archive, '-C', dir];
}

export async function downloadArchive(
  url: string,
  file: string,
  signal?: AbortSignal,
  maxBytes?: number,
  expectedBytes?: number,
): Promise<string> {
  const response = await fetch(url, {
    redirect: expectedBytes ? 'error' : 'follow',
    signal,
  });
  if (!response.ok)
    throw new Error(
      `Failed to download ripgrep archive: HTTP ${response.status} ${response.statusText}`,
    );

  let received = 0;
  const hash = createHash('sha256');
  try {
    const source = response.body
      ? Readable.fromWeb(
          response.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
        )
      : Readable.from([]);
    await pipeline(
      source,
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          received += chunk.length;
          if (maxBytes !== undefined && received > maxBytes)
            return done(
              new InvalidCachedBinaryError(
                `Cached file exceeds its size limit: ${file}`,
              ),
            );
          hash.update(chunk);
          done(null, chunk);
        },
      }),
      createWriteStream(file),
      { signal },
    );
    if (expectedBytes !== undefined && received !== expectedBytes)
      throw new Error('Archive size does not match the release manifest.');
    return hash.digest('hex');
  } catch (error) {
    await rm(file, { force: true }).catch(() => undefined);
    signal?.throwIfAborted();
    throw error;
  }
}

export async function findBinaryRecursive(
  dir: string,
  binary: string,
  signal?: AbortSignal,
  maxEntries?: number,
  listEntries: typeof readdir = readdir,
): Promise<string | null> {
  let count = 0;
  async function visit(directory: string): Promise<string | null> {
    signal?.throwIfAborted();
    const entries = await listEntries(directory, { withFileTypes: true }).catch(
      () => null,
    );
    signal?.throwIfAborted();
    if (!entries) return null;
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (maxEntries !== undefined && ++count > maxEntries)
        throw new Error('ripgrep archive contains too many extracted entries.');
      const file = join(directory, entry.name);
      if (entry.isFile() && entry.name === binary) return file;
      if (entry.isDirectory()) {
        const nested = await visit(file);
        if (nested) return nested;
      }
    }
    return null;
  }
  return visit(dir);
}

export interface StagedBinary extends InstalledRipgrepMetadata {
  dir: string;
  final: string;
  metadata: string;
  staged: string;
}

// Only lock holders remove abandoned attempts. Never follow a staging symlink.
export async function cleanupInstallOrphans(
  dir: string,
  signal?: AbortSignal,
  metadata?: { path: string; staleMs: number },
) {
  const prefix = metadata && `${basename(metadata.path)}.tmp`;
  const now = Date.now();
  for (const entry of await readdir(dir)) {
    signal?.throwIfAborted();
    const install = /^\.install-\d+-[0-9a-z]{1,6}$/.test(entry);
    const orphan = join(dir, entry);
    try {
      if (install) {
        const info = await lstat(orphan);
        if (info.isDirectory() && info.mtimeMs <= now - 24 * 60 * 60 * 1000)
          await rm(orphan, { recursive: true, force: true });
      } else if (
        metadata &&
        prefix &&
        (entry === prefix ||
          (entry.startsWith(`${prefix}-`) &&
            /^[0-9a-f-]{36}$/.test(entry.slice(prefix.length + 1)))) &&
        (await stat(orphan)).mtimeMs <= now - metadata.staleMs
      ) {
        await rm(orphan, { force: true });
      }
    } catch {
      // Another cleanup may already have removed this attempt.
    }
  }
}

export interface ArchiveIO {
  extract: (
    archive: string,
    dir: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  hash: (file: string, signal?: AbortSignal) => Promise<string>;
  maxArchiveBytes?: number;
  maxEntries?: number;
}

interface InstallOptions extends ArchiveIO {
  validate: (file: string, signal?: AbortSignal) => Promise<void>;
  publish: (input: StagedBinary, signal?: AbortSignal) => Promise<string>;
  destination?: { dir: string; binary: string; metadata: string; size: number };
}

export async function installRelease(
  tool: SearchTool,
  release: Release,
  options: InstallOptions,
  signal?: AbortSignal,
): Promise<string> {
  const dest = options.destination;
  const dir = dest?.dir ?? cacheDir(tool);
  const binary = dest?.binary ?? binaryName();
  const tmp = join(
    dir,
    `.install-${Date.now()}-${randomBytes(3).toString('hex')}`,
  );
  const archive = join(
    tmp,
    `${dest?.binary ?? 'ripgrep'}.${release.extension}`,
  );
  const extract = join(tmp, 'extract');
  const staged = join(tmp, binary);
  const { version, assetName, archiveSha256 } = release;

  await mkdir(dir, { recursive: true });
  // Only clean up a directory we created exclusively for this attempt.
  await mkdir(tmp, { mode: 0o700 });
  try {
    await mkdir(extract);
    const digest = await downloadArchive(
      release.url,
      archive,
      signal,
      options.maxArchiveBytes,
      dest?.size,
    );
    signal?.throwIfAborted();
    if (digest !== archiveSha256)
      throw new Error(
        'Downloaded ripgrep archive failed SHA-256 verification.',
      );
    await options.extract(archive, extract, signal);
    const extracted = await findBinaryRecursive(
      extract,
      binary,
      signal,
      options.maxEntries,
    );
    if (!extracted)
      throw new Error('ripgrep binary was not found after extraction.');
    await rename(extracted, staged);
    signal?.throwIfAborted();
    if (process.platform !== 'win32') await chmod(staged, 0o755);
    await options.validate(staged, signal);
    const binarySha256 = await options.hash(staged, signal);
    signal?.throwIfAborted();
    return await options.publish(
      {
        dir,
        final: join(dir, binary),
        metadata: dest?.metadata ?? metadataPath(dir),
        staged,
        version,
        assetName,
        archiveSha256,
        binarySha256,
      },
      signal,
    );
  } finally {
    const cleanup = rm(tmp, { recursive: true, force: true });
    if (tool === 'glob') await cleanup.catch(() => undefined);
    else {
      await cleanup;
      await mkdir(dir, { recursive: true });
    }
  }
}
