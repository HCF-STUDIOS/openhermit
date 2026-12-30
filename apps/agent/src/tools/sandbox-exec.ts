import { Type, type Static } from 'typebox';

import {
  type PolicyAwareTool,
  type Toolset,
  type ToolContext,
  asTextContent,
  checkApprovalOrRequest,
  formatJson,
} from './shared.js';
import {
  type PolicyRow,
  buildPrincipal,
  evaluateAccess,
  resolveExecMatches,
} from '../core/policy.js';
import { posix } from 'node:path';

import { ValidationError } from '@openhermit/shared';

const SandboxExecParams = Type.Object({
  command: Type.String({
    description: 'Shell command to execute.',
  }),
  alias: Type.Optional(
    Type.String({
      description: 'Sandbox alias. Omit to use the default sandbox.',
    }),
  ),
  cwd: Type.Optional(
    Type.String({
      description: 'Working directory. Defaults to the agent home directory.',
    }),
  ),
});

type SandboxExecArgs = Static<typeof SandboxExecParams>;

export const createSandboxExecTool = (
  context: ToolContext,
): PolicyAwareTool<typeof SandboxExecParams> => ({
  policy: { defaultGrants: [{ type: 'role', value: 'owner' }] },
  name: 'exec',
  label: 'Exec',
  description: buildExecDescription(context),
  parameters: SandboxExecParams,
  execute: async (_toolCallId, args: SandboxExecArgs, signal?: AbortSignal) => {
    // Hard block: guests can never run exec, even when a policy row would
    // otherwise allow (or require approval for) the command. This is a
    // role-level denial that sits ABOVE the policy layer — exec grants are
    // reserved for owner/user principals only.
    if (context.currentUserRole === 'guest') {
      throw new ValidationError('Access denied: exec is not available to guest users.');
    }

    if (!context.execBackendManager) {
      return {
        content: asTextContent(
          'exec is unavailable: no execution backend configured for this agent.',
        ),
        details: {},
      };
    }

    const backend = context.execBackendManager.get(args.alias);
    if (backend.prepareHome) {
      throwIfAborted(signal, 'before the command started');
      await raceAbort(backend.prepareHome(), signal);
    }
    // Resolve the cwd once (relative → under agent home, `..`/`.` collapsed)
    // and use that same value for policy, approval and execution, so the
    // directory that was authorized is the directory the command runs in.
    const cwd = args.cwd === undefined
      ? (backend.prepareHome ? backend.agentHome : undefined)
      : posix.resolve(backend.agentHome, args.cwd);

    if (context.policyStore && context.agentId) {
      const execRows = await context.policyStore.list(context.agentId, 'exec');
      const matches = resolveExecMatches(execRows, backend.id, args.command, cwd ?? backend.agentHome);
      if (matches !== undefined) {
        const principal = buildPrincipal(context.agentId, context.currentUserId, context.currentUserRole);
        const decision = evaluateAccess(principal, matches, 'deny');
        if (decision === 'deny') {
          throw new ValidationError(`Access denied: exec command not allowed (sandbox: ${backend.id})`);
        }
        if (decision === 'require_approval') {
          await checkApprovalOrRequest(context, 'exec', `${backend.id}:${args.command}`, {
            sandbox: backend.id,
            command: args.command,
            ...(cwd ? { cwd } : {}),
          }, args);
        }
      }
    }

    // Sandbox bring-up can take tens of seconds on a cold start; an interrupt
    // must not wait on it.
    throwIfAborted(signal, 'before the command started');
    await raceAbort(backend.ensure(), signal);
    context.onExec?.();
    // Expose the calling session and agent to sandbox CLIs so tools running in
    // the sandbox can tie their work back to THIS chat session. Consumers map
    // these to whatever names their downstream expects.
    const sessionEnv: Record<string, string> = {
      ...(context.sessionId ? { OPENHERMIT_SESSION_ID: context.sessionId } : {}),
      ...(context.agentId ? { OPENHERMIT_AGENT_ID: context.agentId } : {}),
    };
    throwIfAborted(signal, 'before the command started');
    const result = await raceAbort(
      backend.exec(args.command, {
        ...(cwd ? { cwd } : {}),
        ...(Object.keys(sessionEnv).length > 0 ? { env: sessionEnv } : {}),
        ...(signal ? { signal } : {}),
      }),
      signal,
    );

    const details = {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      ...(result.parsedOutput !== undefined
        ? { parsedOutput: result.parsedOutput }
        : {}),
    };

    return {
      content: asTextContent(formatJson(details)),
      details,
    };
  },
});

