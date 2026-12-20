# 可行性探测记录（T007 / S3）

- 日期：2026-12-20（Asia/Shanghai），Windows 11，PowerShell。
- 主机：Node v22.16.0，npm 10.9.2；DSH 0.2.2-rc.5（`C:/Users/yuhang/AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd`）；Python 3.13.12。
- 所有 `dsh` 调用都带临时 `DSH_HOME=<temp>/home`，未写入用户真实 `~/.dsh` 的 profile/sessions/settings；报告与日志中的 `token=` 全部替换为 `[REDACTED]`。
- 探测用的临时目录在收尾时已删除；长期证据见 `specs/001-dsh-auto-restart-resume/evidence/e2e/`。

## 1. Python Playwright 可用性

命令（exit 0）：

```powershell
python --version
python -c "import playwright; from playwright.sync_api import sync_playwright; print('ok')"
```

结果：Python 3.13.12；输出 `ok`。Chromium headless 启动、1440x1080 截图、DOM 文本读取与输入提交均实测成功。
Node Playwright 回退位置（`npm root -g`、`~/.dsh/profiles/desktop/node_modules/playwright`、`~/.dsh/profiles/web/node_modules/playwright`）由 `run-e2e.mjs` 在缺少 Python Playwright 时检查并记入证据；本机 Python Playwright 可直接使用，未触发 Node 回退。

## 2. 临时 DSH_HOME 下初始化隔离 profile

命令（exit 0，DSH_HOME=<temp>/home，cwd=<temp>/work）：

```powershell
& $dsh --profile e2e --from-default-profile web --dump-config
```

结果：生成 `<temp>/home/profiles/e2e/{package.json,cordis.patch.yml,cordis.yml,pnpm-workspace.yaml}`；package.json 的 `dsh.profile.bundles` 为 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`；`--dump-config` 输出约 46 KB 并 exit 0。用户 `~/.dsh/profiles` 未被读取用于写入，也未改动任何已有 profile。

## 3. 插件打包与安装（官方 CLI）

- `npm pack --pack-destination <temp>/tgz --json`：fixture tgz 1284 bytes；`dsh-auto-restart` tgz 约 100–105 KB（随 S1/S2 源码变化）。
- `dsh plugin --profile e2e add <tgz> --offline --ignore-scripts`（逐个安装，exit 0，pnpm v11.28.5）：
  - profile `package.json` 的 `dependencies` 写入 `file:<tgz 路径>`，`dsh.profile.bundles` 追加包名；
  - `dsh --profile e2e --dump-config` 中同时出现 `- id: dsh-auto-restart-fixture` 与 `- id: dsh-auto-restart`；
  - `dsh-auto-restart` 插件加载后 `heartbeat.json` 出现，`services` 为 `{"jobs":true,"sessionController":true}`。
- 脚本保留手工回退路径（写 `dependencies` + `dsh.profile.bundles` + `node_modules` junction），本次 CLI 安装成功，回退路径未触发。

## 4. 临时 home 下启动 `dsh web`

命令（DSH_HOME=<temp>/home，cwd=<temp>/work）：

```powershell
dsh --profile e2e --host 127.0.0.1 --port 0 --no-open
```

结果：

- stdout 首行形态：`dsh web: http://127.0.0.1:<随机端口>/?token=<随机 token>`（约 1.8–3.6 s 出现；报告/证据中 token 已脱敏）。
- 访问 tokenized URL 返回 HTTP 303（换 cookie 后进入 UI）；带 Storage State 重新打开时 URL 变为 `http://127.0.0.1:<端口>/`。
- 同一 profile 重启用 `--port 0` 会分配新端口，新 URL 由 supervisor 追加写入 `<temp>/home/auto-restart/host-out.log`：实测 `61469 -> 61556`、`61878 -> 61978`。
- 首次启动的临时 home 没有 settings，页面会弹出「预览版说明」对话框；`drive_ui.py` 仅在检测到该通知时点击「继续」，不点击任何工具审批按钮。

## 5. 模型凭据复制与页面对话

- 只把 `~/.dsh/.credentials.yaml` 与 `~/.dsh/.env` 复制到 `<temp>/home`（不复制 settings，不打印内容）；两者在本机均存在并复制成功。
- 页面模型显示 `DeepSeek-V4.1-Flash High`。发送 `Reply with exactly the word READY and nothing else.` 后：
  - 独立探测：约 1.0 s 出现 `READY`；
  - `run-e2e.mjs --preflight`：509–511 ms 出现 `READY`（截图 1440x1080，约 52 KB）；
  - 多次运行均成功，无审批弹窗。

## 6. UI 交互要点（实测）

