# 技术手册：DSH 自动重启与自动恢复（`dsh-auto-restart` 0.1.0）

> 适用 spec：`specs/001-dsh-auto-restart-resume/` · 目标宿主：DeepSeek Harness 0.2.2-rc.5（Web / Desktop 共用 profile 机制）· Node.js ≥ 22 ESM（插件与 supervisor 只用内置模块）
>
> **文档状态（T008，2026-12-20）**：Step 1 并行实现中。本手册按**已落盘代码**（`src/shared/**`、`src/supervisor/**`、`src/plugin/**`、`test/fixture/**`、`scripts/install-desktop.*`）与**契约文档**编写；未完成测试/集成的模块在后文明确标注。设计真源仍是 `contracts/`、`data-model.md`；若代码与契约漂移，以 T014 一致性核对与后续修订为准。

---

## 1. 架构与组件职责

```
┌──────────────────────── DSH Host 进程（Desktop / dsh web）────────────────────────┐
│ dsh-auto-restart 插件（Cordis；index.js → src/plugin/index.mjs）                    │
│  ├─ tools：dsh_restart / dsh_resume_register / dsh_restart_cancel / dsh_restart_status │
│  ├─ heartbeat：agents.list().status + jobs.list(perAgent) + agent/status 事件       │
│  ├─ target：按进程派生 Desktop/CLI 的 launch target 与 killPid                      │
│  ├─ registry：request.json / resume-registry.json（文件锁 + 原子写）                 │
│  ├─ boot resume：新宿主读登记表 → sessionController.prompt（回退 agents.resume）     │
│  └─ supervisor-control：lock 无活 pid 时 detached spawn supervisor，并定时保活        │
└───────────────┬─────────────────────────────────────────────────▲──────────────────┘
                │ 本地文件（heartbeat/request/registry/config/logs） │ 新宿主加载插件 / API
┌───────────────▼─────────────────────────────────────────────────┴──────────────────┐
│ 外部 supervisor（Node, detached, 单例 lock；src/supervisor/main.mjs）                │
│  run loop：tick（≤1s）→ 读 request+heartbeat → evaluateRestart（shared/timing.mjs）  │
│   pending → 记录 poll / 决策 restart（写 restarting）→ kill 旧进程树 → launch target   │
│   → 等新 heartbeat（bootId 变化）→ 写 completed；JSONL → supervisor.log              │
└────────────────────────────────────────────────────────────────────────────────────┘
```

| 组件 | 代码位置 | 职责 |
|---|---|---|
| 共享底座 | `src/shared/*.mjs` | 常量、路径解析、原子文件存储与锁、配置合并、活动归约、纯决策 `evaluateRestart`；S1/S2/测试共用 |
| 宿主插件 | `index.js` → `src/plugin/index.mjs` | Cordis 插件入口：`apply(ctx, config)` 不阻塞启动，fail-open；装配 config/heartbeat/tools/supervisor/resume 并登记清理 |
| 工具层 | `src/plugin/tools.mjs` | 4 个 PTC 兼容工具；参数校验、会话上下文解析、请求/登记/取消/状态；返回 JSON 字符串 |
| 登记表 | `src/plugin/registry.mjs` | `resume-registry.json` 读写、挂接未绑定条目、取消、boot 认领（claim）、resumed/failed、裁剪与摘要 |
| 心跳 | `src/plugin/heartbeat.mjs` | 采集 running agents / running+stopping jobs，维护 `lastActivityAt`/`quietSince`，周期+事件写 `heartbeat.json` |
| 恢复 | `src/plugin/resume.mjs` | `resumePendingOnBoot`：仅处理绑定合法请求的 pending（跨新 boot 的可重投 = at-least-once）；`sessionController.prompt` 主通路 + agents 回退 |
| supervisor 控制 | `src/plugin/supervisor-control.mjs` | 构造 detached spawn（`ELECTRON_RUN_AS_NODE=1`）、确保 lock 存活、watch 定时重试、dispose 清理 |
| 目标派生 | `src/plugin/target.mjs` | 由 `process.argv/execArgv/execPath/ppid` 派生 Desktop 或 CLI target 与 killPid |
| supervisor | `src/supervisor/{main,loop,runner}.mjs` | 单例锁、主循环、重启阶段推进（kill→launch→ready）、平台 kill/launch/wait 实现 |
| E2E 夹具 | `test/fixture/dsh-auto-restart-fixture/` | `e2e_phase_mark` 安全工具：向 `E2E_MARKER_FILE` 追加 JSON 行，不触发审批 |
| 安装脚本 | `scripts/install-desktop.ps1` + `.mjs` | PS 5.1 兼容包装器 + Node 安装器：复制插件到 local-plugins、改 profile package.json、建 junction；`--uninstall` |
| 测试 | `test/shared.test.mjs`、`test/supervisor-*.test.mjs`、`test/plugin-*.test.mjs`、`test/integration/**`、`test/e2e/**` | 单元、集成、隔离 E2E、UI 驱动（Playwright） |

## 2. 模块地图与导出

### 2.1 `src/shared/`

| 模块 | 导出（实际代码） | 说明 |
|---|---|---|
| `constants.mjs` | `PLUGIN_NAME`、`PACKAGE_NAME`、`PLUGIN_VERSION`、`FILE_NAMES`、`DEFAULTS`、`ENV`、`TERMINAL_REQUEST_STATUSES`、`RESUME_ACTIVE_REQUEST_STATUSES`、`JOB_ACTIVE_STATUSES` | 默认值：poll/idle 300000、directGrace 2000、heartbeat 500、readyTimeout 120000、heartbeatStale 5000、registryMaxEntries 100、continuePromptMaxChars 8000；终态 `completed/failed/cancelled/superseded`；可恢复请求状态 `restarting/completed`；活跃 job 状态 `running/stopping` |
| `paths.mjs` | `resolveDshHome(env)`、`resolveHomeDir(env)`、`createPaths(homeDir)` | homeDir 优先 `DSH_AUTO_RESTART_HOME`，否则 `$DSH_HOME/auto-restart`，再否则 `~/.dsh/auto-restart`；生成各文件绝对路径 |
| `fs-store.mjs` | `sleep`、`ensureDirSync`、`isPidAlive`、`readJson`、`writeJsonAtomic`、`appendJsonl`、`readTail`、`withFileLock`、`mutateJsonFile`、`jsonSize` | 容错读、原子写（临时文件 + rename，Windows 瞬态锁重试 8 次）、sidecar 文件锁（`O_EXCL`，stale 判定）、日志尾读 |
| `config.mjs` | `envNumericOverrides`、`parseTargetJson`、`loadEffectiveConfig`、`ensureConfigFile` | 有效配置 = defaults < config.json < 环境数值覆盖；target 若存在合法值则保留，环境 `DSH_AUTO_RESTART_TARGET_JSON` 存在时总是覆盖运行时 target；`ensureConfigFile` 不覆盖已有 target |
| `activity.mjs` | `normalizeActiveAgents`、`collectRunningJobs`、`computeActivity`、`countActivity` | running agents 归一化（`id/origin`）；多来源 job 列表按 id 去重并过滤 running/stopping；活动归约维护 `lastActivityAt`/`quietSince` |
| `timing.mjs` | `isTerminalStatus`、`isHeartbeatFresh`、`computeRequestMode`、`createRestartRequest`、`nextPollGrid`、`evaluateRestart`、`applyDecisionToRequest`、`pollCount` | **唯一决策真源**（纯函数，不修改输入）；S1 supervisor 与 S2 plugin 共用同一实现 |
| `index.mjs` | 重导出上述全部 | 供外部/测试统一 import |

