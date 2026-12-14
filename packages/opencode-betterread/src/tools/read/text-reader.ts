import type { FileHandle } from 'node:fs/promises';
import { MAX_LINE_LENGTH } from './constants';
import {
  LEGACY_OUTPUT_LIMITS,
  lineWindow,
  type ReadOutputLimits,
  startLineFor,
} from './limits';
import type { TextReadResult } from './types';

const CHUNK_BYTES = 1024 * 1024;
const LF = 0x0a;
const CR = 0x0d;
// Bytes kept per selected line: enough to decode MAX_LINE_LENGTH + 1 UTF-16
// units from any UTF-8 input, so truncation is decided exactly.
const MAX_LINE_BYTES = (MAX_LINE_LENGTH + 1) * 4;

export type ReadTextOptions = {
  countAll?: boolean;
  size: number;
  outputLimits?: ReadOutputLimits;
};

// Decode only the selected window; count earlier lines on raw CR/LF bytes.
// Positioned reads keep the caller's file descriptor cursor untouched.
export async function readTextWindow(
  handle: FileHandle,
  offset: number,
  limit: number,
  options: ReadTextOptions,
  signal?: AbortSignal,
): Promise<Omit<TextReadResult, 'path'>> {
  signal?.throwIfAborted();
  const { size, countAll = false } = options;
  const outputLimits = options.outputLimits ?? LEGACY_OUTPUT_LIMITS;
  // Negative offsets count first. Index just the first separator per block,
  // keyed by the number of lines before it, not by the requested tail size.
  const checkpoints = offset < 0 ? new Map<number, number>() : undefined;
  let window = checkpoints
    ? undefined
    : lineWindow(offset, limit, outputLimits);
  let total: number | undefined;
  let eof = Infinity;
  const buffer = Buffer.allocUnsafe(
    Math.min(CHUNK_BYTES, Math.max(size + 1, 64 * 1024)),
  );
  const prefix = Buffer.allocUnsafe(MAX_LINE_BYTES);
  let partBytes = 0;
  let lines = 0;
  let lineOpen = false;
  let skipLF = false;
  let position = 0;

  const finishLine = (): void => {
    lines += 1;
    lineOpen = false;
    if (!window || lines < offset || window.full) return;
    window.add(prefix.toString('utf8', 0, partBytes));
    partBytes = 0;
  };

  for (;;) {
    signal?.throwIfAborted();
    const length = Math.min(buffer.length, eof - position);
    const bytesRead =
      length === 0
        ? 0
        : (await handle.read(buffer, 0, length, position)).bytesRead;
    signal?.throwIfAborted();
    if (bytesRead === 0) {
      if (lineOpen) finishLine();
      if (window) {
        if (total !== undefined && lines < offset)
          throw new Error(
            'File changed while reading: the requested lines no longer exist',
          );
        const result = window.finish(lines);
        if (!countAll && !checkpoints && result.truncatedByBytes)
          result.totalLines = undefined;
        return { kind: 'text', ...result };
      }
      // Appends can extend an unterminated last line as well as add new ones.
      eof = position;
      total = lines;
      offset = startLineFor(offset, total);
      window = lineWindow(
        offset,
        Math.min(limit, total - offset + 1),
        outputLimits,
      );
      if (total === 0) return { kind: 'text', ...window.finish(total) };
      lines = position = 0;
      skipLF = false;
      // Seek to the block containing the separator just before the window.
      for (const [before, byte] of checkpoints ?? []) {
        if (before >= offset - 1) break;
        lines = before;
        position = byte;
      }
      continue;
    }
    const chunk = buffer.subarray(0, bytesRead);
    let index = skipLF && chunk[0] === LF ? 1 : 0;
    skipLF = false;
    const before = lines;
    // Next known break positions; each is searched at most once per chunk
    // position, so LF-only or CR-only input stays linear.
    let nextLF = -2;
    let nextCR = -2;
    while (index < chunk.length) {
      // Any byte at a line start after the window closed proves more input.
      if (!countAll && window && lines >= offset && window.full) {
        return { kind: 'text', ...window.finish(total) };
      }
      if (nextLF !== -1 && nextLF < index) nextLF = chunk.indexOf(LF, index);
      if (nextCR !== -1 && nextCR < index) nextCR = chunk.indexOf(CR, index);
      const brk =
        nextLF === -1
          ? nextCR
          : nextCR === -1
            ? nextLF
            : Math.min(nextLF, nextCR);
      const end = brk === -1 ? chunk.length : brk;
      if (
        window &&
        lines + 1 >= offset &&
        !window.full &&
        partBytes < MAX_LINE_BYTES
      ) {
        partBytes += chunk.copy(prefix, partBytes, index, end);
      }
      if (brk === -1) {
        lineOpen = true;
        break;
      }
      if (!window && lines === before) checkpoints?.set(lines, position + brk);
      finishLine();
      if (total !== undefined && window?.full)
        return { kind: 'text', ...window.finish(total) };
      index = brk + 1;
      if (chunk[brk] === CR) {
        if (index === chunk.length) skipLF = true;
        else if (chunk[index] === LF) index += 1;
      }
    }
    position += bytesRead;
    // A giant line needs only its bounded prefix and its terminating block.
    if (checkpoints && window && partBytes === MAX_LINE_BYTES) {
      if (lines + 1 === total) {
        finishLine();
        return { kind: 'text', ...window.finish(total) };
      }
      position = Math.max(position, checkpoints.get(lines) ?? position);
    }
  }
}
