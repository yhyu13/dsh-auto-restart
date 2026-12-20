# Prompt-pro 重构后的可执行简报

> 依据 prompt-pro 技能：把原始粗请求补成五槽提纲，作为执行输入。原始请求见 task brief（m52）与 PROJECT-CARDS.md。

## 目标
为 DeepSeek Harness（DSH）实现并验证「插件开发自动重启 + 会话自动恢复」：
1. 一个宿主插件 + 一个外部 supervisor 进程，让 Agent 可直接调用重启；
2. 有其他 Agent 活动时登记重启事件，之后按「每 5 分钟轮询 + 空闲满 5 分钟」自动重启；
3. 重启后按 Agent 显式登记的（session id + 续跑指令）自动恢复会话，支撑两阶段插件测试无人值守；
4. 按 speckit 产出 spec / plan / tasks / impl、评审、进度可视化、手册与交接文档。

## 验收（可判定）
- A. 单元测试：`cd dsh-auto-restart && npm test` 退出码 0；覆盖持久化、活动归约、状态机、工具参数校验、恢复计划。
- B. 集成测试：模拟 host 的 supervisor 真实杀进程/重启测试通过——direct 模式在本轮结束后重启；deferred 模式在每次轮询且空闲满窗口时才重启；有活动不重启。
- C. 隔离 DSH 端到端：临时 `DSH_HOME` + 独立 profile 启动真实 `dsh web`；第一阶段的 Agent 调用 `dsh_restart` 并登记续跑指令；观察到 hostPid 变化（真实重启）后，登记会话自动收到续跑指令并完成第二阶段标记；全程无人工消息。
- D. Playwright/截图：浏览器打开隔离 DSH 会话，能看到触发重启与重启后续跑的消息；保存截图。
- E. 文档与可视化：`workbench/index.html`（单文件架构+进度图）可打开并有截图；mermaid 依赖图、进度表、产品手册、技术手册、交接文档存在且可读。
- F. 评审：自我 review 记录；3 个不同模型的对抗式 council 评审记录及 blocker 处置。
- G. 最终回答：(1) spec 所有 task 是否满足，未完成列出；(2) 是否还有 review 之前的 task，列出。

## 范围
- 动：`dsh-auto-restart/`、`specs/001-dsh-auto-restart-resume/`、`workbench/`、`docs/`、`deliverables/v1/`、`HANDOFF.md`。
- 不动：用户的 Desktop profile（只提供安装脚本/指引）、已有插件源码（AgentOS、dsh-path-links 等）、DSH 安装目录、Desktop 会话与记忆。

## 约束
- 活动定义：任一会话有进行中 turn、活动子 agent、或后台任务。
- 触发策略：每 5 分钟轮询 + 空闲满 5 分钟即可重启；无人其他活动时支持直接重启路径（本轮结束+短宽限后）。
- 恢复来源：仅 Agent 显式登记的 session id + 续跑指令。
- 旧版交付物不修改；迭代在 `deliverables/vN` 新建，可超链接打开。
- 不提交凭据/密钥；端到端凭据仅临时复制到系统临时目录并清理。
- 不绕过宿主审批/沙箱机制。

## 输出
- 软件：`dsh-auto-restart` 插件包（tgz）、supervisor、Desktop 安装脚本与指引、e2e 测试工具。
- 文档：spec/plan/tasks/research/data-model/contracts/quickstart/evidence、PRODUCT-MANUAL、TECHNICAL-MANUAL、HANDOFF、进度 dump。
- 可视化：单文件 HTML workbench（架构图+进度图）、mermaid 依赖图、截图。
- 评审记录：自我 review、3 模型对抗评审。
