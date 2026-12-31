import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { ValidationError } from '@openhermit/shared';

import {
  registerExecBackend,
  type BackendFactoryContext,
  type ExecBackend,
  type ExecOpts,
  type ExecResult,
  type KookaboxExecBackendConfig,
  type SyncSkillEntry,
} from '../exec-backend.js';
import { KookaboxFileBackend, isKookaboxNotFound } from './file-backend.js';
import {
  assertSkillSourcesReadable,
  buildSkillManifestReadScript,
  buildSkillSyncCommitScript,
  parseSkillManifest,
  planSkillSync,
  reconcileSystemSkillsOnEnsure,
  writePendingSkillFlag,
} from './shared.js';

type KookaBox = import('kookabox').KookaBox;
type Box = import('kookabox').Box;

const DEFAULT_AGENT_HOME = '/home/sandbox';
const DEFAULT_TIMEOUT_MS = 300_000;
/** KookaBox runs one command for at most 15 minutes. */
const MAX_TIMEOUT_MS = 900_000;

const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** KookaBox does not take these as variables, so the command exports them. */
const isReserved = (name: string): boolean =>
  name === 'HOME' || name === 'PATH' || name.startsWith('KOOKA_');

const uploadDir = async (box: Box, localDir: string, remoteDir: string): Promise<void> => {
  for (const entry of await readdir(localDir, { withFileTypes: true })) {
    const localPath = path.join(localDir, entry.name);
    const remotePath = `${remoteDir}/${entry.name}`;
    if (entry.isDirectory()) await uploadDir(box, localPath, remotePath);
    else if (entry.isFile()) await box.files.write(remotePath, await readFile(localPath));
  }
};

interface KookaboxPersisted {
  boxId: string;
  updatedAt: string;
}

export class KookaboxExecBackend implements ExecBackend {
  readonly id: string;
  readonly type = 'kookabox';
  readonly label: string;
  readonly username = 'sandbox';
  readonly agentHome: string;
  readonly files: KookaboxFileBackend;
  /** Runner-supplied hook fired after a real connect/create (see ExecBackend). */
  onEnsured: ((info: { fresh: boolean }) => Promise<void>) | null = null;

  private readonly timeoutMs: number;
  private box: Box | null = null;
  private ensureInFlight: Promise<'live' | 'resumed' | 'created'> | null = null;

