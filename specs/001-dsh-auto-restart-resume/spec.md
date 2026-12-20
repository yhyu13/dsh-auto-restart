# Feature Specification: DSH 自动重启与会话自动恢复（插件开发热重启替代方案）

- **Feature**: 001-dsh-auto-restart-resume
- **Created**: 2026-12-19
- **Status**: Draft → Implemented（实现后更新）
- **Target host**: DeepSeek Harness 0.2.2-rc.5（本机安装版；Web / Desktop 共用 profile 机制）
- **Workspace**: `C:\Git-repo-AI\6_Dev\DSH_Plugin`

## 1. 背景与问题

DSH 的很多插件（客户端 bundle、profile 新增 provider、部分宿主模块）安装或升级后需要重启宿主才能加载；目前没有对"重启后继续未完成工作"的统一方案。插件测试任务常分两阶段：第一阶段需要重启宿主验证加载，第二阶段要在同一会话继续执行。若没有自动重启与自动恢复，人必须守在电脑前手动重启并重新发消息。

### 1.1 前提核对（与现有能力的关系）

- DSH 0.2.2-rc.5 已自带 `@deepseek-ai/dsh-hmr`：当宿主提供 profileContext 且 profile 允许时，可重载插件代码与 profile 配置；Plugin Manager 对支持 HMR 的 profile 返回 `application: 'applied'`，其余返回 `restart-required`（`no-hmr`）。但仍有大量变更要求重启，且 HMR 不做"等所有 Agent 空闲后重启 + 自动续跑"。
- 已装第三方插件 `dsh-client-auto-continue` 实现"宿主重启后自动恢复最近 15 分钟内被打断的会话"。我们不复用它作为依赖，也不修改它；差异：本功能是**显式登记**（session + 续跑指令）+ **可触发、可等待、可观测的安全重启**，并支持重启后按登记表拉起会话（即使原会话不是被打断状态）。
- 结论：本 spec 不声称"DSH 完全没有热加载"；本功能解决的是 HMR/重启边界上的安全重启与显式登记续跑。此前提写入文档，供用户判断是否还需要 DSH hmr 配置建议。

## 2. 目标（User Stories）

- **US1（Agent 自己触发重启）**：作为插件开发 Agent，我调用 `dsh_restart` 工具即可请求重启宿主；如果现场没有别的 Agent 在工作，宿主在本轮结束后尽快重启；如果有别的 Agent 在工作，请求被登记为待重启事件，之后自动等待并在安全窗口重启。
- **US2（安全等待）**：作为宿主使用者，重启不能打断正在跑 turn 的会话、活动子 agent 或后台任务；重启器每 5 分钟轮询一次，只在一次轮询中确认「无任何活动且已连续空闲至少 5 分钟」后执行重启（无其他活动时允许直接路径）。
- **US3（显式登记续跑）**：作为触发重启的 Agent，我在重启前登记要恢复的会话（session id + 续跑指令）；宿主重启后，新宿主自动把这些会话唤醒并把续跑指令作为用户消息投递，会话继续完成第二阶段任务，无需人工输入。
- **US4（可观测、可取消）**：作为 Agent/运维者，我可以通过 `dsh_restart_status` 看到活动快照、待重启事件、轮询记录、恢复登记及结果；可用 `dsh_restart_cancel` 取消待重启事件及关联的未续跑登记。
- **US5（隔离验收 + Desktop 安装指引）**：作为 DSH 用户，我在隔离 profile 中验收该机制；同时获得一个不直接改动我 Desktop profile 的安装脚本/指引，由我决定何时安装。
- **US6（spec 驱动协作）**：作为用户，我要看到 speckit 产物、mermaid 依赖图、session 并行计划、进度图/表格、不同模型三席对抗评审、单文件 HTML workbench、产品/技术手册、handoff 文档与完整验收证据。

## 3. 功能需求（MUST）

