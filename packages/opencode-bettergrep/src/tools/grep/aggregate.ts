import { CONTEXT_BUFFER_MULTIPLIER, MAX_LINE_LENGTH } from './constants';
import { decodeRgPayload } from './json-stream';
import {
  buildPathFromBytes,
  capRawLine,
  escapeBinaryText,
  normalizeDisplayText,
} from './path-utils';
import { appendContextLine, createFileMatch } from './result-utils';
import type {
  GrepContextLine,
  GrepFileMatch,
  GrepMatch,
  GrepSummaryData,
  NormalizedGrepInput,
  RgContextEvent,
  RgEndEvent,
  RgJsonEvent,
  RgMatchEvent,
  RgPathPayload,
  RgSummaryEvent,
} from './types';

interface GrepAggregateSnapshot {
  files: GrepFileMatch[];
  totalMatches: number;
  totalFiles: number;
  limitReached: boolean;
  summary?: GrepSummaryData;
}

interface InternalFileState extends GrepFileMatch {
  beforeBuffer: GrepContextLine[];
}

type ResolvedPathInfo = ReturnType<typeof buildPathFromBytes>;

type Summary = RgSummaryEvent['data'];

export interface RootHistory {
  seen: Set<string>;
  summaries: Summary[];
}

function addTime(times: Array<Summary['elapsed_total']>) {
  let ns = 0;
  for (const time of times) {
    if (!time) return;
    ns += time.secs * 1e9 + time.nanos;
  }
  if (!Number.isFinite(ns)) return;
  return {
    secs: Math.floor(ns / 1e9),
    nanos: ns % 1e9,
    human: `${(ns / 1e9).toFixed(6)}s`,
  };
}

function summary({ elapsed_total: elapsed, stats }: Summary): GrepSummaryData {
  return {
    elapsedTotalMs:
      elapsed && Math.round(elapsed.secs * 1000 + elapsed.nanos / 1e6),
    elapsedTotalHuman: elapsed?.human,
    stats,
  };
}

export function sumSummaries(parts: Summary[]): GrepSummaryData | undefined {
  // Round once after summing rg's nanoseconds, not once per short process.
  const elapsed_total = addTime(parts.map((part) => part.elapsed_total));
  if (!elapsed_total) return;
  const totals: Record<string, number> = {};
  for (const { stats } of parts) {
    for (const [key, value] of Object.entries(stats ?? {})) {
      if (typeof value === 'number') totals[key] = (totals[key] ?? 0) + value;
    }
  }
  const elapsed = addTime(parts.map((part) => part.stats?.elapsed));
  return summary({
    elapsed_total,
    stats: { ...totals, ...(elapsed && { elapsed }) },
  });
}

function trimLineEnd(text: string): string {
  const normalized = normalizeDisplayText(text);
  return normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
}

function matchLine({ lines, submatches }: RgMatchEvent['data']): string {
  const text = decodeRgPayload(lines);
  const first = submatches[0];
  let at = first?.start ?? 0;
  if (at > 0 && text.length * 4 > MAX_LINE_LENGTH) {
    // rg counts bytes; the preview uses UTF-16 indices or escaped binary text.
    if (lines.bytes) {
      at = escapeBinaryText(
        Buffer.from(lines.bytes, 'base64').subarray(0, at),
      ).length;
    } else if (Buffer.byteLength(text) !== text.length) {
      at = new TextEncoder().encodeInto(text, new Uint8Array(at)).read;
    }
  }
  return trimLineEnd(capRawLine(text, at, first?.match.text?.length));
}

export class GrepAggregator {
  private readonly files = new Map<string, InternalFileState>();
  private readonly pathInfoCache = new Map<string, ResolvedPathInfo>();
  private totalMatches = 0;
  private limitReached = false;
  private stopReady = false;
  private duplicate = false;
  private drainKey?: string;
  private summary?: GrepSummaryData;

  constructor(
    private readonly input: Pick<
      NormalizedGrepInput,
      'afterContext' | 'beforeContext' | 'cwd' | 'maxResults'
    >,
    private readonly roots?: RootHistory,
  ) {}

  consume(event: RgJsonEvent): void {
    switch (event.type) {
      case 'begin': {
        // Overlapping roots emit a second entire group, including context.
        const key =
          event.data.path && this.resolvePathInfo(event.data.path).pathKey;
        this.duplicate =
          !!key && (this.files.has(key) || !!this.roots?.seen.has(key));
        break;
      }
      case 'match':
        if (!this.duplicate) this.consumeMatch(event);
        break;
      case 'context':
        if (!this.duplicate) this.consumeContext(event);
        break;
      case 'summary':
        if (this.roots) this.roots.summaries.push(event.data);
        else this.summary = summary(event.data);
        break;
      case 'end':
        this.consumeEnd(event);
        break;
      default:
        break;
    }
  }

  isFull(): boolean {
    return this.stopReady;
  }

