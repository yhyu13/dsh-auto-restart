# Council R2 — 同批 Blocker 收敛复问（2026-12-20）

> R2 只复问 R1 同一批 blocker；评审员为 R1 同席同模型（经 pstack_subagent 延续会话）。代码/文档/证据以最新磁盘为准。

## 架构席（council-arch · deepseek-account/deepseek-v4-pro）
- R2 结论：**CONVERGED**（评审员原文摘要：“三席 R1 blocker 全部收敛，整体 Verdict CONVERGED，无新增阻断级 blocker，仅两条已在文档披露或属既有非阻塞项的残余风险。”）
- 同批 blocker 收敛（S0 依评审员结论与最新证据整理）：
  | Blocker | 状态 | 依据 |
  |---|---|---|
  | ARCH-01 High restarting 崩溃无恢复 | 已解决 | src/supervisor/loop.mjs tickOnce 恢复分支 + persist launchStartedAt/launchPid；test/supervisor-loop.test.mjs 新增 4 个恢复测试；loop 15/runner 10 = 25/25 exit 0；真实进程集成 13/13；文档 spec §8/data-model §6/contracts 修订 |
  | ARCH-02 Medium 并发 dsh_restart TOCTOU | 已解决 | src/plugin/tools.mjs withRequestLock 包住整段（request→registry 锁序）；test/plugin-tools.test.mjs Promise.all 并发测试（无孤儿 pending、无 entry 指向被 supersede 请求） |
  | ARCH-03 Medium jobs 不可用 fail-open | 已解决 | src/shared/timing.mjs services.jobs===false → wait/jobs-unavailable；shared 测试（13 tests，12 pass + 1 skip）通过；heartbeat 降级测试断言磁盘 services.jobs===false |
- 残余非阻塞：2 条（已在文档披露/既有非阻塞项，细节见评审员会话与 self-review）。

## 安全/安全边界席（council-security · deepseek-official/deepseek-flash）
- R2 结论：**CONVERGED**
- 同批 blocker 收敛（逐条，来自评审员 R2 报告）：
  | Blocker | R1 | R2 状态 | 依据 | 备注 |
  |---|---|---|---|---|
  | SEC-1 killPid 无身份复核 | High | 已解决 | loop.mjs:183-236（kill 前重读 heartbeat 校验 bootId/killPid/fresh + verifyProcessIdentity 失败不 kill）；runner.mjs:54-108 tasklist/ps 比对 basename(target.command)；evidence 集成 13/13 | 残余 Low：仅镜像名+5s 新鲜窗，同镜像 pid 复用/伪造 heartbeat 仍可能误认；建议加进程创建时间第二因子 |
  | SEC-2 跨会话 prompt 注入 | High | 已解决 | tools.mjs:62-69 CROSS_SESSION_FORBIDDEN、targetSessionId=caller；registry.mjs attachUnboundEntries 仅 createdBy 匹配；spec §8、PRODUCT-MANUAL:24,83,395、evidence | 残余为设计内行为：仍可为自己会话登记 prompt 并以 user 消息投递；建议工具描述明示 |
  | SEC-3 状态权限/明文 | Medium | 已解决（POSIX 生效；Windows 继承 ACL 已披露） | fs-store.mjs ensureDirSync 0700/writeFileSync/appendFileSync 0600；spec §8、data-model §6、evidence、TECHNICAL-MANUAL:396；Windows 权限用例 skip 已披露 | 残余：Windows 无显式 ACL 收紧 |
  | SEC-4 resuming 重发与手册矛盾 | Medium | 已解决（语义改为 at-least-once） | resume.mjs 跨 hostPid 重投 attempts<2；spec §8、data-model §6、evidence、TECHNICAL/PRODUCT-MANUAL 改为 at-least-once/需幂等 | 残留文档（非阻塞）：PRODUCT-MANUAL:367、TECHNICAL-MANUAL:326 旧表述（S0 已在本轮另行修正） |
  | SEC-5 e2e 会话 cwd=真实工作区 | Medium | 明确拒绝（接受为已披露已知限制） | spec §8 披露 cwd=真实默认工作区、模型仅调用 fixture 工具与 dsh_restart、未修改用户文件、强杀可能残留含凭据 temp；evidence、TECHNICAL-MANUAL §8、PRODUCT-MANUAL:28；最新 e2e PASS/tempKept=false | 符合披露规则不算 blocker；建议未来隔离 cwd 到 temp 或做前后哈希证明 |
  | SEC-6 restarting 期间覆盖 | Medium | 已解决 | tools.mjs:58-60 withRequestLock、:190-238 锁内读 current/分支、:196-201,243-256 RESTART_IN_PROGRESS 不覆盖、:368-391 cancel 同锁；并发测试 | 残余：restarting 崩溃接管恢复为新功能，evidence 已补测试名（S0 修正） |
