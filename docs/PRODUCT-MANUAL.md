# 产品手册：DSH 自动重启与自动恢复（`dsh-auto-restart`）

> 适用 spec：`specs/001-dsh-auto-restart-resume/` · 插件版本：0.1.0 · 目标宿主：DeepSeek Harness 0.2.2-rc.5（Desktop / `dsh web` 共用 profile 机制）
>
> **文档状态（2026-12-20 最终）**：spec 001 实现、隔离验收与评审收敛已完成；唯一未完全满足项为 A6 模型多样性（3 席评审仅 2 个不同模型，verify 13 pass / 1 fail：council-distinct-models，已如实记录）。证据：npm test 85 tests / 84 pass / 1 skip（Windows 跳过 POSIX 权限用例）exit 0；真实进程集成 13/13 exit 0；隔离 DSH 两阶段 E2E PASS 25/25（evidence/e2e/20261220-022442）；workbench 自检 9/9 + 负向 7/7；Desktop 安装脚本仅 DryRun/临时 profile 演练。真实证据以 `specs/001-dsh-auto-restart-resume/evidence.md` 与 `review/council-r2.md` 为准。已知限制见 §9 与 spec §8。

---

## 1. 痛点：为什么需要它

- DSH 的很多插件改动（客户端 bundle、profile 新增 provider、部分宿主模块）安装或升级后**必须重启宿主**才能加载；内置 HMR 只覆盖可热重载的 profile 配置/插件代码，其余变更在 Plugin Manager 里仍是 `restart-required`。
- 重启会打断正在跑的会话、活动子 Agent 和后台任务；目前没有“等所有工作空闲后安全重启”的统一入口。
- 插件测试常分两阶段：阶段 1 需要重启宿主验证加载，阶段 2 要在同一会话继续。没有自动续跑时，人必须守在机器前重启并重新发消息。
- 本功能把三件事串成闭环：**Agent 可调用的重启请求** → **外部 supervisor 等待安全窗口并真实重启宿主** → **新宿主按显式登记表自动投递续跑指令**。

## 2. 功能总览

| 能力 | 说明 |
|---|---|
| 4 个工具 | `dsh_restart`（请求重启，可带续跑指令）、`dsh_resume_register`（只登记续跑）、`dsh_restart_cancel`（取消 pending 请求）、`dsh_restart_status`（观测状态） |
| 活动采集 | 心跳文件记录 `ctx.agents.list().status === 'running'` 的 Agent（含子 Agent）与 `ctx.jobs.list(...)` 中 `running/stopping` 的后台任务 |
| 两种触发模式 | `direct`：除调用者当前 turn 外没有其他活动，本轮结束后经短宽限（默认 2 秒）重启；`deferred`：有活动时登记事件，按“每 5 分钟轮询 + 空闲满 5 分钟”才重启 |
| 外部 supervisor | 独立 Node 进程、detached、单例 lock；按文件协调，无网络、不监听端口；负责 kill 旧进程树、拉起目标、等新宿主 bootId 变化 |
| 显式登记续跑 | 只有 Agent 显式登记**自己会话**的 `session id + continuePrompt` 才会在新宿主 boot 后投递（跨会话 sessionId 返回 `CROSS_SESSION_FORBIDDEN`）；投递主通路 `sessionController.prompt`，回退 `ctx.agents.resume` + `agent.followup` |
| 可观测 / 可取消 | `dsh_restart_status` 返回心跳、请求、轮询记录、登记摘要、supervisor lock 与日志尾；`dsh_restart_cancel` 取消 pending 请求并取消其未续跑登记 |
| 幂等（at-least-once） | 登记条目发送前置 `resuming` 并记录 bootId/hostPid，成功后 `resumed`；同一 hostPid 不重发；若在 resuming 后宿主崩溃，下一次新 hostPid 的 boot 会重投一次（attempts≤2），`continuePrompt` 应幂等 |
| Desktop 安装指引 | `scripts/install-desktop.ps1`（包装 `install-desktop.mjs`），支持 `-DryRun`、`-Uninstall`、`-ProfileDir`、`-LocalPluginsDir`；**本轮不自动修改用户真实 Desktop profile** |
| 隔离验收 | 隔离 `DSH_HOME` + 独立 profile 启动 `dsh web`；凭据仅临时复制到系统 temp 并清理，不打印、不入库；**披露**：会话默认 cwd 仍为用户真实默认工作区（Documents/deepseek-harness/default-workspace），测试仅调用自定义 fixture 工具、未改用户文件 |

## 3. 何时用 / 何时不用

**适合使用**

- 你（Agent）刚改完需要重启宿主才生效的插件/配置，希望自己触发重启，并在重启后让当前会话或指定会话继续完成第二阶段任务。
- 现场还有其他会话/子 Agent/后台任务在跑，希望重启等它们空闲满 5 分钟后再自动执行，而不是现在硬重启。
- 插件两阶段测试、需要无人值守跑完“触发重启 → 验证加载 → 继续执行”的流程。

