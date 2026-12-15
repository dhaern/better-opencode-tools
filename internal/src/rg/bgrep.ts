import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { debuglog } from 'node:util';
import {
  type BgrepCache,
  type BgrepInstall,
  bgrepCache,
  bgrepName,
  bgrepTarget,
  installBgrep,
  latestBgrep,
  newer,
} from './bgrep-release';
import type { SearchTool } from './cache-paths';

const windows = process.platform === 'win32';

function stamp(file: string, executable = true) {
  try {
    const s = statSync(file, { bigint: true, throwIfNoEntry: false });
    if (s?.isFile() && (!executable || windows || s.mode & 0o111n))
      return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.mode}`;
  } catch {
    // An inaccessible PATH entry is not a candidate.
  }
}

function systemBinary() {
  // Unlike which on Windows, never prepend cwd or search PATHEXT for shims.
  const pathList = process.env.PATH ?? '';
  const entries = windows
    ? (pathList.match(/(?:[^;"]|"[^"]*")+/g) ?? [])
    : pathList.split(delimiter);
  for (const entry of entries) {
    const dir = windows ? entry.replace(/^"(.*)"$/, '$1') : entry;
    if (!dir) continue;
    const path = resolve(dir, bgrepName);
    const id = stamp(path);
    if (id) return { path, id };
  }
}

type Probe = (
  file: string,
  signal?: AbortSignal,
) => Promise<{ exitCode: number; stdout: string }>;

export function createBgrep(
  tool: SearchTool,
  probe: Probe,
  options: BgrepInstall,
) {
  let checked = false;
  // Only completed work can be reused: each cold probe or hash owns its signal.
  const versions = new Map<string, string>();
  let digest: { id: string; hash: string } | undefined;
  async function probeVersion(file: string, signal?: AbortSignal) {
    const { exitCode, stdout } = await probe(file, signal);
    if (exitCode !== 0) throw new Error('bgrep --version failed');
    return /^bgrep (\d+\.\d+\.\d+)$/.exec(stdout.split(/\r?\n/, 1)[0])?.[1];
  }
  async function versionOf(path: string, id: string, signal?: AbortSignal) {
    const cached = versions.get(id);
    if (cached) return cached;
    const version = await probeVersion(path, signal).catch(() => undefined);
    signal?.throwIfAborted();
    if (!version || stamp(path) !== id) return;
    versions.set(id, version);
    return version;
  }
  async function managed(cache: BgrepCache, signal?: AbortSignal) {
    const { metadata } = cache;
    const path = join(cache.dir, cache.binary);
    const id = stamp(path);
    if (!id) return;
    const meta = stamp(metadata, false);
    if (!meta) return;
    try {
      const info = JSON.parse(
        await readFile(metadata, { encoding: 'utf8', signal }),
      );
      if (
        typeof info.assetName !== 'string' ||
        !info.assetName ||
        typeof info.archiveSha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(info.archiveSha256)
      )
        return;
      const hash =
        digest?.id === id ? digest.hash : await options.hash(path, signal);
      signal?.throwIfAborted();
      if (hash !== info.binarySha256 || stamp(path) !== id) return;
      digest = { id, hash };
      const version = await versionOf(path, id, signal);
      if (
        !version ||
        version !== info.version ||
        meta !== stamp(metadata, false)
      )
        return;
      return {
        path,
        version,
        current: () => stamp(path) === id && stamp(metadata, false) === meta,
      };
    } catch {
      signal?.throwIfAborted();
    }
  }
  async function update(current: string, cache: BgrepCache) {
    const key = await bgrepTarget();
    if (!key) return;
    const release = await latestBgrep(current, key);
    if (!release) return;
    await installBgrep(cache, release, options, probeVersion, managed);
  }
  return async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const system = systemBinary();
    if (!system) return;
    const { path, id } = system;
    const version = await versionOf(path, id, signal);
    if (!version) return;
    const cache = bgrepCache(tool);
    const cached = await managed(cache, signal);
    signal?.throwIfAborted();
    const selected =
      cached && newer(cached.version, version) ? cached : undefined;
    if (!checked) {
      checked = true;
      const log = debuglog(`opencode-better${tool}`);
      setImmediate(() => {
        void update(selected?.version ?? version, cache).catch(log);
      });
    }
    return {
      path: selected?.path ?? path,
      backend: 'bgrep' as const,
      source: selected ? ('managed-bgrep' as const) : ('system-bgrep' as const),
      current: () => {
        const found = systemBinary();
        return (
          found?.path === path &&
          found.id === id &&
          (!selected || selected.current())
        );
      },
    };
  };
}
