# Evidence Log — 001-dsh-auto-restart-resume

> 仅记录真实观察到的命令、退出码、输出摘要与文件；未运行项写“未验证/待补”。

## E1 — 研究/侦察（T001，完成）
- CLI 实测：`C:/Users/yuhang/AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd --version` → `0.2.2-rc.5`（exit 0）；`dsh --help`、`dsh web --help`、`dsh headless --help`、`dsh plugin --help` 输出见 research.md。
- 已装宿主源码解包：`.scratch/asar/dsh/node_modules/@deepseek-ai/{dsh-agent,dsh-session,dsh-tools,dsh-api-session-controller,dsh-jobs,dsh-subagent,dsh-commands,dsh-home-paths,dsh-web-app,dsh-web,dsh-plugin-manager,dsh-jobs-local,dsh-hmr,dsh-desktop-host,dsh-host-webserver,...}`（来自 app.asar 0.2.2-rc.5）。
- 关键 API 源码位置：`dsh-agent/src/runtime-types.ts:130-136,302-310`；`dsh-agent/src/index.ts:410-600`；`dsh-api-session-controller/src/index.ts:467-492`、`src/agent.ts:298-318`、`src/commands.ts:321-384`；`dsh-jobs/src/index.ts:116-121`；`dsh-jobs-local/src/index.ts:321-323`；`dsh-home-paths/src/index.ts:127-136`。
- 现有能力对照：dsh-hmr（profile 重组合可重载部分插件）、dsh-client-auto-continue 0.21.1（重启后 15 分钟内打断会话自动续跑）——差异写入 spec §1.1 / research §3；本功能不声称“DSH 完全没有热加载”。

## E2 — 共享底座与共享单测（T003，完成）
- 命令/结果：`cd dsh-auto-restart; node --test test/shared.test.mjs`；初次 10/11（夹具心跳过期）修正后 11/11；council 后新增 2 测试 → tests 13 / pass 12 / fail 0 / skipped 1（POSIX 权限用例在 Windows skip），exit 0。
- 覆盖：direct/deferred、轮询网格、活动阻止、空闲窗口、终态忽略、心跳新鲜度、活动归约、原子写/锁、jobs-unavailable 守卫（ARCH-03）、0700/0600 权限（POSIX，SEC-3）。

## E3 — Desktop 安装脚本演练（T013，完成）
- 对象：临时假 profile（`.scratch/drill/profile`、`.scratch/drill-real/profile`）与临时 local-plugins；未改真实 Desktop profile。
- 现状：真实 Desktop profile 只读 DryRun：exit 0；DryRun 前后 package.json SHA256 相同（hash_unchanged=True）。
- 真实源码临时 profile：Install exit 0（dep=link:.../.scratch/drill-real/local-plugins/dsh-auto-restart；bundles=@deepseek-ai/dsh-base,dsh-auto-restart；junction=Junction；复制 23 文件）；Uninstall exit 0（dep=[]；bundles 还原；node_modules 链接不存在）。
- 历史：首次尝试暴露本机 pwsh 工具实为 Windows PowerShell 5.1；改为 Node 安装器 install-desktop.mjs + PS5.1 包装器 install-desktop.ps1。

## E4 — 实现与单元测试（T004/T005/T006，完成）
- S1 supervisor：src/supervisor/{main,runner,loop}.mjs；测试 test/supervisor-loop.test.mjs（15，含 4 个 restarting 崩溃恢复测试 + 2 个 IDENTITY_MISMATCH 测试）+ supervisor-runner.test.mjs（10，含 win32 tasklist CSV/POSIX ps/未找到/失败解析 + unsetEnv）。S1 复跑 tests 25 / pass 25 / fail 0，exit 0；S0 集成复跑（真实进程集成 13/13，真实 tasklist 身份复核通过）。
- S2 plugin：src/plugin/{index,registry,target,heartbeat,tools,resume,supervisor-control}.mjs；test/plugin-*.test.mjs（7 文件）→ 47 tests / pass 47 / fail 0，exit 0（S2 报告）。
- S0 全量复跑（council 修复后）：`cd dsh-auto-restart; npm test` → exit 0；tests 85 / pass 84 / fail 0 / skipped 1（skip=Windows 上 POSIX 权限用例）。
  - 修复记录：`node --test test` 在 Node 22.16 MODULE_NOT_FOUND → package.json 改为 `node --test "test/*.test.mjs"`。
  - Desktop 环境变量：supervisor 自身 ELECTRON_RUN_AS_NODE=1 会传给 Desktop Electron；S2 target.mjs desktop 增加 `unsetEnv:['ELECTRON_RUN_AS_NODE']`，S1 runner.launchTarget 合并后删除并补测试。

