import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ArchiveIO,
  cleanupInstallOrphans,
  installRelease,
} from './archive';
import { cacheDir, type SearchTool, serializeMetadata } from './cache-paths';
import type { Release } from './release';

const origin = 'https://anoma.ly';
export const bgrepName = process.platform === 'win32' ? 'bgrep.exe' : 'bgrep';
export function bgrepCache(tool: SearchTool) {
  const dir = join(cacheDir(tool), '..', 'bgrep');
  const metadata = join(dir, '.bgrep-metadata.json');
  return { tool, dir, binary: bgrepName, metadata };
}
export type BgrepCache = ReturnType<typeof bgrepCache>;
type Asset = { url: string; sha256: string; size: number };

export function newer(a: string, b: string) {
  const left = a.split('.').map(BigInt);
  const right = b.split('.').map(BigInt);
  const i = left.findIndex((part, index) => part !== right[index]);
  return i !== -1 && left[i] > right[i];
}

export async function bgrepTarget() {
  const { platform, arch } = process;
  if (platform === 'win32' && arch === 'x64') return 'windows-x64';
  if (platform === 'darwin' && arch === 'arm64') return 'macos-arm64';
  if (platform !== 'linux') return;
  const report = process.report?.getReport() as {
    header?: { glibcVersionRuntime?: string };
  };
  const libc = report?.header?.glibcVersionRuntime;
  if (!libc || newer('2.34', libc)) return;
  if (arch === 'arm64') return 'linux-arm64';
  if (arch !== 'x64') return;
  const flags = new Set(
    (await readFile('/proc/cpuinfo', 'utf8'))
      .match(/^flags\s*:\s*(.*)$/m)?.[1]
      .split(/\s+/),
  );
  const v3 =
    ['avx2', 'bmi1', 'bmi2', 'fma', 'movbe', 'popcnt', 'sse4_2'].every((f) =>
      flags.has(f),
    ) &&
    (flags.has('abm') || flags.has('lzcnt'));
  return v3 ? 'linux-x64' : 'linux-x64-baseline';
}

export async function latestBgrep(
  current: string,
  key: string,
): Promise<(Release & { size: number }) | undefined> {
  const manifest = `${origin}/release/bgrep/cli/stable.json`;
  const response = await fetch(manifest, { redirect: 'error' });
  if (!response.ok)
    throw new Error(`bgrep update: HTTP ${response.status} for ${manifest}`);
  const { schema, app, release } = (await response.json()) as {
    schema: number;
    app: string;
    release?: { version: string; targets?: Record<string, Asset> };
  };
  const version = release?.version;
  if (
    schema !== 1 ||
    app !== 'bgrep' ||
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(version)
  )
    throw new Error('Invalid bgrep release manifest');
  const asset = release?.targets?.[key];
  if (!asset || !newer(version, current)) return;
  const extension = key === 'windows-x64' ? 'zip' : 'tar.gz';
  const assetName = `bgrep-${version}-${key}.${extension}`;
  const { url, size, sha256 } = asset;
  if (
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    url !== `/release/bgrep/files/${sha256}/${assetName}` ||
    !Number.isSafeInteger(size) ||
    size <= 0
  )
    throw new Error('Invalid bgrep release asset');
  return {
    url: origin + url,
    assetName,
    version,
    extension,
    archiveSha256: sha256,
    size,
  };
}

export interface BgrepInstall extends ArchiveIO {
  lock: (
    dir: string,
    publish: (signal?: AbortSignal) => Promise<string>,
  ) => Promise<string>;
}

export async function installBgrep(
  cache: BgrepCache,
  release: Release & { size: number },
  options: BgrepInstall,
  version: (path: string) => Promise<string | undefined>,
  installed: (cache: BgrepCache) => Promise<{ version: string } | undefined>,
) {
  const { size } = release;
  return installRelease(cache.tool, release, {
    ...options,
    destination: { ...cache, size },
    maxArchiveBytes: Math.min(options.maxArchiveBytes ?? size, size),
    async validate(path) {
      if ((await version(path)) !== release.version)
        throw new Error('Unexpected staged bgrep version');
    },
    publish: (input) =>
      options.lock(input.dir, async (signal) => {
        await cleanupInstallOrphans(input.dir, signal);
        const current = await installed(cache);
        if (current && !newer(input.version, current.version))
          return input.final;
        const temporary = `${input.staged}.json`;
        await writeFile(temporary, serializeMetadata(input), { flag: 'wx' });
        signal?.throwIfAborted();
        // A busy Windows executable must leave the old pair intact.
        await rename(input.staged, input.final);
        signal?.throwIfAborted();
        await rename(temporary, input.metadata);
        return input.final;
      }),
  });
}
