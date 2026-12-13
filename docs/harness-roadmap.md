# Harness 路线图

[harness-gap-analysis.md](harness-gap-analysis.md) 记录的是"差在哪"，本文档记录"怎么补"：每个方向的设计要点、多租户约束、依赖关系和 PR 拆分。平台层面的路线（fleet 运维、可观测性、声明式部署）见 [roadmap.md](roadmap.md)，两条线互不重复。

本文以 `main`（`8acd5524`）为基线。小缺陷 D1–D7 已在 #344 修复并合入 main（`tool_result_read`、exec 响应中断、`model.before/after` 触发、`introspection.model` 生效、文档对齐）。遗留部分：D3 中 docker、daytona 无法杀掉 sandbox 内命令，属于下文 H2.6；D5 中"审批通过后自动重跑"属于 H2.2。

## 总原则

1. **先拆缝，再加功能。** `agent-runner.ts` 已经有约 4,800 行（main 上 4,807 行）。下面每个功能都挂在明确的缝上（TurnState、ContextPipeline、ToolRegistry、LlmSeam、事件总线），不往 runner 主体里堆。
2. **多租户是默认前提。** 每个新能力都要回答四个问题：
   - 谁的身份在执行？
   - 能不能超出调用者的 policy 上限？
   - 费用记在谁头上？
   - guest 能不能触发？
3. **扩展优先走 webhook 和 MCP，不在进程内加载第三方 JS。** 11 月的 host sandbox 事件和 OpenClaw 的 ClawHavoc 都说明，平台的边界必须在进程外。
4. **编码 harness 的能力靠托管，不自己追。** LSP、IDE、TUI 交给被托管的 Claude Code、Codex、pi（H3.3）。
5. **每一项都要有可观测的验收指标**，例如缓存命中率、中断时延、子 agent 越权次数等，并接入 Langfuse 或管理后台。

## 依赖关系

```text
H0 拆缝 ─┬─> H1.1 队列模式 ──────────────┐
         ├─> H1.2 fallback/凭证池         │
         ├─> H1.3 提示缓存 ──> H2.3 tool search / code-mode
         └─> H2.5 hooks 落地 ─┬─> H2.2 审批闭环 + 审查器
                              ├─> H2.4 goal（每轮判定挂在 turn.end）
                              ├─> H3.1 记忆重构（需要 compaction.before）
                              └─> H2.1 subagent ──> H3.3 托管外部 harness（ACP client）
                                                  └─> H3.4 ACP server / OpenAI 兼容 API
H2.6 exec 后台任务 ──> H2.4 goal 的长任务推进
H3.6 出口代理 ──> H3.3（凭证在代理处注入）
H3.2 fork/rewind、H3.5 eval 可以独立并行
```

---

## H0：拆分 runner（与 H1 交错进行，第 1–6 周）

H0-a、H0-b 先做（第 1–2 周），H0-c、H0-d 分别穿插在第 3–4 周和第 5–6 周，与 H1 并行，见文末排期。

目标是让后面每个功能都能落在单独的模块里、单独测试。这一阶段不改变行为。

| PR | 内容 | 验收 |
|---|---|---|
| H0-a `TurnState` | 把每次运行的状态（abort controller、loop guard、重试计数、溢出恢复状态）从 `RunnerSession` 里抽出来，生命周期严格等于一个 turn。11-23 review 的计划里已经有这一项。 | 现有测试全过，runner 行数下降 |
| H0-b `ContextPipeline` | 把 `transformContext` 的 11 个步骤改成有序的 stage 列表，每个 stage 签名为 `(messages, ctx) => messages`，各自有单测。MiniMax 修补的顺序问题（Helen 2013 wedge 的根因）可以用 stage 顺序测试固定下来。 | 每个 stage 可单独测试；顺序有断言 |
| H0-c `ToolRegistry` | 负责 policy 过滤、稳定排序（为 H1.3 做准备）、延迟加载（为 H2.3 做准备），并提供 toolset 的元数据（风险等级、是否只读，供 loop guard 和恢复逻辑共用，取代 `READ_ONLY_TOOLS` 这类硬编码表）。 | 工具顺序在不同 turn 之间稳定 |
| H0-d `LlmSeam` | 把 provider 兼容修补（think-tag 解析、MiniMax reflow、amiko 归因）从 runner 移到 `withModelHooks` 旁边，作为内置的 model 中间件。 | `transformContext` 只剩上下文逻辑 |

