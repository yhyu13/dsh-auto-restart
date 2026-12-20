# Data Model & File Formats

状态目录（homeDir）：`process.env.DSH_AUTO_RESTART_HOME` 优先；否则 `path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'auto-restart')`。所有写入使用「同目录临时文件 + rename」原子写；JSONL 追加用于日志。

## 1. config.json（可选；缺省由插件派生并写入）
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
- 环境变量覆盖（测试/部署）：`DSH_AUTO_RESTART_POLL_MS`、`DSH_AUTO_RESTART_IDLE_MS`、`DSH_AUTO_RESTART_GRACE_MS`、`DSH_AUTO_RESTART_HEARTBEAT_MS`、`DSH_AUTO_RESTART_READY_TIMEOUT_MS`、`DSH_AUTO_RESTART_TARGET_JSON`（JSON 字符串，整体覆盖 target）。
- 插件首次启动：若 config.json 不存在则创建；若存在则**保留**已有 target 与自定义值，仅补缺省字段。若 env TARGET_JSON 存在，总是覆盖运行时 target。
- target 派生：
  - 若 `process.argv` 含 `dsh-desktop-host/lib/index.js`（非 cli.js）→ Desktop：`kind:'desktop'`，`command = process.execPath`，`args=[]`，`env` 去掉 `ELECTRON_RUN_AS_NODE`；heartbeat 的 `killPid = process.ppid`（Electron 主进程）。
  - 否则 CLI/Web（dsh.cmd 启动的 cli.js）：`kind:'cli'`，`command = process.execPath`，`args = [...process.execArgv, ...process.argv.slice(1)]`，`env` 确保 `ELECTRON_RUN_AS_NODE=1`；`killPid = process.pid`。
  - 若 config.json 已有 target（如安装脚本预写），不覆盖。

## 2. heartbeat.json（插件写，supervisor 读）
```json
{
  "version": 1,
  "bootId": "uuid",                // 每次插件 apply 生成；宿主真重启必变
  "hostPid": 1234,
  "parentPid": 5678,
  "killPid": 5678,                 // Desktop=Electron main；CLI=hostPid
  "targetKind": "desktop|cli",
  "startedAt": 1700000000000,
  "updatedAt": 1700000000500,
  "pluginVersion": "0.1.0",
  "activeAgents": [{"id": "session-...", "origin": "root|subagent"}],
  "runningJobs": [{"id": "bash-...", "kind": "bash", "owner": "session-...|null"}],
  "activeCount": 1,
  "lastActivityAt": 1700000000400,
  "quietSince": null,              // activeCount>0 时 null；转为 0 时记当时时刻
  "services": {"jobs": true, "sessionController": true}
}
```
- 写入时机：apply 后立即写一次；每 `heartbeatIntervalMs` 写一次；`agent/status` 事件或 jobs 变化后尽快写。写失败不抛（记 plugin.log）。
- 活动采集：`activeAgents = ctx.agents.list().filter(a => a.status === 'running').map(a => ({id:a.id, origin:a.session?.header?.origin ?? 'root'}))`；`runningJobs`：对 `ctx.agents.list()` 每个 agent 调用 `ctx.jobs.list(agent.id)`，再对 `ctx.jobs.list()` 取无主任务，按 id 去重，保留 status ∈ {running, stopping}。

## 3. request.json（插件创建；supervisor 驱动状态）
```json
{
  "version": 1,
  "id": "req-uuid",
  "status": "pending|restarting|completed|failed|cancelled|superseded",
  "mode": "direct|deferred",
  "createdAt": 1700000000000,
  "requestedBy": "session-uuid",
  "reason": "string",
  "otherActiveAtRequest": 0,
  "activeAtRequest": 1,
  "pollIntervalMs": 300000,
  "idleWindowMs": 300000,
  "directGraceMs": 2000,
  "polls": [{"index":1,"at":1700000300000,"activeCount":0,"activeAgents":[],"runningJobs":0,"decision":"wait|restart","reason":"activity|idle-window-not-met|idle-window-met|direct-grace-met"}],
  "nextPollAt": 1700000300000,
  "restart": {"attempt":1,"startedAt":null,"oldHostPid":null,"oldBootId":null,"killedPid":null,"newHostPid":null,"newBootId":null,"completedAt":null,"error":null},
  "finishedAt": null
}
```
- 初始 `mode`：`otherActiveAtRequest === 0 && runningJobs === 0` 且无其他 running agent/子 agent → direct；否则 deferred。
- direct：`nextPollAt=null`；supervisor 观察 heartbeat.activeCount===0 且 `now - quietSince >= directGraceMs` → 重启。
- deferred：`nextPollAt = createdAt + pollIntervalMs`（之后每个轮询点 = createdAt + n×pollIntervalMs）；某轮询点 activeCount===0 且 `now - quietSince >= idleWindowMs` → 重启；否则记录 wait 并推进 nextPollAt。
- 新请求到来时旧 pending 请求置 `superseded`、finishedAt=now；其 pending 登记置 cancelled。