  constructor(
    private readonly config: KookaboxExecBackendConfig,
    private readonly context: BackendFactoryContext,
    private client: KookaBox | null = null,
  ) {
    this.id = config.id ?? 'kookabox';
    this.label = config.label ?? 'KookaBox';
    this.agentHome = config.agent_home ?? DEFAULT_AGENT_HOME;
    this.timeoutMs = Math.min(config.timeout_ms ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
    this.files = new KookaboxFileBackend({
      get: async () => {
        await this.ensure();
        return this.box!;
      },
      invalidate: () => { this.box = null; },
    });
  }

  private async getClient(): Promise<KookaBox> {
    if (this.client) return this.client;
    if (!process.env['KOOKABOX_API_KEY']) {
      throw new ValidationError(
        'KOOKABOX_API_KEY environment variable is not set. Add it to ~/.openhermit/gateway/.env to use the kookabox backend.',
      );
    }
    const { KookaBox } = await import('kookabox');
    this.client = new KookaBox();
    return this.client;
  }

  async ensure(): Promise<void> {
    if (this.ensureInFlight) {
      await this.ensureInFlight;
      return;
    }
    const pending = this.ensureBox();
    this.ensureInFlight = pending;
    let outcome: 'live' | 'resumed' | 'created';
    try {
      outcome = await pending;
    } finally {
      this.ensureInFlight = null;
    }
    // After the in-flight guard is cleared: the hook may call ensure() again.
    if (outcome !== 'live') {
      // Best-effort: a failing skill reconcile must not break sandbox startup.
      await this.onEnsured?.({ fresh: outcome === 'created' }).catch(() => undefined);
    }
  }

  private async ensureBox(): Promise<'live' | 'resumed' | 'created'> {
    if (this.box) return 'live';
    const client = await this.getClient();

    const persisted = await this.loadState();
    if (persisted?.boxId) {
      let box: Box | null = null;
      try {
        box = await client.boxes.get(persisted.boxId);
      } catch (error) {
        // Only a box that is gone is replaced; after any other failure a new
        // one would be a duplicate.
        if (!isKookaboxNotFound(error)) throw error;
      }
      if (box) {
        // Also wakes a sleeping box and resumes a paused one.
        if (box.status !== 'running') await box.start();
        await this.adopt(box, false);
        return 'resumed';
      }
    }

    const { image, isolation, cpu, memory_mb, disk_mb, sleep_after_seconds } = this.config;
    const box = await client.boxes.create({
      name: `openhermit-${this.context.agentId}`.slice(0, 200),
      metadata: { openhermit_agent: this.context.agentId },
      ...(image !== undefined ? { image } : {}),
      ...(isolation !== undefined ? { isolation } : {}),
      ...(cpu !== undefined ? { cpu } : {}),
      ...(memory_mb !== undefined ? { memoryMb: memory_mb } : {}),
      ...(disk_mb !== undefined ? { diskMb: disk_mb } : {}),
      ...(sleep_after_seconds !== undefined ? { sleepAfterSeconds: sleep_after_seconds } : {}),
    });
    try {
      if (this.config.agent_home) {
        const made = await box.run(`mkdir -p -- ${quote(this.agentHome)}`);
        if (made.exitCode !== 0) throw new Error(`KookaBox could not create agent_home: ${made.stderr}`);
      }
      await this.adopt(box, true);
    } catch (error) {
      // Nobody else knows this box yet, so it must not stay behind.
      await box.delete().catch(() => undefined);
      throw error;
    }
    return 'created';
  }

  private async adopt(box: Box, fresh: boolean): Promise<void> {
    this.box = box;
    try {
      const now = new Date().toISOString();
      await this.saveState({ boxId: box.id, updatedAt: now });
      await this.context.markActive?.({ externalId: box.id, lastSeenAt: now });
      await reconcileSystemSkillsOnEnsure({
        fresh,
        label: `kookabox:${this.id}`,
        getRuntimeState: this.context.getRuntimeState,
        setRuntimeState: this.context.setRuntimeState,
        getEnabledSystemSkills: this.context.getEnabledSystemSkills,
        apply: (skills) => this.applySkillSync(box, skills),
      });
    } catch (error) {
      this.box = null;
      throw error;
    }
  }

  async exec(command: string, opts?: ExecOpts): Promise<ExecResult> {
    await this.ensure();
    const box = this.box!;
    const startedAt = Date.now();
    try {
      const variables = Object.entries({
        ...((await this.context.passThroughEnvProvider?.()) ?? {}),
        ...(opts?.env ?? {}),
      });
      const exported = variables.filter(([name]) => isReserved(name));
      const env = Object.fromEntries(variables.filter(([name]) => !isReserved(name)));
      const prefix = exported.map(([name, value]) => `export ${name}=${quote(value)}\n`).join('');
      const result = await box.run(prefix + command, {
        cwd: opts?.cwd ?? this.agentHome,
        timeoutSeconds: Math.max(1, Math.ceil(this.timeoutMs / 1000)),
        env,
        // An abort also ends the command in the box.
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
      const separator = result.stderr && !result.stderr.endsWith('\n') ? '\n' : '';
      return {
        stdout: result.stdout,
        stderr: result.timedOut
          ? `${result.stderr}${separator}Command timed out after ${this.timeoutMs}ms`
          : result.stderr,
        exitCode: result.timedOut ? 137 : result.exitCode,
        durationMs: Date.now() - startedAt,
      };
    } catch (error: unknown) {
      // The call itself failed (box paused elsewhere, deleted, network): look
      // the box up again next time. After a caller's abort it is still fine.
      if (!opts?.signal?.aborted) this.box = null;
      return {
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: 1,
        durationMs: Date.now() - startedAt,
      };
    }
  }

  async syncSkills(skills: SyncSkillEntry[]): Promise<void> {
    if (!this.box && this.context.setRuntimeState && this.context.getRuntimeState) {
      // Paused or cold: only mark it. The next ensure() reads the set from the DB.
      await this.setPendingSkillFlag(true);
      return;
    }
    await this.ensure();
    await this.applySkillSync(this.box!, skills);
    await this.setPendingSkillFlag(false);
  }

  private async applySkillSync(box: Box, skills: SyncSkillEntry[]): Promise<void> {
    const skillsRoot = `${this.agentHome}/.openhermit/skills`;
    const manifest = await box.run(buildSkillManifestReadScript(skillsRoot));
    const plan = planSkillSync(skills, parseSkillManifest(manifest.stdout || null));
    // Upload next to the live skills and swap at the end, so that a failed
    // upload leaves the last good copies in place.
    await assertSkillSourcesReadable(plan.install);
    const stageRoot = `${skillsRoot}/.kookabox-stage-${randomUUID()}`;
    try {
      for (const skill of plan.install) {
        await uploadDir(box, skill.sourcePath, `${stageRoot}/${skill.source}/${skill.id}`);
      }
      const result = await box.run(buildSkillSyncCommitScript(skillsRoot, plan, stageRoot));
      if (result.exitCode !== 0) throw new Error(`KookaBox skill swap failed: ${result.stderr}`);
    } catch (error) {
      await box.run(`rm -rf ${quote(stageRoot)}`).catch(() => undefined);
      throw error;
    }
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
    if (!this.box) return;
    // Keeps files and usually running programs; ensure() resumes it.
    await this.box.pause();
    this.box = null;
  }

  private async loadState(): Promise<KookaboxPersisted | null> {
    const state = await this.context.getRuntimeState?.();
    return (state?.['kookabox'] as KookaboxPersisted | undefined) ?? null;
  }

  private async saveState(persisted: KookaboxPersisted): Promise<void> {
    if (!this.context.setRuntimeState || !this.context.getRuntimeState) return;
    const current = (await this.context.getRuntimeState()) ?? {};
    await this.context.setRuntimeState({ ...current, kookabox: persisted });
  }
}

registerExecBackend('kookabox', (config, context) =>
  new KookaboxExecBackend(config as KookaboxExecBackendConfig, context),
);
