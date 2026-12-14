import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { testHost } from '@better-opencode/internal/test/host';
import plugin from '../index';

const { temp, registered } = testHost(plugin);

test('exports both entrypoints and registers the glob schema and defaults', async () => {
  expect(plugin.id).toBe('opencode-betterglob');
  expect(typeof plugin.server).toBe('function');
  const { tool, jsonSchema, parse } = await registered(temp());
  expect(tool.name).toBe('glob');
  expect(jsonSchema.input()).toHaveProperty(
    'properties.pattern.description',
    'The glob pattern to match files against',
  );
  expect((await parse({ pattern: '*.txt' })).limit).toBe(500);
});

test('asks for the glob and external project and returns the count', async () => {
  const external = temp();
  mkdirSync(path.join(external, '.hg'));
  const nested = path.join(external, 'nested');
  mkdirSync(nested);
  writeFileSync(path.join(nested, 'sample.txt'), 'needle\n');
  const { tool, asks, toolCtx } = await registered(temp());
  const result = await tool.execute(
    { pattern: '*.txt', path: nested },
    toolCtx,
  );
  expect(asks[0]).toMatchObject({
    action: 'glob',
    resources: ['*.txt'],
    save: ['*'],
  });
  expect(asks[1]).toMatchObject({
    action: 'external_directory',
    resources: [path.join(nested, '*').replaceAll('\\', '/')],
    save: [path.join(external, '*').replaceAll('\\', '/')],
  });
  expect(result.content).toContain('sample.txt');
  expect(result.metadata).toMatchObject({ count: 1, search_truncated: false });
  expect(result.metadata).not.toHaveProperty('truncated');
});
