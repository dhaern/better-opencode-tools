import { describe, expect, test } from 'bun:test';
import {
  MAX_LINE_LENGTH,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_CHARS,
  OUTPUT_CAPPED_NOTE,
} from './constants';
import { buildDirectoryFooter, readDirectory } from './directory-reader';
import { renderTextResult } from './formatter';
import { createOutputBudget, normalizeReadArgs } from './limits';

const text = (
  startLine: number,
  content: string,
  firstTruncatedLine?: number,
) => ({
  kind: 'text' as const,
  path: '/tmp/boundary.txt',
  lines: content.split('\n'),
  startLine,
  endLine: startLine + content.split('\n').length - 1,
  totalLines: undefined,
  hasMore: true,
  truncatedByBytes: true,
  firstTruncatedLine,
});

// Independent candidate oracle: tune the next line to exceed the exact
// numbered-prefix budget by one character (including footer and notes).
function candidate(
  startLine: number,
  lines: string[],
  firstTruncatedLine?: number,
): string {
  const end = startLine + lines.length - 1;
  return [
    '<path>/tmp/boundary.txt</path>',
    '<type>file</type>',
    `<content>\n${lines.map((line, index) => `${startLine + index}: ${line}`).join('\n')}\n</content>`,
    `(Showing lines ${startLine}-${end}. Use offset=${end + 1} to continue.)`,
    ...(firstTruncatedLine !== undefined && firstTruncatedLine <= end
      ? [`(One or more lines were truncated to ${MAX_LINE_LENGTH} characters.)`]
      : []),
    OUTPUT_CAPPED_NOTE,
  ].join('\n');
}

function tunedWindow(startLine: number, firstTruncatedLine?: number) {
  const lines = ['x', '', 'end'];
  const base = candidate(startLine, lines.slice(0, 2), firstTruncatedLine);
  lines[1] = 'a'.repeat(MAX_OUTPUT_CHARS + 1 - base.length);
  return text(startLine, lines.join('\n'), firstTruncatedLine);
}

