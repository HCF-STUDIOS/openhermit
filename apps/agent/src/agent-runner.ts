import { userInfo, tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { posix as posixPath } from 'node:path';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';

import {
  Agent,
  type AfterToolCallContext,
  type AfterToolCallResult,
  type AgentEvent,
  type AgentMessage,
} from '@earendil-works/pi-agent-core';

type AfterToolCallHook = (
  ctx: AfterToolCallContext,
  signal?: AbortSignal,
) => Promise<AfterToolCallResult | undefined>;
import type { MessageSender, SessionAttachment, SessionHistoryMessage, SessionListQuery, SessionMessage, SessionSpec, SessionSummary } from '@openhermit/protocol';
import { ConflictError, NotFoundError, ValidationError, getErrorMessage } from '@openhermit/shared';
import {
  type InternalStateStore,
  type StoreScope,
  type UserRole,
  DbInternalStateStore,
  isSkillBlobPath,
  parseSkillBlobPath,
} from '@openhermit/store';

import {
  DEFAULT_INTROSPECTION_CONFIG,
  DockerContainerManager,
  ExecBackendManager,
  buildPrincipal,
  evaluateAccess,
  parseMcpServerId,
  resolveMcpMatches,
  resolveToolMatches,
  type AgentConfig,
  type BackendFactoryContext,
  type PolicyRow,
  type SyncSkillEntry,
} from './core/index.js';
import { ApprovalGate } from './agent-runner/approval-gate.js';
import { LOOP_GUARD_ABORT_THRESHOLD, appendReminder, createLoopGuardState, recordToolCall, resetLoopGuardState } from './agent-runner/loop-guard.js';
import { buildSystemPrompt } from './agent-runner/prompt.js';
import { recoverInterruptedToolCalls } from './agent-runner/tool-call-recovery.js';
import { AgentEventBus } from './events.js';
import { buildSessionSummaries, createPersistedSessionIndexEntry } from './agent-runner/session-index.js';
import type { AgentRunnerOptions, RunnerSession } from './agent-runner/types.js';
import {
  createProviderSecretCandidates,
  formatMissingApiKeyMessage,
  resolveModel,
} from './agent-runner/model-utils.js';
import {
  createUserMessage,
  extractAssistantText,
  extractThinkingText,
  extractThinkingSignature,
  hasMeaningfulAssistantText,
  prepareAttachmentContent,
  extractToolResultDetails,
  extractToolResultText,
  isAssistantMessage,
  isEmptyAssistantTurn,
  repairToolCallStructure,
  capImagePayloadBytes,
  stripEmptyAssistantTurns,
  stripLeadingSpeakerTag,
  transcodeGroupMentions,
  extractMentionRefs,
  normalizeSpeakerName,
  newSpeakerTagStream,
  pushSpeakerTagDelta,
  flushSpeakerTagStream,
  newReasoningTagStream,
  pushReasoningTagDelta,
  flushReasoningTagStream,
  reasoningStreamUnclosedTag,
  serializeDetails,
} from './agent-runner/message-utils.js';
import { replaceConversation, replaceSystemHead, splitSystemMessages } from './agent-runner/system-message.js';
import {
  createFallbackDescription,
} from './session-utils.js';
import {
  createLangfuseTracedStreamFn,
  endTurnTrace,
  type LangfuseTurnContext,
  startTurnTrace,
} from './langfuse.js';
import { withOpenRouterAttribution } from './agent-runner/openrouter-attribution.js';
import { buildUserFacingModelError, classifyModelError, isStreamCutError } from './agent-runner/user-facing-error.js';
import type { ModelErrorKind } from './agent-runner/user-facing-error.js';
import { withAmikoTwinAttribution } from './agent-runner/amiko-attribution.js';
import { withStreamIdleTimeout } from './agent-runner/stream-idle-timeout.js';
import { withModelHooks } from './agent-runner/model-hooks.js';
import { withStreamRetry } from './agent-runner/stream-retry.js';
import { resolveContextOverflowMaxRetries, shrinkMessagesForRetry } from './agent-runner/context-overflow.js';
import { attachTurnContextNote, formatTurnContextNote } from './agent-runner/turn-context.js';
import {
  awaitTriggeredTurn,
  surfaceRunError,
} from './agent-runner/scheduled-turn.js';
import { type Caller, type SessionDescriptor, SessionEventBroker, type SessionRuntime } from './runtime.js';
export type { SessionEventEnvelope } from './runtime.js';
import {
  type ApprovalCallback,
  type ApprovalDecision,
  type Toolset,
  type ToolCallCallback,
  createBuiltInToolsets,
  toolsFromToolsets,
  withApproval,
} from './tools.js';
import {
  applyRollingWindow,
  compactContextIfNeeded,
  estimateAgentMessagesTokens,
  estimateFixedOverheadTokens,
  getContextCompactionMaxTokens,
  truncateToolResults,
} from './agent-runner/context-compaction.js';
import { buildToolResultPreview, loadToolResult, persistToolResult, rehydrateRecentToolResults } from './agent-runner/tool-result-persistence.js';
import { createWebProvider, type WebProvider } from './web/index.js';
import { ResearchOrchestrator } from './research/index.js';
import type { ResearchPhaseCallInput } from './research/model-phase.js';
import { createWebSearchTool } from './tools/web-search.js';
import { createWebFetchTool } from './tools/web-fetch.js';
import type { ToolContext } from './tools/shared.js';
import { runIntrospection } from './introspection/index.js';
import { isSkillReadResult, loadSkillIndex } from './skills.js';
import type { ScheduleRecord } from '@openhermit/store';
import { McpClientManager } from './mcp-client.js';
import { createMcpManagementToolset, createMcpStatusOnlyToolset } from './tools/mcp.js';
import { createSkillManagementToolset } from './tools/skills.js';
import {
  scanUserSkills as scanUserSkillsImpl,
  restoreUserSkills as restoreUserSkillsImpl,
  type SkillScanResult,
} from './skill-scan.js';
import {
  DEFAULT_ATTACHMENT_MAX_BYTES,
  persistAttachmentFromSandbox,
} from './attachments/index.js';
import {
  agentErrorsTotal,
  agentMessagesTotal,
  agentTokensTotal,
  agentToolCallsTotal,
  agentTurnDuration,
  agentTurnsTotal,
} from './metrics.js';

/** Abort the turn after this many consecutive tool failures. Bounds the
 *  cost of a model that keeps re-calling a permanently broken tool. */
const MAX_CONSECUTIVE_TOOL_FAILURES = 15;

/** Per-turn budget of deterministic shrink-and-retry attempts on a
 *  `context_too_long` error (env-overridable, 0 disables). Resolved once at
 *  module load. */
const CONTEXT_OVERFLOW_MAX_RETRIES = resolveContextOverflowMaxRetries();

/** Experimental code-mode (`run_code`) feature flag, resolved once at module
 *  load. Off unless `OPENHERMIT_CODE_MODE` is a truthy value. See
 *  docs/code-mode-design.md. */
const CODE_MODE_ENABLED = /^(1|true|yes|on)$/i.test(process.env.OPENHERMIT_CODE_MODE ?? '');

const addUserIdToList = (existing: string[], userId: string | undefined): string[] => {
  if (!userId) return existing;
  return existing.includes(userId) ? existing : [...existing, userId];
};

/** Caller identity of one inbound message, captured at post time. */
interface TurnCaller {
  userId?: string;
  role?: UserRole;
  name?: string;
  channel?: string;
  channelUserId?: string;
}

/** Restore a captured caller onto the session's resolved* fields. Fields the
 *  caller lacks are cleared, so a previous sender's identity never leaks into
 *  this turn. */
const applyTurnCaller = (session: RunnerSession, caller: TurnCaller): void => {
  if (caller.userId) session.resolvedUserId = caller.userId; else delete session.resolvedUserId;
  if (caller.role) session.resolvedUserRole = caller.role; else delete session.resolvedUserRole;
  if (caller.name) session.resolvedUserName = caller.name; else delete session.resolvedUserName;
  if (caller.channel) session.resolvedChannel = caller.channel; else delete session.resolvedChannel;
  if (caller.channelUserId) session.resolvedChannelUserId = caller.channelUserId;
  else delete session.resolvedChannelUserId;
};

/** Build a caller from a resolved identity, dropping empty fields. */
const toTurnCaller = (identity: {
  userId?: string | undefined;
  role?: UserRole | undefined;
  userName?: string | undefined;
  channel?: string | undefined;
  channelUserId?: string | undefined;
}): TurnCaller => ({
  ...(identity.userId ? { userId: identity.userId } : {}),
  ...(identity.role ? { role: identity.role } : {}),
  ...(identity.userName ? { name: identity.userName } : {}),
  ...(identity.channel ? { channel: identity.channel } : {}),
  ...(identity.channelUserId ? { channelUserId: identity.channelUserId } : {}),
});

/** Default per-turn inactivity watchdog budget (10 min). Far longer than any
 *  normal model stream gap, so it only trips on a genuinely wedged turn. */
const DEFAULT_TURN_WATCHDOG_MS = 10 * 60_000;

/** After the watchdog aborts a presumed-wedged turn, wait this long for it to
 *  settle. If it hasn't (the wedged await ignored the abort signal), the turn
 *  is force-released so the serial queue unblocks without a process restart.
 *  Only ever runs for turns the watchdog already declared wedged. */
const TURN_FORCE_RELEASE_GRACE_MS = 60_000;

/**
 * Parse `OPENHERMIT_TURN_WATCHDOG_MS`. Falls back to the default when unset or
 * malformed; `0` (or negative) explicitly disables the watchdog.
 */
function parseTurnWatchdogMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_TURN_WATCHDOG_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_TURN_WATCHDOG_MS;
  return Math.floor(parsed);
}

/**
 * Parse `OPENHERMIT_TURN_FORCE_RELEASE_MS`. Falls back to the default when unset
 * or malformed; `0` (or negative) disables force-release (abort-only behavior).
 */
function parseTurnForceReleaseMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return TURN_FORCE_RELEASE_GRACE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return TURN_FORCE_RELEASE_GRACE_MS;
  return Math.floor(parsed);
}

/**
 * Raised by `runScheduledJob` when a cron firing's turn ended in a model error
 * (`stopReason==='error'`). A model error means the run produced no reply, so
 * it must be recorded as a *failed* run — the central scheduler then applies
 * exponential backoff and auto-recovers on the next success, instead of
 * treating the empty turn as success and re-firing at full cadence (which, on
 * an account-wide 402 credit outage, turned every frequent schedule into a
 * per-tick error storm). The `kind` classifies the underlying provider error.
 */
export class ScheduledRunModelError extends Error {
  constructor(readonly kind: ModelErrorKind, rawMessage: string) {
    super(`scheduled run failed (${kind}): ${rawMessage}`);
    this.name = 'ScheduledRunModelError';
  }
}

export class AgentRunner implements SessionRuntime {
  readonly events = new SessionEventBroker();
  /** Per-agent typed event bus — subscribed to by future plugins. */
  readonly bus = new AgentEventBus();
  readonly security: import('./core/index.js').AgentSecurity;
  readonly workspace: import('./core/index.js').AgentWorkspace;

  private readonly containerManager: DockerContainerManager;

  private execBackendManager: ExecBackendManager | undefined;

  /** De-dupes concurrent user-skill scan/restore triggered by onEnsured. */
  private userSkillsSyncInFlight: Promise<void> | null = null;

  private readonly store: InternalStateStore;

  private readonly scope: StoreScope;

  private readonly sessions = new Map<string, RunnerSession>();
  /**
   * In-flight openSession calls per session id. Opens of one id are
   * serialized on this chain so two concurrent cold loads cannot each build
   * a RunnerSession (each with its own messageId dedupe map, queue and
   * Agent): the first creates it, later ones take the reopen branch.
   */
  private readonly openingSessions = new Map<string, Promise<unknown>>();

  /** Channel outbound adapters registered after startup (keyed by channel name). */
  private readonly channelOutbound = new Map<string, import('@openhermit/protocol').ChannelOutbound>();

  private workspaceIdleTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Per-turn inactivity watchdog budget in ms. A turn that emits no agent
   * event for this long is presumed wedged (a model/tool await that ignores
   * the abort signal) and gets `agent.abort()`'d so the serial
   * `session.queue` is released instead of blocking every later message
   * forever. `0` disables the watchdog. Deliberately generous by default so
   * a legitimately long tool call (a slow sandbox build emits no events
   * between `tool_execution_start` and `_end`) is never killed mid-flight;
   * override with `OPENHERMIT_TURN_WATCHDOG_MS`.
   */
  private readonly turnWatchdogMs: number;
  /** Grace after a watchdog abort before force-releasing a still-wedged turn.
   *  Override with `OPENHERMIT_TURN_FORCE_RELEASE_MS`. */
  private readonly turnForceReleaseMs: number;

  private mcpClientManager: McpClientManager | undefined;

  private researchOrchestrator: ResearchOrchestrator | undefined;
  private researchOrchestratorInit: Promise<ResearchOrchestrator> | undefined;

  private static DEBUG = false;

  private logRuntime(message: string): void {
    console.log(`[openhermit-agent] [${this.scope.agentId}] ${message}`);
  }

  private logDebug(message: string): void {
    if (AgentRunner.DEBUG) {
      console.log(`[openhermit-debug] ${message}`);
    }
  }

  private constructor(
    private readonly options: AgentRunnerOptions,
    store: InternalStateStore,
  ) {
    this.store = store;
    this.security = options.security;
    this.workspace = options.workspace;
    this.scope = { agentId: options.security.agentId };
    this.turnWatchdogMs = parseTurnWatchdogMs(process.env.OPENHERMIT_TURN_WATCHDOG_MS);
    this.turnForceReleaseMs = parseTurnForceReleaseMs(
      process.env.OPENHERMIT_TURN_FORCE_RELEASE_MS,
    );
    this.containerManager =
      options.containerManager
      ?? new DockerContainerManager(options.workspace, {
        agentId: options.security.agentId,
      });
  }

  static async create(options: AgentRunnerOptions): Promise<AgentRunner> {
    AgentRunner.DEBUG = Boolean(process.env.OPENHERMIT_DEBUG);
    const store = options.store
      ?? await DbInternalStateStore.open();
    const runner = new AgentRunner(options, store);
    await runner.bus.emit('agent.started@v1', {
      agentId: runner.scope.agentId,
      at: new Date().toISOString(),
    });
    // Clear any persisted `running`/`awaiting_approval` rows left behind by a
    // prior process that died (or was restarted) mid-turn. This runner holds
    // no in-memory turn for this agent yet — under the single-writer-per-agent
    // model, an active-status row at hydration time is always stale, and
    // `listSessions` reads status from the DB row, so without this sweep such
    // a session would show a phantom `running` forever and its channel would
    // look wedged. In-memory reopen already lands on `idle`, so this only
    // fixes sessions not yet reopened.
    await runner.recoverStaleRunningSessions();
    return runner;
  }

