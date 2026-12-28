# Logging, Redaction & Retrospective

The plugin writes structured JSONL logs under `~/.dsh/auto-restart/`:

- `plugin.log` — host process events (requests, resume, command registrations, external API, supervisor reuse).
- `supervisor.log` — supervisor process events (decisions, kill/launch/ready, window restore, poll waits).
- `host-err.log` — raw DSH host stderr (may include transient restart-race errors).

## Improvements

1. **Noise reduced**: repeated `supervisor.reuse` rows with the same pid are no longer logged (heartbeat.json already records liveness).
2. **Level & category**: every new JSONL row carries `level` (info|debug|warn|error|transient) and `category` (supervisor|window|resume|request|command|external_api|api|config|decision|other). Restart-race connection errors (ECONNRESET/ECONNREFUSED/auth failed) are classified as `transient`, not fatal.
3. **Redaction**: `src/shared/logging.mjs` redacts Windows paths, URL tokens, `dsh-auth-*` cookies, emails, prefixed API keys, and sensitive object keys from all log rows and report samples. Resume registry keeps the original `continuePrompt` for post-restart delivery, so do not share `resume-registry.json` externally.
4. **Report**: `node scripts/log-report.mjs [days] [--json] [--home <dir>]` summarizes restart counts, window restore success/failure by reason & hour, resume failures, transient errors, and redacted sample errors.

## 7-day retrospective (2026-12-28)

- Window restore success **68.1%** (47 success / 22 failure).
- Failure reasons: `NOT_FOCUSED` 18, `WINDOW_NOT_FOUND` 2, `OUT_OF_SCREEN` 2; spread across 12 hourly buckets (mostly 18h–00h and 15h).
- Restart decisions 37, ready 37, resume.delivered 34, resume.failed 0.
- Interpretation: supervisor restores window geometry reliably (`placementOk` true on almost all failures), but foreground focus after the 15s settle remains flaky. Next optimization: focus retry with a delayed Alt-key unlock and/or verify foreground PID before declaring `focusOk:false`.
