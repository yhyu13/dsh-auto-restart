# Spec / Task 依赖关系图（Mermaid）

```mermaid
flowchart TD
  S0["S0 规格/契约/共享模块<br/>T001-T003"] --> S1["S1 Supervisor 与单测<br/>T004"]
  S0 --> S2["S2 Host 插件与单测<br/>T005-T006"]
  S0 --> S3["S3 隔离 DSH E2E 夹具<br/>T007"]
  S0 --> S4["S4 Workbench 与文档骨架<br/>T008"]
  S1 --> I1["S5 集成与全量单测<br/>T009"]
  S2 --> I1
  I1 --> I2["S6 真实杀进程集成测试<br/>T010"]
  I1 --> E2E["S7 隔离 DSH 两阶段 E2E<br/>T011"]
  S3 --> E2E
  I2 --> E2E
  E2E --> UI["S8 浏览器截图与 workbench 验证<br/>T012"]
  S4 --> UI
  E2E --> R["S9 自我 Review<br/>T015"]
  UI --> R
  R --> C1["S10 三模型对抗评审 R1<br/>T016"]
  C1 --> C2["S11 修复与同批 Blocker 收敛 R2<br/>T017"]
  C2 --> V["S12 验收脚本与证据归档<br/>T013-T014 T018"]
  V --> P["S13 版本化交付 v1<br/>T019-T020"]
  P --> F["S14 Handoff 与最终答复<br/>T021-T022"]
```

## 依赖边说明（可验证）
| 边 | 原因 | 验收点 |
|---|---|---|
| S0→S1/S2 | 共享模块、文件格式、timing 纯函数必须先定 | 两端单测都 import 同一 shared/timing.mjs |
| S1/S2→S5 | 包能加载且单测全过才能集成 | `npm test` exit 0 |
| S3→S7 | e2e 夹具准备好才能驱动真实两阶段 | fixture mark 工具可用 |
| S5→S7 | e2e 需要真实插件包 | tarball 安装成功，工具出现在 PTC SDK |
| S7→S8 | 截图需要真实重启+续跑后的会话 | 截图含阶段1触发与阶段2续跑消息 |
| S8→S10 | 评审输入 = 验证过的实现与证据 | council 输入列 R1–R12 与证据 |
| C1→C2 | R2 复问同一批 blocker | 每条 blocker 标 已解决/明确拒绝/未解决 |
| C2→P | 交付快照基于收敛后的版本 | v1 哈希与证据哈希记录 |
