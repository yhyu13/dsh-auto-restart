# Council R1 — 安全/安全边界席（deepseek-official / deepseek-flash）

- 评审员：council-security（pstack_subagent 显式 model: deepseek-official/deepseek-flash，readonly preset；其报告称运行时未暴露模型 ID，路由由 S0 启动参数记录）
- 日期：2026-12-20（Asia/Shanghai）
- Verdict：**APPROVE_WITH_BLOCKERS**

## Blockers

| ID | 严重度 | 问题 | 证据 | 可证伪反例 | 建议修复 |
|---|---|---|---|---|---|
| SEC-1 | High | supervisor 直接采用 heartbeat.json 的 killPid 执行 taskkill /PID <pid> /T /F，无进程身份复核（命令行/启动时间/镜像名）；5s 新鲜窗口内 pid 复用会误杀 | loop.mjs:352-363,413-445,466-479；runner.mjs:80-124；heartbeat.mjs:117-118；constants.mjs:23 | 改 heartbeat.json killPid 为任意存活 pid + pending request → supervisor 对任意 pid 树 taskkill；或宿主退出 5s 内 pid 复用 → hostAlive=true 误杀 | kill 前用启动时间/命令行/镜像名复核目标；hostAlive 要求 pid 存活且身份匹配；心跳 bootId 不匹配禁止 kill；状态文件权限加固 |
| SEC-2 | High | 续跑登记可向任意会话注入 user 角色持久化 prompt：sessionId 参数无归属校验；attachUnboundEntries 把所有 requestId:null 的 pending 条目挂到任意新请求 | tools.mjs:129-152,278-296；registry.mjs:213-236；resume.mjs:48-63,166-177；spec.md:45-49 | 会话 A 调 dsh_resume_register({sessionId:"会话B",continuePrompt:"任意指令"})，任意会话 dsh_restart() → 重启后向会话 B 注入 | 仅允许 sessionId===caller（跨会话需显式用户确认）；attach 仅挂 createdBy===request.requestedBy 的条目；回显投递对象并可审计 |
| SEC-3 | Medium | 状态目录/文件无权限加固；continuePrompt 明文写入 resume-registry.json；POSIX 可能 0755/0644 同机可读 | paths.mjs:11-14；fs-store.mjs:9-11,34-40；registry.mjs:188-202；检索 chmod/0o600/ACL 0 命中 | POSIX umask 022 运行后 stat 为 0644/0755，其他本地用户可读 prompt | 目录 0700、状态文件 0600（POSIX），Windows 收紧 ACL；文档说明明文 prompt 与不要放密钥 |
| SEC-4 | Medium | 幂等性真实缺陷且与文档相反：resuming 条目在 hostPid 不同的 boot 会被再次认领重发（at-least-once），技术手册多次声称不重发 | resume.mjs:171-174；registry.mjs:281-296；test/plugin-resume.test.mjs:231-252；TECHNICAL-MANUAL.md:139-140,377,392 | resuming 后、markResumed 前宿主崩溃 → 下次 boot 再次投递同一 continuePrompt，副作用重复 | 二选一收敛：①安全优先不重发则去掉 claimableResuming 并改测试；②接受 at-least-once 则修正手册全部表述，加投递收据/去重键与 attempts 上限，补崩溃于 resuming 的测试与证据 |
| SEC-5 | Medium | 隔离 e2e 的会话工作区指向用户真实默认工作区（Documents/deepseek-harness/default-workspace）并调用真实模型/凭据；仅 profile/DSH_HOME 隔离；spec §4/§6 与 evidence 未披露，技术手册说“全部在系统临时目录进行”矛盾 | evidence.json:312,636（cwd 真实路径）、:576（真实模型 PHASE2_COMPLETE）；run-e2e.mjs:745,860；TECHNICAL-MANUAL.md:337；spec.md:82 | 模型偏离提示/被注入时可改写用户真实默认工作区文件 | 将隔离 profile 默认工作区/会话 cwd 设为 <temp>/work 并在 e2e 校验 registry.cwd 位于 tempRoot；或明确披露并记录残余风险 |
| SEC-6 | Medium | request.status='restarting' 期间再次 dsh_restart：写入只对 pending 做 superseded，restarting 会被新 pending 直接覆盖；supervisor 内存推进旧 id 完成写被丢弃，旧登记永不续跑，新请求再次触发重启 | tools.mjs:172-175,200-212；loop.mjs:296-311；resume.mjs:167-168；TECHNICAL-MANUAL.md:375 | 阶段一 restarting 时另一会话/模型重试 dsh_restart → 旧 request 被覆盖，旧续跑条目永不投递，新请求再重启一次 | restarting 时拒绝（RESTART_IN_PROGRESS）或排队合并；覆盖前迁移旧登记/保留旧请求；补集成测试并更新 T010 证据与手册 |

## 非阻塞
1. 任务状态/证据不一致（评审时 tasks T007/T011/T012、evidence 待更新）——S0 已在评审后更新。
2. Windows supervisor 启动 cmd 拼接（homeDir 可注入引号）——Low，建议校验/数组传参。
3. 测试清理按裸 pid 终止——Low，建议 pid+命令行校验；e2e 强杀可能残留含凭据 temp 目录。
4. UI 驱动按 preview+continue 关键词点继续——Low，本次未越界，建议明确选择器。
5. 锁接管竞态、日志无限增长、supervisor 无退出条件——Low。

## 已验证通过
- 真实两阶段 E2E 闭环证据链完整（PASS 25/25、hostPid 72972→55076、bootId 变化、resumed、会话日志、UI PHASE2_COMPLETE、清理）；
- token 脱敏与凭据不落证据（无原始 token，仅 REDACTED；凭据只在临时 home）；
- 续跑只认合法请求绑定的登记（request.status ∈ restarting/completed 且 requestId 匹配）；
- 单例 supervisor 与孤儿存活真实成立（集成 13 checks + e2e）；
- 未观察到绕过审批或触碰真实 Desktop profile（DryRun hash 不变）。

## R2 收敛预告（S0 填写）
- SEC-1：待修复/复问
- SEC-2：待修复/复问
- SEC-3：待修复/复问
- SEC-4：待修复/复问
- SEC-5：待披露或修复/复问
- SEC-6：待修复/复问
