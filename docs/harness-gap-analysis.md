# OpenHermit harness 与主流 agent harness 的对比与补齐路线

> 快照日期 2026-12-12。对比对象：Claude Code v2.1.346、Codex CLI 0.177.3、pi v1.10.0、opencode v2.5.1、dsh 0.3.0-alpha.1、Hermes Agent v1.0.2、OpenClaw v2026.12.10。
> OpenHermit 的基线是 `main`（`8acd5524`，已含 #322–#325 和修复 D1–D7 的 #344），状态以代码核对为准，不以文档为准。
> 符号：● 完整　◐ 部分、实验性或需开关　○ 缺失

---

## 0. 结论

1. **平台层的优势是真的，但领先在缩小。** Hermes 1.0 已经有 multiplexing gateway、按 agent 隔离的 secret 和 Hermes Cloud。OpenClaw 已经支持 Postgres/pgvector、cloud workers、operator roles。不过两家都**明说**自己不是真正的多租户：OpenClaw 写的是 "a shared Gateway remains one trust domain"，Hermes 写的是 "multiplexing … does not authenticate end users"。Postgres 作为唯一事实源、按 agent 划分作用域、owner/user/guest 三种身份加 policy 行、跨渠道身份、中心化 cron、云 sandbox 的暂停与恢复，这几项今天仍然只有 OpenHermit 全部具备。
2. **harness 核心明显落后一代。** 主流平台在 2026 年下半年已经普遍具备、而我们缺的能力有：
   - subagent/task 委派
   - 运行中 steer / 排队
   - tool search 和 code-mode
   - 模型 fallback
   - 后台 exec 与 PTY
   - plan、todo、goal
   - 真正可用的 hooks 和插件
   - 会话 fork 与 rewind
   - MCP 的 stdio 和 OAuth

   其中**运行中 steer 和排队是 pi-agent-core 已经提供、我们没有接上的能力**（`steer()` / `followUp()` 在代码里搜不到调用）。
3. **不要和 Claude Code / Codex 拼编码 IDE 体验**（LSP、notebook、IDE 插件）。OpenHermit 的 agent 是运营、对话型的长期服务，要补的是这类 agent 用得上的 harness 能力：异步审批、goal、委派、排队模式、fallback、缓存成本。编码能力可以通过**在 sandbox 里托管** Claude Code、Codex、pi 来获得（ACP 或 app-server），dsh 的 `subagent_oar` 和 OpenClaw 的 ACP agents 已经是这么做的。
4. **先拆再加。** `agent-runner.ts` 有 4,807 行。如果每个新能力都继续往里加，就会重复前几轮"MiniMax 修补打地鼠"的局面。dsh 和 pi 的做法是让自己的功能也走 hook 或 extension 这个缝。我们的 `@v1` hook bus 已经存在，但没有任何生产代码订阅它，适合用来做这个落点。

---

## 1. 能力矩阵

