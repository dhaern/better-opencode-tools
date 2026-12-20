<h1>
  <a href="assets/logo.svg" title="Better OpenCode Tools logo">
    <picture>
      <source media="(max-width: 560px)" srcset="assets/hero-mobile.svg">
      <img src="assets/hero.svg" width="100%" alt="Better OpenCode Tools: glob, grep and read plugins for OpenCode 1.x and 2.x">
    </picture>
  </a>
</h1>

[Install](#install) · [Tools](#tools) · [Limits](#output-budget) · [Benchmarks](#benchmarks)

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/dhaern/better-opencode-tools/blob/main/LICENSE)

Install just the plugins you need. Each replaces one built-in tool and keeps
its name. Here's what changes compared with **OpenCode 2.6.4**.

<picture>
  <source media="(max-width: 560px) and (prefers-reduced-motion: reduce)" srcset="assets/workflow-mobile.svg#still">
  <source media="(max-width: 560px)" srcset="assets/workflow-mobile.svg">
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/workflow.svg#still">
  <img src="assets/workflow.svg" width="100%" alt="Glob sorts by path or modification time. Grep supports bgrep, multiple paths and per-file counts. Read lets you set line and byte limits per page.">
</picture>

## Install

**OpenCode 2.x** (from 2.2.2): add the packages you want to
[`plugins`](https://opencode.ai/docs/plugins) in your project or global
`opencode.json` or `opencode.jsonc`. Keep any other plugins already listed.

```json
{
  "plugins": [
    "opencode-betterglob",
    "opencode-bettergrep",
    "opencode-betterread"
  ]
}
```

OpenCode installs missing packages. On Bun hosts running Linux or macOS,
`glob` needs `node` on `PATH` to validate or install ripgrep.

<details>
<summary>OpenCode 1.x (from 1.19.5) and manual npm installation</summary>

To install the packages yourself, run:

```bash
npm install opencode-betterglob opencode-bettergrep opencode-betterread
```

OpenCode 1.x uses the singular `plugin` key:

```json
{
  "plugin": [
    "opencode-betterglob",
    "opencode-bettergrep",
    "opencode-betterread"
  ]
}
```

</details>

<details>
<summary>Run from a local checkout</summary>

```bash
git clone https://github.com/dhaern/better-opencode-tools.git
cd better-opencode-tools
bun install
bun run build
```

Point each entry at its package directory. Replace `/path/to` with the
actual parent directory. Use `plugin` instead of `plugins` on OpenCode 1.x.

```json
{
  "plugins": [
    "file:///path/to/better-opencode-tools/packages/opencode-betterglob",
    "file:///path/to/better-opencode-tools/packages/opencode-bettergrep",
    "file:///path/to/better-opencode-tools/packages/opencode-betterread"
  ]
}
```

</details>

## Tools

Each package has its own release. Follow the tool name for arguments,
examples and platform-specific behavior, or the version for npm.

| Tool | Package | What changes |
|---|---|---|
| [glob](./packages/opencode-betterglob) | [2.1.0](https://www.npmjs.com/package/opencode-betterglob) | Find files with `bgrep --files` or `rg --files`. Get up to 500 paths by default, newest first, or sort by path. |
| [grep](./packages/opencode-bettergrep) | [2.2.0](https://www.npmjs.com/package/opencode-bettergrep) | Search multiple files and directories with one deadline and one result limit. Return matching lines, paths or counts. |
| [read](./packages/opencode-betterread) | [2.0.0](https://www.npmjs.com/package/opencode-betterread) | Page through text, directories and notebooks. Read images, PDFs, audio, video and, on supported hosts, virtual skill files. |

### Try it in a session

- **Find recent changes.** Ask `glob` for `**/*.ts` with `limit: 10`. If order
  doesn't matter, use `sort_by: "none"` to skip the modification-time sort.
- **Search several packages.** Give `grep` the package directories in `paths`
  and set `include: "src/*.ts"`. The filter applies to each root's `src`
  directory. With the default `sort_by: "none"`, complete results follow a
  stable path-key order. A search cut short by its budget can vary between runs.
- **Read the end of a log.** Use `offset: -1` for the last line or `-20` for
  the last 20. When a page hits the output budget, `read` gives the next offset
  and identifies any line too large to fit.

## Output budget

`glob` takes `limit` per call. `grep` takes `max_results` (300 by default,
5,000 at most). It counts matches in `content` mode and files in the other
two modes. These limits are separate from OpenCode's own output truncation.

Local `read` calls default to **2,000 lines and 51,200 bytes** if settings are
missing or invalid. On OpenCode 2.2.6 and later, `skill://` reads use the
host's own defaults and budgets.

<details>
<summary>Change the local read budget on OpenCode 2.x or 1.x</summary>

**OpenCode 2.x** passes plugin options rather than the top-level config.
Replace the `opencode-betterread` string in `plugins` with this object:

```json
{
  "plugins": [
    {
      "package": "opencode-betterread",
      "options": {
        "tool_output": { "max_lines": 4000, "max_bytes": 153600 }
      }
    }
  ]
}
```

**OpenCode 1.x** reads `tool_output` at the top level:

```json
{
  "tool_output": {
    "max_lines": 4000,
    "max_bytes": 153600
  }
}
```

For older configs using a `[package, options]` tuple, the equivalent local
entry is shown below. OpenCode 1.x accepts this form but still reads the
top-level block.

```json
{
  "plugin": [
    ["file:///path/to/opencode-betterread", {
      "tool_output": { "max_lines": 4000, "max_bytes": 153600 }
    }]
  ]
}
```

</details>

## Search engines

From 2.1.0, `grep` and `glob` prefer [bgrep](https://blood-lang.org/bgrep)
when they find a working `bgrep` (`bgrep.exe` on Windows) on `PATH`. Otherwise
they use ripgrep, with the usual managed installation if needed. `glob` asks
for `install_ripgrep` before downloading rg. `grep` can fall back to GNU grep.
The `backend` metadata identifies the engine that ran. A managed ripgrep
download requires network access.

<details>
<summary>Background updates, engine differences and process limits</summary>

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

The GNU grep fallback runs with `LC_ALL=C.UTF-8` and an empty `LANGUAGE` so
its output parses consistently across locales. After a failed ripgrep probe,
`grep` retries ripgrep after 10 minutes or when the executable on `PATH` changes.

Timeout or cancellation stops the search process. On POSIX, `glob` launches
the search directly in its own process group and signals the group: SIGTERM
on the first path beyond the limit, then SIGKILL after 250 ms if still running.
On Windows, `glob` stops only the launched process.

`grep` breaks modification-time ties by raw path bytes. `read` sorts directory
entries by UTF-16 code units, independent of the system locale.

</details>

## Compatibility

The plugins replace agent-facing tool calls only. They don't patch OpenCode
internals. If multiple plugins register a tool ID, load order decides which
one wins.

**Nested instructions:** unlike the native reader, `read` can't attach a
subproject's `AGENTS.md` when opening a file there. The plugin API doesn't
expose the host's instruction resolver.

<details>
<summary>Plugin entry points and startup</summary>

Each package exports `{ id, server, setup }` from the same entry point.
OpenCode 1.x from 1.19.5 calls `server`. OpenCode 2.x from 2.2.2 calls
`setup`, which replaces the built-in tool of the same name. The packages use
`@opencode/plugin` only for types.

All three plugins load `effect` only when needed. `glob` also defers loading
`which` and `proper-lockfile`. In an earlier measurement, cold start for
`read` dropped from about 260 ms to about 70 ms.

</details>

## Benchmarks

<details>
<summary>Grep 2.2.0: how the result limit affects model context</summary>

[PR #29](https://github.com/dhaern/better-opencode-tools/pull/29) compared
90 content searches across llama.cpp, OpenCode and Ollama. Lowering
`max_results` from 500 to 300 reduced the average number of visible tokens
from **5,167 to 4,242** per search (17.9% fewer). Seven of the 90 searches
hit the 300-result limit without hitting the old one.

Excluding very broad search terms, the results included the target line
98.1% of the time at 500 and 96.1% at 300. This measures how much the model
sees, not how fast the search runs.

</details>

### Timings: plugins 2.0.0 vs. OpenCode 2.5.1

These tables compare the three plugins with the built-in tools on two
machines using the same files. Times are in milliseconds. Lower is better.

The bgrep column used a local patch. Both search plugins added native bgrep
support in 2.1.0. Only `grep` moved to 2.2.0. The timings below predate those
changes. See [Releases](https://github.com/dhaern/better-opencode-tools/releases)
for notes on each version.

<details>
<summary>Method, machines and fixtures</summary>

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

</details>

<details>
<summary>Read: text, large logs and directory listings</summary>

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

Reading deep into the 13 MB log, from a positive offset or from the end, was
1.7× to 2× faster than the built-in on both machines. Other file reads took
at most 2.2 ms on both sides, except the built-in on the 300 KB line under
Linux, whose runs ranged from 1.2 to 11.7 ms. The 2,000-line file and the
5,000-entry directory were a tie or slightly in favor of the built-in.

</details>

<details>
<summary>Grep: full scans and searches capped at 100 results</summary>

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

</details>

<details>
<summary>Glob: 100 unsorted paths vs. the plugin defaults</summary>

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

</details>

These figures leave out the host and the model, which add their own latency in a
real session.

## Development

See [Contributing](./CONTRIBUTING.md) for prerequisites. From the repository root:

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

Bugs, feature requests and questions go through the
[issue forms](https://github.com/dhaern/better-opencode-tools/issues/new/choose).
A workflow adds the plugin label and requests missing details.

## Credits

Thanks to [`oh-my-opencode-slim`](https://github.com/alvinunreal/oh-my-opencode-slim)
for pushing the OpenCode plugin ecosystem forward and inspiring part of the
standalone direction taken here. It is worth trying if you want a broader plugin
setup.

[MITNC-1.0 license](./LICENSE)

For language server navigation and diagnostics after edits in OpenCode V2, try [opencode-lsp-reborn](https://github.com/dhaern/opencode-lsp-reborn).
