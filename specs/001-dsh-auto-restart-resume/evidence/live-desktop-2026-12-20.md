# 真实 Desktop 活体测试记录（2026-12-20）

> 范围：在真实 DSH Desktop profile（`C:/Users/yuhang/.dsh/profiles/desktop`）上，通过热挂载的 `dsh-auto-restart` 插件直接重启 DSH 并验证自动续跑。
> 证据来源：`~/.dsh/auto-restart/{plugin.log, supervisor.log, request.json, resume-registry.json, heartbeat.json}`、Windows 进程/事件日志、会话日志、DSH 历史崩溃日志。
> 注意：本记录只陈述日志可证事实，推断单独标注。

## 1. 第一次真实重启（direct 模式）— 重启成功，续跑失败并已修复

| 项 | 值（Asia/Shanghai） |
|---|---|
| 请求 | `req-b8fe7589-b83b-4b9d-8869-69a83f26a259`（mode=direct，11:24:24 创建） |
| decision | 11:24:36 `direct-grace-met` |
| kill | pid 36452（旧桌面主进程），11:24:36 kill.done，taskkill exitCode=0 |
| launch | 11:24:36 启动 DeepSeek Harness.exe，launchPid=56608 |
| ready | 11:24:40 新 hostPid=44704，新 bootId=`3b2953c7-d71e-4913-bd3a-9d6a392332b4` |
| 续跑登记 | `res-a13719ed-057f-474c-9437-fe915a5cb8ca`，结果 **failed**，error=`ERR_MODULE_NOT_FOUND: Cannot find package '@deepseek-ai/dsh-llm' imported from .../src/plugin/resume.mjs`，attempts=2 |

根因（已由代码+日志确认并修复）：
- 重启后 boot 阶段 `agents` 服务先就绪、`sessionController` 尚未就绪；原等待循环用“任一就绪即退出”，导致提前走 `agents` 回退。
- 回退路径动态 import `@deepseek-ai/dsh-llm` 在 link 安装的插件目录解析不到，最终续跑失败。
- 修复：`src/plugin/resume.mjs` 改为优先等待 `sessionController`（完整预算内轮询），仅当它超时仍未出现才回退到 `agents`；新增回归测试 `Desktop boot order`。
- 同时修复窗口置前：`src/supervisor/runner.mjs` 新增 `focusProcessWindow(pid)`（Windows `WScript.Shell.AppActivate`），`src/supervisor/loop.mjs` 在 `ready` 后最多重试 3 次并记录 `window.focus` 日志；新增 runner/supervisor 单测。
- 验证命令：`node --test test/plugin-resume.test.mjs` → 10 tests / 10 pass / 0 fail；supervisor 单测 26 tests / 26 pass；`npm test` → 87 tests / 86 pass / 1 skip / 0 fail，exit 0。

## 2. 第二次真实测试（deferred 模式）— 截至 14:03:49 仍未触发

| 项 | 值 |
|---|---|
| 请求 | `req-980b9a10-88d7-40b1-9f5b-f8fcc243b8eb`，mode=**deferred**，11:51:42 创建 |
| 续跑登记 | `res-fff2ab0e-7a1b-44f4-ab51-034729b1c198`，状态 **pending**（等待重启触发） |
| 策略 | pollIntervalMs=300000（5 分钟），idleWindowMs=300000（5 分钟） |
| 超时说明 | 尝试临时调短 config 未生效（插件启动时缓存配置；文件已恢复默认 5 分钟），所以这次走真实默认策略 |

### 2.1 轮询记录（来自 supervisor.log / request.json）

| # | 时间 | activeCount | runningJobs | 决策 | 原因 | 下次轮询 |
|---|---|---|---|---|---|---|
| 1 | 11:56:42 | 5 | 0 | wait | activity | 12:01:42 |
| 2 | 12:01:42 | 4 | 1 | wait | activity | 12:06:42 |
| 3 | 12:06:42 | 8 | 1 | wait | activity | 12:11:42 |
| 4 | 12:11:42 | 7 | 2 | wait | activity | 12:16:42 |
| 5 | 12:16:42 | 5 | 3 | wait | activity | 12:21:42 |
| 6 | 12:21:42 | 5 | 3 | wait | activity | 12:26:42 |
| 7 | 12:26:42 | 4 | 2 | wait | activity | 12:31:42 |
| 8 | 13:58:57 | 0 | 0 | wait | idle-window-not-met（新宿主 13:58:57 刚启动） | 14:01:42 |
| 9 | 14:01:42 | 1 | 0 | wait | activity（本会话在工作） | 14:06:42 |
| — | 14:03:49（实时快照） | 8 | 0 | pending | 本会话 + d459 + 0522 + 5 个子 agent 活跃 | 14:06:42 |

