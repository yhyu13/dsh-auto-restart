# Council R1 — 极简/验收完整性席（第三席：council-minimal-lead · model: deepseek-flash）

> **模型多样性限制披露（A6 部分满足）**：原计划第三模型为 vllm-sr/d3-ultra（council-minimal），请求被路由器安全网关拒绝（d3-turbo、d3-ultra 多次、含中性文档范围提示均被拒）；随后 local-claude-code（403 余额不足）、local-cursor-cli、local-copilot-cli、local-kilo（xd 及 minimax 模型）、local-qoder、local-kilo 等路由失败或启动即失败；xd（gpt-6-luna/gemini-3.5-flash/deepseek-v4.1-flash）启动即失败；Kilo CLI 免费模型（prime-intellect/intellect-4、recursive/flint 等）长时间无输出，liquid/lfm-3-1.7b 返回明显幻觉且格式无效，未采用；本机无 Ollama/Codex CLI 可用。最终第三席由父路由 council-minimal-lead 出具（自报模型 deepseek-flash，与安全席模型同名但为独立会话/席位）。因此 3 席评审完成，但**只有 2 个不同模型**（deepseek-v4-pro、deepseek-flash），A6 未完全满足，verify 以独立检查 council-distinct-models 标 FAIL 如实记录。

- 评审员：council-minimal-lead（tools.subagent 默认父路由）；**model: deepseek-flash**
- Verdict：**APPROVE_WITH_BLOCKERS**
- 范围：T004/T005/T006/T010/T011；A1–A8、DoD、失败模式与验收可绕过性

## Blockers（原文）
| ID | 严重度 | 问题 | 证据 | 可证伪反例 | 建议修复 |
|---|---|---|---|---|---|
| MIN-1 | High | 最终 DoD 尚未完成：T016–T022 未勾选，deliverables/v1 与 MANIFEST 不存在，verify 全量与 negative 报告不存在，evidence E7 仍待补，council-r2.md 极简席未收敛。 | tasks.md:36-44；evidence.md:60-66；council-r2.md:31-33；文件系统核对缺失 | 现在按 DoD 运行验收时 verify 会因 tasks 未全为 x、缺 deliverables/v1/README.md 与 MANIFEST 失败 | 完成 T018–T022：生成 deliverables/v1、MANIFEST，运行 verify 全量与 --negative 并保存报告，补齐 council-r2.md 极简席，再更新 tasks/evidence。 |
| MIN-2 | High | verify.mjs 会选择旧 PASS 证据（按 mtime 遍历在首个 PASS 处 break），最新 E2E 失败仍可能通过；且 E2E 证据未绑定当前源码/插件包哈希。 | verify.mjs:83-104；evidence.md:36 多个旧 PASS 目录；evidence.json 无源码哈希 | 新增更新的 evidence/e2e/20991231-fail/evidence.json（FAIL）仍选中旧 PASS；改代码后 E2E 回归失败被旧 PASS 掩盖 | 只接受排序最新一次 E2E 目录且必须 PASS，或显式 --evidence；把源码/插件包 SHA256 写入 evidence 并由 verify 比对。 |
| MIN-3 | Medium | 评审验收检查可被同名模型或未收敛 R2 绕过；minimal R1 报告缺失，R2 极简席待填。 | verify.mjs:198-209 distinctModels 按文件数累加、modelSeen 未断言、requiredReview 只查存在；council-r2.md 待填；council-r1-minimal.md 不存在 | 三份 R1 全写同一模型加 Verdict/Blocker 即通过；R2 保留“待填写”也通过 | 解析每份报告模型元数据要求唯一模型集合≥3；三份 R1 齐备；解析 R2 三席结论及全部 blocker ID，仍有待填/未收敛即失败。 |
| MIN-4 | Medium | 验收编号 A1–A8 在 spec 001 内无定义，无法建立验收追踪对象。 | sessions.md:10 与 workbench 引用 A1–A8；prompt-pro-brief 只定义 A–G；spec.md 只定义 DoD、R1–R12 | 审计者无法逐项映射 A1–A8；最终答复声称 A1–A8 全过无可核对定义 | 在 spec/evidence 增加 A1–A8→任务→测试与证据路径追踪表，并同步 sessions/workbench。 |
| MIN-5 | Low | tasks/plan 集成测试验收命令指向不存在的 test/integration/*.test.mjs。 | tasks.md:27、plan.md:59；实际目录仅 fake-host.mjs/run-integration.mjs | 照 tasks 命令执行找不到文件，无法复现 T010 exit 0 | 统一为 node test/integration/run-integration.mjs 或增加包装入口。 |

## 非阻塞
- 已披露限制（不列 blocker）：真实 DSH deferred 未跑 E2E；真实 Desktop 重启未实测；status/register/cancel 未在真实 UI 调用；E2E 会话 cwd 真实默认工作区、强杀可能残留凭据 temp；POSIX 权限用例 Windows skip、集成脚本 Windows-only。最终答复不得表述为已验证。
- isReadyHeartbeat 只校验新 bootId/hostPid 存活/心跳时间，不校验新 hostPid 与 launchPid/目标的关联（runner.mjs:116-130；测试允许 launchPid 3333 与 hostPid 2222 不同）→ 同一状态目录出现其他 DSH 实例可能误认就绪；建议进程树/启动标记校验。
- dsh_restart_cancel 未校验调用会话归属（tools.mjs:359-391）；任意调用者可取消当前 pending 请求。若为全局运维控制应在契约写明，否则限制 requestedBy。
- verify.mjs 的 Desktop-untouched 检查只匹配 evidence.md 的 hash_unchanged=True 文本，属自证文本；建议实际比对哈希或标为人工记录。
- E2E 证据只覆盖 direct 模式；deferred 真实 DSH 轮询/空闲/活动阻止缺少端到端证据。

## 已验证通过
- R1 修复在代码中可见且一致（loop.mjs:410-518 recovery、183-236 identity、tools.mjs:58-60/190-238 lock+restarting reject、timing.mjs:121-124 jobs-unavailable、tools.mjs:62-69 cross-session forbid、resume.mjs:171-174/224-247 at-least-once）。
- 最新 direct E2E 证据自洽（evidence.json PASS 25/25、request completed/direct、hostPid 变化、registry resumed、marker pid、ui-phase2 PHASE2_COMPLETE、tempKept=false）。
- 恢复与身份复核测试存在（supervisor-loop.test.mjs:571-705 等）；supervisor 25/25、plugin 47/47、全量 85 tests/84 pass/1 skip、集成 13/13。
- R2 架构与安全席已收敛并与源码对应；极简席 R1/R2 记录需补齐（MIN-1/MIN-3）。
- 已披露限制与真实缺陷已区分。

## S0 处置（待同步 r2）
- MIN-1：待完成 T016–T022（进行中）。
- MIN-2：已修 verify（只认最新 E2E 目录且 PASS + 源码指纹匹配）并给 run-e2e 加 codeFingerprint，新 E2E 20261220-023940 含指纹。
- MIN-3：已修 verify 评审检查（唯一模型≥3、三份 R1 文件齐备、R2 无占位且每个 blocker ID 有收敛状态）。
- MIN-4：已在 spec §9 与 evidence E8 增加 A1–A8 定义/追踪表。
- MIN-5：已统一命令为 node test/integration/run-integration.mjs（tasks/plan/手册）。
- 非阻塞：dsh_restart_cancel 归属设计需在契约写明（全局运维控制/或限制）；isReadyHeartbeat 关联校验与 Desktop 哈希检查注明限制。
