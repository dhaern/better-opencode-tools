import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { readFileSync, watch } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createTempTracker } from '@better-opencode/internal/test/workspace';
import { within } from '../tools/glob/test-helpers';
import { RUNNER_ABORT_GRACE_MS } from '../tools/glob/tool-deadline';
import {
  adaptSupervisedSearch,
  DEFAULT_SEARCH_KILL_GRACE_MS,
  ensureSupervisorRuntime,
  isMissingExecutableError,
  POST_EXIT_DRAIN_MS,
  runProcess,
} from './process-output';
import {
  CleanupUnconfirmedError,
  DEFAULT_CLEANUP_TIMEOUT_MS,
  type SupervisedExit,
  type SupervisedProcess,
  SupervisorRuntimeError,
  spawnSupervised,
} from './process-supervisor';

const temps = createTempTracker();
const posix = process.platform === 'win32' ? test.skip : test;
const node = process.versions.bun ? 'node' : process.execPath;
const idle = 'process.stdout.write("READY\\n");setInterval(()=>{},1000);';
const task = (script: string) => [node, '-e', script];
const owners: SupervisedProcess[] = [];
function spawn(...args: Parameters<typeof spawnSupervised>) {
  const owner = spawnSupervised(...args);
  owners.push(owner);
  return owner;
}
afterEach(async () => {
  for (const owner of owners.splice(0)) {
    const { proc } = owner;
    if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null)
      continue;
    const exited = once(proc, 'exit');
    // A failing watchdog assertion must not leave its private transport stopped.
    proc.kill('SIGCONT');
    void owner.stop(0).catch(() => {});
    await within(exited);
  }
  mock.restore();
});
function ready(owner: SupervisedProcess) {
  const stdout = owner.proc.stdout;
  if (!stdout) throw new Error('missing task pipe');
  return within(once(stdout, 'data')).then(([data]) => {
    expect(String(data)).toContain('READY');
  });
}

function controlled() {
  const proc = new EventEmitter() as ChildProcess;
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  const exit = Promise.withResolvers<SupervisedExit>();
  const cleanup = Promise.withResolvers<void>();
  const stop = mock(() => cleanup.promise);
  const release = mock(() => cleanup.promise);
  const owner: SupervisedProcess = {
    proc,
    exited: exit.promise,
    closed: cleanup.promise,
    exitCode: null,
    stop,
    release,
  };
  return { owner, proc, exit, cleanup, stop, release };
}

test('runner abort grace covers escalation, watchdog and drain', () => {
  expect(RUNNER_ABORT_GRACE_MS).toBe(
    DEFAULT_SEARCH_KILL_GRACE_MS +
      DEFAULT_CLEANUP_TIMEOUT_MS +
      POST_EXIT_DRAIN_MS +
      250,
  );
});
test('direct spawn retains a typed ENOENT cause', async () => {
  const error = await runProcess(['/definitely-missing-betterglob-command'], {
    killProcessGroup: false,
  }).catch((e) => e);
  expect(isMissingExecutableError(error)).toBe(true);
});

posix(
  'preserves the first typed infrastructure failure across cleanup',
  async () => {
    const { owner, exit, cleanup } = controlled();
    const failure = new SupervisorRuntimeError();
    const pending = runProcess(['unused'], {}, undefined, () => owner);
    exit.reject(failure);
    cleanup.reject(new CleanupUnconfirmedError('cleanup failed'));
    await expect(pending).rejects.toBe(failure);
  },
);

posix(
  'transport close after both EOFs cannot replace a cleanup acknowledgement',
  async () => {
    const { owner, proc, exit, cleanup, release, stop } = controlled();
    const failure = new CleanupUnconfirmedError('missing acknowledgement');
    const pending = runProcess(['unused'], {}, undefined, () => owner);
    exit.resolve({ code: 0, signal: null });
    await exit.promise;
    proc.stdout?.emit('end');
    expect(release).not.toHaveBeenCalled();
    proc.stderr?.emit('end');
    expect(release).toHaveBeenCalledTimes(1);
    proc.emit('close', 0, null);
    await new Promise<void>((resolve) => setImmediate(resolve));
    cleanup.reject(failure);
    await expect(pending).rejects.toBe(failure);
    expect(stop).not.toHaveBeenCalled();
  },
);

posix(
  'task exit starts bounded drain before transport close; inherited pipes require stop not release',
  async () => {
    const { owner, exit, cleanup, release, stop, proc } = controlled();
    const managed = adaptSupervisedSearch(owner, { postExitDrainMs: 0 });
    stop.mockImplementation(() => {
      cleanup.resolve();
      return cleanup.promise;
    });
    exit.resolve({ code: 2, signal: null });
    await exit.promise;
    expect(managed.readExit()).toEqual({ code: 2, signal: null });
    expect(await within(managed.completed)).toMatchObject({
      code: 2,
      error: expect.stringContaining('Output drain deadline exceeded'),
    });
    managed.stop();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith(0);
    expect(release).not.toHaveBeenCalled();
    expect(proc.stdout?.destroyed).toBe(true);
    expect(proc.stderr?.destroyed).toBe(true);
  },
);

