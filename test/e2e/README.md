# dsh-auto-restart isolated DSH E2E

Real, isolated end-to-end test of the two-phase restart + resume flow:

1. A throw-away `DSH_HOME` is created under `os.tmpdir()/dsh-auto-restart-e2e-*` and an isolated `e2e` profile is initialized from the shipped `web` template.
2. The E2E fixture plugin (`e2e_phase_mark` tool) and the `dsh-auto-restart` plugin are packed with `npm pack` and installed into that profile with `dsh plugin --profile e2e add <tgz> --offline --ignore-scripts` (with a manual `file:` + junction fallback if pnpm/CLI installation fails).
3. `dsh --profile e2e --host 127.0.0.1 --port 0 --no-open` is started with `DSH_HOME=<temp>/home`, `DSH_AUTO_RESTART_HOME=<temp>/home/auto-restart` and short test intervals.
4. Playwright (`drive_ui.py`) opens the tokenized URL in Chromium, sends the Phase 1 instruction through the real Web UI, and waits for the `dsh_restart` tool call.
5. The driver waits for the real supervisor restart: `request.json` reaches `completed`, `heartbeat.json` has a new `bootId` and a new `hostPid`, and the request records those.
6. It waits for the Phase 2 marker written by the fixture tool in the **new** host (`marker.jsonl` line with `phase: 2`, `note: "E2E_TWO_PHASE_OK"`, `pid === new heartbeat.hostPid`), and for the resume registry entry to reach `resumed` for that host.
7. Playwright reopens the new tokenized URL with the saved browser storage state (opens the resumed session via `data-row-key="session:<id>"` if needed) and checks that the page shows `PHASE2_COMPLETE`, taking `03-phase2.png`.

## Prerequisites

- Windows, Node.js >= 22 (tested Node v22.16.0).
- DeepSeek Harness installed. Default command:
  `C:/Users/yuhang/AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd`
  Override with `E2E_DSH_CMD`.
- Python 3 with Playwright and a Chromium build:
  ```powershell
  python -c "import playwright; from playwright.sync_api import sync_playwright; print('ok')"
  ```
  Set `E2E_PYTHON` to choose a specific interpreter. If Python Playwright is missing, the
  driver records checked Node Playwright locations (`npm root -g`, `~/.dsh/profiles/desktop/node_modules/playwright`, `~/.dsh/profiles/web/node_modules/playwright`) in the evidence and fails clearly; install Python Playwright (`python -m pip install playwright && python -m playwright install chromium`) to run.
- Model credentials in the user's real `~/.dsh/.credentials.yaml` and/or `~/.dsh/.env`. The driver only copies those two files into the temp home (never prints or logs their contents) and never copies or edits `settings` or any profile/session.

## Run

```powershell
cd C:\Git-repo-AI\6_Dev\DSH_Plugin\dsh-auto-restart
node test/e2e/run-e2e.mjs
```

Full two-phase run. Exit code 0 = PASS, 1 = FAIL, 2 = bad arguments. Prints a final
`SUMMARY E2E PASS|FAIL ...` line with key evidence.

### Preflight only

```powershell
node test/e2e/run-e2e.mjs --preflight
```

Runs environment checks, credentials copy, profile init, packaging/installation,
`--dump-config` verification, host start, initial heartbeat, and one short model
conversation through the Web UI (`Reply with exactly the word READY and nothing else.`),
then stops. It skips the two-phase restart. When `src/plugin/index.mjs` or
`src/supervisor/main.mjs` is missing it still runs fixture-only and marks the plugin steps
`skip` (warnings in `evidence.json`); exit code reflects environment readiness only.
Use `--no-model` to skip the READY conversation check.

```powershell
node test/e2e/run-e2e.mjs --preflight --no-model
```

### Options and environment variables

| Option / env | Meaning |
| --- | --- |
| `--preflight` | Environment + host + UI READY check only (no restart). |
| `--evidence-dir DIR` / `E2E_EVIDENCE_DIR` | Where to copy `evidence.json`, screenshots and redacted logs. Default: `specs/001-dsh-auto-restart-resume/evidence/e2e/<timestamp>/`. |
| `--no-model` | Preflight only: skip the READY conversation check. |
| `--headed` | Run Chromium with a visible window (passed to `drive_ui.py`). |
| `E2E_DSH_CMD` | Override the `dsh.cmd` path. |
| `E2E_PYTHON` | Python interpreter with Playwright (default `python`). |
| `E2E_KEEP=1` | Keep the temp directory after the run and print its path (own processes are still stopped). |
| `E2E_HOST_TIMEOUT_MS` (90000) | Wait for the first `dsh web: <url>` line. |
| `E2E_HEARTBEAT_TIMEOUT_MS` (60000) | Wait for the initial `heartbeat.json` (plugin loaded). |
| `E2E_PHASE1_UI_TIMEOUT_MS` (150000) | Overall timeout for the Phase 1 Playwright process. |
| `E2E_RESTART_TIMEOUT_MS` (120000) | Wait for `request.json` completed + new bootId/hostPid. |
| `E2E_URL_TIMEOUT_MS` (30000) | Wait for the new URL in the host/supervisor logs. |
| `E2E_MARKER_TIMEOUT_MS` (120000) | Wait for the Phase 2 marker line + resumed registry entry. |
| `E2E_PHASE2_UI_TIMEOUT_MS` (120000) | Overall timeout for the Phase 2 Playwright process. |
| `E2E_READY_UI_TIMEOUT_MS` (90000) | Preflight READY check timeout. |

