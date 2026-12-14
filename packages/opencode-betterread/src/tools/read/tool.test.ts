import { expect, test } from 'bun:test';
import { rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  createExecutionContext,
  createRepoContext,
} from '@better-opencode/internal/test/host';
import { createTempTracker } from '@better-opencode/internal/test/workspace';
import type { PluginInput } from '@opencode-ai/plugin';
import { Effect } from 'effect';
import * as api from '../../index';
import { escapeStructuredSingleLineValue } from './formatter';

const { createRepo, createDir } = createTempTracker();
function setup() {
  const dir = createRepo();
  const ctx = createExecutionContext(dir);
  const plugin = createRepoContext(dir) as PluginInput;
  const tool = api.createReadTool(plugin);
  const read = (filePath: string) => tool.execute({ filePath }, ctx);
  return { dir, plugin, ctx, tool, read };
}

test('exports the standalone plugin and asks for the exact relative resource', async () => {
  const { dir, plugin, ctx, tool } = setup();
  expect(Object.keys(api).sort()).toEqual([
    'READ_DESCRIPTION',
    'READ_TOOL_ID',
    'createReadRenderMetadataHook',
    'createReadTool',
    'default',
    'readArgsSchema',
  ]);
  expect(api.default.id).toBe('opencode-betterread');
  expect(Object.keys(api.default)).toEqual(['id', 'server', 'setup']);
  const server = await api.default.server(plugin);
  expect(Object.keys(server)).toEqual(['config', 'tool', 'tool.execute.after']);
  expect(Object.keys(server.tool ?? {})).toEqual(['read']);
  await expect(
    tool.execute({ filePath: 'skill://guide/SKILL.md' }, ctx),
  ).rejects.toThrow('skill:// is unavailable');
  expect(ctx.ask).not.toHaveBeenCalled();
  const filePath = path.join(dir, 'src', 'example.ts');
  const result = await tool.execute({ filePath, offset: 2, limit: 1 }, ctx);
  expect(result).toMatchObject({
    output: expect.stringContaining('2: const target = createTool();'),
    metadata: {
      kind: 'text',
      loaded: [],
      preview: '2: const target = createTool();',
      truncated: true,
    },
  });
  expect(ctx.ask.mock.calls).toEqual([
    [
      {
        permission: 'read',
        patterns: ['src/example.ts'],
        always: ['src/example.ts'],
        metadata: {
          filePath,
          resolved_path: filePath,
          access_path: filePath,
          real_path: filePath,
          offset: 2,
          limit: 1,
        },
      },
    ],
  ]);
});

test('authorizes external directories and files before reading the scoped target', async () => {
  const { ctx, read, dir } = setup();
  const outside = createDir();
  const filePath = path.join(outside, 'a.txt');
  writeFileSync(filePath, 'alpha');
  const glob = path.join(outside, '*').replaceAll('\\', '/');
  const patterns = [path.relative(dir, filePath).replaceAll('\\', '/')];
  expect(await read(filePath)).toMatchObject({
    output: expect.stringContaining('1: alpha'),
  });
  const paths = {
    resolved_path: filePath,
    access_path: filePath,
    real_path: filePath,
  };
  expect(ctx.ask.mock.calls).toEqual([
    [
      {
        permission: 'external_directory',
        patterns: [glob],
        always: [glob],
        metadata: {
          filepath: filePath,
          parentDir: outside,
          kind: 'file',
          requested_path: filePath,
          ...paths,
          exists: true,
        },
      },
    ],
    [
      {
        permission: 'read',
        patterns,
        always: patterns,
        metadata: { filePath, ...paths, offset: 1, limit: 4096 },
      },
    ],
  ]);
  ctx.ask.mockClear();
  expect(await read(outside)).toMatchObject({
    output: expect.stringContaining('<type>directory</type>'),
  });
  const relative = path.relative(dir, outside).replaceAll('\\', '/');
  expect(ctx.ask.mock.calls).toMatchObject([
    [
      {
        permission: 'external_directory',
        patterns: [glob],
        metadata: { filepath: outside, kind: 'directory' },
      },
    ],
    [{ permission: 'read', patterns: [relative], always: [relative] }],
  ]);
});

test('asks for both permissions before suggesting missing external siblings, including linked parents', async () => {
  const { dir, ctx, read } = setup();
  const outside = createDir();
  const link = path.join(dir, 'linked');
  symlinkSync(outside, link, 'dir');
  const secret = path.join(outside, 'secret.txt');
  writeFileSync(secret, 'secret');
  const missing = path.join(outside, 'secrett.txt');
  const patterns = [path.relative(dir, missing).replaceAll('\\', '/')];
  for (const file of [missing, path.join(link, 'secrett.txt')]) {
    ctx.ask.mockClear();
    await expect(read(file)).rejects.toThrow(
      escapeStructuredSingleLineValue(secret),
    );
    expect(ctx.ask.mock.calls).toMatchObject([
      [
        {
          permission: 'external_directory',
          patterns: [path.join(outside, '*').replaceAll('\\', '/')],
          metadata: { filepath: missing, exists: false },
        },
      ],
      [
        {
          permission: 'read',
          patterns,
          always: patterns,
          metadata: { resolved_path: file, access_path: missing },
        },
      ],
    ]);
  }
});

test('asks about a symlink’s external target, not just the lexical path', async () => {
  const { dir, read, ctx } = setup();
  const target = path.join(createDir(), 'secret.txt');
  writeFileSync(target, 'secret');
  const link = path.join(dir, 'linked.txt');
  symlinkSync(target, link);
  expect(await read(link)).toMatchObject({
    output: expect.stringContaining('1: secret'),
  });
  const patterns = [path.relative(dir, target).replaceAll('\\', '/')];
  expect(ctx.ask.mock.calls).toMatchObject([
    [{ permission: 'external_directory', metadata: { filepath: target } }],
    [
      {
        permission: 'read',
        patterns,
        always: patterns,
        metadata: { resolved_path: link, access_path: target },
      },
    ],
  ]);
});

test('rejects file and directory substitutions during the permission prompt', async () => {
  const { dir, ctx, read } = setup();
  const target = path.join(dir, 'src');
  const file = path.join(target, 'example.ts');
  const outside = createDir();
  const other = path.join(outside, 'other');
  writeFileSync(other, 'swapped');
  ctx.ask.mockImplementationOnce(async () => {
    rmSync(file);
    symlinkSync(other, file);
  });
  await expect(read(file)).rejects.toThrow(/changed while awaiting permission/);
  ctx.ask.mockImplementationOnce(async () => {
    rmSync(target, { recursive: true });
    symlinkSync(outside, target, 'dir');
  });
  await expect(read(target)).rejects.toThrow(
    /changed while awaiting permission/,
  );
});

test('checks cancellation before asking, preserves denials and evaluates permission Effects', async () => {
  const { tool, ctx, read } = setup();
  const args = { filePath: 'src/example.ts' };
  await expect(
    tool.execute(args, { ...ctx, abort: AbortSignal.abort() }),
  ).rejects.toThrow();
  expect(ctx.ask).not.toHaveBeenCalled();
  const denied = new Error('permission denied');
  ctx.ask.mockRejectedValue(denied);
  await expect(read(args.filePath)).rejects.toBe(denied);
  await expect(read(createDir())).rejects.toBe(denied);
  let calls = 0;
  const ask = () =>
    Effect.sync(() => {
      calls++;
    });
  expect(await tool.execute(args, { ...ctx, ask } as any)).toMatchObject({
    output: expect.stringContaining('<type>file</type>'),
  });
  expect(calls).toBe(1);
});
