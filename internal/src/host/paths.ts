import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

export const slash = (value: string) => value.replaceAll('\\', '/');

// Expand only the 8.3 component, not a symlink in the requested path.
function expandShortNames(value: string): string {
  if (process.platform !== 'win32' || !value.includes('~')) return value;
  return value.replace(/[^\\/]+/g, (name, start) => {
    if (!/~\d/.test(name)) return name;
    const prefix = value.slice(0, start + name.length);
    try {
      if (!lstatSync(prefix).isSymbolicLink())
        return path.basename(realpathSync.native(prefix));
    } catch {
      // Missing or inaccessible prefixes must keep their lexical spelling.
    }
    return name;
  });
}

export function permissionRelative(root: string, target: string): string {
  return path.relative(expandShortNames(root), expandShortNames(target));
}

export function containsPath(root: string, target: string): boolean {
  const relative = permissionRelative(root, target);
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
