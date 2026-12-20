# opencode-betterread

[Better OpenCode Tools](https://github.com/dhaern/better-opencode-tools) · [npm](https://www.npmjs.com/package/opencode-betterread) · [MITNC-1.0](https://github.com/dhaern/better-opencode-tools/blob/main/LICENSE)

Read from the end of a log or page through a large file with OpenCode's
existing `read` tool ID. The plugin numbers lines and gives the next offset
when a local file or directory listing exceeds the output budget.

## Install

**OpenCode 2.x** (from 2.2.2): add this entry to `plugins` in `opencode.json`
or `opencode.jsonc`:

```json
{
  "plugins": ["opencode-betterread"]
}
```

**OpenCode 1.x** (from 1.19.5) uses `plugin` instead:

```json
{
  "plugin": ["opencode-betterread"]
}
```

For a manual npm install:

```bash
npm install opencode-betterread
```

For a local checkout, clone the repository, run `bun install` and
`bun run build` at the root, then point the entry at
`file:///path/to/better-opencode-tools/packages/opencode-betterread`.

## Read from the end of a file

Pass these arguments to `read` on OpenCode 2.x. On 1.x, use `filePath`
instead of `path`. Local paths can be absolute, session-relative or start
with `~/`.

```json
{
  "path": "build.log",
  "offset": -5,
  "limit": 2
}
```

In a 100-line log, this returns lines 96 and 97. A negative `offset` counts
from the end, then `limit` reads forward. With fewer than five lines, the
read starts at line 1. An offset of 0 also starts at line 1. Directories
reject negative offsets.

To find files first, use [opencode-betterglob](https://www.npmjs.com/package/opencode-betterglob).
To locate a line by its contents, use [opencode-bettergrep](https://www.npmjs.com/package/opencode-bettergrep).

For parsed notebooks, offsets count lines in the rendered cells and headings.
For plain text and raw notebooks, a negative offset counts lines first, then
reads up to the end of the file observed during that count. Lines appended
between the two passes appear on a later read.

## Output budget and continuation

When a read hits the budget, the output ends with the line to resume from:

```
(Showing lines 1-1363. Use offset=1364 to continue.)
```

The host would otherwise cut an oversized result without saying where it stopped,
and the model would have to guess or read the file again. A single line that is
larger than the whole budget is reported by number
(`(Line 12 exceeds budget. Use offset=13 to continue.)`) so the read can move
past it. Long lines carry a truncation note. On OpenCode 2.x, the plugin
reports truncation in metadata so the host preserves the continuation text.

**OpenCode 2.x** reads the local output budget from the plugin options.
Replace the string entry in `plugins` with an object:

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

In older configs using the `[package, options]` form, the same entry is:

```json
{
  "plugin": [
    [
      "opencode-betterread",
      {
        "tool_output": { "max_lines": 4000, "max_bytes": 153600 }
      }
    ]
  ]
}
```

**OpenCode 1.x** reads `tool_output` at the top level, even with a tuple:

```json
{
  "tool_output": {
    "max_lines": 4000,
    "max_bytes": 153600
  }
}
```

Missing or invalid values fall back to 2,000 lines and 51,200 bytes. Betterread
counts the path, type, continuation footer and truncation notes against the
budget when they fit. If the framing and continuation alone exceed the budget,
betterread keeps them, so the output can exceed a very small configured limit.
Two fixed safety ceilings still apply: 262,144 characters and 524,288 bytes.
Calling the exported `createReadTool` without per-instance limits uses the same
2,000-line and 51,200-byte defaults.

## Supported inputs

| Input             | Result                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------- |
| Text and code     | Numbered lines, with offset and limit.                                                  |
| Directories       | Sorted, paginated entries. The total is marked as exact or partially scanned.           |
| Jupyter notebooks | Valid notebooks up to 2 MiB render cell by cell. Larger or malformed ones use raw text. |
| Images            | Dimensions and metadata, plus an embedded attachment.                                   |
| PDFs              | An embedded attachment and a page count when `pdfinfo` can determine it.                |
| Audio and video   | An embedded attachment with the detected MIME type and file size in metadata.           |
| Binary files      | An explicit binary placeholder.                                                         |
| Missing paths     | An error with suggestions when there are close matches.                                 |

Directory entries are sorted by UTF-16 code units, so the listing does not depend
on ICU or on the runtime's locale. Symlinks in the visible window get a trailing
`/` when they point to a directory, as the native tool does.

Betterread checks the file signature before attaching media. The extension
alone is insufficient. Supported audio includes WAV, AIFF/AIFC, MPEG audio,
AAC, Ogg audio, FLAC and M4A. Supported video includes MP4, QuickTime, AVI
and WebM. Matroska and Ogg Theora do not qualify.

Local images, PDFs, audio and video use base64 `data:` URLs. Files larger than
20 MiB return an error. Whether the model can use an attachment depends on the
provider and model.

### Virtual skill files

On OpenCode 2.2.6 and later, use `{"path":"skill://guide/"}` to list a skill
or `{"path":"skill://guide/SKILL.md"}` to read it. Betterread passes these
requests to the previous `read` tool, normally OpenCode's built-in reader.
That reader handles validation, permissions and errors. Betterread never
resolves a `skill://` URI against the local filesystem.

OpenCode 1.x and releases 2.2.2 through 2.2.5 lack the native virtual reader.
On those hosts a `skill://` request returns an error. Local reads still work.

## Permissions and filesystem safety

- In OpenCode 2.x, `read` permission resources are session-relative for
  internal paths and absolute for external paths. The saved read rule is `*`.
  External-directory rules cover the enclosing Git or Mercurial project root,
  or the requested directory when there is no project root.
- For local paths, betterread checks `read` and `external_directory` permissions
  and follows symlinks to check their targets. It rejects paths such as
  `README*.md` when a wildcard would make the permission cover other files.
- File reads open one verified descriptor after the permission prompt, so a target
  that is swapped in the meantime is rejected and not read.
- Special files such as FIFOs are rejected.
- PDF helper output is bounded.

## Benchmark: 1.1.0 vs. OpenCode 1.18.32

Times in milliseconds, lower is better, for the built-in tool from the OpenCode
1.18.32 source and this plugin at 1.1.0. Both were called in process with the same
arguments, on a 4-core Arm Neoverse-N1 VM, over a generated 13 MB log of 200,000
lines and a few generated files. The plugin ran with its default output budget of
2,000 lines or 50 KiB, the same as the built-in tool, and output sizes are close
but not identical, and differ by up to 2× on the single 300 KB line. Each figure is
a median across separate runs of the suite: 5 for the built-in tool and 4 for the
plugin (Bun 1.4.2 and Bun 1.3.14, two runs each). The two Bun versions differ by about
3 ms at most on every row.

| Case                                   | Built-in | Plugin | Ratio |
| -------------------------------------- | -------: | -----: | ----: |
| Small file, 139 lines                  |      7.7 |    0.9 |  8.2× |
| File of 2,000 lines                    |      7.6 |    1.9 |  4.1× |
| 13 MB log, first window                |      6.4 |    1.8 |  3.7× |
| 13 MB log, 200 lines at offset 150,000 |      330 |     13 | 25.3× |
| Single line of 300 KB                  |      3.8 |    0.6 |  6.2× |
| Minified bundle, 160 KB                |      5.5 |    1.8 |  3.1× |
| Directory of 5,000 entries             |       11 |    9.7 |  1.1× |
| Missing file                           |      0.6 |    0.3 |  2.2× |

The plugin is faster on every case. The gap is smallest on the 5,000-entry
directory (1.1×) and largest when reading 200 lines deep into the 13 MB log.
The [repository benchmark](https://github.com/dhaern/better-opencode-tools#benchmarks)
uses a separate setup: all three plugins at 2.0.0 against OpenCode 2.5.1.

## Known limitations

- Unlike the native reader, betterread does not load nested `AGENTS.md` files
  when you read a file in a subproject. The plugin API does not expose the
  native instruction resolver or enough structured state to reproduce its
  working-directory and deduplication rules.
- The `skill://` version check only recognizes published releases. An older
  checkout reporting `local` or `unknown` may advertise virtual reads even
  though its reader lacks support.
- Virtual reads use the host's defaults and output budgets, even though the
  published JSON Schema shows betterread's local limits.
- For delegated reads, `tool.execute.after` receives `content` and any
  `metadata`, but no structured `output` field.
- PDF metadata extraction is intentionally conservative.
- The plugin replaces the agent-facing `read` tool only. It does not patch
  OpenCode internals.

## Development

```bash
bun run typecheck
bun test
bun run build
bun run check
```
