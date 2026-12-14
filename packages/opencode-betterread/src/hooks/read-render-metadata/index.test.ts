import { expect, test } from 'bun:test';
import { createReadRenderMetadataHook } from './index';

const after = createReadRenderMetadataHook()['tool.execute.after'];
async function delivered(
  metadata: Record<string, unknown>,
  output = '',
  tool = 'read',
) {
  const result: Parameters<typeof after>[1] & { metadata: typeof metadata } = {
    metadata,
    output,
    title: undefined,
  };
  await after(
    { tool, args: { filePath: '/tmp/example.txt\nwith-space' } },
    result,
  );
  return result;
}

test('sanitizes read titles and preserves each truncation source', async () => {
  const result = await delivered({ has_more: true });
  expect(result.title).toBe('/tmp/example.txt with-space');
  expect(result.metadata.truncated).toBe(true);
  expect((await delivered({ truncated: true })).metadata.truncated).toBe(true);
  expect(
    (await delivered({ truncated_by_line_length: true })).metadata.truncated,
  ).toBe(true);
  expect(await delivered({ has_more: true }, '', 'glob')).toEqual({
    title: undefined,
    output: '',
    metadata: { has_more: true },
  });
});

test('resyncs the delivered window even when no numbered lines survive', async () => {
  const saved = {
    truncated: true,
    has_more: false,
    outputPath: '/tmp/saved-output',
    start_line: 7,
    end_line: 4096,
  };
  const partial = await delivered(
    { ...saved },
    '<content>\n7: a\n8: b\n...505 lines truncated...\n</content>',
  );
  expect(partial.metadata).toMatchObject({
    end_line: 8,
    has_more: true,
    truncated: true,
  });
  const empty = await delivered(saved, '<content></content>');
  expect(empty.metadata).toMatchObject({
    end_line: 6,
    has_more: true,
    truncated: true,
  });
});