---

## H1：对话体验与成本（3 周）

### H1.1 队列模式：steer、followup、collect、interrupt

**问题。** IM 用户经常连发好几条消息。现在每条消息要么单独跑一轮，要么排在上一轮后面；7 个 bridge 又各自实现了丢弃过期 turn 的逻辑。

**设计。**
- `SessionQueuePolicy = 'steer' | 'followup' | 'collect' | 'interrupt'`，可以按 agent 配，也可以按渠道或会话类型覆盖。默认值：
  - 私聊用 `steer`：新消息通过 pi 的 `agent.steer()` 注入当前 turn，模型在下一个工具边界看到它；
  - 群聊用 `collect`：在防抖窗口（默认 500ms，可配）内把多条消息合成一轮；
  - 定时任务用 `followup`：排在当前 turn 之后，不打断。
- **writer claim。** 每个会话同一时刻只有一个 `activeWriterRunId`。bridge 发出回复前要校验 claim，claim 失效的回复直接丢弃。原来分散在 bridge 里的过期丢弃逻辑全部删掉。
- 队列溢出（默认超过 10 条）时，先对积压的消息做摘要，再作为一条 followup 投递，避免一次塞进几十条。

**多租户。** 只有同一个发送者的消息会 steer 当前 turn。群聊里另一个人的消息不能改变正在为别人执行的 turn，这种情况一律按 `followup` 处理，防止 A 借 steer 影响 B 发起的 owner 级 turn。

**PR 拆分。**
- H1.1-a 队列策略 + writer claim（gateway 和 runner 侧）
- H1.1-b bridge 迁移到 writer claim，删掉各自的丢弃逻辑
- H1.1-c 群聊 collect 和溢出摘要
- H1.1-d 协议事件 `turn_steered` 和 UI 提示

**验收。** 连发消息场景下，回复轮数下降；没有 claim 失效后仍然发出去的回复（加一个指标）。

### H1.2 模型 fallback 与凭证池

**设计。**
- `config.model.fallbacks: ModelRef[]`，配合 `auth_profiles: { id, secretRef }[]` 做凭证轮换。
- 按错误类型处理：

  | 错误 | 处理 |
  |---|---|
  | 402 / 额度耗尽 | 该 profile 冷却（默认 1 小时），切换到下一个 profile 或模型，并通知 owner |
  | 429 | 指数退避后重试同一个 profile；超过阈值再轮换 |
  | 5xx / 流中断 | 复用 #303 的首 token 前重试；仍失败再 fallback |
  | context overflow | 交给 #324 的压缩重试，不触发 fallback |

- **会话固定。** 选中的 profile 和模型固定在会话上，直到出现失败，以保住提示缓存（与 H1.3 联动）。
- **用户显式选择的模型不能静默降级。** 发生 fallback 时，在回复里标注实际使用的模型。

**多租户。** fallback 只能在同一个 agent 的凭证范围内进行，不能借用平台的默认 key。是否允许回落到平台 key 由计费方配置，默认不允许。前面那几次"钱包有额度但不回复"的事故都和凭证归属不清有关。

**PR 拆分。**
- H1.2-a 错误分类统一（基于 #302 的 `kind`）
- H1.2-b fallback 链与 profile 冷却
- H1.2-c owner 通知与回复标注
- H1.2-d 管理后台显示每个 profile 的状态

### H1.3 提示缓存工程

**设计。**
- 前缀顺序固定为：系统指令 → 工具 schema（由 H0-c 稳定排序） → skills 索引 → 冻结的会话记忆快照 → 对话。
- 每轮时间戳已经移出系统提示（11-22 审计指出的问题，已修）：精确时间附在最后一条用户消息上（`agent-runner/turn-context.ts`），系统提示里只保留按天变化的日期。新加进系统提示的内容也要遵守这条规则。
- working memory 和记忆召回结果放在缓存断点之后，或者按会话冻结（Hermes 的做法），只在压缩时刷新。
- MCP 工具默认延迟加载（H2.3），新连上一个 MCP server 不会让整个前缀失效。
- 对支持的 provider 显式设置 cache control 和 TTL。
- Langfuse 和管理后台显示 `cache_read / input` 比例，并记录上一次缓存未命中的原因（是哪一段前缀变了）。

