import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export type SearchTool = 'glob' | 'grep';

export class InvalidCachedBinaryError extends Error {
  constructor(detail: string, options?: ErrorOptions) {
    super(detail, options);
    this.name = 'InvalidCachedBinaryError';
  }
}

export interface InstalledRipgrepMetadata {
  version: string;
  assetName: string;
  archiveSha256: string;
  binarySha256: string;
}

export function serializeMetadata({
  version,
  assetName,
  archiveSha256,
  binarySha256,
}: InstalledRipgrepMetadata): string {
  return JSON.stringify({ version, assetName, archiveSha256, binarySha256 });
}

export function cacheDir(tool: SearchTool): string {
  const base =
    process.platform === 'win32'
      ? process.env.LOCALAPPDATA ||
        process.env.APPDATA ||
        join(homedir(), 'AppData', 'Local')
      : process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return resolve(base, `opencode-better${tool}`, tool, 'bin');
}

export function metadataPath(dir: string): string {
  return join(dir, '.ripgrep-metadata.json');
}

export function binaryName(): string {
  return process.platform === 'win32' ? 'rg.exe' : 'rg';
}