The short test intervals are hard-coded in the child environment:
`DSH_AUTO_RESTART_POLL_MS=2000`, `DSH_AUTO_RESTART_IDLE_MS=1000`,
`DSH_AUTO_RESTART_GRACE_MS=500`, `DSH_AUTO_RESTART_HEARTBEAT_MS=250`,
`DSH_AUTO_RESTART_READY_TIMEOUT_MS=90000`, plus `NO_PROXY=127.0.0.1,localhost`.

## Files

| File | Purpose |
| --- | --- |
| `run-e2e.mjs` | Main Node 22 ESM driver (packages, installs, starts host, drives UI, asserts restart/resume, writes evidence, cleans up). |
| `drive_ui.py` | Playwright driver: `phase1`, `phase2`, `ready` subcommands. Never clicks approval dialogs. |
| `../fixture/dsh-auto-restart-fixture/` | E2E-only fixture plugin registering `e2e_phase_mark` (appends a JSON line to `E2E_MARKER_FILE`). |
| `PROBE.md` | Recorded feasibility probe results (Playwright, profile init, plugin install, dsh web start, model READY reply). |

## Evidence

Written to the evidence directory and `<temp>/evidence.json` (when kept):

- `evidence.json`: mode, environment (Node/Python/Playwright, redacted paths), per-step `{id,status,detail,evidence,at}`, initial/final `hostPid` + `bootId`, final sanitized `request.json`, `heartbeat.json`, `resume-registry.json`, marker lines, tail of redacted logs, screenshots with `{name,path,bytes,width,height}`, process cleanup records, result and failure reasons.
- Screenshots: `01-start.png`, `02-phase1.png`, `03-phase2.png` (full run); `00-preflight-ready.png` (preflight).
- Redacted logs: `host-out.redacted.log`, `host-err.redacted.log`, `supervisor-host-out.redacted.log`, `supervisor-host-err.redacted.log`, `plugin.redacted.log`, `supervisor.redacted.log`, `drive-*.log`, `phase2-result.json`.

Tokens are replaced with `token=[REDACTED]` in everything outside the temp directory; credential file contents are never read or printed. Raw tokenized URLs live only in the temp directory's `current-url-*.txt`.

## Pass criteria (full run)

All of the following must be `pass`:

- environment checks, credentials copy (at least one source copied), `profile-init`;
- `pack-fixture`, `pack-plugin`, `install-fixture`, `install-plugin`, `dump-config` (both `dsh-auto-restart` and `dsh-auto-restart-fixture` entries appear);
- `host-spawn`, `host-url`, `host-http`, `heartbeat-initial` (plugin loaded with a bootId);
- `ui-phase1` (prompt submitted; `dsh_restart` tool call observed or `request.json` written; no approval prompt shown);
- `restart-observed` (`request.status === "completed"`, new `bootId`, new `hostPid`, request `restart.newBootId/newHostPid` match the heartbeat, old ids recorded);
- `new-url` (fresh tokenized URL from logs is reachable);
- `phase2-marker` (`phase: 2`, `note: "E2E_TWO_PHASE_OK"`, `pid === new hostPid`);
- `resume-registry` (entry for the session is `resumed` with the new hostPid/bootId);
- `ui-phase2` (new URL shows `PHASE2_COMPLETE`, or Phase 2 continuation text while the marker already confirmed).

Optional evidence: `resume-log` (`resume.delivered` in `plugin.log`), `session-log` (persisted zstd session log contains the continuation message; recorded as `skip` if not verifiable).

## Safety and cleanup

- Every `dsh` invocation runs with `DSH_HOME=<temp>/home`; the real Desktop profile and `~/.dsh` sessions/config are never modified. Only `.credentials.yaml` and `.env` are copied into the temp home.
- Approval/permission prompts are detected and recorded (`approvalButtons`), never clicked or bypassed; the run fails with a clear message if one appears.
- Cleanup stops only: the spawned launcher pid tree, the supervisor pid from `<temp>/auto-restart/supervisor.lock` (verified by command line containing the temp home), and host pids from the temp heartbeat/request whose command line contains `--profile e2e`. Other DeepSeek Harness processes (including the user's Desktop/session host) are never killed.
- With `E2E_KEEP=1` the temp directory is kept and its path printed; otherwise it is removed after artifacts are copied to the evidence directory.

## Troubleshooting

- **No `dsh web: <url>` line**: inspect `evidence.logs.hostErrInitialTail` / `host-err.redacted.log` in the evidence dir. If the profile failed to init, re-run with `--preflight` for a shorter loop.
- **`heartbeat-initial` fails**: the plugin failed to load in the isolated host; check `evidence.logs.initialDiagnostics` (host-err / plugin.log tail) and `--dump-config` output recorded in the step evidence.
- **Model not replying**: ensure credentials were copied (`credentials-*` steps) and the isolated profile can reach the model; check `drive-ready.log` / `ready-result.json`.
- **Approval prompt**: `ui-phase1` fails with the button labels; the driver does not click them. Adjust the isolated profile/tool policy if the plugin tool needs approval.
- If a previous run left a temp dir, it is printed with `E2E_KEEP=1`; otherwise pass `--evidence-dir` to keep artifacts somewhere permanent.