**不适合使用 / 不要依赖它**

- 期望热加载、不重启就生效：请优先用内置 `@deepseek-ai/dsh-hmr` 支持的场景；本功能不修改 HMR。
- 期望崩溃/错误后的自动恢复最近会话：那是 `dsh-client-auto-continue` 的职责；本功能不做崩溃恢复，也不依赖它。
- 需要远程/跨机重启、多节点编排、Web 控制台：本功能非目标。
- 期望自动修改你的 Desktop profile 或自动重启 Desktop：本轮不自动执行，安装由用户手动运行脚本并重启一次。
- 想绕过宿主审批/沙箱：本功能不绕过任何审批或权限机制。

## 4. 四个工具说明

所有工具由插件通过 `ctx.inject(['tools'], ...)` 调用 `tools.register(def)` 注册，返回 **JSON 文本字符串**（`output.schema = {type:'string'}`，`render` 包装成 text 内容）。参数用 PTC 支持的 JSON Schema 子集（`type/properties/required/description/enum`）。

### 4.1 `dsh_restart`

请求重启 DSH 宿主（用于加载插件改动）。无其他活跃 Agent/后台任务时本轮结束后直接重启；否则登记事件，等轮询确认空闲满窗口后自动重启。可传 `continuePrompt` 在重启后自动续跑本会话。

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `reason` | string | 否 | 重启原因（≤ 2000 字符） |
| `continuePrompt` | string | 否 | 重启后自动发给登记会话的续跑指令；提供即登记恢复；非空且 ≤ 8000 字符（`continuePromptMaxChars`） |
| `sessionId` | string | 否 | 要恢复的会话 id，默认当前会话（调用者从 `exec?.agent?.session?.id ?? exec?.session?.id ?? exec?.agent?.id` 解析） |

返回示例（成功，direct）：

```json
{
  "ok": true,
  "requestId": "req-3f1c...",
  "mode": "direct",
  "active": { "activeCount": 1, "otherActiveAgents": 0, "runningJobs": 0 },
  "resume": { "registered": true, "entryId": "res-...", "sessionId": "session-..." },
  "timing": { "pollIntervalMs": 300000, "idleWindowMs": 300000, "directGraceMs": 2000 },
  "next": "turn-end-then-restart"
}
```

若有其他活动则为 `"mode": "deferred"`、`"next": "poll-wait"`；未提供 `continuePrompt` 且没有未绑定登记时为 `"resume": { "registered": false }`。

错误统一为 `{"ok":false,"error":"CODE: message"}`，例如：`INVALID_ARGS`、`INVALID_PROMPT`、`PROMPT_TOO_LONG`、`NO_SESSION_CONTEXT`、`CROSS_SESSION_FORBIDDEN`（登记了别的会话）、`RESTART_IN_PROGRESS`（重启正在进行，拒绝覆盖）、文件读写错误。

说明：

- 工具只登记即返回，**不会** `await` 重启完成。
- 已有 pending 请求时，新请求会取代旧请求：旧请求标 `superseded`（写 `finishedAt`），旧请求关联的 pending 登记标 `cancelled`；未绑定（`requestId: null`）且 `createdBy` 为当前会话的 pending 登记挂到新请求；如提供 `continuePrompt` 则为当前会话新建/更新登记条目。
- 当前请求已处于 `restarting`（supervisor 正在杀旧宿主/拉起新宿主/等待新 boot）时，再次 `dsh_restart` 返回 `RESTART_IN_PROGRESS`，不覆盖当前请求与登记。
- `sessionId` 只能等于当前会话；登记其他会话返回 `CROSS_SESSION_FORBIDDEN`（防止跨会话 prompt 注入）。
- 整个请求/登记读改写由 request 文件锁串行化（并发调用安全）。
- 调用者自身视为活跃 Agent（即使心跳采集尚未包含它），因此只有调用者时也判定为 `direct` 而不是“无人活跃”。

### 4.2 `dsh_resume_register`

只写恢复登记表，不触发重启。用于“稍后由另一个请求/流程重启后，让这个会话续跑”。

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `continuePrompt` | string | 是 | 重启后发送给该会话的续跑指令（非空，≤ 8000 字符） |
| `sessionId` | string | 否 | 目标会话 id，默认当前会话；必须等于当前会话，否则返回 `CROSS_SESSION_FORBIDDEN` |

返回：`{"ok":true,"id":"res-...","sessionId":"session-...","status":"pending"}`。错误同样为 `{"ok":false,"error":"CODE: message"}`。

### 4.3 `dsh_restart_cancel`

取消当前 pending 的重启请求，并把该请求关联的 pending 登记标为 `cancelled`。

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `requestId` | string | 否 | 要取消的请求 id；缺省取消当前 pending 请求；传入则必须是非空字符串 |

返回示例：

```json
{"ok":true,"cancelled":true,"requestId":"req-...","cancelledResumeEntries":1}
```