### 2.2 `src/supervisor/`

| 模块 | 导出 | 说明 |
|---|---|---|
| `main.mjs` | `parseArgs`、`acquireSingletonLock`、`releaseSingletonLock`、`main` | CLI `node src/supervisor/main.mjs --home <dir>`；解析 `--home`/`--home=`；取锁、建 loop、注册 SIGINT/SIGTERM、退出释放锁；`isMainModule` 判断后以退出码退出 |
| `loop.mjs` | `validateTarget`、`persistRequest`、`createSupervisorLoop` | 返回 `{tick, run, stop, getState}`；tick 纯决策 + 可注入 runner/clock/sleep/log；读写 `request.json` 通过 `mutateJsonFile` 串行-改-写 |
| `runner.mjs` | `isReadyHeartbeat`、`waitPidDead`、`killPidTree`、`launchTarget`、`waitForNewHeartbeat` | 平台分支：win32 `taskkill.exe /PID <pid> /T /F`；POSIX SIGTERM→等待→SIGKILL；`launchTarget` 以 `spawn(..., {stdio:['ignore', outFd, errFd], windowsHide:true})` 追加 host 输出；`waitForNewHeartbeat` 轮询心跳 |

### 2.3 `src/plugin/`

| 模块 | 导出 | 说明 |
|---|---|---|
| `index.mjs` | `name`、`defaultPluginRoot`、`createPluginRuntime`、`apply` | 生成 bootId、派生 target、`ensureConfigFile`、启动 heartbeat、注册工具、`ensureSupervisor` + `startSupervisorWatch`、异步 boot resume、`ctx.effect` 清理；各层失败只记 `plugin.log` 不抛出 |
| `tools.mjs` | `getCallerSessionId`、`createToolDefinitions`、`registerTools` | 4 工具定义与注册；`registerTools` 优先 `ctx.inject(['tools'], ...)`，否则 `ctx.tools`；返回 idempotent disposer（带 `.definitions`） |
| `registry.mjs` | `REGISTRY_STATUSES`、`REGISTRY_TERMINAL_STATUSES`、`registryError`、`normalizeEntry`、`normalizeRegistry`、`trimRegistry`、`loadRegistry`、`registerResume`、`attachUnboundEntries`、`cancelRequestEntries`、`claimEntriesForBoot`、`markResumed`、`markFailed`、`bumpAttempt`、`truncatePrompt`、`summarizeRegistry` | 状态 `pending/resuming/resumed/failed/cancelled`；终态 `resumed/failed/cancelled`；裁剪上限 100；摘要中 prompt 截断 200 字符 |
| `heartbeat.mjs` | `getService`、`observeActivity`、`createHeartbeatTracker` | 服务解析 `ctx.get(name)` 失败回退 `ctx[name]`；`observeActivity` 对缺失/抛错服务降级（jobs=false）；tracker 立即写一次 + `setInterval(heartbeatIntervalMs).unref()` + 监听 `agent/status` |
| `resume.mjs` | `resumePendingOnBoot` | boot 恢复协程（异步、不阻塞 apply）；主通路 sessionController，回退 agents；返回摘要 `{skipped, reason, requestId, claimed, resumed, failed}` |
| `supervisor-control.mjs` | `buildSupervisorSpawn`、`ensureSupervisor`、`startSupervisorWatch` | 若 `DSH_AUTO_RESTART_NO_SPAWN=1` 则跳过；lock 非活则 detached spawn；watch 默认 5000ms 周期检查并重试；dispose 清理定时器 |
| `target.mjs` | `deriveTargetFromProcess` | argv 含 `dsh-desktop-host/lib/index.js` 且非 `cli.js` → desktop（command=execPath、args=[]、env={}、unsetEnv=['ELECTRON_RUN_AS_NODE']、killPid=ppid）；否则 cli（args=[...execArgv, ...argv.slice(1)]、env={ELECTRON_RUN_AS_NODE:'1'}、killPid=pid） |

### 2.4 插件 API 使用

- **工具注册**：`ctx.inject(['tools'], (toolCtx) => toolCtx.tools.register(def))`；每个工具 `{name, description, parameters, output:{schema:{type:'string'}, render:(_a,v)=>[{type:'text',text:String(v)}]}, execute(args, exec)}`；`execute` 捕获所有异常返回 `{"ok":false,"error":"CODE: message"}`。disposer 通过 `ctx.inject` 返回值与各 register 返回值收集，并在 `ctx.effect(() => () => cleanup(), 'dsh-auto-restart.cleanup')` 中清理。
- **调用者会话**：`getCallerSessionId(exec)` 依次取 `exec?.agent?.session?.id ?? exec?.session?.id ?? exec?.agent?.id`；取不到返回 `NO_SESSION_CONTEXT`。cwd 取 `exec?.agent?.session?.header?.cwd`。
- **活动采集**：`observeActivity(ctx, now)`：
  - `agents = getService(ctx, 'agents')`，`await agents.list()` → `normalizeActiveAgents`（仅 `status === 'running'`，`origin = session.header.origin ?? header.origin ?? origin ?? 'root'`）；
  - `jobs = getService(ctx, 'jobs')`：对每个 agent 调 `jobs.list(agentId)`，再调 `jobs.list()` 取无主任务；`collectRunningJobs` 按 id 去重，只保留 `running/stopping`；
  - 服务可用性写入 heartbeat `services: {jobs, sessionController}`。
- **事件与定时**：`ctx.on('agent/status', handler)` 触发立即重算写心跳（返回 disposer 则保存，否则用 `ctx.off`/`removeListener` 清理）；心跳定时器 `unref()` 避免阻止宿主退出；监听/定时器失败只记日志。
- **恢复投递**：
  - 主通路：`sessionController.prompt({requestId: randomUUID(), sessionId, mode:'queue', content:[{type:'text', text: continuePrompt}]}, AbortSignal.timeout(30000))`。兼容调用：先 `prompt(req, signal)`；若抛签名类错误再试 `prompt({...req, signal})`、`prompt(req)`。接受判定：返回值 `=== true` 或 `.accepted === true` 或 `.ok === true`；否则抛 `PROMPT_NOT_ACCEPTED`。
  - 回退：`agents.get(sessionId)`；无则 `agents.resume({resumeSessionId, agentOptions, setup})`，其中 `agentOptions` 优先取 `agentDefaultModel.currentSelection()`，`setup` 里 `agentPresets.resolve(undefined)` 后 `agentPresets.mount(agentCtx, id)`；随后 `agent.followup(createUserMessage({content:[{type:'text', text}], source:{kind:'user'}}))`；`createUserMessage` 由 `@deepseek-ai/dsh-llm` 解析（或通过依赖注入 `options.createUserMessage`/`loadCreateUserMessage`），解析失败记 `failed`。
  - 服务等待：boot 阶段等待 sessionController/agents 就绪（契约 ≤60 秒、500ms 间隔；实现见 `resume.mjs` 的等待逻辑）。