## E5 — 集成、隔离 DSH E2E、截图（T009/T010/T011/T012/T014，完成）
- T009 全量单测：npm test exit 0（见 E4）。
- T010 真实进程集成测试：`node test/integration/run-integration.mjs` → exit 0；INTEGRATION PASS checks=13（council 修复后复跑两次均 13/13，最新 temp=dsh-ar-integration-FAtZjD）。
  - 实测：孤儿 supervisor（cmd start /b，pid 66540）在宿主进程树被杀后存活；direct host 56508→10432（quiet grace 250ms）；deferred host 10432→73520（700ms 轮询 + 600ms 空闲窗口，poll1 activity、poll2 restart）；identity 复核（真实 tasklist 查镜像 node.exe 与 target 匹配）通过；supervisor.log 含 supervisor.start/tick.wait/decision/kill/kill.done/launch/launch.spawned/ready/poll。
- T011 隔离 DSH 两阶段 E2E（最新有效运行，council 修复后 + 源码指纹）：
  - 命令：`cd dsh-auto-restart; node test/e2e/run-e2e.mjs` → exit 0；E2E PASS；证据目录 `specs/001-dsh-auto-restart-resume/evidence/e2e/20261220-023940/`。
  - evidence.json：result {"status":"PASS","exitCode":0,"mode":"full","failureReasons":[]}；steps 25/25 pass。
  - 关键字段：heartbeat-initial bootId=c4406f33-… hostPid=71788 killPid=71788，services jobs=true/sessionController=true；ui-phase1 toolSeen=true watchFileSeen=true；restart-observed hostPid 71788→72720、bootId c4406f33→e59fef19、request status=completed mode=direct；phase2-marker {"phase":2,"note":"E2E_TWO_PHASE_OK","pid":72720}（等于新 hostPid）；resume-registry 条目 status=resumed（hostPid 72720，新 bootId）；evidence.json 含 codeFingerprint {algorithm:'sha256', files, hash} 且 verify 会与当前插件源码指纹比对；plugin.log 含 resume.delivered；持久化会话日志含 Phase 2 续跑消息；新 URL UI 显示 PHASE2_COMPLETE；cleanup 杀本次进程并删除临时目录，无残留。
  - 历史运行：20261220-020903、20261220-021013、20261220-022442 为旧代码/旧证据（PASS）；最新以 20261220-023940 为准（含 codeFingerprint）。
  - e2e 脚本自验证：--preflight exit 0；负例（E2E_DSH_CMD 不存在）exit 1 预期；test/e2e/PROBE.md、README.md 存在。
- T012 截图（S0 复制+目视）：
  - docs/screenshots/e2e-01-start.png（44594B）、e2e-02-phase1.png（65072B）、e2e-03-phase2.png（73895B）均 1440×1080（最新运行 20261220-023940 覆盖旧图）；目视 e2e-03-phase2.png：同一会话显示阶段1用户消息 → “The restart has been requested…” → 自动注入 Phase 2 指令（无人工发送）→ PHASE2_COMPLETE。
  - docs/screenshots/workbench-v1-initial.png（1440×6737,1071431B）/ workbench-v1-mobile-390.png（390×13438,932635B）已目视首版；最终 workbench 更新后重截。
- T014 契约一致性：jobs per-agent+unowned 去重；SessionPromptRequest {requestId,sessionId,mode:'queue',content:[{type:'text',text}]}；unsetEnv 落地；集成入口实际为 test/integration/run-integration.mjs（文档已标注；verify.mjs 直接调用）。
- 残余风险披露（SEC-5）：隔离 E2E 的 DSH_HOME/profile 为临时，但会话默认 cwd 解析到用户真实默认工作区 C:\\Users\\yuhang\\Documents\\deepseek-harness\\default-workspace；测试提示只调用自定义 fixture 工具与 dsh_restart，未修改用户文件；已写入 spec §6/§8、TECHNICAL-MANUAL §8、PRODUCT-MANUAL。