| 维度 | OpenHermit | Claude Code | Codex | pi | opencode | dsh | Hermes | OpenClaw |
|---|---|---|---|---|---|---|---|---|
| 运行中 steer / 排队 | ○（消息排在上一轮之后；pi 的 steer/followUp 没接） | ● | ●（`turn/steer`、`codex queue`） | ● | ● | ●（inbox） | ◐（新消息会打断当前轮） | ●（steer / followup / collect / interrupt 四种模式） |
| 并行工具调用 | ●（沿用 pi 默认） | ● | ● | ● | ● | ● | ● | ◐ |
| 中断时取消正在跑的工具 | ◐（exec 响应 AbortSignal，e2b、tenki 会杀掉命令；docker 只杀本地 CLI 进程，容器内命令继续跑；daytona 无法 kill） | ● | ● | ● | ● | ● | ● | ● |
| 模型 fallback / 凭证轮换 | ○ | ●（`--fallback-model`） | ◐ | ◐ | ◐ | ◐ | ●（fallback 链和凭证池） | ●（auth profile，按会话固定，402 时禁用 10 分钟） |
| 压缩 | ●（自动，保留 32K 原文，不拆开工具调用对） | ●（含手动、局部压缩、空闲时压缩） | ●（含轮末和后台压缩） | ●（cut point 安全） | ● | ●（append-only shadow） | ●（确定性兜底和退避） | ●（标识符原样保留，降级时打标记） |
| 上下文溢出恢复 | ●（本分支） | ● | ● | ● | ● | ● | ● | ● |
| 提示缓存工程 | ◐（前缀已稳定，但没有显式 cache control、没有缓存预热，工具集每轮重建） | ●（分层排序、`/usage` 指出未命中的原因） | ◐ | ●（按成本决定的 cache warming） | ●（warming） | ◐ | ●（TTL 自适应、保活、记忆冻结） | ●（空闲时趁缓存还热做压缩） |
| 大输出卸载到文件 | ●（存进 ToolResultStore，模型用 `tool_result_read` 分段读取，不依赖 sandbox 文件系统） | ● | ● | ● | ● | ●（spill） | ● | ● |
| 文件编辑 | ◐（只有单处 str_replace） | ●（str_replace，读后才能写） | ●（apply_patch） | ● | ●（patch 和 edit） | ●（多种方式） | ●（写入后跑 LSP 诊断） | ●（edit 和 apply_patch） |
| grep / glob 工具 | ○（靠 exec） | ● | ◐ | ● | ● | ● | ● | ◐ |
| 后台任务 / PTY | ○（`nohup &` 加轮询日志） | ●（后台任务、Monitor） | ●（unified_exec PTY） | ◐ | ● | ●（job_* 工具、PTY） | ● | ●（process 工具） |
| Tool search / 延迟加载 | ○（每轮发送全部 schema） | ● | ● | ● | ● | ◐ | ●（默认开启） | ◐ |
| Code-mode / PTC | ◐（需开关，没有工具桥接） | ◐（REPL） | ◐ | ●（QuickJS） | ●（默认用于 MCP） | ●（`run_code`） | ●（`execute_code`） | ◐ |
| Subagent 委派 | ○ | ● | ● | ○（有意不做） | ●（后台运行，空闲时回报） | ●（树形 + teams） | ●（最多 10 个并行，可校验 schema） | ●（`sessions_spawn`） |
| 编排 / 工作流 | ◐（只有 deep research 是固定管线） | ●（workflows） | ◐ | ○ | ○ | ●（workflow 引擎） | ◐（kanban） | ◐（Lobster） |
| Plan / todo | ○ | ● | ● | ○ | ● | ● | ◐ | ● |
| Goal（目标驱动循环） | ○ | ●（模型判定的 Stop hook） | ● | ○ | ○ | ●（状态机，需人确认） | ● | ● |
| 审批 | ●（同步 120 秒或异步收件箱），◐（批准后不会自动重跑） | ● | ● | ○ | ● | ● | ● | ● |
| 自动审查分类器 | ○ | ●（auto mode） | ●（Guardian 默认开启） | ○ | ○ | ◐ | ●（smart） | ○ |
| Sandbox | ●（docker / e2b / daytona / tenki），◐（没有出网策略） | ◐（OS 级） | ●（OS 级 + 网络代理） | ◐ | ◐ | ● | ●（6 种后端，代理注入凭证） | ●（三层模型 + cloud workers） |
| Hooks | ◐（定义了 15 个事件，`model.before/after` 已接上，但**生产代码里没有订阅者**，也没有可配置的 handler） | ●（35 个事件，5 种 handler） | ●（约 16 个） | ●（约 40 个） | ● | ●（兼容 CC hooks） | ●（约 60 个） | ● |
| 插件 | ○ | ●（含 marketplace） | ●（签名） | ●（packages） | ● | ●（热重载） | ● | ●（ClawHub） |
| Skills | ●（渐进式加载，agent 可自写） | ● | ● | ● | ● | ● | ●（自学习 + Curator） | ●（按条件启用 + 扫描） |
| MCP 客户端 | ◐（只支持 HTTP，没有 OAuth，只用 tools） | ●（stdio、OAuth、elicitation、resources） | ● | ● | ● | ● | ● | ● |
| 自动加载 AGENTS.md | ○（改用 DB 里的 instructions） | ● | ● | ● | ● | ● | ●（SOUL 等） | ● |
| 记忆 | ◐（只有关键词 FTS，按需调用） | ●（auto memory） | ◐（后台生成） | ○ | ○ | ◐ | ●（冻结快照） | ●（混合检索、dreaming、来源追踪） |
| 会话 fork / rewind / 撤销 | ○ | ● | ●（fork） | ●（会话树） | ●（快照，含文件） | ●（rewind，版本化格式） | ●（branch、handoff） | ◐ |
| Cron / 主动运行 | ●（中心调度） | ●（routines） | ●（事件触发） | ○ | ○ | ●（含 rrule） | ● | ●（automations） |
| 可观测性 | ◐（Langfuse 和 Prometheus，没有工具 span，没有压缩事件） | ●（OTel） | ●（OTel） | ● | ● | ● | ● | ●（OTel 和审计） |
| Headless / 协议 | ●（REST、SSE、WS、SDK），○（ACP、OpenAI 兼容接口、A2A） | ●（SDK） | ●（app-server） | ●（RPC） | ●（server、ACP） | ●（ACP、Python SDK） | ●（ACP、OpenAI API） | ●（ACP、OpenAI、OpenResponses） |
| 多租户与身份 | **●（独有）** | ○ | ○ | ○ | ◐（企业 policy） | ○ | ◐（签名 scope claim） | ◐（明确说是单一信任域） |
| Agent eval 测试集 | ○ | ●（plugin eval） | ◐ | ●（pi-evals） | ○ | ◐ | ◐（轨迹数据） | ○ |

