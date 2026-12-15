import { afterEach, beforeEach, mock } from 'bun:test';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export function forceRipgrep() {
  const { PATH } = process.env;
  if (!Bun.which('bgrep')) return;
  const { createDir } = createTempTracker();
  beforeEach(() => {
    const dir = createDir();
    for (const name of ['rg', 'node']) {
      const binary = Bun.which(name);
      if (binary) copyFileSync(binary, path.join(dir, path.basename(binary)));
    }
    process.env.PATH = dir;
  });
  afterEach(() => {
    process.env.PATH = PATH;
  });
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
