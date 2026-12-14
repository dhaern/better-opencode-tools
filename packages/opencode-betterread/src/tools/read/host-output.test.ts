import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  createExecutionContext,
  createRepoContext,
} from '@better-opencode/internal/test/host';
import { createTempTracker } from '@better-opencode/internal/test/workspace';
import type { PluginInput } from '@opencode-ai/plugin';
import plugin from '../../index';
import { executeRead } from './engine';
import { hostOutputLimits } from './limits';

const { createDir } = createTempTracker();
async function server(directory: string, tool_output?: object) {
  const hooks = await plugin.server(
    createRepoContext(directory) as PluginInput,
  );
  if (tool_output) await hooks.config?.({ tool_output } as any);
  const ctx = createExecutionContext(directory);
  return async (filePath: string) => {
    const result = await hooks.tool?.read.execute({ filePath }, ctx);
    if (!result || typeof result === 'string')
      throw new Error('Expected structured read');
    return result;
  };
}

test('paginates text, directories and parsed cells inside the host line budget', async () => {
  const dir = createDir();
  const read = await server(dir);
  const source = 'a\n'.repeat(2500);
  writeFileSync(path.join(dir, 'short.txt'), source);
  writeFileSync(
    path.join(dir, 'cells.ipynb'),
    JSON.stringify({ cells: [{ cell_type: 'code', source }] }),
  );
  const listing = path.join(dir, 'listing');
  mkdirSync(listing);
  for (let i = 0; i < 3000; i++)
    writeFileSync(path.join(listing, `entry-${i}`), '');
  for (const name of ['short.txt', listing, 'cells.ipynb']) {
    const { output, metadata } = await read(name);
    expect(output.split('\n').length).toBeLessThanOrEqual(2000);
    expect(output).toContain('Use offset=');
    expect(metadata).toMatchObject({
      has_more: true,
      truncated_by_bytes: true,
    });
    if (name === 'cells.ipynb') expect(metadata?.notebookMode).toBe('parsed');
  }
});

test('keeps invalid config at defaults and isolates a larger instance budget', async () => {
  const dir = createDir();
  const filePath = path.join(dir, 'rows.txt');
  writeFileSync(filePath, `${'x'.repeat(60)}\n`.repeat(900));
  expect(
    hostOutputLimits({ tool_output: { max_lines: 1.5, max_bytes: 2 ** 53 } }),
  ).toEqual({ maxLines: 2000, maxBytes: 51200 });
  const invalid = await server(dir, {
    max_lines: -1,
    max_bytes: 'not-a-number',
  });
  const ample = await server(dir, { max_lines: 4000, max_bytes: 1_000_000 });
  const absent = await server(dir);
  const [short, full, defaults] = await Promise.all([
    invalid(filePath),
    ample(filePath),
    absent(filePath),
  ]);
  expect(short).toEqual(defaults);
  expect(Buffer.byteLength(short.output)).toBeLessThanOrEqual(51200);
  expect(short.output).toContain('Use offset=');
  expect(short.metadata).toMatchObject({
    has_more: true,
    truncated_by_bytes: true,
  });
  expect(full.output.length).toBeGreaterThan(short.output.length);
  const direct = () => executeRead({ directory: dir, args: { filePath } });
  expect(full).toEqual(await direct());
  writeFileSync(filePath, `${'€'.repeat(150)}\n`.repeat(1200));
  expect(await ample(filePath)).toEqual(await direct());
});

test('counts the frame, footer and note and advances past an oversized line', async () => {
  const dir = createDir();
  const filePath = path.join(dir, 'edges.txt');
  writeFileSync(filePath, `${'x'.repeat(300)}\n`.repeat(10));
  const legacy = await executeRead({ directory: dir, args: { filePath } });
  const bytes = Buffer.byteLength(legacy.output);
  const exact = await server(dir, { max_lines: 100, max_bytes: bytes });
  expect(await exact(filePath)).toEqual(legacy);
  const tight = await server(dir, { max_lines: 8, max_bytes: bytes - 1 });
  const { output, metadata } = await tight(filePath);
  expect(output.split('\n').length).toBeLessThanOrEqual(8);
  expect(Buffer.byteLength(output)).toBeLessThan(bytes);
  expect(output).toContain('Use offset=');
  expect(metadata?.truncated_by_bytes).toBe(true);
  const skip = await server(dir, { max_bytes: 250 });
  expect((await skip(filePath)).output).toContain('Use offset=2');
  writeFileSync(filePath, 'x'.repeat(300));
  expect((await skip(filePath)).output).toContain('End of file.)');
});
