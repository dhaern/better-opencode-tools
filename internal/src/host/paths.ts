import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { ToolContext } from '@opencode-ai/plugin';

export const slash = (value: string) => value.replaceAll('\\', '/');

export type PermissionContext = ToolContext & {
  expandPermissionPath?: (value: string) => string;
};

function longName(prefix: string, name: string): string {
  try {
    if (!lstatSync(prefix).isSymbolicLink())
      return path.basename(realpathSync.native(prefix));
  } catch {
    // Missing or inaccessible prefixes keep their lexical spelling.
  }
  return name;
}

export function createPathExpander(ctx?: PermissionContext) {
  if (ctx?.expandPermissionPath) return ctx.expandPermissionPath;
  if (process.platform !== 'win32') return (value: string) => value;
  const names = new Map<string, string>();
  return (value: string) => {
    if (!value.includes('~')) return value;
    return value.replace(/[^\\/]+/g, (name, start) => {
      if (!/~\d/.test(name)) return name;
      const prefix = path.normalize(value.slice(0, start + name.length));
      const known = names.get(prefix);
      if (known) return known;
      const expanded = longName(prefix, name);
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
