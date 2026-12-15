import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import fs, {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { createBgrep } from '@better-opencode/internal/rg/bgrep';
import {
  bgrepName,
  bgrepTarget,
} from '@better-opencode/internal/rg/bgrep-release';
import { ensureSupervisorRuntime } from '../../utils/process-output';
import {
  CleanupUnconfirmedError,
  SupervisorRuntimeError,
} from '../../utils/process-supervisor';
import {
  resolveGlobCliAsync as preflight,
  resetGlobCliResolverForTests,
  resolveGlobCliWithAutoInstall as resolve,
} from './resolver';
import {
  getRipgrepBinaryName,
  getRipgrepCacheDir,
  getRipgrepMetadataPath,
} from './rg-cache';
import { createExecutionContext, createTempTracker } from './test-helpers';
import { createGlobTool } from './tool';

const { createDir: temp } = createTempTracker();
const posix = process.platform === 'win32' ? test.skip : test;
const env = {
  PATH: process.env.PATH,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
};
const node = Bun.which('node');
const missing = {
  ensureSupervisorRuntimeAsync: async () => {},
  findExecutableAsync: async () => null,
  getInstalledRipgrepPathAsync: async () => null,
};
const allowed = { allowAutoInstall: true };
afterEach(() => {
  resetGlobCliResolverForTests();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
function isolate() {
  const dir = temp();
  if (!node) throw new Error('node required');
  symlinkSync(node, join(dir, 'node'));
  process.env.PATH = dir;
  process.env.XDG_CACHE_HOME = dir;
  return dir;
}
const executable = (path: string, body: string) =>
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
const counter = (path: string) => `printf x >> '${path}'\necho ripgrep`;
const probes = (path: string) => readFileSync(path, 'utf8').length;

function holdUpdate() {
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const lookup = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      () => {
        started.resolve();
        return pending.promise;
      },
      { preconnect: fetch.preconnect },
    ),
  );
  return { pending, started: started.promise, lookup };
}

test('cancelling a cold bgrep probe does not cancel a concurrent search', async () => {
  const dir = join(temp(), 'Work;Tools');
  mkdirSync(dir);
  const file = join(dir, bgrepName);
  executable(file, '');
  process.env.PATH = process.platform === 'win32' ? `"${dir}";` : dir;
  process.env.XDG_CACHE_HOME = process.env.LOCALAPPDATA = dir;
  const { pending, started } = holdUpdate();
  const a = new AbortController();
  const select = createBgrep(
    'glob',
    async (_, signal) => {
      await Promise.resolve();
      signal?.throwIfAborted();
      return { exitCode: 0, stdout: 'bgrep 0.1.7' };
    },
    {
      extract: async () => {},
      hash: async () => '',
      lock: async (_, publish) => publish(),
    },
  );
  const first = select(a.signal);
  const second = select(new AbortController().signal);
  a.abort();
  await expect(first).rejects.toBe(a.signal.reason);
  expect(await second).toMatchObject({ path: file, backend: 'bgrep' });
  if (await bgrepTarget()) await started;
  pending.resolve(new Response('offline', { status: 503 }));
});

posix(
  'bgrep needs neither the probe supervisor nor install_ripgrep',
  async () => {
    const dir = temp();
    process.env.PATH = process.env.XDG_CACHE_HOME = dir;
    executable(
      join(dir, 'bgrep'),
      `if [ "$1" = "--version" ]; then echo 'bgrep 0.1.7'; else printf 'sample.ts\\0'; fi`,
    );
    const ctx = createExecutionContext(dir);
    const tool = createGlobTool(ctx as never);
    const { pending, started, lookup } = holdUpdate();
    const supported = await bgrepTarget();
    const search = tool.execute({ pattern: '*.ts' }, ctx);
    if (supported) await started;
    expect(await search).toMatchObject({
      metadata: { backend: 'bgrep', count: 1 },
    });
    expect(ctx.ask.mock.calls.map(([ask]) => ask.permission)).toEqual(['glob']);
    pending.resolve(new Response('offline', { status: 503 }));
    await tool.execute({ pattern: '*.ts' }, ctx);
    expect(lookup).toHaveBeenCalledTimes(supported ? 1 : 0);
  },
);

test('infrastructure errors never become absence, fallback installs or ordinary diagnostics', async () => {
  const failure = new CleanupUnconfirmedError('supervisor died');
  const fail = async () => {
    throw failure;
  };
  const install = mock(fail);
  const logger = mock(() => {});
  const deps = { ...missing, installLatestStableRipgrep: install, logger };
  await expect(
    resolve(
      { ...deps, getInstalledRipgrepPathAsync: fail },
      undefined,
      allowed,
    ),
  ).rejects.toBe(failure);
  expect(install).not.toHaveBeenCalled();
  await expect(resolve(deps, undefined, allowed)).rejects.toBe(failure);
  expect(logger).not.toHaveBeenCalled();
});

posix(
  'a dead validation supervisor cannot authorize an installation',
  async () => {
    const file = join(temp(), 'rg');
    // This command runs only under the private probe supervisor.
    executable(file, 'kill -KILL "$PPID"');
    const cache = mock(async () => null);
    const install = mock(async () => file);
    await expect(
      resolve(
        {
          findExecutableAsync: async () => file,
          getInstalledRipgrepPathAsync: cache,
          installLatestStableRipgrep: install,
        },
        undefined,
        allowed,
      ),
    ).rejects.toBeInstanceOf(CleanupUnconfirmedError);
    expect(cache).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  },
);

posix(
  'EACCES propagates, but absence or a failed --version permits managed fallback',
  async () => {
    const file = join(temp(), 'rg');
    const deps = {
      findExecutableAsync: async () => file,
      getInstalledRipgrepPathAsync: async () => '/managed/rg',
    };
    expect((await preflight(deps)).source).toBe('managed-rg');
    executable(file, 'echo ripgrep; exit 1');
    expect((await preflight(deps)).source).toBe('managed-rg');
    chmodSync(file, 0o600);
    await expect(preflight(deps)).rejects.toMatchObject({ code: 'EACCES' });
  },
);

test('cancels an in-flight asynchronous probe without awaiting late rejection', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<AbortSignal | undefined>();
  const probe = Promise.withResolvers<boolean>();
  const pending = preflight(
    {
      ...missing,
      findExecutableAsync: async () => '/system/rg',
      validateExecutableAsync: (_, signal) => {
        started.resolve(signal);
        return probe.promise;
      },
    },
    controller.signal,
  );
  expect(await started.promise).toBe(controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow(
    'Search was cancelled before execution started.',
  );
  probe.reject(new Error('late probe'));
});

test('reports failed validation and installation; a pending logger cannot block abort', async () => {
  const deps = {
    ...missing,
    findExecutableAsync: async () => '/opt/bin/rg',
    validateExecutableAsync: async () => false,
    installLatestStableRipgrep: async () => {
      throw new Error('network down');
    },
    logger: () => {},
  };
  await expect(resolve(deps, undefined, allowed)).rejects.toThrow(
    'Checked: system rg at /opt/bin/rg failed its --version check; no valid managed rg. Auto-install error: network down',
  );
  const start = Promise.withResolvers<void>();
  const log = Promise.withResolvers<void>();
  const controller = new AbortController();
  const pending = resolve(
    {
      ...deps,
      logger: () => {
        start.resolve();
        return log.promise;
      },
    },
    controller.signal,
    allowed,
  );
  await start.promise;
  controller.abort();
  await expect(pending).rejects.toThrow(/cancelled/i);
  log.reject(new Error('late logger failure'));
});

test('only explicitly authorized concurrent callers share the installation', async () => {
  const install = mock(async () => '/managed/rg');
  const deps = { ...missing, installLatestStableRipgrep: install };
  await expect(resolve(deps)).rejects.toThrow(
    'auto-install was not authorized',
  );
  expect(install).not.toHaveBeenCalled();
  const run = () => resolve(deps, undefined, allowed);
  const [first, second] = await Promise.all([run(), run()]);
  expect(install).toHaveBeenCalledTimes(1);
  expect(first).toEqual({
    backend: 'rg',
    path: '/managed/rg',
    source: 'managed-rg',
  });
  expect(first).toEqual(second);
});

posix(
  'preflight reuses the same validated system file, but disappearance cannot authorize installation',
  async () => {
    const dir = isolate();
    const file = join(dir, 'rg');
    const count = join(dir, 'probes');
    executable(file, counter(count));
    const candidate = await preflight();
    expect(candidate.source).toBe('system-rg');
    const sync = [
      spyOn(fs, 'statSync'),
      spyOn(fs, 'accessSync'),
      spyOn(fs, 'readFileSync'),
    ];
    expect(await resolve(undefined, undefined, { candidate })).toBe(candidate);
    for (const call of sync) {
      expect(call).not.toHaveBeenCalled();
      call.mockRestore();
    }
    renameSync(join(dir, 'node'), join(dir, 'saved-node'));
    expect((await preflight()).source).toBe('system-rg');
    expect(probes(count)).toBe(1);
    unlinkSync(file);
    await expect(
      resolve(undefined, undefined, { candidate }),
    ).rejects.toBeInstanceOf(SupervisorRuntimeError);
    renameSync(join(dir, 'saved-node'), join(dir, 'node'));
    await expect(resolve(undefined, undefined, { candidate })).rejects.toThrow(
      'auto-install was not authorized',
    );
    const absent = await preflight();
    expect(absent.source).toBe('missing-rg');
    executable(file, counter(count));
    expect(
      (await resolve(undefined, undefined, { candidate: absent, ...allowed }))
        .source,
    ).toBe('system-rg');
  },
);

posix(
  'PATH precedence and ctime invalidate positive stamps even with preserved size and mtime',
  async () => {
    const dir = isolate();
    const count = join(dir, 'probes');
    const file = join(dir, 'rg');
    const fixed = new Date('2020-01-02T03:04:05Z');
    executable(file, counter(count));
    utimesSync(file, fixed, fixed);
    process.env.PATH = relative(process.cwd(), dir);
    const candidate = await preflight();
    expect(candidate.path).toBe(file);
    const planted = join(isolate(), 'rg');
    executable(planted, 'echo ripgrep');
    process.env.PATH += `:${dir}`;
    expect((await preflight()).path).toBe(planted);
    process.env.PATH = dir;
    executable(file, counter(count).replace('ripgrep', 'not-rip'));
    utimesSync(file, fixed, fixed);
    await expect(resolve(undefined, undefined, { candidate })).rejects.toThrow(
      'not authorized',
    );
    expect((await preflight()).source).toBe('missing-rg');
    expect(probes(count)).toBe(3);
    const replacement = join(dir, 'new');
    executable(replacement, counter(count));
    utimesSync(replacement, fixed, fixed);
    renameSync(replacement, file);
    expect((await preflight()).source).toBe('system-rg');
    expect(probes(count)).toBe(4);
  },
);

posix(
  'symlink changes during validation cannot stamp A; later stable targets can be reused',
  async () => {
    const dir = isolate();
    const file = join(dir, 'rg'),
      a = join(dir, 'a'),
      b = join(dir, 'b'),
      count = join(dir, 'probes');
    executable(
      a,
      `${counter(count)}\nif [ ! -f '${dir}/switched' ]; then\n: > '${dir}/switched'\n/bin/ln -sf '${b}' '${file}'\nfi`,
    );
    executable(b, counter(count));
    symlinkSync(a, file);
    const unstable = await preflight();
    expect(unstable.stamp).toBeUndefined();
    const stable = await resolve(undefined, undefined, { candidate: unstable });
    expect(stable.source).toBe('system-rg');
    unlinkSync(file);
    symlinkSync(a, file);
    expect(
      (await resolve(undefined, undefined, { candidate: stable })).source,
    ).toBe('system-rg');
    expect(probes(count)).toBe(3);
    unlinkSync(file);
    symlinkSync(b, file);
    expect((await preflight()).source).toBe('system-rg');
    expect(probes(count)).toBe(3);
  },
);

posix(
  'managed identity includes metadata, contents and permissions and never caches invalidity',
  async () => {
    const dir = isolate(),
      cache = getRipgrepCacheDir();
    mkdirSync(cache, { recursive: true });
    const file = join(cache, getRipgrepBinaryName()),
      meta = getRipgrepMetadataPath(),
      count = join(dir, 'probes');
    const writeMeta = (version: string) =>
      writeFileSync(
        meta,
        JSON.stringify({
          version,
          assetName: 'rg.tar.gz',
          archiveSha256: 'a'.repeat(64),
          binarySha256: createHash('sha256')
            .update(readFileSync(file))
            .digest('hex'),
        }),
      );
    executable(file, counter(count));
    writeMeta('15.2.0');
    const candidate = await preflight();
    expect(candidate.source).toBe('managed-rg');
    expect(await resolve(undefined, undefined, { candidate })).toBe(candidate);
    expect(probes(count)).toBe(1);
    writeMeta('15.2.1');
    const updated = await resolve(undefined, undefined, { candidate });
    expect(probes(count)).toBe(2);
    executable(file, `${counter(count)}\n# changed`);
    await expect(
      resolve(undefined, undefined, { candidate: updated }),
    ).rejects.toThrow('not authorized');
    writeMeta('15.2.1');
    expect((await preflight()).source).toBe('managed-rg');
    chmodSync(file, 0o700);
    expect((await preflight()).source).toBe('managed-rg');
    expect(probes(count)).toBe(4);
    executable(join(dir, 'rg'), 'echo ripgrep');
    expect((await preflight()).source).toBe('system-rg');
  },
);

posix(
  'supervisor runtime probes are keyed by PATH and stamp; failures are not memoized',
  async () => {
    const dir = temp(),
      file = join(dir, 'node'),
      count = join(dir, 'probes');
    const increment = `printf x >> '${count}'`;
    process.env.PATH = dir;
    executable(file, `${increment}\nprintf betterglob-node-supervisor`);
    await ensureSupervisorRuntime();
    await ensureSupervisorRuntime();
    expect(probes(count)).toBe(1);
    process.env.PATH += `:${env.PATH}`;
    await ensureSupervisorRuntime();
    expect(probes(count)).toBe(2);
    executable(file, `${increment}\nexit 1`);
    await expect(ensureSupervisorRuntime()).rejects.toBeInstanceOf(
      SupervisorRuntimeError,
    );
    await expect(ensureSupervisorRuntime()).rejects.toBeInstanceOf(
      SupervisorRuntimeError,
    );
    expect(probes(count)).toBe(4);
  },
);