- **supervisor 保活**：`ensureSupervisor` 检查 `supervisor.lock` 中 pid 是否存活；非活且 `DSH_AUTO_RESTART_NO_SPAWN !== '1'` 时以 `process.execPath` + supervisor 入口 + `--home <homeDir>`、env 继承 + `ELECTRON_RUN_AS_NODE=1` + `DSH_AUTO_RESTART_HOME`、detached、stdio ignore、windowsHide 启动；`startSupervisorWatch` 约每 5 秒重试保活。
- **Cordis 生命周期**：`apply` 内所有步骤包在 try/catch 中（fail-open），注册 disposers；插件卸载/宿主退出时清定时器、监听与工具注册。

## 3. 状态机

### 3.1 重启请求 `request.status`

```
                 dsh_restart（无旧 pending）            supervisor 决策 restart
   （无） ─────────────────────────▶ pending ───────────────────────────▶ restarting
                                      │  │                                   │
                    dsh_restart 覆盖  │  │ dsh_restart_cancel                ├─ ready（新 bootId）──▶ completed
                    （旧请求）         │  │                                   └─ kill/launch/ready 失败 ─▶ failed
                                      ▼  ▼
                               superseded  cancelled
```

| 迁移 | 触发 | 写入方 | 副作用 |
|---|---|---|---|
| （无）→ `pending` | `dsh_restart` | 插件（`mutateJsonFile` 持锁写 `request.json`） | 新建 `req-<uuid>`、`mode`、`polls: []`、`nextPollAt`（deferred=createdAt+pollIntervalMs；direct=null）、`restart.attempt=1`；先取消旧 pending 请求的登记、挂接未绑定登记、按需登记 `continuePrompt` |
| `pending` → `superseded` | 新的 `dsh_restart` 到达且旧请求仍 pending | 插件 | 旧请求 `finishedAt=now`；旧请求关联的 pending 登记置 `cancelled`（reason `superseded`），`plugin.log` 记 `request.superseded` |
| `pending` → `cancelled` | `dsh_restart_cancel` | 插件 | `finishedAt=now`；该请求关联的 pending 登记置 `cancelled`；日志 `request.cancelled` |
| `pending` → `restarting` | `evaluateRestart` 返回 `kind:'restart'` | supervisor（`persistRequest`） | 写 `restart.startedAt/oldHostPid/oldBootId/killedPid`、`nextPollAt=null`、追加决策 poll（如有）；进入内存阶段 `restarting/stage=kill`；日志 `decision` |
| `restarting` → `completed` | 新 heartbeat 满足 `bootId !== oldBootId && updatedAt >= launchStartedAt && hostPid 存活` | supervisor | 写 `restart.newHostPid/newBootId/completedAt`、`finishedAt`；日志 `ready`；回到 idle |
| `restarting` → `failed` | 无 target / kill 失败 / launch 失败 / ready 超时（`READY_TIMEOUT`）/ 持久化失败等 | supervisor | 写 `error`、`finishedAt`（markRequestFailed）；日志 `failed`；回到 idle，不自动重试 |
| 终态 | `completed/failed/cancelled/superseded` | — | supervisor 不再对其 tick 决策；`request.json` 不删除，新请求会覆盖 |

> 轮询记录 `polls[]` 只在 deferred 到期轮询时追加（按 `index` 去重），元素形如 `{index, at, activeCount, activeAgents:[{id,origin}], runningJobs:<数量>, decision:'wait'|'restart', reason:'activity'|'idle-window-not-met'|'idle-window-met'}`。direct 模式不记 poll。`request.status==='restarting'` 期间新请求尚未即时覆盖（`dsh_restart` 仅把旧 `pending` 标 superseded；重启流程完成后新请求写入 `request.json`，supervisor 回到 idle 后处理）。

### 3.2 登记条目 `entry.status`

```
   dsh_resume_register / dsh_restart(continuePrompt)
              │
              ▼
           pending ──── dsh_restart_cancel / superseded / 请求写失败 ───▶ cancelled
              │
              │ 新宿主 boot：存在 request.id 匹配且 status ∈ {restarting, completed}
              ▼
          resuming ──── 投递成功 ───────────────────────────────────────▶ resumed（记 resumedAt/hostPid/bootId）
              │
              └───────── 投递失败 ───────────────────────────────────────▶ failed（记 error；可记录 attempts，按契约允许一次重试）
```

- 初始登记由 `registerResume` 写入：`id:'res-<uuid>'`、`requestId`（`dsh_resume_register` 为 null；`dsh_restart` 为该请求 id）、`sessionId`、`continuePrompt`、`cwd`、`createdAt`、`createdBy`、`status:'pending'`、`attempts:0`、`resumedAt:null`、`hostPid:null`、`bootId:null`、`error:null`。同 session 已有 pending 条目时更新其内容（见 `registerResume`）。
- 未绑定条目（`requestId:null`）在新 `dsh_restart` 时通过 `attachUnboundEntries(homeDir, requestId)` 挂到新请求。
- 裁剪：超过 `registryMaxEntries`（默认 100）时 `trimRegistry` 优先移除最旧的终态条目。
- 幂等（Council R1 SEC-4 修订，at-least-once）：`claimEntriesForBoot` 认领 `pending` 且绑定合法请求（request.status ∈ {restarting, completed}）的条目，或 `resuming` 且 `hostPid !== 当前进程 pid` 的条目（宿主在投递中崩溃后的新宿主重投）；`resumed/failed/cancelled` 不再被认领；同一 `hostPid` 下 `resuming` 不重复投递；同一 boot 的恢复协程只运行一次。
- 崩溃边界：若插件在置 `resuming` 后进程退出/宿主崩溃，条目停在 `resuming`，下一次新 hostPid 的 boot 会再次认领并重投同一 `continuePrompt`（at-least-once，attempts ≤ 2）。因此 `continuePrompt` 必须设计为幂等；不要在其中写依赖“只执行一次”的非幂等副作用。

### 3.3 supervisor 内存阶段

```
 idle ──(tick: pending + evaluateRestart=restart)──▶ restarting{stage:'kill'}
                                                        │ kill 完成并确认旧 pid 死亡
                                                        ▼
                                                 restarting{stage:'launch'}
                                                        │ launchTarget 返回 pid
                                                        ▼
                                                 restarting{stage:'ready'}
                                                        │ 新 heartbeat 就绪 / 超时或失败
                                                        ▼
                                                       idle
```

- `st.phase==='restarting'` 时 tick **只推进**当前阶段（`advanceRestarting`），不再评估新决策。
- 内存阶段不持久化；但 `request.status='restarting'` 已先持久化，用于新宿主插件判断“这次重启是合法的、可以恢复登记条目”。
- 若 supervisor 在 `restarting` 中途崩溃/被杀：`request.json` 停留在 `restarting`，新 supervisor 不会从文件恢复内存流程（tick 对非 pending 直接返回）。属于已知边界，扩展点见 §12。

## 4. 文件格式与原子/锁

状态目录（homeDir）：
`DSH_AUTO_RESTART_HOME` > `DSH_HOME/auto-restart` > `~/.dsh/auto-restart`（`resolveHomeDir`）。所有 JSON 写入使用「同目录临时文件 + `rename`」原子写；JSONL 追加用于日志。