无 pending 请求或 id 不匹配时：`{"ok":true,"cancelled":false,"message":"no pending restart request"}`（附 `requestId` 如传入）。`status` 非 `pending`（如已在 `restarting`）时不会取消，返回 `cancelled:false`。

### 4.4 `dsh_restart_status`

无参数。返回：

```json
{
  "ok": true,
  "homeDir": "C:/Users/<user>/.dsh/auto-restart",
  "heartbeat": { "...": "heartbeat.json 内容或 null" },
  "heartbeatFresh": true,
  "request": { "...": "request.json 内容或 null" },
  "registry": {
    "pending": 0, "resuming": 0, "resumed": 1, "failed": 0, "cancelled": 0,
    "entries": [{ "id": "res-...", "requestId": "req-...", "sessionId": "session-...", "status": "resumed", "resumedAt": 1700000000000, "error": null, "continuePrompt": "截断到 200 字符" }]
  },
  "supervisor": { "lockAlive": true, "pid": 123, "logTail": ["{...JSONL 行...}"] }
}
```

其中 `heartbeatFresh` 依据 `heartbeat.updatedAt` 与 `heartbeatStaleMs`（默认 5000ms）计算；`logTail` 为 `supervisor.log` 末 10 行（最多 64KB）。

### 4.5 参数校验规则

- 必填字符串非空；`continuePrompt` > `continuePromptMaxChars`（默认 8000）返回 `PROMPT_TOO_LONG`；可选字符串有长度上限（`reason` 2000、`sessionId`/requestId 512）。
- `dsh_restart` / `dsh_resume_register` 需要调用会话上下文；取不到返回 `NO_SESSION_CONTEXT`。`dsh_restart_status` / `dsh_restart_cancel` 不需要。
- 所有文件操作失败返回 `{ok:false,error:"CODE: message"}`，不抛未捕获异常。

## 5. 行为语义

### 5.1 活动定义

`active` = 以下两类集合的并集：

1. `ctx.agents.list()` 中 `status === 'running'` 的 live Agent（含子 Agent；`origin` 区分 `root` / `subagent`）。
2. `ctx.jobs.list()` 中状态为 `running` 或 `stopping` 的后台任务（插件对每个 agent 调用 `ctx.jobs.list(agent.id)`，再对 `ctx.jobs.list()` 取无主任务，按 id 去重）。

心跳文件 `heartbeat.json` 记录：`activeAgents`、`runningJobs`、`activeCount`、`lastActivityAt`、`quietSince`（`activeCount > 0` 时为 `null`；降为 0 时记当时时刻）、`bootId`、`hostPid`、`killPid`、`targetKind`、`services` 等。写入时机：apply 后立即写一次、每 `heartbeatIntervalMs`（默认 500ms）写一次、`agent/status` 事件或 jobs 变化后尽快写；写失败不抛，记 `plugin.log`。

### 5.2 direct 与 deferred

| 模式 | 触发条件 | 决策规则（`shared/timing.mjs` 的 `evaluateRestart`） |
|---|---|---|
| `direct` | 除 caller 外没有其他 running agent，且没有 running/stopping 后台任务（`otherActiveAtRequest === 0 && runningJobs === 0`） | supervisor 观察到心跳新鲜、宿主存活、`activeCount === 0` 且 `now - quietSince >= directGraceMs`（默认 2000ms）时重启；否则等待（reason: `active` / `grace` / `no-heartbeat` / `host-not-alive`） |
| `deferred` | 存在其他活跃 Agent 或运行中后台任务 | `nextPollAt = createdAt + pollIntervalMs`（默认 300000ms = 5 分钟）；仅当 `now >= nextPollAt` 才评估并记录一条 poll：若 `activeCount > 0` → `wait (activity)`；若 `activeCount === 0` 且 `now - quietSince >= idleWindowMs`（默认 300000ms = 5 分钟）→ `restart (idle-window-met)`；否则 `wait (idle-window-not-met)` 并推进到下一个轮询网格点（`createdAt + n × pollIntervalMs`，严格大于 now） |

要点：

- 空闲窗口不是“活动结束后 5 分钟立即重启”，而是“**轮询点**上确认无任何活动且已连续空闲 ≥ 5 分钟才重启”；轮询间隔与空闲窗口默认都是 5 分钟。
- 活动期间到达的轮询点只记录 `restart=false` 的 poll，不重启。
- 取消 / superseded / 终态（`completed/failed/cancelled/superseded`）请求不会被重启；`restarting` 期间 supervisor 只推进当前重启流程并忽略新决策，新 `dsh_restart` 被拒绝（`RESTART_IN_PROGRESS`）。
- 心跳不新鲜（默认 `updatedAt` 超过 5000ms）、宿主非存活、或心跳 `services.jobs=false`（后台任务不可观测）时只等待，不决策重启。
- supervisor 在 `restarting` 中途崩溃：新 supervisor 启动时自动接管（新宿主已就绪→补 completed；否则补 kill/launch；已持久化且存活的 launchPid 不重复启动）。
- kill 前会重读心跳并核对进程镜像名（`tasklist`/`ps`），不匹配则 `failed/IDENTITY_MISMATCH` 且不杀任何进程。

