# 🛠️ Better OpenCode Tools

[![betterglob](https://img.shields.io/npm/v/opencode-betterglob?label=betterglob)](https://www.npmjs.com/package/opencode-betterglob)
[![bettergrep](https://img.shields.io/npm/v/opencode-bettergrep?label=bettergrep)](https://www.npmjs.com/package/opencode-bettergrep)
[![betterread](https://img.shields.io/npm/v/opencode-betterread?label=betterread)](https://www.npmjs.com/package/opencode-betterread)
[![License: MIT](https://img.shields.io/github/license/dhaern/better-opencode-tools)](./LICENSE)

Three OpenCode plugins that replace the built-in `glob`, `grep` and `read` tools.
Each plugin registers under the original tool ID and loads in both OpenCode
1.x and 2.x. See [Compatibility](#-compatibility).

Each plugin is published on its own. Install only the ones you want.

| Plugin | Replaces | What it does |
| --- | --- | --- |
| [`opencode-betterglob`](./packages/opencode-betterglob) | `glob` | File discovery with `bgrep --files` or `rg --files`, a default limit of 500 paths, mtime or path sorting and a hard deadline. |
| [`opencode-bettergrep`](./packages/opencode-bettergrep) | `grep` | Content search across files and directories, with root-relative ripgrep filters and a GNU grep fallback. |
| [`opencode-betterread`](./packages/opencode-betterread) | `read` | Text, directories, notebooks, images, PDFs, audio, video and virtual skills on supported hosts. Local reads use the [configured output budget](#%EF%B8%8F-output-budget). |

## 🎯 What you notice in use

- Use `offset: -1` to read the last line of a file. When a local read hits
  the `tool_output` budget, it tells the model which offset to use next.
  A single line larger than the budget is reported by number.
- With `grep`, pass several directories in `paths` and use a filter like
  `include: "src/*.ts"` to search each directory's `src` folder. All roots
  share one result limit and deadline.
- Every search process has a deadline and is killed on timeout or cancellation.
  `glob` launches the search directly in its own process group on POSIX and signals
  the group: SIGTERM on the first path beyond the limit, SIGKILL after 250 ms
  if it has not closed.
- `grep` breaks mtime ties by raw path bytes. `read` sorts directory entries
  by UTF-16 code units, independent of the system locale.
- The GNU grep fallback runs with `LC_ALL=C.UTF-8` and an empty `LANGUAGE`, so
  its output parses the same on a machine with a translated locale. If ripgrep
  fails once, the plugin tries it again after 10 minutes instead of staying on
  GNU grep for the rest of the session.
- All three plugins load `effect` only when needed. `glob` also defers loading
  `which` and `proper-lockfile`. Cold start of `read` dropped from about
  260 ms to about 70 ms.

## Search engines

From 2.1.0, `grep` and `glob` prefer [bgrep](https://blood-lang.org/bgrep)
when they find a working `bgrep` (`bgrep.exe` on Windows) on `PATH`. Otherwise
they use ripgrep, with the usual managed installation if needed. `glob` asks
for `install_ripgrep` before downloading rg. `grep` can fall back to GNU grep.
The `backend` metadata identifies the engine that ran.

Each plugin checks blood-lang.org for updates in the background the first time
it selects bgrep. It verifies the release checksums and executable version
before saving a newer copy in its own cache. Searches never wait for an update.
Your installation stays unchanged. Removing bgrep from `PATH` disables both
the cached copy and update checks.

`grep` uses ripgrep for `pcre2: true` and for multiline content searches that
combine `max_count_per_file` with trailing context.
See [blood#17](https://github.com/anomalyco/blood/issues/17) for the differences in bgrep 0.1.7.

For an explicitly named binary file, the plugin passes `--no-mmap`. With this
flag, rg 16.0.0 treats NUL bytes as line breaks. bgrep 0.1.7 returns the result
rg gives with memory mapping, so line numbers and snippets can differ.
In `glob`, files with identical modification times may appear in a different order.

## ⏱️ Benchmark against the built-in tools

Timings of the built-in `read`, `grep` and `glob` from OpenCode 2.5.1 and of the
three plugins at 2.0.0, measured on two machines over the same files. Times are in
milliseconds and lower is better. Per-release notes are on the
[Releases page](https://github.com/dhaern/better-opencode-tools/releases).

How it was measured:

- Each tool is called in process with the same arguments, with no model or UI in
  between. The built-in tools run from the 2.5.1 source (`d98c6c18`) with
  OpenCode's own filesystem and ripgrep layers, and the plugins from their
  published 2.0.0 tarballs.
- The files are the OpenCode repository at 2.5.1 (16,164 tracked files) and
  generated fixtures: a 13 MB log of 200,000 lines, a directory of 5,000 files, a
  single 300 KB line and a 160 KB minified bundle.
- Windows: Ryzen 9 5950X (16 cores), Windows 11, Bun 1.4.4. Linux: 4-core Arm
  Neoverse-N1 VM, Ubuntu 24.04, Bun 1.4.5, with other jobs running (load average
  around 8), so its short `read` timings vary between runs. Both use ripgrep
  16.0.0 and a warm file cache.
- Every case makes 7 timed calls after a discarded first call. Each of 5 runs
  records their median, and the tables show the median of the 5 runs.
- The built-in `grep` and `glob` stop at 100 unsorted results, so the plugins get
  `max_results: 100`, and `glob` also `limit: 100` and `sort_by: "none"`. The
  built-in `glob` runs with `hidden: true`, the plugin default. Before timing,
  each search was run to the end on every side to check they find the same files
  and matches. `glob **/*` is left out: the built-in passes `--glob=**/*` to rg,
  which lets five ignored files through. `read` uses each side's default budget
  of 2,000 lines or 50 KiB, so output sizes are close but not identical.
- The bgrep column used bgrep 0.1.7 with a local patch to the 2.0.0 plugins'
  version check. The measured searches matched rg's `--json` and `--files`
  results. Version 2.1.0 supports bgrep without that patch.

### `read`

| Case | Windows built-in | Windows plugin | Linux built-in | Linux plugin |
| --- | ---: | ---: | ---: | ---: |
| Small file, 139 lines | 0.87 | 0.60 | 1.9 | 1.4 |
| File of 2,000 lines | 1.0 | 1.1 | 1.2 | 1.6 |
| 13 MB log, first window | 1.2 | 0.96 | 2.2 | 1.5 |
| 13 MB log, 200 lines at offset 150,000 | 12 | 7.2 | 35 | 18 |
| 13 MB log, `offset: -200` | 15 | 7.5 | 34 | 17 |
| Single line of 300 KB | 1.3 | 0.72 | 8.5 | 0.66 |
| Minified bundle, 160 KB | 0.97 | 0.60 | 1.6 | 0.66 |
| Directory of 5,000 entries | 3.3 | 3.2 | 8.1 | 8.8 |
| Missing file | 0.65 | 0.50 | 1.5 | 0.32 |

Reading deep into the 13 MB log, from a positive offset or from the end, is 1.7×
to 2× faster than the built-in on both machines. The other reads take under 2.2 ms
on both sides, except the built-in on the 300 KB line under Linux, whose runs
ranged from 1.2 to 11.7 ms. The 2,000-line file and the 5,000-entry directory are
a tie or slightly in favor of the built-in.

### `grep`

| Case | Built-in | Plugin, rg | Plugin, bgrep |
| --- | ---: | ---: | ---: |
| **Windows** | | | |
| Rare literal, whole repository | 315 | 314 | 329 |
| Common word in `*.ts` | 215 | 20 | 20 |
| Regex in `*.ts` | 223 | 26 | 26 |
| No match, whole repository | 314 | 318 | 338 |
| 13 MB log, many hits | 217 | 16 | 16 |
| 13 MB log, one hit | 23 | 19 | 18 |
| **Linux** | | | |
| Rare literal, whole repository | 119 | 124 | 93 |
| Common word in `*.ts` | 16 | 11 | 7.5 |
| Regex in `*.ts` | 23 | 16 | 9.8 |
| No match, whole repository | 119 | 116 | 91 |
| 13 MB log, many hits | 13 | 6.7 | 4.9 |
| 13 MB log, one hit | 9.8 | 8.7 | 6.7 |

When a search walks the whole repository, the built-in and the plugin with rg take
the same time. The difference shows up when the search stops at 100 results: on
Windows the built-in takes over 200 ms there and the plugin 16 to 26 ms. With
bgrep, Linux was faster than rg on every case and Windows was even or slower.

### `glob`

| Pattern | Built-in | Plugin, rg | Plugin, bgrep | Plugin defaults, rg | Plugin defaults, bgrep |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Windows** | | | | | |
| `**/*.ts` | 223 | 26 | 20 | 386 | 312 |
| `**/*.test.ts` | 215 | 27 | 21 | 272 | 198 |
| `*.txt` in a directory of 5,000 files | 220 | 27 | 23 | 128 | 124 |
| `src/tool/*.ts`, few matches | 24 | 31 | 21 | 39 | 28 |
| No match | 38 | 44 | 39 | 227 | 156 |
| **Linux** | | | | | |
| `**/*.ts` | 13 | 11 | 7.0 | 70 | 53 |
| `**/*.test.ts` | 15 | 13 | 8.4 | 58 | 43 |
| `*.txt` in a directory of 5,000 files | 14 | 14 | 12 | 24 | 16 |
| `src/tool/*.ts`, few matches | 13 | 14 | 9.1 | 13 | 10 |
| No match | 31 | 30 | 25 | 49 | 40 |

With the same limit and no sorting, the plugin is about 8× faster than the built-in
on Windows when the search reaches 100 paths, and slightly slower when it finds few
or none. On Linux both are within a few milliseconds. bgrep was faster than rg on
every `glob` case on both machines. The plugin defaults return up to 500 paths
sorted by modification time, which takes longer. Pass `sort_by: "none"` when
order does not matter.

These figures leave out the host and the model, which add their own latency in a
real session.

## 🚀 Install

On Bun hosts on Linux and macOS, `opencode-betterglob` needs `node` on `PATH`
to validate or install ripgrep.

```bash
npm install opencode-betterglob opencode-bettergrep opencode-betterread
```

Then list the plugins in your OpenCode config by package name:

```json
{
  "plugin": [
    "opencode-betterglob",
    "opencode-bettergrep",
    "opencode-betterread"
  ]
}
```

<details>
<summary>Run from a local checkout instead</summary>

```bash
git clone https://github.com/dhaern/better-opencode-tools.git
cd better-opencode-tools
bun install
bun run build
```

```json
{
  "plugin": [
    "file:///path/to/better-opencode-tools/packages/opencode-betterglob",
    "file:///path/to/better-opencode-tools/packages/opencode-bettergrep",
    "file:///path/to/better-opencode-tools/packages/opencode-betterread"
  ]
}
```

</details>

## ⚙️ Output budget

On OpenCode v1, local reads take their limits from the `tool_output` block of
your config. Raise them if you want larger windows per call:

```json
{
  "tool_output": {
    "max_lines": 4000,
    "max_bytes": 153600
  }
}
```

OpenCode v2 does not pass its config to plugins, so there `read` takes the same
block from the plugin options instead:

```json
{
  "plugin": [
    ["file:///path/to/opencode-betterread", {
      "tool_output": { "max_lines": 4000, "max_bytes": 153600 }
    }]
  ]
}
```

v1 accepts this tuple form too and keeps reading the top-level block.

Missing or invalid values fall back to 2,000 lines and 51,200 bytes.
On OpenCode 2.2.6 and later, `skill://` reads use the host's own defaults and
budgets. `grep` and `glob` use per-call limits (`max_results` and `limit`).

## ✅ Compatibility

Each package loads in both hosts from the same entry. The default export is
`{ id, server, setup }`: OpenCode 1.x from 1.19.5 calls `server`, and
OpenCode 2.x from 2.2.2 calls `setup`, which replaces the built-in tool of
the same name. `@opencode/plugin` is used for types only. The v2 differences are
listed in each package's README.

## ⚠️ Known limitations

- Reading a file inside a subproject does not attach that subproject's nested
  `AGENTS.md`. The native tool does, but the plugin API does not expose the host's
  instruction resolver.
- If several plugins register the same tool ID, OpenCode's plugin load order
  decides which one wins.
- Downloading a managed ripgrep binary requires network access.
- The plugins replace the agent-facing tool calls only. They do not patch OpenCode
  internals.

## 🧪 Development

```bash
bun install
bun run check
bun run typecheck
BETTERGLOB_TEST_RG="$(command -v rg)" bun run test
bun run build
```

The root test script runs the shared tests under `internal/test` and each
package's suite. Run these checks before opening a PR and keep changes inside
the plugins unless a core change has been discussed first.

Bugs, feature requests and questions go through the issue forms. A small workflow
adds the plugin label and asks for whatever is missing from an incomplete report.

Thanks to [`oh-my-opencode-slim`](https://github.com/alvinunreal/oh-my-opencode-slim)
for pushing the OpenCode plugin ecosystem forward and inspiring part of the
standalone direction taken here. It is worth trying if you want a broader plugin
setup.
