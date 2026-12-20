# Self Review — 001-dsh-auto-restart-resume

- 评审人：S0（lead）
- 日期：2026-12-20（Asia/Shanghai）
- 评审对象：当前 spec（spec.md / plan.md / tasks.md / data-model.md / contracts）、实现（dsh-auto-restart/**）、测试与证据（evidence.md、evidence/e2e/20261220-021013、verify-report）
- 方法：逐条对照 R1–R12、读取关键源码、复跑测试/集成/E2E 证据解析、目视截图。不是替代独立 council 评审。

## 1. 需求逐条核对

| 需求 | 实现位置 | 验证证据 | 结论 |
|---|---|---|---|
| R1 四个工具注册与校验 | src/plugin/tools.mjs；index.mjs 注册 | plugin-tools.test.mjs；e2e 阶段1模型成功调用 dsh_restart；PTC 兼容 schema | 满足 |
| R2 请求语义 direct/deferred/取代 | src/plugin/tools.mjs、shared/timing.mjs | plugin-tools 单测；集成测试 direct+deferred 真实行为；e2e direct | 满足（deferred 真实 DSH E2E 未跑，见限制 3） |
| R3 活动定义与 heartbeat | src/plugin/heartbeat.mjs、shared/activity.mjs | plugin-heartbeat 测试（turn/subagent/jobs/降级）；集成与 e2e heartbeat | 满足 |
| R4 supervisor | src/supervisor/{main,runner,loop}.mjs | supervisor 17 单测；run-integration.mjs 13 checks（孤儿存活、真实杀/拉起、deferred）；日志 | 满足（真实 DSH 只验证 direct；deferred 由真实进程假宿主验证） |
| R5 重启后恢复 | src/plugin/resume.mjs、registry.mjs | plugin-resume 单测；e2e registry resumed、plugin.log resume.delivered、会话日志含 Phase 2、UI PHASE2_COMPLETE | 满足 |
| R6 状态工具 | src/plugin/tools.mjs dsh_restart_status | plugin-tools 单测；真实宿主未单独调用 | 基本满足（单测覆盖） |
| R7 登记/取消工具 | src/plugin/tools.mjs、registry.mjs | plugin-tools/registry 单测；真实 UI E2E 未调用 | 满足（单测覆盖） |
| R8 生命周期 fail-open | src/plugin/index.mjs | plugin-index 单测；e2e 真实加载/停止 | 满足 |
| R9 配置默认 5 分钟 | shared/config.mjs、constants.mjs | shared 单测；e2e 用环境变量缩短；默认值一致 | 满足 |
| R10 Desktop 安装指引 | scripts/install-desktop.{ps1,mjs} | 真实 Desktop profile DryRun exit 0 且 hash 不变；临时真实 profile Install/Uninstall exit 0 | 满足（按 K4 不安装 Desktop） |
| R11 两阶段测试 | test/e2e/run-e2e.mjs、drive_ui.py、fixture | evidence/e2e/20261220-021013: PASS 25/25，hostPid 72972→55076，bootId 变化，marker pid=55076，UI PHASE2_COMPLETE | 满足 |
| R12 文档与产物 | specs/**、docs/**、workbench/**、HANDOFF.md、deliverables/v1 | workbench check 9/9 + self-test 7/7；手册/证据；最终 verify 待跑 | 完成后满足 |

## 2. 自查发现并已修复的问题

1. **npm test 脚本**：node --test test 在 Node 22.16 报 MODULE_NOT_FOUND；改为带引号 glob node --test "test/*.test.mjs"，71/71 通过。
2. **Desktop 重启环境变量**：supervisor 自身以 ELECTRON_RUN_AS_NODE=1 启动，会把该变量传给 Desktop Electron 主程序；S2 target.mjs 对 desktop 增加 unsetEnv:['ELECTRON_RUN_AS_NODE']，S1 runner.launchTarget 合并后删除并补单测；runner 8/8、loop 9/9。
3. **孤儿 supervisor**：Windows 普通 detached 子进程仍随宿主 taskkill /T 被杀；改为 cmd start /b 经已退出 cmd 的孤儿化方式，集成测试与 e2e 均证明 supervisor 在重启后存活并完成 ready。
4. **PowerShell 5.1 兼容**：安装脚本原用 PS7 语法；改为 Node 安装器 + PS5.1 包装器；演练通过。
5. **测试期望/夹具问题**：shared 夹具心跳过期、plugin jobs 顺序期望、S1 env 键名断言，均为测试自身问题，修正后通过。
6. **workbench 小屏溢出/文字贴边（S4）**：修复并重新截图；1920/1365/768/390 无横向溢出、无 JS 错误。

## 3. 已知限制与未验证项（如实披露）

1. **Desktop 真实重启未实测**：按 K4 只做隔离 profile 验收与安装脚本 DryRun/临时 profile 演练；真实 Desktop Electron GUI 的 kill/relaunch 仅通过 target 派生单测与 CLI 隔离环境验证。
2. **Supervisor 崩溃后遗留 status='restarting' 请求不会自动接管续跑**：S1 明确说明；当前契约只推进内存 restarting 阶段。已记录为已知限制/扩展点。
3. **deferred 的真实 DSH 端到端未跑**：真实 DSH e2e 的 dsh_restart 在 caller-only 场景走 direct；deferred 轮询/空闲窗口/活动阻止由 shared+supervisor 单测与真实进程假宿主集成（13 checks）验证；真实 DSH“其他会话活动 → 等 5 分钟空闲 → 重启”未在隔离 UI 端到端跑过。
4. **dsh_restart_status / dsh_resume_register / dsh_restart_cancel 未在真实 UI E2E 调用**：由 plugin 单测覆盖；真实 E2E 只让模型调 dsh_restart + fixture e2e_phase_mark。
5. **Node Playwright 回退未实测**：本机 Python Playwright 可用，E2E 用 Python 驱动。
6. **审批/权限**：E2E 只调用自定义安全工具，无审批弹窗；设计上不绕过审批。
7. **热加载前提**：DSH 0.2.2-rc.5 已内置 dsh-hmr（部分 profile 可重载），本功能解决 HMR 之外仍需重启的场景；spec/research 已披露。

## 4. 结论

- 实现与证据满足 R1–R12（R12 待 deliverables/v1 + verify 完成后最终确认）。
- 无未解决阻塞缺陷；上述 7 条为已披露限制/未验证范围，不得在最终答复中当作已验证。
- 等待 council R1 结果后补充/修正本文件。

## 5. Council R1 结果与处置（2026-12-20）

- **架构席**（pstack_subagent provider=deepseek-account model=deepseek-v4-pro）：APPROVE_WITH_BLOCKERS — ARCH-01 (High)、ARCH-02 (Medium)、ARCH-03 (Medium)；报告 `review/council-r1-arch.md`。
- **安全席**（provider=deepseek-official model=deepseek-flash）：APPROVE_WITH_BLOCKERS — SEC-1 (High)、SEC-2 (High)、SEC-3/4/5/6 (Medium)；报告 `review/council-r1-security.md`。
- **极简/验收席**（provider=vllm-sr model=vllm-sr/d3-turbo，第三次尝试成功；d3-ultra 首路由被安全网关拒绝，local-kilo/local-claude-code(403)/local-cursor-cli/local-copilot-cli 失败）：见 `review/council-r1-minimal.md`（R2 前补充）。

| Blocker | 处置 | 证据/说明 |
|---|---|---|
| ARCH-01 High（restarting 崩溃恢复） | **已修复** | loop.mjs 接管 restarting：新心跳已就绪→completed；launchPid 存活→wait ready；否则 kill/launch；S1 测试 25/25；真实进程集成 13/13 |
| ARCH-02 Medium（并发 dsh_restart TOCTOU） | **已修复** | tools.mjs 将读-改-写整段包在 request.json.mutex（request→registry）；S2 并发测试通过 |
| ARCH-03 Medium（jobs 不可用 fail-open） | **已修复** | shared/timing.mjs 在 heartbeat.services.jobs===false → wait/jobs-unavailable；shared 测试通过；S2 补齐 heartbeat 降级断言 |
| SEC-1 High（killPid 无身份复核） | **已修复** | kill 前重读 heartbeat（bootId/killPid/新鲜）+ verifyProcessIdentity（tasklist/ps）核对镜像名；失败 IDENTITY_MISMATCH 不 kill；真实 tasklist 集成通过 |
| SEC-2 High（跨会话 prompt 注入） | **已修复** | sessionId 必须等于 caller（CROSS_SESSION_FORBIDDEN）；attachUnboundEntries 仅挂同 createdBy；S2 测试通过 |
| SEC-3 Medium（状态文件权限/明文） | **已修复+披露** | POSIX 0700/0600（ensureDirSync/writeJsonAtomic/appendJsonl）；文档披露 continuePrompt 明文、建议不放密钥、可清理状态目录 |
| SEC-4 Medium（resuming 重发与手册矛盾） | **已收敛（保留 at-least-once，修文档）** | 标题/正文/契约/手册统一改为 at-least-once（跨新 hostPid 重投一次，attempts≤2；同 hostPid 不重投）；要求 continuePrompt 幂等 |
| SEC-5 Medium（e2e 会话 cwd=真实默认工作区） | **已披露（残余风险）** | spec §6/§8、TECHNICAL-MANUAL §8、PRODUCT-MANUAL、evidence.md 披露；测试仅调用自定义工具未改用户文件；隔离工作区改进列为未来工作 |
| SEC-6 Medium（restarting 期间新请求覆盖） | **已修复** | dsh_restart 在 request 锁内见 status==='restarting' → 返回 RESTART_IN_PROGRESS，不覆盖；并发/restarting 测试通过 |
| 低风险项（cmd 拼接、清理裸 pid、UI 启发式、日志轮转、锁最佳努力、supervisor 退出条件） | 记录为已知限制 | 见 TECHNICAL-MANUAL §11 与 evidence；不在本轮阻塞范围 |

- 修复后复跑：npm test 85 tests / 84 pass / 1 skip（Windows 跳过 POSIX 权限用例），exit 0；集成测试 13/13，exit 0；隔离 DSH E2E 25/25 PASS，exit 0（最新证据 `evidence/e2e/20261220-022442`）。
- R2 收敛记录见 `review/council-r2.md`。

## 6. 第三席最终结果与最终验收（2026-12-20）

- 极简/验收席最终报告：`review/council-r1-minimal.md`（council-minimal-lead，**model: deepseek-flash**，父路由独立补充；原目标 vllm-sr/d3-ultra、d3-turbo 等第三不同模型路线均被安全网关/余额/登录/超时拦截，详见该文件顶部披露）。
- 第三席 R1 blockers MIN-1..5 逐条处置：MIN-1 已解决（22/22 tasks、deliverables/v1、verify 报告）；MIN-2 已解决（verify 只认最新 E2E 目录 + PASS + codeFingerprint；run-e2e 写入指纹，最新 20261220-023940）；MIN-3 结构检查已解决（三份 R1、声明模型从头部解析、R2 全部 blocker ID 有收敛状态、无占位）；模型多样性作为独立项 FAIL（见下）；MIN-4 已解决（spec §9 + evidence E8）；MIN-5 已解决（统一 run-integration.mjs）。
- **A6 未完全满足**：3 席评审仅 2 个不同模型（deepseek-account/deepseek-v4-pro、deepseek-flash），第三不同模型路由全部被外部拦截。verify 全量 13 pass / 1 fail / 14 total（FAIL=council-distinct-models），exit 1；negative 用例 exit 1（预期）。
- 其余验收项：npm test 85（84 pass/1 skip）exit 0；集成 13/13 exit 0；E2E 20261220-023940 PASS 25/25 exit 0（codeFingerprint 924ec3c9…）；workbench 9/9 + 负向 7/7；deliverables/v1 89 文件 + MANIFEST、27 链接无断链。
- 最终结论：代码/测试/隔离验收/文档/交付均完成；A6 模型多样性是唯一未完全满足项，已如实写入文档与 verify 报告，供下次在可用多模型环境补齐。
