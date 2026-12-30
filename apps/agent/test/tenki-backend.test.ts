import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ValidationError } from '@openhermit/shared';
import { FileNotFoundError, UnauthorizedError } from '@tenkicloud/sandbox';

import { TenkiExecBackend } from '../src/core/backends/tenki.js';
import { TenkiFileBackend, toTenkiFsPath } from '../src/core/backends/file-backend.js';

const bytes = (value: string): Uint8Array => new TextEncoder().encode(value);

const processHandle = (
  result: Promise<{ exitCode: number; stdout: Uint8Array; stderr: Uint8Array }>,
  kill: () => Promise<void> = async () => undefined,
) => Object.assign(result, { kill });

const context = {
  agentId: 'agent-test',
  workspaceDir: '/tmp/agent-test',
  containerManager: {} as never,
};

test('Tenki filesystem paths translate from absolute agent paths to SDK-relative paths', () => {
  assert.equal(toTenkiFsPath('/home/tenki', '/home/tenki/work/probe.txt'), 'work/probe.txt');
  assert.equal(toTenkiFsPath('/home/tenki', '/home/tenki'), '.');
  assert.throws(() => toTenkiFsPath('/home/tenki', '/tmp/probe.txt'), ValidationError);
});

test('Tenki uses the connected image for commands, saved cwd and file paths', async () => {
  for (const [baseImageId, user, override, resume] of [
    ['sandbox', 'tenki', undefined, false],
    ['sandbox-v2', 'sandbox', undefined, false],
    ['sandbox-v2', 'sandbox', undefined, true],
    ['sandbox-v2', 'sandbox', '/custom', false],
  ] as const) {
    const home = override ?? `/home/${user}`;
    const session = {
      id: 'session-1', state: 'RUNNING', baseImageId,
      run: (_argv: string[], options: { cwd: string }) =>
        processHandle(Promise.resolve({ exitCode: 0, stdout: bytes(options.cwd), stderr: bytes('') })),
      readFile: async (file: string) => bytes(file),
    };
    let state: Record<string, unknown> = resume ? { tenki: { sessionId: session.id, cwd: '/home/tenki' } } : {};
    const backend = new TenkiExecBackend(
      { type: 'tenki', ...(override ? { agent_home: override } : {}) },
      { ...context, getRuntimeState: async () => state, setRuntimeState: async (next) => { state = next; } },
      (resume ? { get: async () => session } : { createAndWait: async () => session }) as never,
    );
    if (resume) {
      await backend.prepareHome();
      assert.equal(backend.agentHome, home);
    } else {
      // A file operation can be the first request that starts the sandbox.
      assert.equal((await backend.files.read(`${home}/probe.txt`)).data.toString(), 'probe.txt');
    }
    assert.equal((await backend.exec('pwd')).stdout, home);
    assert.equal(backend.agentHome, home);
    assert.equal(backend.username, user);
    assert.equal((state['tenki'] as { cwd: string }).cwd, home);
    assert.equal((await backend.files.read(`${home}/probe.txt`)).data.toString(), 'probe.txt');
  }
});

test('Tenki resolves the workspace before tools advertise paths without creating a VM', async () => {
  const backend = new TenkiExecBackend(
    { type: 'tenki', workspace_id: 'workspace-test' }, context,
    { getBaseImageDefaults: async (workspaceId: string) => {
      assert.equal(workspaceId, 'workspace-test');
      return { workdir: '/home/sandbox', user: 'sandbox' };
    } } as never,
  );
  await backend.prepareHome();
  assert.equal(backend.agentHome, '/home/sandbox');
});