### 4.1 `config.json`

```json
{
  "version": 1,
  "pollIntervalMs": 300000,
  "idleWindowMs": 300000,
  "directGraceMs": 2000,
  "heartbeatIntervalMs": 500,
  "readyTimeoutMs": 120000,
  "heartbeatStaleMs": 5000,
  "target": {
    "command": "C:/.../DeepSeek Harness.exe",
    "args": ["..."],
    "cwd": "C:/...",
    "env": {"ELECTRON_RUN_AS_NODE": "1"},
    "kind": "desktop|cli"
  }
}
```

- 合并优先级（`loadEffectiveConfig`）：`DEFAULTS` < `config.json` 数值/字段 < 环境数值覆盖（`DSH_AUTO_RESTART_POLL_MS`、`_IDLE_MS`、`_GRACE_MS`、`_HEARTBEAT_MS`、`_READY_TIMEOUT_MS`、`_HEARTBEAT_STALE_MS`）。`target`：已有合法 `target.command` 时保留；若环境 `DSH_AUTO_RESTART_TARGET_JSON`（JSON 字符串且含字符串 `command`）存在则总是覆盖运行时 target。
- `ensureConfigFile`：不存在则创建；存在则保留已有数值与 target，仅补缺省字段；若派生 target 存在则写入 `target`（已有合法 target 时不覆盖）；仅在内容变化时写盘。
- Desktop 派生额外含 `unsetEnv: ["ELECTRON_RUN_AS_NODE"]`，`killPid = ppid`（Electron 主进程）；CLI 派生 `env: {ELECTRON_RUN_AS_NODE:"1"}`，`killPid = hostPid`。

### 4.2 `heartbeat.json`（插件写，supervisor 读）

```json
{
  "version": 1,
  "bootId": "uuid",
  "hostPid": 1234,
  "parentPid": 5678,
  "killPid": 5678,
  "targetKind": "desktop|cli",
  "startedAt": 1700000000000,
  "updatedAt": 1700000000500,
  "pluginVersion": "0.1.0",
  "activeAgents": [{"id": "session-...", "origin": "root|subagent"}],
  "runningJobs": [{"id": "bash-...", "kind": "bash", "owner": "session-...|null"}],
  "activeCount": 1,
  "lastActivityAt": 1700000000400,
  "quietSince": null,
  "services": {"jobs": true, "sessionController": true}
}
```

写入时机：apply 后立即写一次（start）、每 `heartbeatIntervalMs` 写一次（interval）、`agent/status` 事件触发立即写（agent/status）、工具调用前现场观察（`observeActivity`）。写失败只记录一次 `heartbeat.write_failed` 到 `plugin.log`，不抛。`quietSince` 在 `activeCount>0` 时为 `null`，降为 0 时保留首次进入 0 的时刻（`computeActivity`）。

### 4.3 `request.json`

字段见 `data-model.md` §3 与本文表 3.1。关键字段：`id`（`req-<uuid>`）、`status`、`mode`、`createdAt`、`requestedBy`、`reason`、`otherActiveAtRequest`、`activeAtRequest`、`pollIntervalMs`、`idleWindowMs`、`directGraceMs`、`polls[]`、`nextPollAt`、`restart{attempt,startedAt,oldHostPid,oldBootId,killedPid,newHostPid,newBootId,completedAt,error}`、`finishedAt`、失败时 `error`（markRequestFailed 追加的顶层 error 字符串）。

### 4.4 `resume-registry.json`

```json
{
  "version": 1,
  "entries": [{
    "id": "res-uuid",
    "requestId": "req-uuid|null",
    "sessionId": "session-uuid",
    "continuePrompt": "Phase 2: ...",
    "cwd": "C:/repo|null",
    "createdAt": 1700000000000,
    "createdBy": "session-uuid",
    "status": "pending|resuming|resumed|failed|cancelled",
    "attempts": 0,
    "resumedAt": null,
    "hostPid": null,
    "bootId": null,
    "error": null
  }]
}
```

上限 100 条（`registryMaxEntries`），超限裁剪最旧终态条目。`summarizeRegistry` 输出各状态计数与条目摘要（`continuePrompt` 截断 200 字符给 `dsh_restart_status`）。

### 4.5 锁与原子写

| 机制 | 实现（`shared/fs-store.mjs`、`supervisor/main.mjs`） |
|---|---|
| 原子 JSON 写 | 写 `<file>.<pid>.<rand>.tmp` → `renameSync` 覆盖；对 `EACCES/EBUSY/EPERM` 最多重试 8 次（`Atomics.wait` 退避 15×(attempt+1) ms），失败清理临时文件并抛出 |
| 容错读 | `readJson(file, fallback)`：ENOENT/解析失败返回 fallback（默认 null），不抛 |
| 读改写互斥 | `mutateJsonFile(file, mutator)`：对 `<file>.mutex` 取 `withFileLock`（`openSync(lock,'wx')`，写 `{pid, at}`；EEXIST 时若 mtime 超过 `staleMs=15000` 或持有 pid 已死则删锁重试；等待超 `timeoutMs=5000` 抛 `LOCK_TIMEOUT`）；mutator 返回 `undefined` 表示跳过写入 |
| supervisor 单例 | `acquireSingletonLock`：`openSync(supervisor.lock,'wx')` 写 `{pid, startedAt}`；EEXIST 时读 holder：pid 为正整数且 `isPidAlive`（`process.kill(pid,0)` 视为活，EPERM 也算活）→ 返回 `{acquired:false, reason:'held-by-live-pid'}` 并以 exit 0 退出；死 pid/损坏/非法 holder → unlink 陈旧锁并重试（最多 8 次），记录 `replacedStale/previousHolder/staleReason`；`releaseSingletonLock` 仅当 holder.pid 等于自身或锁损坏时删除 |
| 锁丢失检测 | loop 的 `shouldStop` 每次迭代检查 `supervisor.lock`：holder.pid 不等于自身 → 写 `supervisor.lock.lost` 并退出（不删除他人锁，cleanup 的 release 也会因 pid 不匹配而跳过） |
| JSONL 日志 | `appendJsonl(file, event)`：每行 `{ts: Date.now(), ...event}`；`readTail(file, maxLines=20, maxBytes=65536)` 只读尾部字节；`dsh_restart_status` 取末 10 行 |

## 5. supervisor 决策算法

### 5.1 纯函数 `evaluateRestart`（`shared/timing.mjs`）

输入：`{request, heartbeat, now, staleMs, hostAlive}`。返回 `{kind:'none'|'wait'|'restart', reason, poll?, nextPollAt?}`，不修改输入。

1. `request` 缺失或 `status !== 'pending'` → `none (no-pending-request)`。
2. 心跳必须新鲜：`heartbeat.updatedAt` 存在且 `now - updatedAt <= staleMs`（默认 5000ms），否则 `wait (no-heartbeat)`。
3. `hostAlive !== true` → `wait (host-not-alive)`（supervisor 用 `isPidAlive(heartbeat.killPid ?? heartbeat.hostPid)` 计算，且只有心跳新鲜时才计算）。
4. 计算 `activeCount、activeAgents、runningJobs、quietSince`（`heartbeat.quietSince` 有限数优先，否则 `heartbeat.lastActivityAt`，否则 `request.createdAt`）。
5. **direct**：
   - `activeCount > 0` → `wait (active)`；
   - `now - quietSince >= directGraceMs`（默认 2000）→ `restart (direct-grace-met)`；
   - 否则 `wait (grace)`。