- 残余非阻塞（评审员 R2 提出，S0 处置）：
  1. supervisor crash recovery 测试/证据在 evidence.md 未点名 → S0 已在 evidence.md E4 明确列出 S1 4 个 recovery + 2 个 identity 测试与 25/25 结果。
  2. 手册两处旧表述（PRODUCT-MANUAL:367、TECHNICAL-MANUAL:326）→ S0 已修正为 at-least-once 与最终验证状态。
  3. verifyProcessIdentity 仅镜像名+5s 新鲜窗 → 记录为已知安全残余（TECHNICAL-MANUAL §11），未来加进程创建时间第二因子。

## 极简/验收完整性席（council-minimal-lead · model: deepseek-flash，父路由补充）
> 模型多样性限制：见 council-r1-minimal.md 顶部披露；3 席评审完成但仅 2 个不同模型（deepseek-v4-pro、deepseek-flash），A6 未完全满足，verify 独立检查 council-distinct-models 标 FAIL。

- R2 结论：**CONVERGED（同批 MIN blockers 已逐条收敛；模型多样性限制仍作为 A6 未满足项披露）**
- 同批 blocker 收敛：
  | Blocker | R1 | R2 状态 | 依据 | 备注 |
  |---|---|---|---|---|
  | MIN-1 最终 DoD 未完成 | High | 已解决 | T001–T022 全部 [x]；deliverables/v1（README+MANIFEST+tgz+源码+手册+workbench+规格/评审/证据）+ verify-report.json / verify-negative-report.json 已生成；evidence E7 更新 | 最终答复 A3/A4 逐项说明 |
  | MIN-2 verify 选旧 PASS / 无源码绑定 | High | 已解决 | verify.mjs 只接受最新 E2E 目录且要求 PASS+25/25+phase2+codeFingerprint 等于当前源码指纹；run-e2e.mjs 写入 codeFingerprint；最新 E2E 20261220-023940 含 sha256 924ec3c9…（20 文件） | 改源码必须重跑 E2E |
  | MIN-3 评审检查可绕过 / 模型多样性 | Medium | 已解决（结构检查）；模型多样性另列未满足 | verify 要求 council-r1-arch/security/minimal 三份、从头部解析声明模型、R2 无占位且每个 blocker ID 在 160 字符内有收敛状态；独立检查 council-distinct-models 如实 FAIL（仅 2 个不同模型） | 不把同模型当第三模型通过 |
  | MIN-4 A1–A8 无定义 | Medium | 已解决 | spec.md §9 定义 A1–A8 并映射任务/证据；evidence.md E8 追踪表；sessions.md/workbench 引用已可对照 | — |
  | MIN-5 集成命令不一致 | Low | 已解决 | tasks.md / plan.md / 手册 / verify 统一为 node test/integration/run-integration.mjs（exit 0，13/13） | — |
- 非阻塞项处置：dsh_restart_cancel 全局控制已写入契约/FAQ（不校验 caller，保留 requestedBy 审计）；isReadyHeartbeat 不校验 hostPid 与 launchPid 关联记录为已知限制（TECHNICAL-MANUAL §11 #15、data-model §7）；verify 的 Desktop-untouched 明确标为人工记录（不重新哈希真实 profile）；deferred 真实 DSH E2E 仍为已披露限制。
- 残余非阻塞：模型多样性（A6）外部路由限制，下次在可用多模型路由环境补第三模型评审。