test('Tenki exec preserves normal non-zero command results', async () => {
  let createOptions: Record<string, unknown> | undefined;
  const session = {
    id: 'session-1', state: 'RUNNING', mkdir: async () => undefined,
    run: () => processHandle(Promise.resolve({ exitCode: 42, stdout: bytes('out'), stderr: bytes('err') })),
    closeIfOpen: async () => undefined,
  };
  const client = { createAndWait: async (options: Record<string, unknown>) => {
    createOptions = options;
    return session;
  } };
  const backend = new TenkiExecBackend(
    { type: 'tenki' }, context as never, client as never,
  );

  const result = await backend.exec('exit 42');
  assert.equal(result.stdout, 'out');
  assert.equal(result.stderr, 'err');
  assert.equal(result.exitCode, 42);
  assert.ok(result.durationMs >= 0);
  assert.ok(createOptions && !('projectId' in createOptions));
});

test('Tenki exec passes the command budget, cwd and environment to the SDK', async () => {
  let runOptions: import('@tenkicloud/sandbox').ProcessRunOptions | undefined;
  const session = {
    id: 'session-1', state: 'RUNNING', mkdir: async () => undefined,
    run: (_argv: string[], options: import('@tenkicloud/sandbox').ProcessRunOptions) => {
      runOptions = options;
      return processHandle(Promise.resolve({ exitCode: 0, stdout: bytes('ok'), stderr: bytes('') }));
    },
    closeIfOpen: async () => undefined,
  };
  const backend = new TenkiExecBackend(
    { type: 'tenki', timeout_ms: 1000 },
    { ...context, passThroughEnvProvider: async () => ({ SHARED: 'inherited', OVERRIDE: 'old' }) } as never,
    { createAndWait: async () => session } as never,
  );

  assert.equal((await backend.exec('true', { cwd: '/home/tenki/work', env: { OVERRIDE: 'new' } })).exitCode, 0);
  assert.deepEqual(runOptions, {
    cwd: '/home/tenki/work', timeoutMs: 1000, env: { SHARED: 'inherited', OVERRIDE: 'new' },
    signal: runOptions?.signal,
  });
  assert.ok(runOptions?.signal instanceof AbortSignal);
  assert.equal(runOptions.signal.aborted, false);
});

test('Tenki exec aborts a stalled transport after the guest timeout grace', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal: AbortSignal | undefined;
  let creates = 0;
  const session = {
    id: 'session-1', state: 'RUNNING', closeIfOpen: async () => undefined,
    run: (_argv: string[], options: { signal: AbortSignal }) => {
      signal = options.signal;
      return processHandle(new Promise(() => undefined), () => new Promise(() => undefined));
    },
  };
  const backend = new TenkiExecBackend(
    { type: 'tenki', timeout_ms: 1000 }, context as never,
    { createAndWait: async () => { creates += 1; return session; } } as never,
  );
  await backend.ensure();
  const pending = backend.exec('sleep 30');
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1000);
  assert.ok(signal);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(5000);
  const result = await pending;
  assert.equal(signal.aborted, true);
  assert.equal(result.exitCode, 137);
  assert.match(result.stderr, /Command timed out after 1000ms/);
  assert.match(result.stderr, /no response within 5000ms/);
  await backend.ensure();
  assert.equal(creates, 2);
});

test('Tenki exec keeps guest timeout output arriving during the grace period', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal: AbortSignal | undefined;
  let finish!: (result: { exitCode: number; stdout: Uint8Array; stderr: Uint8Array; timedOut: boolean }) => void;
  const session = {
    id: 'session-1', state: 'RUNNING', closeIfOpen: async () => undefined,
    run: (_argv: string[], options: { signal: AbortSignal }) => {
      signal = options.signal;
      return processHandle(new Promise((resolve) => { finish = resolve; }));
    },
  };
  const backend = new TenkiExecBackend(
    { type: 'tenki', timeout_ms: 1000 }, context as never,
    { createAndWait: async () => session } as never,
  );
  await backend.ensure();
  const pending = backend.exec('sleep 30');
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1500);
  finish({ exitCode: 0, stdout: bytes('partial'), stderr: bytes('diagnostic'), timedOut: true });
  const result = await pending;
  assert.equal(result.stdout, 'partial');
  assert.equal(result.stderr, 'diagnostic\nCommand timed out after 1000ms');
  assert.equal(result.exitCode, 137);
  t.mock.timers.tick(5000);
  assert.equal(signal?.aborted, false);
});