6. **deferred**：
   - 到期判断：`due = request.nextPollAt`（有限数）否则 `createdAt + pollIntervalMs`；`now < due` → `wait (await-poll, nextPollAt: due)`（不记 poll）。
   - 到期则生成 poll 基础记录，`index = polls.length + 1`，`at = now`，`activeCount`、`activeAgents`（id/origin）、`runningJobs = 数量`。
     - `activeCount > 0` → `wait (activity)`，poll `decision:'wait', reason:'activity'`，`nextPollAt = nextPollGrid(request, now)`。
     - `activeCount === 0` 且 `now - quietSince >= idleWindowMs`（默认 300000）→ `restart (idle-window-met)`，poll `decision:'restart', reason:'idle-window-met'`，`nextPollAt:null`。
     - 否则 → `wait (idle-window-not-met)`，poll `decision:'wait', reason:'idle-window-not-met'`，`nextPollAt = nextPollGrid(request, now)`。
7. **轮询网格** `nextPollGrid(request, now)`：`interval = pollIntervalMs`（缺省 300000）；`anchor = request.createdAt`；`n = max(1, floor((now - anchor)/interval) + 1)`；`candidate = anchor + n*interval`；若 `candidate <= now` 则 `now + interval`。即下一轮询点严格晚于 now 且落在 `createdAt + n×interval` 网格上（请求创建时刻为锚点）。
8. 轮询记录去重：supervisor 持久化时检查 `polls.some(p => p.index === decision.poll.index)`，避免同一 poll 重复追加。

### 5.2 tick 主流程（`createSupervisorLoop`）

- **循环节奏**：`resolveTickMs(config)` = 显式 `options.tickMs`（测试）否则 `min(1000, max(100, floor(pollIntervalMs / 4)))`（默认 300000ms → 1000ms；测试缩短 poll 时 tick 相应缩短）。`run()` 循环：`shouldStop?()` → `tick()`（并发调用共享同一个 in-flight promise）→ `sleep(interval)`（可被 `stop()` 唤醒）。
- **每次 tick**：
  1. 重新读取有效配置（`loadEffectiveConfig`，含环境覆盖）与 `heartbeat.json`、`request.json`。
  2. 若内存 `phase==='restarting'` → `advanceRestarting(config)` 后返回。
  3. request 缺失或 `status !== 'pending'` → 清 `lastWaitKey` 返回（空闲等待）。
  4. 计算心跳新鲜度 `isHeartbeatFresh(heartbeat, now, staleMs)` 与 `hostAlive`（仅新鲜时检查 `killPid ?? hostPid`）。
  5. 调 `evaluateRestart`：
     - `none` → 返回；
     - `wait`：若带 `poll` 则用 `persistRequest`（`mutateJsonFile` 加锁）追加 poll 并更新 `nextPollAt`（去重；内容变化才写），记 `poll` 日志；`tick.wait` 按 `requestId:reason` 降噪只记一次；
     - `restart`：先 `validateTarget(config.target)`（缺失/非法 → `markRequestFailed(id,'NO_TARGET','target')`）；取 `killedPid = heartbeat.killPid ?? heartbeat.hostPid`、`oldHostPid = heartbeat.hostPid`、`oldBootId = heartbeat.bootId`；用 `persistRequest` 写 `status:'restarting'`、追加决策 poll、`nextPollAt:null`、`restart{attempt, startedAt, oldHostPid, oldBootId, killedPid, ...null}`；若写失败则放弃；成功则记 `decision` 日志、设置内存 `phase:'restarting', stage:'kill'` 并立即 `advanceRestarting`。

### 5.3 重启阶段推进 `advanceRestarting`

| 阶段 | 行为 | 失败/超时 |
|---|---|---|
| `kill` | 调 `runner.killPidTree(killedPid)`：win32 用 `taskkill.exe /PID <pid> /T /F`（`spawnSync`，`windowsHide`）；POSIX 先 SIGTERM、等待宽限、再 SIGKILL；`waitPidDead` 轮询确认旧 pid 已死；日志 `kill`/`kill.done` | 失败 → `markRequestFailed(id, 'KILL_FAILED...')` 并回到 idle（不 launch） |
| `launch` | 再次校验 target；`launchTarget(target, {outFile, errFile, env, cwd})` 以追加方式打开 `host-out.log`/`host-err.log`，`spawn(command, args, {cwd: target.cwd || process.cwd(), env: {...process.env, ...target.env}, windowsHide:true, stdio:['ignore', outFd, errFd]})`（Desktop 先删除 `unsetEnv` 中的环境变量）；启动前记 `launch`，拿到有效 pid 后记 `launch.spawned`，`readyDeadline = launchStartedAt + readyTimeoutMs`（默认 120000ms）；进入 `ready` | 无 pid/抛错 → `failed (LAUNCH_FAILED...)` |
| `ready` | 以 `readyPollMs`（默认 250ms 切片）调用 `waitForNewHeartbeat({paths, oldBootId, launchStartedAt, timeoutMs, pollMs:100})`；就绪判定 `isReadyHeartbeat`：`bootId` 非空且 `!== oldBootId`、`updatedAt` 为有限数且 `>= launchStartedAt`、`hostPid` 为正整数且 `isPidAlive`；满足即持久化 `status:'completed'`、`restart.newHostPid/newBootId/completedAt`、`finishedAt`，日志 `ready`，`resetPhase()` | 超过 `readyDeadline` → `failed (READY_TIMEOUT)`；持久化失败 → 日志 `failed`（PERSIST_FAILED）并 resetPhase |

日志事件（JSONL，`supervisor.log`）：`supervisor.start`、`supervisor.exit`、`tick.wait`（降噪）、`poll`、`decision`、`kill`、`kill.done`、`launch`、`launch.spawned`、`ready`、`failed`、`supervisor.lock.lost`。

### 5.4 单例与信号

- 启动：解析 `--home` → `homeDir = cli.home ? resolve(cli.home) : resolveHomeDir(env)`；确保目录；获取 `supervisor.lock`；若已有活 pid 持有锁 → 直接以退出码 0 结束（不重复运行）。
- 信号：`SIGINT/SIGTERM` → `loop.stop()`、写 `supervisor.exit`、`releaseSingletonLock`（仅自身持有时删除）、退出 0。
- 丢失锁：`shouldStop` 发现锁 holder.pid 变化 → 记录 `supervisor.lock.lost` 并退出，不删除新持有者锁。

## 6. 环境变量与配置

| 环境变量 | 作用 |
|---|---|
| `DSH_HOME` | DSH 主目录；未设时回退 `~/.dsh`；状态目录默认其下 `auto-restart` |
| `DSH_AUTO_RESTART_HOME` | 显式指定状态目录（优先于 `DSH_HOME`） |
| `DSH_AUTO_RESTART_POLL_MS` / `_IDLE_MS` / `_GRACE_MS` / `_HEARTBEAT_MS` / `_READY_TIMEOUT_MS` / `_HEARTBEAT_STALE_MS` | 正整数，覆盖对应默认值/配置（测试缩短间隔用） |
| `DSH_AUTO_RESTART_TARGET_JSON` | JSON 字符串（含字符串 `command`），整体覆盖运行时 target；非法 JSON 忽略 |
| `DSH_AUTO_RESTART_NO_SPAWN` | `'1'` 时插件不自动拉起 supervisor（测试/手动启动 supervisor 时用） |
| `E2E_MARKER_FILE` | 仅 e2e fixture 使用：`e2e_phase_mark` 追加 JSON 行的目标文件 |

