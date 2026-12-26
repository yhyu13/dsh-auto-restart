---
name: dsh-external-driver
description: Drive DeepSeek Harness restart, prompt injection, and post-restart resume from an external coding agent over the authenticated local Web API.
---

# DSH External Driver

Use when another coding agent must trigger a DSH restart, inject a prompt into a DSH session, or run an RSI self-iteration loop.

## Discover the URL

Read the newest `dsh web: http://127.0.0.1:<port>/?token=<token>` line from `~/.dsh/auto-restart/host-out.log`. Treat the full URL (including token) as a secret.

## Calls

- Auth: `GET` the newest `dsh web: ...?token=` URL once to get the `dsh-auth` cookie (appending `?token=` to API paths does not work). Helper: `node scripts/external-driver.mjs <status|restart|prompt|cancel> ...`.
- `GET <base>/dsh-auto-restart/status` — active/pending restart, auto-resume registrations, human-input guard.
- `POST <base>/dsh-auto-restart/restart` — JSON `{ reason, sessionId, continuePrompt }`; manual restart with 5s cancel grace and idle/human/draft safety guards.
- `POST <base>/dsh-auto-restart/cancel` — JSON `{ requestId? }`.
- `POST <base>/dsh-auto-restart/prompt` — JSON `{ sessionId, prompt, requestId }`; sends a prompt to that DSH session via `sessionController.prompt`.

Full contract: `docs/EXTERNAL-API.md` in the `dsh-auto-restart` plugin repo.
