import { NotFoundError, ValidationError } from '@openhermit/shared';

import type { ContainerProcessResult, WorkspaceContainerLifecycle } from './types.js';
import type { DockerContainerManager } from './container-manager.js';

// Re-export file backend types so existing `import from '../core/index.js'` still works.
export type {
  FileBackend,
  FileWriteMode,
  DirEntry,
  FileStat,
  FileReadResult,
} from './backends/file-backend.js';

// ── Result type ──────────────────────────────────────────────────────────

export type ExecResult = ContainerProcessResult;

// ── Backend interface ────────────────────────────────────────────────────

export interface SyncSkillEntry {
  /** Skill folder name; becomes the basename of the synced directory. */
  id: string;
  /** Absolute path on the gateway host to copy from. */
  sourcePath: string;
  /**
   * Selects the subdir under `<agentHome>/.openhermit/skills/`:
   *   'system' → skills/system/<id>
   *   'user'   → skills/user/<id>
   * Kept as a discriminator (rather than letting callers pass the path) so the
   * agent can only see/install into the layouts the runner authorizes.
   */
  source: 'system' | 'user';
}

export interface ExecOpts {
  cwd?: string;
  /** Extra env for this single exec (e.g. the calling session's id so
   *  sandbox CLIs can route async results back into the right session). */
  env?: Record<string, string>;
  /** Abort for this single exec (turn interrupted). Backends that can kill
   *  the remote process do so; the exec tool stops waiting regardless. */
  signal?: AbortSignal;
}

export interface ExecBackend {
  readonly id: string;
  readonly type: string;
  readonly label: string;
  /** Linux username commands run as inside this backend. */
  readonly username: string;
  /** Path that maps to the agent's workspace inside the exec env. */
  readonly agentHome: string;
  /** Idempotent setup (start container, etc.). */
  ensure(): Promise<void>;
  /** Execute a shell command and return the result. */
  exec(command: string, opts?: ExecOpts): Promise<ExecResult>;
  /**
   * Make `<agentHome>/.openhermit/skills/{system,user}/` reflect exactly the
   * given skill set inside the exec env: copies in, removes stale entries.
   * Each entry's `source` field decides the subdir.
   */
  syncSkills(skills: SyncSkillEntry[]): Promise<void>;
  /** Teardown (stop container, etc.). No-op if nothing to clean up. */
  shutdown(): Promise<void>;
  /** First-class filesystem ops. Path-policy enforcement happens at the
   * tool layer; the backend assumes the caller is authorised. */
  readonly files: import('./backends/file-backend.js').FileBackend;
  /**
   * Optional hook the runner sets to react to a completed `ensure()`. Fires
   * once each time `ensure()` actually connects/resumes or creates the sandbox
   * (never when it short-circuits on an already-live handle). `fresh` is true
   * only when a brand-new sandbox was created — i.e. its filesystem is empty.
   *
   * Used to reconcile agent-owned user skills: scan-on-every-startup reports
   * the sandbox's skill files up into the DB/blob, and a fresh sandbox first
   * gets those files restored back down from blob. Errors thrown here must not
   * break `ensure()`; the invoking backend swallows them.
   */
  onEnsured?: ((info: { fresh: boolean }) => Promise<void>) | null;
}

// ── Config types ─────────────────────────────────────────────────────────

export interface DockerExecBackendConfig {
  id?: string;
  type: 'docker';
  label?: string;
  image: string;
  username?: string;
  agent_home?: string;
  memory_limit?: string;
  cpu_shares?: number;
  lifecycle?: WorkspaceContainerLifecycle;
}

export interface E2BExecBackendConfig {
  id?: string;
  type: 'e2b';
  label?: string;
  template: string;
  username?: string;
  agent_home?: string;
  timeout_ms?: number;
  sandbox_timeout_ms?: number;
}

