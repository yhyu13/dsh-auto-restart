# Implementation Plan: DSH 自动重启与会话自动恢复

- **Spec**: `specs/001-dsh-auto-restart-resume/spec.md`
- **技术栈**: Node.js 22 ESM（插件与 supervisor 只用内置模块）；DSH 0.2.2-rc.5 宿主 API；测试用 `node:test`；端到端用隔离 `DSH_HOME` + `dsh web` + Playwright/浏览器截图。
- **交付目录**: `dsh-auto-restart/`（开发树）；`deliverables/v1/`（首个版本化交付快照，后续迭代新建 v2 不改 v1）；`specs/001-dsh-auto-restart-resume/`；`workbench/index.html`；`docs/`；`HANDOFF.md`。

## 1. 架构

```
┌────────────────────────── DSH 宿主进程 (Desktop / dsh web) ─────────────────────────┐
│  dsh-auto-restart 插件 (Cordis)                                                      │
│   ├─ tools: dsh_restart / dsh_resume_register / dsh_restart_cancel / dsh_restart_status │
│   ├─ heartbeat: ctx.agents.list().status + ctx.jobs.list(perAgent) + agent/status 事件  │
│   ├─ registry: request.json / resume-registry.json (原子写)                             │
│   ├─ boot resume: ctx.sessionController.prompt(...)  → 重启后自动投递续跑指令            │
│   └─ supervisor-control: 确保外部 supervisor 存活 (spawn detached)                      │
└───────────────┬────────────────────────────────────────────────▲────────────────────┘
                │ 文件（heartbeat/request/registry/config/log）   │ ctx API / profile 加载
┌───────────────▼────────────────────────────────────────────────┴────────────────────┐
│  外部 supervisor 进程 (Node, detached, 单例 lock)                                     │
│   tick ≤1s：读 request+heartbeat → timing.evaluateRestart                            │
│     pending → 记录 poll / 决策 restart（写 restarting） → kill 旧进程树 → launch target │
│     → 等新 heartbeat (bootId 变化) → completed；日志 supervisor.log                    │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

## 2. 关键设计决策

| 决策 | 选择 | 理由 |
|---|---|---|
| 协调方式 | 本地文件（$DSH_HOME/auto-restart）+ detached supervisor | 不依赖宿主内部重启 RPC；Desktop/CLI 通用；无网络端口 |
| 活动检测 | agents.status + jobs(per-agent) + agent/status 事件 | 直接对应 K6 三类活动 |
| 恢复投递 | `ctx.sessionController.prompt` 主通路，agents.resume 兜底 | 宿主处理冷会话/preset/模型准入（源码 agent.ts:298-318） |
| 触发模式 | direct（无其他活动）/ deferred（有活动） | 同时满足"Agent 可直接调用重启"与"轮询+空闲窗口" |
| 重启幂等 | 先持久化 status=restarting + 新 bootId 判定 | 防止重复恢复/漏恢复 |
| 版本化 | deliverables/v1 快照，后续 v2 | 满足 C8 |

## 3. 实施阶段

- **Phase 0 研究**（完成）: research.md（已装源码 API、CLI、社区对照、模型列表）。
- **Phase 1 设计**（完成）: data-model.md、contracts/tools.md、contracts/files-and-supervisor.md、quickstart.md。
- **Phase 2 实现**（并行）:
  - S1 外部 supervisor（src/supervisor/**）与单测。
  - S2 宿主插件（src/plugin/**、index.js、cordis.patch.yml、package.json）与单测。
  - S3 隔离 DSH e2e 夹具（fixture 插件、启动/安装/两阶段驱动、Playwright 脚本、截图）。
  - S4 文档/workbench 骨架（HTML 架构图+进度图、产品/技术手册草稿）。
- **Phase 3 集成与验证**:
  - 单元/集成测试全过；隔离 DSH e2e 两阶段通过；Playwright 截图；workbench 打开截图。
- **Phase 4 评审**:
  - 3 个不同模型（deepseek-account/deepseek-v4-pro、deepseek-official/deepseek-flash、vllm-sr/vllm-sr/d3-ultra）对抗式评审 R1 → 修复 → 同批 blocker 收敛 R2。
- **Phase 5 交付**:
  - 版本化快照 deliverables/v1；手册/交接/证据；自我 review；最终回答 task 完成度与 review 前事项。

## 4. 验证策略

| 层 | 命令/方式 | 断言 |
|---|---|---|
| 单元 | `npm test`（node --test） | 退出码 0；决策/校验/幂等单测 |
| 集成 | `node test/integration/run-integration.mjs` | 真实子进程被杀/重启（假目标进程），时序断言 |
| 隔离 DSH e2e | `node test/e2e/run-e2e.mjs` | hostPid/bootId 变化；Phase 2 标记文件出现；会话日志含续跑消息；无人工输入 |
| UI | Playwright 或 `dsh_browser_*` | 隔离 DSH 页面可读、截图保存 |
| 文档 | 打开 workbench/截图；链接文件存在检查 | 单文件 HTML、可超链接打开 |

## 5. 风险与缓解

| 风险 | 概率 | 缓解 |
|---|---|---|
| 隔离环境模型不可用（凭据/网络） | 中 | 临时复制凭据；失败则记录真实错误并退到无 LLM 宿主夹具验证，明确标注局限 |
| 审批策略拦截自定义工具/写操作 | 中 | e2e prompt 只调用自定义 fixture 工具写标记；必要时调整隔离 profile 的权限配置 |
| Desktop 教程与 CLI 差异（kill Electron main） | 中 | heartbeat 提供 killPid；Desktop 路径用派生 target + 文档说明；不作为验收阻塞 |
| 文件读写 race | 低 | 原子写 temp+rename；容忍 ENOENT/解析失败；锁 |
| 端口 0 重启后 URL 改变 | 低 | e2e 读取 supervisor host-out.log 的新 tokenized URL |
| 20 次虚拟 DSH 额度 | 中 | 尽量在本轮完成；每轮收尾都更新 evidence/workbench，避免重做 |

## 6. Constitution Check

本工作区无 `.specify/memory/constitution.md`；遵循根 AGENTS.md 规则：每子目录自洽、不建根构建、分支+PR 不直推（交付非 git 仓库改动，不 push）、证据可复现、不提交密钥。

## Council R1 后修订摘要（2026-12-20）

- 状态机新增 supervisor crash recovery（restarting 接管）与 kill 前身份复核；request 锁定串行化 dsh_restart/cancel；restarting 期间拒绝新请求；跨会话登记禁止；jobs 不可用视为不可安全重启；POSIX 状态目录/文件 0700/0600；恢复语义明确为 at-least-once（attempts≤2，跨新 hostPid 可重投）。细节以 spec.md §8、data-model.md §6、contracts/* 的 Council R1 修订与 review/council-r1-*.md、review/council-r2.md 为准。
