import { expect, test } from 'bun:test';
import { createGrepRenderMetadataHook } from './index';

const after = createGrepRenderMetadataHook()['tool.execute.after'];
const args = { pattern: 'alpha' };

test('hydrates matches and title only for grep', async () => {
  const output = {
    title: '',
    output: 'Found 2 matches across 1 file.',
    metadata: { truncated: false },
  };
  await after({ tool: 'read', args }, output);
  expect(output.title).toBe('');
  expect(output.metadata).toEqual({ truncated: false });
  await after({ tool: 'grep', args }, output);
  expect(output.title).toBe('alpha');
  expect(output.metadata).toMatchObject({
    truncated: false,
    matches: 2,
    files: 1,
  });
});

test('hydrates empty results after the host replaces truncated', async () => {
  const output = {
    title: '',
    output: 'No matches found.\nPattern: alpha',
    metadata: { truncated: false, search_truncated: true },
  };
  await after({ tool: 'grep', args }, output);
  expect(output.metadata).toMatchObject({
    truncated: true,
    matches: 0,
    files: 0,
  });
});