export interface DaytonaExecBackendConfig {
  id?: string;
  type: 'daytona';
  label?: string;
  snapshot?: string;
  image?: string;
  username?: string;
  agent_home?: string;
  timeout_ms?: number;
  auto_stop_interval_minutes?: number;
  env?: Record<string, string>;
  resources?: { cpu?: number; memory?: number };
}

export interface TenkiExecBackendConfig {
  id?: string;
  type: 'tenki';
  label?: string;
  workspace_id?: string;
  cpu_cores?: number;
  memory_mb?: number;
  disk_size_gb?: number;
  agent_home?: string;
  timeout_ms?: number;
  base_url?: string;
}

export interface FlooExecBackendConfig {
  id?: string;
  type: 'floo';
  label?: string;
  /** Floo app the sandbox is created under (created if missing). */
  app_name?: string;
  /** Registry image tag the sandbox disk starts from. */
  image?: string;
  username?: string;
  agent_home?: string;
  timeout_ms?: number;
  api_url?: string;
}

export type ExecBackendConfig =
  | DockerExecBackendConfig
  | E2BExecBackendConfig
  | DaytonaExecBackendConfig
  | TenkiExecBackendConfig
  | FlooExecBackendConfig;

export interface ExecConfig {
  backends: ExecBackendConfig[];
  default_backend?: string;
  lifecycle?: WorkspaceContainerLifecycle;
}

// ── Backend factory registry ─────────────────────────────────────────────

export interface BackendFactoryContext {
  containerManager: DockerContainerManager;
  agentId: string;
  workspaceDir: string;
  /**
   * Live fetch of per-agent secrets flagged `passThrough: true`. Backends
   * call this on every exec to pick up additions/removals/edits without
   * recreating the sandbox. Returns env-var-name → value; should be cheap
   * (one DB roundtrip via SecretStore.listEntries).
   */
  passThroughEnvProvider?: () => Promise<Record<string, string>>;
  /**
   * Resolve the agent's currently-enabled system skills, materialized to local
   * dirs ready to upload. Returns a `cleanup` the caller must run once the sync
   * finishes to remove the temp staging dir. Backends call this from
   * `reconcileSystemSkillsOnEnsure` to re-derive the desired set from the DB
   * instead of replaying a stale, path-bearing pending-sync record. Absent when
   * no skill store is configured — reconcile then skips (never prunes blindly).
   */
  getEnabledSystemSkills?: () => Promise<{
    skills: SyncSkillEntry[];
    cleanup: () => Promise<void>;
  }>;
  getRuntimeState?: () => Promise<Record<string, unknown> | null>;
  setRuntimeState?: (state: Record<string, unknown>) => Promise<void>;
  markActive?: (patch: {
    externalId?: string | null;
    lastSeenAt?: string;
  }) => Promise<void>;
}

type BackendFactory = (config: ExecBackendConfig, context: BackendFactoryContext) => ExecBackend;

const factories = new Map<string, BackendFactory>();

export const registerExecBackend = (type: string, factory: BackendFactory): void => {
  factories.set(type, factory);
};

/** Whether a backend of this type has a registered factory (i.e. is supported). */
export const isRegisteredExecBackend = (type: string): boolean => factories.has(type);

export const createExecBackend = (config: ExecBackendConfig, context: BackendFactoryContext): ExecBackend => {
  const factory = factories.get(config.type);
  if (!factory) {
    throw new ValidationError(`Unknown exec backend type: ${config.type}`);
  }
  return factory(config, context);
};

// ── ExecBackendManager ───────────────────────────────────────────────────

export class ExecBackendManager {
  private readonly backends: Map<string, ExecBackend>;
  private readonly defaultId: string;

  constructor(backends: ExecBackend[], defaultId?: string) {
    this.backends = new Map(backends.map((b) => [b.id, b]));
    if (backends.length === 0) {
      throw new ValidationError('At least one exec backend must be configured.');
    }
    this.defaultId = defaultId ?? backends[0]!.id;
    if (!this.backends.has(this.defaultId)) {
      throw new ValidationError(`Default exec backend not found: ${this.defaultId}`);
    }
  }

