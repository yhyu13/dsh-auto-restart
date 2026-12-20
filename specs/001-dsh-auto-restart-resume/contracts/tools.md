# Tool Contracts（给模型调用的 4 个工具）

所有工具通过 `ctx.inject(['tools'], ...)` 调用 `tools.register(def)` 注册；返回字符串（JSON 文本），`output: { schema: {type:'string'}, render: (_a, v) => [{type:'text', text:String(v)}] }`。参数使用 PTC 支持的子集（type/properties/required/description/enum）。

## dsh_restart
```json
{
  "name": "dsh_restart",
  "description": "请求重启 DeepSeek Harness 宿主（用于加载插件改动）。若现场无其他活跃 Agent/后台任务则本轮结束后直接重启；否则登记重启事件，等待轮询确认空闲满窗口后自动重启。可传 continuePrompt 在重启后自动续跑本会话。",
  "parameters": {
    "type": "object",
    "properties": {
      "reason": {"type": "string", "description": "重启原因（可选）"},
      "continuePrompt": {"type": "string", "description": "可选：重启后自动发给登记会话的续跑指令；提供即登记恢复"},
      "sessionId": {"type": "string", "description": "可选：要恢复的会话 id，默认当前会话"}
    },
    "required": []
  }
}
```
返回 JSON 文本示例：
```json
{"ok":true,"requestId":"req-...","mode":"direct","active":{"activeCount":1,"otherActiveAgents":0,"runningJobs":0},"resume":{"registered":true,"entryId":"res-...","sessionId":"session-..."},"timing":{"pollIntervalMs":300000,"idleWindowMs":300000,"directGraceMs":2000},"next":"turn-end-then-restart|poll-wait"}
```
错误（`ok:false,error`）：参数非法、无会话上下文、状态目录不可写、取消时找不到请求等。

## dsh_resume_register
```json
{"type":"object","properties":{"continuePrompt":{"type":"string","description":"重启后发送给该会话的续跑指令"},"sessionId":{"type":"string","description":"可选：目标会话 id，默认当前会话"}},"required":["continuePrompt"]}
```
返回：`{"ok":true,"id":"res-...","sessionId":"session-...","status":"pending"}`。

## dsh_restart_cancel
```json
{"type":"object","properties":{"requestId":{"type":"string","description":"可选：要取消的请求 id；缺省取消当前 pending 请求"}},"required":[]}
```
返回：`{"ok":true,"cancelled":true,"requestId":"...","cancelledResumeEntries":1}` 或 `{"ok":true,"cancelled":false,"message":"no pending restart request"}`。

## dsh_restart_status
```json
{"type":"object","properties":{},"required":[]}
```
返回：`{"ok":true,"homeDir":"...","heartbeat":{...}|null,"heartbeatFresh":true,"request":{...}|null,"registry":{"pending":0,"resuming":0,"resumed":1,"failed":0,"cancelled":0,"entries":[{id,requestId,sessionId,status,resumedAt,error,continuePrompt(截断200)}]},"supervisor":{"lockAlive":true,"pid":123,"logTail":["..."]}}`。

## 参数校验规则
- 必填字符串非空；可选 sessionId 格式不强制但需为非空字符串；拒绝超长（continuePrompt > 8000 字符返回错误）。
- 所有文件操作失败返回 `{ok:false,error:"CODE: message"}`，不抛未捕获异常。
- 获取调用会话 id：`exec?.agent?.session?.id ?? exec?.session?.id ?? exec?.agent?.id`；取不到则返回错误（dsh_restart / dsh_resume_register 需要；status/cancel 不需要）。

## Council R1 修订（2026-12-20）

- `dsh_restart` 与 `dsh_resume_register`：若传 `sessionId` 且不等于调用者会话 → `{"ok":false,"error":"CROSS_SESSION_FORBIDDEN: ..."}`（只登记调用者自己的会话）。
- `dsh_restart`：当 `request.json` 当前 `status === 'restarting'` → `{"ok":false,"error":"RESTART_IN_PROGRESS: ...","requestId":"<当前请求 id>"}`，不修改 request/registry；不得覆盖正在进行的重启。
- `dsh_restart` / `dsh_restart_cancel`：整个读-改-写包在 `request.json.mutex` 内（锁序 request→registry），消除并发 TOCTOU；未绑定 `requestId:null` 条目只挂给 `createdBy === requestedBy` 的新请求。
- `dsh_restart_status`：`supervisor.lockAlive / pid / logTail` 保留；heartbeat 中 `services.jobs=false` 时说明当前不可安全自动重启（wait reason `jobs-unavailable`）。
- 错误码补充：`CROSS_SESSION_FORBIDDEN`、`RESTART_IN_PROGRESS`；supervisor 侧 `IDENTITY_MISMATCH`（写入 request.error）。

### dsh_restart_cancel 设计说明（Council R1 MIN 非阻塞）
- 取消是宿主级全局控制：任意可调用工具的会话均可取消当前 `pending` 请求与关联未续跑登记（不校验 requestedBy/caller）；请求中保留 `requestedBy` 便于审计。若未来多租户隔离，可收紧为仅 requestedBy 可取消。