  snapshot(): GrepAggregateSnapshot {
    const files = Array.from(this.files.values())
      .filter((file) => file.matches.length > 0)
      .map(({ beforeBuffer: _beforeBuffer, ...file }) => file);

    return {
      files,
      totalMatches: this.totalMatches,
      totalFiles: files.length,
      limitReached: this.limitReached,
      summary: this.summary,
    };
  }

  private consumeMatch(event: RgMatchEvent): void {
    const pathInfo = this.resolvePathInfo(event.data.path);
    if (this.limitReached) {
      if (pathInfo.pathKey === this.drainKey) {
        this.appendDrainMatchAsAfterContext(pathInfo.pathKey, event);
        return;
      }

      this.stopReady = true;
      return;
    }

    const fileState = this.getFileState(pathInfo);

    const before =
      this.input.beforeContext > 0
        ? fileState.beforeBuffer
            .filter((line) => line.lineNumber < event.data.line_number)
            .slice(-this.input.beforeContext)
        : [];

    const match: GrepMatch = {
      lineNumber: event.data.line_number,
      lineText: matchLine(event.data),
      submatches: event.data.submatches.map((submatch) =>
        decodeRgPayload(submatch.match),
      ),
      before,
      after: [],
    };

    fileState.matches.push(match);
    fileState.matchCount += 1;
    fileState.beforeBuffer = [];
    this.totalMatches += 1;

    if (this.totalMatches >= this.input.maxResults) {
      this.limitReached = true;
      if (this.input.afterContext > 0) this.drainKey = pathInfo.pathKey;
      else this.stopReady = true;
    }
  }

  private appendDrainMatchAsAfterContext(
    pathKey: string,
    event: RgMatchEvent,
  ): void {
    const fileState = this.files.get(pathKey);
    const lastMatch = fileState?.matches[fileState.matches.length - 1];
    if (!fileState || !lastMatch) {
      this.stopReady = true;
      return;
    }

    appendContextLine(
      lastMatch.after,
      {
        lineNumber: event.data.line_number,
        text: matchLine(event.data),
      },
      this.input.afterContext,
      true,
      true,
    );

    if (lastMatch.after.length >= this.input.afterContext) {
      this.stopReady = true;
    }
  }

  private consumeContext(event: RgContextEvent): void {
    if (this.input.beforeContext <= 0 && this.input.afterContext <= 0) {
      return;
    }

    if (
      (!event.data.path?.text && !event.data.path?.bytes) ||
      typeof event.data.line_number !== 'number'
    ) {
      return;
    }

    const pathInfo = this.resolvePathInfo(event.data.path);
    const fileState = this.getFileState(pathInfo);
    const contextLine = {
      lineNumber: event.data.line_number,
      text: trimLineEnd(capRawLine(decodeRgPayload(event.data.lines))),
    };

    if (this.input.beforeContext > 0) {
      appendContextLine(
        fileState.beforeBuffer,
        contextLine,
        this.input.beforeContext * CONTEXT_BUFFER_MULTIPLIER,
        false,
        true,
      );
    }

    const lastMatch = fileState.matches[fileState.matches.length - 1];
    if (
      lastMatch &&
      this.input.afterContext > 0 &&
      contextLine.lineNumber > lastMatch.lineNumber
    ) {
      appendContextLine(
        lastMatch.after,
        contextLine,
        this.input.afterContext,
        true,
        true,
      );

      if (
        this.drainKey === pathInfo.pathKey &&
        lastMatch.after.length >= this.input.afterContext
      ) {
        this.stopReady = true;
      }
    }
  }

  private consumeEnd(event: RgEndEvent): void {
    if (
      this.drainKey &&
      (!event.data.path ||
        this.resolvePathInfo(event.data.path).pathKey === this.drainKey)
    ) {
      this.stopReady = true;
    }
  }

  private getFileState(pathInfo: ResolvedPathInfo): InternalFileState {
    let fileState = this.files.get(pathInfo.pathKey);
    if (!fileState) {
      fileState = {
        ...createFileMatch({
          file: pathInfo.displayPath,
          absolutePath: pathInfo.absolutePath,
          replayPath: pathInfo.replayPath,
          nonUtf8Path: pathInfo.nonUtf8Path,
          pathKey: pathInfo.pathKey,
        }),
        beforeBuffer: [],
      };
      this.files.set(pathInfo.pathKey, fileState);
    }

    return fileState;
  }

  private resolvePathInfo(payload: RgPathPayload): ResolvedPathInfo {
    // Every event of a file repeats its path payload: resolve once per
    // distinct file instead of once per match and context line.
    const cacheKey =
      payload?.bytes != null
        ? `b:${payload.bytes}`
        : `t:${payload?.text ?? ''}`;
    const cached = this.pathInfoCache.get(cacheKey);
    if (cached) return cached;

    // Both payload shapes funnel through the single bytes factory: the text
    // branch is exactly its UTF-8 case.
    const pathInfo = buildPathFromBytes(
      payload?.bytes
        ? Buffer.from(payload.bytes, 'base64')
        : Buffer.from(payload?.text ?? '', 'utf8'),
      this.input.cwd,
    );
    this.pathInfoCache.set(cacheKey, pathInfo);
    return pathInfo;
  }
}