配置来源优先级见 §4.1；`apply(ctx, config)` 传入的 `config` 对象在派生/读文件后覆盖数值字段（`env` 键除外），但不会替换已写盘的 `config.json`。

## 7. 测试分层与命令

| 层 | 命令 | 覆盖目标 | 最终状态（2026-12-20） |
|---|---|---|---|
| 共享模块单测 | `node --test test/shared.test.mjs`（在 `dsh-auto-restart` 下） | direct/deferred、轮询网格、活动阻止、空闲窗口、心跳新鲜度、活动归约、jobs-unavailable 守卫、原子写/锁/日志尾、POSIX 0700/0600 权限 | 已执行（council 修复后）：exit 0；tests 13 / pass 12 / skip 1（Windows 跳过 POSIX 权限用例）/ fail 0 |
| supervisor 单测 | `node --test test/supervisor-loop.test.mjs test/supervisor-runner.test.mjs` | 假时钟/假 runner：决策、轮询、取消/superseded、kill→launch→ready、超时失败、单例锁、目标校验、restarting 崩溃恢复（4 测试）、身份复核 tasklist/ps（含 2 identity 测试） | 已执行：exit 0；loop 15 + runner 10 = 25/25 通过 |
| 插件单测 | `node --test test/plugin-*.test.mjs`（7 文件） | 4 工具 schema/参数校验、direct/deferred、取代/取消、并发 request 锁、restarting 拒绝、跨会话禁止、登记挂接（createdBy）、活动采集、heartbeat 字段、resume 幂等/重投、supervisor 保活/清理 | 已执行：exit 0；47/47 通过 |
| 全量单元 | `cd dsh-auto-restart; npm test`（`node --test "test/*.test.mjs"`） | node:test 全部 | 已执行：exit 0；tests 85 / pass 84 / skip 1 / fail 0 |
| 真实进程集成 | `node test/integration/run-integration.mjs`（+ fake-host.mjs） | 真实 supervisor 子进程 + 假目标 host：真实 kill/relaunch、direct/deferred 时序、有活动不杀、supervisor 孤儿存活、真实 tasklist 身份复核、日志 kill/launch/ready | 已执行（council 修复后复跑）：exit 0；INTEGRATION PASS checks=13 |
| 隔离 DSH E2E | `node test/e2e/run-e2e.mjs`（含 `test/e2e/drive_ui.py` Playwright 驱动） | 临时 `DSH_HOME` + 独立 profile 启动 `dsh web`；阶段 1 调 `dsh_restart` 登记续跑 → hostPid/bootId 变化 → 阶段 2 自动续跑写标记；无人工输入；截图 | 已执行（council 修复后）：exit 0；E2E PASS 25/25；证据 `evidence/e2e/20261220-022442/`；截图 3 张 1440×1080 |
| workbench 自检 | `node workbench/check-workbench.mjs`；`--self-test`；`python workbench/screenshot_workbench.py` | 标签闭合、关键文本、无外部资源、STATE 一致性（对照 tasks.md）、mermaid 与 dependencies.md 一致、SVG 字号、链接目标、静态回退、负向用例；Playwright 截图与 4 视口检查 | 已执行：check 9/9 pass；self-test 7/7 负向用例；截图 1440×6737 与 390×13438，overflow=0、JS 错误 0 |
| 验收汇总 | `node scripts/verify.mjs`（含 `--negative` 用例） | 汇总 test/e2e/文档/截图/链接/评审/泄漏扫描 | 全量 13 pass / 1 fail（FAIL=council-distinct-models：A6 模型多样性限制，见 §11 #17）；`--negative` exit 1；报告见 evidence/verify-report.json 与 verify-negative-report.json |

> 说明：tasks.md / plan.md 的集成验收命令写的是 `node test/integration/run-integration.mjs`，而当前集成目录使用 `run-integration.mjs` 驱动脚本；T010/T014 应统一入口或同时保留两种验收方式并在 evidence 记录实际命令与退出码。

## 8. 隔离 E2E 设计

原则：**不读写用户真实 Desktop profile 与会话记录/配置**；临时 `DSH_HOME`、临时 profile 与凭据副本都在系统临时目录创建并在结束时清理。**已知例外（SEC-5 披露）**：隔离 profile 启动的会话默认 cwd 仍解析为用户真实默认工作区 `C:\Users\<user>\Documents\deepseek-harness\default-workspace`；真实模型在该工作区上下文中运行（e2e 提示仅调用自定义 fixture 工具 `e2e_phase_mark` 与 `dsh_restart`，未修改用户文件）。若 e2e 被强杀，含临时凭据的 `dsh-auto-restart-e2e-*` 目录可能残留，需要手动清理。

1. **隔离 home**：在系统 temp 创建临时 `DSH_HOME`（非仓库目录）。
2. **初始化 profile**：用 `dsh --profile e2e --from-default-profile web` 生成隔离 profile（web 基础，不影响 Desktop）。
3. **安装插件与 fixture**：将 `dsh-auto-restart` 打成 tgz（或按 DSH plugin 机制）安装到 e2e profile：`dsh plugin --profile e2e add <tgz> --offline --ignore-scripts`（research.md §4）；同法安装 `test/fixture/dsh-auto-restart-fixture`（提供 `e2e_phase_mark`）。`E2E_MARKER_FILE` 指向临时目录内的标记文件。
4. **凭据**：仅当真实模型参与时，把 `.credentials.yaml`/`.env` 临时复制到临时 home（测试结束删除；不打印内容、不入库）。若不可用：记录真实错误，改用无 LLM 宿主夹具验证重启与投递路径，并在 evidence 明确标注“未验证真实模型续跑”。
5. **启动**：`DSH_HOME=<tmp> dsh --profile e2e --host 127.0.0.1 --port 0 --no-open`（或指定空闲端口），从 stdout 解析 tokenized URL（`host-out.log` 辅助）。supervisor 由插件自动拉起（或测试环境手动启动并设 `DSH_AUTO_RESTART_NO_SPAWN=1`）；测试间隔可用环境变量缩短（如 poll/idle 2–5 秒）。
6. **阶段 1**：Playwright 驱动 UI（`test/e2e/drive_ui.py`）发送阶段 1 指令，让 Agent 调用 `dsh_restart`（带 `continuePrompt`，要求阶段 2 调用 `e2e_phase_mark`），或由夹具触发等价工具调用。断言返回 `mode` 与登记。
7. **重启观测**：等待 `heartbeat.json` 的 `hostPid`/`bootId` 变化、`request.status === 'completed'`；检查 `supervisor.log` 的 `kill/kill.done/launch/launch.spawned/ready`。
8. **阶段 2**：新宿主自动投递续跑消息 → Agent 调用 `e2e_phase_mark` 写 `phase: 2` 标记；断言标记文件内容、会话持久化日志含续跑用户消息、全程无人工输入。
9. **截图与证据**：保存隔离会话截图与 evidence JSON；清理临时 home（含临时凭据）；不提交凭据。

