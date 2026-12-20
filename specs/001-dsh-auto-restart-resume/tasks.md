# Tasks: 001-dsh-auto-restart-resume

图例：`[ ]` 待办，`[~]` 进行中，`[x]` 完成（完成必须附证据到 evidence.md）。
依赖/并行计划见 `dependencies.md`、`sessions.md`。

## Phase 0 — 规格与设计（S0）
- [x] T001 研究 DSH 0.2.2-rc.5 安装包源码（asar 解包）、CLI、已装插件、社区线索 → research.md
- [x] T002 写 prompt-pro 重构简报 + spec.md + plan.md + data-model.md + contracts/* + quickstart.md
- [x] T003 搭共享模块（constants/paths/fs-store/config/timing/activity）+ 包骨架（package.json/cordis.patch.yml/index.js）
  - 验收：`node --check` 每个 shared 文件；timing 单测在 T004/T005 共用并通过。

## Phase 1 — 并行实现（Step 1: S1/S2/S3/S4）
- [x] T004 [S1] supervisor：src/supervisor/{main,runner,loop}.mjs + test/supervisor.*.test.mjs
  - 验收：假时钟单测覆盖 direct/deferred/轮询窗口/活动阻止/取消/superseded/超时失败/单例锁；`node --test` 通过（exit 0）。
- [x] T005 [S2] plugin 工具+请求+登记表+心跳：src/plugin/{index,tools,registry,heartbeat}.mjs + test/plugin.*.test.mjs
  - 验收：mock ctx 单测覆盖 4 工具 schema/参数校验、direct/deferred 判定、请求取代/取消、登记/挂接、活动采集（turn/subagent/job）、heartbeat 字段；`node --test` 通过。
- [x] T006 [S2] plugin 恢复与 supervisor 控制：src/plugin/{resume,supervisor-control}.mjs + 单测
  - 验收：单测验证仅恢复绑定 restarting/completed 请求的 pending 条目、resuming/resumed/failed 状态、重复 boot 不重发、sessionController.prompt 参数正确、disposer 清理、ensureSupervisor 逻辑。
- [x] T007 [S3] 隔离 DSH e2e 夹具：fixture 插件（安全 mark 工具）、isolated home/profile 安装启动脚本、两阶段驱动、Playwright/截图脚本、清理（test/e2e/**）
  - 验收：脚本自身可运行到真实 `dsh web` 就绪、能发送阶段 1、能检测 bootId/hostPid 变化与 Phase 2 标记、保存截图与日志、清理临时目录。
- [x] T008 [S4] workbench + 文档骨架：workbench/index.html（单文件架构图+依赖 mermaid+进度图+表格+链接）、docs/PRODUCT-MANUAL.md、docs/TECHNICAL-MANUAL.md、HANDOFF.md 草稿
  - 验收：HTML 自包含可打开，含架构 SVG/图、mermaid 源码块、进度表、done/todo/blocking/questions charts；截图。

## Phase 2 — 集成与验证（Step 2）
- [x] T009 [S0] 整合 S1/S2 包，跑全量 unit 测试 `cd dsh-auto-restart && npm test`（exit 0）
- [x] T010 [S0/S1] 集成测试：真实 supervisor 子进程 + 假目标 host 进程（真实 kill/relaunch、direct 与 deferred 时序、有活动不杀）
  - 验收：`node test/integration/run-integration.mjs` exit 0，日志有 kill/launch/ready 事件。
- [x] T011 [S3/S0] 隔离 DSH e2e：真实 `dsh web`（临时 DSH_HOME/profile）两阶段：阶段1 Agent 调 `dsh_restart` + continuePrompt → 真实 hostPid 变化 → 阶段2 自动续跑并写标记；无人工输入
  - 验收：标记文件存在且内容正确；会话持久化日志含续跑消息；heartbeat/request/log 证据；清理临时 home。
- [x] T012 [S0/S3] Playwright/浏览器打开隔离 DSH 会话 + workbench 截图验证；保存 PNG 到 docs/screenshots 并回读尺寸
- [x] T013 [S0] Desktop 安装脚本（scripts/install-desktop.ps1，含 -DryRun/-ProfileDir）与卸载/回滚说明；对临时 profile 演练成功，不触碰真实 Desktop
- [x] T014 [S0] 契约与源码一致性核对（job list 按 agent 收集、sessionController.prompt 参数、tools.register schema 在 PTC 下可见）并记录

## Phase 3 — 评审与收敛（Step 3/4）
- [x] T015 [S0] 自我 review 当前 spec（逐条 R1–R12 对照实现/测试/证据，写 review/self-review.md）
- [x] T016 [S0] 3 个不同模型对抗式 council 评审 R1（deepseek-account/deepseek-v4-pro、deepseek-official/deepseek-flash、vllm-sr/vllm-sr/d3-ultra），落 review/council-r1-*.md
- [x] T017 [S0] 针对 R1 同批 blocker 修复/明确拒绝，R2 同批收敛记录 review/council-r2.md
- [x] T018 [S0] 验收脚本 scripts/verify.mjs（汇总 test/e2e/文档/截图/链接检查，输出 pass/fail；含至少一条故意失败用例）；证据写 evidence.md

## Phase 4 — 交付（Step 5）
- [x] T019 [S0] 更新 workbench 最终状态 + 进度表（含当前/上次完成度、上一/当前状态）+ dump 文档
- [x] T020 [S0] 版本化快照 deliverables/v1（插件 tgz、supervisor、安装脚本、手册、workbench、证据/截图、README 超链接可开）；检查链接/字节/非空
- [x] T021 [S0] 写 HANDOFF.md（人类可读）与最终回答：task 是否全满足/未完成列表、是否还有 review 前 task/列表、表格与 mermaid/chart
- [x] T022 [S0] task_brief 更新、deep_sleep complete 与收尾总结

## 关键验收命令（最终）
- `cd dsh-auto-restart && npm test`（exit 0）
- `node test/e2e/run-e2e.mjs`（exit 0，产出 evidence JSON + 截图）
- `node scripts/verify.mjs`（exit 0，及 negative 用例 exit ≠ 0）