### 5.3 默认配置

状态目录默认 `$DSH_HOME/auto-restart`（`DSH_HOME` 未设时 `~/.dsh/auto-restart`），可用 `DSH_AUTO_RESTART_HOME` 覆盖。`config.json` 首次由插件生成；已存在时保留自定义的 target 与数值，只补缺省字段。

| 配置键 | 默认值 | 含义 |
|---|---|---|
| `pollIntervalMs` | 300000 | deferred 轮询间隔（5 分钟） |
| `idleWindowMs` | 300000 | 判定安全重启所需的连续空闲窗口（5 分钟） |
| `directGraceMs` | 2000 | direct 模式下本轮结束后的短宽限 |
| `heartbeatIntervalMs` | 500 | 心跳写入周期 |
| `readyTimeoutMs` | 120000 | 拉起目标后等待新宿主 bootId 的超时；超时记 `failed` |
| `heartbeatStaleMs` | 5000 | 心跳新鲜度阈值 |
| `registryMaxEntries` | 100 | 登记表上限；超限裁剪最旧终态条目 |
| `continuePromptMaxChars` | 8000 | 续跑指令最大长度 |
| `target` | 由插件按进程派生或安装脚本/用户预写 | `{command,args,cwd,env,kind}`；派生规则见技术手册 |

测试/部署可用环境变量缩短间隔：`DSH_AUTO_RESTART_POLL_MS`、`DSH_AUTO_RESTART_IDLE_MS`、`DSH_AUTO_RESTART_GRACE_MS`、`DSH_AUTO_RESTART_HEARTBEAT_MS`、`DSH_AUTO_RESTART_READY_TIMEOUT_MS`、`DSH_AUTO_RESTART_HEARTBEAT_STALE_MS`、`DSH_AUTO_RESTART_TARGET_JSON`（整体覆盖 target）、`DSH_AUTO_RESTART_NO_SPAWN=1`（插件不自动拉起 supervisor，供测试/手动控制）。

### 5.4 登记恢复

新宿主启动后，插件在 boot 阶段异步执行 `resumePendingOnBoot`（不阻塞 `apply`，同一 `bootId` 只执行一次）：

1. 仅当 `request.json` 存在且 `status` 属于 `{restarting, completed}` 时，处理 `entry.status === 'pending' && entry.requestId === request.id` 的条目。
2. 发送前把条目置 `resuming` 并记录 `bootId`/`hostPid`（写回 registry）。同一 `hostPid` 不重复投递；若宿主在 `resuming` 后、`resumed` 前崩溃，下一次新 hostPid 的 boot 会再次认领并重投同一指令（at-least-once，attempts≤2），因此续跑指令应幂等。
3. 主通路：`sessionController.prompt({requestId, sessionId, mode:'queue', content:[{type:'text', text: continuePrompt}]}, AbortSignal.timeout(30000))`；宿主会解析冷会话并挂载原 preset/模型。
4. 回退：`ctx.agents.get(sessionId)`，无则 `ctx.agents.resume(...)`（带当前 default model / preset mount），再 `agent.followup(createUserMessage(...))`（需要能解析 `@deepseek-ai/dsh-llm`；否则记 `failed`）。
5. 成功写 `resumed`（`resumedAt/hostPid/bootId`）；失败写 `failed`（`error`，`attempts` 记录，按契约允许一次重试）。
6. 没有对应重启请求的 pending 条目**不清空、不发送**，等待下次合法重启；未登记会话不恢复；不修改已有会话事件内容，只追加 user 消息。

### 5.5 状态目录文件

| 文件 | 写入方 | 用途 |
|---|---|---|
| `config.json` | 插件首次生成（不覆盖已有 target） | 轮询/空闲/宽限/target 等配置 |
| `heartbeat.json` | 插件 | 活动快照、`bootId`、`hostPid`、`killPid`、`quietSince` 等 |
| `request.json` | 插件创建；supervisor 驱动状态 | 重启请求、poll 记录、restart 进度 |
| `resume-registry.json` | 插件写；supervisor 只读/不修改（恢复只由新宿主插件完成） | 恢复登记条目 |
| `supervisor.lock` | supervisor | 单例锁（pid/startedAt）；死 pid 可接管 |
| `plugin.log` / `supervisor.log` | 各自写入 | JSONL 日志（只记元数据；prompt 文本可截断到 200 字符） |
| `host-out.log` / `host-err.log` | supervisor 拉起目标时追加 | 新宿主 stdout/stderr |

JSON 文件使用“同目录临时文件 + rename”原子写（Windows 瞬态锁重试），读时容忍 ENOENT/解析失败；跨进程读改写用 sidecar 文件锁（`*.mutex`，`O_EXCL` 创建，超时/陈旧锁处理）。

