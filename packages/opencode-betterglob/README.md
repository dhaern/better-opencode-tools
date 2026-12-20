# opencode-betterglob

[Better OpenCode Tools](https://github.com/dhaern/better-opencode-tools) · [npm](https://www.npmjs.com/package/opencode-betterglob) · [MITNC-1.0](https://github.com/dhaern/better-opencode-tools/blob/main/LICENSE)

Find files by name with OpenCode's existing `glob` tool ID. The plugin uses
`bgrep --files` or `rg --files` and returns one matching path per line.
By default, it returns up to 500 paths, newest first.

## Install

**OpenCode 2.x** (from 2.2.2): add this entry to `plugins` in `opencode.json`
or `opencode.jsonc`:

```json
{
  "plugins": ["opencode-betterglob"]
}
```

On Bun hosts running Linux or macOS, validating or installing ripgrep requires
`node` on `PATH`.

**OpenCode 1.x** (from 1.19.5) uses `plugin` instead:

```json
{
  "plugin": ["opencode-betterglob"]
}
```

For a manual npm install:

```bash
npm install opencode-betterglob
```

For a local checkout, clone the repository, run `bun install` and
`bun run build` at the root, then point the entry at
`file:///path/to/better-opencode-tools/packages/opencode-betterglob`.

## Find files

To list the ten most recently modified TypeScript files under `src`, pass
these arguments to `glob`:

```json
{
  "path": "src",
  "pattern": "**/*.ts",
  "limit": 10
}
```

Use `sort_by: "path"` for alphabetical path order or `"none"` to skip sorting.
For a content search, use [opencode-bettergrep](https://www.npmjs.com/package/opencode-bettergrep).
To inspect a matching file, use [opencode-betterread](https://www.npmjs.com/package/opencode-betterread).

## Options

| Option       | Default           | Meaning                                                                         |
| ------------ | ----------------- | ------------------------------------------------------------------------------- |
| `pattern`    | required          | The glob to match.                                                              |
| `path`       | working directory | Directory to search.                                                            |
| `limit`      | 500               | Maximum number of paths returned.                                               |
| `sort_by`    | `mtime`           | `mtime`, `path` or `none`.                                                      |
| `sort_order` | depends on sort   | Defaults to `desc` for `mtime` and `asc` for `path`.                            |
| `hidden`     | `true`            | Include hidden files. Ignore rules apply as described below.                    |
| `timeout_ms` | 80,000            | Covers resolution, installation and search. Permission prompts pause the clock. |

Raise `limit` when you need more paths. The first complete path beyond that
limit stops the search and marks it as truncated. Exactly `limit` paths with
no extra result count as complete.

If the search finishes with no matches, betterglob returns `No files found`.
If a running search times out, betterglob returns the paths collected so far
followed by `Search timed out before completing.` A timeout during preparation
fails the call before the search starts.

On OpenCode 2.x, the plugin registers `glob` as a direct tool. The
`search_truncated` metadata describes the search itself. OpenCode may
truncate the tool output separately.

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

## Permissions and process handling

- On OpenCode 2.x, external-directory approvals keep the requested directory
  pattern. The saved allow rule covers the enclosing Git or Mercurial project
  root, or the requested directory if there is no project root.
- On the first complete path **beyond** `limit`, the plugin sends SIGTERM
  and allows 250 ms for the process to exit before SIGKILL. Output drain is bounded.
- Timeout and cancellation stop the process, including a wrapper's child because
  the search runs in its own process group on POSIX.
- Paths are read NUL-delimited, so unusual file names stay intact.
- `which` and `proper-lockfile` load only when they are needed. Importing the
  plugin does not patch host globals.

## Benchmark: 1.1.0 vs. OpenCode 1.18.32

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
order does not matter. The [repository benchmark](https://github.com/dhaern/better-opencode-tools#benchmarks)
compares the 2.0.0 plugins with OpenCode 2.5.1. Its bgrep column used a local
version-check patch that 2.1.0 no longer needs.

## Known limitations

- On Windows, only the launched process is stopped with `child.kill()`, as in 1.0.1.
- On Windows, an absolute `path` written with an 8.3 alias or another spelling of
  a junction may require `external_directory` permission even when it points
  inside the project, because glob checks the requested path before resolving it.
  Relative paths and the session's own spelling work as usual.
- `sort_by: "mtime"` uses the selected engine's modified-time sorting. bgrep
  and rg may order files with equal timestamps differently. On a broad search
  the sort can delay the first paths until after the timeout.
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

## Development

```bash
bun run typecheck
BETTERGLOB_TEST_RG="$(command -v rg)" bun test
bun run build
bun run check
```