### 2.2 宿主生命周期（关键）

| 时间 | 事件 |
|---|---|
| 11:49:48 | hostPid=75044，bootId=`a4b7e2af-09a6-4898-bc2b-e6f43a27bda5`；supervisor pid=16956 启动并持续存活 |
| 11:51:42 | 创建 deferred 请求 `req-980b...`（此后配置保持默认） |
| 12:28:43 | host 75044 打出 `plugin.stop`（正常 dispose）；随后 supervisor 记录 `12:28:45 host-not-alive`、`12:28:48 no-heartbeat` |
| 12:28:43–13:58:53 | 宿主不在；supervisor **按设计不轮询**（pending 请求保留） |
| 13:58:53/54 | 新的 Desktop 主进程 59324、新 hostPid=82044（bootId=`70fae5ea-eb4c-4d17-b2bc-478ccee9a42a`） |
| 13:58:57 | plugin.start；supervisor.reuse pid=16956；poll #8 active=0 → idle-window-not-met |

### 2.3 截至记录时的结论

- **active/inactive 判定已生效**：11:56–12:26 的 7 次轮询均因存在的活跃会话/子 agent/后台任务（active 4–8，jobs 0–3）而 wait；13:58:57 active=0 时正确识别为“需要等空闲窗口”。
- **自动重启尚未发生**：请求状态仍 pending；13:58 新宿主刚启动（空闲窗口未满），14:01 又因本会话活动而 wait；14:03:49 仍有 8 个活跃 agent。
- **尚未验证**：deferred 最终触发、重启后续跑 `res-fff2ab0e...` 变为 resumed、`window.focus` 日志出现。下一步需要在其它会话与子 agent 全部空闲、且本会话结束超过 5 分钟后的某次轮询触发；触发后 `continuePrompt` 会自动要求写 `.scratch/auto-restart-proof.json` 并回复 AUTO_RESTART_OK。

## 3. “整个 DS 卡死”排查

### 3.1 日志/系统证据

- 12:28:43 宿主 75044 记录 `plugin.stop`（插件 dispose 事件，表示宿主走关闭流程）；不是 supervisor 的 kill/restart：supervisor.log 中此期间没有任何 `kill`/`launch`/`decision: restart` 事件，pending 请求一直在等 poll。
- 12:28:45 supervisor 记录 `host-not-alive`，12:28:48 `no-heartbeat`；直到 13:58:57 新宿主启动才恢复轮询。
- Windows System/Application 事件日志（12:15–14:02）：没有 DeepSeek Harness 的 Application Hang / Application Error / WER 崩溃记录；也没有休眠/唤醒事件；期间 System 有 Hyper-V、DistributedCOM（13:10:57）等事件，说明机器保持开机。
- `plugin.log` 全天可疑记录仅 2 条：11:24:40 旧版 `resume.failed`（已修复，见 §1）和 12:28:43 `plugin.stop`；`supervisor.log` 无 error/failed；`host-err.log` 0 字节。
- DSH 历史崩溃日志早在插件安装（2026-12-20 11:24）之前就存在：`crash-2026-12-05T14-28-35-941Z-host.log`、`crash-2026-12-06...`、`crash-2026-12-11T03-20-22-812Z-renderer.log`、`crash-2026-12-19T12-31-14-656Z-host.log`（最后这份记录 host exited 134，提示 `mcp-drawio`/插件版本不兼容等；该日志中未出现 auto-restart 字样）。
- 当前 `~/.dsh/auto-restart` 无遗留 mutex 文件；正常状态文件：config.json / heartbeat.json / plugin.log / request.json / resume-registry.json / supervisor.lock / supervisor.log / host-out.log / host-err.log。

