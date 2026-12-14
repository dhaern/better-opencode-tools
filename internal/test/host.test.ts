import { expect, mock, test } from 'bun:test';
import { tool } from '@opencode-ai/plugin';
import { Effect } from 'effect';
import { adaptTool } from '../src/host/adapter';
import { resolveOpenCodeEffect } from '../src/host/effects';
import { testHost } from './host';

const legacy = tool({
  description: 'Glob',
  args: { pattern: tool.schema.string().describe('Pattern') },
  async execute({ pattern }, ctx) {
    const metadata = { pattern, omitted: undefined };
    await ctx.ask({
      permission: 'glob',
      patterns: [pattern],
      always: ['*'],
      metadata,
    });
    await ctx.metadata({ metadata });
    return {
      title: pattern,
      output: 'file',
      metadata: { ...metadata, truncated: false },
    };
  },
});
const { temp, registered } = testHost({
  id: 'adapter',
  async setup(ctx) {
    await ctx.tool.transform((editor) =>
      editor.add(adaptTool(ctx, 'glob', legacy)),
    );
  },
});

test('maps permissions and sends only JSON in progress and results, without output', async () => {
  const { tool, jsonSchema, asks, progress, toolCtx } = await registered(
    temp(),
  );
  const field = 'properties.pattern.description';
  expect(jsonSchema.input()).toHaveProperty(field, 'Pattern');
  expect(jsonSchema.output()).toHaveProperty(field, 'Pattern');
  const input = { pattern: '*.txt' };
  expect(await tool.execute(input, toolCtx)).toStrictEqual({
    content: 'file',
    metadata: input,
  });
  expect(progress).toStrictEqual([input]);
  expect(asks).toStrictEqual([
    {
      action: 'glob',
      resources: [input.pattern],
      save: ['*'],
      metadata: input,
      sessionID: 'session',
      agent: 'agent',
      source: { type: 'tool', messageID: 'message', id: 'call' },
    },
  ]);
});

test('propagates the original permission rejection', async () => {
  const reject = new Error('declined');
  const { tool, toolCtx } = await registered(temp(), { reject });
  await expect(tool.execute({ pattern: '*' }, toolCtx)).rejects.toBe(reject);
});

test('loads Effect only for real Effects and preserves values and errors', async () => {
  const load = mock(async () => import('effect'));
  await resolveOpenCodeEffect(undefined, load);
  expect(await resolveOpenCodeEffect(1, load)).toBe(1);
  expect(await resolveOpenCodeEffect(Promise.resolve(2), load)).toBe(2);
  await expect(
    resolveOpenCodeEffect(Promise.reject(new Error('promise denied')), load),
  ).rejects.toThrow('promise denied');
  expect(load).not.toHaveBeenCalled();
  expect(await resolveOpenCodeEffect(Effect.succeed(3), load)).toBe(3);
  expect(load).toHaveBeenCalledTimes(1);
  await expect(
    resolveOpenCodeEffect(
      Effect.fail(new Error('Service not found: InstanceRef not provided')),
    ),
  ).rejects.toThrow('InstanceRef not provided');
});
