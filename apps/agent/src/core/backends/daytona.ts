import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { ValidationError } from '@openhermit/shared';

import type { ExecBackend, ExecOpts, ExecResult, SyncSkillEntry, BackendFactoryContext, DaytonaExecBackendConfig } from '../exec-backend.js';
import { DaytonaFileBackend } from './file-backend.js';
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

/** Pre-flag runtime-state key. Honored for one reconcile on migration so a
 *  sandbox paused with a queued sync across the deploy still syncs (see shared.ts). */
const DAYTONA_LEGACY_PENDING_SKILLS_KEY = 'daytona_pending_skills';
import { registerExecBackend } from '../exec-backend.js';

const DAYTONA_DEFAULT_USERNAME = 'daytona';
const DAYTONA_DEFAULT_AGENT_HOME = '/home/daytona';
const DAYTONA_DEFAULT_TIMEOUT_MS = 300_000;
const DAYTONA_DEFAULT_AUTO_STOP_MINUTES = 15;

const uploadDirToDaytona = async (
  sandbox: import('@daytonaio/sdk').Sandbox,
  localDir: string,
  remoteDir: string,
): Promise<void> => {
  const files: { source: Buffer; destination: string }[] = [];
  const dirs: string[] = [];

  const walk = async (local: string, remote: string): Promise<void> => {
    const entries = await readdir(local, { withFileTypes: true });
    for (const entry of entries) {
      const localPath = path.join(local, entry.name);
      const remotePath = `${remote}/${entry.name}`;
      if (entry.isDirectory()) {
        dirs.push(remotePath);
        await walk(localPath, remotePath);
      } else if (entry.isFile()) {
        files.push({ source: await readFile(localPath), destination: remotePath });
      }
    }
  };
  await walk(localDir, remoteDir);

  for (const dir of dirs) {
    await sandbox.fs.createFolder(dir, '755');
  }
  if (files.length > 0) {
    await sandbox.fs.uploadFiles(files);
  }
};

interface DaytonaBackendPersisted {
  sandboxId: string;
  source: { snapshot?: string; image?: string };
  cwd: string;
  updatedAt: string;
}

class DaytonaExecBackend implements ExecBackend {
  readonly id: string;
  readonly type = 'daytona';
  readonly label: string;
  readonly username: string;
  readonly agentHome: string;
  readonly files: DaytonaFileBackend;
  /** Runner-supplied hook fired after a real connect/create (see ExecBackend). */
  onEnsured: ((info: { fresh: boolean }) => Promise<void>) | null = null;
  private readonly snapshot: string | undefined;
  private readonly image: string | undefined;
  private readonly timeoutMs: number;
  private readonly autoStopMinutes: number;
  private readonly envVars: Record<string, string> | undefined;
  private readonly resources: { cpu?: number; memory?: number } | undefined;

  private sandbox: import('@daytonaio/sdk').Sandbox | null = null;

  constructor(
    config: DaytonaExecBackendConfig,
    private readonly context: BackendFactoryContext,
  ) {
    this.id = config.id ?? 'daytona';
    this.label = config.label ?? `Daytona (${config.snapshot ?? config.image ?? 'default'})`;
    this.snapshot = config.snapshot;
    this.image = config.image;
    this.timeoutMs = config.timeout_ms ?? DAYTONA_DEFAULT_TIMEOUT_MS;
    this.autoStopMinutes = config.auto_stop_interval_minutes ?? DAYTONA_DEFAULT_AUTO_STOP_MINUTES;
    // Pass-through secrets are read fresh on every exec via the provider so
    // toggles take effect without recreating the sandbox. Only static,
    // agent-defined env is baked in at create time.
    this.envVars = config.env && Object.keys(config.env).length > 0 ? config.env : undefined;
    this.resources = config.resources;
    this.username = config.username ?? DAYTONA_DEFAULT_USERNAME;
    this.agentHome = config.agent_home ?? DAYTONA_DEFAULT_AGENT_HOME;
    this.files = new DaytonaFileBackend();
    this.files.ensureSandbox = () => this.ensure();
  }

