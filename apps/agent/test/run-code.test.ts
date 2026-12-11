import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createRunCodeTool, createRunCodeToolset, runCommand, shellQuote } from '../src/tools/run-code.js';
import { createBuiltInToolsets } from '../src/tools.js';
import type { ToolContext } from '../src/tools/shared.js';

// --- Fakes ----------------------------------------------------------------

interface ExecCall {
  command: string;
  opts?: { cwd?: string; env?: Record<string, string> };
}

const makeFakeBackend = (sink: { execs: ExecCall[]; writes: { path: string; data: string }[] }) => ({
  id: 'sandbox-default',
  type: 'fake',
  label: 'Fake sandbox',
  username: 'agent',
  agentHome: '/home/agent',
  ensure: async () => {},
  exec: async (command: string, opts?: { cwd?: string; env?: Record<string, string> }) => {
    sink.execs.push({ command, ...(opts ? { opts } : {}) });
    return { stdout: 'hello from program', stderr: '', exitCode: 0, durationMs: 7 };
  },
  files: {
    write: async (path: string, data: Buffer) => {
      sink.writes.push({ path, data: data.toString('utf8') });
    },
  },
  syncSkills: async () => {},
  shutdown: async () => {},
});

const makeContext = (
  backend: ReturnType<typeof makeFakeBackend> | undefined,
  extra: Partial<ToolContext> = {},
): ToolContext =>
  ({
    security: {},
    agentId: 'agent-1',
    sessionId: 'session-1',
    ...(backend
      ? { execBackendManager: { get: (_alias?: string) => backend, list: () => [backend] } }
      : {}),
    ...extra,
  }) as unknown as ToolContext;

// --- Tool execution -------------------------------------------------------

test('run_code: is unavailable without an exec backend', async () => {
  const tool = createRunCodeTool(makeContext(undefined));
  const res = await tool.execute('call-1', { source: 'print(1)' });
  assert.match((res.content[0] as { text: string }).text, /unavailable/i);
});

test('run_code: transpiles TypeScript on the host and runs it with plain node by default', async () => {
  const sink = { execs: [] as ExecCall[], writes: [] as { path: string; data: string }[] };
  const tool = createRunCodeTool(makeContext(makeFakeBackend(sink)));
  const res = await tool.execute('call-1', { source: 'const msg: string = "hi";\nconsole.log(msg);' });

  // Type-stripped program written under the agent home run-code dir as an ES module.
  assert.equal(sink.writes.length, 1);
  assert.match(sink.writes[0]!.path, /^\/home\/agent\/\.openhermit\/run-code\/program-call-1\.mjs$/);
  assert.doesNotMatch(sink.writes[0]!.data, /: string/);
  assert.match(sink.writes[0]!.data, /console\.log\(msg\)/);

  // mkdir -p then a plain node run — no tsx / npx download inside the sandbox.
  assert.match(sink.execs[0]!.command, /^mkdir -p /);
  assert.doesNotMatch(sink.execs[1]!.command, /npx|tsx/);
  assert.match(sink.execs[1]!.command, /command -v node .*exit 127; \}; node '[^']*program-call-1\.mjs'$/);

  const details = res.details as { exitCode: number; language: string; stdout: string };
  assert.equal(details.exitCode, 0);
  assert.equal(details.language, 'typescript');
  assert.equal(details.stdout, 'hello from program');
});

test('run_code: selects the runtime by language', async () => {
  const js = { execs: [] as ExecCall[], writes: [] as { path: string; data: string }[] };
  await createRunCodeTool(makeContext(makeFakeBackend(js))).execute('c', {
    source: 'x',
    language: 'javascript',
  });
  assert.match(js.execs[1]!.command, /; node '.*\.js'$/);

  const py = { execs: [] as ExecCall[], writes: [] as { path: string; data: string }[] };
  await createRunCodeTool(makeContext(makeFakeBackend(py))).execute('c', {
    source: 'x',
    language: 'python',
  });
  assert.match(py.execs[1]!.command, /command -v python3 .*; python3 '.*\.py'$/);
});

test('run_code: invalid TypeScript fails clearly without touching the sandbox', async () => {
  const sink = { execs: [] as ExecCall[], writes: [] as { path: string; data: string }[] };
  const tool = createRunCodeTool(makeContext(makeFakeBackend(sink)));
  const res = await tool.execute('call-1', { source: 'const a: = ;' });
  const details = res.details as { exitCode: number; stderr: string };
  assert.equal(details.exitCode, 1);
  assert.match(details.stderr, /TypeScript could not be transpiled/);
  assert.equal(sink.execs.length, 0);
  assert.equal(sink.writes.length, 0);
});

test('run_code: shell-quotes sandbox paths that contain spaces or quotes', async () => {
  const sink = { execs: [] as ExecCall[], writes: [] as { path: string; data: string }[] };
  const backend = { ...makeFakeBackend(sink), agentHome: "/home/my agent's home" };
  await createRunCodeTool(makeContext(backend)).execute('call-1', {
    source: 'print(1)',
    language: 'python',
  });
  assert.equal(
    sink.execs[0]!.command,
    `mkdir -p '/home/my agent'\\''s home/.openhermit/run-code'`,
  );
  assert.match(
    sink.execs[1]!.command,
    /; python3 '\/home\/my agent'\\''s home\/\.openhermit\/run-code\/program-call-1\.py'$/,
  );
});

