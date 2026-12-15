import { statSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';

const windows = process.platform === 'win32';
export const bgrepName = windows ? 'bgrep.exe' : 'bgrep';

function stamp(file: string) {
  try {
    const s = statSync(file, { bigint: true, throwIfNoEntry: false });
    if (s?.isFile() && (windows || s.mode & 0o111n))
      return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.mode}`;
  } catch {
    // An inaccessible PATH entry is not a candidate.
  }
}

function systemBinary() {
  // Unlike which on Windows, never prepend cwd or search PATHEXT for shims.
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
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
) => Promise<{
  exitCode: number;
  stdout: string;
}>;

export async function bgrepVersion(
  probe: Probe,
  file: string,
  signal?: AbortSignal,
) {
  const { exitCode, stdout } = await probe(file, signal);
  if (exitCode === 0)
    return /^bgrep (\d+\.\d+\.\d+)$/.exec(stdout.split(/\r?\n/, 1)[0])?.[1];
}

export function createBgrep(probe: Probe) {
  const versions = new Map<string, Promise<string | undefined>>();
  return async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const system = systemBinary();
    if (!system) return;
    const { path, id } = system;
    const pending = versions.get(id) ?? bgrepVersion(probe, path, signal);
    versions.set(id, pending);
    const version = await pending.catch(() => undefined);
    if (!version) versions.delete(id);
    signal?.throwIfAborted();
    if (!version || stamp(path) !== id) return;
    return {
      path,
      backend: 'bgrep' as const,
      source: 'system-bgrep' as const,
      current: () => systemBinary()?.id === id,
    };
  };
}
