import { expect, test } from 'bun:test';
import { createExecutionContext } from '@better-opencode/internal/test/host';
import {
  askReadPermission,
  assertSafePermissionPath,
  isWithinProjectBoundary,
  permissionGlob,
  selectExternalPermissionTarget,
} from './permissions';

function request(worktree: string) {
  const ctx = createExecutionContext(worktree);
  const ask = (target: string) =>
    askReadPermission({
      ctx,
      requestedPath: target,
      resolvedPath: target,
      accessPath: target,
      offset: 1,
      limit: 10,
    });
  return { ctx, ask };
}

test('permits literal punctuation and Unicode but fails closed on wildcards', async () => {
  const root = process.platform === 'win32' ? 'C:/repo' : '/repo';
  const { ctx, ask } = request(root);
  const literal = '@scope/[id]/{a}+(auth)/café,文件;ok';
  await ask(`${root}/${literal}`);
  expect(ctx.ask.mock.calls[0][0]).toMatchObject({
    patterns: [literal],
    always: [literal],
  });
  expect(permissionGlob(`${root}/${literal}`)).toBe(`${root}/${literal}/*`);
  await expect(ask(`${root}/a*.txt`)).rejects.toThrow(
    /wildcard metacharacters/,
  );
  expect(() => permissionGlob(`${root}/a?`)).toThrow(/wildcard metacharacters/);
  if (process.platform !== 'win32') {
    await expect(ask('/repo/a\\b')).rejects.toThrow(/wildcard metacharacters/);
    expect(() => permissionGlob('/repo/a\\b')).toThrow(
      /wildcard metacharacters/,
    );
  }
  expect(ctx.ask).toHaveBeenCalledTimes(1);
});

test('normalizes Windows drive and UNC paths before requesting permissions', async () => {
  const { ctx, ask } = request('C:\\repo');
  await ask('C:\\repo\\src\\file.ts');
  expect(ctx.ask.mock.calls[0][0].patterns).toEqual(['src/file.ts']);
  expect(permissionGlob('C:\\Users\\ann\\docs')).toBe('C:/Users/ann/docs/*');
  expect(permissionGlob('\\\\server\\share\\dir')).toBe('//server/share/dir/*');
  expect(() => assertSafePermissionPath('C:\\file.txt')).toThrow(
    /wildcard metacharacters/,
  );
});

test('ignores root as a boundary but respects the non-root worktree', () => {
  const outside = '/tmp/outside.txt';
  const ctx = createExecutionContext('/');
  expect(
    selectExternalPermissionTarget({
      ctx,
      resolvedPath: outside,
      accessPath: outside,
    }),
  ).toBe(outside);
  const project = createExecutionContext('/', '/workspace/project');
  expect(isWithinProjectBoundary(project, '/workspace/project/file.txt')).toBe(
    true,
  );
  expect(isWithinProjectBoundary(project, outside)).toBe(false);
});
