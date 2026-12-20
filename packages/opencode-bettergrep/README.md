# opencode-bettergrep

[Better OpenCode Tools](https://github.com/dhaern/better-opencode-tools) · [npm](https://www.npmjs.com/package/opencode-bettergrep) · [MITNC-1.0](https://github.com/dhaern/better-opencode-tools/blob/main/LICENSE)

Search file contents across several directories with OpenCode's existing
`grep` tool ID. The plugin uses bgrep or ripgrep, with a GNU grep fallback.
All search roots share one deadline and one result limit.

## Install

**OpenCode 2.x** (from 2.2.2): add this entry to `plugins` in `opencode.json`
or `opencode.jsonc`:

```json
{
  "plugins": ["opencode-bettergrep"]
}
```

**OpenCode 1.x** (from 1.19.5) uses `plugin` instead:

```json
{
  "plugin": ["opencode-bettergrep"]
}
```

For a manual npm install:

```bash
npm install opencode-bettergrep
```

For a local checkout, clone the repository, run `bun install` and
`bun run build` at the root, then point the entry at
`file:///path/to/better-opencode-tools/packages/opencode-bettergrep`.

## Search multiple roots

Pass a `pattern` and a list of files or directories in `paths`. A nonempty
list takes precedence over `path`. From this repository's `packages/`
directory, these `grep` arguments find imports in two packages:

```json
{
  "pattern": "^import",
  "paths": ["opencode-betterread/src", "opencode-betterglob/src"],
  "include": "v2/*.ts",
  "exclude_globs": ["v2/*.test.ts"]
}
```

Filters containing `/` apply relative to each directory in `paths`. Here
`grep` searches both `src/v2` directories and excludes test files. It searches
explicitly named files even if a glob would exclude them. Overlapping roots
don't count the same file twice.

When filters require separate searches, direct results follow the order of
the roots, with any path sorting applied within each root. `sort_by: "mtime"`
orders candidates across all roots before reading matches.

For file names rather than contents, use [opencode-betterglob](https://www.npmjs.com/package/opencode-betterglob).
To inspect the surrounding code, use [opencode-betterread](https://www.npmjs.com/package/opencode-betterread).

## Options

| Area     | Options                                                                                                                                               |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Output   | `output_mode`: `content` (default), `files_with_matches` or `count`.                                                                                  |
| Matching | `fixed_strings`, `case_sensitive`, `smart_case`, `word_regexp`, `invert_match`, `multiline`, `multiline_dotall`, `pcre2`.                             |
| Context  | `context`, `before_context`, `after_context` (values above 50 are clamped to 50 lines).                                                               |
| Scope    | `path` or `paths`, `include`, `globs`, `exclude_globs`, `file_type`, `file_types`, `exclude_file_types`, `max_filesize`, `hidden`, `follow_symlinks`. |
| Limits   | `max_results` (300 by default, 5,000 at most), `max_count_per_file`, `timeout_ms` (80 s by default, 140 s at most).                                   |
| Order    | `sort_by`: `none`, `path` or `mtime`, with `sort_order`.                                                                                              |

`pattern` is required. Matching is case-sensitive by default. With no
`path` or `paths`, the search starts in the current project directory.

### Limits and ordering

`max_results` counts matches in `content` and files in `files_with_matches`
and `count`. The output and `search_truncated` report when this budget stops or
trims a search, or when the search times out or is cancelled. Reaching
`max_count_per_file` alone does not trigger a limit notice or set `search_truncated`.
With `sort_by: "none"` (the default), only complete results have stable
path-key order. Results cut short by a limit, timeout or cancellation can vary.
By default, OpenCode separately shortens output over 2,000 lines or 50 KiB; its
saved file contains only what bettergrep collected.

## Permissions and process handling

- On OpenCode 2.x, the plugin registers `grep` as a direct tool and preserves
  `search_truncated`. External-directory approvals keep the requested directory
  pattern. The saved allow rule covers the enclosing Git or Mercurial project
  root, or the requested directory if there is no project root.
- Every search runs under a deadline. On timeout or cancellation the process gets
  SIGTERM and then SIGKILL, so a stubborn child does not outlive the call.
- The probe that checks the ripgrep binary competes against process termination.
  A probe that times out resolves even if a child process keeps stdio open.
- When results tie on modification time, they are ordered by raw path bytes. The
  output does not depend on which worker finished first or on the system locale.

## Choosing a search engine

Bettergrep prefers [bgrep](https://blood-lang.org/bgrep) when a working
`bgrep` (`bgrep.exe` on Windows) is on `PATH`. The `backend` metadata tells
you which engine ran. Each search uses the same engine for all roots, including
discovery and replay with `sort_by: "mtime"`.

The plugin skips bgrep for `pcre2: true` and for `output_mode: "content"` with
multiline matching, `max_count_per_file` and at least one line of trailing
context. `multiline_dotall` implies multiline matching, and `context` can supply
the trailing lines. In these cases bgrep 0.1.7 and rg can disagree about which
lines count as matches. See [blood#17](https://github.com/anomalyco/blood/issues/17).

When you name a binary file explicitly, line numbers and snippets can differ.
The plugin passes `--no-mmap`, which makes rg 16.0.0 treat NUL bytes as line
breaks. bgrep 0.1.7 returns the same result as rg with memory mapping, even
with `--no-mmap`. For example, in a search for `GNU grep` in the grep binary,
rg with `--no-mmap` returned just `GNU grep` on line 24,867. With memory mapping,
rg returned a 99-byte record on line 465, as did bgrep.

The first search that selects bgrep starts one background update check per
plugin instance. For a newer release on blood-lang.org, the plugin checks the
manifest against `SHA256SUMS.txt`, verifies the archive and runs `--version`
before publishing the executable in its own cache. Later searches use that
copy only if its SHA-256 matches and it's newer than the bgrep on `PATH`.
The plugin never replaces your binary. Removing it from `PATH` disables bgrep.
If the check fails or you're offline, the search continues with the selected
version.

When bgrep is unavailable or skipped, the plugin looks for ripgrep on `PATH`
and installs a managed copy if needed. If ripgrep cannot be used, it falls back
to GNU grep. The fallback runs with `LC_ALL=C.UTF-8` and an empty `LANGUAGE`,
so its version output parses in English even on a machine with a translated locale.

The fallback choice is remembered for 10 minutes. After that the plugin tries
ripgrep again, so a single failed probe does not keep the session on GNU grep. It
also tries again as soon as the ripgrep binary on `PATH` changes.

## Benchmark: 1.1.0 vs. OpenCode 1.18.32

Times in milliseconds, lower is better, for the built-in tool from the OpenCode
1.18.32 source and this plugin at 1.1.0. Both were called in process with the same
arguments, on a 4-core Arm Neoverse-N1 VM with ripgrep 15.2.0, over the OpenCode
repository (about 6,600 files) and a generated 13 MB log of 200,000 lines. The
built-in tool returns at most 100 results, so the plugin ran with
`max_results: 100`. Each figure is a median across separate runs of the suite: 5 for the
built-in tool and 4 for the plugin (Bun 1.4.2 and Bun 1.3.14, two runs each). The
two Bun versions differ by less than 2 ms on every row.

| Case                           | Built-in | Plugin | Ratio |
| ------------------------------ | -------: | -----: | ----: |
| Rare literal, whole repository |       42 |     36 |  1.2× |
| Common word in `*.ts`          |       12 |    6.6 |  1.9× |
| Regex in `*.ts`                |       15 |    7.4 |  2.1× |
| No match, whole repository     |       41 |     34 |  1.2× |
| 13 MB log, many hits           |       20 |    7.1 |  2.8× |
| 13 MB log, one hit             |       24 |    7.6 |  3.2× |

Both sides run ripgrep. A search that walks the whole repository takes 34 to 42 ms
either way. On searches limited to `*.ts` the plugin is 1.9× to 2.1× faster, and
on the 13 MB log 2.8× to 3.2×.
The [repository benchmark](https://github.com/dhaern/better-opencode-tools#benchmarks)
compares the 2.0.0 plugins with OpenCode 2.5.1. Its bgrep column used a local
version-check patch that 2.1.0 no longer needs.

## Known limitations

- The GNU grep fallback is slower. It handles simple filename globs and warns
  when it cannot apply a path filter such as `v2/*.ts`.
- An `include` or `globs` entry that matches every path (`*`, `**`, `**/*`) is
  not passed to ripgrep, so ignore files such as `.gitignore` still apply. Any
  other positive glob is a ripgrep override: it also searches the ignored or
  hidden files it names. To search an ignored directory, pass it as `path`.
- `.git` directories are skipped even with `hidden` or a glob such as
  `**/.git/**`, unless a search path is inside one (`path: '.git'`), as in
  OpenCode's native grep.
- A very large output can still be expensive for the host UI and the model, even
  when the search process exits quickly. Use `max_results` and the filters to keep
  results small.

## Development

```bash
bun run typecheck
bun test
bun run build
bun run check
```