test('shellQuote / runCommand: missing runtime fails with a clear message', () => {
  assert.equal(shellQuote("a b'c"), `'a b'\\''c'`);
  const cmd = runCommand('python', '/x/p.py');
  assert.match(cmd, /^command -v python3 >\/dev\/null 2>&1 \|\| \{ echo "run_code: 'python3' is not installed in this sandbox/);
  assert.match(cmd, /exit 127; \}/);
});

test('run_code: propagates session/agent identity env to the run', async () => {
  const sink = { execs: [] as ExecCall[], writes: [] as { path: string; data: string }[] };
  const tool = createRunCodeTool(makeContext(makeFakeBackend(sink)));
  await tool.execute('call-1', { source: 'x' });
  const runCall = sink.execs[1]!;
  assert.equal(runCall.opts?.env?.OPENHERMIT_SESSION_ID, 'session-1');
  assert.equal(runCall.opts?.env?.OPENHERMIT_AGENT_ID, 'agent-1');
  assert.equal(runCall.opts?.cwd, '/home/agent');
});

test('run_code: sanitizes an unsafe tool-call id into the filename', async () => {
  const sink = { execs: [] as ExecCall[], writes: [] as { path: string; data: string }[] };
  const tool = createRunCodeTool(makeContext(makeFakeBackend(sink)));
  await tool.execute('../../etc/passwd', { source: 'x' });
  assert.match(sink.writes[0]!.path, /program-_+etc_passwd\.mjs$/);
  assert.ok(!sink.writes[0]!.path.includes('..'));
});

test('run_code: is owner-gated by default', () => {
  const tool = createRunCodeTool(makeContext(undefined));
  assert.deepEqual(tool.policy?.defaultGrants, [{ type: 'role', value: 'owner' }]);
});

// --- Registry gating ------------------------------------------------------

test('registry: run_code toolset is absent unless codeModeEnabled', () => {
  const sink = { execs: [] as ExecCall[], writes: [] as { path: string; data: string }[] };
  const ctx = makeContext(makeFakeBackend(sink));
  const toolsets = createBuiltInToolsets(ctx);
  assert.ok(!toolsets.some((ts) => ts.id === 'run_code'), 'run_code should be off by default');
});

test('registry: run_code toolset is present when codeModeEnabled', () => {
  const sink = { execs: [] as ExecCall[], writes: [] as { path: string; data: string }[] };
  const ctx = makeContext(makeFakeBackend(sink), { codeModeEnabled: true });
  const toolsets = createBuiltInToolsets(ctx);
  assert.ok(toolsets.some((ts) => ts.id === 'run_code'), 'run_code should be registered');
});

test('toolset: shape is well-formed', () => {
  const sink = { execs: [] as ExecCall[], writes: [] as { path: string; data: string }[] };
  const ts = createRunCodeToolset(makeContext(makeFakeBackend(sink)));
  assert.equal(ts.id, 'run_code');
  assert.equal(ts.tools.length, 1);
  assert.equal(ts.tools[0]!.name, 'run_code');
});

// --- Exec-policy boundary -------------------------------------------------

const execRow = (
  effect: 'allow' | 'deny' | 'require_approval',
  scope: Record<string, unknown>,
  grants: unknown[] = [{ type: 'role', value: 'owner' }],
) => ({ agentId: 'agent-1', resourceType: 'exec', resourceKey: String(scope.command), effect, grants, scope });

const policyContext = (rows: ReturnType<typeof execRow>[], role: 'owner' | 'user' | 'guest' = 'owner') => {
  const sink = { execs: [] as ExecCall[], writes: [] as { path: string; data: string }[] };
  const ctx = makeContext(makeFakeBackend(sink), {
    currentUserId: 'u-1',
    currentUserRole: role,
    policyStore: { list: async (_agentId: string, type: string) => (type === 'exec' ? rows : []) },
  } as unknown as Partial<ToolContext>);
  return { sink, tool: createRunCodeTool(ctx) };
};

test('run_code: refuses when an exec deny rule applies to the principal on this sandbox', async () => {
  const { sink, tool } = policyContext([execRow('deny', { sandbox: 'sandbox-default', command: 'curl' })]);
  await assert.rejects(tool.execute('c', { source: 'x', language: 'python' }), /run_code is disabled on sandbox sandbox-default/);
  assert.equal(sink.execs.length, 0);
  assert.equal(sink.writes.length, 0);
});

test('run_code: refuses when an exec rule requires approval (wildcard sandbox)', async () => {
  const { sink, tool } = policyContext([execRow('require_approval', { sandbox: '*', command: '*' })]);
  await assert.rejects(tool.execute('c', { source: 'x', language: 'python' }), /Access denied/);
  assert.equal(sink.execs.length, 0);
});

test('run_code: refuses when an exec allow rule excludes the principal', async () => {
  const { tool } = policyContext([
    execRow('allow', { sandbox: 'sandbox-default', command: 'ls' }, [{ type: 'user', value: 'someone-else' }]),
  ]);
  await assert.rejects(tool.execute('c', { source: 'x', language: 'python' }), /Access denied/);
});

test('run_code: runs when exec rules do not restrict this principal or sandbox', async () => {
  const { sink, tool } = policyContext([
    execRow('deny', { sandbox: 'other-sandbox', command: '*' }),
    execRow('deny', { sandbox: 'sandbox-default', command: 'curl' }, [{ type: 'role', value: 'user' }]),
    execRow('allow', { sandbox: 'sandbox-default', command: '*' }),
  ]);
  await tool.execute('c', { source: 'x', language: 'python' });
  assert.equal(sink.execs.length, 2);
});

test('run_code: guests are hard-blocked like exec', async () => {
  const { sink, tool } = policyContext([], 'guest');
  await assert.rejects(tool.execute('c', { source: 'x' }), /not available to guest users/);
  assert.equal(sink.execs.length, 0);
});
