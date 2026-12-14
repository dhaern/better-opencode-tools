import {
  DEFAULT_DIRECTORY_LIMIT,
  DEFAULT_OFFSET,
  DEFAULT_READ_LIMIT,
  MAX_DIRECTORY_LIMIT,
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_CHARS,
  MAX_READ_LIMIT,
} from './constants';
import type { NormalizedReadArgs, ReadArgs } from './types';

export type ReadOutputLimits = { maxLines: number; maxBytes: number };
export const LEGACY_OUTPUT_LIMITS = {
  maxLines: Infinity,
  maxBytes: MAX_OUTPUT_BYTES,
};
export function hostOutputLimits(config?: unknown): ReadOutputLimits {
  const output = (config as { tool_output?: Record<string, unknown> } | null)
    ?.tool_output;
  const valid = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0
      ? value
      : fallback;
  return {
    maxLines: valid(output?.max_lines, 2000),
    maxBytes: Math.min(MAX_OUTPUT_BYTES, valid(output?.max_bytes, 51_200)),
  };
}

function clampInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const coerced =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(coerced)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(coerced)));
}

export function normalizeReadArgs(input: ReadArgs): NormalizedReadArgs {
  const filePath = (input as { filePath?: unknown }).filePath;
  return {
    filePath: typeof filePath === 'string' ? filePath : '',
    offset:
      clampInteger(
        input.offset,
        DEFAULT_OFFSET,
        Number.MIN_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
      ) || DEFAULT_OFFSET,
    limit: clampInteger(input.limit, DEFAULT_READ_LIMIT, 1, MAX_READ_LIMIT),
  };
}

export function startLineFor(offset: number, total: number) {
  return offset < 0 ? Math.max(1, total + 1 + offset) : offset;
}

export function getDirectoryLimit(limit: number | undefined): number {
  return clampInteger(limit, DEFAULT_DIRECTORY_LIMIT, 1, MAX_DIRECTORY_LIMIT);
}

export function splitLogicalLines(raw: string): string[] {
  if (raw.length === 0) return [];
  const lines = raw.split(/\r\n|\n|\r/);
  if (raw.endsWith('\n') || raw.endsWith('\r')) lines.pop();
  return lines;
}

// Include the newline separator when budgeting each selected line.
export function createOutputBudget(maxBytes = MAX_OUTPUT_BYTES) {
  let chars = 0;
  let bytes = 0;
  let count = 0;
  return {
    tryAdd(line: string): boolean {
      const separatorCost = count === 0 ? 0 : 1;
      const nextChars = chars + separatorCost + line.length;
      if (nextChars > MAX_OUTPUT_CHARS) return false;
      const nextBytes = bytes + separatorCost + Buffer.byteLength(line, 'utf8');
      if (nextBytes > maxBytes) return false;
      chars = nextChars;
      bytes = nextBytes;
      count += 1;
      return true;
    },
  };
}

export function lineWindow(
  startLine: number,
  limit: number,
  { maxLines, maxBytes }: ReadOutputLimits,
) {
  const lines: string[] = [];
  const budget = createOutputBudget(maxBytes);
  const capacity = Math.min(limit, maxLines);
  let truncatedByBytes = false;
  let firstTruncatedLine: number | undefined;
  return {
    get full() {
      return truncatedByBytes || lines.length >= capacity;
    },
    add(line: string) {
      const long = line.length > MAX_LINE_LENGTH;
      const value = long ? `${line.slice(0, MAX_LINE_LENGTH)}…` : line;
      if (!budget.tryAdd(value)) {
        truncatedByBytes = true;
        return;
      }
      if (long) firstTruncatedLine ??= startLine + lines.length;
      lines.push(value);
    },
    finish(totalLines?: number) {
      const endLine = startLine + lines.length - 1;
      return {
        lines,
        startLine,
        endLine,
        totalLines,
        truncatedByBytes,
        truncatedByLineLength: firstTruncatedLine !== undefined,
        firstTruncatedLine,
        hasMore:
          truncatedByBytes || totalLines === undefined || endLine < totalLines,
      };
    },
  };
}
