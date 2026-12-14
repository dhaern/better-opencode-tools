import { afterEach, mock } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const example = {
  'src/example.ts': `import { createTool } from './tool';
const target = createTool();
export { target };
`,
};

export function createTempDir(prefix = 'better-opencode'): string {
  return mkdtempSync(path.join(tmpdir(), `${prefix}-`));
}

export function createTempTracker(files: Record<string, string> = example) {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
    mock.restore();
  });

  function createDir(prefix?: string) {
    const dir = createTempDir(prefix);
    dirs.push(dir);
    return dir;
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