- **R1 触发工具**：插件在宿主注册 4 个工具（PTC 兼容 schema）：`dsh_restart`、`dsh_resume_register`、`dsh_restart_cancel`、`dsh_restart_status`。参数校验失败返回可读错误。
- **R2 请求语义**：`dsh_restart({reason?, continuePrompt?, sessionId?})`：
  - 默认 caller 为当前会话；若提供 `continuePrompt`（或在 `dsh_resume_register` 中登记过），写入恢复登记表。
  - 若除 caller 当前 turn 外无其他活动（其他 running agent、活动子 agent、运行中后台任务）→ 请求模式 `direct`：caller turn 结束后，经短宽限（默认 2s）由 supervisor 重启。
  - 否则 → 请求模式 `deferred`：登记事件；supervisor 每 `pollIntervalMs`（默认 300000ms）轮询；只有在某次轮询时 activeCount=0 且 `now - quietSince >= idleWindowMs`（默认 300000ms）才重启；否则记一次轮询继续等。
  - 已有 pending 请求时，新请求取代旧请求（旧请求标 superseded，旧请求关联的 pending 登记一并取消或迁移，文档明确规定：取消旧的未续跑登记，新请求重新登记）。
- **R3 活动定义**：active = `ctx.agents.list()` 中 `status === 'running'` 的 live agent（含子 agent） ∪ `ctx.jobs.list()` 中状态为 running/stopping 的后台任务。插件监听 `agent/status` 与 turn 事件 + 定时采样 jobs，维护 heartbeat：
  - `activeAgents: [{id, origin}]`、`runningJobs: [{id, kind, ownerSessionId?}]`、`activeCount`、`lastActivityAt`、`quietSince`（activeCount>0 时为 null）。
- **R4 supervisor**：外部独立 Node 进程（detached，宿主退出后仍存活，重启宿主后继续管理下一轮）：
  - 单例（lock 文件，含 pid/startedAt；死 pid 可接管）。
  - 读取 heartbeat/request/registry 文件（状态目录默认 `$DSH_HOME/auto-restart`，支持 `DSH_AUTO_RESTART_HOME` 覆盖）。
  - 周期 tick（≤1s）观察文件；deferred 的决策点仅在轮询点（requestedAt + n·pollIntervalMs），direct 决策点为 active=0 且 quiet 宽限已过。
  - 执行重启：按配置/环境选择目标（Desktop：Electron 主进程树；CLI/Web：当前宿主进程树），Windows 用 `taskkill /PID <pid> /T /F`，POSIX 用 SIGTERM→SIGKILL；等待旧进程退出后按目标命令重新拉起；通过 heartbeat bootId/hostPid 变化确认新宿主就绪（超时记失败并停止重试）。
  - 日志 JSONL：`supervisor.log`（启动、tick、poll 结果、决策、kill、launch、ready、失败）。
  - 绝不调用外部网络，不监听公共端口（仅文件协调；如需状态输出写文件）。
- **R5 恢复**：新宿主启动后，插件在 boot 阶段（同一 bootId 只执行一次）读取恢复登记表：
  - 只恢复 `status === 'pending'` 且关联请求处于 `restarting`/`completed` 的条目；若没有相应重启请求则不清空也不发送（等待下次合法重启）。
  - 使用宿主 `ctx.sessionController.prompt({requestId, sessionId, mode:'queue', content:[{type:'text', text: continuePrompt}]}, signal)` 投递（宿主会解析冷会话并挂载原 preset/模型）；若服务不可用则回退 `ctx.agents.resume` + `agent.followup(createUserMessage(...))`。
  - 幂等：发送前将条目置 `resuming` 并记录 bootId/hostPid，成功后 `resumed`（at/hostPid/bootId），失败 `failed`（error，可重试一次）。
  - 不恢复未登记会话；不修改已有会话事件内容（只追加 user/message）。