## 6. 两阶段测试推荐流程（示例）

> 该两阶段流程已在隔离 DSH 实测通过（`evidence/e2e/20261220-022442`，PASS 25/25，阶段 2 自动续跑写标记并回复 `PHASE2_COMPLETE`）；命令见 §6 末尾。

**准备（隔离环境，不碰真实 Desktop profile）**

- 使用临时 `DSH_HOME`（系统 temp，非仓库）与独立 profile（如 `--from-default-profile web`）；需要真实模型时仅在测试期间把凭据临时复制到临时目录，结束删除，不打印、不提交。
- 插件包（`dsh-auto-restart`）安装到隔离 profile，并装好测试 fixture（提供安全 `e2e_phase_mark` 工具，不触发审批，只向 `E2E_MARKER_FILE` 追加 JSON 行）。

**阶段 1（触发并登记续跑）**

- 在隔离 DSH 会话里让 Agent 执行一次需要重启的任务，然后调用 `dsh_restart`，例如：

```json
{
  "reason": "load plugin change staged for phase 2",
  "continuePrompt": "第二阶段：调用 e2e_phase_mark 工具，phase=2，note=resumed-after-restart，然后确认标记已写入。",
  "sessionId": "session-<id>"
}
```

- 若现场没有其他活动，返回 `mode: direct`、`next: turn-end-then-restart`；Agent 本轮结束后，supervisor 在宽限（默认 2s）后 kill 旧宿主进程树并拉起目标。若有其他活动，返回 `mode: deferred`、`next: poll-wait`，之后按每 5 分钟轮询 + 空闲满 5 分钟等待。
- 可用 `dsh_restart_status` 查看请求、心跳、poll 记录与登记条目。

**重启与恢复**

- 旧宿主退出、新宿主启动后写新 `bootId` 的 `heartbeat.json`；supervisor 确认 `bootId !== oldBootId && updatedAt >= launchStart` 后写 `request.status = completed`。
- 新宿主插件在 boot 阶段读 `resume-registry.json`，只处理绑定该已重启请求的 `pending` 条目：置 `resuming` → `sessionController.prompt` 投递续跑指令 → `resumed`。

**阶段 2（自动续跑）**

- 登记会话自动收到 `continuePrompt` 作为用户消息，Agent 继续执行并调用 fixture 工具写标记。
- 验收点：标记文件存在且内容正确；会话持久化日志含续跑用户消息；`hostPid`/`bootId` 变化；全程无人工输入。

**建议运行的命令（与 quickstart.md 一致）**

```powershell
cd C:\Git-repo-AI\6_Dev\DSH_Plugin\dsh-auto-restart
npm test
node test/e2e/run-e2e.mjs
```

`npm test` 对应 `node --test "test/*.test.mjs"`（单元测试）；`node test/e2e/run-e2e.mjs` 创建临时 `DSH_HOME`、初始化 `e2e` profile、安装插件与 fixture、启动 `dsh web`、驱动阶段 1、等待自动重启与阶段 2 标记、输出 evidence JSON 与截图、清理临时目录。**实现与实测均已完成：最新 PASS 证据见 `specs/001-dsh-auto-restart-resume/evidence/e2e/20261220-022442/`（25/25 步，hostPid 73680→15384）。**

若隔离环境模型不可用（凭据/网络）：记录真实错误，可退回无 LLM 的宿主夹具验证插件投递/重启路径，并明确标注“未验证真实模型续跑”，不冒充通过。

## 7. 状态、取消与排错

**查看状态**

1. 优先调用 `dsh_restart_status`：看 `heartbeatFresh`、`request.status` 与 `polls`、`registry` 各状态计数、`supervisor.lockAlive` 与 `logTail`。
2. 或直接看状态目录 `~/.dsh/auto-restart/`（或 `DSH_AUTO_RESTART_HOME`）：`request.json`、`resume-registry.json`、`heartbeat.json`、`supervisor.log`、`plugin.log`、`host-out.log`、`host-err.log`。

**取消**

- 调用 `dsh_restart_cancel`（可传 `requestId`）。仅 `pending` 请求可取消；成功后关联的未续跑登记置 `cancelled`，不再投递。已进入 `restarting` 的请求不能取消。