posix(
  'a stalled cleanup is bounded independently of the task exit',
  async () => {
    const { owner, stop, proc } = controlled();
    const controller = new AbortController();
    const pending = runProcess(
      ['unused'],
      { killGraceMs: 0, cleanupTimeoutMs: 0, postCloseDrainMs: 0 },
      controller.signal,
      () => owner,
    );
    controller.abort();
    await expect(within(pending)).rejects.toBeInstanceOf(
      CleanupUnconfirmedError,
    );
    expect(stop).toHaveBeenCalledTimes(1);
    expect(proc.stdout?.destroyed).toBe(true);
    expect(proc.stderr?.destroyed).toBe(true);
  },
);

posix('signal-only exits fail for direct and supervised helpers', async () => {
  const args = task("process.kill(process.pid,'SIGKILL')");
  expect((await runProcess(args, { killProcessGroup: false })).exitCode).toBe(
    1,
  );
  expect((await runProcess(args, {}, undefined, spawn)).exitCode).toBe(1);
});

posix(
  'bare supervisor death after task exit does not authorize a stale numeric kill',
  async () => {
    const owner = spawn(task('process.exit(0)'));
    expect((await owner.exited).code).toBe(0);
    owner.proc.kill('SIGKILL');
    await expect(owner.closed).rejects.toBeInstanceOf(CleanupUnconfirmedError);
    await expect(owner.release()).rejects.toBeInstanceOf(
      CleanupUnconfirmedError,
    );
    const kill = spyOn(process, 'kill').mockImplementation(() => true);
    await expect(owner.stop(0)).rejects.toBeInstanceOf(CleanupUnconfirmedError);
    expect(kill).not.toHaveBeenCalled();
  },
);

posix('a requested stop does not confirm an unexpected SIGKILL', async () => {
  const owner = spawn(task('process.exit(0)'));
  await owner.exited;
  owner.proc.kill('SIGSTOP');
  const stopped = owner.stop(0);
  owner.proc.kill('SIGKILL');
  await expect(stopped).rejects.toBeInstanceOf(CleanupUnconfirmedError);
});