**验收。** 主力模型上，多轮会话的缓存命中率可观测，并作为回归指标。

### H1.4 让用户看见压缩和恢复

新增协议事件 `context_compaction_started`、`context_compaction_done`、`overflow_recovered`、`model_fallback`，渠道侧显示一句简短状态（例如"整理上下文中…"）。依赖 H1.2 产生的事件；工作量小，可以和 H1.2 一起做。

---

## H2：harness 核心与主流对齐（6–8 周）

### H2.1 subagent / `delegate` 工具（多租户版本）

**接口。**
```ts
delegate({
  role: 'explore' | 'worker' | 'reviewer' | string, // 内置角色或 agent 自定义角色
  task: string,
  output_schema?: JSONSchema,      // 结果按 schema 校验，失败时自动要求子 agent 修正一次
  background?: boolean,            // 默认 true：父 turn 继续，子 agent 完成后以 followup 回报
  resume_id?: string,              // 继续之前的子 agent 会话
})
```

**运行模型。**
- 子 agent 是同一个 runner 里的一个 side session：`<sid>:sub:<id>`，复用 introspection 和 compaction 已经在用的 `createConfiguredAgent` 路径。H2.1 完成后，introspection 和 compaction 也迁到这个抽象上。
- 后台子 agent 完成时，结果按 H1.1 的 `followup` 投递回父会话。

**多租户约束（硬性）。**
- 子 agent **继承父 turn 调用者的身份和角色**。它的权限是父调用者 policy 的子集，不能更多。guest 发起的 turn 派生出的子 agent 仍然是 guest 权限。
- 默认深度为 1（子 agent 不能再 delegate），并发上限可配（默认 3）。
- 默认不给子 agent 这些工具：`delegate`、`memory_*` 写入、`session_send`、`schedule_*`、`policy_*`、`user_*`、`attachment_send`。需要时由角色定义显式开启，且只有 owner 能开启。
- token 和费用计入父 turn；Langfuse 中子 agent 的调用挂在父 trace 下。
- 子 agent 的 sandbox 与父 agent 共享（同一个 agent 的工作区），但写路径可以限定在 `scratch/<sub-id>/` 下，由角色配置决定。

**PR 拆分。**
- H2.1-a side session 抽象（迁移 introspection、compaction）
- H2.1-b `delegate` 工具 + 权限收窄 + 深度和并发限制
- H2.1-c 后台模式与 followup 回报
- H2.1-d `output_schema` 校验
- H2.1-e 角色定义（内置三种 + agent 自定义）与 UI 展示

**验收。** 越权测试矩阵（guest/user/owner × 每个受限工具）全部拒绝；一次 delegate 的费用在父 turn 里能看到。

### H2.2 异步审批闭环与自动审查

- **闭环。** 审批通过后，把原始调用（工具名 + 参数 + 原会话 + 原调用者）作为一条系统 followup 重新排进原会话；runner 用原调用者身份重新执行，并跳过已经批准的那一次审批。需要处理这些情况：
  - 会话已关闭：重新打开会话再投递；
  - 参数里的引用已经过期：重新执行时再检查一遍 policy；
  - 重复批准：以请求 id 做幂等。
- **审查器（可选）。** 在 `tool.before` 上挂一个审查器 hook：用小模型给每次调用打风险等级——低风险直接放行，危险的直接拒绝，其余进入 owner 审批收件箱。审查器的判定和理由写进审批记录，方便事后审计。
- 默认关闭，由 owner 按 agent 打开。owner 不在线是多租户场景的常态，这一项价值很高。

### H2.3 Tool search 与完整的 code-mode

- 每个 MCP server 的暴露方式可以设为 `direct`、`deferred` 或 `codemode`：
  - `deferred`：提示里只放一行"有哪些 server 可用"，模型通过 `tool_search(query)` 加载具体的 schema，加载后的工具在会话里保持稳定（保护缓存）；
  - `codemode`：工具只在 `run_code` 里以 SDK 形式提供。