  /** Single in-flight bring-up, shared by concurrent callers. */
  private ensureInFlight: Promise<void> | null = null;

  async ensure(): Promise<void> {
    // `this.sandbox` is set before the post-ensure hooks run, so a hook that
    // re-enters ensure() returns here instead of awaiting its own promise.
    if (this.sandbox) return;
    // Concurrent callers (parallel tool calls, or a turn that started after
    // an interrupted one abandoned its cold start) share one bring-up rather
    // than each creating a sandbox and racing to persist its id.
    if (!this.ensureInFlight) {
      const pending = this.ensureSandbox();
      this.ensureInFlight = pending;
      void pending
        .finally(() => { if (this.ensureInFlight === pending) this.ensureInFlight = null; })
        .catch(() => undefined);
    }
    await this.ensureInFlight;
    // shutdown()/invalidation can clear the handle while the bring-up is
    // still running its post-create hooks; don't report success without one.
    if (!this.sandbox) {
      throw new Error('Sandbox was shut down while it was starting; retry the command.');
    }
  }

  private async ensureSandbox(): Promise<void> {

    const { Daytona } = await import('@daytonaio/sdk');
    const apiKey = process.env['DAYTONA_API_KEY'];
    if (!apiKey) {
      throw new ValidationError(
        'DAYTONA_API_KEY environment variable is not set. Add it to ~/.openhermit/gateway/.env to use the daytona backend.',
      );
    }
    const daytona = new Daytona({ apiKey });

    const persisted = await this.loadState();
    if (persisted?.sandboxId) {
      try {
        const existing = await daytona.get(persisted.sandboxId);
        if (existing.state !== 'started') {
          await existing.start();
        }
        this.sandbox = existing;
        this.files.sandbox = existing;
        await this.context.markActive?.({
          externalId: existing.id,
          lastSeenAt: new Date().toISOString(),
        });
        await this.reconcileSystemSkills(false);
        await this.fireEnsured(false);
        return;
      } catch {
        // Sandbox gone — create a new one.
      }
    }

    const createParams: Record<string, unknown> = {
      autoStopInterval: this.autoStopMinutes,
      ...(this.snapshot ? { snapshot: this.snapshot } : {}),
      ...(this.image ? { image: this.image } : {}),
      ...(this.envVars ? { envVars: this.envVars } : {}),
      ...(this.resources ? { resources: this.resources } : {}),
    };
    this.sandbox = await daytona.create(
      createParams as Parameters<typeof daytona.create>[0],
    );
    this.files.sandbox = this.sandbox;

    await this.sandbox.process.executeCommand(`mkdir -p ${this.agentHome}`);

    await this.saveState({
      sandboxId: this.sandbox.id,
      source: {
        ...(this.snapshot ? { snapshot: this.snapshot } : {}),
        ...(this.image ? { image: this.image } : {}),
      },
      cwd: this.agentHome,
      updatedAt: new Date().toISOString(),
    });
    await this.context.markActive?.({
      externalId: this.sandbox.id,
      lastSeenAt: new Date().toISOString(),
    });

    await this.reconcileSystemSkills(true);
    await this.fireEnsured(true);
  }

  /**
   * Invoke the runner's onEnsured hook after a real connect/create. Best-effort:
   * a failing skill reconcile must never break sandbox startup.
   */
  private async fireEnsured(fresh: boolean): Promise<void> {
    try {
      await this.onEnsured?.({ fresh });
    } catch {
      // swallow — user-skill scan/restore is best-effort.
    }
  }