**常见问题排查**

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 找不到 4 个工具 | 插件未装入 profile，或安装后未重启宿主 | 检查 profile `package.json` 的 `dependencies` 与 `dsh.profile.bundles`；完全退出并重启宿主一次 |
| `dsh_restart` 返回 `NO_SESSION_CONTEXT` | 工具调用缺少 `exec.agent.session.id` | 从真实会话内调用；不要脱离会话上下文 |
| 返回 `mode: deferred` 但一直没重启 | 现场仍有 running Agent/后台任务；或空闲未满 5 分钟；或还没到下一个 5 分钟轮询点 | 用 `dsh_restart_status` 看 `heartbeat.activeAgents/runningJobs` 与 `polls`；必要时缩短测试环境变量间隔 |
| `dsh_restart_status` 显示 `heartbeatFresh: false` | 插件未运行、心跳写失败或宿主卡住；或 `heartbeatStaleMs` 太短 | 看 `plugin.log`；确认宿主进程存活；检查状态目录权限 |
| `supervisor.lockAlive: false` | supervisor 未启动或已退出 | 看 `supervisor.log`、`plugin.log` 的 `supervisor.start_failed`；确认 `DSH_AUTO_RESTART_NO_SPAWN` 未设为 1；插件会在约 5 秒间隔重试保活 |
| 请求卡在 `restarting` 后变 `failed` | 拉起目标失败或 `readyTimeoutMs` 内未出现新 bootId 的 heartbeat | 看 `request.restart.error`、`host-err.log`；检查 `config.json` 的 `target`（命令/参数/cwd/env）；修复后重新调用 `dsh_restart` |
| 重启后没有收到续跑消息 | 未登记 `continuePrompt`；或登记条目未绑定到 `restarting/completed` 请求；或投递失败 | 看 `resume-registry.json` 条目状态（`pending` 未发送 / `failed` 附 error）；看 `plugin.log` 的 `resume.*` 事件；重新登记并在下次重启后重试 |
| 重启后消息重复发送 | 误以为会重复；实际同一 bootId 只执行一次、`resumed` 不再处理 | 检查条目是否为 `resumed`；若同会话有多个 pending 条目会各发送一次，登记时注意勿重复登记 |
| `dsh_restart_cancel` 返回 `cancelled:false` | 没有 pending 请求，或 `requestId` 不匹配，或请求已进入 `restarting` | 用 `dsh_restart_status` 确认当前 `request.id` 与状态 |
| 隔离 e2e 模型调用失败 | 临时 home 未带可用凭据或网络不可用 | 按第 6 节处理：记录真实错误，标“未验证真实模型续跑”，不要伪造通过 |
| 审批拦截自定义工具/写操作 | 宿主审批策略不允许 | 使用 fixture 提供的不触发审批的安全工具；必要时在隔离 profile 调整权限；**不绕过审批** |

## 8. Desktop 安装步骤（由用户手动执行；本轮未执行）

> 脚本：`dsh-auto-restart/scripts/install-desktop.ps1`（PowerShell 5.1 兼容包装器），内部调用 `scripts/install-desktop.mjs`（Node ≥ 22）。**本轮只对临时假 profile 做过 DryRun/Install/Uninstall 演练（evidence.md E3），未触碰真实 Desktop profile。**

### 8.1 先 DryRun

```powershell
pwsh -File C:\Git-repo-AI\6_Dev\DSH_Plugin\dsh-auto-restart\scripts\install-desktop.ps1 -DryRun
```

DryRun 只打印将执行的操作，不修改任何文件。请核对输出的 `profile dir`（默认 `%USERPROFILE%\.dsh\profiles\desktop`）、`local plugins dir`（默认 `%USERPROFILE%\.dsh\local-plugins`）与 `source dir`。

演练临时 profile（不影响真实 Desktop）：

```powershell
pwsh -File C:\Git-repo-AI\6_Dev\DSH_Plugin\dsh-auto-restart\scripts\install-desktop.ps1 -DryRun -ProfileDir <临时profile目录> -LocalPluginsDir <临时local-plugins目录>
# 确认 DryRun 输出无误后再去掉 -DryRun 演练安装
pwsh -File C:\Git-repo-AI\6_Dev\DSH_Plugin\dsh-auto-restart\scripts\install-desktop.ps1 -ProfileDir <临时profile目录> -LocalPluginsDir <临时local-plugins目录>
# 演练卸载
pwsh -File C:\Git-repo-AI\6_Dev\DSH_Plugin\dsh-auto-restart\scripts\install-desktop.ps1 -Uninstall -DryRun -ProfileDir <临时profile目录> -LocalPluginsDir <临时local-plugins目录>
```

### 8.2 正式安装

```powershell
pwsh -File C:\Git-repo-AI\6_Dev\DSH_Plugin\dsh-auto-restart\scripts\install-desktop.ps1
```

脚本执行的实际动作（见 `install-desktop.mjs`）：

1. 校验源目录：存在 `package.json` 且 `name === "dsh-auto-restart"`，并包含 `index.js`、`cordis.patch.yml`、`src/plugin/index.mjs`、`src/supervisor/main.mjs`。
2. 若 `%USERPROFILE%\.dsh\local-plugins\dsh-auto-restart` 已存在，先改名为 `dsh-auto-restart.bak-<stamp>`；再把源目录的 `package.json / index.js / cordis.patch.yml / README.md` 以及 `src/`、`scripts/` **复制**到该目录（这是安装副本，不随源码自动更新；更新源码后重新执行安装）。
3. 读取 `<profile>\package.json`，先备份为 `package.json.bak-<stamp>-dsh-auto-restart`，然后写入：
   - `dependencies["dsh-auto-restart"] = "link:<local-plugins/dsh-auto-restart 的正斜杠路径>"`
   - `dsh.profile.bundles` 追加 `"dsh-auto-restart"`（已存在则不重复）
