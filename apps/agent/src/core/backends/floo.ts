import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { NotFoundError, ValidationError } from '@openhermit/shared';

import type { ExecBackend, ExecOpts, ExecResult, SyncSkillEntry, BackendFactoryContext, FlooExecBackendConfig } from '../exec-backend.js';
import { requireAbsolutePath, type DirEntry, type FileBackend, type FileReadResult, type FileStat, type FileWriteMode } from './file-backend.js';
import {
  assertSkillSourcesReadable,
  buildSkillManifestReadScript,
  buildSkillSyncCommitScript,
  buildSkillSyncPrepareScript,
  parseSkillManifest,
  planSkillSync,
  reconcileSystemSkillsOnEnsure,
  writePendingSkillFlag,
  type ManagedSkillIds,
} from './shared.js';
import { registerExecBackend } from '../exec-backend.js';

/**
 * Floo sandbox backend.
 *
 * Floo (https://getfloo.com) runs isolated code-execution sandboxes: a
 * sandbox's files live in a workspace that needs no machine, and a micro-VM
 * attaches while a command runs. There is no Floo TypeScript SDK yet, so this
 * backend speaks the same wire protocol as the official Python SDK
 * (`floo-sandbox` on PyPI, version 0.2.0): each call is a POST to
 * `{api_url}/v1/sandbox/<call>` with `Authorization: Bearer <key>` and a
 * `Floo-Sandbox-Wire: 1` header; the body is one line of JSON arguments, a
 * newline, then raw payload bytes (file content / command output). Answers
 * use the same framing, with an `error` field naming what the service raised.
 *
 * Sandboxes are created persistent, so `shutdown()` can pause one and a later
 * `ensure()` resumes the same sandbox id (files, env and id survive a gateway
 * restart). A persistent sandbox lives at most a day on Floo; past that,
 * `ensure()` falls through to creating a fresh one, like the e2b backend does
 * when a paused snapshot has expired.
 */

const FLOO_DEFAULT_API_URL = 'https://api.getfloo.com';
const FLOO_DEFAULT_APP_NAME = 'openhermit';
const FLOO_DEFAULT_IMAGE = 'ubuntu:24.04';
const FLOO_DEFAULT_USERNAME = 'root';
const FLOO_DEFAULT_AGENT_HOME = '/root';
const FLOO_DEFAULT_TIMEOUT_MS = 300_000;
/** Persistent sandboxes live at most a day; ask for the full day. */
const FLOO_SANDBOX_LIFETIME_SECONDS = 24 * 60 * 60;
/** How long one `output`/`image` call waits server-side for news. */
const FLOO_WAIT_SECONDS = 20;
/** First image builds take minutes; poll `image` until built, bounded. */
const FLOO_IMAGE_BUILD_TIMEOUT_MS = 10 * 60_000;
/** Floo answers 503 with one of these codes when the call was not made
 *  (sandbox host restarting / away), so the call is safe to make again. */
const FLOO_NOT_MADE_CODES = ['SANDBOX_HOST_RESTARTING', 'SANDBOX_HOST_AWAY'];
const FLOO_RETRY_WINDOW_MS = 60_000;
const FLOO_RETRY_PAUSE_MS = 2_000;

type FlooFields = Record<string, unknown>;

interface FlooAnswer {
  fields: FlooFields;
  payload: Buffer;
}

/** An error the Floo service raised, carried back in the answer's `error`. */
export class FlooSandboxError extends Error {
  constructor(
    readonly raised: string,
    message: string,
    readonly errno?: number,
  ) {
    super(message);
    this.name = 'FlooSandboxError';
  }

  get isNotFound(): boolean {
    return this.raised === 'NotFoundError' || this.errno === 2; // ENOENT
  }
}

export type FlooFetch = typeof fetch;

/**
 * Minimal client for the Floo sandbox wire protocol (see file header).
 * `fetchImpl` is injectable for tests, mirroring how the tenki backend
 * accepts a pre-built SDK client.
 */
export class FlooSandboxClient {
  private readonly apiUrl: string;