---

## 2. 小缺陷 D1–D7（已修复）

以下 D1–D7 是分析时（#344 之前）核对出的缺陷，已全部在 #344 修复，第 1 节的矩阵是修复后的状态。仍未解决的部分：
- D3：docker 和 daytona 上中断时不能杀掉 sandbox 里正在跑的命令，归入 [harness-roadmap.md](harness-roadmap.md) 的 H2.6；
- D5：审批通过后自动重跑，归入 H2.2。

| # | 问题 | 位置 | 修法 |
|---|---|---|---|
| D1 | 大输出卸载后，footer 让模型调用不存在的 `read_file` 工具 | `agent-runner/tool-result-persistence.ts:17,96,177,202` | 改成正确的工具名 |
| D2 | 卸载文件写在 gateway 那一侧的 workspace，只有 docker 后端挂载了这个目录；e2b、daytona、tenki 上模型读不到 | `tool-result-persistence.ts`，`backends/docker.ts:41-47` | 新增一个专门的 `tool_result_read(id, offset, limit)` 工具，直接从 ToolResultStore 读，不依赖 sandbox 文件系统 |
| D3 | `exec` 忽略 AbortSignal，中断时 sandbox 里的命令继续跑 | `tools/sandbox-exec.ts:47` | 把 signal 传到 backend，kill 掉进程组 |
| D4 | `model.before@v1` 和 `model.after@v1` 只定义了，从不触发 | `events.ts:152` | 在 `streamFn` 外层包装处触发 |
| D5 | 审批通过后不会自动重跑原来的调用；`withApproval` 有两个参数没用到 | `tools/approval.ts:104` | 审批通过后，把一条恢复消息投递回原会话（见 P1-6） |
| D6 | `introspection.model` 配了但没有读，introspection 一直用主模型，成本偏高 | `core/types.ts:21` | 接上配置 |
| D7 | 多份文档还写着 `security_json` 控制自主级别和审批，`tools.md` 缺了约 10 个工具 | `architecture.md:77`、`transport-protocol.md:262`、`cli.md:205`、`tools.md` | 文档 PR |

---

## 3. 补齐路线（按对"运营平台"的价值排序）

> 本节是分析时的优先级概览；具体设计、多租户约束、依赖和 PR 拆分以 [harness-roadmap.md](harness-roadmap.md) 为准。