posix('direct helper ignoring TERM is reaped after escalation', async () => {
  const dir = temps.createDir();
  const marker = join(dir, 'pid');
  const controller = new AbortController();
  const observer = watch(dir);
  const written = once(observer, 'change');
  try {
    const pending = runProcess(
      task(
        `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000);`,
      ),
      { killProcessGroup: false, killGraceMs: 40 },
      controller.signal,
    );
    await within(written);
    controller.abort();
    expect((await within(pending)).aborted).toBe(true);
    const pid = Number(readFileSync(marker, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    observer.close();
    controller.abort();
  }
});

posix(
  'direct drain closes an inherited stdout after the task exits',
  async () => {
    const marker = join(temps.createDir(), 'pid');
    const script = `const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore',process.stdout,'ignore']});
    require('node:fs').writeFileSync(${JSON.stringify(marker)},String(child.pid));process.stdout.write('ready');process.exit(0);`;
    try {
      expect(
        await within(
          runProcess(task(script), {
            killProcessGroup: false,
            postCloseDrainMs: 100,
          }),
        ),
      ).toMatchObject({ exitCode: 0, stdout: 'ready' });
    } finally {
      const pid = Number(readFileSync(marker, 'utf8'));
      if (pid > 0) process.kill(pid, 'SIGKILL');
    }
  },
);

posix(
  'the parent watchdog rejects cleanup without claiming it killed a suspended supervisor',
  async () => {
    const owner = spawn(task(idle), { killGraceMs: 0, cleanupTimeoutMs: 30 });
    await ready(owner);
    expect(owner.proc.kill('SIGSTOP')).toBe(true);
    await expect(within(owner.stop(0))).rejects.toBeInstanceOf(
      CleanupUnconfirmedError,
    );
    expect(owner.proc.stdout?.destroyed).toBe(true);
    expect(owner.proc.stderr?.destroyed).toBe(true);
    expect(owner.proc.signalCode).toBeNull();
  },
);

posix(
  'missing auxiliary Node is infrastructure failure, not task failure',
  async () => {
    const supervisorExecutable = '/definitely-missing-betterglob-node';
    await expect(
      ensureSupervisorRuntime(undefined, supervisorExecutable),
    ).rejects.toBeInstanceOf(SupervisorRuntimeError);
    const owner = spawn(task('process.exit(0)'), { supervisorExecutable });
    await expect(owner.exited).rejects.toBeInstanceOf(SupervisorRuntimeError);
    await expect(owner.closed).rejects.toBeInstanceOf(CleanupUnconfirmedError);
  },
);

posix(
  'collects both pipes from launch, preserves literal arguments and releases once after EOF',
  async () => {
    const literal = 'literal $(exit 91); "quoted"\nnext line';
    const args = [
      ...task(
        "process.stdout.write(process.argv[1]);process.stderr.write('err');process.exitCode=23;",
      ),
      literal,
    ];
    const owner = spawn(args);
    const release = spyOn(owner, 'release');
    const result = await runProcess(args, {}, undefined, () => owner);
    expect(result).toEqual({
      exitCode: 23,
      stdout: literal,
      stderr: 'err',
      aborted: false,
    });
    expect(owner.exitCode).toBe(23);
    expect(release).toHaveBeenCalledTimes(1);
    expect(owner.proc.signalCode).toBe('SIGKILL');
    const kill = spyOn(process, 'kill').mockImplementation(() => true);
    await owner.stop(0);
    expect(kill).not.toHaveBeenCalled();
  },
);

// Only the TERM-resistant process holds this socket, independently of supervisor IPC.
async function withResistantProcess(
  check: (script: string, connected: Promise<Socket>) => Promise<void>,
) {
  const path = join(temps.createDir(), 'lifetime');
  const connected = Promise.withResolvers<Socket>();
  const server = createServer(connected.resolve);
  try {
    await once(server.listen(path), 'listening');
    const script = `process.on('SIGTERM',()=>{});require('node:net').connect(${JSON.stringify(path)});`;
    await check(script, connected.promise);
  } finally {
    server.close();
    void connected.promise.then((socket) => socket.destroy());
  }
}

posix(
  'abort retains the supervisor after the worker exits on TERM with a resistant descendant',
  () =>
    withResistantProcess(async (descendant, connected) => {
      const controller = new AbortController();
      const args = task(`process.on('SIGTERM',()=>process.exit(0));
    require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'ignore'});`);
      const owner = spawn(args, { killGraceMs: 150 });
      const pending = runProcess(
        args,
        { killGraceMs: 150 },
        controller.signal,
        () => owner,
      );
      const socket = await connected;
      const ended = once(socket.resume(), 'end');
      controller.abort();
      expect((await owner.exited).code).toBe(0);
      expect(owner.proc.signalCode).toBeNull();
      expect(socket.readableEnded).toBe(false);
      expect(await pending).toMatchObject({ aborted: true, exitCode: 0 });
      expect(owner.proc.signalCode).toBe('SIGKILL');
      await ended;
    }),
);

posix(
  'a pending release cannot authorize early cleanup after stop',
  async () => {
    const owner = spawn(
      task(`process.on('SIGTERM',()=>process.exit(0));${idle}`),
      { killGraceMs: 150 },
    );
    await ready(owner);
    void owner.release();
    void owner.stop();
    await owner.exited;
    expect(owner.proc.signalCode).toBeNull();
    await owner.closed;
    expect(owner.proc.signalCode).toBe('SIGKILL');
  },
);

posix('a pre-aborted task stops without releasing', async () => {
  const args = task(idle);
  const owner = spawn(args, { killGraceMs: 20 });
  const release = spyOn(owner, 'release');
  const result = await runProcess(args, {}, AbortSignal.abort(), () => owner);
  expect(result.aborted).toBe(true);
  expect(owner.proc.signalCode).toBe('SIGKILL');
  expect(release).not.toHaveBeenCalled();
});

posix('private IPC disconnect initiates cleanup but cannot confirm it', () =>
  withResistantProcess(async (worker, connected) => {
    const owner = spawn(task(worker), { killGraceMs: 30 });
    const ended = once((await connected).resume(), 'end');
    const exited = once(owner.proc, 'exit');
    owner.proc.disconnect();
    await expect(owner.closed).rejects.toBeInstanceOf(CleanupUnconfirmedError);
    await Promise.all([exited, ended]);
    expect(owner.proc.signalCode).toBe('SIGKILL');
    await expect(owner.exited).rejects.toBeInstanceOf(CleanupUnconfirmedError);
  }),
);

posix(
  'drains partial output when a real descendant holds pipes open',
  async () => {
    const args = task(
      `require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'}).unref();process.stdout.write('partial');`,
    );
    const result = await within(
      runProcess(
        args,
        { killGraceMs: 30, postCloseDrainMs: 20 },
        undefined,
        spawn,
      ),
    );
    expect(result).toMatchObject({ exitCode: 0, stdout: 'partial' });
    expect(owners[0].proc.signalCode).toBe('SIGKILL');
  },
);

posix.each(['stdout', 'stderr'] as const)(
  'an early %s error destroys both supervised pipes',
  async (stream) => {
    const args = task(idle);
    const owner = spawn(args, { killGraceMs: 30 });
    const pending = runProcess(args, {}, undefined, () => owner);
    const error = new Error('read failed');
    await ready(owner);
    owner.proc[stream]?.emit('error', error);
    expect(owner.proc.stdout?.destroyed).toBe(true);
    expect(owner.proc.stderr?.destroyed).toBe(true);
    await expect(within(pending)).rejects.toBe(error);
    expect(owner.proc.signalCode).toBe('SIGKILL');
  },
);

posix(
  'reports task spawn errors over IPC without an unobserved rejection',
  async () => {
    await expect(
      runProcess(
        ['/definitely-missing-betterglob-command'],
        { killGraceMs: 10 },
        undefined,
        spawn,
      ),
    ).rejects.toThrow('ENOENT');
  },
);