  static fromConfig(
    execConfig: ExecConfig | undefined,
    context: BackendFactoryContext,
  ): ExecBackendManager {
    let configs: ExecBackendConfig[];
    let defaultId: string | undefined;

    if (execConfig && execConfig.backends.length > 0) {
      configs = execConfig.backends;
      defaultId = execConfig.default_backend;
    } else {
      // No implicit fallback. The removed `host` default ran exec directly on
      // the gateway host as the gateway process user — an unacceptable default.
      // An agent with no configured sandbox simply has no exec environment.
      throw new ValidationError('No exec backend configured for this agent.');
    }

    const usedIds = new Set<string>();
    for (const config of configs) {
      if (!config.id) {
        let candidate: string = config.type;
        let counter = 2;
        while (usedIds.has(candidate)) {
          candidate = `${config.type}-${counter++}`;
        }
        (config as { id?: string }).id = candidate;
      }
      usedIds.add(config.id!);
    }

    const backends = configs.map((c) => createExecBackend(c, context));
    return new ExecBackendManager(backends, defaultId);
  }

  static fromSandboxRows(
    rows: ReadonlyArray<{
      id: string;
      alias: string;
      type: string;
      config: Record<string, unknown>;
    }>,
    context: Omit<BackendFactoryContext, 'getRuntimeState' | 'setRuntimeState' | 'markActive'>,
    sandboxAccess: {
      getRuntimeState: (sandboxId: string) => Promise<Record<string, unknown> | null>;
      setRuntimeState: (sandboxId: string, state: Record<string, unknown>) => Promise<void>;
      markActive: (sandboxId: string, patch: {
        externalId?: string | null;
        lastSeenAt?: string;
      }) => Promise<void>;
    },
  ): ExecBackendManager {
    if (rows.length === 0) {
      throw new ValidationError('No sandboxes configured for this agent.');
    }
    // Defensively drop rows whose backend type is no longer supported (e.g. the
    // removed `host` type). A stale or re-inserted row must never crash agent
    // boot and must never execute. The sandbox loader already filters soft-
    // deleted rows; this guards the row that slips through.
    const usableRows = rows.filter((row) => {
      if (isRegisteredExecBackend(row.type)) return true;
      console.warn(
        `[exec-backend] ignoring sandbox "${row.alias}" (${row.id}): unsupported backend type "${row.type}".`,
      );
      return false;
    });
    if (usableRows.length === 0) {
      throw new ValidationError('No usable exec backend configured for this agent.');
    }
    const backends = usableRows.map((row) => {
      const ctx: BackendFactoryContext = {
        ...context,
        getRuntimeState: () => sandboxAccess.getRuntimeState(row.id),
        setRuntimeState: (state) => sandboxAccess.setRuntimeState(row.id, state),
        markActive: (patch) => sandboxAccess.markActive(row.id, patch),
      };
      const cfg = { ...row.config, type: row.type, id: row.alias } as ExecBackendConfig;
      return createExecBackend(cfg, ctx);
    });
    const defaultId = usableRows.find((r) => r.alias === 'default')?.alias ?? usableRows[0]!.alias;
    return new ExecBackendManager(backends, defaultId);
  }

  get(id?: string): ExecBackend {
    const targetId = id ?? this.defaultId;
    const backend = this.backends.get(targetId);
    if (!backend) {
      throw new NotFoundError(`Exec backend not found: ${targetId}`);
    }
    return backend;
  }

  getDefault(): ExecBackend {
    return this.get(this.defaultId);
  }

  list(): ExecBackend[] {
    return [...this.backends.values()];
  }

  async shutdownAll(): Promise<void> {
    await Promise.allSettled(
      [...this.backends.values()].map((b) => b.shutdown()),
    );
  }

  async syncSkills(skills: SyncSkillEntry[]): Promise<void> {
    for (const backend of this.backends.values()) {
      await backend.syncSkills(skills);
    }
  }
}