### P0：对话型 agent 的体验与成本（2 到 3 周）

1. **队列模式：steer、followup、collect、interrupt**
   - IM 渠道里用户经常连发好几条消息，现在每条都单独跑一轮，或者排在上一轮后面。
   - 接上 pi 的 `agent.steer()` 和 `followUp()`，参照 OpenClaw 的四种模式：默认 steer，防抖 500ms，队列溢出时做摘要。
   - 每个渠道或 agent 可以配置。群聊用 `collect` 把多条消息合成一轮。
   - 同时做一个 writer claim（参照 OpenClaw 的 `activeWriterRunId`），把我们现在 7 个 bridge 里各自实现的 stale-turn 丢弃逻辑收拢到一处。
2. **模型 fallback 与凭证池**
   - 链路是：`config.model.fallbacks[]`，加上 auth profile 轮换，把 402（额度耗尽）和 429（限流）分开处理，402 时禁用该凭证一段时间，并把选中的 profile 固定在会话上以保住缓存。
   - 这直接对应历史事故：MiniMax 402、"terminated"、Will 那次 402 循环。
   - 显式指定的模型不能静默降级，这一条 OpenClaw 做得对。
3. **提示缓存工程**
   - 工具 schema 按稳定顺序排列；MCP 工具改为延迟加载，避免"服务器连上一个就多出一批工具"打破前缀。
   - 设置显式的 cache control 和 TTL。
   - 增加缓存预热：仅在空闲且预计省下的钱超过阈值时做，参照 pi 的做法。
   - 增加缓存命中诊断：Langfuse 和管理后台都显示 `cache_read` 比例，以及上一次未命中的原因。
   - 记忆和 working memory 放在可缓存前缀之后，或者像 Hermes 那样按会话冻结。
   - 对一个运营平台来说，这一项省下的钱最直接。
4. **让用户看见压缩和恢复**：新增协议事件 `context_compaction_started` / `context_compaction_done` 和 `overflow_recovered`，渠道侧显示"整理记忆中…"。

### P1：harness 核心与主流对齐（4 到 8 周）

5. **`delegate` / subagent 工具（多租户版本）**
   - 接口参照 opencode 和 Hermes：子 agent 在后台运行，空闲时回报，可以按 id 继续对话，支持 `output_schema` 校验。
   - 多租户约束：
     - 子 agent **继承父级调用者的身份和 policy 上限**，不能越权。
     - 默认深度为 1，并发上限可配。
     - 子 agent 默认拿不到 delegate、memory 写入、session_send、schedule 这几个工具。
     - 额度和 token 计入父 turn，Langfuse 里挂在同一个 trace 下面。
   - 内置三个角色：`explore`（只读）、`worker`、`reviewer`。
   - 现有的 introspection 和 compaction 这两个 side agent 应该迁到同一个抽象上。
6. **异步审批闭环与自动审查**
   - 批准后自动把原调用重新排进原会话（D5）。
   - 增加一个可选的审查器模型：低风险自动通过，危险的拒绝，其余交给 owner。参照 Codex Guardian、Hermes smart、CC auto mode。
   - 多租户场景下 owner 往往不在线，这一项比编码工具更关键。
7. **Tool search 与完整的 code-mode**
   - 每个 MCP server 可以设为 `direct`、`deferred` 或 `codemode` 三种暴露方式，参照 pi。
   - #325 的 `run_code` 补上工具桥接：在 sandbox 内调用工具时，仍然走 policy、审批和 loop guard 这条管线。
   - 典型收益场景：扫 feed 的 turn 一次产生 20 多个 tool_result，几乎每两轮就要压缩一次。
8. **exec 升级**
   - 新增 `exec_start` / `exec_poll` / `exec_kill` 这组后台任务工具，以及流式输出。
   - 有条件时支持 PTY；e2b 和 daytona 都有 PTY API。
   - 增加 Monitor 类能力：按行推送事件，触发新的一轮。
