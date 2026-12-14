import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { testHost } from '@better-opencode/internal/test/host';
import plugin from '../index';

const { temp, registered } = testHost(plugin);

test('registers one direct tool with described JSON schema and defaults', async () => {
  const { tool, transforms } = await registered(temp());
  expect(transforms).toBe(1);
  expect(tool.name).toBe('grep');
  expect(tool.options).toEqual({ codemode: false });
  const schema = (tool.input as any)['~standard'];
  expect(
    schema.jsonSchema.input({ target: 'draft-2020-12' }).properties.pattern
      .description,
  ).toBe('Regex pattern to search for in file contents.');
  expect(
    schema.jsonSchema.output({ target: 'draft-2020-12' }).properties.pattern
      .description,
  ).toBe('Regex pattern to search for in file contents.');
  expect((await schema.validate({ pattern: 'needle' })).value.output_mode).toBe(
    'content',
  );
});

test('v2 validates all three context fields before clamping their effective flags', async () => {
  const dir = temp();
  writeFileSync(path.join(dir, 'sample.txt'), 'needle\n');
  const { tool, toolCtx } = await registered(dir);
  async function check(field: string, flag: string) {
    const input = await (tool.input as any)['~standard'].validate({
      pattern: 'needle',
      [field]: 85,
    });
    expect(input.issues).toBeUndefined();
    expect(input.value[field]).toBe(85);
    const { metadata } = await tool.execute(input.value, toolCtx);
    expect(metadata?.[field]).toBe(50);
    expect(metadata?.command).toEqual(expect.arrayContaining([flag, '50']));
    return metadata;
  }
  expect(await check('context', '-C')).toMatchObject({
    before_context: 50,
    after_context: 50,
  });
  await check('before_context', '-B');
  await check('after_context', '-A');
});

test('returns JSON-only metadata and grep summary without output or truncated', async () => {
  const dir = temp();
  writeFileSync(path.join(dir, 'sample.txt'), 'needle\n');
  const { tool, toolCtx } = await registered(dir);
  const result = await tool.execute({ pattern: 'needle' }, toolCtx);
  expect(result.content).toContain('needle');
  expect(result).not.toHaveProperty('output');
  expect(result.metadata).toStrictEqual(
    JSON.parse(JSON.stringify(result.metadata)),
  );
  expect(result.metadata).toMatchObject({
    matches: 1,
    files: 1,
    search_truncated: false,
  });
  expect(result.metadata).not.toHaveProperty('truncated');
  const limited = async (output_mode: 'files_with_matches' | 'count') => {
    const { metadata } = await tool.execute(
      { pattern: 'needle', output_mode, max_results: 1 },
      toolCtx,
    );
    expect(metadata).toMatchObject({
      backend: 'rg',
      files: 1,
      matches: 1,
      limit_reached: true,
      search_truncated: true,
    });
  };
  await limited('files_with_matches');
  await limited('count');
});

test('sends JSON-only progress metadata', async () => {
  const dir = temp();
  writeFileSync(path.join(dir, 'sample.txt'), 'needle\n');
  const { tool, progress, toolCtx } = await registered(dir);
  await tool.execute({ pattern: 'needle' }, toolCtx);
  expect(progress[0]).toStrictEqual(JSON.parse(JSON.stringify(progress[0])));
});

test('maps grep permission requests to v2', async () => {
  const dir = temp();
  const roots = ['a', 'b'].map((name) => path.join(dir, name));
  for (const root of roots) {
    mkdirSync(root);
    writeFileSync(path.join(root, 'sample.txt'), 'needle\n');
  }
  const explicit = path.join(roots[0], 'sample.txt');
  const { tool, asks, toolCtx } = await registered(dir);
  const { metadata, content } = await tool.execute(
    {
      pattern: 'needle',
      paths: [...roots, explicit],
      exclude_globs: ['/sample.txt'],
      output_mode: 'files_with_matches',
    },
    toolCtx,
  );
  expect(asks).toHaveLength(1);
  expect(content).toContain(`\n${path.relative(dir, explicit)}`);
  expect(metadata).toMatchObject({
    files: 1,
    cwd: roots[0],
    invocations: [{ cwd: roots[0] }, { cwd: roots[1] }, { cwd: dir }],
  });
  expect(asks[0].metadata).toStrictEqual(
    JSON.parse(JSON.stringify(asks[0].metadata)),
  );
  expect(asks[0]).toMatchObject({
    action: 'grep',
    resources: ['needle'],
    save: ['*'],
    sessionID: 'session',
    agent: 'agent',
    source: { type: 'tool', messageID: 'message', id: 'call' },
  });
});

test('saves external directory permission at its project root', async () => {
  const dir = temp();
  const external = temp();
  mkdirSync(path.join(external, '.git'));
  const parentDir = path.join(external, 'nested');
  mkdirSync(parentDir);
  const paths = [
    path.join(parentDir, 'sample.txt'),
    path.join(parentDir, 'second.txt'),
  ];
  for (const file of paths) writeFileSync(file, 'needle\n');
  const { tool, asks, toolCtx } = await registered(dir);
  await tool.execute({ pattern: 'needle', paths }, toolCtx);
  expect(asks.map((ask) => ask.action)).toEqual(['external_directory', 'grep']);
  expect(asks[0]).toMatchObject({
    resources: [path.join(parentDir, '*').replaceAll('\\', '/')],
    save: [path.join(external, '*').replaceAll('\\', '/')],
    metadata: {
      filepath: paths[0],
      parentDir,
      kind: 'file',
      targets: paths.map((filepath) => ({ filepath, parentDir, kind: 'file' })),
    },
  });
});

test('preserves the exact permission rejection', async () => {
  const error = new Error('declined');
  const { tool, toolCtx } = await registered(temp(), { reject: error });
  expect(
    await tool
      .execute({ pattern: 'needle' }, toolCtx)
      .catch((caught: unknown) => caught),
  ).toBe(error);
});
