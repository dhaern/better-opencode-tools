import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { testHost } from '@better-opencode/internal/test/host';
import { z } from 'zod';
import plugin from '../index';

const { temp, registered, externalProject } = testHost(plugin);

test('registers one direct tool with described JSON schema and defaults', async () => {
  const { tool, jsonSchema, parse, toolCtx, asks } = await registered(temp());
  expect(tool.name).toBe('read');
  expect(tool.description).not.toContain('filePath');
  expect(jsonSchema.input()).toHaveProperty(
    'properties.path.description',
    expect.stringContaining('The path to the file'),
  );
  expect((await parse({ path: 'sample.txt' })).offset).toBe(1);
  await expect(
    tool.execute({ path: 'skill://guide/' }, toolCtx),
  ).rejects.toThrow('skill:// is unavailable');
  expect(asks).toHaveLength(0);
});

test('passes virtual reads to the previous reader without local defaults, permissions or output', async () => {
  const dir = temp();
  writeFileSync(path.join(dir, 'sample.txt'), 'local');
  const denied = new Error('denied by skill');
  const content = [
    {
      type: 'file' as const,
      mime: 'application/pdf',
      uri: 'data:application/pdf;base64,JVBERg==',
    },
  ];
  const request = { path: 'skill://guide/doc.pdf' };
  const { tool, parse, toolCtx, asks } = await registered(dir, {
    get: (id) => ({
      id,
      name: id,
      description: 'previous',
      input: z.object({ path: z.string() }),
      async execute(input, ctx) {
        expect(id).toBe('read');
        expect(ctx).toBe(toolCtx);
        if (input.path === 'skill://denied') throw denied;
        expect(input).toEqual(request);
        return {
          content,
          output: { type: 'media' },
          metadata: { truncated: true, empty: undefined },
        };
      },
    }),
  });
  expect(await tool.execute(await parse(request), toolCtx)).toStrictEqual({
    content,
    metadata: { truncated: true },
  });
  expect(
    await tool.execute({ path: 'skill://denied' }, toolCtx).catch((e) => e),
  ).toBe(denied);
  expect(asks).toHaveLength(0);
  expect(
    (await tool.execute({ path: 'sample.txt' }, toolCtx)).content,
  ).toContain('1: local');
});

test('returns image parts and a boolean truncated flag', async () => {
  const dir = temp();
  writeFileSync(
    path.join(dir, 'sample.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X+WQAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  const { tool, toolCtx } = await registered(dir);
  const result = await tool.execute({ path: 'sample.png' }, toolCtx);
  expect(result.metadata?.truncated).toBe(false);
  if (!Array.isArray(result.content)) throw new Error('Expected file parts');
  expect(result.content[0]).toMatchObject({ type: 'text' });
  expect(result.content[1]).toMatchObject({
    type: 'file',
    mime: 'image/png',
    name: 'sample.png',
  });
  expect(result.content[1].uri).toStartWith('data:image/png;base64,');
});

test('uses v2 external saves and lexical read resources', async () => {
  const project = temp();
  const dir = path.join(project, 'work');
  mkdirSync(dir);
  writeFileSync(path.join(project, 'sibling.txt'), 'inside');
  const { external, nested, target } = externalProject();
  const { tool, asks, toolCtx } = await registered(dir, { project });
  await tool.execute({ path: '../sibling.txt' }, toolCtx);
  expect(asks.find((ask) => ask.action === 'read')).toMatchObject({
    resources: ['../sibling.txt'],
    save: ['*'],
  });
  asks.length = 0;
  await tool.execute({ path: target }, toolCtx);
  expect(asks.find((ask) => ask.action === 'external_directory')).toMatchObject(
    {
      resources: [path.join(nested, '*').replaceAll('\\', '/')],
      save: [path.join(external, '*').replaceAll('\\', '/')],
    },
  );
  expect(asks.find((ask) => ask.action === 'read')).toMatchObject({
    resources: [target.replaceAll('\\', '/')],
    save: ['*'],
  });
});

test('checks the real path as well as the lexical path for symlink reads', async () => {
  const dir = temp();
  writeFileSync(path.join(dir, '.env'), 'SECRET=value');
  symlinkSync('.env', path.join(dir, 'visible.txt'));
  const short = (cwd: string) =>
    execFileSync(
      'cmd.exe',
      ['/d', '/u', '/c', 'for %I in (.) do @echo %~fsI'],
      { cwd, encoding: 'utf16le' },
    ).trim();
  const session = process.platform === 'win32' ? short(dir) : dir;
  const { tool, asks, toolCtx } = await registered(session, { project: dir });
  await tool.execute({ path: 'visible.txt' }, toolCtx);
  expect(asks).toMatchObject([
    {
      action: 'read',
      resources: ['visible.txt', '.env'],
      save: ['*'],
    },
  ]);
  if (session !== dir) {
    const other = await registered(dir);
    await other.tool.execute(
      { path: path.join(session, '.env') },
      other.toolCtx,
    );
    expect(other.asks).toMatchObject([{ action: 'read', resources: ['.env'] }]);

    const workspace = path.join(temp(), 'Workspace Root');
    symlinkSync(dir, workspace, 'junction');
    const linked = await registered(workspace, { project: dir });
    await linked.tool.execute(
      { path: path.join(short(workspace), 'visible.txt') },
      linked.toolCtx,
    );
    expect(linked.asks).toMatchObject([
      { action: 'read', resources: ['visible.txt', '.env'] },
    ]);
    linked.asks.length = 0;
    await linked.tool.execute({ path: path.join(dir, '.env') }, linked.toolCtx);
    expect(linked.asks).toMatchObject([
      { action: 'read', resources: ['.env'] },
    ]);
  }
});

test('maps path and signed offsets to the reader and rejects negative directory offsets', async () => {
  const dir = temp();
  writeFileSync(path.join(dir, 'sample.txt'), 'one\nhello\nthree\n');
  const { tool, parse, asks, toolCtx } = await registered(dir);
  const value = await parse({
    path: 'sample.txt',
    offset: -2,
    limit: 1,
  });
  const result = await tool.execute(value, toolCtx);
  expect(result.content).toContain('2: hello');
  expect(result.content).toContain('Use offset=3');
  expect(asks[0].metadata?.filePath).toBe('sample.txt');
  expect(asks[0].metadata?.offset).toBe(-2);
  expect(
    (await tool.execute({ path: 'sample.txt', offset: 0 }, toolCtx)).content,
  ).toContain('1: one');
  await expect(
    tool.execute({ path: '.', offset: -1 }, toolCtx),
  ).rejects.toThrow('A negative offset only works for files');
});

test('applies plugin output limits', async () => {
  const dir = temp();
  writeFileSync(
    path.join(dir, 'sample.txt'),
    Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n'),
  );
  const { tool, toolCtx } = await registered(dir, {
    options: { tool_output: { max_lines: 12, max_bytes: 1000 } },
  });
  const result = await tool.execute({ path: 'sample.txt' }, toolCtx);
  expect(result.content).toContain('line 1');
  expect(result.content).not.toContain('line 100');
  expect(result.metadata?.truncated).toBe(true);
  if (typeof result.content !== 'string') throw new Error('Expected text');
  expect(result.content.split('\n').length).toBeLessThanOrEqual(12);
});