## 4. resume-registry.json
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
- 上限 100 条，超限裁剪最旧的终态条目。
- `dsh_resume_register` 新建 `requestId:null, status:pending`；`dsh_restart` 创建请求时把 `requestId:null` 的 pending 条目挂到新请求，并把带 continuePrompt 的当前会话新建条目（若已有同 session 的 pending 则更新内容）。
- 重启取消：该 requestId 的 pending 条目 → cancelled。
- 恢复（新宿主插件）：仅处理 `status==='pending'` 且存在 request（`status∈{restarting,completed}` 且 id 匹配）的条目；置 `resuming`→投递→`resumed`；失败 `failed`（attempts<2 时允许本次 boot 内重试一次）。

## 5. 其它文件
- `supervisor.lock`：`{"pid":123,"startedAt":...}`；`wx` 创建；持有者死亡可接管；退出删除。
- `plugin.log` / `supervisor.log`：JSONL，每行 `{ts, event, ...}`；日志只记元数据，不记凭据；prompt 文本可截断到 200 字符。
- `host-out.log` / `host-err.log`：supervisor 重新拉起目标时的 stdout/stderr 追加文件。

## 6. Council R1 后修订（数据/字段与语义）

- `heartbeat.json`：`services.jobs=false` 表示本 boot 无法观测后台任务；`shared/timing.evaluateRestart` 返回 `wait reason='jobs-unavailable'`，不得重启。supervisor kill 前必须重读 heartbeat 校验 `bootId === restart.oldBootId`、`killPid === restart.killedPid`、心跳新鲜（`updatedAt` 在 `heartbeatStaleMs` 内），并核对进程镜像名（expectedImage = basename(config.target.command)）。
- `request.json`：`status='restarting'` 期间拒绝新 `dsh_restart`（不覆盖）；`restart` 增加持久化恢复标记 `launchStartedAt`、`launchPid`（launch 成功后写入）。新 supervisor 接管 restarting 的判定：新 bootId heartbeat 已就绪→completed；`launchPid` 存活+launchStartedAt→等待 ready 不重复 launch；否则按旧宿主存活与否进入 kill/launch。
- `resume-registry.json`：`resuming` 且 `hostPid` 不同（新宿主 boot）可被再次认领重投，语义为 at-least-once，attempts 上限 2；同 hostPid 不重复投递；`continuePrompt` 为明文（POSIX 文件 0600、目录 0700），不要写密钥。
- 登记限制：`dsh_resume_register` / `dsh_restart` 的 `sessionId` 必须等于 caller，否则 `CROSS_SESSION_FORBIDDEN`；`attachUnboundEntries(homeDir, requestId, {createdBy})` 仅挂接 `createdBy === requestedBy` 的 pending 未绑定条目。
- 工具请求的串行化：`request.json.mutex` 包裹 dsh_restart/dsh_restart_cancel 的读-改-写整段；registry 内部再取自身锁（锁序 request→registry）。
- 权限：`ensureDirSync` 在 POSIX chmod 0700；`writeJsonAtomic`/`appendJsonl` 文件 mode 0600；Windows 走用户目录 ACL 继承。

## 7. Council R1 MIN 非阻塞项记录
- `dsh_restart_cancel` 为全局运维控制（不校验调用会话归属）；任意工具调用者可取消 pending 请求，审计依据 `request.requestedBy`。
- `isReadyHeartbeat` 校验新 bootId、hostPid 存活与更新时间，但不校验新 hostPid 与 `launchPid`/目标进程树的关联（Desktop 下 launchPid=Electron 主进程、hostPid=其子宿主，二者天然不同）；同一状态目录若被多个 DSH 实例共享，理论上可能误认就绪，应保持自动重启状态目录专属单实例使用。
- verify 的 desktop-untouched 检查是 evidence.md 人工记录（文本 attestation），verify 不重新哈希用户真实 Desktop profile。
