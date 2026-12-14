import { expect, test } from 'bun:test';
import { open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createTempTracker } from '@better-opencode/internal/test/workspace';
import { MAX_OUTPUT_BYTES, MAX_PARSED_NOTEBOOK_BYTES } from './constants';
import { renderTextResult } from './formatter';
import { readNotebook, shouldParseNotebook } from './notebook-reader';

const { createDir } = createTempTracker();
async function read(contents: unknown, offset = 1, limit = 4096) {
  const file = path.join(createDir(), 'sample.ipynb');
  await writeFile(
    file,
    typeof contents === 'string' ? contents : JSON.stringify(contents),
  );
  const handle = await open(file, 'r');
  try {
    const page = await readNotebook(
      offset,
      limit,
      handle,
      (await handle.stat()).size,
    );
    return { ...page, path: file };
  } finally {
    await handle.close();
  }
}
const notebook = (source: string | string[]) => ({
  cells: [{ cell_type: 'code', source }],
});

test('parses over a million lines just below the byte gate', async () => {
  expect(shouldParseNotebook(MAX_PARSED_NOTEBOOK_BYTES)).toBe(true);
  expect(shouldParseNotebook(MAX_PARSED_NOTEBOOK_BYTES + 1)).toBe(false);
  const raw = `${JSON.stringify(notebook('\n'.repeat(1_048_553)))} `;
  expect(Buffer.byteLength(raw)).toBe(MAX_PARSED_NOTEBOOK_BYTES - 1);
  expect(await read(raw, 1, 2)).toMatchObject({
    mode: 'parsed',
    totalLines: 1_048_554,
    lines: ['# Cell 1 (code)', ''],
  });
  expect(await read({ cells: [] })).toMatchObject({
    mode: 'parsed',
    totalLines: 0,
    endLine: 0,
    hasMore: false,
    lines: [],
  });
});

test('preserves whitespace and counts negative offsets in the rendered cells', async () => {
  const cells = [
    ...notebook(['  alpha  \r', '\r', 'beta  \r']).cells,
    { cell_type: 'markdown', source: 'gamma\n' },
  ];
  expect((await read({ cells })).lines).toEqual([
    '# Cell 1 (code)',
    '  alpha  ',
    '',
    'beta  ',
    '',
    '# Cell 2 (markdown)',
    'gamma',
  ]);
  expect(await read({ cells }, -2, 1)).toMatchObject({
    lines: ['# Cell 2 (markdown)'],
    startLine: 6,
    totalLines: 7,
    hasMore: true,
  });
});

test('budgets multibyte notebook lines and reports truncation only on visible lines', async () => {
  const row = `${'€'.repeat(180)}\n`;
  const json = JSON.stringify(notebook(row.repeat(1200)));
  const exact =
    json + ' '.repeat(MAX_PARSED_NOTEBOOK_BYTES - Buffer.byteLength(json));
  expect(Buffer.byteLength(exact)).toBe(MAX_PARSED_NOTEBOOK_BYTES);
  const page = await read(exact);
  expect(page).toMatchObject({
    mode: 'parsed',
    truncatedByBytes: true,
    hasMore: true,
    totalLines: 1201,
  });
  expect(Buffer.byteLength(page.lines.join('\n'))).toBeLessThanOrEqual(
    MAX_OUTPUT_BYTES,
  );
  const rendered = renderTextResult(page);
  const last = Number(
    Array.from(rendered.output.matchAll(/^(\d+): /gm)).at(-1)?.[1],
  );
  expect(last).toBeLessThan(page.endLine);
  expect(rendered).toMatchObject({
    endLine: last,
    hasMore: true,
    truncatedByBytes: true,
  });
  expect(rendered.output).toContain(`Use offset=${last + 1} to continue.`);
  const remaining = MAX_OUTPUT_BYTES - Buffer.byteLength(rendered.output);
  expect(remaining).toBeGreaterThanOrEqual(0);
  expect(remaining).toBeLessThan(Buffer.byteLength(`${last + 1}: ${row}`));

  const long = await read(notebook('x'.repeat(5000)));
  expect(long.firstTruncatedLine).toBe(2);
  expect(long.lines[1]).toEndWith('…');
  expect(renderTextResult(long)).toMatchObject({
    endLine: 2,
    truncatedByLineLength: true,
  });
  const source = Array.from(
    { length: 2070 },
    (_, i) => `${'x'.repeat(i < 200 ? 119 : 118)}\n`,
  );
  source.push('z'.repeat(5000));
  const clipped = await read(notebook(source));
  expect(clipped.firstTruncatedLine).toBe(2072);
  const visible = renderTextResult(clipped);
  expect(visible.endLine).toBeLessThan(2072);
  expect(visible.truncatedByLineLength).toBe(false);
  expect(visible.output).not.toContain('One or more lines were truncated');
});

test('restarts malformed notebooks at byte zero on the verified descriptor', async () => {
  for (const raw of [
    '{not valid json',
    '{"hello":"not a notebook"}',
    '{"cells":[42,null]}',
    '{"cells":[{"cell_type":"code\\nextra"}]}',
  ]) {
    expect(await read(raw)).toMatchObject({
      mode: 'raw-fallback',
      lines: [raw],
    });
  }
});

test('streams oversized notebooks and resolves negative offsets on physical lines', async () => {
  const raw = `{not valid json}\n${'x'.repeat(MAX_PARSED_NOTEBOOK_BYTES + 1)}`;
  expect(await read(raw, 1, 1)).toMatchObject({
    mode: 'raw-fallback',
    lines: ['{not valid json}'],
    totalLines: undefined,
    hasMore: true,
  });
  expect(await read(raw, -1, 1)).toMatchObject({
    mode: 'raw-fallback',
    startLine: 2,
    totalLines: 2,
    truncatedByLineLength: true,
  });
});