- **R6 可观测状态**：`dsh_restart_status` 返回 heartbeat、当前/最近请求、轮询记录、登记表摘要、supervisor lock 与日志尾；文件路径明确。
- **R7 恢复登记工具**：`dsh_resume_register({continuePrompt, sessionId?})` 只写登记表；`dsh_restart_cancel({requestId?})` 取消 pending 请求并把其 pending 登记标 cancelled。
- **R8 插件生命周期**：`apply(ctx, config)` 不阻塞宿主启动；用 `ctx.effect`/disposers 清理定时器与监听；服务不存在时降级而不抛；插件加载后确保 supervisor 运行（若 lock 无活 pid 则 detached 启动）。
- **R9 配置**：插件 config 与 supervisor config 支持：homeDir、pollIntervalMs、idleWindowMs、directGraceMs、heartbeatIntervalMs、readyTimeoutMs、target（command/args/cwd/env）；默认见 R2。测试用环境变量缩短间隔（`DSH_AUTO_RESTART_POLL_MS` 等），生产默认 5 分钟。
- **R10 安装指引**：提供 Desktop 安装脚本（PowerShell）与卸载/回滚说明；脚本支持 `-DryRun` 与 `-ProfileDir` 指向测试 profile，验收只对临时 profile 演练；不自动执行 Desktop 安装。
- **R11 两阶段测试场景**：隔离 DSH 中，测试 fixture 提供安全工具（不触发审批）让第二阶段写标记文件；验证：阶段 1 调 `dsh_restart` 登记续跑指令 → hostPid 变化 → 阶段 2 自动执行 → 标记存在且会话日志含续跑消息，全程无人工输入。
- **R12 文档与产物**：spec/plan/tasks/research/data-model/contracts/quickstart/evidence；PRODUCT-MANUAL、TECHNICAL-MANUAL、HANDOFF；单文件 workbench；mermaid 依赖图；进度表；自我 review；3 模型 council 评审记录；截图；`deliverables/v1/` 版本化快照（后续迭代新建 v2，不改 v1，且均可超链接打开）。

## 4. 非目标

- 不做插件热加载（不修改 dsh-hmr 行为）。
- 不自动修改用户 Desktop profile、不自动重启用户 Desktop 实例。
- 不实现远程/跨机重启、不做 Web 控制台（仅文件 + 工具 + 静态 workbench 文档）。
- 不替代 auto-continue 的崩溃错误恢复，也不依赖它。
- 不做通用作业调度器/多节点编排。

## 5. 验收场景（Given/When/Then 摘要）

1. **直接重启**：仅 caller 运行 → 调 `dsh_restart`（带 continuePrompt）→ 工具返回 direct 请求 → 本轮结束后 hostPid 改变、新 bootId 的 heartbeat 出现 → 登记的续跑消息被投递 → 会话继续。
2. **等待其他 Agent**：另一会话 running → 调 `dsh_restart` → 模式 deferred；在活动期间轮询不得重启（轮询记录 restart=false）；活动结束后，首个满足「空闲满 5 分钟」的轮询点重启。
3. **活动类型覆盖**：running turn、活动子 agent、running 后台任务各自能阻止重启；三者都空闲且满足窗口才重启。
4. **取消**：pending 时调用 cancel → 不再重启、pending 登记 cancelled。
5. **恢复边界**：未登记会话不收到消息；已 resumed 条目在插件重载/再次 boot 不重复发送；session 不存在时标 failed 并记录。
6. **崩溃/重启竞争**：supervisor 在 kill 前先持久化 request.status=restarting；新宿主最早在 boot 后投递；若首次投递失败允许一次重试；supervisor 写 completed 后不再触发第二遍。
7. **隔离与安装**：Desktop 安装脚本 DryRun 仅打印操作；对临时 profile 的真实安装可被 e2e 使用。

## 6. 假设与依赖

- 宿主提供插件注册的服务名（依据 0.2.2-rc.5 解包的源码）：`tools`、`agents`、`jobs`、`sessionController`、`sessionQuery`、`agentPresets`、`agentDefaultModel`。
- Agent 对象运行时具有 `status` 字段与 `id`/`session`；子 agent 的 session header.origin === 'subagent'。
- Electron Node-mode 进程可通过 `ELECTRON_RUN_AS_NODE=1` + `process.execPath` 启动子进程；`dsh.cmd` 即此原理。
- Windows 进程树可用 `taskkill /T /F` 终止；进程由当前用户启动。
- 隔离 e2e 使用的模型凭据只从用户 DSH home 临时复制到系统临时目录，测试后清理；若不可用，改用可离线验证的宿主夹具并明确标注局限。

## 7. 验收标准（Definition of Done）

- 单元 + 集成 + 隔离 DSH 端到端测试实际运行且退出码 0（输出与退出码入 evidence）。
- Playwright/浏览器打开 e2e 会话并截图；workbench 打开并截图。
- 上述 R1–R12 逐条在 tasks.md/evidence.md 中有对应实现与证据链接。
- 自我 review + 3 模型对抗评审完成，blocker 处理或明确拒绝理由。
- 最终回答 spec task 完成度与 review 前 task 状态；版本化 deliverable 可链接打开。