describe('exact text footer boundaries', () => {
  test('clamps invalid limits but keeps signed and coerced offsets', () => {
    expect(
      normalizeReadArgs({ filePath: 'a', offset: -4, limit: Infinity }),
    ).toEqual({ filePath: 'a', offset: -4, limit: 4096 });
    expect(
      normalizeReadArgs({ filePath: 'b', offset: '10.9', limit: '25' } as any),
    ).toMatchObject({ offset: 10, limit: 25 });
  });

  test('counts separators, framing and caps at the exact character boundary', () => {
    const budget = createOutputBudget();
    expect(budget.tryAdd('a'.repeat(MAX_OUTPUT_CHARS - 1))).toBe(true);
    expect(budget.tryAdd('b')).toBe(false);
    expect(createOutputBudget().tryAdd('é'.repeat(MAX_OUTPUT_CHARS))).toBe(
      true,
    );
    const page = {
      ...text(1, ''),
      hasMore: false,
      totalLines: 1,
      truncatedByBytes: false,
    };
    const blank = renderTextResult(page).output;
    expect(blank).toContain('<content>\n1: \n</content>');
    const exact = renderTextResult({
      ...page,
      lines: ['a'.repeat(MAX_OUTPUT_CHARS - blank.length)],
    });
    expect(exact.output).toHaveLength(MAX_OUTPUT_CHARS);
    expect(exact.truncated).toBe(false);
    const tuned = tunedWindow(8);
    tuned.lines[1] = tuned.lines[1].slice(1);
    const trimmed = renderTextResult(tuned);
    expect(trimmed.endLine).toBe(9);
    expect(trimmed.output).toHaveLength(MAX_OUTPUT_CHARS);
  });

  test('escapes only the path, retaining literal whitespace and markup across 9999→10000', () => {
    const result = renderTextResult({
      ...text(9998, 'alpha\n\n  <beta>&  \n'),
      path: '<unsafe>&\nfile',
    });
    expect(result.output).toContain('<path>&lt;unsafe&gt;&amp;\\nfile</path>');
    expect(result.output).toContain(
      '<content>\n9998: alpha\n9999: \n10000:   <beta>&  \n10001: \n</content>',
    );
    expect(result.output).toContain('Use offset=10002');
  });
  for (const startLine of [8, 98]) {
    test(`counts both end and next-offset digits when ${startLine + 1} crosses a decimal width`, () => {
      const result = renderTextResult(tunedWindow(startLine));
      expect(result.endLine).toBe(startLine);
      expect(result.truncatedByBytes).toBe(true);
      expect(result.output.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
    });
  }

  test('counts end-line digits at the 9→10 transition', () => {
    const result = renderTextResult(tunedWindow(9));
    expect(result.endLine).toBe(9);
    expect(result.output.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
  });

  test('counts a visible truncated-line note before accepting a line', () => {
    const result = renderTextResult(tunedWindow(1, 2));
    expect(result.endLine).toBe(1);
    expect(result.truncatedByLineLength).toBe(false);
    expect(result.output.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
  });

  test('caps UTF-8 bytes even when an untruncated full window has hasMore=false', () => {
    const base = {
      ...text(1, ''),
      hasMore: false,
      truncatedByBytes: false,
      totalLines: 1,
    };
    const overhead = Buffer.byteLength(renderTextResult(base).output);
    const byteCount = MAX_OUTPUT_BYTES + 1 - overhead;
    const content = `${'€'.repeat(Math.floor(byteCount / 3))}${'a'.repeat(byteCount % 3)}`;
    const rendered = renderTextResult({ ...base, lines: [content] });
    expect(rendered.hasMore).toBe(true);
    expect(rendered.truncatedByBytes).toBe(true);
    expect(Buffer.byteLength(rendered.output)).toBeLessThanOrEqual(
      MAX_OUTPUT_BYTES,
    );
  });
});

const directory = '/tmp/boundary-directory';
const dirent = { isDirectory: () => false, isSymbolicLink: () => false } as any;
async function readEntries(names: string[]) {
  return readDirectory(directory, 1, 16384, {
    scanDirectoryEntries: async () => ({
      entries: names.map((name) => ({ name, ...dirent })),
      totalEntries: names.length,
      totalEntriesKnown: true,
    }),
  });
}

describe('exact directory footer boundaries', () => {
  test('budgets escaped names with the partial footer and cap note', async () => {
    const name = '&< >\n'.repeat(15);
    const result = await readEntries(Array(3000).fill(name));
    expect(result.truncatedByBytes).toBe(true);
    const length = result.formattedOutput.length;
    expect(length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
    expect(MAX_OUTPUT_CHARS - length).toBeLessThan(
      '&amp;&lt; &gt;\\n'.repeat(15).length + 1,
    );
    expect(result.formattedOutput).toEndWith(
      `Use offset=${result.entries.length + 1} to continue.)\n${OUTPUT_CAPPED_NOTE}`,
    );
  });
  test('retains a whole page whose footer fits the character cap exactly', async () => {
    const footer = buildDirectoryFooter({
      offset: 1,
      entriesCount: 1,
      totalEntries: 1,
      hasMore: false,
      truncatedByBytes: false,
    });
    const empty = `<path>${directory}</path>\n<type>directory</type>\n<entries>\n\n</entries>\n${footer}`;
    const name = 'a'.repeat(MAX_OUTPUT_CHARS - empty.length);
    const result = await readEntries([name]);
    expect(result.entries).toEqual([name]);
    expect(result.truncatedByBytes).toBe(false);
    expect(result.hasMore).toBe(false);
    expect(result.formattedOutput.length).toBe(MAX_OUTPUT_CHARS);
  });

  test('caps a multibyte directory entry on bytes before characters', async () => {
    const name = '€'.repeat(200_000);
    const result = await readEntries([name]);
    expect(result.entries).toHaveLength(0);
    expect(result.truncatedByBytes).toBe(true);
    expect(result.hasMore).toBe(false);
    expect(result.formattedOutput).toContain(
      'Entry 1 exceeds budget. End of directory.',
    );
    const partial = await readEntries([name, '🦊']);
    expect(partial.hasMore).toBe(true);
    expect(partial.formattedOutput).toContain(
      'Entry 1 exceeds budget. Use offset=2',
    );
    expect(Buffer.byteLength(result.formattedOutput)).toBeLessThanOrEqual(
      MAX_OUTPUT_BYTES,
    );
  });
});
