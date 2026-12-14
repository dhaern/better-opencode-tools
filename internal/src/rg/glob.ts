// rg matches a glob without "/" at any depth, as if it were "**/<glob>", and
// a leading "/" anchors it to the root. "/*" stays root-only.
export function matchesEveryPath(glob: string): boolean {
  const anchored = glob.includes('/') ? glob.replace(/^\//, '') : `**/${glob}`;
  return anchored === '**' || anchored === '**/*' || anchored === '**/**';
}