  /**
   * Reset persisted sessions stuck in an active status (`running` /
   * `awaiting_approval`) back to `idle` at hydration. See {@link create} for
   * why this is safe (single-writer-per-agent: no other process owns these
   * rows, and this process has not opened them yet).
   */
  private async recoverStaleRunningSessions(): Promise<void> {
    let entries;
    try {
      entries = await this.store.sessions.list(this.scope, { includeInactive: true });
    } catch (error) {
      // Recovery is best-effort; never let it block agent hydration.
      this.logRuntime(
        `stale-session recovery: list failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }
    const stale = entries.filter(
      (e) => e.status === 'running' || e.status === 'awaiting_approval',
    );
    if (stale.length === 0) return;
    let recovered = 0;
    for (const entry of stale) {
      try {
        await this.store.sessions.updateStatus(this.scope, entry.sessionId, 'idle');
        recovered += 1;
      } catch (error) {
        this.logRuntime(
          `stale-session recovery: reset ${entry.sessionId} failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    this.logRuntime(
      `stale-session recovery: reset ${recovered}/${stale.length} session(s) from active→idle`,
    );
  }

  /**
   * Fire a single scheduled job. Called by the central scheduler. The
   * caller owns row bookkeeping (`startRun` / `markRun` / `finishRun`);
   * this method opens the session, runs the prompt, and tears the
   * session down for one-off and ephemeral schedules. `dedicated` cron
   * schedules keep their session alive across firings.
   */
  async runScheduledJob(schedule: ScheduleRecord, sessionId: string): Promise<void> {
    await this.openSession({
      sessionId,
      source: { kind: 'schedule', interactive: false },
      ...(schedule.createdBy ? { metadata: { schedule_user_id: schedule.createdBy } } : {}),
    });

    let prompt = schedule.prompt;
    if (schedule.delivery.kind === 'session' && schedule.delivery.sessionId) {
      prompt += `\n\n[Delivery] After completing the task, if necessary, use session_send to send the result to session "${schedule.delivery.sessionId}".`;
    }

    // Plugins may rewrite the prompt via the schedule.fired@v1 transform.
    const transformed = await this.bus.transform('schedule.fired@v1', {
      agentId: this.scope.agentId,
      scheduleId: schedule.scheduleId,
      type: schedule.type,
      prompt,
      sessionId,
    });

    const metadata = {
      schedule_id: schedule.scheduleId,
      schedule_type: schedule.type,
    };
    // Tear down for one-off schedules and for ephemeral cron firings.
    // Dedicated cron schedules keep history across firings on purpose.
    const shouldTearDown =
      schedule.type === 'once' || schedule.sessionMode.kind === 'ephemeral';
    let runFailed = false;

    try {
      // postMessage only acknowledges that the turn was queued. Every schedule
      // mode must wait for model completion so the central scheduler can
      // record a real success or apply its existing failure backoff.
      await awaitTriggeredTurn(
        () => this.postMessage(sessionId, { text: transformed.prompt, metadata }),
        () => this.waitForSessionIdle(sessionId),
      );

      // A model error leaves the turn with stopReason==='error' instead of
      // throwing, so without this the run would be recorded as a success and
      // the schedule would keep firing at full cadence while every firing
      // fails (an account-wide 402 credit outage then storms every tick).
      // Surface it as a failed run so the central scheduler backs off and
      // auto-recovers. Scoped to cron: `once` firings don't re-fire, so their
      // completion semantics are left unchanged.
      const turnError = this.sessions.get(sessionId)?.lastTurnModelError;
      if (turnError && schedule.type === 'cron') {
        throw new ScheduledRunModelError(turnError.kind, turnError.message);
      }
    } catch (error) {
      runFailed = true;
      throw error;
    } finally {
      if (shouldTearDown) {
        try {
          const session = this.sessions.get(sessionId);
          if (session) {
            session.status = 'inactive';
            this.clearIdleSummaryTimer(session);
            // Await so the inactive row is committed before we drop the
            // in-memory session. Otherwise a later-resolving 'idle' persist
            // from the same turn can overwrite us in the DB.
            await this.persistSessionIndex(session);
            this.sessions.delete(sessionId);
          } else {
            await this.store.sessions.updateStatus(this.scope, sessionId, 'inactive');
          }
          await this.bus.emit('session.closed@v1', {
            agentId: this.scope.agentId,
            sessionId,
            reason: 'idle',
          });
        } catch (teardownError) {
          if (!runFailed) {
            throw teardownError;
          }
          this.logRuntime(
            `scheduled job teardown failed for ${sessionId}: ${
              teardownError instanceof Error ? teardownError.message : String(teardownError)
            }`,
          );
        }
      } else if (runFailed) {
        // Schedule-sourced errors are deliberately rethrown into session.queue
        // for backoff tracking; for dedicated cron sessions (never torn down)
        // that leaves the queue permanently rejected until the next message.
        // Reset it so idle-summary/turn-limit checkpoints aren't silently
        // skipped in the meantime.
        const session = this.sessions.get(sessionId);
        if (session) {
          session.queue = Promise.resolve();
        }
      }
    }
  }

  /**
   * Disconnect any active MCP clients and reconnect against the current
   * enabled list. Called after admin actions that change MCP assignments
   * (including wildcard `agent_id = '*'` assignments) so running agents
   * pick up changes without a restart. If MCP has not been initialized
   * yet (no session has run), this is a no-op — the next session will
   * connect lazily against the fresh list.
   */
  async reloadMcpServers(): Promise<void> {
    if (!this.options.mcpServerStore) return;
    if (this.mcpClientManager) {
      await this.mcpClientManager.disconnectAll();
      this.mcpClientManager = undefined;
    }
    const mcpServers = await this.loadEnabledMcpServers();
    if (mcpServers.length > 0) {
      this.mcpClientManager = new McpClientManager();
      this.mcpClientManager.connectAll(mcpServers);
    }
    this.logRuntime(`mcp: reloading (${mcpServers.length} server(s) enabled, connecting in background)`);
  }

  /**
   * Load enabled MCP servers for this agent and resolve `${{SECRET}}`
   * placeholders in their headers against the agent's secret store. Lets
   * operators store an MCP server config like
   * `Authorization: Bearer ${{MY_API_TOKEN}}` and have each agent supply
   * its own token at connect time.
   */
  private async loadEnabledMcpServers() {
    if (!this.options.mcpServerStore) return [];
    const servers = await this.options.mcpServerStore.listEnabled(this.scope.agentId);
    return Promise.all(
      servers.map(async (server) =>
        server.headers
          ? { ...server, headers: await this.options.security.expandSecrets(server.headers) }
          : server,
      ),
    );
  }

  /** Register a channel outbound adapter (called after channel startup). */
  registerChannelOutbound(adapter: import('@openhermit/protocol').ChannelOutbound): void {
    this.channelOutbound.set(adapter.channel, adapter);
    this.logRuntime(`registered channel outbound: ${adapter.channel}`);
  }

  /** Get all registered channel outbound adapters. */
  getChannelOutbound(): Map<string, import('@openhermit/protocol').ChannelOutbound> {
    return this.channelOutbound;
  }

  /**
   * Load sandbox rows from the store and build the manager from them.
   * Falls back to legacy `config.exec.backends[]` when no rows exist
   * (e.g. mid-backfill or sandbox store unavailable).
   */
  private async ensureExecBackendManager(config: AgentConfig): Promise<ExecBackendManager> {
    if (this.execBackendManager) return this.execBackendManager;

    const ctxBase: Omit<
      BackendFactoryContext,
      'getRuntimeState' | 'setRuntimeState' | 'markActive'
    > = {
      containerManager: this.containerManager,
      agentId: this.scope.agentId,
      workspaceDir: this.options.workspace.root,
      passThroughEnvProvider: () => this.options.security.getPassThroughEnv(),
      // Let each backend re-derive its enabled system skills from the DB when it
      // wakes with the pending-sync flag set, instead of replaying a frozen skill
      // list. Only wired when blob storage is available, so the reconcile never
      // runs against an empty set (which would prune every managed skill).
      ...(this.options.skillStore && this.options.skillArtifactStore
        ? { getEnabledSystemSkills: () => this.materializeEnabledSystemSkills() }
        : {}),
    };

    if (this.options.sandboxStore) {
      const rows = await this.options.sandboxStore.listByAgent(this.scope.agentId);
      if (rows.length > 0) {
        const store = this.options.sandboxStore;
        this.execBackendManager = ExecBackendManager.fromSandboxRows(rows, ctxBase, {
          getRuntimeState: async (sandboxId) => {
            const row = await store.get(sandboxId);
            return row?.runtimeState ?? null;
          },
          setRuntimeState: async (sandboxId, state) => {
            await store.update(sandboxId, { runtimeState: state });
          },
          markActive: async (sandboxId, patch) => {
            const next: Parameters<typeof store.update>[1] = { status: 'provisioned' };
            if (patch.externalId !== undefined) next.externalId = patch.externalId;
            if (patch.lastSeenAt !== undefined) next.lastSeenAt = patch.lastSeenAt;
            await store.update(sandboxId, next);
          },
        });
        return this.wireUserSkillBootstrap(this.execBackendManager);
      }
    }

    this.execBackendManager = ExecBackendManager.fromConfig(config.exec, ctxBase);
    return this.wireUserSkillBootstrap(this.execBackendManager);
  }

  /**
   * Attach the user-skill reconcile hook to the default backend. Fires whenever
   * a sandbox actually starts (connect/resume or fresh create) — never on a
   * chat-only turn that keeps the sandbox down, so it adds no extra resumes.
   *   - always scan  → report the sandbox's user-skill files up into DB/blob
   *                    (the sandbox is the source of truth for user skills).
   *   - fresh only restore → a brand-new sandbox has no files yet, so first
   *                    copy them back down from blob (DB/blob is the source of
   *                    truth in that one case).
   */
  private wireUserSkillBootstrap(manager: ExecBackendManager): ExecBackendManager {
    if (this.options.skillStore && this.options.skillArtifactStore) {
      manager.getDefault().onEnsured = ({ fresh }) => this.bootstrapUserSkills(fresh);
    }
    return manager;
  }

  /** Restore-on-fresh (if needed) then scan; de-duped so overlapping ensures
   *  share one reconcile. Best-effort — failures are logged, never thrown. */
  private bootstrapUserSkills(fresh: boolean): Promise<void> {
    if (this.userSkillsSyncInFlight) return this.userSkillsSyncInFlight;
    this.userSkillsSyncInFlight = (async () => {
      try {
        if (fresh) await this.restoreUserSkills();
        await this.scanUserSkills();
      } catch (err) {
        this.logRuntime(
          `user skill bootstrap failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        this.userSkillsSyncInFlight = null;
      }
    })();
    return this.userSkillsSyncInFlight;
  }

  resetWorkspaceIdleTimer(lifecycle: import('./core/types.js').WorkspaceContainerLifecycle | undefined): void {
    if (this.workspaceIdleTimer) {
      clearTimeout(this.workspaceIdleTimer);
      this.workspaceIdleTimer = undefined;
    }

    const stopPolicy = lifecycle?.stop ?? 'idle';

    if (stopPolicy !== 'idle') {
      return;
    }

    const timeoutMs = (lifecycle?.idle_timeout_minutes ?? 5) * 60_000;

    this.workspaceIdleTimer = setTimeout(() => {
      this.workspaceIdleTimer = undefined;
      // Route through ExecBackendManager so each backend's shutdown() runs
      // (sandbox row status flips to 'stopped', etc.). When the manager
      // hasn't been constructed yet, there's nothing running to stop.
      const manager = this.execBackendManager;
      if (!manager) return;
      void manager
        .shutdownAll()
        .then(() => this.logRuntime('exec backends shut down (idle timeout)'))
        .catch(() => {});
    }, timeoutMs);
  }

  /**
   * Push the agent's enabled skill set into every configured exec backend.
   * For docker the skills land in the bind-mount; for host they go to $HOME;
   * for e2b they're streamed via the SDK if the sandbox is connected.
   */
  async syncSkills(skills: SyncSkillEntry[]): Promise<void> {
    const config = await this.options.security.readConfig();
    const manager = await this.ensureExecBackendManager(config);
    const { skills: materialized, cleanup } = await this.materializeSkills(skills);
    try {
      await manager.syncSkills(materialized);
    } finally {
      await cleanup();
    }
  }

  /**
   * Turn a skill set into one the backends can copy from local disk.
   *
   * Skills whose `path` is a `blob:` pointer live in blob storage, not on a
   * local disk. Each is restored into an ephemeral temp dir so the backend sync
   * (which copies from a host path) has real files to read; bare paths pass
   * through untouched for backward compatibility. The returned `cleanup` removes
   * the temp root once the sync lands — nothing persistent stays on local disk.
   */
  private async materializeSkills(
    skills: SyncSkillEntry[],
  ): Promise<{ skills: SyncSkillEntry[]; cleanup: () => Promise<void> }> {
    const noopCleanup = async (): Promise<void> => {};
    const blobEntries = skills.filter((s) => isSkillBlobPath(s.sourcePath));
    if (blobEntries.length === 0) {
      return { skills, cleanup: noopCleanup };
    }

    const artifactStore = this.options.skillArtifactStore;
    if (!artifactStore) {
      throw new Error(
        'skill sync received blob: paths but no skillArtifactStore is configured',
      );
    }

    const stageRoot = await mkdtemp(path.join(tmpdir(), 'oh-skill-stage-'));
    try {
      const materialized = await Promise.all(
        skills.map(async (skill) => {
          const storageKey = parseSkillBlobPath(skill.sourcePath);
          if (!storageKey) return skill;
          const destDir = path.join(stageRoot, skill.source, skill.id);
          await artifactStore.restoreTo(storageKey, destDir);
          return { ...skill, sourcePath: destDir };
        }),
      );
      return {
        skills: materialized,
        cleanup: () => rm(stageRoot, { recursive: true, force: true }),
      };
    } catch (err) {
      await rm(stageRoot, { recursive: true, force: true });
      throw err;
    }
  }

  /**
   * Resolve the agent's enabled *system* skills from the DB and materialize them
   * ready to upload. Backends call this (via `getEnabledSystemSkills`) when a
   * sandbox wakes with the pending-sync flag set, so the desired set is always
   * re-read fresh rather than replayed from a stale runtime-state record. User
   * skills are excluded — they flow through scan/restore, not this push path.
   */
  private async materializeEnabledSystemSkills(): Promise<{
    skills: SyncSkillEntry[];
    cleanup: () => Promise<void>;
  }> {
    const skillStore = this.options.skillStore;
    if (!skillStore) return { skills: [], cleanup: async () => {} };
    const enabled = await skillStore.listEnabled(this.scope.agentId);
    const entries: SyncSkillEntry[] = enabled
      .filter((s) => s.source === 'system')
      .map((s) => ({ id: s.slug, sourcePath: s.path, source: s.source }));
    return this.materializeSkills(entries);
  }

  /**
   * Re-index the agent's user skills from the sandbox filesystem. Walks the
   * default backend's `.openhermit/skills/user/` via its FileBackend, backs each
   * folder up to blob storage, and reconciles the DB index (the sandbox is the
   * source of truth). No-op when no skill store / artifact store is configured.
   */
  async scanUserSkills(): Promise<SkillScanResult | undefined> {
    const skillStore = this.options.skillStore;
    const artifactStore = this.options.skillArtifactStore;
    if (!skillStore || !artifactStore) return undefined;
    const config = await this.options.security.readConfig();
    const manager = await this.ensureExecBackendManager(config);
    const backend = manager.getDefault();
    await backend.ensure();
    return scanUserSkillsImpl({
      agentId: this.scope.agentId,
      agentHome: backend.agentHome,
      files: backend.files,
      skillStore,
      artifactStore,
      log: (m) => this.logRuntime(m),
    });
  }

  /**
   * Restore backed-up user skills into a fresh default backend, once per sandbox
   * lifetime (gated on a `.restored` marker; existing folders are never
   * overwritten). No-op without a skill store / artifact store.
   */
  async restoreUserSkills(): Promise<void> {
    const skillStore = this.options.skillStore;
    const artifactStore = this.options.skillArtifactStore;
    if (!skillStore || !artifactStore) return;
    const config = await this.options.security.readConfig();
    const manager = await this.ensureExecBackendManager(config);
    const backend = manager.getDefault();
    await backend.ensure();
    await restoreUserSkillsImpl({
      agentId: this.scope.agentId,
      agentHome: backend.agentHome,
      files: backend.files,
      skillStore,
      artifactStore,
      log: (m) => this.logRuntime(m),
    });
  }

  /**
   * Copy raw attachment bytes into the agent's default execution backend
   * under `<agentHome>/.openhermit/attachments/<sessionId>/<attachmentId>/<safeName>`.
   *
   * Called by the gateway upload route immediately after persisting the
   * attachment row. Returns the backend id and the in-sandbox path so
   * the caller can store them on the attachment record. The path is a
   * cache entry: a future sandbox rebuild may invalidate it, in which
   * case tools re-materialize on demand.
   */
  /**
   * Backs `tool_result_read`. Only results that are part of THIS session's
   * live transcript are readable: tool-call ids are per-agent blob keys, so
   * without this check one session (e.g. a guest's) could read another
   * session's offloaded output by id.
   */
  async readSessionToolResult(sessionId: string, toolCallId: string): Promise<string | null> {
    const messages = this.sessions.get(sessionId)?.agent.state.messages ?? [];
    const inSession = messages.some(
      (m) => m.role === 'toolResult' && (m as { toolCallId?: string }).toolCallId === toolCallId,
    );
    if (!inSession) return null;
    return loadToolResult(this.options.workspace, toolCallId, {
      ...(this.options.toolResultStore ? { store: this.options.toolResultStore } : {}),
      agentId: this.scope.agentId,
    });
  }

  async materializeAttachmentToSandbox(input: {
    sessionId: string;
    attachmentId: string;
    safeName: string;
    bytes: Buffer;
  }): Promise<{ sandboxId: string; sandboxPath: string }> {
    const config = await this.options.security.readConfig();
    const manager = await this.ensureExecBackendManager(config);
    const backend = manager.getDefault();
    await backend.ensure();
    const sandboxPath = `${backend.agentHome}/.openhermit/attachments/${input.sessionId}/${input.attachmentId}/${input.safeName}`;
    await backend.files.write(sandboxPath, input.bytes, 'overwrite');
    return { sandboxId: backend.id, sandboxPath };
  }

  /**
   * Read a file out of the running session's sandbox. Used by the
   * `attachment_upload` tool to bridge sandbox-generated files into the
   * durable attachment store. Resolves relative paths against `agentHome`.
   * `maxBytes` is checked against the on-disk stat before reading so we never
   * pull a 1 GB blob into memory just to reject it.
   */
  async readSandboxFile(input: {
    sessionId: string;
    path: string;
    maxBytes: number;
  }): Promise<{ bytes: Buffer; resolvedPath: string }> {
    const config = await this.options.security.readConfig();
    const manager = await this.ensureExecBackendManager(config);
    const backend = manager.getDefault();
    await backend.ensure();
    // Sandbox is POSIX; resolve relative paths against agentHome and refuse
    // anything that escapes the root (absolute paths outside the home, `..`
    // traversal, etc.). Without this an agent could read /etc/passwd via the
    // upload tool.
    const root = posixPath.resolve(backend.agentHome);
    const candidate = input.path.startsWith('/')
      ? posixPath.resolve(input.path)
      : posixPath.resolve(root, input.path);
    if (candidate !== root && !candidate.startsWith(root + '/')) {
      throw new Error(
        `path escapes sandbox root: ${input.path}`,
      );
    }
    const resolvedPath = candidate;
    const stat = await backend.files.stat(resolvedPath);
    if (!stat) {
      throw new Error(`file not found in sandbox: ${input.path}`);
    }
    if (stat.type !== 'file') {
      throw new Error(`path is not a file: ${input.path}`);
    }
    if (stat.size > input.maxBytes) {
      throw new Error(
        `file size ${stat.size} exceeds limit ${input.maxBytes}`,
      );
    }
    const { data } = await backend.files.read(resolvedPath);
    return { bytes: data, resolvedPath };
  }

  /**
   * Promote a sandbox-generated file into the durable attachment store. Used
   * by the `attachment_upload` tool; mirrors the inbound POST /attachments
   * pipeline so the resulting record is indistinguishable from a real user
   * upload. Returns the id-shaped `SessionAttachment` with `id`, `sandboxPath`
   * and metadata ready to feed into `attachment_send`.
   */
  async uploadSandboxAttachment(input: {
    sessionId: string;
    uploaderUserId: string | null;
    path: string;
    name?: string;
  }): Promise<SessionAttachment> {
    if (!this.options.attachmentStore || !this.options.attachmentStorage) {
      throw new ValidationError(
        'attachment_upload is unavailable: attachment storage is not configured.',
      );
    }
    return persistAttachmentFromSandbox({
      agentId: this.scope.agentId,
      sessionId: input.sessionId,
      uploaderUserId: input.uploaderUserId,
      sandboxRelativePath: input.path,
      ...(input.name !== undefined ? { name: input.name } : {}),
      maxBytes: DEFAULT_ATTACHMENT_MAX_BYTES,
      attachmentStore: this.options.attachmentStore,
      attachmentStorage: this.options.attachmentStorage,
      runtime: this,
      logger: (msg) => this.logRuntime(msg),
    });
  }

  async stopWorkspaceContainerIfSessionPolicy(): Promise<void> {
    const config = await this.options.security.readConfig();

    if (this.workspaceIdleTimer) {
      clearTimeout(this.workspaceIdleTimer);
      this.workspaceIdleTimer = undefined;
    }

    if (
      (config.exec?.lifecycle?.stop ?? 'idle') === 'session'
    ) {
      if (this.execBackendManager) {
        await this.execBackendManager.shutdownAll();
        this.logRuntime('exec backends shut down (session end)');
      }
    }
  }

  /** Stop workspace container, scheduler, and clean up exec backend state. */
  async shutdown(): Promise<void> {
    // Graceful shutdown pauses active research runs first so their
    // checkpoints commit before anything else tears down (§15).
    if (this.researchOrchestrator) {
      await this.researchOrchestrator.shutdown().catch((err) => {
        this.logRuntime(`[research] shutdown pause failed: ${getErrorMessage(err)}`);
      });
    }

    // Fire session.closed@v1 for every still-active session before tearing
    // down. Plugins can use this to flush session-scoped state.
    for (const sessionId of [...this.sessions.keys()]) {
      const session = this.sessions.get(sessionId);
      if (session) this.clearTurnWatchdog(session);
      try {
        await this.bus.emit('session.closed@v1', {
          agentId: this.scope.agentId,
          sessionId,
          reason: 'shutdown',
        });
      } catch (err) {
        this.logRuntime(`session.closed hook error for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (this.workspaceIdleTimer) {
      clearTimeout(this.workspaceIdleTimer);
      this.workspaceIdleTimer = undefined;
    }

    if (this.mcpClientManager) {
      await this.mcpClientManager.disconnectAll();
      this.mcpClientManager = undefined;
    }

    if (this.execBackendManager) {
      await this.execBackendManager.shutdownAll();
      this.execBackendManager = undefined;
    }

    await this.bus.emit('agent.stopped@v1', {
      agentId: this.scope.agentId,
      at: new Date().toISOString(),
    });
  }

  async openSession(spec: SessionSpec, caller?: Caller): Promise<SessionDescriptor> {
    const sessionId = spec.sessionId;
    const previous = this.openingSessions.get(sessionId);
    const opening = (async () => {
      if (previous) await previous.catch(() => undefined);
      return this.openSessionSerialized(spec, caller);
    })();
    this.openingSessions.set(sessionId, opening);
    try {
      return await opening;
    } finally {
      if (this.openingSessions.get(sessionId) === opening) {
        this.openingSessions.delete(sessionId);
      }
    }
  }

  private async openSessionSerialized(spec: SessionSpec, caller?: Caller): Promise<SessionDescriptor> {
    const existing = this.sessions.get(spec.sessionId);
    const now = new Date().toISOString();

    if (existing) {
      this.clearIdleSummaryTimer(existing);
      const mergedMetadata = {
        ...(existing.spec.metadata ?? {}),
        ...(spec.metadata ?? {}),
      };

      existing.spec = {
        ...existing.spec,
        ...spec,
        // Preserve the original source — reopening from a different channel
        // (e.g. viewing a telegram session in the web UI) must not change it.
        source: existing.spec.source,
        ...(Object.keys(mergedMetadata).length > 0
          ? { metadata: mergedMetadata }
          : {}),
      };
      existing.status = 'idle';

      // Re-resolve user identity every time the session opens. This picks
      // up merges and explicit /api/users + /members registrations that
      // happened since the session was first created.
      const { userId, role, userName, channel: reChannel, channelUserId: reChannelUserId } = await this.resolveSessionUser(existing.spec, now, caller);

      // Access control: only allow reopen if the resolved user is already
      // a participant or is the owner.  Don't silently add strangers.
      if (userId && !existing.userIds.includes(userId) && role !== 'owner') {
        throw new NotFoundError(`Session not found: ${spec.sessionId}`);
      }

      // The principal is the identity of the authenticated caller that
      // (re)opened the session. Messages without a sender of their own run as
      // it; per-message senders never change it.
      if (userId) {
        existing.sessionPrincipal = toTurnCaller({
          userId, role, userName, channel: reChannel, channelUserId: reChannelUserId,
        });
      }
      if (userId) existing.resolvedUserId = userId;
      if (role) existing.resolvedUserRole = role;
      if (userName) existing.resolvedUserName = userName;
      if (reChannel) existing.resolvedChannel = reChannel;
      if (reChannelUserId) existing.resolvedChannelUserId = reChannelUserId;
      // Don't add the reopener to user_ids. That list is the
      // canonical participant set (for direct: the original speaker;
      // for group: everyone who has sent a message). Reviewing a
      // session — even by owner via the role-override above — must
      // not silently promote the reviewer to a participant.

      await this.persistSessionIndex(existing);

      return {
        spec: existing.spec,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt,
      };
    }

    const persisted = await this.store.sessions.get(this.scope,spec.sessionId);
    const mergedMetadata = {
      ...(persisted?.metadata ?? {}),
      ...(spec.metadata ?? {}),
    };
    // customInstruction is set ONCE at session creation. On reopen the
    // persisted row is authoritative — even if it stored no instruction,
    // we must not let a later spec inject one (immutability).
    const effectiveCustomInstruction = persisted
      ? persisted.customInstruction
      : spec.customInstruction;
    const effectiveSpec: SessionSpec = {
      ...spec,
      source: persisted?.source ?? spec.source,
      ...(Object.keys(mergedMetadata).length > 0
        ? { metadata: mergedMetadata }
        : {}),
      ...(effectiveCustomInstruction
        ? { customInstruction: effectiveCustomInstruction }
        : {}),
    };
    const createdAt = persisted?.createdAt ?? now;

    const config = await this.options.security.readConfig();

    // Resolve user identity for this session. CLI/web users are
    // expected to have been registered via /api/users + /api/agents/:id/members
    // before opening a session; channel adapters still auto-create their
    // per-channel guest users via resolveSessionUser when sender info is in
    // the spec metadata.
    const {
      userId: resolvedUserId,
      role: resolvedUserRole,
      userName: resolvedUserName,
      channel: resolvedChannel,
      channelUserId: resolvedChannelUserId,
    } = await this.resolveSessionUser(effectiveSpec, now, caller);

    // Access control on reopen: non-owner users must already be participants
    if (persisted && resolvedUserId && !persisted.userIds?.includes(resolvedUserId) && resolvedUserRole !== 'owner') {
      throw new NotFoundError(`Session not found: ${spec.sessionId}`);
    }

    // Access control on new session: protected/private agents reject any
    // sender that didn't resolve to a known user with a membership row.
    // resolveSessionUser already logged the reason; here we turn that into
    // a hard reject so no session/message is processed for them.
    if (!resolvedUserId && this.options.security.getAccessLevel() !== 'public') {
      throw new NotFoundError(`Session not found: ${spec.sessionId}`);
    }

    if (
      (config.exec?.lifecycle?.start ?? 'ondemand') === 'session'
    ) {
      const manager = await this.ensureExecBackendManager(config);
      await manager.getDefault().ensure();
      this.logRuntime(`exec backend ensured for agent ${this.scope.agentId}`);
    }

    const approvalGate = new ApprovalGate();
    const approvedCache = new Set<string>();
    const isOwnerInteractive = effectiveSpec.source.interactive && resolvedUserRole === 'owner';
    const approvalCallback = isOwnerInteractive
      ? this.makeApprovalCallback(effectiveSpec.sessionId, approvalGate)
      : undefined;
    const langfuseTurnContext: LangfuseTurnContext | undefined =
      this.options.langfuse ? { currentTrace: undefined } : undefined;
    let session: RunnerSession | undefined;
    const agent = await this.createAgent(
      effectiveSpec,
      config,
      approvalCallback,
      (...args) => {
        if (!session) {
          throw new Error('Session was not initialized before tool call.');
        }

        return this.makeToolCallCallback(session)(...args);
      },
      approvedCache,
      langfuseTurnContext,
      resolvedUserRole,
      resolvedUserId,
      resolvedUserName,
      resolvedChannel,
      resolvedChannelUserId,
      async (ctx) => (session ? this.makeAfterToolCallHook(session, () => agent)(ctx) : undefined),
    );
    session = {
      spec: effectiveSpec,
      createdAt,
      updatedAt: persisted?.lastActivityAt ?? now,
      agent,
      queue: Promise.resolve(),
      sideEffects: Promise.resolve(),
      backgroundTasks: Promise.resolve(),
      checkpointInProgress: false,
      idleSummaryTimer: undefined,
      latestAssistantText: undefined,
      approvalGate,
      status: 'idle',
      messageCount: persisted?.messageCount ?? 0,
      completedTurnCount: persisted?.completedTurnCount ?? 0,
      consecutiveToolFailures: 0,
      contextOverflowRetriesRemaining: 0,
      loopGuard: createLoopGuardState(),
      pendingToolCallArgs: new Map(),
      ...(persisted?.description ? { description: persisted.description } : {}),
      ...(persisted?.descriptionSource
        ? { descriptionSource: persisted.descriptionSource }
        : {}),
      ...(persisted?.lastMessagePreview
        ? { lastMessagePreview: persisted.lastMessagePreview }
        : {}),
      resumed: Boolean(persisted),
      userIds: addUserIdToList(persisted?.userIds ?? [], resolvedUserId),
      ...(resolvedUserId ? { resolvedUserId } : {}),
      ...(resolvedUserRole ? { resolvedUserRole } : {}),
      ...(resolvedUserName ? { resolvedUserName } : {}),
      ...(resolvedChannel ? { resolvedChannel } : {}),
      ...(resolvedChannelUserId ? { resolvedChannelUserId } : {}),
      sessionPrincipal: toTurnCaller({
        userId: resolvedUserId,
        role: resolvedUserRole,
        userName: resolvedUserName,
        channel: resolvedChannel,
        channelUserId: resolvedChannelUserId,
      }),
      ...(langfuseTurnContext ? { langfuseTurnContext } : {}),
    };

    session.agentUnsubscribe = agent.subscribe((event) => {
      this.handleAgentEvent(session, event);
    });

    this.sessions.set(spec.sessionId, session);
    await this.persistSessionIndex(session);
    if (!persisted) {
      await this.store.messages.writeSessionStarted(this.scope,effectiveSpec, {
        provider: config.model.provider,
        model: config.model.model,
      });
    }
    this.logRuntime(`session opened: ${effectiveSpec.sessionId}`);

    await this.bus.emit('session.opened@v1', {
      agentId: this.scope.agentId,
      sessionId: effectiveSpec.sessionId,
      sessionType: effectiveSpec.source.type ?? 'direct',
      sourceKind: effectiveSpec.source.kind,
      ...(effectiveSpec.source.platform ? { sourcePlatform: effectiveSpec.source.platform } : {}),
      participants: session.userIds,
    });

    return {
      spec: session.spec,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }

  async listSessions(query: SessionListQuery = {}, callerUserId?: string): Promise<SessionSummary[]> {
    const persistedSessions = await this.store.sessions.list(
      this.scope,
      {
        ...(callerUserId ? { userId: callerUserId } : {}),
        ...(query.includeInactive ? { includeInactive: true } : {}),
      },
    );
    const limit = query.limit;
    // DB is the single source of truth for the session list. The
    // in-memory map only holds runtime handles (Agent instance, queue,
    // timers); summary fields (source, metadata, counters, status,
    // description, preview) all come from the persisted row.
    // Inbox is a system-only session (owner-attention feed); hide it
     // from default listings — the web UI accesses it via a dedicated
     // route. See docs/inbox-design.md.
    const visible = persistedSessions.filter((s) => s.sessionId !== 'inbox');
    const summaries = buildSessionSummaries(
      visible,
      query,
      (sessionId) => this.events.getBacklog(sessionId).at(-1)?.id ?? 0,
    );

    return limit !== undefined ? summaries.slice(0, limit) : summaries;
  }

  /**
   * Ensure the session is loaded in-memory. If the runner doesn't have it
   * but the session row is persisted (e.g. after a gateway restart or LRU
   * eviction), reopen it transparently using the persisted source so
   * subsequent postMessage / appendMessage calls don't 404. Throws
   * NotFoundError when no persisted row exists either.
   */
  async ensureSessionLoaded(sessionId: string, caller?: Caller): Promise<void> {
    // A concurrent cold load of the same session may be in flight: wait for
    // it rather than building a second RunnerSession alongside it.
    const pending = this.openingSessions.get(sessionId);
    if (pending) await pending.catch(() => undefined);
    if (this.sessions.has(sessionId)) return;
    const persisted = await this.store.sessions.get(this.scope, sessionId);
    if (!persisted) {
      throw new NotFoundError(`Session not found: ${sessionId}`);
    }
    await this.openSession(
      {
        sessionId,
        source: persisted.source,
        ...(persisted.metadata ? { metadata: persisted.metadata } : {}),
      },
      caller,
    );
  }

  /** Verify that callerUserId is a participant of the session (or an owner). Throws NotFoundError if not. */
  async verifySessionAccess(sessionId: string, callerUserId: string): Promise<void> {
    const role = await this.store.users.getAgentRole(this.scope, callerUserId);
    if (role === 'owner') return;

    // Inbox is owner-only by design — non-owners get the same
    // not-found response as any other unauthorized session.
    if (sessionId === 'inbox') {
      throw new NotFoundError(`Session not found: ${sessionId}`);
    }

    const persisted = await this.store.sessions.get(this.scope, sessionId);
    if (!persisted || !persisted.userIds?.includes(callerUserId)) {
      throw new NotFoundError(`Session not found: ${sessionId}`);
    }
  }

  async deleteSession(sessionId: string, callerUserId?: string): Promise<void> {
    if (callerUserId) {
      await this.verifySessionAccess(sessionId, callerUserId);
    }
    const persisted = await this.store.sessions.get(this.scope, sessionId);
    if (!persisted) throw new NotFoundError(`Session not found: ${sessionId}`);
    if (persisted.type === 'group') {
      throw new Error('Cannot delete group sessions.');
    }
    if (persisted.status === 'running') {
      throw new Error('Cannot delete a running session.');
    }
    if (this.researchOrchestrator?.getActiveExecution(sessionId)) {
      throw new ConflictError('Cannot delete a session with actively executing research.');
    }
    this.sessions.delete(sessionId);
    // Research data is session-bound: evidence → sources → steps → runs go
    // before session rows (§18).
    await this.store.research.deleteBySession(this.scope, sessionId);
    await this.store.sessions.delete(this.scope, sessionId);
    await this.bus.emit('session.closed@v1', {
      agentId: this.scope.agentId,
      sessionId,
      reason: 'user',
    });
  }

  async listSessionMessages(sessionId: string, callerUserId?: string): Promise<SessionHistoryMessage[]> {
    // Access control: if callerUserId is set, verify participation
    if (callerUserId) {
      await this.verifySessionAccess(sessionId, callerUserId);
    }

    const activeSession = this.sessions.get(sessionId);

    if (activeSession) {
      await activeSession.sideEffects;
      return this.store.messages.listHistoryMessages(this.scope,activeSession.spec.sessionId);
    }

    const persisted = await this.store.sessions.get(this.scope,sessionId);

    if (!persisted) {
      throw new NotFoundError(`Session not found: ${sessionId}`);
    }

    return this.store.messages.listHistoryMessages(this.scope,persisted.sessionId);
  }

  /**
   * Resolve a pending tool approval for the given session.
   * Called by the HTTP `POST /sessions/:id/approve` endpoint.
   * Returns true if a pending approval was found and resolved, false otherwise.
   */
  respondToApproval(
    sessionId: string,
    toolCallId: string,
    approved: boolean,
  ): boolean {
    const session = this.sessions.get(sessionId);

    if (!session) {
      return false;
    }

    return session.approvalGate.respond(toolCallId, approved);
  }

  /**
   * Abort the in-flight turn for `sessionId`, if any.
   *
   * Delegates to pi-agent-core's `Agent.abort()`, which aborts the model
   * stream and signals any tool whose `execute()` accepts an AbortSignal.
   * The turn settles normally via the existing `agent_end` path (with
   * `stopReason: 'aborted'`), so status/queue/tracing cleanup needs no
   * separate plumbing.
   *
   * Returns `true` when an active turn was aborted, `false` when the
   * session exists but was idle (nothing to interrupt).
   */
  interruptSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (!session.agent.signal || session.agent.signal.aborted) return false;
    session.agent.abort();
    return true;
  }

  async checkpointSession(
    sessionId: string,
    reason: 'manual' | 'new_session' | 'turn_limit' | 'idle' = 'manual',
  ): Promise<boolean> {
    const session = this.getRequiredSession(sessionId);
    const result = await this.runSessionCheckpoint(session, reason);

    // When a channel starts a new session (/new), mark the old one as inactive
    // so it no longer shows up in default session listings.
    if (reason === 'new_session') {
      session.status = 'inactive';
      await this.persistSessionIndex(session);
    }

    return result;
  }

  async waitForSessionIdle(sessionId: string): Promise<void> {
    const session = this.getRequiredSession(sessionId);
    await session.queue;
    await session.sideEffects;
    await session.backgroundTasks;
    await this.store.sessions.waitForIdle();
  }

  // ─── Deep Research (docs/deep-research-design.md) ─────────────────────────

  /**
   * Lazily construct the ResearchOrchestrator. The algorithm lives under
   * `src/research/`; the runner supplies its runtime edges: the no-tools
   * internal model turn, the web provider, session events, report delivery,
   * and the eviction busy fence. Reconciles stale runs from an unclean
   * restart on first access (§15). Concurrent first callers share one
   * in-flight initialization so only a single orchestrator (and its
   * active-execution registry) ever exists per runner.
   */
  async research(): Promise<ResearchOrchestrator> {
    if (this.researchOrchestrator) return this.researchOrchestrator;
    this.researchOrchestratorInit ??= this.buildResearchOrchestrator().finally(() => {
      this.researchOrchestratorInit = undefined;
    });
    return this.researchOrchestratorInit;
  }

  private async buildResearchOrchestrator(): Promise<ResearchOrchestrator> {
    const config = await this.options.security.readConfig();
    const webProvider = this.resolveWebProvider(config);
    const webAllowed = await this.evaluateResearchWebAccess();

    this.researchOrchestrator = new ResearchOrchestrator({
      agentId: this.scope.agentId,
      scope: this.scope,
      research: this.store.research,
      model: (input) => this.runResearchPhaseCall(input),
      webSearch:
        webProvider && webAllowed.search
          ? (query, options) => webProvider.search(query, options)
          : undefined,
      webFetch:
        webProvider && webAllowed.fetch
          ? (url, options) => webProvider.fetch(url, options)
          : undefined,
      publishEvent: (event) => {
        void this.events.publish(event);
      },
      deliverReport: (sessionId, markdown, runId) =>
        this.deliverResearchReport(sessionId, markdown, runId),
      log: (message) => this.logRuntime(message),
      langfuse: this.options.langfuse,
      acquireBusy: this.options.acquireResearchBusy,
    });
    await this.researchOrchestrator.reconcileStaleRuns().catch((err) => {
      this.logRuntime(`[research] stale-run reconciliation failed: ${getErrorMessage(err)}`);
    });
    return this.researchOrchestrator;
  }

  /**
   * Evaluate agent tool policy for the research web capabilities using the
   * same primitives as `createConfiguredAgent`'s policy filter, against the
   * tools' own declared policies. The orchestrator then calls the provider
   * directly (it needs the typed results, not the chat-formatted tool
   * output); `deny`/`require_approval` verdicts remove the capability.
   */
  private async evaluateResearchWebAccess(): Promise<{ search: boolean; fetch: boolean }> {
    const policyRows: PolicyRow[] | undefined = this.options.policyStore
      ? await this.options.policyStore.list(this.scope.agentId, 'tool')
      : undefined;
    const principal = buildPrincipal(this.scope.agentId, undefined, undefined);
    const toolContext = { security: this.options.security } as ToolContext;
    const verdict = (name: 'web_search' | 'web_fetch'): boolean => {
      const tool = name === 'web_search'
        ? createWebSearchTool(toolContext)
        : createWebFetchTool(toolContext);
      const matches = resolveToolMatches(policyRows, name, tool.policy);
      return evaluateAccess(principal, matches) === 'allow';
    };
    return { search: verdict('web_search'), fetch: verdict('web_fetch') };
  }

  /**
   * One bounded, stateless research model turn. Same internal-turn path as
   * compaction/introspection: curated (empty) tool list, agent-session id
   * suffix, per-run Langfuse trace via `langfuseTurnContext`. The research
   * phase prompt arrives as `extraSystemPrompt`; retrieved page content only
   * ever appears inside the user prompt's untrusted envelope.
   */
  private async runResearchPhaseCall(
    input: ResearchPhaseCallInput,
  ): Promise<{
    text: string;
    usage?: { inputTokens: number; outputTokens: number };
    stopReason?: string;
    errorMessage?: string;
  }> {
    const config = await this.options.security.readConfig();
    this.ensureProviderApiKey(config.model.provider);
    const agent = await this.createConfiguredAgent({
      config,
      agentSessionId: `${input.sessionId}:research`,
      contextSessionId: input.sessionId,
      extraSystemPrompt: input.systemPrompt,
      tools: [],
      ...(input.langfuseTurnContext ? { langfuseTurnContext: input.langfuseTurnContext } : {}),
    });
    const onAbort = (): void => agent.abort();
    input.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await agent.prompt({
        role: 'user',
        content: [{ type: 'text', text: input.userPrompt }],
        timestamp: Date.now(),
      });
      await agent.waitForIdle();
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
    }
    const assistantMessage = [...agent.state.messages]
      .reverse()
      .find((message) => message.role === 'assistant');
    if (!assistantMessage || !isAssistantMessage(assistantMessage)) {
      return { text: '' };
    }
    const usage = assistantMessage.usage;
    return {
      text: extractAssistantText(assistantMessage),
      ...(usage
        ? { usage: { inputTokens: usage.input ?? 0, outputTokens: usage.output ?? 0 } }
        : {}),
      ...(assistantMessage.stopReason ? { stopReason: assistantMessage.stopReason } : {}),
      ...(assistantMessage.errorMessage ? { errorMessage: assistantMessage.errorMessage } : {}),
    };
  }

  /** Final report delivery (§13): durable assistant entry + live text_final. */
  private async deliverResearchReport(
    sessionId: string,
    markdown: string,
    runId: string,
  ): Promise<void> {
    await this.store.messages.appendLogEntry(this.scope, sessionId, {
      ts: new Date().toISOString(),
      role: 'assistant',
      content: markdown,
      metadata: { research: true, runId },
    });
    void this.events.publish({ type: 'text_final', sessionId, text: markdown });
    const session = this.sessions.get(sessionId);
    if (session) {
      session.latestAssistantText = markdown;
      session.updatedAt = new Date().toISOString();
      session.lastMessagePreview = markdown.slice(0, 200);
      await this.persistSessionIndex(session).catch(() => {});
    }
  }

  private getIdleSummaryTimeoutMs(config?: AgentConfig): number {
    const introspection = config?.memory.introspection;
    if (introspection?.enabled && introspection.idle_timeout_minutes > 0) {
      return introspection.idle_timeout_minutes * 60_000;
    }
    return DEFAULT_INTROSPECTION_CONFIG.idle_timeout_minutes * 60_000;
  }

  private getCheckpointTurnInterval(config?: AgentConfig): number {
    const introspection = config?.memory.introspection;
    if (introspection?.enabled && introspection.turn_interval > 0) {
      return introspection.turn_interval;
    }
    return DEFAULT_INTROSPECTION_CONFIG.turn_interval;
  }

  private getPassiveTurnInterval(config?: AgentConfig): number {
    const introspection = config?.memory.introspection;
    if (introspection?.enabled && introspection.passive_turn_interval > 0) {
      return introspection.passive_turn_interval;
    }
    return DEFAULT_INTROSPECTION_CONFIG.passive_turn_interval;
  }

  private clearIdleSummaryTimer(session: RunnerSession): void {
    if (!session.idleSummaryTimer) {
      return;
    }

    clearTimeout(session.idleSummaryTimer);
    session.idleSummaryTimer = undefined;
  }

  /**
   * Arm the per-turn inactivity watchdog. Called once at turn start. The
   * timer is re-armed by {@link bumpTurnWatchdog} on every agent event, so it
   * only fires after a full `turnWatchdogMs` of complete silence. On fire it
   * aborts the run: if the wedged await honors the abort signal the turn
   * settles normally (queue released); if it doesn't, the abort is a no-op
   * and the turn is logged as unrecoverable-without-restart (see the PR — the
   * startup sweep makes that restart clean).
   */
  private armTurnWatchdog(session: RunnerSession): void {
    this.clearTurnWatchdog(session);
    if (this.turnWatchdogMs <= 0) return;
    session.turnWatchdogTimer = setTimeout(() => {
      // Single-shot: clear the handle first so the abort-triggered agent_end
      // (which flows back through bumpTurnWatchdog) cannot re-arm us against an
      // already-settling turn.
      session.turnWatchdogTimer = undefined;
      const idleSec = session.turnStartMs
        ? Math.round((Date.now() - session.turnStartMs) / 1000)
        : Math.round(this.turnWatchdogMs / 1000);
      this.logRuntime(
        `turn watchdog: no agent activity for ${idleSec}s on session ${session.spec.sessionId} — aborting presumed-wedged turn`,
      );
      agentErrorsTotal.inc({ agent_id: this.scope.agentId, source: 'watchdog' });
      try {
        session.agent.abort();
      } catch (error) {
        this.logRuntime(
          `turn watchdog: abort threw for ${session.spec.sessionId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      // If the wedged await honors the abort, the turn settles and its finally
      // clears this timer. If it doesn't (e.g. an MCP tool call that never
      // returns), `agent.prompt()` never resolves, the serial `session.queue`
      // stays blocked forever, and the session status is stuck `running` —
      // previously only a process restart could recover it. Give the abort a
      // grace period, then force-release: reset the queue + status so later
      // messages run. Capture the wedged turn's start so we never release a
      // newer turn (the blocked queue means none can start until we do this).
      if (this.turnForceReleaseMs <= 0) return; // abort-only mode
      const wedgedTurnStart = session.turnStartMs;
      session.turnForceReleaseTimer = setTimeout(() => {
        session.turnForceReleaseTimer = undefined;
        if (session.status !== 'running' || session.turnStartMs !== wedgedTurnStart) {
          return; // settled after the abort — nothing to force-release
        }
        this.logRuntime(
          `turn watchdog: abort did not settle session ${session.spec.sessionId} within ` +
            `${Math.round(this.turnForceReleaseMs / 1000)}s — force-releasing the serial queue`,
        );
        agentErrorsTotal.inc({ agent_id: this.scope.agentId, source: 'watchdog_force_release' });
        session.status = 'idle';
        // Resetting the runner queue alone is NOT enough: the wedged
        // `agent.prompt()` never settled, so the SDK agent's `activeRun` is
        // still set and every subsequent `prompt()` throws "Agent is already
        // processing a prompt" — the wedge would survive the force-release and
        // even `/new`. Rebuild the SDK agent (fresh, `activeRun === undefined`)
        // so the next message runs on a healthy agent. Point `session.queue` at
        // the rebuild itself: a message that arrives mid-rebuild then chains
        // onto its completion (and the fresh agent) instead of racing the old
        // one or the blocked queue. On rebuild failure we still resolve so the
        // queue unblocks — degrading to the pre-rebuild behavior rather than
        // wedging the queue forever.
        const rebuilt = this.rebuildSessionAgent(session).catch((error) =>
          this.logRuntime(
            `turn watchdog: force-release agent rebuild failed for ${session.spec.sessionId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        );
        session.queue = rebuilt;
        void rebuilt.then(() =>
          this.store.sessions
            .updateStatus(this.scope, session.spec.sessionId, 'idle')
            .catch((error) =>
              this.logRuntime(
                `turn watchdog: force-release persist idle failed for ${session.spec.sessionId}: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              ),
            ),
        );
      }, this.turnForceReleaseMs);
    }, this.turnWatchdogMs);
  }

  /** Re-arm the watchdog if a turn is currently being watched. No-op between
   *  turns (timer undefined), so late events never resurrect the timer. */
  private bumpTurnWatchdog(session: RunnerSession): void {
    if (!session.turnWatchdogTimer) return;
    this.armTurnWatchdog(session);
  }

  private clearTurnWatchdog(session: RunnerSession): void {
    // Cancel the post-abort grace timer first: after the watchdog fires,
    // turnWatchdogTimer is already undefined but the force-release may be
    // pending — if the turn then settles normally, we must not force-release.
    if (session.turnForceReleaseTimer) {
      clearTimeout(session.turnForceReleaseTimer);
      session.turnForceReleaseTimer = undefined;
    }
    if (!session.turnWatchdogTimer) return;
    clearTimeout(session.turnWatchdogTimer);
    session.turnWatchdogTimer = undefined;
  }

  /**
   * Prepare the live transcript for a context-overflow retry: deterministically
   * shrink it in place so the next `agent.continue()` fits the model's window.
   *
   * `transformContext` re-runs the full compaction/truncate/rolling-window
   * pipeline on every generation, so this only has to make enough room for that
   * pipeline to succeed — a plain rolling-window cut (tool-pair safe) is enough.
   * We deliberately do NOT trigger a second summary LLM call here: it would add
   * latency on an already-degraded turn and could itself overflow or fail.
   *
   * Mutates `session.agent.state.messages` in place (clear + refill) so the SDK
   * agent keeps operating on its own array reference.
   */
  private recoverFromContextOverflow(session: RunnerSession): void {
    const messages = session.agent.state.messages;
    const before = messages.length;
    // Shrink only the conversation; replaceConversation keeps the system head
    // (system prompt + tool declarations) that pi-agent-core carries in-band.
    replaceConversation(messages, shrinkMessagesForRetry(messages));
    this.logRuntime(
      `context overflow in ${session.spec.sessionId}: shrank transcript ${before} → ${messages.length} messages, retrying turn`,
    );
  }

  /**
   * Replace a session's underlying SDK agent with a fresh one, preserving the
   * conversation transcript and re-wiring events. Used by the watchdog
   * force-release when a hung provider read has left the old agent's
   * `activeRun` permanently set (its `prompt()` never settled and `abort()` is
   * a no-op on a blocked socket) — the only escape short of a process restart.
   *
   * The old agent is deliberately abandoned, not reset: `reset()` clears the
   * transcript but not `activeRun`, and we can't safely settle a promise that's
   * blocked on a dead socket. Its hung promise/socket linger until GC or
   * restart; the provider-stream idle timeout (companion PR) is what prevents
   * the hang from recurring in the first place. We detach the old listener
   * first so a late event from that zombie stream can never mutate the new turn.
   */
  private async rebuildSessionAgent(session: RunnerSession): Promise<void> {
    const config = await this.options.security.readConfig();
    this.ensureProviderApiKey(config.model.provider);

    const isOwnerInteractive =
      session.spec.source.interactive && session.resolvedUserRole === 'owner';
    const approvalCallback = isOwnerInteractive
      ? this.makeApprovalCallback(session.spec.sessionId, session.approvalGate)
      : undefined;

    // Snapshot the transcript from the wedged agent (authoritative + matches
    // what a DB resume would rebuild); the hung turn produced no assistant
    // reply, so nothing is lost.
    // The fresh agent already carries its own system head; carry over only
    // the conversation.
    const previousMessages = splitSystemMessages(session.agent.state.messages).conversation;

    const freshAgent = await this.createAgent(
      session.spec,
      config,
      approvalCallback,
      this.makeToolCallCallback(session),
      undefined,
      session.langfuseTurnContext,
      session.resolvedUserRole,
      session.resolvedUserId,
      session.resolvedUserName,
      session.resolvedChannel,
      session.resolvedChannelUserId,
      this.makeAfterToolCallHook(session, () => freshAgent),
    );
    freshAgent.state.messages.push(...previousMessages);

    // Detach the abandoned agent's listener, then wire and swap in the fresh
    // one. Order matters: swap `session.agent` before any new prompt can run.
    session.agentUnsubscribe?.();
    session.agentUnsubscribe = freshAgent.subscribe((event) => {
      this.handleAgentEvent(session, event);
    });
    session.agent = freshAgent;
    // The wedged turn is over; the next message starts a clean turn.
    session.consecutiveToolFailures = 0;
    resetLoopGuardState(session.loopGuard);
    session.pendingToolCallArgs.clear();
    this.logRuntime(
      `turn watchdog: rebuilt SDK agent for session ${session.spec.sessionId} after force-release`,
    );
  }

  private scheduleIdleSummary(session: RunnerSession): void {
    this.clearIdleSummaryTimer(session);
    session.idleSummaryTimer = setTimeout(() => {
      void this.queueBackgroundTask(session, async () => {
        await this.runSessionCheckpoint(session, 'idle');
      });
    }, this.getIdleSummaryTimeoutMs());
    session.idleSummaryTimer.unref?.();
  }

  private async runSessionCheckpoint(
    session: RunnerSession,
    reason: 'manual' | 'new_session' | 'turn_limit' | 'idle',
  ): Promise<boolean> {
    if (session.checkpointInProgress) {
      return false;
    }

    session.checkpointInProgress = true;

    try {
      await session.queue;
      await session.sideEffects;

      const lastIntrospectionEventId = await this.store.messages.getLastIntrospectionEventId(
        this.scope,
        session.spec.sessionId,
      );

      const unsummarized = await this.store.messages.listMessagesSinceEvent(
        this.scope,
        session.spec.sessionId,
        lastIntrospectionEventId,
      );

      if (unsummarized.length === 0) {
        return false;
      }

      const latestEventId = await this.store.messages.getLatestEventId(
        this.scope,
        session.spec.sessionId,
      );

      const config = await this.options.security.readConfig();
      // Skip introspection if the provider has no API key
      if (!this.resolveApiKey(config.model.provider)) {
        this.logRuntime(`introspection skipped: no API key for provider "${config.model.provider}"`);
        return false;
      }
      return await this.runIntrospection(session, reason, config, latestEventId, unsummarized);
    } finally {
      session.checkpointInProgress = false;
    }
  }

  private async runIntrospection(
    session: RunnerSession,
    reason: 'manual' | 'new_session' | 'turn_limit' | 'idle',
    config: AgentConfig,
    latestEventId: number,
    newHistory: Array<{ role: 'user' | 'assistant' | 'error'; content: string; ts: string }>,
  ): Promise<boolean> {
    const previousWorkingMemory = await this.store.messages.getSessionWorkingMemory(this.scope,
      session.spec.sessionId,
    );

    const result = await runIntrospection({
      reason,
      sessionId: session.spec.sessionId,
      config,
      store: this.store,
      scope: this.scope,
      security: this.options.security,
      history: newHistory,
      previousWorkingMemory,
      currentDescription: session.description,
      createAgent: (input) => this.createConfiguredAgent(input),
      ...(this.options.langfuse ? { langfuse: this.options.langfuse } : {}),
      logRuntime: (msg) => this.logRuntime(msg),
    });

    // Update session index
    const ts = new Date().toISOString();

    // Sync description back from store if introspection updated it
    if (result.descriptionUpdated) {
      const persisted = await this.store.sessions.get(this.scope, session.spec.sessionId);
      if (persisted?.description) {
        session.description = persisted.description;
        session.descriptionSource = 'ai';
      }
    }

    await this.persistSessionIndex(session);

    this.logRuntime(`introspection: ${reason} — ${result.toolCallCount} tool calls, success=${result.success}`);

    return result.success;
  }

  async postMessage(
    sessionId: string,
    message: SessionMessage,
  ): Promise<{ sessionId: string; messageId?: string; triggered: boolean }> {
    const session = this.getRequiredSession(sessionId);

    // Active research execution owns the session's turn ordering and tool
    // safety: reject conflicting chat turns while planning/researching/
    // synthesizing. Chat resumes while the run awaits approval or is paused.
    const activeResearchRunId = this.researchOrchestrator?.getActiveExecution(sessionId);
    if (activeResearchRunId) {
      throw new ConflictError(
        `research_run_active: run ${activeResearchRunId} is executing in this session`,
      );
    }

    // Idempotent re-delivery guard. A channel relay (e.g. amiko-chat) whose
    // connection drops before it observes any event cannot tell whether we
    // accepted the turn, so it may safely re-POST the same messageId. Treat a
    // messageId already logged in this session as a no-op: don't append it again
    // or trigger a second turn. Without this, a retried command (e.g. a trading
    // order) would execute twice. Mirrors appendMessage's dedup; the check runs
    // before any session mutation so a duplicate leaves no trace.
    //
    // The DB lookup alone is racy: two concurrent re-deliveries can both miss
    // it before either writes the user entry. So we first claim the messageId
    // in an in-memory in-flight map — checked and added synchronously, before
    // any await — and release it once the entry is persisted (or we bail).
    //
    // A duplicate that hits the claim waits for the original's outcome rather
    // than answering "not triggered" while it is still unknown: if the
    // original fails, the duplicate fails the same way so the sender knows to
    // retry instead of treating the message as accepted.
    const inflightId = message.messageId;
    if (!inflightId) {
      return this.postMessageClaimed(session, sessionId, message);
    }
    const inflight = (session.inflightMessageIds ??= new Map<string, Promise<unknown>>());
    const original = inflight.get(inflightId);
    if (original) {
      await original;
      return { sessionId, messageId: inflightId, triggered: false };
    }
    const accepted = this.postMessageClaimed(session, sessionId, message);
    inflight.set(inflightId, accepted);
    try {
      return await accepted;
    } finally {
      if (inflight.get(inflightId) === accepted) inflight.delete(inflightId);
    }
  }

  private async postMessageClaimed(
    session: RunnerSession,
    sessionId: string,
    message: SessionMessage,
  ): Promise<{ sessionId: string; messageId?: string; triggered: boolean }> {
    // This message's caller identity comes only from the message itself:
    //  - with a sender: that sender, resolved below. A sender that doesn't
    //    resolve (non-member on a protected/private agent) is rejected — it
    //    never falls back to another identity.
    //  - without one: the session principal, i.e. the authenticated caller
    //    that opened the session (gateway user/channel callers always attach
    //    a sender; only admin and internal posts such as schedules omit it).
    // session.resolved* is NOT consulted: it is shared by every concurrent
    // post and reflects whichever sender ran last.
    let turnCaller: TurnCaller = message.sender ? {} : { ...(session.sessionPrincipal ?? {}) };

    if (message.messageId) {
      const existingEntryId = await this.store.messages.findEntryIdByMessageId(
        this.scope, session.spec.sessionId, message.messageId,
      );
      if (existingEntryId !== null) {
        return { sessionId, messageId: message.messageId, triggered: false };
      }
    }

    // Resolve the sender before touching any session state, so a rejected
    // sender leaves the session exactly as it was.
    if (message.sender) {
      const resolved = await this.resolveMessageSender(message.sender, new Date().toISOString());
      if (!resolved.userId) {
        throw new NotFoundError(`Session not found: ${sessionId}`);
      }
      turnCaller = toTurnCaller({
        ...resolved,
        channel: message.sender.channel,
        channelUserId: message.sender.channelUserId,
      });
    }

    // Plugin transform hook — plugins may rewrite (or scrub) the
    // incoming text before it lands in the session log.
    const transformed = await this.bus.transform('session.message.received@v1', {
      agentId: this.scope.agentId,
      sessionId,
      text: message.text,
      ...(turnCaller.userId ? { senderUserId: turnCaller.userId } : {}),
      ...(turnCaller.role ? { senderRole: turnCaller.role } : {}),
      ...(message.sender?.channel ? { senderChannel: message.sender.channel } : {}),
      ...(message.metadata ? { metadata: message.metadata } : {}),
    });
    if (transformed.text !== message.text) {
      message = { ...message, text: transformed.text };
    }

    if (session.spec.source.kind === 'channel' && session.spec.source.platform) {
      const channelTransformed = await this.bus.transform('channel.message.in@v1', {
        agentId: this.scope.agentId,
        sessionId,
        channel: session.spec.source.platform,
        direction: 'in',
        text: message.text,
        ...(message.metadata ? { metadata: message.metadata } : {}),
      });
      if (channelTransformed.text !== message.text) {
        message = { ...message, text: channelTransformed.text };
      }
    }

    this.clearIdleSummaryTimer(session);
    session.updatedAt = new Date().toISOString();
    session.status = 'running';
    session.messageCount += 1;
    session.lastUserMessageText = message.text;
    if (!session.description) {
      const fallbackDescription = createFallbackDescription(message.text);

      if (fallbackDescription) {
        session.description = fallbackDescription;
        session.descriptionSource = 'fallback';
      }
    }
    session.lastMessagePreview = message.text;

    // Mirror this message's caller onto the shared session fields (persisted
    // index, idle-time prompt). The turn itself re-applies `turnCaller` when it
    // runs, so a later post overwriting these can't change this turn's role.
    if (message.sender && turnCaller.userId) {
      applyTurnCaller(session, turnCaller);
      session.userIds = addUserIdToList(session.userIds, turnCaller.userId);
    }

    await this.persistSessionIndex(session);

    const receivedAt = new Date().toISOString();
    const messageUserId = turnCaller.userId;
    const messageUserName = turnCaller.name;
    await this.queueSideEffect(session, async () => {
      await this.store.messages.appendLogEntry(this.scope, session.spec.sessionId, {
        ts: receivedAt,
        role: 'user',
        messageId: message.messageId,
        content: message.text,
        ...(message.attachments ? { attachments: message.attachments } : {}),
        ...(messageUserId ? { userId: messageUserId } : {}),
        ...(messageUserName ? { userName: messageUserName } : {}),
        ...(message.metadata ? { metadata: message.metadata } : {}),
      });
    });

    void this.events.publish({
      type: 'user_message',
      sessionId,
      text: message.text,
      ...(messageUserName ? { name: messageUserName } : {}),
      ...(message.attachments && message.attachments.length > 0
        ? { attachments: message.attachments }
        : {}),
    });

    agentMessagesTotal.inc({
      agent_id: this.scope.agentId,
      source: session.spec.source.kind,
    });

    // Determine whether to trigger an agent response
    const isGroup = session.spec.source.type === 'group';
    const mentioned = message.mentioned !== false;

    // Remember senders on every group message
    if (isGroup) {
      if (message.sender?.displayName) {
        this.rememberGroupSender(session, message.sender.displayName);
      }
      for (const participant of message.participants ?? []) {
        this.rememberGroupSender(session, participant.displayName);
      }
    }

    // Group + not mentioned → store only, don't trigger agent
    if (isGroup && !mentioned) {
      session.status = 'idle';
      void this.queueBackgroundTask(session, async () => {
        const config = await this.options.security.readConfig();
        const passiveInterval = this.getPassiveTurnInterval(config);
        const userMsgCount = await this.store.messages.getUserMessagesSinceLastIntrospection(
          this.scope, sessionId,
        );
        if (userMsgCount >= passiveInterval) {
          await this.runSessionCheckpoint(session, 'idle');
        }
      });
      return { sessionId, ...(message.messageId ? { messageId: message.messageId } : {}), triggered: false };
    }

    // In group sessions, prefix the message with the sender's display name
    const promptText = isGroup && message.sender?.displayName
      ? `[${message.sender.displayName}] ${message.text}`
      : message.text;
    const promptMessage = { ...message, text: promptText };

    // `run` may be queued behind an in-flight turn, by which time a later
    // message (possibly from a different user with a different role) can have
    // overwritten the session's resolved* fields. The turn executes with ITS
    // OWN sender's role/tools/approval (turnCaller, built above from
    // message-local values) — never the next poster's.
    const turnSender = isGroup && turnCaller.userId
      ? {
          userId: turnCaller.userId,
          name: turnCaller.name,
          role: turnCaller.role,
        }
      : undefined;

    const run = async (): Promise<void> => {
      try {
        // Per-turn system-prompt steering. Set BEFORE refreshAgentConfiguration
        // so it lands in the system prompt this turn's LLM calls read, and is
        // reset every turn (to the new message's value, or undefined). Never
        // persisted to history, so it doesn't accumulate on stored messages.
        session.currentTurnAdditionalInstruction = message.additionalInstruction;
        // Time + group sender for this turn, snapshotted once so every LLM call
        // in the turn's tool loop sends identical bytes (see turn-context.ts).
        session.currentTurnContext = { at: new Date(), sender: turnSender };
        // Restore this message's sender onto the session for the duration of
        // the turn, so anything else reading session.resolved* mid-turn
        // (approval, rebuilds, plugins) sees the right caller.
        applyTurnCaller(session, turnCaller);
        await this.refreshAgentConfiguration(session, turnCaller);
        // Snapshot this turn's roster
        session.turnGroupParticipants = message.participants ?? undefined;
        session.latestAssistantText = undefined;
        session.speakerTagStream = undefined;
        session.reasoningTagStream = undefined;
        session.reasoningCarryTagName = undefined;
        session.consecutiveToolFailures = 0;
        session.contextOverflowRetriesRemaining = CONTEXT_OVERFLOW_MAX_RETRIES;
        delete session.pendingContextOverflowRetry;
        delete session.contextOverflowRetryInFlight;
        resetLoopGuardState(session.loopGuard);
        session.pendingToolCallArgs.clear();
        delete session.lastTurnModelError;
        if (message.messageId !== undefined) {
          session.currentTurnCorrelationId = message.messageId;
        } else {
          delete session.currentTurnCorrelationId;
        }
        session.currentTurnUserText = message.text;
        if (this.options.langfuse && session.langfuseTurnContext) {
          startTurnTrace(
            this.options.langfuse,
            session.langfuseTurnContext,
            session.spec.sessionId,
            session.completedTurnCount + 1,
            message.text,
          );
        }
        session.turnStartMs = Date.now();
        // Arm the inactivity watchdog for the whole turn — including the
        // pre-prompt attachment/config prep below, which has hung in the past
        // on remote media fetches. Re-armed by every agent event via
        // bumpTurnWatchdog; cleared in the finally.
        this.armTurnWatchdog(session);
        const modelInputs = session.agent.state.model?.input;
        const supportsImageInput = Array.isArray(modelInputs)
          ? modelInputs.includes('image')
          : true;
        const attachmentBlocks = await prepareAttachmentContent(
          promptMessage.attachments,
          {
            ...(this.options.attachmentStore
              ? { attachmentStore: this.options.attachmentStore }
              : {}),
            ...(this.options.attachmentStorage
              ? { attachmentStorage: this.options.attachmentStorage }
              : {}),
          },
          { supportsImageInput, log: (m) => console.warn(`[agent-runner] ${m}`) },
        );
        // The agent this turn runs on. The watchdog force-release can swap
        // session.agent (and session.queue) while this turn's prompt() is
        // still settling; a newer turn on the fresh agent then owns any
        // pending overflow retry, so this stale turn must not consume it.
        const turnAgent = session.agent;
        await turnAgent.prompt(createUserMessage(promptMessage, attachmentBlocks));
        // Context-overflow recovery: when the turn failed because the prompt
        // exceeded the model's context window, the subscriber suppressed the
        // user-facing error and flagged a retry (while budget remained).
        // Deterministically shrink the live transcript and re-generate — no
        // second summary LLM call, which could itself overflow. The per-turn
        // retry budget bounds this loop; once spent, a further overflow is no
        // longer flagged and surfaces through the normal error path.
        while (session.agent === turnAgent && session.pendingContextOverflowRetry) {
          delete session.pendingContextOverflowRetry;
          this.recoverFromContextOverflow(session);
          session.contextOverflowRetryInFlight = true;
          try {
            await turnAgent.continue();
          } finally {
            if (session.agent === turnAgent) delete session.contextOverflowRetryInFlight;
          }
        }
      } catch (error) {
        await surfaceRunError(
          session.spec.source.kind,
          error,
          (runError) => this.handleRunError(session, runError),
        );
      } finally {
        this.clearTurnWatchdog(session);
      }
    };

    session.queue = session.queue.then(run, run);

    return {
      sessionId,
      ...(message.messageId ? { messageId: message.messageId } : {}),
      triggered: true,
    };
  }

  async appendMessage(
    sessionId: string,
    message: SessionMessage,
  ): Promise<{ appended: boolean; deduped?: true }> {
    const session = this.getRequiredSession(sessionId);
    const role: 'user' | 'assistant' = message.appendAs === 'assistant' ? 'assistant' : 'user';
    const ts = message.occurredAt ?? new Date().toISOString();
    const displayName = message.sender?.displayName;

    // User role backfill
    let messageUserId = session.resolvedUserId;
    if (role === 'user' && message.sender) {
      const now = new Date().toISOString();
      const resolved = await this.resolveMessageSender(message.sender, now);
      if (resolved.userId) {
        messageUserId = resolved.userId;
        session.userIds = addUserIdToList(session.userIds, resolved.userId);
      }
    }

    // Run idempotency check
    let deduped = false;
    await this.queueSideEffect(session, async () => {
      if (message.messageId) {
        const existing = await this.store.messages.findEntryIdByMessageId(
          this.scope, session.spec.sessionId, message.messageId,
        );
        if (existing !== null) {
          deduped = true;
          return;
        }
      }

      if (role === 'user') {
        await this.store.messages.appendLogEntry(this.scope, session.spec.sessionId, {
          ts,
          role: 'user',
          messageId: message.messageId,
          content: message.text,
          ...(message.attachments ? { attachments: message.attachments } : {}),
          ...(messageUserId ? { userId: messageUserId } : {}),
          ...(displayName ? { userName: displayName } : {}),
          ...(message.metadata ? { metadata: message.metadata } : {}),
        });
      } else {
        // Assistant role backfill
        const metadata: Record<string, unknown> = {
          ...(message.metadata ?? {}),
          synthetic: true,
          ...(message.sender ? { appendedBy: message.sender } : {}),
        };
        await this.store.messages.appendLogEntry(this.scope, session.spec.sessionId, {
          ts,
          role: 'assistant',
          messageId: message.messageId,
          content: message.text,
          ...(message.attachments ? { attachments: message.attachments } : {}),
          metadata,
        });
      }
    });

    if (deduped) {
      return { appended: false, deduped: true };
    }

    // Mirror postMessage: count the appended message toward the session's
    // activity. Use the message's occurredAt (so real-time backfill from
    // a channel adapter advances `lastActivityAt`) but never regress the
    // timestamp when older messages are appended out of order.
    session.messageCount += 1;
    if (ts > session.updatedAt) {
      session.updatedAt = ts;
    }
    await this.persistSessionIndex(session);

    if (role === 'user') {
      void this.events.publish({
        type: 'user_message',
        sessionId,
        text: message.text,
        ...(displayName ? { name: displayName } : {}),
      });
    }

    return { appended: true };
  }

  private makeApprovalCallback(
    sessionId: string,
    gate: ApprovalGate,
  ): ApprovalCallback {
    return async (_toolName, toolCallId, _args) => {
      const session = this.sessions.get(sessionId);

      if (session) {
        session.status = 'awaiting_approval';
        session.updatedAt = new Date().toISOString();
      }

      const decision = await gate.request(toolCallId);

      if (session) {
        session.status = 'running';
        session.updatedAt = new Date().toISOString();
      }

      return decision;
    };
  }

  private makeNotifyOwnerApproval(): ((requestId: string, shortId: number, resourceType: string, resourceKey: string, requesterId: string, requesterSessionId: string, args?: unknown) => Promise<void>) | undefined {
    return async (requestId, shortId, resourceType, resourceKey, requesterId, requesterSessionId, args) => {
      try {
        // Render a human-readable preview for outbound-send approvals so the
        // owner can review the actual message (and its links/version) before
        // it goes out, rather than an opaque resource key.
        const a = (args ?? {}) as Record<string, unknown>;
        const preview = typeof a.preview === 'string' ? a.preview : undefined;
        let text: string;
        if (resourceType === 'outbound_send' && preview !== undefined) {
          const action = a.action === 'group_broadcast' ? 'send to a group' : 'send a direct message';
          const dest = typeof a.channel === 'string'
            ? `${a.channel}${typeof a.to === 'string' ? ` → ${a.to}` : ''}`
            : (typeof a.to === 'string' ? a.to : '(unknown)');
          text = `🔔 Approval required\n\n`
            + `The agent wants to ${action} (${dest}). Review the message below before it is sent:\n\n`
            + `---\n${preview}\n---\n\n`
            + `Reply to approve or reject. Request ID: ${requestId}`;
        } else {
          text = `🔔 Approval required\n\n`
            + `User \`${requesterId}\` needs approval for ${resourceType}/${resourceKey}.\n`
            + `Request ID: ${requestId}`;
        }

        // 1. Canonical write: per-agent inbox session. Always.
        // The inbox row is eagerly created at agent register time;
        // we route the existing `approval_pending` wire event to
        // sessionId='inbox' and persist a matching log entry.
        const ts = new Date().toISOString();
        try {
          await this.store.messages.appendLogEntry(this.scope, 'inbox', {
            ts,
            role: 'assistant',
            content: text,
            actions: [{ type: 'approval_review', requestId, shortId }],
            metadata: {
              requesterId,
              requesterSessionId,
              resourceType,
              resourceKey,
              requestId,
              shortId,
              ...(args !== undefined ? { args } : {}),
            },
          });
        } catch (err) {
          console.error('[approval] failed to persist inbox approval_requested', err);
        }
        void this.events.publish({
          type: 'approval_pending',
          sessionId: 'inbox',
          requestId,
          resourceType,
          resourceKey,
          requesterId,
          requesterSessionId,
          ...(args !== undefined ? { args } : {}),
          mode: 'async',
        });

        // 2. Secondary best-effort push to configured channels (e.g.
        // telegram). If the owner has no live session on that channel
        // yet, the push is silently skipped — inbox remains the
        // canonical sink.
        if (this.channelOutbound.size === 0) return;
        const config = await this.options.security.readConfig();
        const notif = config.notifications;
        if (!notif) return;

        const channels = new Set<string>(notif.channels ?? []);
        // Legacy single-channel target.
        if (notif.channel) channels.add(notif.channel);

        if (channels.size === 0 && !notif.session_id) return;

        const members = await this.store.users.listByAgent(this.scope);
        const ownerIds = new Set(members.filter((m) => m.role === 'owner').map((m) => m.userId));
        const allSessions = await this.store.sessions.list(this.scope, { includeInactive: false });
        const { resolveOutbound } = await import('./tools/session.js');

        const targets: import('@openhermit/store').PersistedSessionIndexEntry[] = [];

        if (notif.session_id) {
          const explicit = await this.store.sessions.get(this.scope, notif.session_id);
          if (explicit) targets.push(explicit);
        }

        for (const channel of channels) {
          const ownerSessions = allSessions
            .filter((s) => s.source.platform === channel && s.userIds?.some((uid) => ownerIds.has(uid)))
            .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
          if (ownerSessions[0]) targets.push(ownerSessions[0]);
        }

        for (const target of targets) {
          const outbound = resolveOutbound(target, this.channelOutbound);
          if (!outbound) continue;
          try {
            await outbound.adapter.send({
              sessionId: target.sessionId,
              to: outbound.to,
              text,
              actions: [{ type: 'approval_review', requestId, shortId }],
            });
          } catch (err) {
            console.error('[approval] secondary push failed', err);
          }
        }
      } catch {
        // Best-effort — don't break the tool call if notification fails.
      }
    };
  }

  /**
   * Per-tool-result hook. Two independent guards run here:
   *
   * 1. Consecutive-failure guard — abort the turn once failures reach
   *    {@link MAX_CONSECUTIVE_TOOL_FAILURES}, so the model can't loop forever
   *    against a broken tool.
   * 2. Content-based loop guard — detect the model repeating the *same
   *    successful* call (same name + identical args) within the turn, which
   *    returns no new information and burns the context window. Escalating
   *    advisories are appended to the offending result; the turn is aborted at
   *    the hard ceiling. See `agent-runner/loop-guard.ts`.
   *
   * Extracted so both the session-open path and {@link rebuildSessionAgent}
   * wire identical behavior onto the agent.
   *
   * `owner` returns the agent this hook was wired onto. After a watchdog
   * force-release the abandoned agent keeps its hook, and a tool on it may
   * still finish later; such a stale result must not advance the replacement
   * turn's guards or abort the replacement agent, so it is ignored.
   */
  private makeAfterToolCallHook(session: RunnerSession, owner: () => Agent | undefined): AfterToolCallHook {
    return async (ctx) => {
      if (owner() !== session.agent) {
        return undefined;
      }
      // Handled here — `tool_execution_end` must not apply the guards again.
      session.pendingToolCallArgs.delete(ctx.toolCall.id);
      const reminder = this.applyToolResultGuards(session, ctx.toolCall.name, ctx.args, ctx.isError);
      if (reminder) {
        return { content: appendReminder(ctx.result.content, reminder) };
      }
      return undefined;
    };
  }

  /**
   * Apply both tool-result guards (content-based loop guard, then the
   * consecutive-failure guard) to one finished tool call, aborting the turn if
   * either ceiling is reached. Returns the loop-guard advisory to append to the
   * result, if any. Called from the `afterToolCall` hook for executed calls and
   * from `tool_execution_end` for calls the SDK failed immediately (which skip
   * the hook, so no advisory can be attached — but they still count).
   */
  private applyToolResultGuards(
    session: RunnerSession,
    toolName: string,
    args: unknown,
    isError: boolean,
  ): string | undefined {
    // Content-based loop guard — runs regardless of success/failure.
    const loop = recordToolCall(session.loopGuard, toolName, args);
    if (loop.abort) {
      this.logRuntime(
        loop.count >= LOOP_GUARD_ABORT_THRESHOLD
          ? `session ${session.spec.sessionId}: aborting turn after ${loop.count} identical \`${toolName}\` tool calls`
          : `session ${session.spec.sessionId}: aborting turn after ${loop.staleStreak} consecutive repeated tool calls (cycle including \`${toolName}\`)`,
      );
      session.agent.abort();
    }

    // Consecutive-failure guard.
    if (isError) {
      session.consecutiveToolFailures += 1;
      if (session.consecutiveToolFailures >= MAX_CONSECUTIVE_TOOL_FAILURES) {
        this.logRuntime(
          `session ${session.spec.sessionId}: aborting turn after ${session.consecutiveToolFailures} consecutive tool failures`,
        );
        session.agent.abort();
      }
    } else {
      session.consecutiveToolFailures = 0;
    }

    return loop.reminder;
  }

  private makeToolCallCallback(session: RunnerSession): ToolCallCallback {
    return async (toolName, toolCallId, args) => {
      const ts = new Date().toISOString();
      session.status = 'running';
      session.updatedAt = ts;

      agentToolCallsTotal.inc({ agent_id: this.scope.agentId, tool: toolName });

      await this.events.publish({
        type: 'tool_call',
        sessionId: session.spec.sessionId,
        tool: toolName,
        toolCallId,
        ...(args !== undefined ? { args } : {}),
        ...(session.currentTurnCorrelationId ? { correlationId: session.currentTurnCorrelationId } : {}),
      });

      await this.queueSideEffect(session, async () => {
        await this.store.messages.appendLogEntry(this.scope, session.spec.sessionId, {
          ts,
          role: 'tool_call',
          type: 'tool_call',
          name: toolName,
          args,
          toolCallId,
        });
      });
    };
  }

  private async recordApprovalRequested(
    sessionId: string,
    payload: {
      requestId?: string;
      resourceType: string;
      resourceKey: string;
      toolCallId?: string;
      args?: unknown;
      mode: 'realtime' | 'async';
    },
  ): Promise<void> {
    const ts = new Date().toISOString();
    const session = this.sessions.get(sessionId);
    const write = async () => {
      try {
        await this.store.messages.appendLogEntry(this.scope, sessionId, {
          ts,
          role: 'system',
          type: 'approval_requested',
          ...(payload.requestId ? { requestId: payload.requestId } : {}),
          resourceType: payload.resourceType,
          resourceKey: payload.resourceKey,
          ...(payload.toolCallId ? { toolCallId: payload.toolCallId } : {}),
          ...(payload.args !== undefined ? { args: payload.args } : {}),
          mode: payload.mode,
        });
      } catch (err) {
        console.error('[approval] failed to persist approval_requested', err);
      }
    };
    if (session) {
      await this.queueSideEffect(session, write);
    } else {
      await write();
    }
  }

  /**
   * Fan out an `approval_resolved` event + log entry to both the
   * requester's session (so the agent can unblock / retry) and the
   * inbox (so the owner UI marks the card done). Used by the gateway
   * HTTP review endpoint, called by telegram callback buttons and the
   * web inbox.
   */
  async publishApprovalResolved(payload: {
    requestId: string;
    resourceType: string;
    resourceKey: string;
    requesterSessionId?: string | undefined;
    decision: 'approved' | 'rejected';
    resolution?: 'once' | 'persistent' | undefined;
    reviewerId?: string | undefined;
  }): Promise<void> {
    const baseEvent = {
      type: 'approval_resolved' as const,
      requestId: payload.requestId,
      resourceType: payload.resourceType,
      resourceKey: payload.resourceKey,
      decision: payload.decision,
      ...(payload.resolution ? { resolution: payload.resolution } : {}),
      ...(payload.reviewerId ? { reviewerId: payload.reviewerId } : {}),
      mode: 'async' as const,
    };

    void this.events.publish({ ...baseEvent, sessionId: 'inbox' });
    if (payload.requesterSessionId && payload.requesterSessionId !== 'unknown') {
      void this.events.publish({ ...baseEvent, sessionId: payload.requesterSessionId });
    }

    const targets = ['inbox' as const, ...(payload.requesterSessionId && payload.requesterSessionId !== 'unknown' ? [payload.requesterSessionId] : [])];
    for (const sessionId of targets) {
      await this.recordApprovalResolved(sessionId, {
        requestId: payload.requestId,
        resourceType: payload.resourceType,
        resourceKey: payload.resourceKey,
        decision: payload.decision,
        ...(payload.resolution ? { resolution: payload.resolution } : {}),
        ...(payload.reviewerId ? { reviewerId: payload.reviewerId } : {}),
        mode: 'async',
      });
    }
  }

  private async recordApprovalResolved(
    sessionId: string,
    payload: {
      requestId?: string;
      resourceType: string;
      resourceKey: string;
      toolCallId?: string;
      decision: ApprovalDecision;
      resolution?: 'once' | 'persistent';
      reviewerId?: string;
      mode: 'realtime' | 'async';
    },
  ): Promise<void> {
    const ts = new Date().toISOString();
    const session = this.sessions.get(sessionId);
    const write = async () => {
      try {
        if (sessionId === 'inbox') {
          // Inbox is a chat with the owner — render the resolution as a
          // follow-up assistant message that the renderer can use to
          // decommission the prior approval card.
          const verb = payload.decision === 'approved' ? '✅ Approved' : '✗ Rejected';
          const content = `${verb} by owner: ${payload.resourceType}/${payload.resourceKey}.`;
          await this.store.messages.appendLogEntry(this.scope, sessionId, {
            ts,
            role: 'assistant',
            content,
            metadata: {
              resolvedRequestId: payload.requestId,
              resourceType: payload.resourceType,
              resourceKey: payload.resourceKey,
              decision: payload.decision,
              ...(payload.resolution ? { resolution: payload.resolution } : {}),
              ...(payload.reviewerId ? { reviewerId: payload.reviewerId } : {}),
            },
          });
          return;
        }
        await this.store.messages.appendLogEntry(this.scope, sessionId, {
          ts,
          role: 'system',
          type: 'approval_resolved',
          ...(payload.requestId ? { requestId: payload.requestId } : {}),
          resourceType: payload.resourceType,
          resourceKey: payload.resourceKey,
          ...(payload.toolCallId ? { toolCallId: payload.toolCallId } : {}),
          decision: payload.decision,
          ...(payload.resolution ? { resolution: payload.resolution } : {}),
          ...(payload.reviewerId ? { reviewerId: payload.reviewerId } : {}),
          mode: payload.mode,
        });
      } catch (err) {
        console.error('[approval] failed to persist approval_resolved', err);
      }
    };
    if (session) {
      await this.queueSideEffect(session, write);
    } else {
      await write();
    }
  }

  /**
   * Resolve the user for a session based on channel identity.
   * If the identity is unknown, applies auto_guest policy: creates a guest user.
   * Returns the resolved userId and role, or undefined if no identity is available.
   */
  private async resolveSessionUser(
    spec: SessionSpec,
    now: string,
    caller?: Caller,
  ): Promise<{ userId?: string; role?: UserRole; userName?: string; channel?: string; channelUserId?: string }> {
    // Schedule sessions carry the creator's userId directly
    const scheduleUserId = spec.metadata?.schedule_user_id;
    if (spec.source.kind === 'schedule' && scheduleUserId) {
      const user = await this.store.users.get(String(scheduleUserId));
      if (user) {
        const role = await this.store.users.getAgentRole(this.scope, user.userId) ?? 'guest';
        return { userId: user.userId, role, ...(user.name ? { userName: user.name } : {}) };
      }
    }

    // Caller (auth context) takes priority over session metadata. This is
    // the request initiator's identity, regardless of what channel the
    // session itself was originally created from.
    const channel = caller?.channel ?? spec.source.platform ?? spec.source.kind;
    const channelUserId = caller?.channelUserId ?? this.deriveChannelUserId(spec);
    if (!channelUserId) return {};
    const callerInfo = { channel, channelUserId };

    // Try to resolve existing identity
    const existingUserId = await this.store.users.resolve(channel, channelUserId);
    if (existingUserId) {
      const user = await this.store.users.get(existingUserId);
      const explicitRole = await this.store.users.getAgentRole(this.scope, existingUserId);
      if (user) {
        // A globally-known user with no role on THIS agent is treated the
        // same as an unknown sender: gated by the agent's access level so
        // a 'protected' / 'private' agent cannot be entered just because
        // the caller signed up elsewhere on the gateway.
        if (!explicitRole) {
          const accessLevel = this.options.security.getAccessLevel();
          if (accessLevel !== 'public') {
            this.logRuntime(
              `denied known user ${existingUserId} on ${accessLevel} agent ${this.scope.agentId} — no membership row`,
            );
            return {};
          }
          // Public agent: auto-claim guest membership for the existing user
          // (no new user row, just a role on this agent).
          await this.store.users.assignAgent(this.scope, existingUserId, 'guest', now);
          return { userId: user.userId, role: 'guest', ...(user.name ? { userName: user.name } : {}), ...callerInfo };
        }
        return { userId: user.userId, role: explicitRole, ...(user.name ? { userName: user.name } : {}), ...callerInfo };
      }
    }

    // Cross-channel viewer (e.g. owner browsing a CLI session via web)
    // should not auto-create a guest in the session's channel namespace —
    // that pollutes the user table and the lookup will mismatch on next
    // visit. Just deny if the caller has no existing identity here.
    if (caller && caller.channel !== (spec.source.platform ?? spec.source.kind)) {
      return {};
    }

    // Auto-guest gating: only the `public` access level lets unknown
    // senders auto-claim a guest membership. `protected` and `private`
    // require an explicit join — the message is dropped at the runtime
    // boundary when no userId resolves.
    const accessLevel = this.options.security.getAccessLevel();
    if (accessLevel !== 'public') {
      this.logRuntime(
        `denied unknown ${channel}:${channelUserId} on ${accessLevel} agent (no auto-guest)`,
      );
      return {};
    }

    // Unknown identity on a public agent: auto-create as guest.
    const guestId = await this.generateGuestUserId();
    const meta = spec.metadata;
    const name = meta?.telegram_first_name
      ? String(meta.telegram_first_name)
      : meta?.telegram_username
        ? String(meta.telegram_username)
        : channel === 'cli'
          ? channelUserId
          : undefined;

    await this.store.users.upsert({
      userId: guestId,
      ...(name ? { name } : {}),
      createdAt: now,
      updatedAt: now,
    });
    await this.store.users.assignAgent(this.scope, guestId, 'guest', now);

    await this.store.users.linkIdentity({
      userId: guestId,
      channel,
      channelUserId,
      createdAt: now,
    });

    this.logRuntime(`auto-created guest user ${guestId} for ${channel}:${channelUserId}`);
    return { userId: guestId, role: 'guest' as const, ...(name ? { userName: name } : {}), ...callerInfo };
  }

  private rememberGroupSender(session: RunnerSession, name: string | undefined): void {
    if (!name?.trim()) return;
    (session.groupSenderNames ??= new Set<string>()).add(normalizeSpeakerName(name));
  }

  /**
   * Resolve a per-message sender to a user identity.
   * Used in group sessions where each message may come from a different user.
   */
  /**
   * Generate a userId for a newly auto-created guest. Prefers the bare
   * ms timestamp (clean, sortable) and only appends 24 random bits
   * when that id already exists — covering the same-millisecond
   * collision case without polluting every id with random noise.
   */
  private async generateGuestUserId(): Promise<string> {
    const base = `usr-${Date.now().toString(36)}`;
    const existing = await this.store.users.get(base);
    if (!existing) return base;
    return `${base}-${randomBytes(3).toString('hex')}`;
  }

  private async resolveMessageSender(
    sender: MessageSender,
    now: string,
  ): Promise<{ userId?: string; role?: UserRole; userName?: string }> {
    const existingUserId = await this.store.users.resolve(
      sender.channel, sender.channelUserId,
    );
    if (existingUserId) {
      const user = await this.store.users.get(existingUserId);
      if (user) {
        const explicitRole = await this.store.users.getAgentRole(this.scope, existingUserId);
        if (explicitRole) {
          return { userId: user.userId, role: explicitRole, ...(user.name ? { userName: user.name } : {}) };
        }
        // Globally-known user with no role on THIS agent. Mirror
        // resolveSessionUser: public agents auto-claim a guest
        // membership; protected/private agents deny.
        const accessLevel = this.options.security.getAccessLevel();
        if (accessLevel !== 'public') {
          this.logRuntime(
            `denied known user ${existingUserId} on ${accessLevel} agent ${this.scope.agentId} — no membership row`,
          );
          return {};
        }
        await this.store.users.assignAgent(this.scope, existingUserId, 'guest', now);
        return { userId: user.userId, role: 'guest', ...(user.name ? { userName: user.name } : {}) };
      }
    }

    // Auto-create guest for unknown sender. Use the ms timestamp as the
    // base id and only fall back to a random suffix if it collides with
    // an existing row, so ids stay clean and time-sortable for the
    // common case.
    const guestId = await this.generateGuestUserId();
    await this.store.users.upsert({
      userId: guestId,
      ...(sender.displayName ? { name: sender.displayName } : {}),
      createdAt: now,
      updatedAt: now,
    });
    await this.store.users.assignAgent(this.scope, guestId, 'guest', now);
    await this.store.users.linkIdentity({
      userId: guestId,
      channel: sender.channel,
      channelUserId: sender.channelUserId,
      createdAt: now,
    });
    this.logRuntime(`auto-created guest user ${guestId} for ${sender.channel}:${sender.channelUserId}`);
    return { userId: guestId, role: 'guest' as const, ...(sender.displayName ? { userName: sender.displayName } : {}) };
  }

  /**
   * Resolve a CallerIdentity to an internal userId (read-only, no auto-creation).
   * Used by WS handlers to scope session.list / session.history before any
   * session is opened.  Returns undefined if the identity is unknown.
   */
  async resolveCallerUserId(
    caller: { channel: string; channelUserId: string },
  ): Promise<string | undefined> {
    return this.store.users.resolve(caller.channel, caller.channelUserId);
  }

  async updateUserName(
    caller: { channel: string; channelUserId: string },
    name: string,
  ): Promise<void> {
    const userId = await this.store.users.resolve(caller.channel, caller.channelUserId);
    if (!userId) return;
    const user = await this.store.users.get(userId);
    if (user) {
      await this.store.users.upsert({ ...user, name });
    }
  }

  async resolveCallerRole(
    caller: { channel: string; channelUserId: string },
  ): Promise<UserRole | undefined> {
    const userId = await this.store.users.resolve(caller.channel, caller.channelUserId);
    if (!userId) return undefined;
    return this.store.users.getAgentRole(this.scope, userId) ?? 'guest';
  }

  /**
   * Ensure a user record exists for this channel identity. Returns the
   * resolved userId, role on this agent, and whether the record was newly
   * created. CLI users go through ensureCliUser at session-open time; this
   * method is the analog for HTTP/WS auth (web devices), called from the
   * JWT exchange so a userId is available immediately on first connect.
   */
  async ensureUserForCaller(
    caller: { channel: string; channelUserId: string },
    displayName?: string,
  ): Promise<{ userId: string; role: UserRole | undefined; created: boolean }> {
    const existingUserId = await this.store.users.resolve(caller.channel, caller.channelUserId);
    if (existingUserId) {
      const role = await this.store.users.getAgentRole(this.scope, existingUserId);
      return { userId: existingUserId, role, created: false };
    }
    // Auto-create as guest. Owner promotion is always explicit (web admin
    // UI / CLI claim flow), never silent.
    const now = new Date().toISOString();
    const userId = await this.generateGuestUserId();
    await this.store.users.upsert({
      userId,
      ...(displayName ? { name: displayName } : {}),
      createdAt: now,
      updatedAt: now,
    });
    await this.store.users.assignAgent(this.scope, userId, 'guest', now);
    await this.store.users.linkIdentity({
      userId,
      channel: caller.channel,
      channelUserId: caller.channelUserId,
      createdAt: now,
    });
    this.logRuntime(`auto-created guest user ${userId} for ${caller.channel}:${caller.channelUserId} on agent ${this.scope.agentId}`);
    return { userId, role: 'guest', created: true };
  }

  /**
   * Derive a channel user ID from a session spec's metadata and source.
   * Returns undefined if no identity can be extracted.
   */
  private deriveChannelUserId(spec: SessionSpec): string | undefined {
    // Group sessions resolve users per-message, not per-session
    if (spec.source.type === 'group') return undefined;

    const meta = spec.metadata;

    // Telegram: prefer user_id (from.id), fall back to chat_id (equals user id in DMs)
    if (spec.source.platform === 'telegram') {
      if (meta?.telegram_user_id) return String(meta.telegram_user_id);
      if (meta?.telegram_chat_id) return String(meta.telegram_chat_id);
      if (meta?.telegram_username) return String(meta.telegram_username);
    }

    // CLI without a caller (e.g. CLI process running locally with no auth):
    // fall back to the OS username so first-run provisioning still works.
    if (spec.source.kind === 'cli') {
      try {
        return userInfo().username;
      } catch {
        return undefined;
      }
    }

    return undefined;
  }

  private async createAgent(
    spec: SessionSpec,
    config: AgentConfig,
    approvalCallback?: ApprovalCallback,
    onToolCall?: ToolCallCallback,
    approvedCache?: Set<string>,
    langfuseTurnContext?: LangfuseTurnContext,
    userRole?: UserRole,
    userId?: string,
    userName?: string,
    channel?: string,
    channelUserId?: string,
    afterToolCall?: AfterToolCallHook,
  ): Promise<Agent> {
    return this.createConfiguredAgent({
      config,
      agentSessionId: spec.sessionId,
      contextSessionId: spec.sessionId,
      ...(spec.source.interactive && approvalCallback ? { approvalCallback } : {}),
      ...(onToolCall ? { onToolCall } : {}),
      ...(approvedCache ? { approvedCache } : {}),
      ...(langfuseTurnContext ? { langfuseTurnContext } : {}),
      ...(userRole ? { userRole } : {}),
      ...(userId ? { userId } : {}),
      ...(userName ? { userName } : {}),
      ...(channel ? { channel } : {}),
      ...(channelUserId ? { channelUserId } : {}),
      ...(spec.source.type ? { sessionType: spec.source.type } : {}),
      sourceKind: spec.source.kind,
      ...(spec.customInstruction ? { customInstruction: spec.customInstruction } : {}),
      ...(afterToolCall ? { afterToolCall } : {}),
    });
  }

  private async createConfiguredAgent(input: {
    config: AgentConfig;
    agentSessionId: string;
    contextSessionId: string;
    approvalCallback?: ApprovalCallback;
    approvedCache?: Set<string>;
    onToolCall?: ToolCallCallback;
    extraSystemPrompt?: string;
    /**
     * Replace the agent's system prompt entirely instead of appending to the
     * persona (identity/soul/rules). Used by internal utility turns — e.g.
     * compaction — that must NOT behave like the user-facing agent. Takes
     * precedence over `extraSystemPrompt`.
     */
    systemPromptOverride?: string;
    tools?: any[];
    langfuseTurnContext?: LangfuseTurnContext;
    userRole?: UserRole;
    userId?: string;
    userName?: string;
    channel?: string;
    channelUserId?: string;
    sessionType?: import('@openhermit/protocol').SessionType;
    sourceKind?: string;
    customInstruction?: string;
    afterToolCall?: AfterToolCallHook;
  }): Promise<Agent> {
    const webProvider = this.resolveWebProvider(input.config);

    // Load exec backends once for this build — both the skill scanner and
    // the exec toolset reference the same manager.
    const execManager = await this.ensureExecBackendManager(input.config);

    // Role-based tool filtering:
    // - owner: all tools (memory, instructions, exec, web, sessions, user management)
    // - user: memory, exec, web, sessions (no instructions, no user management)
    // - guest (with userId): web, sessions (filtered by userId)
    // - undefined (no user resolved): web only (no sessions — can't identify caller)
    const role = input.userRole;
    const isOwnerOrUnresolved = role === 'owner';

    // When tools are provided directly (introspection, compaction), skip toolset creation
    let toolsets: Toolset[];
    let tools: any[];
    // Load skill index (DB-enabled + workspace-scanned)
    const skills = input.tools
      ? []
      : await loadSkillIndex(
          this.scope.agentId,
          this.options.workspace.root,
          this.options.skillStore,
          execManager.getDefault().agentHome,
        );

    if (input.tools) {
      toolsets = [];
      tools = input.tools;
    } else {
      toolsets = createBuiltInToolsets({
        security: this.options.security,
        memoryProvider: this.store.memories,
        messageStore: this.store.messages,
        sessionId: input.contextSessionId,
        webProvider,
        instructionStore: this.store.instructions,
        ...(input.userId ? { userStore: this.store.users } : {}),
        sessionStore: this.store.sessions,
        ...(input.userId ? { currentUserId: input.userId } : {}),
        ...(input.userRole ? { currentUserRole: input.userRole } : {}),
        ...(input.channel ? { currentChannel: input.channel } : {}),
        ...(input.channelUserId ? { currentChannelUserId: input.channelUserId } : {}),
        storeScope: this.scope,
        agentId: this.scope.agentId,
        modelSupportsImageInput: (() => {
          try {
            const inp = (resolveModel(input.config) as { input?: string[] }).input;
            return Array.isArray(inp) ? inp.includes('image') : true;
          } catch {
            return true;
          }
        })(),
        execBackendManager: execManager,
        ...(CODE_MODE_ENABLED ? { codeModeEnabled: true } : {}),
        onExec: () => this.resetWorkspaceIdleTimer(input.config.exec?.lifecycle),
        ...(this.channelOutbound.size > 0 ? { channelOutbound: this.channelOutbound } : {}),
        scheduleStore: this.store.schedules,
        ...(this.options.policyStore ? { policyStore: this.options.policyStore } : {}),
        ...(this.options.approvalRequestStore ? { approvalRequestStore: this.options.approvalRequestStore } : {}),
        ...(this.options.attachmentStore ? { attachmentStore: this.options.attachmentStore } : {}),
        ...(this.options.attachmentStorage ? { attachmentStorage: this.options.attachmentStorage } : {}),
        materializeAttachment: (mat) => this.materializeAttachmentToSandbox(mat),
        readToolResult: (toolCallId: string) =>
          this.readSessionToolResult(input.contextSessionId, toolCallId),
        ...((this.options.attachmentStore && this.options.attachmentStorage)
          ? {
              uploadSandboxAttachment: (req: { path: string; name?: string }) =>
                this.uploadSandboxAttachment({
                  sessionId: input.contextSessionId,
                  uploaderUserId: input.userId ?? null,
                  path: req.path,
                  ...(req.name !== undefined ? { name: req.name } : {}),
                }),
            }
          : {}),
        ...(input.approvalCallback ? { approvalCallback: input.approvalCallback } : {}),
        ...(input.approvedCache ? { approvedCache: input.approvedCache } : {}),
        ...(input.onToolCall ? { onToolCall: input.onToolCall } : {}),
        ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
        ...(() => {
          const c = input.config.confirm_outbound;
          if (c?.enabled !== true) return {};
          return {
            outboundConfirm: {
              groups: c.groups !== false,
              nonOwnerDms: c.non_owner_dms !== false,
            },
          };
        })(),
        hookBus: this.bus,
        ...(() => { const n = this.makeNotifyOwnerApproval(); return n ? { notifyOwnerApproval: n } : {}; })(),
        publishEvent: (event: Record<string, unknown>) => {
          void this.events.publish(event as any);
        },
      });

      const toolHookCtx = {
        bus: this.bus,
        agentId: this.scope.agentId,
        sessionId: input.contextSessionId,
      };
      const wrapToolset = (ts: Toolset): Toolset => ({
        ...ts,
        tools: ts.tools.map((tool) =>
          withApproval(tool, this.options.security, input.approvalCallback, input.onToolCall, input.approvedCache, toolHookCtx),
        ),
      });

      // Connect to enabled MCP servers and add their toolsets
      if (this.options.mcpServerStore) {
        if (!this.mcpClientManager) {
          this.mcpClientManager = new McpClientManager();
          const mcpServers = await this.loadEnabledMcpServers();
          if (mcpServers.length > 0) {
            // Fire-and-forget: connections proceed in the background. The
            // current turn will only see tools from servers that have
            // already finished connecting; subsequent turns pick up the
            // rest as they become ready. The mcp_status tool surfaces
            // pending/failed connections so the agent can explain delays.
            this.mcpClientManager.connectAll(mcpServers);
          }
        }
        for (const ts of this.mcpClientManager.getToolsets()) {
          toolsets.push(wrapToolset(ts));
        }
        if (isOwnerOrUnresolved) {
          toolsets.push(wrapToolset(createMcpManagementToolset(this.mcpClientManager, this.options.mcpServerStore, this.scope.agentId)));
        } else {
          toolsets.push(wrapToolset(createMcpStatusOnlyToolset(this.mcpClientManager)));
        }
      }

      if (isOwnerOrUnresolved && this.options.skillStore && this.options.skillArtifactStore) {
        toolsets.push(
          wrapToolset(
            createSkillManagementToolset(async () => {
              const result = await this.scanUserSkills();
              return result ?? { scanned: [], upserted: [], removed: [], skipped: [] };
            }),
          ),
        );
      }

      tools = toolsFromToolsets(toolsets);
    }

    const principal = buildPrincipal(this.scope.agentId, input.userId, input.userRole);
    const policyRows: PolicyRow[] | undefined = this.options.policyStore
      ? await this.options.policyStore.list(this.scope.agentId, 'tool')
      : undefined;
    const mcpRows: PolicyRow[] | undefined = this.options.policyStore
      ? await this.options.policyStore.list(this.scope.agentId, 'mcp')
      : undefined;
    const approvalStore = this.options.approvalRequestStore;
    const agentId = this.scope.agentId;
    const userId = input.userId;
    const sessionId = input.contextSessionId;
    const notifyOwner = this.makeNotifyOwnerApproval();
    const eventBroker = this.events;

    // Explicitly-provided toolsets (`input.tools`) are internal runtime turns
    // — introspection and compaction — whose tools are curated by the caller
    // and run with no user principal. Do NOT apply user-policy filtering to
    // them: the principal has no role, so role-granted tools (memory_add/
    // memory_update: owner|user) and internal-only tools (working_memory_update:
    // defaultGrants []) all evaluate to deny and get silently dropped — the
    // model, whose prompt instructs it to call them, then gets "Tool X not
    // found" (observed fleet-wide: 44k+ failed introspection memory writes).
    // Introspection is documented as exempt from approval wrapping for the
    // same reason.
    const filteredTools = input.tools
      ? tools
      : tools
      .filter((t: any) => {
        const toolMatches = resolveToolMatches(policyRows, t.name, t.policy);
        const toolDecision = evaluateAccess(principal, toolMatches);
        if (toolDecision === 'deny') return false;
        const serverId = parseMcpServerId(t.name);
        if (serverId && mcpRows) {
          const mcpMatches = resolveMcpMatches(mcpRows, serverId);
          if (mcpMatches !== undefined && evaluateAccess(principal, mcpMatches) === 'deny') return false;
        }
        return true;
      })
      .map((t: any) => {
        const toolMatches = resolveToolMatches(policyRows, t.name, t.policy);
        const toolDecision = evaluateAccess(principal, toolMatches);
        if (toolDecision !== 'require_approval') return t;

        let mcpNeedsApproval = false;
        const serverId = parseMcpServerId(t.name);
        if (serverId && mcpRows) {
          const mcpMatches = resolveMcpMatches(mcpRows, serverId);
          if (mcpMatches !== undefined && evaluateAccess(principal, mcpMatches) === 'require_approval') {
            mcpNeedsApproval = true;
          }
        }

        if (!mcpNeedsApproval && toolDecision !== 'require_approval') return t;

        return {
          ...t,
          execute: async (toolCallId: string, args: unknown, signal?: AbortSignal, onUpdate?: any) => {
            // Real-time approval: owner interactive session with ApprovalGate
            if (input.approvalCallback) {
              let requestId: string | undefined;
              if (approvalStore && userId) {
                const request = await approvalStore.create({
                  agentId,
                  sessionId: sessionId ?? 'unknown',
                  requesterId: userId,
                  resourceType: 'tool',
                  resourceKey: t.name,
                });
                requestId = request.id;
              }
              if (sessionId) {
                void eventBroker.publish({
                  type: 'approval_requested',
                  sessionId,
                  ...(requestId ? { requestId } : {}),
                  resourceType: 'tool',
                  resourceKey: t.name,
                  toolCallId,
                  ...(args !== undefined ? { args } : {}),
                  mode: 'realtime',
                });
                await this.recordApprovalRequested(sessionId, {
                  ...(requestId ? { requestId } : {}),
                  resourceType: 'tool',
                  resourceKey: t.name,
                  toolCallId,
                  ...(args !== undefined ? { args } : {}),
                  mode: 'realtime',
                });
              }
              const decision = await input.approvalCallback(t.name, toolCallId, args);
              let resolvedOk = true;
              if (requestId && approvalStore) {
                const dbDecision = decision === 'approved' ? 'approved' : 'rejected';
                try {
                  await approvalStore.resolve(requestId, dbDecision, userId ?? 'system', 'once');
                } catch (err) {
                  resolvedOk = false;
                  console.error('[approval] failed to resolve approval request', err);
                }
              }
              if (resolvedOk && sessionId) {
                void eventBroker.publish({
                  type: 'approval_resolved',
                  sessionId,
                  ...(requestId ? { requestId } : {}),
                  resourceType: 'tool',
                  resourceKey: t.name,
                  toolCallId,
                  decision,
                  resolution: 'once',
                  ...(userId ? { reviewerId: userId } : {}),
                  mode: 'realtime',
                });
                await this.recordApprovalResolved(sessionId, {
                  ...(requestId ? { requestId } : {}),
                  resourceType: 'tool',
                  resourceKey: t.name,
                  toolCallId,
                  decision,
                  resolution: 'once',
                  ...(userId ? { reviewerId: userId } : {}),
                  mode: 'realtime',
                });
              }
              if (decision === 'rejected' || decision === 'timed_out' || decision === 'cancelled') {
                if (input.onToolCall) await input.onToolCall(t.name, toolCallId, args);
                return {
                  content: [{ type: 'text' as const, text: `Tool "${t.name}" was ${decision} by the user.` }],
                  details: { rejected: true, decision },
                };
              }
              return t.execute(toolCallId, args, signal, onUpdate);
            }

            // Async approval: create a persistent request for owner to review
            if (approvalStore && userId) {
              const resourceKey = t.name;
              const approved = await approvalStore.findApproved(agentId, userId, 'tool', resourceKey);
              if (!approved) {
                if (input.onToolCall) await input.onToolCall(t.name, toolCallId, args);
                const request = await approvalStore.create({
                  agentId,
                  sessionId: sessionId ?? 'unknown',
                  requesterId: userId,
                  resourceType: 'tool',
                  resourceKey,
                });
                if (sessionId) {
                  void eventBroker.publish({
                    type: 'approval_requested',
                    sessionId,
                    requestId: request.id,
                    resourceType: 'tool',
                    resourceKey: t.name,
                    toolCallId,
                    ...(args !== undefined ? { args } : {}),
                    mode: 'async',
                  });
                  await this.recordApprovalRequested(sessionId, {
                    requestId: request.id,
                    resourceType: 'tool',
                    resourceKey: t.name,
                    toolCallId,
                    ...(args !== undefined ? { args } : {}),
                    mode: 'async',
                  });
                }
                if (notifyOwner) {
                  notifyOwner(request.id, request.shortId, 'tool', resourceKey, userId, sessionId ?? 'unknown', args).catch(() => {});
                }
                return {
                  content: [{
                    type: 'text' as const,
                    text: `Access to tool "${t.name}" requires approval. `
                      + `An approval request has been created (id: ${request.id}). `
                      + `Ask the agent owner to run approval_review to approve or reject it.`,
                  }],
                  details: { requiresApproval: true, requestId: request.id },
                };
              }
            }
            return t.execute(toolCallId, args, signal, onUpdate);
          },
        };
      });

    const currentUser = input.userId && input.userRole
      ? {
          userId: input.userId,
          role: input.userRole,
          ...(input.userName ? { name: input.userName } : {}),
          ...(input.sessionType ? { sessionType: input.sessionType } : {}),
          sessionId: input.contextSessionId,
          ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
        }
      : undefined;

    const baseSystemPrompt = await buildSystemPrompt(
      input.config,
      this.options.security,
      toolsets,
      {
        instructionStore: this.store.instructions,
        storeScope: this.scope,
      },
      currentUser,
      skills,
      {
        bus: this.bus,
        agentId: this.scope.agentId,
        sessionId: input.contextSessionId,
      },
      input.customInstruction,
    );
    const systemPrompt = input.systemPromptOverride
      ? input.systemPromptOverride
      : input.extraSystemPrompt
        ? `${baseSystemPrompt}\n\n${input.extraSystemPrompt}`.trim()
        : baseSystemPrompt;
    const tracedStreamFn = createLangfuseTracedStreamFn(
      this.options.langfuse,
      // Idle timeout is innermost so it guards the raw provider stream (a
      // hung SSE that never emits a byte) directly; the attribution wrappers
      // only decorate headers and the langfuse wrapper only re-yields events,
      // so a stall throws up through both as a normal, bounded turn error.
      // Retry sits just outside idle-timeout: each pre-first-token attempt is
      // independently idle-guarded and carries the same attribution headers,
      // so a transient connect drop is re-issued transparently before the
      // caller ever sees an event. It never retries once a byte has streamed.
      withOpenRouterAttribution(
        withAmikoTwinAttribution(withStreamRetry(withStreamIdleTimeout(this.options.streamFn))),
      ),
      input.langfuseTurnContext ?? { currentTrace: undefined },
    );
    // Plugin model hooks wrap the traced call so a `model.before` rewrite is
    // what Langfuse records and what the provider receives.
    const streamFn = withModelHooks(tracedStreamFn, {
      bus: this.bus,
      agentId: this.scope.agentId,
      sessionId: input.contextSessionId,
    });

    const resolvedModel = resolveModel(input.config);
    // When the user didn't pick a thinking level but the model is a
    // thinking-capable / thinking-only one (per pi-ai's registry), default
    // to 'medium' rather than 'off'. Sending no thinking parameter to a
    // thinking-only endpoint (deepseek-v4-pro, o1, ...) makes it reject
    // requests whose history already contains reasoning_content. Explicit
    // 'off' is still respected — the user accepted that tradeoff.
    const configuredThinking = input.config.model.thinking;
    const thinkingLevel = configuredThinking ?? (resolvedModel.reasoning ? 'medium' : 'off');

    return new Agent({
      initialState: {
        systemPrompt,
        model: resolvedModel,
        tools: filteredTools,
        thinkingLevel,
      },
      sessionId: input.agentSessionId,
      streamFn,
      getApiKey: (provider) => this.resolveApiKey(provider),
      transformContext: (messages, signal) =>
        this.transformContext(
          input.contextSessionId,
          messages,
          signal,
          // Only the main session agent may persist compaction results back
          // into the session's live state. Internal side agents (compaction:
          // `<sid>:compaction`, introspection: `<sid>:introspection`) share
          // contextSessionId but must never mutate the main agent's state.
          input.agentSessionId === input.contextSessionId,
        ),
      transport: 'sse',
      ...(input.afterToolCall ? { afterToolCall: input.afterToolCall } : {}),
    });
  }

  private async refreshAgentConfiguration(
    session: RunnerSession,
    caller: TurnCaller = {
      ...(session.resolvedUserId ? { userId: session.resolvedUserId } : {}),
      ...(session.resolvedUserRole ? { role: session.resolvedUserRole } : {}),
      ...(session.resolvedUserName ? { name: session.resolvedUserName } : {}),
      ...(session.resolvedChannel ? { channel: session.resolvedChannel } : {}),
      ...(session.resolvedChannelUserId ? { channelUserId: session.resolvedChannelUserId } : {}),
    },
  ): Promise<void> {
    await this.options.security.load();
    const config = await this.options.security.readConfig();
    this.ensureProviderApiKey(config.model.provider);

    const isOwnerInteractive = session.spec.source.interactive && caller.role === 'owner';
    const approvalCallback = isOwnerInteractive
      ? this.makeApprovalCallback(session.spec.sessionId, session.approvalGate)
      : undefined;

    const refreshedAgent = await this.createConfiguredAgent({
      config,
      agentSessionId: session.spec.sessionId,
      contextSessionId: session.spec.sessionId,
      ...(approvalCallback ? { approvalCallback } : {}),
      onToolCall: this.makeToolCallCallback(session),
      ...(caller.role ? { userRole: caller.role } : {}),
      ...(caller.userId ? { userId: caller.userId } : {}),
      ...(caller.name ? { userName: caller.name } : {}),
      ...(caller.channel ? { channel: caller.channel } : {}),
      ...(caller.channelUserId ? { channelUserId: caller.channelUserId } : {}),
      ...(session.spec.source.type ? { sessionType: session.spec.source.type } : {}),
      sourceKind: session.spec.source.kind,
      ...(session.spec.customInstruction ? { customInstruction: session.spec.customInstruction } : {}),
      // Per-turn steering from the triggering message. Appended to the system
      // prompt for this turn only; rebuilt (and cleared) every turn.
      ...(session.currentTurnAdditionalInstruction?.trim()
        ? { extraSystemPrompt: session.currentTurnAdditionalInstruction.trim() }
        : {}),
    });
    session.agent.state.model = resolveModel(config);
    session.agent.state.tools = refreshedAgent.state.tools;
    replaceSystemHead(session.agent.state.messages, refreshedAgent.state.messages);
    session.agent.sessionId = session.spec.sessionId;
  }

  /**
   * Rebuild the real AgentMessage[] from DB entries for session resumption.
   * Produces the same message types the agent would have in memory if the
   * session had been running continuously, so compaction and LLM conversion
   * work identically to a live session.
   */
  private async buildResumptionMessages(
    sessionId: string,
    targetModel?: { provider: string; api: string; modelId: string; supportsImageInput?: boolean },
  ): Promise<AgentMessage[]> {
    const { compactionSummary, entries } =
      await this.store.messages.listSessionEntriesSinceLastCompaction(this.scope, sessionId);

    const session = this.sessions.get(sessionId);
    const isGroup = session?.spec.source.type === 'group';

    const messages: AgentMessage[] = [];

    // If there was a previous compaction, inject its summary as a context block.
    if (compactionSummary?.trim()) {
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: `Context compaction summary (runtime-generated, read-only context):\n\n${compactionSummary.trim()}` }],
        timestamp: Date.now(),
      });
    }

    // Track the last assistant message so tool_call entries can be appended to it.
    let lastAssistant: import('@earendil-works/pi-ai').AssistantMessage | null = null;

    // To prevent post-resume payload blowups (observed at 773K input
    // tokens on a session that had accumulated several image uploads),
    // inline images only for the *most recent* user-with-attachment
    // entry. Earlier entries are still preserved as text references so
    // the model knows the file existed and can call `attachment_fetch`,
    // but we don't re-encode every historical image as base64 on every
    // turn after resumption.
    let lastAttachmentEntryIndex = -1;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const e = entries[i];
      if (e?.role !== 'user') continue;
      const att = (e as { attachments?: unknown }).attachments;
      if (Array.isArray(att) && att.length > 0) {
        lastAttachmentEntryIndex = i;
        break;
      }
    }

    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
      const entry = entries[entryIndex]!;
      const ts = new Date(entry.ts).getTime() || Date.now();

      if (entry.role === 'system') continue;
      if (entry.role === 'error') continue;
      if (entry.introspection) continue;

      if (entry.role === 'user' && typeof entry.content === 'string') {
        lastAssistant = null;
        const userName = typeof entry.userName === 'string' ? entry.userName : undefined;
        if (isGroup && userName && session) {
          this.rememberGroupSender(session, userName);
        }
        const textContent = isGroup && userName
          ? `[${userName}] ${entry.content}`
          : entry.content;
        const rawAttachments = (entry as { attachments?: unknown }).attachments;
        const attachments = Array.isArray(rawAttachments)
          ? (rawAttachments as SessionAttachment[])
          : [];
        if (attachments.length === 0) {
          messages.push({ role: 'user', content: textContent, timestamp: ts });
          continue;
        }
        // Mirror the live postMessage path: rebuild the user message as
        // structured blocks so vision-capable models see the image inline,
        // and text-only models still get an `[attachment]` reference. Without
        // this, the first turn after a session is rehydrated from DB loses
        // every historical attachment — the model only sees the plain text,
        // and cannot tell that a file was ever attached.
        //
        // Inlining image bytes is only done for the *most recent* user
        // message with attachments. Older entries keep a text reference
        // pointing at the sandbox path / attachment id, so the model
        // still knows "an image existed here" but we don't re-encode
        // every historical PNG as base64 on every resumed turn. A real
        // session that uploaded 5 images previously could otherwise
        // ship ~5 MB of base64 ⇒ ~700 K tokens on a single LLM call.
        const isLatestAttachmentMessage = entryIndex === lastAttachmentEntryIndex;
        const attachmentBlocks = await prepareAttachmentContent(
          attachments,
          {
            ...(this.options.attachmentStore
              ? { attachmentStore: this.options.attachmentStore }
              : {}),
            ...(this.options.attachmentStorage
              ? { attachmentStorage: this.options.attachmentStorage }
              : {}),
          },
          {
            supportsImageInput:
              isLatestAttachmentMessage && (targetModel?.supportsImageInput ?? true),
            log: (m) => console.warn(`[agent-runner] ${m}`),
          },
        );
        const blocks: typeof attachmentBlocks = [];
        if (textContent.length > 0) blocks.push({ type: 'text', text: textContent });
        for (const b of attachmentBlocks) blocks.push(b);
        if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
        messages.push({ role: 'user', content: blocks, timestamp: ts });
        continue;
      }

      if (entry.role === 'assistant' && typeof entry.content === 'string') {
        const content: import('@earendil-works/pi-ai').AssistantMessage['content'] = [];
        const hasThinking = typeof entry.thinking === 'string' && entry.thinking.length > 0;
        if (hasThinking) {
          const thinkingBlock: { type: 'thinking'; thinking: string; thinkingSignature?: string } = {
            type: 'thinking',
            thinking: entry.thinking as string,
          };
          if (typeof entry.thinkingSignature === 'string' && entry.thinkingSignature) {
            thinkingBlock.thinkingSignature = entry.thinkingSignature;
          }
          content.push(thinkingBlock as import('@earendil-works/pi-ai').AssistantMessage['content'][number]);
        }
        if (entry.content) {
          content.push({ type: 'text', text: entry.content });
        }
        const provider = typeof entry.provider === 'string' ? entry.provider : 'anthropic';
        const model = typeof entry.model === 'string' ? entry.model : 'unknown';
        // The wire api isn't persisted. A turn generated by the active model
        // gets the active api so pi-ai treats it as same-model and replays its
        // thinking (signatures, DeepSeek reasoning_content); turns from other
        // models stay cross-model and pi-ai drops their thinking itself.
        const isActiveModel =
          !!targetModel && provider === targetModel.provider && model === targetModel.modelId;
        lastAssistant = {
          role: 'assistant',
          content,
          api: isActiveModel ? targetModel!.api : 'anthropic-messages',
          provider,
          model,
          usage: (entry.usage as import('@earendil-works/pi-ai').Usage) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: (typeof entry.stopReason === 'string' ? entry.stopReason : 'stop') as import('@earendil-works/pi-ai').StopReason,
          timestamp: ts,
        };
        messages.push(lastAssistant);
        continue;
      }

      if (entry.role === 'tool_call') {
        const toolCall: import('@earendil-works/pi-ai').ToolCall = {
          type: 'toolCall',
          id: typeof entry.toolCallId === 'string' ? entry.toolCallId : '',
          name: typeof entry.name === 'string' ? entry.name : 'unknown',
          arguments: (entry.args as import('@earendil-works/pi-ai').JsonObject) ?? {},
        };
        if (lastAssistant) {
          lastAssistant.content.push(toolCall);
          if (lastAssistant.stopReason !== 'toolUse') {
            lastAssistant.stopReason = 'toolUse';
          }
        } else {
          // Orphan tool_call without a preceding assistant message — create one.
          lastAssistant = {
            role: 'assistant',
            content: [toolCall],
            api: 'anthropic-messages',
            provider: 'anthropic',
            model: 'unknown',
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: 'toolUse',
            timestamp: ts,
          };
          messages.push(lastAssistant!);
        }
        continue;
      }

      if (entry.role === 'tool_result') {
        lastAssistant = null;
        let text = typeof entry.content === 'string' ? entry.content : JSON.stringify(entry.content ?? '');
        if (text.includes('requires approval') && text.includes('approval request has been created')) {
          text = `[This tool call previously required approval. The approval request has expired. `
            + `Do not retry this tool unless the user explicitly asks.]`;
        }
        messages.push({
          role: 'toolResult',
          toolCallId: typeof entry.toolCallId === 'string' ? entry.toolCallId : '',
          toolName: typeof entry.name === 'string' ? entry.name : 'unknown',
          content: [{ type: 'text', text }],
          isError: entry.isError === true,
          timestamp: ts,
        });
        continue;
      }
    }

    // Post-pass: ensure every toolResult has a matching toolCall in a
    // preceding assistant message.  Orphaned tool_results can appear when
    // a policy-based require_approval wrapper returned early before the
    // onToolCall callback was wired up.
    const knownToolCallIds = new Set<string>();
    for (const msg of messages) {
      if (msg.role === 'assistant') {
        for (const b of msg.content) {
          if (b.type === 'toolCall') knownToolCallIds.add((b as { id: string }).id);
        }
      }
    }
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!;
      if (msg.role !== 'toolResult') continue;
      const tr = msg as import('@earendil-works/pi-ai').ToolResultMessage;
      if (knownToolCallIds.has(tr.toolCallId)) continue;
      // Find or create a preceding assistant message to attach the synthetic toolCall.
      let target: import('@earendil-works/pi-ai').AssistantMessage | undefined;
      for (let j = i - 1; j >= 0; j--) {
        if (messages[j]!.role === 'assistant') {
          target = messages[j] as import('@earendil-works/pi-ai').AssistantMessage;
          break;
        }
      }
      const syntheticToolCall: import('@earendil-works/pi-ai').ToolCall = {
        type: 'toolCall',
        id: tr.toolCallId,
        name: tr.toolName,
        arguments: {},
      };
      if (target) {
        target.content.push(syntheticToolCall);
        if (target.stopReason !== 'toolUse') target.stopReason = 'toolUse';
      } else {
        const syntheticAssistant: import('@earendil-works/pi-ai').AssistantMessage = {
          role: 'assistant',
          content: [syntheticToolCall],
          api: 'anthropic-messages',
          provider: 'anthropic',
          model: 'unknown',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'toolUse',
          timestamp: tr.timestamp,
        };
        messages.splice(i, 0, syntheticAssistant);
        i++;
      }
      knownToolCallIds.add(tr.toolCallId);
    }

    // Mirror post-pass: synthesize a risk-graded error result for every tool
    // call an interrupted turn left unanswered (process died after the call was
    // persisted but before its result). Runs AFTER the orphaned-result pass above
    // so synthetic calls it created are answered too. Only ever adds a result, so
    // it cannot regress the request-path wire repairs. See `tool-call-recovery.ts`.
    const recovered = recoverInterruptedToolCalls(messages);

    this.logRuntime(
      `[${sessionId}] resumed with ${recovered.length} messages from DB`
      + (compactionSummary ? ' (with compaction summary)' : ''),
    );

    return recovered;
  }

  private async transformContext(
    sessionId: string,
    transcript: AgentMessage[],
    _signal?: AbortSignal,
    isMainSessionAgent = false,
  ): Promise<AgentMessage[]> {
    // The leading system message (prompt + tool declarations) is not part of
    // the conversation: everything below — resumption, compaction, the
    // provider wire-shape repairs — works on the conversation only, and the
    // system messages are re-attached unchanged on return.
    const { system: systemMessages, conversation: messages } = splitSystemMessages(transcript);
    const config = await this.options.security.readConfig();
    const sessionWorking =
      (await this.store.messages.getSessionWorkingMemory(this.scope, sessionId)) ?? '';

    const contextBlocks: AgentMessage[] = [];

    // Whenever the MAIN agent is about to build context but its live
    // `state.messages` holds at most the current turn, restore the full
    // history from DB so compaction and LLM conversion work identically to a
    // live session. This keys off the real invariant — an empty live context —
    // rather than the `session.resumed` flag, which is only ever true on the
    // first generation after a *cold* load and cleared immediately after. A
    // warm session that loses its in-memory history any other way (state reset,
    // an aborted/rebuilt turn) would otherwise never recover: `resumed` is
    // already false, the restore below is skipped, and the model silently gets
    // working-memory-only context with no conversation history (observed in
    // production — a turn one round after delivery had zero prior messages).
    // Gating on `messages.length <= 1` is self-limiting: after the first
    // generation seeds the live array, subsequent generations see length > 1
    // and skip the DB read, so this fires at most once per empty context.
    //
    // Gated to the MAIN agent (`isMainSessionAgent`). `session` resolves via
    // `contextSessionId`, which side agents (`<sid>:introspection`,
    // `<sid>:compaction`) share — without this guard a side agent whose own
    // short context has length <= 1 would reset the MAIN agent's live messages.
    const session = this.sessions.get(sessionId);
    let restoredMessages: AgentMessage[] = [];
    if (isMainSessionAgent && session && messages.length <= 1) {
      const resolved = resolveModel(config);
      const modelInputs = (resolved as { input?: string[] }).input;
      const supportsImageInput = Array.isArray(modelInputs)
        ? modelInputs.includes('image')
        : true;
      restoredMessages = await this.buildResumptionMessages(sessionId, {
        provider: config.model.provider,
        api: resolved.api,
        modelId: resolved.id,
        supportsImageInput,
      });
      session.resumed = false;

      // Seed the live agent state with the restored history so it PERSISTS
      // for subsequent generations. Without this the restore is one-shot:
      // it feeds only the first post-resume generation, then `state.messages`
      // (which pi-ai keeps appending to from empty) holds just the messages
      // accumulated since resume — so from the 2nd generation onward (e.g. a
      // tool-loop turn, or the next user message) the session loses ALL prior
      // context. Mutate in place to preserve the array reference pi-ai holds.
      // `restoredMessages` already ends with the current user turn (persisted
      // by postMessage before agent.prompt), matching pi-ai's single seeded
      // message, so this replaces rather than duplicates it.
      if (restoredMessages.length > 0) {
        replaceConversation(session.agent.state.messages, restoredMessages);
      }
    }

    if (sessionWorking.trim()) {
      contextBlocks.push({
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Session-local working memory (read-only context):\n\n${sessionWorking}`,
          },
        ],
        timestamp: Date.now(),
      });
    }

    // When we restored from DB, drop the in-memory `messages`: the current
    // turn's user input was persisted by `postMessage` before `agent.prompt`
    // was queued, so it's already at the tail of `restoredMessages`. Keeping
    // both lists would duplicate the latest user message (observed on the
    // first turn after channel-driven session resume — e.g. one "hi" arriving
    // as "hi\n\nhi" to the model).
    const allMessages = restoredMessages.length > 0
      ? restoredMessages
      : messages;

    // Defensive guard: never send a failed/aborted empty assistant placeholder
    // back to the provider. handleRunError already pops it from the live
    // transcript, but strip here too so resumed sessions and any other path
    // can't re-send one (providers 400 on empty content, stranding the session).
    const cleanedMessages = stripEmptyAssistantTurns(allMessages);

    // Rehydrate the most recent tool results from disk to a larger inline
    // preview: the just-produced outputs are what the model is actively
    // reasoning about, so keep them near-verbatim (older results stay at the
    // small production preview, full text always fetchable via tool_result_read).
    // `protectedIndices` exempts the expanded results from the truncation cap
    // below so the larger preview survives.
    const { messages: rehydratedMessages, protectedIndices } =
      await rehydrateRecentToolResults(this.options.workspace, cleanedMessages, {
        ...(this.options.toolResultStore ? { store: this.options.toolResultStore } : {}),
        agentId: this.scope.agentId,
      });

    // Truncate oversized tool results before compaction so that a single
    // huge tool response cannot blow past the entire context window.
    const model = resolveModel(config);
    const truncatedMessages = truncateToolResults(rehydratedMessages, model.contextWindow, protectedIndices);

    // Opt-in rolling context window (default-off). When enabled, cap the
    // per-turn context handed to the model to the last N messages (tool-pair
    // safe). This is REQUEST-ONLY: `windowedMessages` feeds this generation
    // only and is never written back into live `state.messages`, so with the
    // flag absent the behaviour below is byte-identical to today (same
    // reference flows through). Older turns stay fetchable via
    // `fetch_full_history`.
    const rolling = config.context?.rolling_window_enabled === true;
    const windowedMessages = rolling
      ? applyRollingWindow(truncatedMessages, config.context?.rolling_window_messages ?? 40)
      : truncatedMessages;

    // When the rolling window is active it already bounds the per-turn context,
    // so we must NOT run compaction on the truncated view: compaction can
    // compute AND PERSIST a summary derived from only the last-N messages,
    // corrupting the stored summary with a partial history. Skip it entirely
    // and send the windowed messages directly. Older turns stay fetchable via
    // `fetch_full_history`. With the flag off this branch is not taken and the
    // compaction path below is byte-identical to before.
    let finalMessages: AgentMessage[];
    // Whether an actual compaction was accepted this turn (drives the live-state
    // write-back below). The rolling window is request-only and never compacts.
    let compactionAccepted = false;
    if (rolling) {
      finalMessages = [...contextBlocks, ...windowedMessages];
    } else {
      // Only offer LLM compaction when we have a dedicated API key.
      // When streamFn is provided (tests, proxied setups), the shared stream
      // should not be consumed by an internal compaction turn.
      const canRunLlmCompaction =
        !this.options.streamFn && Boolean(this.resolveApiKey(config.model.provider));

      // System prompt + tool catalog also live in every request payload.
      // Surface them to compaction so its budget check sees the real wire
      // size, not just the messages portion. Read from the active session's
      // agent state when available — that's the same `systemPrompt` /
      // `tools` snapshot the LLM call will use.
      const agentState = this.sessions.get(sessionId)?.agent.state;
      const overheadTokens = estimateFixedOverheadTokens({
        systemPrompt: agentState?.systemPrompt,
        tools: agentState?.tools,
      });

      const compaction = await compactContextIfNeeded(sessionId, config, contextBlocks, windowedMessages, {
        store: this.store,
        scope: this.scope,
        options: {
          contextCompactionMaxTokens: this.options.contextCompactionMaxTokens,
          contextCompactionRecentMessageCount: this.options.contextCompactionRecentMessageCount,
          contextCompactionSummaryMaxChars: this.options.contextCompactionSummaryMaxChars,
          contextCompactionKeepRecentTokens: this.options.contextCompactionKeepRecentTokens,
          contextCompactionSummaryTimeoutMs: this.options.contextCompactionSummaryTimeoutMs,
          fixedOverheadTokens: overheadTokens,
        },
        createCompactionAgent: canRunLlmCompaction
          ? (sid) => this.createCompactionAgent(sid, config)
          : undefined,
        logRuntime: (msg) => this.logRuntime(msg),
      });
      finalMessages = compaction.messages;
      compactionAccepted = compaction.didCompact;
    }

    // Persist a compaction back into the session's live state. The hook's
    // return value only feeds THIS request — without a write-back the
    // (uncompacted, still-growing) state re-triggers the whole compaction
    // machinery, including the extra LLM summary call and a new
    // context_compaction marker event, on EVERY subsequent generation
    // (observed in production: 71 markers in one hour for one session).
    // Writing the compacted core back makes the session drop under budget
    // again, so the next genuine compaction is far away.
    //
    // Details:
    // - Only the main session agent may do this (side agents share
    //   contextSessionId but must not mutate the main state).
    // - Exclude the per-generation contextBlocks (working memory): they are
    //   freshly prepended on every generation and would otherwise stack up.
    // - Mutate in place to preserve the array reference pi-ai holds, so the
    //   in-flight generation's appends land on the compacted list.
    // The rolling window is request-only: when it is active we never persist
    // the truncated view back into live state (that would drop older turns
    // the agent can still pull via `fetch_full_history`). With the flag off
    // this guard is a no-op and the write-back path is unchanged.
    if (isMainSessionAgent && compactionAccepted && !rolling) {
      const liveState = this.sessions.get(sessionId)?.agent.state.messages;
      if (liveState) {
        replaceConversation(liveState, finalMessages.slice(contextBlocks.length));
      }
    }

    // Wire-shape guard for the anthropic-messages endpoints (MiniMax's
    // `/anthropic`), which 400 with `invalid params (2013)` on orphaned
    // tool-call/result blocks, split parallel-result runs, or consecutive
    // same-role turns — any of which, once baked into a long-lived session,
    // wedges every following turn. Composes pairing → alternation →
    // interleave-hoist → alternation (see repairToolCallStructure for why the
    // hoist is bracketed by alternation). Applied AFTER the live-state
    // write-back, so this only reshapes the request payload, never persisted
    // history — a session that already baked a bad shape in auto-unwedges on its
    // next turn with no DB surgery.
    finalMessages = repairToolCallStructure(finalMessages);

    // Bound the inlined image payload for vision-capable models. A single
    // `attachment_fetch`/`doc_read` image is 3-5 MB of base64, and several in
    // the active window stack into a body the upstream rejects with `413
    // Payload Too Large` (amiko/DeepSeek-Flash surfaces this to us as a `500
    // Internal server error` → the user sees "model temporarily unavailable").
    // pi-ai's own image downgrade (transformMessages) only helps text-only models and
    // `truncateToolResults` only measures text blocks, so image blocks from the
    // tool-result route escape both — this keeps the most-recent image(s) and
    // downgrades older ones to a re-fetchable reference. Request-only, like the
    // guards above. Env override for the ceiling; 0 disables.
    const imagePayloadCap = Number.parseInt(
      process.env.OPENHERMIT_MAX_IMAGE_PAYLOAD_BYTES ?? '',
      10,
    );
    finalMessages = capImagePayloadBytes(
      finalMessages,
      Number.isFinite(imagePayloadCap) ? imagePayloadCap : undefined,
    );

    // Per-turn time / group sender, kept out of the system prompt so the
    // prompt-cache prefix (system prompt + history) stays byte-stable across
    // turns. Request-only like the guards above; main agent only (side agents
    // share contextSessionId but aren't answering the user's turn).
    const turnContext = isMainSessionAgent ? session?.currentTurnContext : undefined;
    if (turnContext) {
      finalMessages = attachTurnContextNote(finalMessages, formatTurnContextNote(turnContext));
    }

    if (AgentRunner.DEBUG) {
      const budget = getContextCompactionMaxTokens(config, {
        contextCompactionMaxTokens: this.options.contextCompactionMaxTokens,
      });
      const totalTokens = estimateAgentMessagesTokens(finalMessages);
      const contextTokens = estimateAgentMessagesTokens(contextBlocks);
      const messageTokens = estimateAgentMessagesTokens(messages);
      const pct = ((totalTokens / model.contextWindow) * 100).toFixed(1);

      const roleCounts = finalMessages.reduce<Record<string, number>>((acc, m) => {
        acc[m.role] = (acc[m.role] ?? 0) + 1;
        return acc;
      }, {});

      this.logDebug(
        `[${sessionId}] model: ${config.model.provider}/${config.model.model} | `
        + `context: ${totalTokens.toLocaleString()}/${model.contextWindow.toLocaleString()} tokens (${pct}%) | `
        + `budget: ${budget.toLocaleString()} | ctx blocks: ${contextTokens.toLocaleString()} | msgs: ${messageTokens.toLocaleString()} | `
        + `final: ${finalMessages.length} (${Object.entries(roleCounts).map(([r, c]) => `${r}:${c}`).join(' ')})`,
      );
    }

    return [...systemMessages, ...finalMessages];
  }

  private async createCompactionAgent(sessionId: string, config: AgentConfig): Promise<Agent> {
    const langfuseTurnContext: LangfuseTurnContext | undefined = this.options.langfuse
      ? {
          currentTrace: this.options.langfuse.trace({
            name: 'openhermit.compaction',
            sessionId,
          }),
        }
      : undefined;

    // v4: the compaction trace carries no later trace-level output and the
    // summary agent is transient with no natural close hook. End the root span
    // now so the trace is exported under the OpenTelemetry SDK (which only emits
    // a span once it ends); child generations created during the summary turn
    // still attach to this trace via the retained span context.
    langfuseTurnContext?.currentTrace?.end?.();

    return this.createConfiguredAgent({
      config,
      agentSessionId: `${sessionId}:compaction`,
      contextSessionId: sessionId,
      // Dedicated summarizer prompt — REPLACES the persona so this internal
      // turn can't drift into answering the user or calling tools. The section
      // template and progressive instructions live in the user message
      // (runCompactionSummaryTurn); these are the hard, always-on rules.
      systemPromptOverride: [
        'You are a context-summarization assistant embedded in an agent runtime.',
        'Your ONLY job is to compress the conversation you are given into a structured',
        'summary so the agent can continue seamlessly. You are NOT the agent, and this',
        'is NOT a user-facing reply.',
        '',
        'Hard rules:',
        '- Do NOT continue the conversation, answer the user, or perform the task.',
        '- Do NOT call any tool.',
        '- Do NOT mention the summarization or compaction process itself.',
        '- Adapt to the conversation: it may be a task, but it may equally be a casual,',
        '  social, or open-ended chat — capture what actually matters for continuing it',
        '  (who the people are, relationships, tone, personal facts and preferences),',
        '  not just task state.',
        '- Preserve VERBATIM any detail that must stay exact: names, dates, exact quotes,',
        '  and identifiers — file paths, symbols, commands, error strings, IDs, URLs,',
        '  phone numbers, and numeric values. Never paraphrase these.',
        '- Output a SINGLE JSON object with one key, "compactionSummary", whose value is',
        '  the Markdown summary. Output nothing else, and do NOT wrap it in markdown fences.',
      ].join('\n'),
      tools: [],
      ...(langfuseTurnContext ? { langfuseTurnContext } : {}),
    });
  }

  private resolveWebProvider(config: AgentConfig): WebProvider | undefined {
    const providerName = config.web?.provider ?? 'defuddle';

    if (providerName === 'defuddle') {
      return createWebProvider('defuddle');
    }

    const apiKey = this.resolveApiKey(providerName);
    if (providerName === 'keenable') {
      // Keenable works without a key (keyless public endpoints).
      return createWebProvider('keenable', apiKey);
    }
    if (!apiKey) {
      this.logRuntime(`web provider "${providerName}" skipped: no API key found`);
      return undefined;
    }

    return createWebProvider(providerName, apiKey);
  }

  private resolveApiKey(provider: string): string | undefined {
    const candidates = createProviderSecretCandidates(provider);

    for (const candidate of candidates) {
      try {
        return this.options.security.resolveSecrets([candidate])[candidate];
      } catch {
        const envValue = process.env[candidate];

        if (envValue) {
          return envValue;
        }
      }
    }

    return undefined;
  }

  private ensureProviderApiKey(provider: string): void {
    const apiKey = this.resolveApiKey(provider);

    if (apiKey) {
      return;
    }

    throw new ValidationError(
      formatMissingApiKeyMessage(
        provider,
        `agent ${this.scope.agentId} secrets`,
      ),
    );
  }

  private handleAgentEvent(session: RunnerSession, event: AgentEvent): void {
    // Any agent activity means the turn is alive — push the watchdog deadline
    // out. No-op between turns (timer undefined), so a late event from an
    // already-settled turn can't resurrect the timer.
    this.bumpTurnWatchdog(session);
    switch (event.type) {
      case 'agent_start': {
        const ts = new Date().toISOString();
        // A context-overflow retry continues the same external turn: its
        // start was already published for the first attempt.
        if (session.contextOverflowRetryInFlight) break;
        void this.events.publish({
          type: 'agent_start',
          sessionId: session.spec.sessionId,
          ...(session.currentTurnCorrelationId ? { correlationId: session.currentTurnCorrelationId } : {}),
        });
        void this.queueSideEffect(session, async () => {
          await this.store.messages.appendLogEntry(this.scope,session.spec.sessionId, {
            ts,
            role: 'system',
            type: 'agent_start',
          });
        });
        break;
      }

      case 'message_update': {
        if (event.assistantMessageEvent.type === 'thinking_delta') {
          void this.events.publish({
            type: 'thinking_delta',
            sessionId: session.spec.sessionId,
            text: event.assistantMessageEvent.delta,
            ...(session.currentTurnCorrelationId ? { correlationId: session.currentTurnCorrelationId } : {}),
          });
        }

        if (event.assistantMessageEvent.type === 'thinking_end') {
          void this.events.publish({
            type: 'thinking_final',
            sessionId: session.spec.sessionId,
            text: event.assistantMessageEvent.content,
            ...(session.currentTurnCorrelationId ? { correlationId: session.currentTurnCorrelationId } : {}),
          });
        }

        // Live-stream strips mirror the final extractAssistantText pass so
        // reasoning tags never flash (or stick, on clients that prefer deltas).
        const isGroupStream = session.spec.source.type === 'group';
        if (event.assistantMessageEvent.type === 'text_start') {
          session.reasoningTagStream = newReasoningTagStream(session.reasoningCarryTagName);
          if (isGroupStream) {
            session.speakerTagStream = newSpeakerTagStream();
          }
        }

        if (event.assistantMessageEvent.type === 'text_delta') {
          const rawDelta = event.assistantMessageEvent.delta;
          // In case the provider skipped text_start.
          session.reasoningTagStream ??= newReasoningTagStream(session.reasoningCarryTagName);
          let outText = pushReasoningTagDelta(session.reasoningTagStream, rawDelta);
          if (isGroupStream) {
            session.speakerTagStream ??= newSpeakerTagStream();
            outText = pushSpeakerTagDelta(session.speakerTagStream, outText, session.groupSenderNames ?? []);
          }
          if (outText.length > 0) {
            void this.events.publish({
              type: 'text_delta',
              sessionId: session.spec.sessionId,
              text: outText,
              ...(session.currentTurnCorrelationId ? { correlationId: session.currentTurnCorrelationId } : {}),
            });
          }
        }

        if (event.assistantMessageEvent.type === 'text_end') {
          let tail = '';
          if (session.reasoningTagStream) {
            session.reasoningCarryTagName = reasoningStreamUnclosedTag(session.reasoningTagStream);
            tail += flushReasoningTagStream(session.reasoningTagStream);
            session.reasoningTagStream = undefined;
          }
          if (session.speakerTagStream) {
            // Feed any reasoning flush into the speaker-tag guard first.
            if (tail.length > 0) {
              tail = pushSpeakerTagDelta(session.speakerTagStream, tail, session.groupSenderNames ?? []);
            }
            tail += flushSpeakerTagStream(session.speakerTagStream, session.groupSenderNames ?? []);
            session.speakerTagStream = undefined;
          }
          if (tail.length > 0) {
            void this.events.publish({
              type: 'text_delta',
              sessionId: session.spec.sessionId,
              text: tail,
              ...(session.currentTurnCorrelationId ? { correlationId: session.currentTurnCorrelationId } : {}),
            });
          }
        }

        if (event.assistantMessageEvent.type === 'error') {
          // Channels forward the error message to the end user verbatim —
          // publish a classified, language-matched notice, never provider
          // internals (raw text is logged/persisted on the message_end path).
          const rawStreamError =
            event.assistantMessageEvent.error.errorMessage ?? 'Model stream failed.';
          void this.events.publish({
            type: 'error',
            sessionId: session.spec.sessionId,
            message: buildUserFacingModelError(rawStreamError, session.currentTurnUserText),
            // Lets consumers soften transient failures (e.g. `unavailable`)
            // into a recovering state instead of a hard error bubble.
            kind: classifyModelError(rawStreamError),
          });
        }
        break;
      }

      case 'message_end': {
        // Backstop in case the provider emitted no text_end.
        {
          let tail = '';
          if (session.reasoningTagStream) {
            session.reasoningCarryTagName = reasoningStreamUnclosedTag(session.reasoningTagStream);
            tail += flushReasoningTagStream(session.reasoningTagStream);
            session.reasoningTagStream = undefined;
          }
          if (session.speakerTagStream) {
            if (tail.length > 0) {
              tail = pushSpeakerTagDelta(session.speakerTagStream, tail, session.groupSenderNames ?? []);
            }
            tail += flushSpeakerTagStream(session.speakerTagStream, session.groupSenderNames ?? []);
            session.speakerTagStream = undefined;
          }
          if (tail.length > 0) {
            void this.events.publish({
              type: 'text_delta',
              sessionId: session.spec.sessionId,
              text: tail,
              ...(session.currentTurnCorrelationId ? { correlationId: session.currentTurnCorrelationId } : {}),
            });
          }
        }

        if (!isAssistantMessage(event.message)) {
          break;
        }

        const assistantText = extractAssistantText(event.message);
        const thinkingText = extractThinkingText(event.message);
        const thinkingSignature = extractThinkingSignature(event.message);
        const assistantMessage = event.message;

        // Snapshot the turn's roster + sender names synchronously: cleanGroupText
        // is also called from a queued side effect on the error path, by which
        // time a later turn could have overwritten the live session fields.
        const turnRoster = session.turnGroupParticipants ?? [];
        const turnSenderNames = new Set(session.groupSenderNames ?? []);
        // Used by both the normal and error paths so stored text matches the stream.
        const cleanGroupText = (text: string): string =>
          session.spec.source.type === 'group'
            ? transcodeGroupMentions(
                stripLeadingSpeakerTag(text, turnSenderNames),
                turnRoster,
              )
            : text;

        // Handle error responses from the model provider.
        if (assistantMessage.stopReason === 'error') {
          const errorMsg = assistantMessage.errorMessage ?? 'Model returned an error.';

          // A0 salvage: a torn-down stream that had *already* produced
          // meaningful text means the answer was streamed to the user
          // (text_delta went out live). Finish the turn as a truncated-but-
          // successful completion — emit the text via agent_end's text_final
          // and persist it — instead of surfacing a scary error bubble for
          // content the user already saw. Only connection-drop signatures
          // qualify (isStreamCutError), never a semantic model failure.
          if (isStreamCutError(errorMsg) && !!assistantText && hasMeaningfulAssistantText(assistantText)) {
            const cleanedText = cleanGroupText(assistantText);
            this.logRuntime(
              `salvaged truncated turn in ${session.spec.sessionId} after stream cut: ${errorMsg}`,
            );
            session.latestAssistantText = cleanedText;
            session.messageCount += 1;
            session.lastMessagePreview = cleanedText;
            const salvageTs = new Date().toISOString();
            session.updatedAt = salvageTs;
            void this.queueSideEffect(session, () => this.persistSessionIndex(session));

            if (assistantMessage.usage) {
              const u = assistantMessage.usage;
              if (u.input) agentTokensTotal.inc({ agent_id: this.scope.agentId, direction: 'in' }, u.input);
              if (u.output) agentTokensTotal.inc({ agent_id: this.scope.agentId, direction: 'out' }, u.output);
              if (u.cacheRead) agentTokensTotal.inc({ agent_id: this.scope.agentId, direction: 'cache_read' }, u.cacheRead);
              if (u.cacheWrite) agentTokensTotal.inc({ agent_id: this.scope.agentId, direction: 'cache_write' }, u.cacheWrite);
            }

            void this.queueSideEffect(session, async () => {
              await this.store.messages.appendLogEntry(this.scope, session.spec.sessionId, {
                ts: salvageTs,
                role: 'assistant',
                content: cleanedText,
                ...(thinkingText ? { thinking: thinkingText } : {}),
                ...(thinkingSignature ? { thinkingSignature } : {}),
                provider: assistantMessage.provider,
                model: assistantMessage.model,
                usage: assistantMessage.usage,
                // Persist as a completed answer (the user received it); keep the
                // underlying cut cause in metadata for diagnostics.
                stopReason: 'stop',
                metadata: { salvagedStreamError: errorMsg },
              });
            });
            break;
          }

          const errorKind = classifyModelError(errorMsg);

          // Context-overflow recovery: the turn was rejected because the prompt
          // exceeded the model's context window. While a per-turn retry budget
          // remains, suppress the user-facing error and flag a deterministic
          // shrink-and-retry (driven in `run`) instead of surfacing a dead-end
          // "conversation too long" bubble. Once the budget is spent, fall
          // through to the normal error path below so the failure still shows.
          // An aborted attempt (user interrupt, watchdog, tool-failure cap) is
          // never retried, even if the provider ignored the cancellation and
          // still answered with an overflow: continue() would mint a fresh
          // abort signal and silently discard the abort.
          if (
            errorKind === 'context_too_long'
            && session.contextOverflowRetriesRemaining > 0
            && !session.agent.signal?.aborted
          ) {
            session.contextOverflowRetriesRemaining -= 1;
            session.pendingContextOverflowRetry = true;
            this.logRuntime(
              `context overflow in ${session.spec.sessionId}: suppressing error for shrink-and-retry ` +
                `(${session.contextOverflowRetriesRemaining} retries left): ${errorMsg}`,
            );
            break;
          }

          // Record the failure synchronously (not via a side-effect) so it is
          // visible the moment the turn's queue settles — runScheduledJob reads
          // it right after waitForSessionIdle to decide success vs. failed run.
          session.lastTurnModelError = { kind: errorKind, message: errorMsg };
          const ts = new Date().toISOString();
          session.updatedAt = ts;
          void this.queueSideEffect(session, () => this.persistSessionIndex(session));

          agentErrorsTotal.inc({ agent_id: this.scope.agentId, source: 'model' });

          this.logRuntime(`model error in ${session.spec.sessionId}: ${errorMsg}`);

          // User-facing notice goes out classified + in the user's language;
          // the raw provider error stays in logRuntime above and in the
          // persisted entry's errorMessage below for diagnostics.
          void this.events.publish({
            type: 'error',
            sessionId: session.spec.sessionId,
            message: buildUserFacingModelError(errorMsg, session.currentTurnUserText),
            // Reuse the classification computed for lastTurnModelError above so
            // consumers can distinguish transient from terminal failures.
            kind: errorKind,
          });

          void this.queueSideEffect(session, async () => {
            await this.store.messages.appendLogEntry(this.scope, session.spec.sessionId, {
              ts,
              role: 'assistant',
              content: cleanGroupText(assistantText ?? ''),
              ...(thinkingText ? { thinking: thinkingText } : {}),
              ...(thinkingSignature ? { thinkingSignature } : {}),
              provider: assistantMessage.provider,
              model: assistantMessage.model,
              usage: assistantMessage.usage,
              stopReason: 'error',
              errorMessage: errorMsg,
            });
            // Also persist a role:'error' entry so the failure lands in an
            // `event_type = 'error'` row. fleetStats.errors24h counts those
            // rows (agent-store.ts); a model error that only wrote the
            // assistant/stopReason='error' row above was invisible to
            // fleet-level alerting, so these wedges (e.g. MiniMax 2013) only
            // surfaced via user complaints. Mirrors the run-error path's
            // role:'error' append. The raw provider error stays in the
            // assistant row's errorMessage + logRuntime for diagnostics; the
            // persisted `message` here is the classified, language-matched
            // notice so history replay (listMessagesSinceEvent) never shows a
            // raw provider string. Reconstruction skips role:'error'
            // (agent-runner.ts ~3249), so this never re-enters the model window.
            await this.store.messages.appendLogEntry(this.scope, session.spec.sessionId, {
              ts,
              role: 'error',
              message: buildUserFacingModelError(errorMsg, session.currentTurnUserText),
            });
          });
          break;
        }

        const hasText = assistantText && hasMeaningfulAssistantText(assistantText);
        const hasThinking = thinkingText && thinkingText.length > 0;
        const toolCallCount = assistantMessage.content.filter((c) => c.type === 'toolCall').length;

        // When model outputs only thinking with no text (e.g. DeepSeek R1 final answer),
        // promote thinking to assistant text if this is the final message (not a tool call).
        // `stopReason === 'toolUse'` with zero actual tool_use blocks (observed on
        // moonshotai/kimi-k2.6 via OpenRouter) is treated as final-thinking-only — pi-ai's
        // agent loop won't dispatch anything (no toolCall blocks), so without this rescue
        // the turn would persist with empty content and the channel adapter would never see
        // a text_final event, producing a phantom "interrupted reply".
        const isFinalThinkingOnly =
          !hasText
          && hasThinking
          && (assistantMessage.stopReason !== 'toolUse' || toolCallCount === 0);
        const effectiveText = isFinalThinkingOnly ? thinkingText : (assistantText || '');
        const effectiveThinking = isFinalThinkingOnly ? undefined : (hasThinking ? thinkingText : undefined);

        if (!hasText && !hasThinking) {
          break;
        }

        const cleanedText = cleanGroupText(effectiveText);

        if (isFinalThinkingOnly) {
          // Mentions are attached only to the authoritative agent_end text_final
          // (below), so this intermediate emit never double-notifies.
          void this.events.publish({
            type: 'text_final',
            sessionId: session.spec.sessionId,
            text: cleanedText,
            ...(session.currentTurnCorrelationId ? { correlationId: session.currentTurnCorrelationId } : {}),
          });
        }

        session.latestAssistantText = cleanedText;
        session.messageCount += 1;
        session.lastMessagePreview = cleanedText;
        const ts = new Date().toISOString();
        session.updatedAt = ts;
        void this.queueSideEffect(session, () => this.persistSessionIndex(session));

        if (assistantMessage.usage) {
          const u = assistantMessage.usage;
          if (u.input) agentTokensTotal.inc({ agent_id: this.scope.agentId, direction: 'in' }, u.input);
          if (u.output) agentTokensTotal.inc({ agent_id: this.scope.agentId, direction: 'out' }, u.output);
          if (u.cacheRead) agentTokensTotal.inc({ agent_id: this.scope.agentId, direction: 'cache_read' }, u.cacheRead);
          if (u.cacheWrite) agentTokensTotal.inc({ agent_id: this.scope.agentId, direction: 'cache_write' }, u.cacheWrite);
        }

        void this.queueSideEffect(session, async () => {
          await this.store.messages.appendLogEntry(this.scope, session.spec.sessionId, {
            ts,
            role: 'assistant',
            content: cleanedText,
            ...(effectiveThinking ? { thinking: effectiveThinking } : {}),
            ...(effectiveThinking && thinkingSignature ? { thinkingSignature } : {}),
            provider: assistantMessage.provider,
            model: assistantMessage.model,
            usage: assistantMessage.usage,
            stopReason: assistantMessage.stopReason,
          });
        });
        break;
      }

      case 'tool_execution_start': {
        session.pendingToolCallArgs.set(event.toolCallId, event.args);
        break;
      }

      case 'tool_execution_end': {
        // A call still pending here never reached `afterToolCall`: the SDK
        // failed it immediately (unknown tool, invalid args, `beforeToolCall`
        // block, truncated message). Count it so a loop of identical failing
        // calls still trips the loop and failure guards.
        if (session.pendingToolCallArgs.has(event.toolCallId)) {
          const args = session.pendingToolCallArgs.get(event.toolCallId);
          session.pendingToolCallArgs.delete(event.toolCallId);
          this.applyToolResultGuards(session, event.toolName, args, event.isError);
        }
        const ts = new Date().toISOString();
        const resultText = extractToolResultText(event.result);
        const resultDetails = extractToolResultDetails(event.result);

        // For large tool results, build an inline head+tail preview so we
        // don't bloat events or context.  The full output is persisted to
        // workspace/.openhermit/tool_results/<id>.json in the side-effect.
        // Skill-file reads opt out: SKILL.md is required reading and the
        // head+tail preview would corrupt resumed sessions (DB-restored
        // history would only ever see the truncated middle marker).
        //
        // The classification is owned by the runner: only `file_read`
        // returning a path under `<agentHome>/.openhermit/skills/`
        // qualifies, and the determination is made here rather than
        // trusting a flag from the tool's return value.
        const isSkillRead = isSkillReadResult(
          event.toolName,
          resultDetails,
          this.execBackendManager?.getDefault().agentHome,
        );
        const truncation = resultText && !isSkillRead
          ? buildToolResultPreview(event.toolCallId, resultText)
          : null;
        const publishText = truncation ? truncation.preview : resultText;

        void this.events.publish({
          type: 'tool_result',
          sessionId: session.spec.sessionId,
          tool: event.toolName,
          toolCallId: event.toolCallId,
          isError: event.isError,
          ...(publishText ? { text: publishText } : {}),
          ...(resultDetails !== undefined ? { details: resultDetails } : {}),
          ...(session.currentTurnCorrelationId ? { correlationId: session.currentTurnCorrelationId } : {}),
        });

        void this.queueSideEffect(session, async () => {
          if (truncation && resultText) {
            await persistToolResult(this.options.workspace, event.toolCallId, resultText, {
              ...(this.options.toolResultStore ? { store: this.options.toolResultStore } : {}),
              agentId: this.scope.agentId,
            });
          }
          await this.store.messages.appendLogEntry(this.scope, session.spec.sessionId, {
            ts,
            role: 'tool_result',
            name: event.toolName,
            toolCallId: event.toolCallId,
            isError: event.isError,
            content: truncation ? truncation.preview : serializeDetails(event.result),
          });
        });
        break;
      }

      case 'agent_end': {
        // The attempt that just ended overflowed and a shrink-and-retry is
        // pending (driven in `run`): keep the external turn open — no idle
        // flip, no completed-turn count, no agent_end publish, and keep the
        // correlation id for the retry's final reply. The final attempt's
        // agent_end (or handleRunError) closes the turn.
        if (session.pendingContextOverflowRetry) break;
        const ts = new Date().toISOString();
        let finalText = session.latestAssistantText;
        // Capture the roster synchronously: the emit below runs in a detached,
        // un-awaited async IIFE, so the next queued turn could overwrite
        // session.turnGroupParticipants before extractMentionRefs runs.
        const turnRoster = session.turnGroupParticipants ?? [];
        const lastUserMessageText = session.lastUserMessageText;
        session.completedTurnCount += 1;
        session.updatedAt = ts;
        session.status = 'idle';
        agentTurnsTotal.inc({ agent_id: this.scope.agentId });
        if (session.turnStartMs) {
          agentTurnDuration.observe(
            { agent_id: this.scope.agentId },
            (Date.now() - session.turnStartMs) / 1000,
          );
          delete session.turnStartMs;
        }
        // Queue rather than fire-and-forget so teardown's
        // `await session.sideEffects` waits for this row to be written
        // before flipping status to 'inactive'.
        void this.queueSideEffect(session, () => this.persistSessionIndex(session));
        this.scheduleIdleSummary(session);
        void this.queueBackgroundTask(session, async () => {
          const config = await this.options.security.readConfig();

          const turnsSinceLast = await this.store.messages.getTurnsSinceLastIntrospection(
            this.scope,
            session.spec.sessionId,
          );
          if (turnsSinceLast >= this.getCheckpointTurnInterval(config)) {
            await this.runSessionCheckpoint(session, 'turn_limit');
          }

        });

        const turnCorrelationId = session.currentTurnCorrelationId;
        delete session.currentTurnCorrelationId;
        void (async () => {
          // For channel-bound sessions, run the channel.message.out@v1
          // transform so plugins can scrub/rewrite outbound text (e.g.
          // PII unmasking, brand-voice enforcement) before adapters
          // receive it.
          if (
            finalText
            && session.spec.source.kind === 'channel'
            && session.spec.source.platform
          ) {
            const out = await this.bus.transform('channel.message.out@v1', {
              agentId: this.scope.agentId,
              sessionId: session.spec.sessionId,
              channel: session.spec.source.platform,
              direction: 'out',
              text: finalText,
            });
            finalText = out.text;
          }

          if (finalText) {
            const finalMentions =
              session.spec.source.type === 'group'
                ? extractMentionRefs(finalText, turnRoster)
                : [];
            await this.events.publish({
              type: 'text_final',
              sessionId: session.spec.sessionId,
              text: finalText,
              ...(finalMentions.length ? { mentions: finalMentions } : {}),
              ...(turnCorrelationId !== undefined ? { correlationId: turnCorrelationId } : {}),
            });
          }

          await this.events.publish({
            type: 'agent_end',
            sessionId: session.spec.sessionId,
          });
        })();

        if (this.options.langfuse && session.langfuseTurnContext) {
          void endTurnTrace(this.options.langfuse, session.langfuseTurnContext, {
            ...(finalText ? { text: finalText } : {}),
          });
        }

        session.latestAssistantText = undefined;
        void this.queueSideEffect(session, async () => {
          await this.store.messages.appendLogEntry(this.scope,session.spec.sessionId, {
            ts,
            role: 'system',
            type: 'agent_end',
          });
        });
        break;
      }

      default:
        break;
    }
  }

  private async handleRunError(
    session: RunnerSession,
    error: unknown,
  ): Promise<void> {
    const message = getErrorMessage(error);
    const ts = new Date().toISOString();
    this.clearIdleSummaryTimer(session);
    session.updatedAt = ts;
    session.status = 'idle';

    // A mid-stream failure (credit depletion, transient 5xx, …) leaves
    // pi-agent-core's empty "error" assistant placeholder at the tail of the
    // live transcript. Drop it so the next turn retries from clean history —
    // otherwise the cached session keeps re-sending an empty assistant turn,
    // which providers reject, and the session stays stuck even after the
    // underlying cause is resolved (new sessions work, this one never does).
    const stateMessages = session.agent.state.messages;
    while (
      stateMessages.length > 0 &&
      isEmptyAssistantTurn(stateMessages[stateMessages.length - 1]!)
    ) {
      stateMessages.pop();
    }

    agentErrorsTotal.inc({ agent_id: this.scope.agentId, source: 'runtime' });
    if (session.turnStartMs) {
      agentTurnDuration.observe(
        { agent_id: this.scope.agentId },
        (Date.now() - session.turnStartMs) / 1000,
      );
      delete session.turnStartMs;
    }
    await this.persistSessionIndex(session);

    if (this.options.langfuse && session.langfuseTurnContext) {
      void endTurnTrace(this.options.langfuse, session.langfuseTurnContext, {
        error: message,
      });
    }

    try {
      // Same contract as the model-error paths: users get a classified,
      // language-matched notice; the raw message stays in the persisted
      // role:'error' entry below and in the langfuse trace above.
      await this.events.publish({
        type: 'error',
        sessionId: session.spec.sessionId,
        message: buildUserFacingModelError(message, session.currentTurnUserText),
        // Same `kind` contract as the stream/model error paths, so consumers
        // can render e.g. a missing-key failure as an auth problem.
        kind: classifyModelError(message),
      });
      await this.events.publish({
        type: 'agent_end',
        sessionId: session.spec.sessionId,
      });
      this.scheduleIdleSummary(session);
      await this.queueSideEffect(session, async () => {
        await this.store.messages.appendLogEntry(this.scope,session.spec.sessionId, {
          ts,
          role: 'error',
          message,
        });
      });
    } catch (persistenceError) {
      console.error(
        `[openhermit-agent] failed to surface run error for ${session.spec.sessionId}`,
        persistenceError,
      );
    }
  }

  private async queueSideEffect(
    session: RunnerSession,
    work: () => Promise<void>,
  ): Promise<void> {
    const queued = session.sideEffects.then(work, work);
    session.sideEffects = queued.catch((error) => {
      console.error(
        `[openhermit-agent] failed to persist session side effect for ${session.spec.sessionId}`,
        error,
      );
    });
    return queued;
  }

  private async queueBackgroundTask(
    session: RunnerSession,
    work: () => Promise<void>,
  ): Promise<void> {
    const queued = session.backgroundTasks.then(work, work);
    session.backgroundTasks = queued.catch((error) => {
      console.error(
        `[openhermit-agent] failed to run background task for ${session.spec.sessionId}`,
        error,
      );
    });
    return queued;
  }

  private getRequiredSession(sessionId: string): RunnerSession {
    const session = this.sessions.get(sessionId);

    if (!session) {
      throw new NotFoundError(`Session not found: ${sessionId}`);
    }

    return session;
  }

  private async persistSessionIndex(session: RunnerSession): Promise<void> {
    await this.store.sessions.upsert(this.scope,createPersistedSessionIndexEntry(session));
  }

  async listSessionLogEntries(sessionId: string) {
    const activeSession = this.sessions.get(sessionId);
    if (activeSession) {
      await activeSession.sideEffects.catch(() => undefined);
    }
    return this.store.messages.listSessionEntries(this.scope,sessionId);
  }


}