4. 在 `<profile>\node_modules\dsh-auto-restart` 创建指向 `%USERPROFILE%\.dsh\local-plugins\dsh-auto-restart` 的 junction（若已有同名链接且目标相同则跳过；若是链接则替换；若是非链接目录则改名备份后创建）。

完成后：**完全退出 DeepSeek Harness 桌面应用并重新启动一次**，让新宿主加载插件；之后 4 个工具 `dsh_restart / dsh_resume_register / dsh_restart_cancel / dsh_restart_status` 应可用。状态与日志在 `%USERPROFILE%\.dsh\auto-restart`（可用 `DSH_AUTO_RESTART_HOME` 覆盖）。

### 8.3 卸载 / 回滚

```powershell
# 可先加 -DryRun 预览
pwsh -File C:\Git-repo-AI\6_Dev\DSH_Plugin\dsh-auto-restart\scripts\install-desktop.ps1 -Uninstall
```

`-Uninstall`（即 `--uninstall`）会：从 profile `package.json` 删除 `dependencies["dsh-auto-restart"]` 与 `dsh.profile.bundles` 中的条目并先备份 `package.json.bak-<stamp>-dsh-auto-restart`；移除 `node_modules\dsh-auto-restart` 链接（若非链接则警告并保留）；把 local-plugins 中的插件副本改名为 `dsh-auto-restart.bak-<stamp>`；提示完全退出并重启 DeepSeek Harness。

手动回滚（脚本失败或需要完全恢复时）：

1. 完全退出 DeepSeek Harness。
2. 用 `<profile>\package.json.bak-<stamp>-dsh-auto-restart` 覆盖 `<profile>\package.json`。
3. 删除 `<profile>\node_modules\dsh-auto-restart`（仅当它是链接/junction，不要删真实目录）。
4. 重命名或删除 `%USERPROFILE%\.dsh\local-plugins\dsh-auto-restart`（及对应 `.bak-*` 如需彻底清理）。
5. 重新启动 DeepSeek Harness。

## 9. 安全边界与限制

- **不绕过审批/沙箱**：本功能只登记文件、等待、重启并投递消息；不修改宿主审批策略、不提升权限、不代替用户批准操作。工具调用仍受宿主审批与沙箱约束。
- **只本地文件**：插件与 supervisor 只读写状态目录（`$DSH_HOME/auto-restart`）、profile 配置（仅安装/卸载脚本），不调用外部网络、不监听公共端口；supervisor 仅通过文件协调。
- **不自动改 Desktop profile（本轮）**：安装脚本由用户手动执行；本轮验收只在临时 `DSH_HOME`/临时 profile 演练；不读写真实 Desktop 会话与记忆。
- **凭据**：不提交、不打印 token/密钥/凭据；e2e 如需模型凭据只临时复制到系统 temp 并在结束时清理；日志只记元数据，prompt 文本可截断到 200 字符。
- **与 `dsh-hmr` 的关系**：`@deepseek-ai/dsh-hmr` 在宿主提供 `profileContext` 且 profile 允许时可重载插件代码与 profile 配置（Plugin Manager 对支持的 profile 返回 `application: 'applied'`，其余 `restart-required`）。本功能**不修改也不替代 HMR**；HMR 不负责“等所有 Agent 空闲后重启 + 显式登记续跑”。本 spec 不声称“DSH 完全没有热加载”。
- **与 `dsh-client-auto-continue` 的关系**：已装第三方 `dsh-client-auto-continue` 0.21.1 实现“宿主重启后自动恢复最近 15 分钟内被打断的会话”。本功能**不依赖、不修改**它；差异是本功能为**显式登记**（session + 续跑指令）+ **可触发、可等待、可观测的安全重启**，即使原会话不是被打断状态也能按登记表拉起。
- **其他限制**：
  - supervisor 拉起目标超时（`readyTimeoutMs` 默认 120 秒）会把请求记为 `failed` 并停止本次重试，不会无限重拉；修复目标后需重新发起请求。
  - Desktop 重启会终止 Electron 主进程树（`killPid = process.ppid`），正在运行的其他会话/任务应在活动判定为空闲后才执行；direct 模式要求现场确实无其他活动。
  - 不实现远程/跨机重启、多节点编排、Web 控制台；不替代崩溃错误恢复。
  - 插件首次生成的 `config.json` 会保留已有 target；`DSH_AUTO_RESTART_TARGET_JSON` 仅在运行时覆盖 target。
  - 已知限制与残余风险见 `specs/001-dsh-auto-restart-resume/spec.md` §8、`review/self-review.md` §5、`docs/TECHNICAL-MANUAL.md` §11；本手册与 evidence.md 已同步最终状态。