- 补齐 #325 的工具桥接：sandbox 里的程序通过一个本地 RPC 端点调用工具，每次调用仍然走 policy → 审批 → loop guard → `tool.before/after` 的完整管线，身份和父 turn 相同。
- **验收。** 典型场景（扫 feed，一次产生 20 多个 tool_result）的上下文增长和压缩次数明显下降。

### H2.4 Plan、todo、goal

- `todo_write`：模型维护的任务清单，渠道侧显示进度卡片。只存在于会话状态里，不进长期记忆。
- `goal`：
  - 由 owner 创建（或批准模型提出的 goal）；
  - 每轮结束时（挂在 `turn.end` hook 上），由一个小模型判定为已达成、未达成或不可能；
  - 状态机为 `active → achieved | blocked | abandoned`，每次状态变化都通知 owner。
- **和 schedule 结合。** 一个 schedule 可以绑定一个 goal，每次触发时推进它，达成后自动停用。这对应的是"定时推进一个长期目标"，也就是运营型 agent 的核心场景。
- **多租户。** 创建和修改 goal 需要 owner 角色；guest 发起的对话不能改写 goal。

### H2.5 Hooks 与插件落地

- **补事件。** `turn.end@v1`、`compaction.before/after@v1`、`subagent.start/stop@v1`、`approval.requested/resolved@v1`、`goal.changed@v1`。
- **handler 类型。**
  - `webhook`：HTTP POST，带签名，有超时，失败策略为 skip 或 fail；
  - `mcp_tool`：调用某个已连接 MCP server 上的工具。
  - 两种都按 agent 配置，存在 DB 里，通过 gateway API 和 CLI 管理。
- `transform` 和 `veto` 类事件的 webhook 有严格超时（默认 2 秒），超时一律按 skip 处理，不能卡住 turn。
- 自己的新功能（loop guard、goal 判定、审查器）也通过这个 bus 实现，用作"吃自己的狗粮"。
- **不做进程内第三方插件加载**，见总原则第 3 条。

### H2.6 exec 升级

- 后台任务工具：
  - `exec_start(command) → job_id`
  - `exec_poll(job_id, since)` 返回增量输出
  - `exec_kill(job_id)`
- 任务状态记在 sandbox 侧，gateway 只存 job 元数据。
- 流式输出：长命令的输出以 `tool_update` 事件推给 UI。
- 有条件时用 PTY（e2b 和 daytona 都有 PTY API），交互式命令不再卡住。
- **Monitor。** 某个任务的输出匹配到模式时，触发一轮新的 turn（以 followup 投递）。这让"盯着一个长任务"不必占着一个 turn。
- 顺带解决 #344 遗留的问题：docker 上中断时 kill 容器内的进程组（`docker exec` 启动时记录 pid，abort 时执行 `kill -- -pgid`）；daytona 改用它的 session 命令 API，以便能 kill。

### H2.7 文件工具与 MCP 补全

- 文件工具：
  - 新增 `grep` 和 `glob`，在 sandbox 里用 rg 实现，结果截断有上限；
  - `file_edit` 支持一次多处修改；
  - 读后才能写：同一个 turn 里没读过的文件，覆盖写时提示模型先读。
- MCP：
  - 支持 OAuth，token 存进 secret store，按 agent 隔离；
  - 支持在 sandbox 里跑 stdio server（不在 gateway 进程里跑）；
  - 支持 resources 和 prompts；
  - elicitation 走现有的审批收件箱。

---

## H3：拉开差距（8 周以上）

### H3.1 记忆重构

沿用之前记忆系统调研收敛的方向（现状见 [memory-model.md](memory-model.md)）：
- pgvector 加 FTS，用 RRF 融合；
- 记忆写成提炼过的事实，并按双时间维度做 supersede（保留来源和墓碑记录）；
- 压缩前先把值得保留的记忆写出；
- 在热路径之外（空闲时）做整理。

细节另开设计文档，这里只占位并标注依赖：需要 H2.5 的 `compaction.before` 事件。

### H3.2 会话 fork、rewind 与检查点

