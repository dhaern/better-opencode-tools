import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { testHost } from '@better-opencode/internal/test/host';
import plugin from '../index';

const { temp, registered } = testHost(plugin);

test('registers one direct tool with described JSON schema and defaults', async () => {
  const { tool, jsonSchema, parse } = await registered(temp());
  expect(tool.name).toBe('grep');
  expect(jsonSchema.input()).toHaveProperty(
    'properties.pattern.description',
    'Regex pattern to search for in file contents.',
  );
  expect((await parse({ pattern: 'needle' })).output_mode).toBe('content');
});

test('v2 validates all three context fields before clamping their effective flags', async () => {
  const dir = temp();
  writeFileSync(path.join(dir, 'sample.txt'), 'needle\n');
  const { tool, parse, toolCtx } = await registered(dir);
  const check = async (field: string, flag: string) => {
    const input = await parse({ pattern: 'needle', [field]: 85 });
    expect(input[field]).toBe(85);
    const { metadata } = await tool.execute(input, toolCtx);
    expect(metadata?.[field]).toBe(50);
    expect(metadata?.command).toEqual(expect.arrayContaining([flag, '50']));
    return metadata;
  };
  expect(await check('context', '-C')).toMatchObject({
    before_context: 50,
    after_context: 50,
  });
  await check('before_context', '-B');
  await check('after_context', '-A');
});

test('returns the grep summary and reports exact limits for lists and counts', async () => {
  const dir = temp();
  writeFileSync(path.join(dir, 'sample.txt'), 'needle\n');
  const { tool, toolCtx } = await registered(dir);
  const result = await tool.execute({ pattern: 'needle' }, toolCtx);
  expect(result.content).toContain('needle');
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

test('asks once across roots and includes an explicit file despite path filters', async () => {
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
  expect(asks[0]).toMatchObject({
    action: 'grep',
    resources: ['needle'],
    save: ['*'],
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
