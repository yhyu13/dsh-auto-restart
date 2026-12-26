# DSH External Driver HTTP API

Other coding agents can drive DeepSeek Harness through the local authenticated Web GUI server. No separate MCP server is required to start.

## Discovery

1. Read the newest `dsh web: http://127.0.0.1:<port>/?token=<token>` line from `~/.dsh/auto-restart/host-out.log` (or the host stdout you launched with).
2. Use the same origin and token for all requests below. Do not print the token in logs or commit it.
3. All endpoints require the live DSH web Peer (`auth: 'required'`); unauthenticated requests return 401/403/503.

## Endpoints

- `GET /dsh-auto-restart/status`
  Returns `{ version, generatedAt, autoResume: { count, entries }, request, guard }`.
- `POST /dsh-auto-restart/restart`
  Body: `{ reason?, sessionId?, continuePrompt?, cwd? }`.
  Always creates a `manual: true` restart request: 5s cancel grace, active agents including the caller are never excluded, all non-archived drafts/attachments hold the restart. Pass `continuePrompt` to register post-restart auto-output for that session.
- `POST /dsh-auto-restart/cancel`
  Body: `{ requestId? }`. Cancels the pending request and its unbound resume entry.
- `POST /dsh-auto-restart/prompt`
  Body: `{ sessionId, prompt, requestId?, mode?: 'queue'|'steer', clientTimeZone? }`.
  Calls host `sessionController.prompt` on the target session. `requestId` is idempotent for 10 minutes.

## Example (PowerShell)

```powershell
$line = (Get-Content "$env:USERPROFILE\.dsh\auto-restart\host-out.log" | Select-String 'dsh web: http://127\.0\.0\.1:' | Select-Object -Last 1).Line
$base = ($line -split 'dsh web: ')[1]
$headers = @{ 'content-type' = 'application/json' }
Invoke-RestMethod "$base/dsh-auto-restart/status" | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Post "$base/dsh-auto-restart/restart" -Headers $headers -Body (@{ reason='RSI loop'; sessionId='session-...'; continuePrompt='继续验证本次改动' } | ConvertTo-Json)
Invoke-RestMethod -Method Post "$base/dsh-auto-restart/prompt" -Headers $headers -Body (@{ sessionId='session-...'; prompt='跑完测试后回报结果'; requestId='rsi-step-1' } | ConvertTo-Json)
```

## RSI iteration loop

1. External coding agent edits plugin files and runs tests.
2. Calls `/restart` with `continuePrompt` (or `/prompt` to a running session).
3. Supervisor waits for idle, 5s manual grace, human-busy lease, and non-archived draft guards, then restarts DSH.
4. Resume registry delivers `continuePrompt` to the registered session; the DSH agent verifies and reports.

## Safety notes

- Never bypass `manual: true` or pass `force: true`: the guards are intentional.
- `/prompt` accepts only non-empty text up to 8000 chars and valid `queue`/`steer` mode.
- Request bodies are capped at 64KB. The endpoint logs `external_api.*` events into `~/.dsh/auto-restart/plugin.log`.