for (const exitCode of [0, -1, 3]) {
  test(`Tenki exec reports SDK timeout with exit code ${exitCode} and preserves partial output`, async () => {
    const session = {
      id: 'session-1', state: 'RUNNING', mkdir: async () => undefined,
      run: () => processHandle(Promise.resolve({
        exitCode, stdout: bytes('partial output'), stderr: bytes('partial error'), timedOut: true,
      })),
      closeIfOpen: async () => undefined,
    };
    const backend = new TenkiExecBackend(
      { type: 'tenki', timeout_ms: 1000 }, context as never,
      { createAndWait: async () => session } as never,
    );

    const result = await backend.exec('sleep 10');
    assert.equal(result.stdout, 'partial output');
    assert.equal(result.stderr, 'partial error\nCommand timed out after 1000ms');
    assert.equal(result.exitCode, 137);
  });
}

test('Tenki exec reports a silent timeout without discarding the live session', async () => {
  let creates = 0;
  const session = {
    id: 'session-1', state: 'RUNNING', mkdir: async () => undefined,
    run: () => processHandle(Promise.resolve({
      exitCode: 0, stdout: bytes(''), stderr: bytes(''), timedOut: true,
    })),
    closeIfOpen: async () => undefined,
  };
  const backend = new TenkiExecBackend(
    { type: 'tenki', timeout_ms: 1000 }, context as never,
    { createAndWait: async () => { creates += 1; return session; } } as never,
  );

  const result = await backend.exec('sleep 10');
  assert.equal(result.stderr, 'Command timed out after 1000ms');
  assert.equal(result.exitCode, 137);
  await backend.exec('sleep 10');
  assert.equal(creates, 1);
});

test('Tenki ensure serializes concurrent sandbox creation', async () => {
  let creates = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const session = {
    id: 'session-1', state: 'RUNNING', closeIfOpen: async () => undefined,
  };
  const backend = new TenkiExecBackend(
    { type: 'tenki' }, context as never,
    { createAndWait: async () => { creates += 1; await gate; return session; } } as never,
  );

  const first = backend.ensure();
  const second = backend.ensure();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(creates, 1);
  release();
  await Promise.all([first, second]);
});

test('Tenki exec invalidates the session when process handle rejects', async () => {
  let creates = 0;
  const session = {
    id: 'session-1', state: 'RUNNING', closeIfOpen: async () => undefined,
    run: () => processHandle(Promise.reject(new Error('transport'))),
  };
  const backend = new TenkiExecBackend(
    { type: 'tenki', timeout_ms: 60_000 }, context as never,
    { createAndWait: async () => { creates += 1; return session; } } as never,
  );
  const result = await backend.exec('true');
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr, 'transport');
  await backend.exec('true');
  assert.equal(creates, 2);
});

test('Tenki reconnect does not create a duplicate after auth failure', async () => {
  let created = false;
  const backend = new TenkiExecBackend(
    { type: 'tenki' },
    {
      ...context,
      getRuntimeState: async () => ({ tenki: { sessionId: 'old', cwd: '/home/tenki', updatedAt: 'now' } }),
      setRuntimeState: async () => undefined,
    } as never,
    {
      get: async () => { throw new UnauthorizedError('denied'); },
      createAndWait: async () => { created = true; throw new Error('must not create'); },
    } as never,
  );

  await assert.rejects(() => backend.ensure(), UnauthorizedError);
  assert.equal(created, false);
});

test('Tenki sessionless skill sync executes immediately without persistence hooks', async () => {
  let swaps = 0;
  const session = {
    id: 'session-1', state: 'RUNNING', mkdir: async () => undefined,
    run: () => {
      swaps += 1;
      return processHandle(Promise.resolve({ exitCode: 0, stdout: bytes(''), stderr: bytes('') }));
    },
    closeIfOpen: async () => undefined,
  };
  const backend = new TenkiExecBackend(
    { type: 'tenki' }, context as never,
    { createAndWait: async () => session } as never,
  );

  await backend.syncSkills([]);
  // ensure(), then the manifest read and the commit that applySkillSync runs.
  assert.equal(swaps, 3);
});

