# Supervisor ↔ Plugin 契约

## 模块边界
- `src/shared/*.mjs`（由 S0 提供，S1/S2 只读使用）：`constants.mjs`、`paths.mjs`、`fs-store.mjs`、`config.mjs`、`timing.mjs`、`activity.mjs`。
- `src/supervisor/main.mjs`（S1 入口）：CLI `node src/supervisor/main.mjs --home <dir>`；解析环境变量 `DSH_AUTO_RESTART_HOME`；单例锁；循环。必须只依赖 Node 内置模块与 `../shared/*`。
- `src/supervisor/runner.mjs`（S1）：`killTarget(pid, opts)`、`launchTarget(target, logFds, opts)`、`waitForNewBoot({...})`，平台分支（win32: `taskkill /PID pid /T /F`；其他: SIGTERM→SIGKILL）。可注入依赖便于单测。
- `src/supervisor/loop.mjs`（S1）：`createSupervisorLoop({homeDir, config, clock, runner, log, now})` 返回 `{tick(), run()}`；**tick 必须是纯决策 + 可注入副作用**，单测用假时钟。决策必须调用 `shared/timing.evaluateRestart`（或等价纯函数，但以 timing.mjs 为唯一真相）。
- `src/plugin/index.mjs`（S2）：`export const name = 'dsh-auto-restart'`；`export function apply(ctx, config = {})`；返回/登记 disposer；不阻塞启动。
- `src/plugin/heartbeat.mjs`、`tools.mjs`、`registry.mjs`、`resume.mjs`、`supervisor-control.mjs`（S2 内部可自定拆分，但对外行为遵契约）。
- `index.js`：`export { name, apply } from './src/plugin/index.mjs'`。
- `cordis.patch.yml`：`- insert:\n    - id: dsh-auto-restart\n      name: dsh-auto-restart`。
- `package.json`：`name: "dsh-auto-restart"`, `version: "0.1.0"`, `type: "module"`, `main: "index.js"`, `exports: {".":"./index.js","./supervisor":"./src/supervisor/main.mjs","./package.json":"./package.json"}`, `files: ["index.js","cordis.patch.yml","src","test","README.md"]`, `dsh: {"bundle":{"patch":"./cordis.patch.yml"}}`, `scripts: {"test":"node --test test/*.test.mjs", "test:all":"node --test test/**/*.test.mjs"}`（Windows 下 node --test glob 兼容性注意；可用 `node --test test` 递归）。

## 必要行为（S1 supervisor）
1. 启动：建/接 `supervisor.lock`；写 `supervisor.log` 的 `supervisor.start`；循环每 `min(1000, max(100, pollIntervalMs/4))` ms tick 一次，直到 SIGTERM/SIGINT 或 lock 被抢。
2. tick：
   - 读 `request.json`、`heartbeat.json`（解析失败/缺失按 null，继续）。
   - 若自身处于 `restarting` 内存阶段（已在杀/启动/等待新 boot），只推进该流程：等待 killPid 死亡 → 启动 target → 轮询 heartbeat 出现且 `bootId !== oldBootId && updatedAt > launchStart` → 写 request: status=completed、restart.completedAt/newHostPid/newBootId、finishedAt；失败（readyTimeoutMs）→ status=failed、error；继续待命。
   - 否则若 request.status==='pending'：调用纯决策 `evaluateRestart({request, heartbeat, now, nowForConfig})`：
     - `actions: [{type:'poll', poll:{...}}, {type:'restart', reason}] | {type:'wait', reason}`（具体结构见 timing.mjs 注释；S0 定义并由 S1/S2 测试锁定）。
     - 写入 poll 记录/nextPollAt（原子写 request.json）；
     - 若决定 restart：先写 request.status='restarting' + restart.startedAt/oldHostPid/oldBootId/killedPid（来自 heartbeat.killPid）；再 kill，进入内存 restarting 阶段。
   - 若 request 为 terminal（completed/failed/cancelled/superseded）且内存无进行中阶段：空闲等待（不删 request；新请求由插件覆盖）。
3. 单例：lock 文件被活 pid 持有 → 退出 0；死 pid/损坏 → 原子替换接管。`process.kill(pid, 0)` 在 Windows 对不存在 pid 抛错即视为死。
4. 日志事件（JSONL）：`supervisor.start`、`supervisor.exit`、`tick.wait`（降噪可省）、`poll`、`decision`、`kill`、`kill.done`、`launch`、`ready`、`failed`。
5. 目标启动：`child_process.spawn(target.command, target.args, {cwd: target.cwd || process.cwd(), env: {...process.env, ...target.env}, windowsHide: true, stdio: ['ignore', outFd, errFd]})`；写 `target.spawned`（pid）。启动失败/非零早退记 failed。
6. 不在任何情况下调用网络；不读取无关用户文件。

