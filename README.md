# dsh-auto-restart

DSH plugin + detached supervisor: agent-triggered safe restart with explicit session resume registry.

## Features

- Agent tools: `dsh_restart`, `dsh_resume_register`, `dsh_restart_cancel`, `dsh_restart_status`
- Direct restart when no other agent activity is present, or deferred restart with 5-minute polling + idle window
- Explicit resume registry: registered sessions continue automatically after the new host boots (`sessionController` delivery, with an `agents.followup` fallback)
- Detached supervisor survives the host restart, kills the old app, relaunches DeepSeek Harness, waits for the new boot, and tries to bring the new window to the foreground

## Quick start

- State dir: `$DSH_HOME/auto-restart` (default `~/.dsh/auto-restart`; override `DSH_AUTO_RESTART_HOME`)
- Defaults: poll every 5 min + idle window 5 min (deferred), 2 s grace (direct)
- Tests: `npm test` (88 tests: 87 pass, 1 skipped on Windows, 0 fail)
- Isolated e2e: `node test/e2e/run-e2e.mjs`
- Desktop install helper (manual, DryRun first): `pwsh -File scripts/install-desktop.ps1 -DryRun`

## Documentation

- [Product manual](docs/PRODUCT-MANUAL.md)
- [Technical manual](docs/TECHNICAL-MANUAL.md)
- [Spec, evidence and live Desktop test record](specs/001-dsh-auto-restart-resume/)

## Validated

Real DSH Desktop (0.2.2-rc.5) restart + auto-resume was verified end-to-end: old host `88692` was killed, new host `62520` booted with bootId `9fefb9dc-2e1b-49d0-8a54-cf5ddf5a1524`, resume entry `res-c728e895-c8d3-4204-bf0b-e25b1eb57cd7` reached status `resumed` via `sessionController`, and the session received its continuation prompt without human input. Details: `specs/001-dsh-auto-restart-resume/evidence/live-desktop-2026-12-20.md`.

## Home repo

Part of [YuHang-DSH-Plugin-Repo](https://github.com/yhyu13/YuHang-DSH-Plugin-Repo) as `dsh-auto-restart`.

## License

MIT
