import { expect, test } from 'bun:test';
import { GrepAggregator } from './aggregate';

function aggregate(maxResults: number) {
  const agg = new GrepAggregator({
    cwd: process.cwd(),
    maxResults,
    beforeContext: 1,
    afterContext: 2,
  });
  const data = (line_number: number, text: string) => ({
    path: { text: 'src/example.ts' },
    line_number,
    lines: { text },
  });
  const context = (n: number, text: string) =>
    agg.consume({ type: 'context', data: data(n, text) });
  const match = (n: number, text: string) =>
    agg.consume({ type: 'match', data: { ...data(n, text), submatches: [] } });
  return { agg, context, match };
}

test('bounds raw text for matches and each side of asymmetric context', () => {
  const { agg, context, match } = aggregate(10);
  const huge = 'needle'.repeat(2000);
  context(1, 'discard');
  context(2, huge);
  match(3, huge);
  context(4, huge);
  context(5, 'line 5\n');
  context(6, 'discard');
  const hit = agg.snapshot().files[0].matches[0];
  const text = huge.slice(0, 4004);
  expect(hit.before).toEqual([{ lineNumber: 2, text }]);
  expect(hit.lineText).toBe(text);
  expect(hit.after).toEqual([
    { lineNumber: 4, text },
    { lineNumber: 5, text: 'line 5' },
  ]);
});

test('keeps adjacent post-limit matches until trailing context drains', () => {
  const { agg, context, match } = aggregate(1);
  match(1, 'needle one\n');
  match(2, 'needle two\n');
  expect(agg.isFull()).toBe(false);
  context(3, 'after three\n');
  expect(agg.isFull()).toBe(true);
  const snapshot = agg.snapshot();
  expect(snapshot.totalMatches).toBe(1);
  expect(snapshot.files[0].matches[0].after).toEqual([
    { lineNumber: 2, text: 'needle two' },
    { lineNumber: 3, text: 'after three' },
  ]);
});

test('preserves a final blank line inside multiline matches', () => {
  const { agg, match } = aggregate(5);
  match(1, 'foo\n\n');
  expect(agg.snapshot().files[0].matches[0].lineText).toBe('foo\n');
});
