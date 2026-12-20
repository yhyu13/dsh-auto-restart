# Session 并行计划与 Agent Manager 编排

## Session 清单（预计 15 个：S0–S14；实际并行执行按步骤合并）
| 步骤 | 并行 Session | 入口条件 | 出口产物 |
|---|---|---|---|
| Step 1 | **S1 Supervisor**（subagent）、**S2 Plugin**（subagent）、**S3 E2E 夹具**（subagent）、**S4 Workbench+文档骨架**（subagent），Manager S0 同时写共享模块 | spec/contracts/shared 就绪 | 各自文件与单测；S1/S2 可独立测试 |
| Step 2 | S5 集成（S0）、S6 真实进程集成（S0/S1 结果审核）、S7 隔离 E2E（S3 驱动）、S8 截图（S0/S3） | S1/S2 包可用，npm test 出口 0 | 集成测试与 e2e 证据 |
| Step 3 | S9 自我 Review（S0）；S10 Council 三模型（3 个不同模型并行 reviewer） | 实现与证据齐 | review/self-review.md、council-r1-* |
| Step 4 | S11 修复（S0 + 必要时 S1/S2）、R2 收敛（3 模型只评 blocker）、S12 验收脚本（S0）、S13 版本化交付（S0） | R1 完成 | 收敛记录、verify 报告、deliverables/v1 |
| Step 5 | S14 Handoff 与最终答复（S0） | 全部验收项（A1–A8）验证 | HANDOFF.md、最终表格/回答 |

## 为什么这样分
- 无依赖冲突的写作用域：
  - S1 写 `dsh-auto-restart/src/supervisor/**`、`dsh-auto-restart/test/supervisor.*.test.mjs`
  - S2 写 `dsh-auto-restart/src/plugin/**`、`dsh-auto-restart/index.js`、`package.json`、`cordis.patch.yml`、`test/plugin.*.test.mjs`
  - S3 写 `dsh-auto-restart/test/e2e/**`、`dsh-auto-restart/test/fixture/**`
  - S4 写 `workbench/**`、`docs/PRODUCT-MANUAL.md`、`docs/TECHNICAL-MANUAL.md`、`HANDOFF.md`
  - S0 写 `src/shared/**`、`scripts/**`、`specs/**`、`evidence.md`，整合并只审阅他人 diff。
- 依赖冲突在开工前处理：S1/S2 只通过 contracts 与 shared 模块交互，不互相 import 对方目录。
- Manager（S0）保留：读结果、判冲突、改计划、最终验收与版本化快照。

## 当前进度（初始 dump）
- 上次进度：0/22 tasks；当前：T001–T002 完成，3/22（约 14%）。
- 上一路状态：侦察+规格；当前状态：进入并行实现 Step 1。
- 里程碑：M0 规格完成 → M1 核心实现完成 → M2 隔离 E2E 通过 → M3 评审收敛 → M4 交付。