## 必要行为（S2 plugin）
- 在 `apply` 中：
  1. 计算 homeDir / 配置；生成/补全 config.json（不覆盖已有 target）、bootId（randomUUID）、startedAt。派生 target 规则见 data-model。
  2. 注册活动跟踪（heartbeat）：初始写入；定时器 `heartbeatIntervalMs`（unref 定时器以免阻止退出）；监听 `ctx.on('agent/status', ...)`（若可用）在事件时立即重算写一次；收集 agents/jobs 如 data-model；更新 lastActivityAt/quietSince。
  3. 注册工具（ctx.inject(['tools']) 或 ctx.tools）与 disposer。
  4. 启动恢复协程：异步等待 `sessionController`（或 agents）就绪（≤60s，500ms 间隔），执行 `resumePendingOnBoot`（见下）。
  5. `ensureSupervisor`：若 `DSH_AUTO_RESTART_NO_SPAWN !== '1'` 且 lock 非活，detached spawn `process.execPath [supervisorMainPath, '--home', homeDir]`，env 继承 + `ELECTRON_RUN_AS_NODE:'1'` + `DSH_AUTO_RESTART_HOME:homeDir`，stdio ignore、windowsHide、unref；unref 定时重试（如 5s）直到 lock 活；dispose 时清定时器。
  6. 所有监听/定时器登记 disposer；`ctx.effect` 可用时同时接入；不抛未捕获异常；日志写 `plugin.log`。
- 恢复执行 `resumePendingOnBoot`：
  - 读取 request/registry；仅当 request 存在且 `status∈{restarting,completed}` 时，处理 `entry.status==='pending' && entry.requestId===request.id` 的条目（进入 claimed 状态置 resuming + bootId + hostPid，写回；再投递）。
  - 主通路：`await sessionController.prompt({requestId: randomUUID(), sessionId: entry.sessionId, mode: 'queue', content: [{type:'text', text: entry.continuePrompt}]}, AbortSignal.timeout(30000))`；成功 accepted → resumed。
  - 回退（无 sessionController 或无 prompt）：`ctx.agents.get(sessionId)`，无则 `ctx.agents.resume({resumeSessionId: sessionId, agentOptions: currentSelection?...})`（参考 auto-continue materializeStored；preset mount 可用 ctx.get('agentPresets').resolve/mount）；然后 `agent.followup(createUserMessage({content:[{type:'text',text}], source:{kind:'user'}}))`；注意回退导入 `createUserMessage` 可能不可用（宿主模块解析）；因此优先 sessionController，回退仅在可解析 @deepseek-ai/dsh-llm 时尝试，否则记 failed。S2 应与宿主真实模块可用性对齐：隔离 e2e 验证主通路。
  - 每条后写 registry 原子更新 + plugin.log（entry id、status、hostPid）。返回摘要。
- 工具行为见 `contracts/tools.md`。工具执行不得 await 长时间等待重启（只登记即返回）。

## 测试职责
- S1：`test/supervisor.*.test.mjs`（假时钟/假 runner/临时目录）：direct/deferred 决策、轮询次数与 nextPollAt、有活动不重启、取消/superseded 不重启、kill→launch→ready 完整流、失败超时、单例锁、原子写并发。
- S2：`test/plugin.*.test.mjs`（mock ctx：agents/jobs/sessionController/tools/事件/定时器）：工具参数校验与返回、请求创建 direct/deferred 判定、登记/取消/取代、heartbeat 活动采集（turn/subagent/job）、恢复 idempotent（只处理绑定已完成请求的 pending）、boot 主通路 prompt 调用参数、disposer 清理。
- S3：`test/e2e/*` 真实隔离 DSH 启动/安装/两阶段脚本/Playwright/截图/清理。

## Council R1 修订（2026-12-20）

### S1（supervisor）追加
- 崩溃恢复（ARCH-01）：见 spec §8 R4 补充 与 data-model §6；需持久化 `restart.launchStartedAt/launchPid`、处理 `status==='restarting'` 的接管、日志 `recover.completed/recover.resume`。
- kill 前身份复核（SEC-1）：`runner.verifyProcessIdentity(pid, {expectedImage, platform, spawnSyncImpl})`；loop kill 阶段先重读 heartbeat（bootId/killPid/新鲜）再验镜像名，失败置 `failed/IDENTITY_MISMATCH` 不 kill，日志 `identity.mismatch`。
- `runner.launchTarget` 支持 `target.unsetEnv`（Desktop 不继承 ELECTRON_RUN_AS_NODE）。

### S2（plugin）追加
- `dsh_restart`/`dsh_resume_register` 限制 sessionId===caller（CROSS_SESSION_FORBIDDEN）。
- `dsh_restart` 在 request 互斥锁内检查 current.status：`restarting` → `RESTART_IN_PROGRESS` 拒绝；`pending` → 取消旧登记/挂接（仅 createdBy 匹配）/登记新续跑/写 superseded+新 request。
- `dsh_restart_cancel` 同一互斥锁；`attachUnboundEntries(homeDir, requestId, {createdBy})` 仅挂同一 createdBy 条目。
- heartbeat：jobs 缺失/抛错 → `services.jobs=false`；`createUserMessage/prompt` 主通路保持。

### Shared（S0）追加
- `evaluateRestart`：`heartbeat.services.jobs===false` → wait `jobs-unavailable`（ARCH-03）。
- `ensureDirSync` POSIX 0700、写文件 0600（SEC-3）。

### 恢复语义
- at-least-once（SEC-4）：`resuming` 在 hostPid 不同的新 boot 可被重投（attempts≤2）；同 hostPid 不重投；手册/文档不得声称"不重发/安全优先不重试"。
