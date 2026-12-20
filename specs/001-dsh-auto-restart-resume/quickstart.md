# Quickstart

## 目录
- 源码/包：`dsh-auto-restart/`
- 规格与证据：`specs/001-dsh-auto-restart-resume/`
- 进度看板：`workbench/index.html`
- 手册：`docs/PRODUCT-MANUAL.md`、`docs/TECHNICAL-MANUAL.md`、`HANDOFF.md`
- 版本化交付：`deliverables/v1/`

## 1. 运行单元测试
```powershell
cd C:\Git-repo-AI\6_Dev\DSH_Plugin\dsh-auto-restart
npm test
```

## 2. 运行隔离 DSH 端到端（两阶段测试）
```powershell
cd C:\Git-repo-AI\6_Dev\DSH_Plugin\dsh-auto-restart
node test/e2e/run-e2e.mjs
```
脚本会创建临时 `DSH_HOME`（系统 temp），初始化 `e2e` profile，安装插件与 fixture，启动 `dsh web`，用浏览器/Playwright 发送阶段 1 指令，等待自动重启与阶段 2 标记；输出 evidence JSON 与截图；清理临时目录。

## 3. 默认行为（生产）
- 轮询间隔 `pollIntervalMs=300000`（5 分钟）；空闲窗口 `idleWindowMs=300000`（5 分钟）；direct 宽限 `directGraceMs=2000`。
- 状态目录 `$DSH_HOME/auto-restart`（默认 `~/.dsh/auto-restart`）。
- 工具：`dsh_restart`、`dsh_resume_register`、`dsh_restart_cancel`、`dsh_restart_status`。
- 插件 config 可覆盖；测试用环境变量见 data-model.md §1。

## 4. Desktop 安装（由用户手动执行；本轮验收不执行）
```powershell
pwsh -File C:\Git-repo-AI\6_Dev\DSH_Plugin\dsh-auto-restart\scripts\install-desktop.ps1 -DryRun
pwsh -File C:\Git-repo-AI\6_Dev\DSH_Plugin\dsh-auto-restart\scripts\install-desktop.ps1
```
脚本把插件 link 到 `%USERPROFILE%\.dsh\local-plugins\dsh-auto-restart`，修改 Desktop profile 的 package.json（dependencies + dsh.profile.bundles）并建 junction；需要完全退出并重新启动 DeepSeek Harness 一次。卸载见脚本 `-Uninstall` 或 TECHNICAL-MANUAL。

## 5. 端到端为何不碰 Desktop
- 使用临时 `DSH_HOME` 与独立 profile（`--from-default-profile web`）；不读写用户 Desktop profile 与会话。
- 临时复制凭据到系统 temp 并在结束时删除；不打印内容。
