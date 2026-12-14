import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, join } from 'node:path';

// The v1 plugin is bundled in JS, but tsc leaves its imports in the public types.
const plugin = dirname(Bun.resolveSync('@opencode-ai/plugin', process.cwd()));
mkdirSync('dist/v1', { recursive: true });
for (const file of ['index.d.ts', 'shell.d.ts', 'tool.d.ts']) {
  copyFileSync(join(plugin, file), join('dist/v1', file));
}

// A v1-only consumer has no v2 context to pass to setup.
writeFileSync(
  'dist/v2/unavailable.d.ts',
  'export type Context = never;\nexport type Cleanup = () => Promise<void> | void;\n',
);

for (const file of new Bun.Glob('dist/**/*.d.ts').scanSync('.')) {
  const text = readFileSync(file, 'utf8');
  // Prefer the peer's own nominal types before falling back to bundled declarations.
  const declarations = text
    .replaceAll('@opencode-ai/plugin', '#v1')
    .replaceAll('@opencode/plugin/promise/plugin', '#v2')
    .replace(/(?<=from ['"]|import\(['"])\.\.?\/[^'"]+/g, (specifier) => {
      if (extname(specifier)) return specifier;
      return existsSync(join(dirname(file), specifier, 'index.d.ts'))
        ? `${specifier}/index.js`
        : `${specifier}.js`;
    });
  if (declarations !== text) writeFileSync(file, declarations);
}