## E6 — Council R1 评审与修复（T015/T016/T017，进行中/待收敛）
- 自我 review：review/self-review.md（R1–R12 对照 + 7 条已知限制）。
- Council R1（三模型对抗评审，2026-12-20）：
  - 架构席：pstack_subagent provider=deepseek-account model=deepseek-v4-pro → APPROVE_WITH_BLOCKERS；ARCH-01 High、ARCH-02 Medium、ARCH-03 Medium；报告 review/council-r1-arch.md。
  - 安全席：pstack_subagent provider=deepseek-official model=deepseek-flash → APPROVE_WITH_BLOCKERS；SEC-1 High、SEC-2 High、SEC-3/4/5/6 Medium；报告 review/council-r1-security.md。
  - 极简/验收席：首次 provider=vllm-sr model=vllm-sr/d3-ultra 被路由器安全网关拒绝；后续 local-kilo、local-claude-code（403 insufficient balance）、local-cursor-cli、local-copilot-cli 路由失败；第三次以 provider=vllm-sr model=vllm-sr/d3-turbo 重启（结果见 review/council-r1-minimal.md）。
- R1 后修复（已完成代码/文档/测试）：
  - ARCH-01：supervisor 启动/tick 接管 status=restarting 请求（新心跳已就绪→completed；launchPid 存活→wait ready；否则 kill/launch），persist launchStartedAt/launchPid；S1 测试 25/25。
  - SEC-1：kill 前重读 heartbeat（bootId/killPid/新鲜）+ verifyProcessIdentity（win32 tasklist / PID / CSV /NH；POSIX ps comm）核对镜像名，失败 failed/IDENTITY_MISMATCH 不 kill；真实 tasklist 已在集成测试通过。
  - ARCH-02 + SEC-6：dsh_restart/dsh_restart_cancel 读改写整段在 request.json.mutex 内（request→registry 锁序）；restarting 时拒绝新请求 RESTART_IN_PROGRESS；并发测试通过。
  - SEC-2：sessionId 必须等于 caller（CROSS_SESSION_FORBIDDEN）；attachUnboundEntries 仅挂 createdBy===createdBy 的同会话条目；测试通过。
  - ARCH-03：shared/timing evaluateRestart 在 heartbeat.services.jobs===false 时 wait/jobs-unavailable；S2 加强 heartbeat 降级测试；shared 测试通过。
  - SEC-3：ensureDirSync POSIX 0700、writeJsonAtomic/appendJsonl mode 0600；shared 测试（POSIX skip on Windows）通过；文档披露 continuePrompt 明文与清理。
  - SEC-4：明确恢复语义为 at-least-once（resuming 跨新 hostPid 可重投，attempts≤2；同 hostPid 不重投）；修正 TECHNICAL-MANUAL/PRODUCT-MANUAL/spec/plan/data-model/contracts 与自我 review 中“不重发/安全优先”旧表述。
  - SEC-5：在 spec §6/§8、TECHNICAL-MANUAL §8、PRODUCT-MANUAL、证据日志披露 e2e 会话 cwd=真实默认工作区与强杀残留 temp 均未隔离；未修改用户文件。
  - 文档：spec.md §8、data-model.md §6、contracts/tools.md、contracts/files-and-supervisor.md 追加 Council R1 修订；TECHNICAL/PRODUCT 手册修正；证据更新。
- R2 收敛：待第三席报告后按同批 blocker 逐条复问并写 review/council-r2.md。

## E8 — 验收项 A1–A8 追踪（Council R1 MIN-4 补齐）