9. **文件工具**：增加 `grep` 和 `glob`（在 sandbox 里跑 rg），`file_edit` 支持一次多处修改，增加读后才能写的校验。
10. **Plan、todo、goal**
    - 增加 `todo_write` 工具，在 UI 里显示进度卡片。
    - 增加 `goal`：每轮结束后由一个小模型判定已达成、未达成或不可能，参照 CC `/goal` 和 dsh 的状态机。目标的创建和修改必须由 owner 授权。
    - 和 schedule 结合，就是"定时推进一个长期目标"，这是运营型 agent 的核心场景。
11. **MCP 补全**
    - 支持 OAuth，并把 token 存进 secret store。
    - 支持在 sandbox 内跑 stdio 服务器。
    - 支持 resources 和 prompts。
    - elicitation 走现有的审批收件箱。
12. **Hooks 与插件落地**
    - 先补事件：`turn.end`（Stop）、`compaction.before/after`、`subagent.start/stop`、`approval.requested`。
    - 先做 handler 类型：`webhook`（http）和 `mcp_tool`。平台型产品不适合进程内加载任意 JS，webhook 更安全，也更符合"运营"这个定位。
    - 自己的新功能（loop guard、goal、审查器）也走这个 bus，用这种方式逐步把 runner 拆开。

### P2：拉开差距（8 周以上）

13. **记忆重构**：pgvector 加 FTS，用 RRF 融合；压缩前先把记忆写出；空闲时做 dreaming 式整理；保留来源和墓碑记录。之前那一轮记忆调研已经收敛到这个方向，见 `project_memory_system_research`。
14. **会话 fork、rewind 与检查点**：session_events 已经是 append-only，加一个 `parent_event_id` 就能支持分支；文件撤销可以用 sandbox snapshot（e2b、daytona 都支持）；会话格式加版本号，并配迁移链（dsh v4）。
15. **托管外部编码 harness**：在 sandbox 里通过 ACP 或 app-server 驱动 Claude Code、Codex、pi，作为一种 subagent 类型。这样不需要自己追 LSP、IDE 那类能力。
16. **对外协议**：做一个 ACP server，让 IDE 和其他 harness 能接入 OpenHermit 的 agent；再加一个 OpenAI 兼容的 `/v1/chat/completions` 或 Responses 接口。
17. **Agent eval 测试集**：把历史事故的转录（MiniMax 2013 wedge、交错的工具调用、CJK 压缩等）做成回放测试；再加 golden task 测试集，每次升级 pi 或换模型时跑一遍。
18. **Skill 供应链和学习闭环**：给 skill 加信任等级、安装前扫描、`verify`；增加一个 curator 维护 agent 自己写的 skill；每个 skill 也能当 `/命令` 调用。
19. **Sandbox 出网策略**：按域名白名单出网，并在出口代理处注入凭证，sandbox 内不出现明文 secret。这样可以从结构上避免 11 月 host sandbox 那类泄露。

---

## 4. 架构前提：先拆 runner

P0 和 P1 共 12 项，如果都直接加进 `agent-runner.ts`，它会超过 7,000 行。建议在 P0 期间同步拆分：

- `TurnState`：每次运行的状态，已在 11-23 review 的计划里。
- `ContextPipeline`：`transformContext` 现在的 11 个步骤，每一步变成可以单独测试的 stage。
- `ToolRegistry`：负责 policy 过滤、延迟加载、稳定排序。
- `LlmSeam`：把 provider 的兼容性修补（MiniMax 修补、think-tag 解析）移出 `transformContext`，挂在 `model.before/after` 上。
- 队列与 steer、fallback、subagent 都在这些缝上实现，而不是写在 runner 主体里。

---

## 5. 有意不做的方向

- LSP、notebook、IDE 插件、TUI 精修：这是编码 harness 的领域，交给被托管的 CC、Codex、pi。
- 把 OS 级本地 sandbox（seatbelt、bwrap）作为主路径：我们是云 sandbox，安全边界本来就在 VM 或容器上。
- 在进程内加载第三方插件：OpenClaw 的 ClawHavoc 事件已经证明供应链风险很高，平台应该优先用 webhook 和 MCP 做扩展。