test('Tenki shutdown keeps live handle when pause fails', async () => {
  let creates = 0;
  const session = {
    id: 'session-1', state: 'RUNNING', mkdir: async () => undefined,
    pause: async () => { throw new Error('pause failed'); },
    run: () => processHandle(Promise.resolve({ exitCode: 0, stdout: bytes('ok'), stderr: bytes('') })),
    closeIfOpen: async () => undefined,
  };
  const backend = new TenkiExecBackend(
    { type: 'tenki' }, context as never,
    { createAndWait: async () => { creates += 1; return session; } } as never,
  );
  await backend.ensure();

  await assert.rejects(() => backend.shutdown(), /pause failed/);
  assert.equal((await backend.exec('true')).stdout, 'ok');
  assert.equal(creates, 1);
});

test('Tenki stat uses SDK mtime and list includes hidden entries', async () => {
  let listOptions: unknown;
  const session = {
    stat: async () => ({ path: '/x', size: 3n, mode: 0, isDir: false, modifiedUnixNs: 1_700_000_000_000_000_000n }),
    list: async (_path: string, options: unknown) => {
      listOptions = options;
      return [{ path: '/dir/.hidden', size: 2n, mode: 0, isDir: false, modifiedUnixNs: 0n }];
    },
  };
  const backend = new TenkiFileBackend();
  backend.getSession = () => session as never;

  assert.equal((await backend.stat('/home/tenki/x'))?.mtime, '2023-11-14T22:13:20.000Z');
  assert.deepEqual(await backend.list('/home/tenki/dir'), [{ name: '.hidden', type: 'file', size: 2 }]);
  assert.deepEqual(listOptions, { includeHidden: true });
});

test('Tenki delete refuses directories and transport stat errors invalidate', async () => {
  let removed = false;
  let invalidated = false;
  const backend = new TenkiFileBackend();
  backend.invalidate = () => { invalidated = true; };
  backend.getSession = () => ({
    stat: async () => ({ path: '/dir', size: 0n, mode: 0, isDir: true, modifiedUnixNs: 0n }),
    run: async () => { removed = true; return { exitCode: 0, stdout: bytes(''), stderr: bytes('') }; },
  }) as never;

  await assert.rejects(() => backend.delete('/home/tenki/dir'), ValidationError);
  assert.equal(removed, false);

  backend.getSession = () => ({ stat: async () => { throw new Error('transport'); } }) as never;
  await assert.rejects(() => backend.stat('/home/tenki/x'), /transport/);
  assert.equal(invalidated, true);
});

test('Tenki stat maps only SDK file-not-found errors to null', async () => {
  let invalidated = false;
  const backend = new TenkiFileBackend();
  backend.invalidate = () => { invalidated = true; };
  backend.getSession = () => ({
    stat: async () => { throw new FileNotFoundError('missing'); },
  }) as never;

  assert.equal(await backend.stat('/home/tenki/missing'), null);
  assert.equal(invalidated, false);
});

test('Tenki exec keeps the session when the caller aborts', async () => {
  let creates = 0;
  let calls = 0;
  const session = {
    id: 'session-1', state: 'RUNNING', closeIfOpen: async () => undefined,
    run: (_cmd: string[], opts: { signal: AbortSignal }) => {
      calls += 1;
      if (calls > 1) return processHandle(Promise.resolve({ exitCode: 0, stdout: bytes(''), stderr: bytes('') }));
      return processHandle(new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(new Error('Command aborted')), { once: true });
      }));
    },
  };
  const backend = new TenkiExecBackend(
    { type: 'tenki', timeout_ms: 60_000 }, context as never,
    { createAndWait: async () => { creates += 1; return session; } } as never,
  );
  const controller = new AbortController();
  const pending = backend.exec('sleep 999', { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  assert.equal((await pending).exitCode, 1);
  await backend.exec('true');
  assert.equal(creates, 1);
});