## 10. FAQ

**Q1：它和 DSH 自带的 HMR 冲突吗？**
不冲突。HMR 能热重载的场景优先用 HMR；需要重启宿主才能加载的变更或需要“重启后续跑”的两阶段流程，用本功能。两者可以共存。

**Q2：它会自动续跑所有会话吗？**
不会。只续跑 Agent 显式登记（`continuePrompt` 或 `dsh_resume_register`）且绑定了合法重启请求的 `pending` 条目；未登记会话不会收到消息。

**Q3：为什么我调用了 `dsh_restart` 但没有立刻重启？**
若现场有其他活动，请求是 `deferred`：supervisor 只在每 5 分钟轮询点、且确认无任何活动并连续空闲满 5 分钟后才重启。无其他活动时是 `direct`：等你这轮结束 + 短宽限（默认 2 秒）后重启。

**Q4：重启后消息会重复发送吗？**
语义为 at-least-once：发送前条目置 `resuming` 并记录 bootId/hostPid，成功后 `resumed`；同一 hostPid 不会重发。若宿主在 `resuming` 后、`resumed` 前崩溃，下一次新 hostPid 的 boot 会重投同一 `continuePrompt` 一次（attempts≤2）。因此续跑指令必须设计为幂等；若不希望重复执行，请在指令里写“先检查标记/幂等执行”。同会话存在多条 pending 登记会各发送一次——不要重复登记。

**Q5：我能取消已发起的重启吗？**
能，只要请求仍是 `pending`：调用 `dsh_restart_cancel`；关联的未续跑登记会一并置 `cancelled`。已进入 `restarting` 的请求不能取消。取消是**宿主级全局控制**：任何可调用工具的会话都能取消当前 pending 请求（请求保留 `requestedBy` 供审计）；单用户本地模式下可接受。

**Q6：工具返回里的 `next` 是什么意思？**
`turn-end-then-restart` = direct 模式，当前 turn 结束后很快重启；`poll-wait` = deferred 模式，等待后续轮询窗口。

**Q7：状态目录在哪？可以改吗？**
默认 `$DSH_HOME/auto-restart`（`DSH_HOME` 未设时 `~/.dsh/auto-restart`）；可用 `DSH_AUTO_RESTART_HOME` 覆盖；配置也可在 `config.json` 中调整（测试可用环境变量缩短间隔）。

**Q8：安装脚本会改我的 Desktop 吗？**
只有你手动运行脚本（且不带 `-DryRun`）才会改对应 profile；脚本先备份 `package.json`，支持 `-Uninstall` 与手动回滚。本轮验收没有触碰真实 Desktop profile。

**Q9：它会打印我的提示词或凭据吗？**
不会打印凭据；日志只记元数据，`continuePrompt` 在日志/状态摘要中最多截断到 200 字符。请不要把密钥写进 `continuePrompt`。

**Q10：插件更新后安装副本会自动更新吗？**
不会。安装脚本把插件复制到 `%USERPROFILE%\.dsh\local-plugins\dsh-auto-restart` 并建 junction；源码更新后需要重新执行安装脚本（旧副本会备份为 `.bak-<stamp>`）并重启宿主。

---

## 附：最终验证状态（2026-12-20）

| 项 | 状态 | 依据 |
|---|---|---|
| 研究/规格/共享模块单测 | 已执行 | evidence.md E1–E2；共享 13 tests（12 pass + 1 skip：Windows 跳过 POSIX 权限用例）exit 0 |
| Desktop 安装脚本演练 | 已执行（真实 Desktop 只读 DryRun：hash 不变；临时 profile Install/Uninstall exit 0） | evidence.md E3；未安装到真实 Desktop profile |
| supervisor / plugin 单测 | 通过 | supervisor 25/25；plugin 47/47；全量 npm test 85 tests / 84 pass / 1 skip / 0 fail，exit 0（E4） |
| 真实进程集成测试 | 通过 13/13，exit 0 | test/integration/run-integration.mjs（E5） |
| 隔离 DSH 两阶段 E2E | PASS 25/25，exit 0 | evidence/e2e/20261220-022442/evidence.json（E5） |
| workbench / 截图 / 浏览器检查 | 通过 | check-workbench 9/9 + self-test 7/7；docs/screenshots/（E5/T008） |
| 自我 Review / 三席 Council R1+R2 | 完成但 A6 部分满足：3 席评审仅 2 个不同模型（deepseek-v4-pro、deepseek-flash）；第三不同模型路由受外部限制（见 review/council-r1-minimal.md 披露） | T015–T017；review/self-review.md、council-r1-*.md、council-r2.md |
| 验收脚本 verify / 版本化交付 v1 | verify 13 pass / 1 fail（FAIL=council-distinct-models，A6 模型多样性）；negative 预期 exit 1；deliverables/v1 含 89 文件+MANIFEST，27 链接无断链 | evidence/verify-report.json、verify-negative-report.json、deliverables/v1/README.md |