## 8. Council R1 后修订（2026-12-20；与前文冲突处以本节为准）

- **R2 补充（SEC-6）**：当 `request.json` 当前 `status === 'restarting'`（supervisor 正在 kill/launch/ready）时，`dsh_restart` 返回 `{"ok":false,"error":"RESTART_IN_PROGRESS: ...","requestId":"..."}`，不覆盖当前请求与登记；`dsh_restart_cancel` 对该请求不生效。`dsh_restart` / `dsh_restart_cancel` 的整个「读 current request → 更新 registry → 写 request」在同一 `request.json.mutex` 互斥锁内完成（锁序 request→registry），消除并发调用的 TOCTOU（ARCH-02）。
- **R3 补充（ARCH-03）**：当 jobs 服务缺失或采集抛错时插件写 `heartbeat.services.jobs=false`；共享决策 `evaluateRestart` 在 `services.jobs === false` 时返回 `wait / jobs-unavailable`，监督者不得把宿主视为空闲（安全优先，拒绝自动重启）。
- **R4 补充（ARCH-01 崩溃恢复）**：supervisor 启动或每次 tick 发现 `request.status === 'restarting'` 而本进程内存中没有该重启阶段时自动接管：
  - 若 heartbeat 已有 `bootId !== restart.oldBootId`、hostPid 存活且 `updatedAt >= restart.startedAt` → 直接补写 `status='completed'`、`restart.newHostPid/newBootId/completedAt`、`finishedAt`；
  - 否则恢复 restarting 流程：若 `restart.launchPid` 存在且存活且 `restart.launchStartedAt` 存在 → 进入 ready 等待（不重复 launch，deadline 按原 launchStartedAt）；否则 `killedPid` 存活则先 kill，已死则直接 launch。
  - launch 成功后把 `launchStartedAt/launchPid` 持久化进 `request.restart`。
- **R4 补充（SEC-1 身份复核）**：真正执行 kill 前，supervisor 重新读取 heartbeat 并要求 `bootId === restart.oldBootId`、`killPid === restart.killedPid`、心跳新鲜；并调用 `verifyProcessIdentity(killedPid, {expectedImage: basename(target.command)})`（Windows `tasklist /FI "PID eq <pid>" /FO CSV /NH`；POSIX `ps -p <pid> -o comm=`）核对进程镜像名。任一不满足 → `request.status='failed'`、`error='IDENTITY_MISMATCH: ...'`，**不得 kill**。
- **R5 修订（SEC-4，恢复语义 = at-least-once）**：发送前置 `resuming` 并记录 bootId/hostPid；成功后 `resumed`；同一次 boot 内失败最多重试 1 次（attempts≤2），仍失败 `failed`。若宿主在 `resuming` 后、`resumed` 前崩溃，下一次新 hostPid 的 boot 会再次认领并重投同一 `continuePrompt`（at-least-once）；`continuePrompt` 必须设计为幂等（重复执行无额外副作用）。技术手册中“不重发/安全优先”的旧表述以此为准修正。
- **R6 补充（SEC-3 权限与隐私）**：状态目录在 POSIX 下 `0700`、状态/日志文件 `0600`（Windows 尽量收紧 ACL/继承用户目录 ACL）；`resume-registry.json` 中 `continuePrompt` 为明文，文档须提示不要把密钥/口令写入 `continuePrompt`，重启前可自行清理 `$DSH_HOME/auto-restart`。
- **R7 修订（SEC-2 禁止跨会话注入）**：`dsh_resume_register` 与 `dsh_restart` 只允许登记调用者自己的会话：若传入 `sessionId` 且 `sessionId !== caller` → 返回 `{"ok":false,"error":"CROSS_SESSION_FORBIDDEN: ..."}`；`attachUnboundEntries` 只把 `createdBy === request.requestedBy` 的未绑定 pending 条目挂到新请求。跨会话代登记/代注入不在本轮范围（需用户显式授权机制，未来扩展）。
- **§4 非目标补充**：不提供跨会话代登记/代注入；不保证 supervisor 在 launch 后、新 heartbeat 写入前崩溃时不产生重复启动（新宿主单例/端口 0 降低影响；`launchPid` 存活时恢复流程不重复 launch 已覆盖主要情况）。
- **§6 环境与残余风险披露（SEC-5）**：隔离 E2E 使用临时 `DSH_HOME` 与独立 profile，但该 profile 的默认会话 cwd 仍解析到用户真实默认工作区 `C:\Users\<user>\Documents\deepseek-harness\default-workspace`；真实模型在该工作区上下文中运行（测试提示只允许调用自定义 fixture 工具 `e2e_phase_mark` 与 `dsh_restart`，未修改任何用户文件）。凭据只临时复制到系统 temp 的隔离 home 并在结束时删除；若 e2e 被强杀（非正常退出），含凭据的临时目录可能残留，需手动清理 `dsh-auto-restart-e2e-*`。未来可将隔离 profile 的默认工作区显式指向 temp（本轮未实现，如实披露）。
- **§5 场景 6 修订**：supervisor 在 kill 前先持久化 `status='restarting'`；若 supervisor 在该阶段崩溃，新 supervisor 启动时按 R4 补充自动接管恢复；resume 语义见 R5 修订（可能 at-least-once）。
- **已知低风险项（非 blocker，记录）**：
  - （MIN）`dsh_restart_cancel` 为全局运维控制，不校验调用会话归属；`isReadyHeartbeat` 不校验新 hostPid 与 launchPid 的进程树关联（同一状态目录应专属单实例）；verify 的 Desktop 未修改检查属人工记录；
  -supervisor 无退出条件/日志无轮转（运维可清理 `$DSH_HOME/auto-restart/*.log`）；单例锁接管与文件锁在极端并发下为最佳努力；Windows 启动 supervisor 时 homeDir 含双引号/百分号的环境变量会被拒绝或需清洗（建议不设置含引号的 DSH_HOME）。


