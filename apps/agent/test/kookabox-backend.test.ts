import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { NotFoundError, ValidationError } from '@openhermit/shared';
import { KookaBoxError } from 'kookabox';

import { KookaboxExecBackend } from '../src/core/backends/kookabox.js';

type RunOptions = { cwd?: string; timeoutSeconds?: number; env?: Record<string, string>; signal?: AbortSignal };
type RunResult = { exitCode: number; stdout: string; stderr: string; timedOut: boolean };

const ok = (stdout = ''): RunResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
const gone = () => new KookaBoxError('not_found', 'Box not found.', 404);

const fakeBox = (id = 'box-1', status = 'running') => {
  const box = {
    id,
    status,
    calls: [] as string[],
    runs: [] as { command: string; options: RunOptions }[],
    written: new Map<string, string>(),
    onRun: (async () => ok()) as (command: string, options: RunOptions) => Promise<RunResult>,
    run: async (command: string, options: RunOptions = {}) => {
      box.runs.push({ command, options });
      return box.onRun(command, options);
    },
    start: async () => { box.calls.push('start'); box.status = 'running'; },
    pause: async () => { box.calls.push('pause'); box.status = 'paused'; },
    delete: async () => { box.calls.push('delete'); },
    refresh: async () => { box.calls.push('refresh'); },
    files: {
      write: async (file: string, data: Uint8Array) => { box.written.set(file, Buffer.from(data).toString()); },
      readBytes: async (_file: string): Promise<Uint8Array> => Buffer.from('data'),
    },
  };
  return box;
};

const setup = (options: {
  config?: Record<string, unknown>;
  state?: Record<string, unknown>;
  context?: Record<string, unknown>;
  get?: (id: string) => Promise<unknown>;
  boxes?: ReturnType<typeof fakeBox>[];
} = {}) => {
  const boxes = options.boxes ?? [fakeBox()];
  const created: Record<string, unknown>[] = [];
  const store = { state: options.state ?? {} };
  const client = {
    boxes: {
      get: options.get ?? (async () => boxes[0]),
      create: async (request: Record<string, unknown>) => {
        created.push(request);
        return boxes[Math.min(created.length, boxes.length) - 1];
      },
    },
  };
  const backend = new KookaboxExecBackend(
    { type: 'kookabox', ...options.config },
    {
      agentId: 'agent-test',
      workspaceDir: '/tmp/agent-test',
      containerManager: {},
      getRuntimeState: async () => ({ ...store.state }),
      setRuntimeState: async (state: Record<string, unknown>) => { store.state = state; },
      ...options.context,
    } as never,
    client as never,
  );
  return { backend, box: boxes[0]!, created, store };
};

test('KookaBox creates one box for concurrent calls and remembers it', async () => {
  const { backend, created, store } = setup({
    config: { isolation: 'microvm', memory_mb: 1024, disk_mb: 2048, sleep_after_seconds: 900 },
  });
  const ensured: boolean[] = [];
  backend.onEnsured = async ({ fresh }) => { ensured.push(fresh); };
  await Promise.all([backend.ensure(), backend.ensure(), backend.exec('true')]);
  assert.deepEqual(created, [{
    name: 'openhermit-agent-test',
    metadata: { openhermit_agent: 'agent-test' },
    isolation: 'microvm',
    memoryMb: 1024,
    diskMb: 2048,
    sleepAfterSeconds: 900,
  }]);
  assert.equal((store.state['kookabox'] as { boxId: string }).boxId, 'box-1');
  assert.deepEqual(ensured, [true]);
});

test('KookaBox reconnects to its box, and starts one that is not running', async () => {
  for (const status of ['running', 'sleeping', 'paused', 'stopped']) {
    const { backend, box, created } = setup({
      boxes: [fakeBox('box-1', status)], state: { kookabox: { boxId: 'box-1' }, other: 1 },
    });
    await backend.ensure();
    assert.deepEqual(box.calls, status === 'running' ? [] : ['start'], status);
    assert.equal(created.length, 0);
  }
});

test('KookaBox replaces only a box that is gone', async () => {
  const state = { kookabox: { boxId: 'old' } };
  const lost = setup({ state, get: async () => { throw gone(); } });
  await lost.backend.ensure();
  assert.equal(lost.created.length, 1);

  const denied = setup({
    state, get: async () => { throw new KookaBoxError('unauthorized', 'no', 401); },
  });
  await assert.rejects(() => denied.backend.ensure(), /no/);
  assert.equal(denied.created.length, 0);
});

test('KookaBox deletes a new box that could not be recorded', async () => {
  const { backend, box } = setup({
    context: { setRuntimeState: async () => { throw new Error('db down'); } },
  });
  await assert.rejects(() => backend.ensure(), /db down/);
  assert.deepEqual(box.calls, ['delete']);
});