  constructor(
    private readonly apiKey: string,
    options: { apiUrl?: string; orgId?: string; fetchImpl?: FlooFetch } = {},
  ) {
    this.apiUrl = (options.apiUrl ?? FLOO_DEFAULT_API_URL).replace(/\/+$/, '');
    this.orgId = options.orgId;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private readonly orgId: string | undefined;
  private readonly fetchImpl: FlooFetch;

  async call(name: string, args: FlooFields, payload?: Buffer): Promise<FlooAnswer> {
    const body = Buffer.concat([
      Buffer.from(`${JSON.stringify(args)}\n`, 'utf8'),
      payload ?? Buffer.alloc(0),
    ]);
    const deadline = Date.now() + FLOO_RETRY_WINDOW_MS;
    for (;;) {
      const response = await this.fetchImpl(`${this.apiUrl}/v1/sandbox/${name}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/octet-stream',
          'User-Agent': 'openhermit-floo-backend',
          'Floo-Sandbox-Wire': '1',
          ...(this.orgId ? { 'X-Floo-Org-Id': this.orgId } : {}),
        },
        body: new Uint8Array(body),
        // Calls that wait server-side (`seconds`) need headroom past the wait.
        signal: AbortSignal.timeout(
          (typeof args['seconds'] === 'number' ? args['seconds'] * 1000 : 0) + 30_000,
        ),
      });
      const raw = Buffer.from(await response.arrayBuffer());
      if (response.status !== 200) {
        const told = raw.toString('utf8', 0, 300);
        const notMade = FLOO_NOT_MADE_CODES.some((code) => told.includes(code));
        if (notMade && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, FLOO_RETRY_PAUSE_MS));
          continue;
        }
        throw new FlooSandboxError(
          response.status === 401 || response.status === 403 ? 'AuthError' : 'Error',
          `Floo answered ${response.status}${told ? `: ${told}` : ''}`,
        );
      }
      const newline = raw.indexOf(0x0a);
      if (newline < 0) throw new FlooSandboxError('Error', 'Floo answer made no sense (no framing)');
      const fields = JSON.parse(raw.toString('utf8', 0, newline)) as FlooFields;
      const answerPayload = raw.subarray(newline + 1);
      const error = fields['error'] as FlooFields | undefined;
      if (error) {
        const errno = typeof error['errno'] === 'number' ? error['errno'] : undefined;
        throw new FlooSandboxError(
          String(error['raised'] ?? 'Error'),
          String(error['message'] ?? `Floo sandbox call ${name} failed`),
          errno,
        );
      }
      return { fields, payload: answerPayload };
    }
  }
}

interface FlooEntry {
  kind: string;
  size: number;
  mode: number;
  is_dir: boolean;
  link: string | null;
}

const entryType = (entry: FlooEntry): 'file' | 'directory' | 'other' =>
  entry.kind === 'dir' || entry.is_dir
    ? 'directory'
    : entry.kind === 'file' || entry.kind === 'machine'
      ? 'file'
      : 'other';

interface FlooBackendPersisted {
  sandboxId: string;
  cwd: string;
  updatedAt: string;
  state?: 'active' | 'paused';
}

/**
 * File ops over the wire protocol's filesystem calls (`read`, `write`,
 * `children`, `lookup`, `remove`). These are served from the sandbox's
 * workspace, so they need no machine attached. The live sandbox id and
 * client are read through getters owned by FlooExecBackend, like the e2b
 * file backend reads its sandbox handle.
 */
export class FlooFileBackend implements FileBackend {
  getClient: (() => FlooSandboxClient | null) | null = null;
  getSandboxId: (() => string | null) | null = null;
  ensureSandbox: (() => Promise<void>) | null = null;
  invalidate: (() => void) | null = null;

  private async ready(): Promise<{ client: FlooSandboxClient; sandboxId: string }> {
    if (!this.getSandboxId?.() && this.ensureSandbox) await this.ensureSandbox();
    const client = this.getClient?.() ?? null;
    const sandboxId = this.getSandboxId?.() ?? null;
    if (!client || !sandboxId) {
      throw new ValidationError('Floo sandbox is not connected. Call ensure() first.');
    }
    return { client, sandboxId };
  }

  private async lookup(filePath: string): Promise<FlooEntry | null> {
    const { client, sandboxId } = await this.ready();
    const { fields } = await client.call('lookup', { sandbox_id: sandboxId, path: filePath });
    return (fields['entry'] as FlooEntry | null) ?? null;
  }

  async read(filePath: string): Promise<FileReadResult> {
    requireAbsolutePath(filePath);
    const { client, sandboxId } = await this.ready();
    try {
      const { payload } = await client.call('read', { sandbox_id: sandboxId, path: filePath });
      return { data: payload };
    } catch (error) {
      if (error instanceof FlooSandboxError && error.isNotFound) {
        throw new NotFoundError(`File not found: ${filePath}`);
      }
      throw error;
    }
  }

  async write(filePath: string, data: Buffer, mode: FileWriteMode): Promise<void> {
    requireAbsolutePath(filePath);
    const { client, sandboxId } = await this.ready();
    if (mode === 'create' && (await this.lookup(filePath)) !== null) {
      throw new ValidationError(`File already exists (mode=create): ${filePath}`);
    }
    let content = data;
    if (mode === 'append') {
      try {
        content = Buffer.concat([(await this.read(filePath)).data, data]);
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
        // File doesn't exist — append acts like create.
      }
    }
    // `write` creates parent directories itself.
    await client.call('write', { sandbox_id: sandboxId, path: filePath, mode: null }, content);
  }

  async list(dirPath: string): Promise<DirEntry[]> {
    requireAbsolutePath(dirPath);
    const { client, sandboxId } = await this.ready();
    const { fields } = await client.call('children', { sandbox_id: sandboxId, path: dirPath });
    const children = (fields['children'] ?? {}) as Record<string, FlooEntry>;
    return Object.entries(children)
      .filter(([, entry]) => entry.kind !== 'gone')
      .map(([name, entry]) => ({
        name,
        type: entryType(entry),
        ...(entryType(entry) === 'file' ? { size: entry.size } : {}),
      }));
  }

  async stat(filePath: string): Promise<FileStat | null> {
    requireAbsolutePath(filePath);
    const entry = await this.lookup(filePath);
    if (!entry || entry.kind === 'gone') return null;
    return {
      type: entryType(entry),
      size: entry.size,
      // The wire entry carries no mtime; report now, as the e2b backend
      // does when its SDK omits modifiedTime.
      mtime: new Date().toISOString(),
    };
  }

  async delete(filePath: string): Promise<void> {
    requireAbsolutePath(filePath);
    const entry = await this.lookup(filePath);
    if (entry && entryType(entry) === 'directory') {
      throw new ValidationError(`Refusing to delete a directory (file_delete is single-file only): ${filePath}`);
    }
    const { client, sandboxId } = await this.ready();
    await client.call('remove', { sandbox_id: sandboxId, path: filePath, recursive: false });
  }
}

export class FlooExecBackend implements ExecBackend {
  readonly id: string;
  readonly type = 'floo';
  readonly label: string;
  readonly username: string;
  readonly agentHome: string;
  readonly files: FlooFileBackend;
  /** Runner-supplied hook fired after a real connect/create (see ExecBackend). */
  onEnsured: ((info: { fresh: boolean }) => Promise<void>) | null = null;

  private readonly appName: string;
  private readonly image: string;
  private readonly timeoutMs: number;
  private readonly apiUrl: string | undefined;
  private client: FlooSandboxClient | null = null;
  private sandboxId: string | null = null;
  private ensureInFlight: Promise<'live' | 'resumed' | 'created'> | null = null;

  constructor(
    config: FlooExecBackendConfig,
    private readonly context: BackendFactoryContext,
    client?: FlooSandboxClient,
  ) {
    this.id = config.id ?? 'floo';
    this.label = config.label ?? 'Floo';
    this.username = config.username ?? FLOO_DEFAULT_USERNAME;
    this.agentHome = config.agent_home ?? FLOO_DEFAULT_AGENT_HOME;
    this.appName = config.app_name ?? FLOO_DEFAULT_APP_NAME;
    this.image = config.image ?? FLOO_DEFAULT_IMAGE;
    this.timeoutMs = config.timeout_ms ?? FLOO_DEFAULT_TIMEOUT_MS;
    this.apiUrl = config.api_url;
    this.client = client ?? null;

    this.files = new FlooFileBackend();
    this.files.getClient = () => this.client;
    this.files.getSandboxId = () => this.sandboxId;
    this.files.ensureSandbox = () => this.ensure();
    this.files.invalidate = () => { this.sandboxId = null; };
  }

  private getClient(): FlooSandboxClient {
    if (this.client) return this.client;
    const apiKey = process.env['FLOO_KEY'] ?? process.env['FLOO_API_KEY'];
    if (!apiKey) {
      throw new ValidationError(
        'FLOO_KEY environment variable is not set. Add it to ~/.openhermit/gateway/.env to use the floo backend.',
      );
    }
    const apiUrl = this.apiUrl ?? process.env['FLOO_API_URL'];
    const orgId = process.env['FLOO_ORG_ID'];
    this.client = new FlooSandboxClient(apiKey, {
      ...(apiUrl ? { apiUrl } : {}),
      ...(orgId ? { orgId } : {}),
    });
    return this.client;
  }

  async ensure(): Promise<void> {
    if (this.ensureInFlight) {
      await this.ensureInFlight;
      return;
    }
    const pending = this.ensureSandbox();
    this.ensureInFlight = pending;
    let outcome: 'live' | 'resumed' | 'created';
    try {
      outcome = await pending;
    } finally {
      if (this.ensureInFlight === pending) this.ensureInFlight = null;
    }
    if (outcome !== 'live') await this.fireEnsured(outcome === 'created');
  }

  private async fireEnsured(fresh: boolean): Promise<void> {
    try {
      await this.onEnsured?.({ fresh });
    } catch {
      // swallow — user-skill scan/restore is best-effort.
    }
  }

  private async ensureSandbox(): Promise<'live' | 'resumed' | 'created'> {
    if (this.sandboxId) return 'live';
    const client = this.getClient();

    const persisted = await this.loadState();
    if (persisted?.sandboxId) {
      const resumed = await this.tryResume(client, persisted.sandboxId);
      if (resumed) {
        this.sandboxId = persisted.sandboxId;
        try {
          await this.saveState({ ...persisted, updatedAt: new Date().toISOString(), state: 'active' });
          await this.context.markActive?.({
            externalId: persisted.sandboxId,
            lastSeenAt: new Date().toISOString(),
          });
          await this.reconcileSystemSkills(false);
          return 'resumed';
        } catch (error) {
          this.sandboxId = null;
          throw error;
        }
      }
      // Persisted sandbox finished or expired (persistent sandboxes live at
      // most a day). Fall through and create a fresh one.
    }

    const sandboxId = await this.createSandbox(client);
    this.sandboxId = sandboxId;
    try {
      await client.call('mkdir', { sandbox_id: sandboxId, path: this.agentHome, parents: true });
      await this.saveState({
        sandboxId,
        cwd: this.agentHome,
        updatedAt: new Date().toISOString(),
        state: 'active',
      });
      await this.context.markActive?.({ externalId: sandboxId, lastSeenAt: new Date().toISOString() });
      await this.reconcileSystemSkills(true);
    } catch (error) {
      this.sandboxId = null;
      await client.call('terminate', { sandbox_id: sandboxId }).catch(() => undefined);
      throw error;
    }
    return 'created';
  }

  /** Resume a persisted sandbox; false when it has finished or is gone. */
  private async tryResume(client: FlooSandboxClient, sandboxId: string): Promise<boolean> {
    try {
      const { fields } = await client.call('wait', { sandbox_id: sandboxId, seconds: 0 });
      if (fields['exit_code'] !== null && fields['exit_code'] !== undefined) return false;
      // A paused sandbox resumes; one that was never paused is already live,
      // so a refusal here is not fatal — the mkdir below is the real check.
      await client.call('resume', { sandbox_id: sandboxId }).catch(() => undefined);
      await client.call('mkdir', { sandbox_id: sandboxId, path: this.agentHome, parents: true });
      return true;
    } catch (error) {
      if (error instanceof FlooSandboxError && error.isNotFound) return false;
      throw error;
    }
  }

  private async createSandbox(client: FlooSandboxClient): Promise<string> {
    const { fields: app } = await client.call('app', {
      name: this.appName,
      create_if_missing: true,
    });
    const dockerfile = `FROM ${this.image}\n`;
    // The first sandbox on an image builds it, which takes minutes; the
    // `image` call waits up to `seconds` per ask, so poll until built.
    const buildDeadline = Date.now() + FLOO_IMAGE_BUILD_TIMEOUT_MS;
    for (;;) {
      const { fields } = await client.call('image', {
        dockerfile,
        seconds: FLOO_WAIT_SECONDS,
      });
      if (fields['built']) break;
      if (Date.now() > buildDeadline) {
        throw new Error(`Floo image build for ${this.image} did not finish in time`);
      }
    }
    const { fields } = await client.call('create', {
      app_id: app['app_id'],
      timeout: FLOO_SANDBOX_LIFETIME_SECONDS,
      dockerfile,
      persistent: true,
    });
    return String(fields['sandbox_id']);
  }

  async exec(command: string, opts?: ExecOpts): Promise<ExecResult> {
    if (!this.sandboxId) await this.ensure();
    const startedAt = Date.now();
    try {
      const passEnv = {
        ...((await this.context.passThroughEnvProvider?.()) ?? {}),
        ...(opts?.env ?? {}),
      };
      const result = await this.runRaw(command, opts?.cwd ?? this.agentHome, passEnv);
      return { ...result, durationMs: Date.now() - startedAt };
    } catch (error) {
      if (error instanceof FlooSandboxError && error.isNotFound) {
        // Cached id points at a finished/expired sandbox; drop it so the
        // next call re-enters ensure() and recreates.
        this.sandboxId = null;
      }
      return {
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: 1,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  /**
   * Run one shell command and collect its output. `run` answers whole for a
   * short command; a longer one is polled with `output` (chunks are
   * [fd, size] pairs over the payload bytes) until it ends or the
   * per-command timeout kills it.
   */
  private async runRaw(
    command: string,
    cwd: string,
    env: Record<string, string>,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const client = this.getClient();
    const sandboxId = this.sandboxId!;
    const timeoutSeconds = Math.ceil(this.timeoutMs / 1000);
    let answer = await client.call('run', {
      sandbox_id: sandboxId,
      args: ['sh', '-c', command],
      workdir: cwd,
      env,
      timeout: timeoutSeconds,
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let taken = 0;
    const deadline = Date.now() + this.timeoutMs + FLOO_WAIT_SECONDS * 1000;
    for (;;) {
      taken = (typeof answer.fields['after'] === 'number' ? answer.fields['after'] : taken)
        + collectChunks(answer, stdout, stderr);
      if (answer.fields['ended']) break;
      if (Date.now() > deadline) {
        const processId = String(answer.fields['process_id']);
        await client
          .call('kill', { sandbox_id: sandboxId, process_id: processId })
          .catch(() => undefined);
        await client
          .call('forget', { sandbox_id: sandboxId, process_id: processId })
          .catch(() => undefined);
        return {
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: `${Buffer.concat(stderr).toString('utf8')}Command timed out after ${this.timeoutMs}ms`,
          exitCode: 137,
        };
      }
      answer = await client.call('output', {
        sandbox_id: sandboxId,
        process_id: answer.fields['process_id'],
        after: taken,
        seconds: FLOO_WAIT_SECONDS,
      });
    }
    await client
      .call('forget', { sandbox_id: sandboxId, process_id: answer.fields['process_id'] })
      .catch(() => undefined);

    const timedOut = Boolean(answer.fields['timed_out']);
    const returncode = answer.fields['returncode'];
    let stderrText = Buffer.concat(stderr).toString('utf8');
    if (timedOut) {
      stderrText += `${stderrText && !stderrText.endsWith('\n') ? '\n' : ''}Command timed out after ${this.timeoutMs}ms`;
    }
    return {
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: stderrText,
      exitCode: timedOut ? 137 : typeof returncode === 'number' ? returncode : 1,
    };
  }

  async syncSkills(skills: SyncSkillEntry[]): Promise<void> {
    if (!this.sandboxId) {
      if (!this.context.setRuntimeState || !this.context.getRuntimeState) {
        await this.ensure();
        await this.applySkillSync(skills);
        return;
      }
      await this.setPendingSkillFlag(true);
      return;
    }
    await this.applySkillSync(skills);
    await this.setPendingSkillFlag(false);
  }

  private async applySkillSync(skills: SyncSkillEntry[]): Promise<void> {
    if (!this.sandboxId) return;
    const skillsRoot = `${this.agentHome}/.openhermit/skills`;
    const previous = await this.readSkillManifest(skillsRoot);
    const plan = planSkillSync(skills, previous);
    await assertSkillSourcesReadable(plan.install);
    await this.runChecked(buildSkillSyncPrepareScript(skillsRoot, plan));
    for (const skill of plan.install) {
      await this.uploadDir(skill.sourcePath, `${skillsRoot}/${skill.source}/${skill.id}`);
    }
    await this.runChecked(buildSkillSyncCommitScript(skillsRoot, plan));
  }

  private async runChecked(script: string): Promise<void> {
    const result = await this.runRaw(script, this.agentHome, {});
    if (result.exitCode !== 0) {
      throw new Error(`Floo skill sync failed: ${result.stderr}`);
    }
  }

  private async uploadDir(localDir: string, remoteDir: string): Promise<void> {
    const entries = await readdir(localDir, { withFileTypes: true });
    for (const entry of entries) {
      const localPath = path.join(localDir, entry.name);
      const remotePath = `${remoteDir}/${entry.name}`;
      if (entry.isDirectory()) {
        await this.uploadDir(localPath, remotePath);
      } else if (entry.isFile()) {
        await this.files.write(remotePath, await readFile(localPath), 'overwrite');
      }
    }
  }

  private async readSkillManifest(skillsRoot: string): Promise<ManagedSkillIds> {
    if (!this.sandboxId) return parseSkillManifest(null);
    try {
      const result = await this.runRaw(buildSkillManifestReadScript(skillsRoot), this.agentHome, {});
      return parseSkillManifest(result.stdout);
    } catch {
      return parseSkillManifest(null);
    }
  }

  private reconcileSystemSkills(fresh: boolean): Promise<void> {
    return reconcileSystemSkillsOnEnsure({
      fresh,
      label: `floo:${this.id}`,
      // No pre-flag key: this backend is new, so there is no legacy
      // pending-sync record to honor.
      legacyPendingKey: 'floo_pending_skills',
      getRuntimeState: this.context.getRuntimeState,
      setRuntimeState: this.context.setRuntimeState,
      getEnabledSystemSkills: this.context.getEnabledSystemSkills,
      apply: (s) => this.applySkillSync(s),
    });
  }

  private setPendingSkillFlag(dirty: boolean): Promise<void> {
    return writePendingSkillFlag(
      {
        getRuntimeState: this.context.getRuntimeState,
        setRuntimeState: this.context.setRuntimeState,
      },
      dirty,
    );
  }

  async shutdown(): Promise<void> {
    if (!this.sandboxId) return;
    const sandboxId = this.sandboxId;
    this.sandboxId = null;
    // Pause rather than terminate: the sandbox keeps its files and id, and
    // the next ensure() resumes it. Best-effort — an already-finished
    // sandbox has nothing to pause.
    await this.getClient()
      .call('pause', { sandbox_id: sandboxId })
      .catch(() => undefined);
    const persisted = await this.loadState();
    if (persisted?.sandboxId === sandboxId) {
      await this.saveState({ ...persisted, updatedAt: new Date().toISOString(), state: 'paused' });
    }
  }

  private async loadState(): Promise<FlooBackendPersisted | null> {
    if (!this.context.getRuntimeState) return null;
    const state = await this.context.getRuntimeState();
    return (state?.['floo'] as FlooBackendPersisted) ?? null;
  }

  private async saveState(persisted: FlooBackendPersisted): Promise<void> {
    if (!this.context.setRuntimeState || !this.context.getRuntimeState) return;
    const current = (await this.context.getRuntimeState()) ?? {};
    await this.context.setRuntimeState({ ...current, floo: persisted });
  }
}

/** Split an answer's [fd, size] chunks over its payload; return chunk count. */
const collectChunks = (answer: FlooAnswer, stdout: Buffer[], stderr: Buffer[]): number => {
  const chunks = (answer.fields['chunks'] ?? []) as Array<[number, number]>;
  let offset = 0;
  for (const [fd, size] of chunks) {
    const data = answer.payload.subarray(offset, offset + size);
    (fd === 2 ? stderr : stdout).push(Buffer.from(data));
    offset += size;
  }
  return chunks.length;
};

registerExecBackend('floo', (config, context) =>
  new FlooExecBackend(config as FlooExecBackendConfig, context),
);