  async exec(command: string, opts?: ExecOpts): Promise<ExecResult> {
    if (!this.sandbox) {
      await this.ensure();
    }

    const startedAt = Date.now();
    try {
      const timeoutSec = Math.max(1, Math.ceil(this.timeoutMs / 1000));
      const passEnv = {
        ...((await this.context.passThroughEnvProvider?.()) ?? {}),
        ...(opts?.env ?? {}),
      };
      // Daytona has no kill API, so the only safe interrupt point is before
      // launch: env resolution above is async and an abort may have landed.
      if (opts?.signal?.aborted) throw new Error('Command aborted');
      const response = await this.sandbox!.process.executeCommand(
        command,
        opts?.cwd ?? this.agentHome,
        Object.keys(passEnv).length > 0 ? passEnv : undefined,
        timeoutSec,
      );
      const output = response.result ?? '';
      const exitCode = response.exitCode ?? 0;
      return {
        stdout: exitCode === 0 ? output : '',
        stderr: exitCode === 0 ? '' : output,
        exitCode,
        durationMs: Date.now() - startedAt,
      };
    } catch (error: unknown) {
      return {
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: 1,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  async syncSkills(skills: SyncSkillEntry[]): Promise<void> {
    if (!this.sandbox) {
      // Sandbox is stopped/cold: just mark the dirty flag. The desired skill set
      // is re-derived from the DB on the next ensure(), so no host path (long
      // gone by wake-up time) is frozen into runtime_state.
      await this.setPendingSkillFlag(true);
      return;
    }

    await this.applySkillSync(skills);
    await this.setPendingSkillFlag(false);
  }

  private async applySkillSync(skills: SyncSkillEntry[]): Promise<void> {
    if (!this.sandbox) return;
    // Prune against the manifest this backend wrote last time rather than
    // resetting both subdirs: uninstalling the last skill of a source still
    // clears it remotely, but a directory openhermit never synced (an agent's
    // own scratch skill) is not collateral damage.
    const skillsRoot = `${this.agentHome}/.openhermit/skills`;
    const previous = await this.readSkillManifest(skillsRoot);
    const plan = planSkillSync(skills, previous);

    // Bail before the prepare script deletes the old copies if any source is
    // unreadable (e.g. a blob restore that half-failed) — better to keep the
    // last-good skills than strand the sandbox without them.
    await assertSkillSourcesReadable(plan.install);
    await this.sandbox.process.executeCommand(buildSkillSyncPrepareScript(skillsRoot, plan));
    for (const skill of plan.install) {
      const remoteSkillDir = `${skillsRoot}/${skill.source}/${skill.id}`;
      await this.sandbox.fs.createFolder(remoteSkillDir, '755');
      await uploadDirToDaytona(this.sandbox, skill.sourcePath, remoteSkillDir);
    }
    await this.sandbox.process.executeCommand(buildSkillSyncCommitScript(skillsRoot, plan));
  }

  private async readSkillManifest(skillsRoot: string): Promise<ManagedSkillIds> {
    if (!this.sandbox) return parseSkillManifest(null);
    try {
      const response = await this.sandbox.process.executeCommand(
        buildSkillManifestReadScript(skillsRoot),
      );
      return parseSkillManifest(response.result);
    } catch {
      // Unreadable manifest means "nothing is managed" — prune nothing.
      return parseSkillManifest(null);
    }
  }

  /** Re-derive enabled system skills from the DB and push them if this sandbox
   *  is fresh or woke with the dirty flag set. Delegates to the shared helper. */
  private reconcileSystemSkills(fresh: boolean): Promise<void> {
    return reconcileSystemSkillsOnEnsure({
      fresh,
      label: `daytona:${this.id}`,
      legacyPendingKey: DAYTONA_LEGACY_PENDING_SKILLS_KEY,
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
    if (!this.sandbox) return;
    try {
      await this.sandbox.stop();
    } catch {
      // Already stopped or gone.
    }
    this.sandbox = null;
    this.files.sandbox = null;
  }

  private async loadState(): Promise<DaytonaBackendPersisted | null> {
    if (!this.context.getRuntimeState) return null;
    const state = await this.context.getRuntimeState();
    return (state?.['daytona'] as DaytonaBackendPersisted) ?? null;
  }

  private async saveState(persisted: DaytonaBackendPersisted): Promise<void> {
    if (!this.context.setRuntimeState || !this.context.getRuntimeState) return;
    const current = (await this.context.getRuntimeState()) ?? {};
    await this.context.setRuntimeState({ ...current, daytona: persisted });
  }
}

registerExecBackend('daytona', (config, context) =>
  new DaytonaExecBackend(config as DaytonaExecBackendConfig, context),
);