test('KookaBox exec passes folder, time and variables, and exports reserved names', async () => {
  const { backend, box } = setup({
    config: { timeout_ms: 9_999_999 },
    context: { passThroughEnvProvider: async () => ({ SHARED: 'a', OVERRIDE: 'old', HOME: "/it's" }) },
  });
  box.onRun = async () => ({ exitCode: 42, stdout: 'out', stderr: 'err', timedOut: false });
  const result = await backend.exec('echo hi', { env: { OVERRIDE: 'new' } });
  assert.deepEqual([result.exitCode, result.stdout, result.stderr], [42, 'out', 'err']);
  assert.deepEqual(box.runs.at(-1), {
    command: `export HOME='/it'\\''s'\necho hi`,
    options: { cwd: '/home/sandbox', timeoutSeconds: 900, env: { SHARED: 'a', OVERRIDE: 'new' } },
  });
});

test('KookaBox exec reports a timeout with the partial output', async () => {
  const { backend, box } = setup({ config: { timeout_ms: 1000 } });
  box.onRun = async () => ({ exitCode: 124, stdout: 'part', stderr: 'warn', timedOut: true });
  const result = await backend.exec('sleep 9');
  assert.equal(result.exitCode, 137);
  assert.equal(result.stdout, 'part');
  assert.equal(result.stderr, 'warn\nCommand timed out after 1000ms');
});

test('KookaBox exec looks the box up again after a failed call, not after an abort', async () => {
  let gets = 0;
  const box = fakeBox();
  const { backend } = setup({ boxes: [box], get: async () => { gets += 1; return box; } });
  await backend.ensure();
  box.onRun = async () => { throw new KookaBoxError('box_not_running', 'not running', 409); };
  assert.equal((await backend.exec('true')).stderr, 'not running');
  box.onRun = async () => ok();
  await backend.exec('true');
  assert.equal(gets, 1);

  const controller = new AbortController();
  box.onRun = (_command, { signal }) => new Promise((_resolve, reject) => {
    signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const pending = backend.exec('sleep 99', { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  assert.equal((await pending).exitCode, 1);
  box.onRun = async () => ok();
  await backend.exec('true');
  assert.equal(gets, 1);
});

test('KookaBox shutdown pauses, and keeps the box when that fails', async () => {
  const { backend, box } = setup();
  await backend.shutdown();
  assert.deepEqual(box.calls, []);
  await backend.ensure();
  const pause = box.pause;
  box.pause = async () => { throw new Error('pause failed'); };
  await assert.rejects(() => backend.shutdown(), /pause failed/);
  box.pause = pause;
  await backend.shutdown();
  await backend.ensure();
  assert.deepEqual(box.calls, ['pause', 'start']);
});

test('KookaBox skill sync stages uploads, cleans up on failure, and waits while cold', async (t) => {
  const source = await mkdtemp(path.join(tmpdir(), 'kookabox-skill-'));
  t.after(() => rm(source, { recursive: true, force: true }));
  await writeFile(path.join(source, 'SKILL.md'), 'hello');
  const skills = [{ id: 'one', sourcePath: source, source: 'system' as const }];

  const { backend, box, store } = setup();
  await backend.syncSkills(skills);
  assert.equal(box.runs.length, 0);
  assert.equal(store.state['pending_sync_skills'], true);

  await backend.ensure();
  await backend.syncSkills(skills);
  const [file] = [...box.written.keys()];
  assert.match(file!, /^\/home\/sandbox\/\.openhermit\/skills\/\.kookabox-stage-[^/]+\/system\/one\/SKILL\.md$/);
  assert.equal(store.state['pending_sync_skills'], undefined);

  box.onRun = async (command) => (command.includes('set -eu') ? { ...ok(), exitCode: 1, stderr: 'full' } : ok());
  await assert.rejects(() => backend.syncSkills(skills), /swap failed: full/);
  assert.match(box.runs.at(-1)!.command, /^rm -rf '.*kookabox-stage-/);
});

test('KookaBox files tell a missing file from a missing box', async () => {
  const { backend, box } = setup();
  await backend.ensure();
  box.files.readBytes = async () => { throw new KookaBoxError('not_found', 'file not found', 404); };
  await assert.rejects(() => backend.files.read('/home/sandbox/x'), NotFoundError);
  box.refresh = async () => { throw gone(); };
  await assert.rejects(() => backend.files.read('/home/sandbox/x'), KookaBoxError);
  await assert.rejects(() => backend.files.read('relative'), ValidationError);

  box.onRun = async () => ({ ...ok(), exitCode: 3 });
  assert.equal(await backend.files.stat('/home/sandbox/x'), null);
});

test('KookaBox files parse listings and refuse to overwrite with mode=create', async () => {
  const { backend, box } = setup();
  box.onRun = async () => ok('f\x003\x00.hid\nden\x00d\x004096\x00sub\x00');
  assert.deepEqual(await backend.files.list('/home/sandbox'), [
    { name: '.hid\nden', type: 'file', size: 3 },
    { name: 'sub', type: 'directory' },
  ]);
  box.onRun = async () => ({ ...ok(), exitCode: 73 });
  await assert.rejects(
    () => backend.files.write('/home/sandbox/a', Buffer.from('x'), 'create'), /already exists/,
  );
});