风险与降级：端口 0 导致重启后 URL 变化（从新 host-out.log/输出重新解析）；隔离模型不可用（记录错误并降级、标注局限）；审批拦截（fixture 工具不触发审批；必要时在隔离 profile 调整策略，不绕过审批）。

## 9. Desktop 安装脚本内部步骤

`scripts/install-desktop.ps1`（Windows PowerShell 5.1 兼容）：

1. 参数：`-DryRun`、`-Uninstall`、`-ProfileDir`（默认 `$env:DSH_INSTALL_PROFILE_DIR`）、`-LocalPluginsDir`（默认 `$env:DSH_INSTALL_LOCAL_PLUGINS_DIR`）、`-SourceDir`（默认脚本上级 `dsh-auto-restart`）。
2. 定位 `node.exe`：先 `Get-Command node`；没有则尝试 DSH runtime 内置 node（`%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe`）与 `%ProgramFiles%\nodejs\node.exe`；找不到报错退出 1。
3. 把开关映射为 `install-desktop.mjs` 参数：`--dry-run`、`--uninstall`、`--profile-dir`、`--local-plugins-dir`、`--source-dir`，透传退出码。

`scripts/install-desktop.mjs`：

- 默认路径：`profileDir = path.join(os.homedir(), '.dsh', 'profiles', 'desktop')`；`localPluginsDir = path.join(os.homedir(), '.dsh', 'local-plugins')`；`sourceDir = path.resolve(here, '..')`；`linkDir = localPluginsDir/dsh-auto-restart`；`nmLink = profileDir/node_modules/dsh-auto-restart`；备份时间戳 `new Date().toISOString().replace(/[-:T]/g,'').slice(0,14)`。
- 校验：profile `package.json` 必须存在；源目录 `package.json.name === 'dsh-auto-restart'` 且含 `index.js`、`cordis.patch.yml`、`src/plugin/index.mjs`、`src/supervisor/main.mjs`。
- 安装：旧 `linkDir` 改名 `linkDir.bak-<stamp>`（若存在）；`copyPlugin` 复制顶层文件（`package.json`、`index.js`、`cordis.patch.yml`、`README.md`）与 `src/`、`scripts/`；备份 profile `package.json` 为 `package.json.bak-<stamp>-dsh-auto-restart`；写 `dependencies['dsh-auto-restart'] = 'link:' + linkDir（正斜杠）`、`dsh.profile.bundles` 去重追加 `dsh-auto-restart`；`node_modules/dsh-auto-restart`：已存在同目标 junction 则跳过，否则替换/备份后 `fs.symlinkSync(linkDir, nmLink, 'junction')`。`--dry-run` 只打印（`would ...`），不写盘、不改 profile。
- 卸载（`--uninstall`）：删除 `dependencies` 与 `bundles` 中的条目；若 `nmLink` 是链接则移除，若不是链接则警告保留（`removeLinkSafe` 拒绝删除非链接路径）；若 `linkDir` 存在则改名为 `linkDir.bak-<stamp>`；备份并写回 profile `package.json`。`--dry-run` 同样只打印。
- 退出后提示：完全退出并重启 DeepSeek Harness；状态/日志位于 `%USERPROFILE%\.dsh\auto-restart`；回滚可再跑 `--uninstall` 后重启。
- 已执行证据：evidence.md E3（临时假 profile 演练 DryRun/Install/Uninstall：exit 0；未触碰真实 Desktop profile）。

## 10. 安全、并发与故障边界

- **无网络**：插件、supervisor、脚本均不发起网络请求；supervisor 不监听端口，只通过状态目录文件协调（e2e 的浏览器与模型调用由 DSH 宿主负责，不属于本插件网络行为）。
- **权限**：不绕过宿主审批/沙箱；工具只做文件登记与状态读取；安装脚本仅操作用户指定的 profile/local-plugins 目录（默认用户目录，需用户手动运行）。
- **凭据**：e2e 凭据只在临时目录短暂存在并于结束删除；日志与状态摘要不含凭据；`continuePrompt` 在日志/摘要中截断（摘要 200 字符）。
- **并发**：
  - 多进程写同一 JSON：插件用 `mutateJsonFile`（`*.mutex` 文件锁）串行化读改写；原子 rename 避免半写文件；`request.json` 的 poll 去重按 `index`。
  - 重复 `dsh_restart`（Council R1 SEC-6/ARCH-02 修订）：`dsh_restart` 与 `dsh_restart_cancel` 的读-改-写整段在 `request.json.mutex` 内（锁序 request→registry）；已有 pending 时后到请求使旧 pending 变 `superseded`、旧登记变 `cancelled`；若当前请求 `status==='restarting'`，新请求被拒绝（`RESTART_IN_PROGRESS`），不覆盖正在进行的重启与登记。
  - 单例 supervisor：lock 文件 + 活 pid 检查；锁被夺走时旧进程自行退出。
  - 重复恢复（SEC-4 修订）：`resuming` 先写后发 + `resumed` 终态；同 hostPid 不重投；若在 `resuming` 后、`resumed` 前宿主崩溃，新 hostPid 的 boot 会重投一次（at-least-once，attempts≤2）；`continuePrompt` 应幂等。
- **故障边界**：
  - 心跳陈旧/缺失 → supervisor 只等待（不盲目 kill）。
  - 旧宿主 pid 无法终止或拉起失败 → 请求 `failed`，不无限重试；修复 `target` 后重新发起请求。
  - 新宿主未在 `readyTimeoutMs` 内写出新 bootId 心跳 → `failed (READY_TIMEOUT)`。
  - 状态目录不可写/解析失败 → 工具返回错误或读 fallback；心跳写失败不崩宿主。
  - supervisor 在 `restarting` 中途崩溃（Council R1 ARCH-01 修复）：新 supervisor 启动/tick 检测 `request.status==='restarting'` 且不在本进程内存阶段时自动接管——新 heartbeat bootId 已就绪→补写 completed；`restart.launchPid` 存活→进入 ready 等待不重复 launch；否则按旧宿主存活与否执行 kill/launch。launch 成功后持久化 `launchStartedAt/launchPid`。
  - kill 前身份复核（SEC-1 修复）：重读 heartbeat 要求 bootId===oldBootId、killPid===killedPid、心跳新鲜，并经 `verifyProcessIdentity`（tasklist/ps）核对镜像名与 `basename(target.command)` 一致；否则 `failed/IDENTITY_MISMATCH`，不 kill。
  - jobs 不可用（ARCH-03 修复）：`heartbeat.services.jobs===false` 时决策返回 `wait/jobs-unavailable`，不把宿主当空闲。
  - 宿主服务缺失（`agents`/`jobs`/`sessionController`）：活动采集降级（jobs=false）；恢复主通路不可用时尝试 agents 回退，仍失败记 `failed`。

## 11. 已知限制

