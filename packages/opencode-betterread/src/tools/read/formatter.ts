import path from 'node:path';
import {
  ATTACHMENT_DATA_URL_NOTE,
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_CHARS,
  OUTPUT_CAPPED_NOTE,
} from './constants';
import { LEGACY_OUTPUT_LIMITS, type ReadOutputLimits } from './limits';
import type {
  DirectoryReadResult,
  ImageInfoResult,
  NotebookReadResult,
  PdfReadResult,
  TextReadResult,
} from './types';

const LINE_TRUNCATED_NOTE = `(One or more lines were truncated to ${MAX_LINE_LENGTH} characters.)`;

export type RenderedTextResult = {
  output: string;
  preview: string;
  truncated: boolean;
  hasMore: boolean;
  truncatedByBytes: boolean;
  truncatedByLineLength: boolean;
  startLine: number;
  endLine: number;
};

export function escapeStructuredTagValue(value: string): string {
  return value
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

// Like escapeStructuredTagValue, but also escapes backslashes so the \r/\n
// escapes stay unambiguous on a single line.
export function escapeStructuredSingleLineValue(value: string): string {
  return escapeStructuredTagValue(value.replaceAll('\\', '\\\\'));
}

function formatFooter(
  start: number,
  end: number,
  total: number | undefined,
  hasMore: boolean,
): string {
  if (end < start) {
    if (total === 0 && !hasMore) return '(End of file - 0 lines)';
    if (total !== undefined && start >= total)
      return `(Line ${start} exceeds budget. End of file.)`;
    return `(Line ${start} exceeds budget. Use offset=${start + 1} to continue.)`;
  }
  if (total !== undefined && !hasMore) {
    return `(End of file - showing lines ${start}-${end} of ${total})`;
  }
  return `(Showing lines ${start}-${end}. Use offset=${end + 1} to continue.)`;
}

// A complete page can fit even when its shorter prefix with a cap note would not.
export function renderPage(
  displayPath: string,
  type: 'file' | 'notebook' | 'directory',
  lines: string[],
  footer: (count: number, capped: boolean) => string,
  { maxBytes, maxLines }: ReadOutputLimits,
) {
  const directory = type === 'directory';
  const tag = directory ? 'entries' : 'content';
  const header = `<path>${escapeStructuredTagValue(displayPath)}</path>\n<type>${type}</type>\n<${tag}>\n`;
  const close = `</${tag}>\n`;
  let chars = header.length + close.length;
  let bytes = Buffer.byteLength(header) + close.length;
  const fits = (count: number, tail: string) => {
    // Directory listings keep a blank row even on an empty page.
    const blank = Number(directory && count === 0);
    return (
      chars + blank + tail.length <= MAX_OUTPUT_CHARS &&
      bytes + blank + tail.length <= Math.min(maxBytes, MAX_OUTPUT_BYTES) &&
      4 + count + blank + tail.split('\n').length <= maxLines
    );
  };
  let count = 0;
  for (const line of lines) {
    chars += line.length + 1;
    bytes += Buffer.byteLength(line) + 1;
    count++;
    if (chars > MAX_OUTPUT_CHARS || bytes > maxBytes || count + 5 > maxLines)
      break;
  }
  let tail = footer(count, false);
  const capped =
    (count > 0 || !directory) && (count < lines.length || !fits(count, tail));
  if (capped) {
    do {
      if (count > 0) {
        const line = lines[--count];
        chars -= line.length + 1;
        bytes -= Buffer.byteLength(line) + 1;
      }
      tail = footer(count, true);
    } while (count > 0 && !fits(count, tail));
  }
  const visible = lines.slice(0, count);
  const body = count || directory ? `${visible.join('\n')}\n` : '';
  return { output: header + body + close + tail, visible, capped };
}

export function renderTextResult(
  result: TextReadResult | NotebookReadResult,
  outputLimits: ReadOutputLimits = LEGACY_OUTPUT_LIMITS,
): RenderedTextResult {
  const { startLine, totalLines } = result;
  const truncatedLineShown = (count: number): boolean =>
    result.firstTruncatedLine === undefined
      ? result.truncatedByLineLength
      : count > 0 && result.firstTruncatedLine < startLine + count;
  const { output, visible, capped } = renderPage(
    result.path,
    result.kind === 'notebook' ? 'notebook' : 'file',
    result.lines.map((line, i) => `${startLine + i}: ${line}`),
    (count, trimmed) =>
      [
        formatFooter(
          startLine,
          startLine + count - 1,
          totalLines,
          trimmed || result.hasMore,
        ),
        ...(truncatedLineShown(count) ? [LINE_TRUNCATED_NOTE] : []),
        ...(trimmed || result.truncatedByBytes ? [OUTPUT_CAPPED_NOTE] : []),
      ].join('\n'),
    outputLimits,
  );
  const hasMore = capped || result.hasMore;
  const truncatedByBytes = capped || result.truncatedByBytes;
  const truncatedByLineLength = truncatedLineShown(visible.length);
  return {
    startLine,
    output,
    preview: visible.slice(0, 20).join('\n'),
    truncated: hasMore || truncatedByBytes || truncatedByLineLength,
    hasMore,
    truncatedByBytes,
    truncatedByLineLength,
    endLine: startLine + visible.length - 1,
  };
}

export function formatImageInfoResult(result: ImageInfoResult): string {
  return [
    `<path>${escapeStructuredTagValue(result.path)}</path>`,
    '<type>image</type>',
    `<mime>${escapeStructuredTagValue(result.mime)}</mime>`,
    `<size>${result.sizeBytes}</size>`,
    ...(result.width !== undefined && result.height !== undefined
      ? [`<dimensions>${result.width}x${result.height}</dimensions>`]
      : []),
    `Image metadata extracted: ${escapeStructuredSingleLineValue(
      path.basename(result.path),
    )}`,
  ].join('\n');
}

export function formatPdfResult(result: PdfReadResult): string {
  return [
    `<path>${escapeStructuredTagValue(result.path)}</path>`,
    '<type>pdf</type>',
    ...(result.pageCount !== undefined
      ? [`<page_count>${result.pageCount}</page_count>`]
      : []),
    ATTACHMENT_DATA_URL_NOTE,
  ].join('\n');
}

export function escapeDirectoryEntry(entry: string): string {
  return /[\\\r\n&<>]/.test(entry)
    ? escapeStructuredSingleLineValue(entry)
    : entry;
}

type MetadataPath = { filePath: string; realPath?: string };

export function buildStaticMetadata(
  input: MetadataPath & { kind: string },
  preview: string,
  truncated: boolean,
): Record<string, unknown> {
  return {
    enhancedBy: 'opencode-betterread',
    enhancedPath: input.filePath,
    resolved_path: input.filePath,
    ...(input.realPath && input.realPath !== input.filePath
      ? { real_path: input.realPath }
      : {}),
    kind: input.kind,
    loaded: [],
    preview,
    truncated,
  };
}

export function buildTextMetadata(
  input: MetadataPath,
  result: TextReadResult | NotebookReadResult,
  rendered: RenderedTextResult,
): Record<string, unknown> {
  return {
    ...buildStaticMetadata(
      { ...input, kind: result.kind },
      rendered.preview,
      rendered.truncated,
    ),
    start_line: rendered.startLine,
    end_line: rendered.endLine,
    total_lines: result.totalLines,
    has_more: rendered.hasMore,
    truncated_by_bytes: rendered.truncatedByBytes,
    truncated_by_line_length: rendered.truncatedByLineLength,
    ...(result.kind === 'notebook' ? { notebookMode: result.mode } : {}),
  };
}

export function buildDirectoryMetadata(
  input: MetadataPath,
  result: DirectoryReadResult,
): Record<string, unknown> {
  return {
    ...buildStaticMetadata(
      { ...input, kind: result.kind },
      result.entries.slice(0, 20).map(escapeDirectoryEntry).join('\n'),
      result.hasMore || result.truncatedByBytes,
    ),
    offset: result.offset,
    limit: result.limit,
    total_entries: result.totalEntries,
    total_entries_known: result.totalEntriesKnown,
    ...(result.totalEntriesKnown
      ? {}
      : { scanned_entries: result.totalEntries }),
    entry_count: result.entries.length,
    has_more: result.hasMore,
    truncated_by_bytes: result.truncatedByBytes,
  };
}

export function buildPdfMetadata(
  input: MetadataPath,
  result: PdfReadResult,
): Record<string, unknown> {
  return {
    ...buildStaticMetadata(
      { ...input, kind: result.kind },
      result.pageCount !== undefined
        ? `PDF metadata extracted (${result.pageCount} pages)`
        : 'PDF metadata extracted',
      false,
    ),
    page_count: result.pageCount,
    attachment_support: 'embedded',
    attachment_note: ATTACHMENT_DATA_URL_NOTE,
  };
}

export function buildImageMetadata(
  input: MetadataPath,
  result: ImageInfoResult,
): Record<string, unknown> {
  return {
    ...buildStaticMetadata(
      { ...input, kind: result.kind },
      `Image metadata extracted: ${escapeStructuredSingleLineValue(result.path)}`,
      false,
    ),
    mime: result.mime,
    size_bytes: result.sizeBytes,
    width: result.width,
    height: result.height,
    attachment_support: 'embedded',
    attachment_note: ATTACHMENT_DATA_URL_NOTE,
  };
}