### 3.2 结论（事实 vs 推断）

- **事实**：这次 1.5 小时空档对应 DSH 宿主正常关闭后未运行（`plugin.stop` → `host-not-alive` → 13:58 新启动），不是插件在 12:28 发起重启/杀进程；Windows 无 DS 崩溃/挂起事件；插件日志没有导致卡死的 error。
- **事实**：DSH 在 12/5、12/6、12/11、12/19 已有独立崩溃/异常日志，远早于今天安装本插件。
- **推断**：现有证据**不支持**“卡死由 dsh-auto-restart 引起”。但这不能证明 UI 在 12:28:43 前没有卡顿/无响应（日志未记录渲染进程卡顿）；当时及现在同时有多个会话 + 子 agent 运行（最高 activeCount=8），Electron UI 资源压力可能来自并发会话，属于推断，需复现时抓进程 CPU/内存与 Windows“未响应”记录才能定论。
- **建议**：若再次卡死，先记住时间点并保留 `AppData/Roaming/@deepseek-ai/dsh-desktop/logs/crash-*.log`、`~/.dsh/auto-restart/plugin.log`、supervisor.log、host-out/err.log，再强制关闭；这样能区分是 renderer/主机卡顿还是插件问题。

## 4. 待补验证

1. deferred 请求 `req-980b...` 在全员空闲满 5 分钟后的轮询触发重启（`decision: restart`、kill/launch/ready、hostPid/bootId 变化）。
2. 新宿主自动续跑 `res-fff2ab0e...` → registry `status=resumed`、method=`sessionController`；本会话自动收到续跑消息并写 `.scratch/auto-restart-proof.json`、回复 `AUTO_RESTART_OK`。
3. supervisor.log 出现 `window.focus` 事件及 `ok` 结果（AppActivate 重试逻辑实测）。


## 5. 最终实测结果（15:43，成功）

| 项 | 值 |
|---|---|
| 新请求 | `req-bcf1d306-6bfa-4fba-a69b-4cc17c3f4499`，mode=direct，15:42:34 创建 |
| decision | 15:42:59 `direct-grace-met`（oldHostPid=88692，oldBootId=50bcdaa8…，killedPid=89528） |
| launch/ready | 15:43:01 launchPid=84748；15:43:05 ready，newHostPid=62520，newBootId=`9fefb9dc-2e1b-49d0-8a54-cf5ddf5a1524` |
| 续跑登记 | `res-c728e895-c8d3-4204-bf0b-e25b1eb57cd7`，15:43:07 claimed；`resume.attempt` attempt=2、method=`sessionController`、sessionController=true；15:43:12 `resume.delivered` / `resume.boot resumed=1 failed=0` |
| registry | 条目状态 **resumed**，resumedAt=15:43:12，error=null |
| 自动续跑消息 | 15:43 本会话自动收到 `【AUTO_RESTART_OK 验证 v3】`（无人工输入），本回合即由该续跑指令触发 |
| proof | `.scratch/auto-restart-proof.json` 已写入（461B）：ok=true、proof=AUTO_RESTART_OK、hostPid=62520、bootId=9fefb9dc…、entryStatus=resumed、method=sessionController、requestId/entryId 齐全 |
| 前一次 deferred 请求 | `req-980b…` 已于 14:16:42 poll#12 `idle-window-met` 触发并完成（killedPid 59324→newHostPid 81560），但当时旧回退仍失败；随后修复本地 createUserMessage 回退，才在本次 direct 验证成功 |

### 窗口置前（window.focus）结果

- 本次 `supervisor.log` **没有** `window.focus` 事件。
- 原因已定位：`loop.mjs` 中写的是 `defaultRunner.focusWindow`，而 `runner.mjs` 实际导出名为 `focusProcessWindow`，生产默认路径因此没调用到焦点函数。
- 已将引用修正为 `defaultRunner.focusProcessWindow`；单元测试覆盖了 `focusProcessWindow` 的 AppActivate(pid) 解析与 ok/失败分支，但**窗口置前尚未在真实重启中复测**（本轮续跑成功后不再重复 dsh_restart）。下一次真实重启应出现 `window.focus` 事件，届时再确认 ok/attempts。
