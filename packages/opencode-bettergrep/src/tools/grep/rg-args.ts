import { matchesEveryPath } from '@better-opencode/internal/rg/glob';
import { RG_BINARY } from './constants';
import type { NormalizedGrepInput, RgInvocation } from './types';

export function appendContextArgs(
  args: string[],
  input: Pick<
    NormalizedGrepInput,
    'afterContext' | 'beforeContext' | 'outputMode'
  >,
): void {
  if (input.outputMode !== 'content') {
    return;
  }

  if (input.beforeContext <= 0 && input.afterContext <= 0) {
    return;
  }

  if (input.beforeContext === input.afterContext) {
    args.push('-C', String(input.beforeContext));
    return;
  }

  if (input.beforeContext > 0) {
    args.push('-B', String(input.beforeContext));
  }

  if (input.afterContext > 0) {
    args.push('-A', String(input.afterContext));
  }
}

function appendFileTypeArgs(
  args: string[],
  input: Pick<NormalizedGrepInput, 'excludeFileTypes' | 'fileTypes'>,
): void {
  for (const fileType of input.fileTypes) {
    args.push('--type', fileType);
  }

  for (const fileType of input.excludeFileTypes) {
    args.push('--type-not', fileType);
  }
}

export function planRgSearch(
  input: NormalizedGrepInput,
  binaryPath = RG_BINARY,
) {
  const args = [binaryPath, '--no-config', '--no-mmap', '--color', 'never'];

  if (input.outputMode === 'files_with_matches') {
    args.push('--null', '--files-with-matches', '--with-filename');
  }

  if (input.outputMode === 'content') {
    args.push('--json', '--with-filename', '--line-number', '--stats');
  }

  if (input.outputMode === 'count') {
    args.push('--null', '--count-matches', '--with-filename');
  }

  if (input.sortBy === 'path') {
    args.push(input.sortOrder === 'desc' ? '--sortr' : '--sort', 'path');
  }

  if (input.sequentialReplay) {
    args.push('-j1');
  }

  if (input.smartCase) {
    args.push('--smart-case');
  } else if (!input.caseSensitive) {
    args.push('-i');
  }

  if (input.wordRegexp) {
    args.push('-w');
  }

  appendContextArgs(args, input);

  if (input.maxCountPerFile) {
    args.push('--max-count', String(input.maxCountPerFile));
  }

  if (input.fixedStrings) {
    args.push('--fixed-strings');
  }

  if (input.invertMatch) {
    args.push('--invert-match');
  }

  if (input.multiline) {
    args.push('--multiline');
  }

  if (input.multilineDotall) {
    args.push('--multiline-dotall');
  }

  if (input.pcre2) {
    args.push('--pcre2');
  }

  appendFileTypeArgs(args, input);

  if (input.maxFilesize) {
    args.push('--max-filesize', input.maxFilesize);
  }

  // A positive --glob is an rg override: it beats ignore and hidden rules
  // for every path it matches, so a glob matching every path is omitted.
  let pathFilter = false;
  function addGlob(glob: string) {
    pathFilter ||= glob.includes('/');
    args.push('--glob', glob);
  }
  const globs = input.include ? [input.include, ...input.globs] : input.globs;
  for (const glob of globs) {
    if (!matchesEveryPath(glob)) addGlob(glob);
  }

  for (const glob of input.excludeGlobs) {
    addGlob(glob.startsWith('!') ? glob : `!${glob}`);
  }

  // Last matching glob wins, so .git directories are pruned even if a user
  // glob matches them. rg never filters a search target itself, so a target
  // inside .git is still searched.
  args.push('--glob', '!.git/');

  if (input.hidden) {
    args.push('--hidden');
  }

  if (input.followSymlinks) {
    args.push('--follow');
  }

  args.push('--regexp', input.pattern);
  const targets = input.searchTargets ?? [input.searchPath];
  // rg anchors path globs to cwd, but never filters explicitly named files.
  const directories =
    !input.sequentialReplay && input.searchTargetKinds.includes('directory');
  if (directories && targets.length > 1 && pathFilter) {
    return {
      invocations: [] as RgInvocation[],
      *roots() {
        for (const [index, target] of targets.entries()) {
          yield {
            command: [...args, target],
            cwd:
              input.searchTargetKinds[index] === 'directory'
                ? target
                : input.cwd,
          };
        }
      },
    };
  }
  return {
    invocation: {
      command: args.concat(targets),
      cwd: directories && targets.length === 1 ? targets[0] : input.cwd,
    },
  };
}
