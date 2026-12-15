import { afterAll, afterEach, beforeAll, mock } from 'bun:test';
import { hash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export function forceRipgrep() {
  const { PATH } = process.env;
  if (!Bun.which('bgrep')) return;
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'rg-only-'));
    const link = process.platform === 'win32' ? copyFileSync : symlinkSync;
    for (const name of ['rg', 'node']) {
      const binary = Bun.which(name);
      if (binary) link(binary, path.join(dir, path.basename(binary)));
    }
    process.env.PATH = dir;
  });
  afterAll(() => {
    process.env.PATH = PATH;
    rmSync(dir, { recursive: true, force: true });
  });
}

export const executable = (file: string, body: string) =>
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });

export function writeTestMetadata(meta: string, file: string, version: string) {
  const assetName = `${path.basename(file)}.tar.gz`;
  const archiveSha256 = 'a'.repeat(64);
  const binarySha256 = hash('sha256', readFileSync(file));
  const data = { version, assetName, archiveSha256, binarySha256 };
  writeFileSync(meta, JSON.stringify(data));
}

const example = {
  'src/example.ts': `import { createTool } from './tool';
const target = createTool();
export { target };
`,
};

export function createTempTracker(files: Record<string, string> = example) {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
    mock.restore();
  });

  function createDir(prefix = 'better-opencode') {
    const dir = mkdtempSync(path.join(tmpdir(), `${prefix}-`));
    dirs.push(dir);
    return realpathSync.native(dir);
  }

  function createRepo() {
    const dir = createDir();
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(dir, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
    return dir;
  }

  return { createDir, createRepo };
}

export function trackRipgrepCache(cacheDir: () => string) {
  const { createDir } = createTempTracker();
  const { XDG_CACHE_HOME, LOCALAPPDATA } = process.env;
  afterEach(() => {
    for (const [key, value] of Object.entries({
      XDG_CACHE_HOME,
      LOCALAPPDATA,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return () => {
    process.env.XDG_CACHE_HOME = process.env.LOCALAPPDATA = createDir();
    const dir = cacheDir();
    mkdirSync(dir, { recursive: true });
    return {
      dir,
      binary: path.join(dir, process.platform === 'win32' ? 'rg.exe' : 'rg'),
      metadata: path.join(dir, '.ripgrep-metadata.json'),
    };
  };
}
