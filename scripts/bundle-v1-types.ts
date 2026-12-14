import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

// The v1 plugin is bundled in JS, but tsc leaves its imports in the public types.
const plugin = dirname(Bun.resolveSync('@opencode-ai/plugin', process.cwd()));
mkdirSync('dist/v1', { recursive: true });
for (const file of ['index.d.ts', 'shell.d.ts', 'tool.d.ts']) {
  copyFileSync(join(plugin, file), join('dist/v1', file));
}

for (const file of new Bun.Glob('dist/**/*.d.ts').scanSync('.')) {
  const text = readFileSync(file, 'utf8');
  if (!text.includes('@opencode-ai/plugin')) continue;
  const target = relative(dirname(file), 'dist/v1/index.js').replaceAll(
    '\\',
    '/',
  );
  const specifier = target.startsWith('.') ? target : `./${target}`;
  writeFileSync(file, text.replaceAll('@opencode-ai/plugin', specifier));
}
