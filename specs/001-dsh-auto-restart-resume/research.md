# Research & Prior Art（Phase 0）

日期：2026-12-19。依据：本机 DSH 0.2.2-rc.5 安装包 `app.asar` 解包源码（`.scratch/asar`，只读研究用，不作为交付物）、已装插件源码、CLI 实测。

## 1. DSH 启动与 profile 机制

- CLI：`C:\Users\yuhang\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`，实测 `dsh --version` → `0.2.2-rc.5`。
  - `dsh.cmd` 内容：`set ELECTRON_RUN_AS_NODE=1`，然后 `"...DeepSeek Harness.exe" --expose-internals "...app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js" %*`。
  - `dsh --help`：`--profile <name>`、`--from-default-profile <name>`、`--patch`、`--dump-config`；`dsh plugin --profile <name> ...` 转发 pnpm。
  - `dsh web --help`：`--host`、`--port 0`、`--no-open`、`--public-url`；适用于隔离 profile 验收。
  - `dsh headless --help`：`--session-id <id> "continue"` 可恢复会话并执行一次任务（备选恢复通路；本 spec 主通路为宿主内 `sessionController.prompt`）。
- Profile = `$DSH_HOME/profiles/<name>`（package.json dependencies + dsh.profile.bundles + cordis.patch.yml）。`dsh --profile <p> --from-default-profile web` 可初始化隔离 profile。
- Desktop 进程：Electron 主进程 `DeepSeek Harness.exe`（无 `--type`）→ 子进程 `DeepSeek Harness.exe --expose-internals ...dsh-desktop-host/lib/index.js ...`（真实宿主）→ 其下工具/子进程。Desktop 启动的是 `profile: "desktop"`，Web 端口由宿主选择（本会话 64240）。
- 会话持久化：`$DSH_HOME/sessions/<workspace-slug>/session-<uuid>/session.v4.jsonl.zstd`。

## 2. 插件可用的宿主 API（来自解包源码）

- 工具注册（AgentOS 实践 + 源码）：`ctx.inject(['tools'], c => c.tools.register({name, description, parameters, output:{schema,render}, execute(args, exec)}))`；清理用 disposer + `ctx.effect`。
- Agent 运行时（`dsh-agent/src/runtime-types.ts`）：
  - `Agent.status: 'idle' | 'running'`；事件 `ctx.on('agent/status', ({agent,status}) => ...)`（"running begins when waking input starts ... idle means no driver is active"）。
  - `agent.followup(message)`、`agent.steer(message)`、`agent.inject(message)`、`agent.cancel(cause, opts)`。
  - 服务 `ctx.agents`：`get(id)`、`list()`、`create({...})`、`resume({resumeSessionId, agentOptions, setup})`（`dsh-agent/src/index.ts:410-600`）。
- 会话控制器（`dsh-api-session-controller`）：
  - `SessionController.prompt(request, signal)`（`src/index.ts:467`）是 @Remote 方法；请求 `{requestId, sessionId, mode:'queue'|'steer', content:[{type:'text',text}], clientTimeZone?}`。内部 `resolveAgent` 会冷恢复并挂载 preset（`src/agent.ts:298-318`：`sessionQuery.observeSession` → `agentPresets.mount` → `ctx.agents.resume`），随后 `agent.followup(createUserMessage(...))`（`src/commands.ts:321-384`）。适合作为恢复投递主通路。
- 后台任务（`dsh-jobs`）：`ctx.jobs.list(caller?)` 返回 `JobView[]`；状态 running/stopping/completed/killed/failed（本地实现 `dsh-jobs-local`）。
- 预设与模型：`ctx.get('agentPresets')`、`ctx.get('agentDefaultModel')`（auto-continue 的 `materializeStored` 使用）。
- 事件：`ctx.on('session/event', (session, event)=>...)`，事件类型含 `turn/start`、`turn/end`、`user/message`、`assistant/message`、`tool/call`、`agent/inbox/inserted` 等。
- Web 路由（可选）：`ctx.inject(['webServer'], c => c.webServer.register({kind:'exact', path, handler}))`（AgentOS 使用）；本功能不需要 HTTP 路由。

## 3. 现有方案对照

| 方案 | 能力 | 与本功能差异 |
|---|---|---|
| `@deepseek-ai/dsh-hmr`（内置） | profile 重组合时重载插件源码/配置（需 profileContext；`root` 配置） | 不做"等所有 Agent 空闲再重启"，不负责显式登记续跑；部分变更仍 restart-required |
| `dsh-client-auto-continue`（已装 0.21.1，第三方） | 错误恢复、宿主重启后 15 分钟内被打断会话自动续跑 | 非显式登记；无"Agent 触发安全重启 + 等待空闲 + 轮询窗口"；依赖其自有配置 UI |
| 社区仓库线索（检索到标题） | dsh-restart、dsh-phoenix、dsh-preset-reload | 仅搜索命中，未逐一验证源码；设计不依赖 |
| 本功能 | `dsh_restart` 等工具 + 外部 supervisor + 显式恢复登记表 + 心跳活动判定 | 覆盖 HMR 无法处理的"重启 + 继续两阶段任务"链路 |

## 4. 隔离验证通路（计划）

1. 临时 `DSH_HOME`（系统 temp，非仓库），`dsh --profile e2e --from-default-profile web`。
2. 临时复制 `.credentials.yaml` / `.env`（若模型需要）到临时 home；测试结束删除；不打印内容、不入库。
3. `dsh plugin --profile e2e add <tgz> --offline --ignore-scripts`。
4. `DSH_HOME=<tmp> dsh --profile e2e --host 127.0.0.1 --port <free> --no-open` 启动；解析 stdout 的 tokenized URL。
5. Playwright/浏览器驱动 UI 发送阶段 1 指令；观察 heartbeat hostPid/bootId 变化、会话标记文件、截屏。
6. 若真实模型在隔离环境不可用：记录实际错误，改用无 LLM 的宿主夹具验证插件投递/重启路径，并明确写成未验证真实模型续跑（不冒充通过）。

## 5. 评审模型候选

`pstack_models` 实测可用：`deepseek-account/deepseek-v4-pro`、`deepseek-official/deepseek-flash`、`vllm-sr/vllm-sr/d3-ultra`（另见 `deepseek-account/deepseek-flash`、`local-kilo/...`）。三席计划使用三种不同模型，经 `subagent`（显式 provider/model）或 `l3_trigger_blind_panel` 若其支持多模型。