const throwIfAborted = (signal: AbortSignal | undefined, when: string): void => {
  if (signal?.aborted) throw new Error(`exec aborted: the turn was interrupted ${when}.`);
};

/**
 * Resolve with `work`, or reject as soon as `signal` aborts. Backends kill the
 * remote command where they can; this guarantees an interrupt never waits on
 * a backend that cannot (e.g. a stalled transport).
 */
const raceAbort = <T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('exec aborted: the turn was interrupted.'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
};

function buildExecDescription(context: ToolContext): string {
  if (!context.execBackendManager) {
    return `Execute a shell command. Use this for build tools, language runtimes, tests, search (grep/find), and any other shell task. For reading, writing, or editing files, use the file tools (file_read, file_write, file_edit) instead.`;
  }
  const backends = context.execBackendManager.list();
  if (backends.length === 1) {
    const b = backends[0]!;
    return `Execute a shell command on ${b.label}. The workspace is at \`${b.agentHome}\`. Use this for build tools, language runtimes, tests, search (grep/find), and any other shell task. For reading, writing, or editing files, use the file tools (file_read, file_write, file_edit) instead.`;
  }
  const backendList = backends
    .map((b) => `- \`${b.id}\`: ${b.label} (workspace at \`${b.agentHome}\`)`)
    .join('\n');
  return `Execute a shell command. Use the \`alias\` parameter to choose a sandbox.\n\nAvailable sandboxes:\n${backendList}\n\nUse this for build tools, language runtimes, tests, search (grep/find), and any other shell task. For reading, writing, or editing files, use the file tools (file_read, file_write, file_edit) instead.`;
}

// ── Toolset ────────────────────────────────────────────────────────

const EXEC_DESCRIPTION = `\
### Execution

Use \`exec\` to run shell commands: build, test, install packages, run scripts, search (grep/find), git, and any other shell task.

**For file operations, use the file tools instead of exec:**
- \`file_read\` instead of \`cat\` / \`head\` / \`tail\` (supports line ranges with offset/limit)
- \`file_write\` instead of \`tee\` / \`echo >\` / redirection
- \`file_edit\` instead of \`sed\` for find-and-replace
- \`file_list\` instead of \`ls\`
- \`file_stat\` instead of \`stat\`
- \`file_delete\` instead of \`rm\`

The execution environment is persistent. Installed packages and state survive between calls.

**Important**: stdin is closed — interactive commands that prompt for user input will fail. Use non-interactive alternatives instead (e.g. \`--yes\`, \`--non-interactive\`, \`--with-token\`, environment variables). For authentication, use tokens from agent secrets rather than interactive login flows.

**Output is not streamed**: \`exec\` returns stdout/stderr only after the process exits. You will not see partial output during the run, so prefer many short calls over one long-running call.

**Long-running / daemon / tunnel commands** (ssh tunnels, dev servers, \`tail -f\`, watchers, anything that does not exit on its own): do NOT run them in the foreground — even with \`timeout N\`, you will get zero feedback for N seconds and may hit the wall-clock timeout. Instead:
1. Launch in the background, redirecting output: \`nohup <cmd> > /tmp/x.log 2>&1 &\` — this returns immediately with the PID.
2. In a second \`exec\` call, poll the log: \`sleep 2 && tail -n 50 /tmp/x.log\` (or grep it for the string you need).
3. When done, kill it explicitly: \`kill <pid>\` (capture the PID from \`$!\` after launch if needed).

**Avoid the \`timeout N <cmd> | grep …\` pattern** for capturing output from a process that would otherwise run forever. Two problems: (a) you get no feedback for N seconds; (b) \`grep\` block-buffers when its stdout is a pipe, so even matched lines may not flush before \`grep\` exits. Prefer redirect-then-grep: \`<cmd> > /tmp/x.log 2>&1; grep -E '…' /tmp/x.log\`, or add \`grep --line-buffered\` if you really must pipe.`;

export const createExecToolset = (context: ToolContext): Toolset => ({
  id: 'exec',
  description: EXEC_DESCRIPTION,
  tools: [createSandboxExecTool(context)],
});
