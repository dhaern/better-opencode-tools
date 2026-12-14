import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { ToolContext } from '@opencode-ai/plugin';

export const slash = (value: string) => value.replaceAll('\\', '/');

export type PermissionContext = ToolContext & {
  expandPermissionPath?: (value: string, mode?: 'preflight') => string;
};

function longName(prefix: string, name: string, mode?: 'preflight'): string {
  try {
    const entry = lstatSync(prefix, { bigint: true });
    if (!entry.isSymbolicLink())
      return path.basename(realpathSync.native(prefix));
    // realpath would replace a junction's name with its destination.
    if (mode === 'preflight' || !entry.ino) return name;
    const parent = path.dirname(prefix);
    for (const item of readdirSync(parent, { withFileTypes: true })) {
      if (!item.isSymbolicLink()) continue;
      const link = lstatSync(path.join(parent, item.name), { bigint: true });
      if (entry.ino === link.ino && entry.dev === link.dev) return item.name;
    }
  } catch {
    // Missing or inaccessible prefixes keep their lexical spelling.
  }
  return name;
}

export function createPathExpander(ctx?: PermissionContext) {
  if (ctx?.expandPermissionPath) return ctx.expandPermissionPath;
  if (process.platform !== 'win32') return (value: string) => value;
  const names = new Map<string, string>();
  return (value: string, mode?: 'preflight') => {
    if (!value.includes('~')) return value;
    return value.replace(/[^\\/]+/g, (name, start) => {
      if (!/~\d/.test(name)) return name;
      const prefix = path.normalize(value.slice(0, start + name.length));
      const known = names.get(prefix);
      if (known) return known;
      const expanded = longName(prefix, name, mode);
      names.set(prefix, expanded);
      return expanded;
    });
  };
}

export function containsPath(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export function isEffectiveBoundary(root: string): boolean {
  const resolved = path.resolve(root);
  return resolved !== path.parse(resolved).root;
}
