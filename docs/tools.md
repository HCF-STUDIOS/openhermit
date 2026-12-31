# Tools

OpenHermit builds toolsets per turn from available runtime capabilities and the resolved user role. Tools are wrapped by the approval gate according to the agent's security policy (`agents.security_json`).

## Built-In Tools

| Tool | Purpose |
|------|---------|
| `exec` | Run a shell command through the configured exec backend |
| `file_read` | Read a file by absolute path (supports line ranges via `offset`/`limit`, base64 for binary; 5 MiB cap) |
| `file_write` | Write a file (`overwrite` / `create` / `append` modes; auto-creates parent dirs) |
| `file_edit` | Find-and-replace text in a file (exact match, optional `replace_all`) |
| `file_list` | List directory entries (files + subdirectories) |
| `file_stat` | Stat a path: type, size, mtime (returns null if missing) |
| `file_delete` | Delete a single file (no recursive) |
| `web_search` | Search the web through the configured web provider (`include_domains` / `exclude_domains` filters; strictly post-filtered on every provider) |
| `web_fetch` | Fetch and extract web page content (returns typed acquisition metadata: canonical URL, MIME type, status, publisher/author/dates; honors the turn's abort signal) |
| `memory_get` | Read one memory by ID |
| `memory_list` | List memories by prefix |
| `memory_recall` | Search memories |
| `memory_add` | Create or replace a memory |
| `memory_update` | Update memory content/metadata |
| `memory_delete` | Delete a memory |
| `instruction_update` | Update an instruction key |
| `user_list` | List users, roles, and identities |
| `user_identity_link` | Link an identity to a user (owner) |
| `user_identity_unlink` | Remove an identity link (owner) |
| `user_role_set` | Set a user's role for the agent (owner) |
| `user_merge` | Merge one user into another (owner) |
| `identity_link_request` | Issue a short-lived token for cross-channel identity linking (any role) |
| `identity_link_confirm` | Redeem a link token from a different channel to join identities (any role) |
| `session_list` | List sessions (who it's with, type, canSend) — filter by channel/type/user_id/search, paginate, newest first |
| `session_read` | Read session history |
| `session_summary` | Read description, working memory, and recent activity |
| `session_send` | Send a proactive message through a connected channel |
| `schedule_list` | List schedules |
| `schedule_create` | Create cron or once schedules |
| `schedule_update` | Update schedule status/prompt/timing |
| `schedule_delete` | Delete a schedule |
| `schedule_trigger` | Run a schedule immediately |
| `schedule_runs` | List schedule run history |
| `mcp_status` | Show MCP connection/tool status |
| `mcp_enable` | Enable/connect an MCP server for this agent |
| `mcp_disable` | Disable/disconnect an MCP server for this agent |
| `memory_set_grants` | Set who can read a memory entry (owner) |
| `fetch_full_history` | Page through this conversation's full stored history (beyond the compacted context) |
| `tool_result_read` | Page through the full text of a large tool result that was offloaded from context (by `tool_call_id`, `offset`/`limit` in characters; scoped to tool results in the current session) |
| `attachment_list` | List files the user uploaded (this session, or across the user's sessions) |
| `attachment_fetch` | Read an uploaded file into context (text inline, image as an image block, otherwise metadata + sandbox path) |
| `attachment_upload` | Promote a sandbox-generated file into the durable attachment store |
| `attachment_send` | Deliver a stored attachment to the user through their channel |
| `doc_read` | Extract an uploaded document (PDF, Office, ODF, RTF, EPUB, notebooks, images) as Markdown |
| `policy_list` | List access policies for this agent |
| `policy_set` | Set an access policy for a tool/resource (owner) |
| `policy_delete` | Remove a custom policy, reverting to the built-in default (owner) |
| `approval_list` | List approval requests (pending/approved/rejected/expired) |
| `approval_review` | Approve or reject an approval request (owner) |
| `skill_scan` | Re-index user skills after creating/editing/deleting one (owner) |
| `run_code` | Experimental, only when `OPENHERMIT_CODE_MODE` is on: run a short program in the sandbox (owner). See [code-mode-design.md](code-mode-design.md) |

Large tool results (over 8K characters) are offloaded: the model sees a head/tail preview plus a footer naming the `tool_call_id`, and reads the rest with `tool_result_read`. The full text lives in the gateway workspace and, when configured, a durable blob mirror — not in the sandbox, so sandbox file tools cannot read it.

`exec` honors the turn's abort signal: an interrupted turn stops waiting immediately. The command itself is killed on e2b, tenki and kookabox; on docker the `docker exec` client is killed (the in-container process may outlive it); daytona has no kill API, so the command runs to its own timeout.

Introspection-only tools:

- `working_memory_update`
- `session_description_update`

Connected MCP server tools are exposed as:

```text
mcp__{serverId}__{toolName}
```

## Runtime Requirements

| Tool area | Required capability |
|-----------|---------------------|
| exec | `agentId`, workspace, `ExecBackendManager` |
| file | `agentId`, workspace, `ExecBackendManager` (delegates to `FileBackend` on the exec backend) |
| web | configured web provider |
| memory | `memoryProvider` |
| instruction | `instructionStore` |
| users (owner) | `userStore`, owner role |
| identity link (any) | `userStore`, `currentUserId`, `currentChannel`, `currentChannelUserId` |
| sessions | `sessionStore` |
| schedules | `scheduleStore` |
| session_send | matching channel outbound adapter |
| MCP management | `McpClientManager` and MCP store |

### Web providers

`web_search` and `web_fetch` use the provider set in `config_json.web.provider`. `defuddle` is the default and needs no key. `exa` and `tavily` need `EXA_API_KEY` / `TAVILY_API_KEY` and are skipped without one. `keenable` works with or without `KEENABLE_API_KEY`: with a key it calls Keenable's keyed endpoints, without one its keyless public endpoints (shared per-IP limit of 1,000 requests/hour). Keenable logs queries and fetched URLs on its default data policy whether or not a key is sent; see [docs.keenable.ai/data-privacy](https://docs.keenable.ai/data-privacy). Keenable `web_fetch` returns Markdown only, so `output: "raw"` returns an error. With `content_mode: "full"`, `web_search` fetches each result page.

## Access Policy

Tool access is controlled by the unified policy model (see [access-policy.md](./access-policy.md)). Each tool declares a `ToolPolicy` with `defaultGrants`. DB policy rows override defaults per-agent.

Tools whose `evaluateAccess` returns `deny` for the calling principal are excluded from the tool list — the agent never sees them.

### Default access by role

| Role | Typical tool access |
|------|-------------|
| `owner` | all tools |
| `user` | file read/list/stat, memory, web, sessions, identity link |
| `guest` | web, identity link (all else denied by default) |

Owners can widen or narrow any tool's access via policy rows or the Policies admin tab.

## Approval

When a policy row has `effect: 'require_approval'`, the system supports two modes:

- **Real-time**: owner is in an interactive session → inline approve/reject UI prompt (ApprovalGate).
- **Async**: owner is on a different channel → `ApprovalRequest` persisted, owner notified via configured channel (e.g. Telegram) with approve/reject buttons. The agent stops and tells the user to wait.

Approved requests are cached with a TTL (default 60 minutes). Owners can grant `persistent` approval to auto-create a permanent allow policy row.

See [access-policy.md](./access-policy.md) for full details on the approval flow and policy configuration.

## Web Acquisition Safety

Direct page fetches (the Defuddle provider and Deep Research acquisition) go
through the shared SSRF-safe fetch primitive
(`apps/agent/src/network/safe-fetch.ts`): protocol allowlist, rejection of
embedded credentials, DNS resolve-validate-pin against loopback / private /
link-local / metadata / CGNAT ranges, per-hop redirect validation with a hop
cap, wall-clock timeouts, and decompressed-body byte caps. Attachment URL
passthrough uses the same primitive with an https-only allowlist.

## Deep Research and Tools

Deep Research does not give any model an open tool loop. Its phase calls
(planner / decision / extractor / synthesizer) run with an empty tool list on
the internal-turn path; the orchestrator executes validated `search` /
`read_source` actions itself through web capabilities whose access is
evaluated against the same tool policy rows as `web_search` / `web_fetch` —
a `deny` (or `require_approval`) verdict removes the capability from research
entirely. Retrieved page content is wrapped in an untrusted-data envelope and
only ever shown to the no-tools evidence extractor.