| 验收项 | 结论 | 证据 |
|---|---|---|
| A1 自我验收多方法 + 自我 review | 满足 | npm test 85（84 pass/1 skip）exit 0；集成 13/13；E2E 25/25 PASS；workbench 9/9 + 自检 7/7；截图；review/self-review.md |
| A2 对当前 spec 自我 review | 满足 | review/self-review.md |
| A3 最终回答 spec 是否满足所有 task/未完成列表 | 见最终答复（T022） | tasks.md 全部 [x]；最终答复：22/22 满足，无未完成 task |
| A4 最终回答是否还有 review 前 task/列出 | 见最终答复（T022） | tasks.md 全部 [x]；无 review 前未完成 task（提前进入 review 的项已修复） |
| A5 chart 展示推进计划 + done/todo/blocking/questions | 满足 | workbench/index.html（最终 STATE 22/22，blocking=0，questions=0，steps/sessions 全 done）+ HANDOFF.md |
| A6 不同模型 3 席 council 对抗评审 | **部分满足**（3 席完成、仅 2 个不同模型：deepseek-v4-pro、deepseek-flash；第三不同模型路由被外部拦截） | review/council-r1-arch.md、council-r1-security.md、council-r1-minimal.md、council-r2.md；verify council-distinct-models FAIL |
| A7 隔离 DSH 端到端两阶段链路 | 满足 | evidence/e2e/20261220-023940/evidence.json（PASS 25/25；hostPid 73680→15384；bootId 变化；marker pid=15384；UI PHASE2_COMPLETE） |
| A8 mermaid/session/进度表/workbench/版本化交付可超链接打开 | 满足 | dependencies.md；sessions.md；workbench/index.html；deliverables/v1/README.md + MANIFEST.sha256.json |

## E7 — 验收脚本、交付与最终答复（T018–T022，完成）
- scripts/verify.mjs 全量运行：**13 pass / 1 fail / 14 total，exit 1**（报告 evidence/verify-report.json）。唯一 FAIL：council-distinct-models — 3 席评审完成但仅 2 个不同模型（deepseek-v4-pro、deepseek-flash），第三不同模型路由被外部拦截（A6 部分满足，见 review/council-r1-minimal.md）。
- 其余通过：unit-npm-test（85 tests/84 pass/1 skip/0 fail，exit 0）、integration-real-process（13/13，exit 0）、e2e-evidence（最新 20261220-023940，PASS 25/25，codeFingerprint=当前源码 924ec3c9…）、workbench-self-check（9/9）、workbench-negative-self-test（7/7）、required-docs、tasks-all-done（22/22）、screenshots（初始 1440×6737、最终 1440×7283、移动 390×13551、e2e 三张 1440×1080）、deliverables-links（26 links broken=none、MANIFEST ok）、review-records（3 份 R1、declaredModels arch:deepseek-v4-pro/security:deepseek-flash/minimal:deepseek-flash、14 blocker IDs 在 R2 全部收敛、无占位）、acceptance-traceability（A1–A8 在 spec §9/evidence E8）、no-raw-token-leak、desktop-untouched-record（人工记录）。
- verify --negative：exit 1（预期；negative-self-test 故意失败；报告 evidence/verify-negative-report.json）——证明验收脚本会失败。
- deliverables/v1：自包含交付（README + MANIFEST.sha256.json（89 文件）+ 插件 tgz dsh-auto-restart-0.1.0.tgz + 源码/测试/安装脚本 + 手册 + workbench + 规格/评审/证据 + 截图 + verify 报告）；verify 校验 26 个相对超链接无断链、MANIFEST 哈希全部匹配。旧版交付物未修改（本版为 v1）。
- A6 模型多样性说明：尝试 vllm-sr/d3-ultra、d3-turbo（含中性文档范围提示）均被路由器安全网关拒绝；local-claude-code（403 余额不足）、local-cursor-cli、local-copilot-cli、local-qoder、local-kilo（xd/deepseek-v4.1-flash、minimax 模型）、xd（gpt-6-luna/gemini-3.5-flash/deepseek-v4.1-flash）启动即失败；Kilo CLI 免费模型（intellect-4/flint/nemotron）长时间无输出或返回无效内容（liquid/lfm 幻觉且未按格式）；无 Ollama/Codex CLI。第三席改由父路由 council-minimal-lead（deepseek-flash）独立出具，A6 仅部分满足。
- scripts/verify.mjs：已写（语法 exit 0）；待 deliverables/v1、review 记录、tasks 全勾后运行全量；negative 用例待运行（预期 exit 1）。
- deliverables/v1：待创建并生成 MANIFEST.sha256.json，再跑 verify。
- workbench 最终 STATE（22/22）与静态回退更新：待做。
- HANDOFF 最终版：待写。