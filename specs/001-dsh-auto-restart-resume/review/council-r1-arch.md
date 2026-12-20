# Council R1 — 架构席（deepseek-account / deepseek-v4-pro）

- 评审员：council-arch（pstack_subagent 显式 model: deepseek-account/deepseek-v4-pro，readonly preset）
- 日期：2026-12-20（Asia/Shanghai）
- Verdict：**APPROVE_WITH_BLOCKERS**
- 范围：T004/T005/T006/T010/T011（架构：状态机正确性、并发/崩溃窗口、恢复幂等、Desktop/CLI target、文档一致性）

## Blockers

| ID | 严重度 | 问题 | 证据 | 可证伪反例/复现 | 建议修复 |
|---|---|---|---|---|---|
| ARCH-01 | High | supervisor 在 restarting 阶段（kill→launch→ready）崩溃后无恢复：request 停在 restarting，新 supervisor 的 tickOnce 对非 pending 请求直接 return；st.phase/st.stage 只在内存。最坏：kill 成功后、launch 前 supervisor 崩溃 → 宿主已死、无人拉起，新 supervisor 锁接管后视而不见。技术手册 §11.4 有披露，但 spec §5.6「kill 前持久化 restarting」措辞暗示已处理，spec §4/§6 与 evidence.md 未披露。 | loop.mjs:342-349；主入口内存 st（loop.mjs:83-97）；spec §5.6 | 写 request status=restarting、oldHostPid=不存在的 pid、oldBootId、killedPid 后启动 supervisor：无任何 launch/ready 发生，request 永久停留在 restarting。 | 启动/每 tick 时恢复 restarting 请求（见下），或至少更新 spec/evidence 明确披露并降级。 |
| ARCH-02 | Medium | 并发 dsh_restart 的 TOCTOU：旧 requestId 的 registry cancel 在 request 锁之外（tools.mjs:172-179），与锁内 current supersede（202-211）不一致；并发两次调用可能让某次登记留下孤儿 pending 条目（绑在被 supersede 的请求上或与请求不一致）。取消/新一轮登记也未全部纳入同一互斥。 | src/plugin/tools.mjs:172-179、202-211 | 两并发调用：A 读旧 pending id r0；B 写 r1 supersede r0；A 在锁内基于 current r1 supersede 并写 r2，但 A 的 registry cancel 只取消 A 读到的 r0，B 的 r1 登记未被取消 → 孤儿 pending 条目。 | 用同一 request 互斥锁包住「读 current → cancel 旧/挂接/登记 → 写 request」整段（锁序固定 request→registry），并补并发测试；dsh_restart_cancel 同样纳入。 |
| ARCH-03 | Medium | jobs 服务不可用时 fail-open：heartbeat 采集 jobs 抛错/缺失时把 runningJobs 置空、services.jobs=false，但 supervisor/timing 不检查该字段，可能把仍有后台任务的宿主误判空闲并在 direct/deferred 重启杀掉任务。 | heartbeat.mjs:54-76；shared/timing.mjs 无 services 判定 | mock ctx 无 jobs 或 jobs.list 抛错、实际有后台任务：heartbeat activeCount=0，supervisor 会重启。 | 在共享决策/监督者中把 services.jobs=false 视为不可安全重启（wait reason jobs-unavailable）或让插件在 jobs 不可观测时把活动视为未知/活跃；补测试并在文档说明安全优先。 |

## 非阻塞
1. Desktop 真实路径全程未实测（但 killPid=ppid 与 research.md:13 进程模型一致、target 推导正确）。
2. deferred 未在真实 DSH e2e 覆盖（仅真实进程假宿主集成），已在 evidence/self-review 披露。
3. 条目 resuming 在同 pid 卡死不重发（不同 pid 可重投）；可接受但文档应写明。
4. restarting 期间新请求覆盖未做集成验证。
5. continuePrompt 以明文保存在 resume-registry.json（本地 home），文档可提示隐私边界。

## 已验证通过
- direct/deferred 纯决策与 K6 三类活动一致；request.json 跨进程互斥（锁内重查 id+status）；恢复幂等（resumed 终态不重发，e2e attempts=1）；bootId/ready 判定正确；真实 kill/relaunch 与 supervisor 存活性有 exit 0 证据（e2e 25/25 pass、集成 checks=13）。

## R2 收敛预告（S0 填写）
- ARCH-01：待修复并复问
- ARCH-02：待修复并复问
- ARCH-03：待修复并复问