1. 仅本地单机；无远程/跨机重启、无 Web 控制台、无多节点编排。
2. 不做插件热加载（交给 `dsh-hmr`），不做崩溃错误恢复（交给 `dsh-client-auto-continue`）。
3. 不自动修改 Desktop profile；需用户手动运行安装脚本并重启一次；脚本复制插件副本，源码更新后需重装。
4. （已由 Council R1 ARCH-01 修复）supervisor 在 `restarting` 中途崩溃由新 supervisor 自动接管恢复；极端窗口：launch 后、新 heartbeat 写入前 supervisor 再次崩溃仍可能重复 launch（新宿主单例/端口 0 降低影响）。
5. 登记条目在 `resuming` 后宿主崩溃会在新 hostPid 的 boot 重投一次（at-least-once，attempts≤2，见 SEC-4 修订）；`continuePrompt` 必须幂等。
6. 不支持跨会话代登记/代注入（SEC-2 修订：sessionId 必须等于 caller；未绑定条目只挂给同一 createdBy 的请求）。
10. `resume-registry.json` 中 `continuePrompt` 为明文（POSIX 目录 0700/文件 0600，Windows 继承用户 ACL）；不要把密钥/口令写入 `continuePrompt`，可重启前清理 `$DSH_HOME/auto-restart`。
11. supervisor 无自动退出条件、日志无轮转/上限（运维可手动清理 `*.log`）。
12. 隔离 e2e 的会话 cwd 指向用户真实默认工作区（SEC-5 披露，见 §8）；凭据临时复制在 temp，强杀时可能残留 temp 目录。
13. 低风险项：单例锁接管/文件锁为最佳努力；Windows 启动 supervisor 的 homeDir 含双引号/百分号环境变量时需清洗（建议不要设置含引号的 DSH_HOME）。
14. 安全残余（Council R1 SEC-1 后续 Low）：`verifyProcessIdentity` 仅核对进程镜像名 + 5s 心跳新鲜窗；同镜像进程的 pid 复用或伪造 `heartbeat.json` 在理论上仍可能误认目标。改进方向：在 heartbeat 记录主机进程创建时间/启动时间并作为第二因子比对（需宿主可获取父进程启动时间），或收紧状态目录 ACL。
15. `isReadyHeartbeat` 只校验新 bootId、hostPid 存活与 updatedAt；不校验新 hostPid 与 `launchPid`/目标进程树的关联（Desktop 下 launchPid=Electron 主进程、hostPid=其子宿主，不能要求相等）。同一状态目录若被多个 DSH 实例共享，理论上可能误认就绪；请保持 `$DSH_HOME/auto-restart` 专属单实例使用。
16. `dsh_restart_cancel` 为全局运维控制（不校验调用会话归属）；请求保留 `requestedBy` 供审计。verify 的 desktop-untouched 检查是 evidence.md 的人工记录文本，不重新哈希真实 Desktop profile。
17. **A6 模型多样性限制**：3 席 council 评审完成但仅获得 2 个不同模型（deepseek-v4-pro、deepseek-flash）；第三席由父路由 deepseek-flash 独立补充。vllm-sr/d3-ultra、d3-turbo 被路由安全网关拒绝；xd、local-kilo（xd/minimax 模型）、local-claude-code（403）、local-cursor-cli、local-copilot-cli、local-qoder 失败；Kilo 免费模型无输出/无效；无 Ollama/Codex。verify 以 `council-distinct-models` FAIL 如实记录（全量 13/14，exit 1），后续需在可用多模型路由环境补第三模型评审并生成 v2。
7. Desktop 重启终止 Electron 主进程树（`killPid = ppid`），对未保存状态无保护；依赖活动判定为空闲。
8. 集成 E2E 若隔离环境无可用模型凭据，只能退到无 LLM 夹具并标注“未验证真实模型续跑”。
9. 本手册编写时（T008）插件单测、集成、E2E、评审与交付尚未全部执行；最终行为以 evidence.md 记录为准。

## 12. 扩展点

- **supervisor 崩溃恢复**：启动时若读到 `request.status==='restarting'` 且宿主仍存活/已消失，可从文件重建阶段（重新 kill/launch 或标 failed），并在 `supervisor.log` 记录恢复决策。
- **更细的活动源**：在 `observeActivity` 增加其他活动类型（保持 `normalizeActiveAgents/collectRunningJobs` 归约契约）。
- **恢复策略**：可配置重试次数/退避（当前 `markFailed` + `bumpAttempt` 支持 attempts 记录）；可增加“仅重启不续跑”的显式开关。
- **UI/可观测**：可增加只读本地状态文件导出（不监听端口前提下由用户查看）；`workbench/index.html` 的 STATE 可继续作为进度与架构展示入口。
- **E2E 入口统一**：T010/T014 统一 `run-integration.mjs` 与 `node test/integration/run-integration.mjs` 的验收口径；S3 补齐 `test/e2e/run-e2e.mjs` 与截图产物。

## 13. 与 `dsh-hmr` / `dsh-client-auto-continue` 对照

| 维度 | `@deepseek-ai/dsh-hmr`（内置） | `dsh-client-auto-continue` 0.21.1（已装第三方） | 本功能（`dsh-auto-restart`） |
|---|---|---|---|
| 触发 | profile 重组合时自动重载可用部分 | 宿主重启后自动恢复最近 15 分钟内被打断的会话 | Agent 显式调用 `dsh_restart`；或 `dsh_resume_register` 预登记后由后续重启触发 |
| 是否重启宿主 | 否（重载配置/插件代码；不支持的变更仍 `restart-required`） | 不负责重启（只做重启后的恢复） | 是：外部 supervisor 真实 kill 旧进程树并 launch 目标 |
| 安全等待 | 不等 Agent 空闲 | 不等（恢复在重启后发生） | direct（无其他活动 + 短宽限）/ deferred（每 5 分钟轮询 + 空闲满 5 分钟） |
| 恢复对象 | 不涉及 | 最近 15 分钟内被打断的会话 | **仅显式登记**的 session id + continuePrompt（即使原会话未被“打断”） |
| 恢复投递 | — | 宿主内 followup / agents.resume 逻辑 | 主通路 `sessionController.prompt`，回退 `ctx.agents.resume` + `agent.followup` |
| 幂等/可取消 | — | 内部策略 | 单例 lock + `restarting/completed` 绑定 + 同 hostPid 不重发（跨 boot 重投 = at-least-once，attempts≤2）；`restarting` 期间拒绝新请求；`dsh_restart_cancel` 可取消 pending 请求与登记 |
| 与对方关系 | 不修改 HMR | 不依赖、不修改 | 共存；HMR 能处理的场景优先用 HMR；本功能补齐重启边界上的安全等待与显式续跑 |

## 14. 本轮验证命令与状态（T008 自检）

- `node workbench/check-workbench.mjs`：结果由本轮执行记录（见交付报告 exit code）；`--self-test` 验证负向用例可被检出。
- `python workbench/screenshot_workbench.py`：Playwright（Chromium）打开 `workbench/index.html`，输出截图到 `docs/screenshots/workbench-v1-initial.png`（另有 390 宽移动端截图）与视口/JS/无 JS 检查 JSON。
- 其他层命令（`npm test`、`node test/integration/*`、`node test/e2e/run-e2e.mjs`、`node scripts/verify.mjs`）在本手册编写时**尚未由 S4 执行**，其结果与退出码以 `specs/001-dsh-auto-restart-resume/evidence.md` 及后续 T009–T018 记录为准。