## 9. 验收项 A1–A8 定义与追踪（Council R1 MIN-4 补齐）

> 来源：task brief 的 8 条验收条目（A1–A8，见 PROJECT-CARDS/task brief）。这里给出定义并映射到本 spec 的任务与证据，供最终答复与 verify 追踪。

| 验收项 | 定义 | 对应任务 | 证据 |
|---|---|---|---|
| A1 | 自我验收使用所有可行方法（单测、真实进程集成、隔离 DSH E2E、Playwright、截图等）并对当前 spec 做自我 review | T009/T010/T011/T012/T015 | evidence.md E4/E5/E6；review/self-review.md；verify-report.json |
| A2 | 对当前 spec 做一遍自我 review | T015 | review/self-review.md（R1–R12 对照 + §5 Council 处置） |
| A3 | 最终回答：当前 spec 是否满足所有 task；未完成的列出来供下次完成 | T021/T022 | tasks.md 全部 [x]；最终答复逐项说明 |
| A4 | 最终回答：是否还有进入 review 之前的 task；若有列出来供下次推进 | T021/T022 | tasks.md；review/council-r2.md；最终答复 |
| A5 | 用 chart 展示推进计划并推进，列 done/todo/blocking/questions | T019 | workbench/index.html（计划/任务板/四类图表）；HANDOFF.md |
| A6 | 用不同模型做 3 席 council 对抗式评审最重要的任务（**部分满足**：3 席评审完成但仅 2 个不同模型；第三不同模型路由被安全网关/余额/登录/超时拦截，见 review/council-r1-minimal.md） | T016/T017 | review/council-r1-arch.md（deepseek-v4-pro）、council-r1-security.md（deepseek-flash）、council-r1-minimal.md（deepseek-flash 补充）、council-r2.md；verify council-distinct-models FAIL |
| A7 | 隔离 DSH 端到端两阶段链路实测：触发重启→进程重启→自动续跑 | T011 | evidence/e2e/20261220-022442/evidence.json（PASS 25/25；hostPid 73680→15384；UI PHASE2_COMPLETE） |
| A8 | 产出 mermaid 依赖图、session 并行计划、进度表、单 HTML workbench；版本化交付可超链接打开 | T007/T008/T019/T020 | dependencies.md；sessions.md；workbench/index.html；deliverables/v1/README.md（相对链接 + MANIFEST） |
