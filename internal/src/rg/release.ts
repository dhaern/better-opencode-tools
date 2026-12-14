import type { SearchTool } from './cache-paths';

export const muslLoaders = [
  '/lib/ld-musl-x86_64.so.1',
  '/lib/ld-musl-aarch64.so.1',
  '/usr/glibc-compat/lib/ld-musl-x86_64.so.1',
  '/usr/glibc-compat/lib/ld-musl-aarch64.so.1',
];

type Libc = 'gnu' | 'musl';
type DetectLibc = (signal?: AbortSignal) => Promise<Libc>;
type Extension = 'tar.gz' | 'zip';

export interface Release {
  assetName: string;
  url: string;
  version: string;
  archiveSha256: string;
  extension: Extension;
}

function parseSha256Digest(value: unknown): string {
  const digest =
    typeof value === 'string'
      ? value
          .trim()
          .replace(/^sha256:/i, '')
          .toLowerCase()
      : '';
  if (!/^[0-9a-f]{64}$/.test(digest))
    throw new Error(
      'Latest ripgrep release metadata is missing a valid SHA-256 digest.',
    );
  return digest;
}

export async function platformCandidates(
  detectLibc: DetectLibc,
  signal?: AbortSignal,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): Promise<{ target: string; extension: Extension }[]> {
  const cpu =
    arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : undefined;
  if (!cpu) return [];
  if (platform === 'darwin')
    return [{ target: `${cpu}-apple-darwin`, extension: 'tar.gz' }];
  if (platform === 'win32')
    return [{ target: `${cpu}-pc-windows-msvc`, extension: 'zip' }];
  if (platform !== 'linux') return [];
  const libc = await detectLibc(signal);
  return [libc, libc === 'gnu' ? 'musl' : 'gnu'].map((variant) => ({
    target: `${cpu}-unknown-linux-${variant}`,
    extension: 'tar.gz',
  }));
}

export async function latestRelease(
  tool: SearchTool,
  detectLibc: DetectLibc,
  signal?: AbortSignal,
): Promise<Release> {
  const response = await fetch(
    'https://api.github.com/repos/BurntSushi/ripgrep/releases/latest',
    {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': `opencode-better${tool}`,
      },
      redirect: 'follow',
      signal,
    },
  );
  if (!response.ok)
    throw new Error(
      `Failed to resolve latest ripgrep release: HTTP ${response.status} ${response.statusText}`,
    );

  const payload = (await response.json()) as {
    tag_name?: string;
    assets?: {
      name?: string;
      browser_download_url?: string;
      digest?: string;
    }[];
  };
  if (
    typeof payload?.tag_name !== 'string' ||
    !payload.tag_name ||
    !Array.isArray(payload.assets)
  )
    throw new Error('Latest ripgrep release metadata is incomplete.');
  signal?.throwIfAborted();
  const version = payload.tag_name.replace(/^v/i, '');
  if (!version)
    throw new Error('Latest ripgrep release is missing a version tag.');

  const candidates = await platformCandidates(detectLibc, signal);
  signal?.throwIfAborted();
  if (!candidates.length && tool === 'grep')
    throw new Error(
      `Unsupported platform for ripgrep auto-install: ${process.platform}-${process.arch}`,
    );
  for (const { target, extension } of candidates) {
    const assetName = `ripgrep-${version}-${target}.${extension}`;
    const asset = payload.assets.find((item) => item?.name === assetName);
    const url = asset?.browser_download_url;
    if (typeof url === 'string' && url)
      return {
        assetName,
        url,
        version,
        extension,
        archiveSha256: parseSha256Digest(asset?.digest),
      };
  }
  throw new Error(
    `No ripgrep asset is available for ${process.platform}-${process.arch}.`,
  );
}