- `session_events` 已经是 append-only，加一个 `parent_event_id` 就能支持从任意一个事件分叉出一个新会话。
- rewind 等于"分叉 + 切换当前分支"，不删除历史。
- 文件状态的回滚用 sandbox snapshot：e2b 和 daytona 都支持。每个检查点记一个 snapshot id。
- 会话格式加版本号，并配迁移链。
- **多租户。** 只有 owner 能 fork 和 rewind；fork 出来的会话继承原会话的参与者和权限。

### H3.3 托管外部编码 harness（ACP client）

- 作为 H2.1 的一种子 agent 类型：`delegate({ role: 'coder', harness: 'claude-code' | 'codex' | 'pi' })`。
- 在 agent 的 sandbox 里启动目标 harness，用 ACP（Agent Client Protocol）驱动：
  - 发送任务；
  - 接收流式更新和工具调用请求；
  - 目标 harness 申请权限时，映射到 OpenHermit 的审批流程（owner 审批或 H2.2 的审查器）。
- 凭证由出口代理注入（依赖 H3.6），不以明文形式出现在 sandbox 里。
- 收益：LSP、IDE 级编辑、测试循环这些编码能力直接复用，不必自己追。

### H3.4 对外协议：ACP server 与 OpenAI 兼容 API

- **ACP server。** gateway 暴露 ACP 端点，IDE（Zed 等）和其他 harness 可以把一个 OpenHermit agent 当作 ACP agent 使用。
  - 身份映射到 OpenHermit 用户（token 认证）；
  - 会话映射到 OpenHermit 会话；
  - 权限请求映射到审批。
- **OpenAI 兼容 API。** `/v1/chat/completions`（以及 Responses API），`model` 字段对应 agent id。这让现有的 OpenAI 生态客户端可以直接接入。
- 两者都只是 transport adapter，复用现有的会话和 turn 管线，和渠道 bridge 处在同一层。

### H3.5 Agent eval 测试集

- **事故回放。** 把历史事故的转录做成回放测试，固化在 CI 里：
  - MiniMax 2013 wedge 的四种形态
  - 交错的工具结果
  - CJK token 估算
  - 压缩摘要冻结
  - retain 边界低估
- **golden task。** 一组有标准答案的任务，每次升级 pi、换模型或改 ContextPipeline 时跑一遍，输出通过率和成本。
- 回放用录制下来的 provider 响应，不打真实 API；golden task 可选择是否打真实 API。

### H3.6 sandbox 出网策略与 skill 供应链

- **出网。** sandbox 出网走出口代理：
  - 按 agent 配置域名白名单；
  - 凭证在代理处注入，sandbox 里只有占位符。
  - 这样可以从结构上避免 11 月 host sandbox 那类密钥外泄。
- **skill 供应链。**
  - 给 skill 加信任等级（built-in / org / user / third-party）；
  - 安装前扫描，并支持 `verify`；
  - agent 自己写的 skill 由一个 curator 定期整理；
  - 每个 skill 可以作为 `/命令` 调用。

---

## 排期建议

| 周 | 主线 | 并行 |
|---|---|---|
| 1–2 | H0-a、H0-b | H1.3 工具 schema 稳定排序与缓存命中诊断（快速见效） |
| 3–4 | H1.1 队列模式 | H0-c、H1.2-a/b |
| 5–6 | H1.2-c/d、H1.3 其余部分、H1.4 | H0-d |
| 7–10 | H2.5 hooks → H2.1 subagent | H2.6 exec 后台任务 |
| 11–14 | H2.2 审批闭环、H2.4 goal | H2.3 tool search / code-mode、H2.7 |
| 15+ | H3.6 出口代理 → H3.3 → H3.4 | H3.1 记忆重构（H2.5 之后）、H3.2；H3.5 eval 尽早开始（越早越好，可与 H1 并行） |

H3.5 的事故回放建议尽早启动：H0 的拆分需要它作为安全网。

## 有意不做

- LSP、notebook、IDE 插件、TUI 精修：交给被托管的 harness（H3.3）。
- 把 OS 级本地 sandbox（seatbelt、bwrap）作为主路径：我们的安全边界在云 sandbox 的 VM 或容器上。
- 在进程内加载第三方插件：扩展走 webhook 和 MCP。