- 输入框：可见且面积最大的 `[contenteditable="true"]`（DIV，占位「发消息或创建任务, / 调用指令, @ 文件或对话」），`fill()` + `Enter` 发送成功，发送后输入框清空；脚本仍保留「发送」按钮/几何位置回退。
- 会话条目：`div[role="treeitem"][data-row-key="session:<sessionId>"]`；标题由会话 LLM 自动生成（如 `Two-phase restart E2E test`）。
- 会话选择：`localStorage["dsh.sessions.current"] = {"sessionId":"session-..."}`。带 Phase 1 保存的 `storage_state` 打开新 URL 可直接恢复会话；未恢复时 `drive_ui.py phase2` 会点击 `data-row-key="session:<sessionId>"`，随后等待 `PHASE2_COMPLETE`。
- 阶段 1 的 `dsh_restart` 与阶段 2 的 `e2e_phase_mark` 调用均未触发审批/权限弹窗（脚本对审批按钮只记录不点击）。

## 7. 完整两阶段 `run-e2e.mjs` 实测

命令（exit 0）：

```powershell
cd C:\Git-repo-AI\6_Dev\DSH_Plugin\dsh-auto-restart
node test/e2e/run-e2e.mjs
```

最终证据目录：`C:/Git-repo-AI/6_Dev/DSH_Plugin/specs/001-dsh-auto-restart-resume/evidence/e2e/20261220-021013/`（此前一次 `20261220-020903/` 亦为 PASS；后者早于 phase1 等待 `request.json` 与 zstd 多帧解码的小修正）。

- 结果：`SUMMARY E2E PASS hostPid=72972->55076 bootId=f6295320->877eb231 ...`，25 个步骤全 `pass`。
- 初始宿主：`hostPid=72972`，`bootId=f6295320-faff-4322-94bb-ca941763c785`；重启后：`hostPid=55076`，`bootId=877eb231-dc79-40cd-a1a7-7d38f050ac32`；新 URL 端口 61878→61978（token 已脱敏）。
- `request.json`：`status=completed`、`mode=direct`、`restart.oldHostPid=72972`、`restart.newHostPid=55076`、`restart.oldBootId/newBootId` 与心跳一致。
- 阶段 1 UI：提交后 `toolSeen=true`、`watchFileSeen=true`（`request.json` 出现），1339 ms。
- 阶段 2：`marker.jsonl` 出现 `{"phase":2,"note":"E2E_TWO_PHASE_OK","pid":55076}`，pid 等于新 `heartbeat.hostPid`；`resume-registry.json` 条目 `status=resumed`、`hostPid=55076`、`bootId=877eb231-...`；`plugin.log` 含 `resume.delivered`；持久化 `session.v4.jsonl.zstd`（多帧 zstd 解压后）含 Phase 2 续跑消息；Phase 2 UI 显示 `PHASE2_COMPLETE`（7433 ms）。
- 截图（均 1440x1080）：`01-start.png` 44594 B、`02-phase1.png` 62577 B（显示 Phase 1 已完成并提示 "Restart requested; ending turn so it can proceed."）、`03-phase2.png` 70923 B（显示 Phase 2 续跑消息与 `PHASE2_COMPLETE`）。
- 证据目录同时含脱敏日志 `host-out.redacted.log`、`host-err.redacted.log`、`supervisor-host-out.redacted.log`、`supervisor-host-err.redacted.log`、`plugin.redacted.log`、`supervisor.redacted.log`、`phase2-result.json`、`evidence.json`；检查无未脱敏 `token=`。
- 清理：仅杀掉本次 supervisor 锁进程（`taskkill /T /F`，记录 `code=0`），临时目录已删除，无残留 `dsh-auto-restart-e2e-*` 目录或 `--profile e2e` 宿主进程。

## 8. 其他验证

- `node test/e2e/run-e2e.mjs --help`：exit 0。
- 负例：`E2E_DSH_CMD=C:/nonexistent/dsh.cmd node test/e2e/run-e2e.mjs --preflight --no-model --evidence-dir <temp>`：exit 1，`SUMMARY E2E FAIL ... reasons=["dsh command not found","environment checks failed"]`，临时目录清理成功。
- `--preflight`（完整插件已就绪时）：安装 fixture + 插件、`--dump-config` 两项校验、宿主启动、心跳、READY 模型回复全通过，exit 0。

## 9. 结论与局限

- 环境全部就绪；真实两阶段（真实 `dsh web` + 真实模型 + 真实 supervisor 杀进程/重启 + 插件自动续跑 + fixture 写标记 + UI 复验）已实测通过。
- 遗留/说明：证据目录里 `20261220-021013` 为最终脚本产物；`phase1` 的 `toolSeen` 是 UI 文本/思考残留匹配，可信判据以 `watchFileSeen`（request.json）与后续重启/标记检查为准。Node Playwright 回退未实测（Python Playwright 可用）。审批弹窗未出现；若出现，脚本只记录并失败退出，不绕过。
