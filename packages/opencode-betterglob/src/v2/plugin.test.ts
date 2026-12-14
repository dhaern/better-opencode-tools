import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { testHost } from '@better-opencode/internal/test/host';
import plugin from '../index';

const { temp, registered } = testHost(plugin);

test('exports both host entrypoints', () => {
  expect(plugin.id).toBe('opencode-betterglob');
  expect(typeof plugin.server).toBe('function');
  expect(typeof plugin.setup).toBe('function');
});

test('registers one direct tool with described JSON schema and defaults', async () => {
  const { tool, transforms } = await registered(temp());
  expect(transforms).toBe(1);
  expect(tool.name).toBe('glob');
  expect(tool.options).toEqual({ codemode: false });
  const schema = (tool.input as any)['~standard'];
  expect(
    schema.jsonSchema.input({ target: 'draft-2020-12' }).properties.pattern
      .description,
  ).toBe('The glob pattern to match files against');
  expect(
    schema.jsonSchema.output({ target: 'draft-2020-12' }).properties.pattern
      .description,
  ).toBe('The glob pattern to match files against');
  expect((await schema.validate({ pattern: '*.txt' })).value.limit).toBe(500);
});

test('returns JSON-only metadata and count without output or truncated', async () => {
  const dir = temp();
  writeFileSync(path.join(dir, 'sample.txt'), 'needle\n');
  const { tool, toolCtx } = await registered(dir);
  const result = await tool.execute({ pattern: '*.txt' }, toolCtx);
  expect(result.content).toContain('sample.txt');
  expect(result).not.toHaveProperty('output');
  expect(result.metadata).toStrictEqual(
    JSON.parse(JSON.stringify(result.metadata)),
  );
  expect(result.metadata).toMatchObject({ count: 1, search_truncated: false });
  expect(result.metadata).not.toHaveProperty('truncated');
});

test('sends JSON-only progress metadata', async () => {
  const dir = temp();
  writeFileSync(path.join(dir, 'sample.txt'), 'needle\n');
  const { tool, progress, toolCtx } = await registered(dir);
  await tool.execute({ pattern: '*.txt' }, toolCtx);
  expect(progress[0]).toStrictEqual(JSON.parse(JSON.stringify(progress[0])));
});

test('maps glob permission requests to v2', async () => {
  const dir = temp();
  writeFileSync(path.join(dir, 'sample.txt'), 'needle\n');
  const { tool, asks, toolCtx } = await registered(dir);
  await tool.execute({ pattern: '*.txt' }, toolCtx);
  expect(asks[0].metadata).toStrictEqual(
    JSON.parse(JSON.stringify(asks[0].metadata)),
  );
  expect(asks[0]).toMatchObject({
    action: 'glob',
    resources: ['*.txt'],
    save: ['*'],
    sessionID: 'session',
    agent: 'agent',
    source: { type: 'tool', messageID: 'message', id: 'call' },
  });
});

test('saves external directory permission at its project root', async () => {
  const dir = temp();
  const external = temp();
  mkdirSync(path.join(external, '.hg'));
  mkdirSync(path.join(external, 'nested'));
  writeFileSync(path.join(external, 'nested', 'sample.txt'), 'needle\n');
  const { tool, asks, toolCtx } = await registered(dir);
  await tool.execute(
    { pattern: '*.txt', path: path.join(external, 'nested') },
    toolCtx,
  );
  expect(asks.find((ask) => ask.action === 'external_directory')).toMatchObject(
    {
      resources: [path.join(external, 'nested', '*').replaceAll('\\', '/')],
      save: [path.join(external, '*').replaceAll('\\', '/')],
    },
  );
});

test('preserves the exact permission rejection', async () => {
  const error = new Error('declined');
  const { tool, toolCtx } = await registered(temp(), { reject: error });
  expect(
    await tool
      .execute({ pattern: '*.txt' }, toolCtx)
      .catch((caught: unknown) => caught),
  ).toBe(error);
});
