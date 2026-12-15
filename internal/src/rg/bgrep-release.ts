import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  cleanupInstallOrphans,
  type InstallOptions,
  installRelease,
} from './archive';
import { cacheDir, type SearchTool, serializeMetadata } from './cache-paths';
import type { Release } from './release';

const origin = 'https://blood-lang.org/releases/bgrep';
export const bgrepName = process.platform === 'win32' ? 'bgrep.exe' : 'bgrep';
export const bgrepDir = (tool: SearchTool) =>
  join(cacheDir(tool), '..', 'bgrep');
export const metadataName = '.bgrep-metadata.json';

export function newer(a: string, b: string) {
  const left = a.split('.').map(BigInt);
  const right = b.split('.').map(BigInt);
  const i = left.findIndex((part, index) => part !== right[index]);
  return i !== -1 && left[i] > right[i];
}

export async function bgrepTarget() {
  const { platform, arch } = process;
  if (platform === 'win32' && arch === 'x64') return 'windows-x86_64';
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
  return v3 ? 'linux-x86_64' : 'linux-x86_64-baseline';
}

async function request(url: string) {
  const response = await fetch(url, { redirect: 'error' });
  if (!response.ok)
    throw new Error(`bgrep update: HTTP ${response.status} for ${url}`);
  return response;
}

export async function latestBgrep(
  current: string,
  key: string,
): Promise<(Release & { size: number }) | undefined> {
  const manifest = (await (await request(`${origin}/latest.json`)).json()) as {
    schema: number;
    tool: string;
    version: string;
    sums_url: string;
    targets?: Record<
      string,
      { archive: string; url: string; sha256: string; size: number }
    >;
  };
  const { version, sums_url, targets } = manifest;
  const base = `${origin}/v${version}`;
  if (
    manifest.schema !== 1 ||
    manifest.tool !== 'bgrep' ||
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    sums_url !== `${base}/SHA256SUMS.txt`
  )
    throw new Error('Invalid bgrep release manifest');
  const asset = targets?.[key];
  if (!asset || !newer(version, current)) return;
  const extension = key === 'windows-x86_64' ? 'zip' : 'tar.gz';
  const assetName = `bgrep-${version}-${key}.${extension}`;
  const { url, size, sha256 } = asset;
  if (
    asset.archive !== assetName ||
    url !== `${base}/${assetName}` ||
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    !Number.isSafeInteger(size) ||
    size <= 0
  )
    throw new Error('Invalid bgrep release asset');
  const sums = await (await request(sums_url)).text();
  const matches = sums
    .split(/\r?\n/)
    .filter((line) => line.slice(66) === assetName);
  if (matches.length !== 1 || matches[0] !== `${sha256}  ${assetName}`)
    throw new Error('bgrep SHA256SUMS does not match the release manifest');
  return { url, assetName, version, extension, archiveSha256: sha256, size };
}

export interface BgrepInstall
  extends Pick<
    InstallOptions,
    'extract' | 'hash' | 'maxEntries' | 'maxArchiveBytes'
  > {
  lock: (
    dir: string,
    publish: (signal?: AbortSignal) => Promise<string>,
  ) => Promise<string>;
}

export async function installBgrep(
  tool: SearchTool,
  release: Release & { size: number },
  options: BgrepInstall,
  version: (path: string) => Promise<string | undefined>,
  installed: () => Promise<string | undefined>,
) {
  const dir = bgrepDir(tool);
  const metadata = join(dir, metadataName);
  return installRelease(tool, release, {
    ...options,
    destination: { dir, metadata, binary: bgrepName, size: release.size },
    maxArchiveBytes: Math.min(
      options.maxArchiveBytes ?? release.size,
      release.size,
    ),
    async validate(path) {
      if ((await version(path)) !== release.version)
        throw new Error('Unexpected staged bgrep version');
    },
    publish: (input) =>
      options.lock(dir, async (signal) => {
        await cleanupInstallOrphans(dir, signal);
        const current = await installed();
        if (current && !newer(release.version, current)) return input.final;
        const temporary = `${input.staged}.json`;
        await writeFile(temporary, serializeMetadata(input), { flag: 'wx' });
        signal?.throwIfAborted();
        // A busy Windows executable must leave the old pair intact.
        await rename(input.staged, input.final);
        signal?.throwIfAborted();
        await rename(temporary, metadata);
        return input.final;
      }),
  });
}
