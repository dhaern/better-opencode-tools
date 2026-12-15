# 🔍 opencode-betterglob

[![npm](https://img.shields.io/npm/v/opencode-betterglob)](https://www.npmjs.com/package/opencode-betterglob)
[![License: MIT](https://img.shields.io/github/license/dhaern/better-opencode-tools)](https://github.com/dhaern/better-opencode-tools/blob/main/LICENSE)

An OpenCode plugin that replaces the built-in `glob` tool. It registers under the
same tool ID and returns matching file paths, one per line, using
`bgrep --files` or `rg --files` for the walk.

It is part of [Better OpenCode Tools](https://github.com/dhaern/better-opencode-tools),
next to `opencode-bettergrep` and `opencode-betterread`.

## 🚀 Install

```bash
npm install opencode-betterglob
```

```json
{
  "plugin": ["opencode-betterglob"]
}
```

To run it from a local checkout, clone the repository, run `bun install` and
`bun run build`, and point the plugin entry at
`file:///path/to/better-opencode-tools/packages/opencode-betterglob`.

## OpenCode versions

The same package supports OpenCode 1.x from 1.19.5 and 2.x from 2.2.2.
In v2 it registers `glob` as a direct tool. External-directory approvals keep the requested
directory pattern and save an allow rule for the enclosing Git or Mercurial
project root, or the requested directory when no project root is found.

Search truncation remains available as `search_truncated` in v2; OpenCode
applies its own output truncation separately.

## 🎛️ Options

| Option       | Default           | Meaning                                                                         |
| ------------ | ----------------- | ------------------------------------------------------------------------------- |
| `pattern`    | required          | The glob to match.                                                              |
| `path`       | working directory | Directory to search.                                                            |
| `limit`      | 500               | Maximum number of paths returned.                                               |
| `sort_by`    | `mtime`           | `mtime`, `path` or `none`.                                                      |
| `sort_order` | depends on sort   | Defaults to `desc` for `mtime` and `asc` for `path`.                            |
| `hidden`     | `true`            | Include hidden files. Ignore rules apply as described below.                    |
| `timeout_ms` | 80,000            | Covers resolution, installation and search. Permission prompts pause the clock. |

The default limit is deliberately low, so a broad pattern does not flood the
conversation with paths. Raise `limit` when you need more.

If the search finishes with no matches, betterglob returns `No files found`.
If a running search times out, betterglob returns the paths collected so far
followed by `Search timed out before completing.` A timeout during preparation
fails the call before the search starts.

## Choosing a search engine

From 2.1.0, glob prefers [bgrep](https://blood-lang.org/bgrep) when it finds
a working `bgrep` (`bgrep.exe` on Windows) on `PATH`. It runs bgrep directly
without asking for `install_ripgrep`. Otherwise it looks for ripgrep on `PATH`
and in its cache, then asks for `install_ripgrep` before downloading rg.
The `backend` metadata identifies the engine that ran.

The first search that selects bgrep starts one background update check per
plugin instance. For a newer release on blood-lang.org, glob checks the
manifest against `SHA256SUMS.txt`, verifies the archive and runs `--version`
before saving the executable in its own cache. Later searches use that copy
only if its SHA-256 matches and it's newer than the bgrep on `PATH`. An offline
or failed check doesn't interrupt searches. The plugin leaves your installation
untouched and stops using its cached copy if you remove bgrep from `PATH`.

## 🛡️ How it handles processes

- The first complete path beyond `limit` stops the search and marks the results as
  truncated. Exactly `limit` paths with no extra result count as complete.
  SIGKILL follows only if the process has not closed after the kill grace.
  Output drain is bounded.
- Timeout and cancellation stop the process, including a wrapper's child because
  the search runs in its own process group on POSIX.
- Paths are read NUL-delimited, so unusual file names stay intact.
- `which` and `proper-lockfile` load only when they are needed. Importing the
  plugin does not patch host globals.

## ⏱️ Benchmark against the built-in `glob`

Times in milliseconds, lower is better, for the built-in tool from the OpenCode
1.18.32 source and this plugin at 1.1.0. Both were called in process with the same
arguments, on a 4-core Arm Neoverse-N1 VM with ripgrep 15.2.0, over the OpenCode
repository (about 6,600 files) and a generated directory of 5,000 files. The
built-in tool returns at most 100 paths and does not sort, so the "same limit"
column ran the plugin with `limit: 100` and `sort_by: "none"`. Each figure is a
median across separate runs of the suite: 5 for the built-in tool and 4 for the
plugin (Bun 1.4.2 and Bun 1.3.14, two runs each). The two Bun versions differ by
less than 2 ms on every row.

| Pattern                               | Built-in | Plugin, same limit | Plugin, defaults |
| ------------------------------------- | -------: | -----------------: | ---------------: |
| `**/*.ts`                             |      8.2 |                6.0 |               33 |
| `**/*.test.ts`                        |      9.1 |                9.1 |               28 |
| `**/*`                                |      9.0 |                7.4 |               49 |
| `*.txt` in a directory of 5,000 files |       11 |                8.8 |               18 |
| `src/tool/*.ts`, few matches          |       14 |                 13 |               25 |
| No match                              |       15 |                 13 |               25 |

With the same limit and no sorting, the plugin takes the same time as the built-in
tool or slightly less. The plugin defaults to 500 paths sorted by
modification time, and that sort is what costs time. In a separate run on the
repository, the sort added about 25 ms to `**/*.ts` and 40 ms to `**/*`, while
raising the limit from 100 to 500 added about 1 ms. Pass `sort_by: "none"` when
order does not matter. The [repository benchmark](https://github.com/dhaern/better-opencode-tools#readme)
compares the 2.0.0 plugins with OpenCode 2.5.1. Its bgrep column used a local
version-check patch that 2.1.0 no longer needs.

## ⚠️ Known limitations

- On Windows, only the launched process is stopped with `child.kill()`, as in 1.0.1.
- On Windows, an absolute `path` written with an 8.3 alias or another spelling of
  a junction may require `external_directory` permission even when it points
  inside the project, because glob checks the requested path before resolving it.
  Relative paths and the session's own spelling work as usual.
- `sort_by: "mtime"` uses the selected engine's modified-time sorting. bgrep
  and rg may order files with equal timestamps differently. On a broad search
  the sort can delay the first paths until after the timeout.
- On Bun hosts on Linux and macOS, validating or installing ripgrep requires
  a working `node` executable on `PATH`.
- Publishing a managed binary loads `proper-lockfile`, which patches
  some Node process and fs functions and signal listeners.
- Ignore files such as `.gitignore` apply to patterns that match every path
  (`*`, `**`, `**/*`). Other positive patterns override ripgrep's ignore and
  hidden-file rules for matching paths. For example, `*.log` can return ignored
  logs, and `.env*` can return `.env` even with `hidden: false`. The pattern
  `packages/**` also descends into ignored directories below `packages/`, such
  as nested `node_modules`. To list an ignored directory, pass it as `path`.
- Symlink traversal is disabled. `follow_symlinks: true` is rejected, because an
  `rg --follow` process cannot be confined to the destinations authorized before
  it starts.

## 🧪 Development

```bash
bun run typecheck
BETTERGLOB_TEST_RG="$(command -v rg)" bun test
bun run build
bun run check
```
