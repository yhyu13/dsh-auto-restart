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


## Real Desktop evidence (2026-12-20, chronological)

These screenshots come from a real DSH Desktop session that used this plugin to restart itself and continue. The request was `req-d6de43b9-02ce-4c75-869c-4609ed9d09a4` (direct mode): old host `103980` -> new host `99176`; old boot `26e82eda-d03f-4422-bce1-8bfb5ce3fa4b` -> new boot `4f5b7972-dd43-4a42-8014-4498d6f20985`; resume entry `res-6fe6c4ea-5342-4547-a402-943781ec1790` reached `resumed` via `sessionController`.

1. **Restart request accepted** - the agent registers the direct restart and the resume prompt.

   ![Restart request accepted](docs/evidence/restart-2026-12-20/01-restart-request.png)

2. **Session resumes automatically after restart** - the new host delivers the registered prompt without human input.

   ![Automatic continuation after restart](docs/evidence/restart-2026-12-20/02-auto-resumed-after-restart.png)

3. **New host confirmed** - host `99176` / boot `4f5b7972...`, resume entry `resumed`, `dsh-path-links` 0.2.3 installed, and the window is visible.

   ![New host confirmed and window visible](docs/evidence/restart-2026-12-20/03-new-host-and-window.png)

### Measured timing

`npm run timing -- --request-id req-d6de43b9-02ce-4c75-869c-4609ed9d09a4` reads the real `~/.dsh/auto-restart` logs (`request.json`, `supervisor.log`, `plugin.log`, `resume-registry.json`) and prints the phase timings. No timestamps are hard-coded in the measurement: the script selects a request and computes deltas from the recorded events. The full JSON for this run is in [`docs/evidence/restart-2026-12-20/timing.json`](docs/evidence/restart-2026-12-20/timing.json).

| Phase | Observed |
| --- | ---: |
| request.created -> tick.wait(active) | 0.84 s |
| tick.wait(active) -> tick.wait(grace) | 8.28 s |
| tick.wait(grace) -> restart decision | 2.09 s |
| request.created -> restart decision (the roughly 10 s wait) | 11.20 s |
| restart decision -> kill starts (heartbeat + process identity checks) | 12.15 s |
| kill starts -> kill.done | 11.81 s |
| kill.done -> new host ready | 22.66 s |
| launch.spawned -> new host ready | 19.41 s |
| new host ready -> resume delivered (includes failed focus retries) | 18.01 s |
| request.created -> new host ready | 57.82 s |
| request.created -> resume delivered | 75.83 s |

The observed "about 10 s" matches request -> decision (11.20 s), and "about 20 s to relaunch" matches launch.spawned -> ready (19.41 s). "About 30 s" is close to kill starts -> new host ready (34.47 s), but not the whole request -> resume cycle: request.created -> resume delivered took 75.83 s in this run, including 16.15 s in three failed `window.focus` AppActivate attempts before resume delivery. `window.focus` was logged with `ok=false`, `attempts=3`, `error=NOT_FOCUSED`.

## Home repo

Part of [YuHang-DSH-Plugin-Repo](https://github.com/yhyu13/YuHang-DSH-Plugin-Repo) as `dsh-auto-restart`.

## License

MIT
