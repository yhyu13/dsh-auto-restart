#!/usr/bin/env python3
"""Playwright UI driver for the dsh-auto-restart isolated DSH end-to-end test.

Subcommands
  phase1  Open the tokenized DSH web URL in Chromium, dismiss the informational
          first-run preview notice, send the phase 1 instruction, wait until the
          dsh_restart tool call is visible (or the restart request file appears,
          or an approval prompt is shown) and save screenshots.
  phase2  Open the (possibly new) tokenized URL after the restart with the saved
          browser storage state, open the resumed session if needed, wait for
          PHASE2_COMPLETE and screenshot the result.
  ready   Preflight only: send a one-word READY prompt and wait for the reply.

The driver never clicks approval / permission dialogs. It only records that
they appeared. Tokens in printed output and results are redacted.
"""
import argparse
import json
import os
import re
import struct
import sys
import time

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

from playwright.sync_api import sync_playwright, Error as PlaywrightError

VIEWPORT = {"width": 1440, "height": 1080}
READY_PROMPT = "Reply with exactly the word READY and nothing else."


def redact(text):
    if text is None:
        return ""
    s = str(text)
    s = re.sub(r"token=[A-Za-z0-9._~%+/-]+", "token=[REDACTED]", s)
    s = re.sub(r"(Authorization\s*[:=]\s*Bearer\s+)[A-Za-z0-9._~+/-]+", r"\1[REDACTED]", s, flags=re.I)
    return s


def redact_obj(value):
    if isinstance(value, str):
        return redact(value)
    if isinstance(value, list):
        return [redact_obj(v) for v in value]
    if isinstance(value, dict):
        return {k: ("[REDACTED]" if k.lower() in ("token", "authorization") else redact_obj(v)) for k, v in value.items()}
    return value


def png_size(path):
    try:
        with open(path, "rb") as fh:
            head = fh.read(24)
        if head[:8] == b"\x89PNG\r\n\x1a\n":
            w, h = struct.unpack(">II", head[16:24])
            return int(w), int(h)
    except Exception:
        pass
    return None, None


def shot_info(name, path):
    entry = {"name": name, "path": path, "exists": os.path.exists(path)}
    if os.path.exists(path):
        entry["bytes"] = os.path.getsize(path)
        w, h = png_size(path)
        entry["width"] = w
        entry["height"] = h
    return entry


def save_shot(page, shots_dir, name):
    os.makedirs(shots_dir, exist_ok=True)
    path = os.path.join(shots_dir, name)
    try:
        page.screenshot(path=path, full_page=False)
    except Exception as exc:
        return {"name": name, "path": path, "exists": False, "error": redact(str(exc))[:200]}
    return shot_info(name, path)


def write_result(path, payload):
    if not path:
        return
    payload = redact_obj(payload)
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    os.replace(tmp, path)


def read_url(args):
    url = ""
    if getattr(args, "url_file", None):
        with open(args.url_file, "r", encoding="utf-8") as fh:
            url = fh.read().strip()
    if not url and getattr(args, "url", None):
        url = args.url.strip()
    if not url or not re.match(r"^https?://", url):
        raise ValueError("missing or invalid --url / --url-file")
    return url


def body_text(page):
    """Return visible body text or None when the page is gone/navigating."""
    try:
        return page.locator("body").inner_text(timeout=2500)
    except Exception:
        return None


def norm_ws(text):
    return re.sub(r"\s+", " ", text or "").strip()


def dismiss_preview_notice(page):
    """Click the informational first-run preview notice button only.

    Never clicks approval, permission, or consent buttons for tool calls.
    """
    clicked = []
    for _ in range(3):
        text = body_text(page)
        if text is None:
            break
        low = text.lower()
        is_notice = ("预览版说明" in text) or ("preview notice" in low) or ("preview" in low and "continue" in low)
        if not is_notice:
            break
        did = None
        for label in ("继续", "Continue", "知道了", "Got it"):
            try:
                btn = page.get_by_role("button", name=label, exact=True)
                if btn.count() > 0 and btn.first.is_visible():
                    btn.first.click(timeout=4000)
                    did = label
                    break
            except Exception:
                continue
        if not did:
            break
        clicked.append(did)
        page.wait_for_timeout(500)
    return clicked


def find_composer(page):
    """Return (index, bounding_box, kind) for the largest visible contenteditable composer."""
    candidates = []
    loc = page.locator('[contenteditable="true"]')
    try:
        count = loc.count()
    except Exception:
        count = 0
    for i in range(count):
        el = loc.nth(i)
        try:
            if not el.is_visible():
                continue
            box = el.bounding_box()
            if box and box["width"] >= 200 and box["height"] >= 20:
                candidates.append((box["width"] * box["height"], i, box, "contenteditable"))
        except Exception:
            continue
    if not candidates:
        ta = page.locator("textarea")
        try:
            for i in range(ta.count()):
                el = ta.nth(i)
                if el.is_visible():
                    box = el.bounding_box()
                    if box and box["width"] >= 200 and box["height"] >= 20:
                        candidates.append((box["width"] * box["height"], i, box, "textarea"))
        except Exception:
            pass
    if not candidates:
        return None
    candidates.sort(key=lambda row: row[0], reverse=True)
    _, index, box, kind = candidates[0]
    return {"index": index, "box": box, "kind": kind}


def composer_locator(page, composer):
    sel = '[contenteditable="true"]' if composer["kind"] == "contenteditable" else "textarea"
    return page.locator(sel).nth(composer["index"])


def try_click_send_button(page, composer_box):
    for sel in ('button[aria-label*="发送"]', 'button[aria-label*="Send"]', 'button[aria-label*="send"]', 'button[type="submit"]'):
        try:
            loc = page.locator(sel)
            for i in range(loc.count()):
                el = loc.nth(i)
                try:
                    if el.is_visible():
                        el.click(timeout=3000)
                        return "button:" + sel
                except Exception:
                    continue
        except Exception:
            continue
    # Geometric fallback: the right-most visible button inside/near the composer box.
    best = None
    try:
        btns = page.locator("button")
        for i in range(btns.count()):
            el = btns.nth(i)
            try:
                if not el.is_visible():
                    continue
                b = el.bounding_box()
                if not b or not composer_box:
                    continue
                cx = b["x"] + b["width"] / 2.0
                cy = b["y"] + b["height"] / 2.0
                inside_x = composer_box["x"] - 20 <= cx <= composer_box["x"] + composer_box["width"] + 110
                inside_y = composer_box["y"] - 20 <= cy <= composer_box["y"] + composer_box["height"] + 30
                if inside_x and inside_y and (best is None or cx > best[1]):
                    best = (i, cx)
            except Exception:
                continue
        if best is not None:
            btns.nth(best[0]).click(timeout=3000)
            return "geometry-button"
    except Exception:
        pass
    return None


def send_message(page, composer, text):
    """Fill and submit the composer. Returns dict with sent/method/composerCleared."""
    loc = composer_locator(page, composer)
    info = {"sent": False, "method": None, "composerCleared": False, "error": None}
    try:
        loc.click(timeout=8000)
        page.wait_for_timeout(150)
        try:
            loc.fill(text)
        except Exception:
            page.keyboard.insert_text(text)
        page.wait_for_timeout(250)
    except Exception as exc:
        info["error"] = "fill failed: " + redact(str(exc))[:200]
        return info
    try:
        page.keyboard.press("Enter")
        info["method"] = "Enter"
    except Exception as exc:
        info["error"] = "enter failed: " + redact(str(exc))[:160]
    page.wait_for_timeout(600)
    head = text[:40]
    try:
        remaining = loc.inner_text(timeout=1500)
    except Exception:
        remaining = ""
    cleared = head not in remaining
    if not cleared:
        clicked = try_click_send_button(page, composer.get("box"))
        if clicked:
            page.wait_for_timeout(600)
            try:
                remaining = loc.inner_text(timeout=1500)
            except Exception:
                remaining = ""
            cleared = head not in remaining
            info["method"] = info["method"] + "+" + clicked
        else:
            info["method"] = (info["method"] or "") + "+no-send-button"
    info["composerCleared"] = bool(cleared)
    info["sent"] = bool(cleared)
    return info


APPROVAL_RE = re.compile(
    r"^(允许|拒绝|批准|同意|总是允许|始终允许|允许一次|approve|allow|deny|reject|always allow|approve once)$",
    re.I,
)


def detect_approval(page):
    """Detect approval/permission prompts without clicking them."""
    labels = []
    try:
        btns = page.locator('button, [role="button"]')
        for i in range(btns.count()):
            b = btns.nth(i)
            try:
                if not b.is_visible():
                    continue
                txt = ((b.inner_text() or "") + " " + (b.get_attribute("aria-label") or "")).strip()
                first = txt.split("\n")[0].strip()
                if first and APPROVAL_RE.match(first):
                    labels.append(first[:60])
            except Exception:
                continue
    except Exception:
        pass
    return sorted(set(labels))


def sidebar_sessions(page):
    rows = []
    try:
        items = page.locator('[data-row-key^="session:"]')
        for i in range(items.count()):
            el = items.nth(i)
            try:
                rows.append({
                    "key": el.get_attribute("data-row-key"),
                    "text": (el.inner_text() or "").strip()[:120],
                    "selected": el.get_attribute("aria-selected"),
                })
            except Exception:
                continue
    except Exception:
        pass
    return rows


def activate_session(page, session_id, hint):
    """Open the target session from the sidebar. Returns activation descriptor."""
    try:
        if session_id:
            sel = '[data-row-key="session:' + session_id + '"]'
            loc = page.locator(sel)
            if loc.count() > 0:
                loc.first.click(timeout=5000)
                page.wait_for_timeout(1200)
                return {"method": "data-row-key", "sessionId": session_id, "rows": sidebar_sessions(page)}
    except Exception as exc:
        return {"method": "data-row-key-error", "error": redact(str(exc))[:200], "rows": sidebar_sessions(page)}
    rows = sidebar_sessions(page)
    try:
        if hint:
            items = page.locator('[data-row-key^="session:"]')
            for i in range(items.count()):
                el = items.nth(i)
                if hint.lower() in (el.inner_text() or "").lower():
                    el.click(timeout=5000)
                    page.wait_for_timeout(1200)
                    return {"method": "hint", "hint": hint, "rows": sidebar_sessions(page)}
        if rows:
            items = page.locator('[data-row-key^="session:"]')
            items.nth(len(rows) - 1).click(timeout=5000)
            page.wait_for_timeout(1200)
            return {"method": "last-session-row", "rows": sidebar_sessions(page)}
    except Exception as exc:
        return {"method": "fallback-error", "error": redact(str(exc))[:200], "rows": rows}
    return {"method": "none", "rows": rows}


def read_watch_file(path):
    if not path or not os.path.exists(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = fh.read()
        try:
            data = json.loads(raw)
            return {"exists": True, "status": data.get("status"), "id": data.get("id")}
        except Exception:
            return {"exists": True, "parsed": False}
    except Exception:
        return {"exists": True, "parsed": False}


def open_page(browser, url, storage_in=None):
    kwargs = {"viewport": VIEWPORT, "ignore_https_errors": True}
    if storage_in and os.path.exists(storage_in):
        kwargs["storage_state"] = storage_in
    context = browser.new_context(**kwargs)
    page = context.new_page()
    page.goto(url, wait_until="domcontentloaded", timeout=60000)
    page.wait_for_selector('[contenteditable="true"], textarea', timeout=60000)
    page.wait_for_timeout(1200)
    return context, page


def cmd_phase1(args):
    result = {
        "command": "phase1",
        "ok": False,
        "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "shots": [],
        "approvalButtons": [],
        "approvalSeen": False,
        "toolSeen": False,
        "watchFileSeen": False,
    }
    shots_dir = args.shots_dir
    with open(args.prompt_file, "r", encoding="utf-8") as fh:
        prompt = fh.read()
    try:
        url = read_url(args)
    except Exception as exc:
        result["error"] = str(exc)
        write_result(args.result, result)
        return 2
    result["urlRedacted"] = redact(url)
    with open(args.prompt_file, "r", encoding="utf-8") as fh:
        prompt = fh.read()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=not args.headed)
        try:
            context, page = open_page(browser, url, args.storage_in)
            result["modalsDismissed"] = dismiss_preview_notice(page)
            page.wait_for_timeout(400)
            result["sessionIdBefore"] = None
            result["shots"].append(save_shot(page, shots_dir, "01-start.png"))
            composer = find_composer(page)
            if not composer:
                result["error"] = "composer not found ([contenteditable=true] / textarea)"
                result["shots"].append(save_shot(page, shots_dir, "01-start-no-composer.png"))
                write_result(args.result, result)
                return 2
            result["composer"] = {"kind": composer["kind"], "width": round(composer["box"]["width"]), "height": round(composer["box"]["height"])}
            send = send_message(page, composer, prompt)
            result["send"] = send
            if not send.get("sent"):
                result["error"] = "failed to submit phase 1 prompt: " + str(send.get("error"))
                result["textTail"] = redact((body_text(page) or "")[-1500:])
                result["shots"].append(save_shot(page, shots_dir, "01-send-failed.png"))
                write_result(args.result, result)
                return 2
            result["ok"] = True
            sent_at = time.time()
            result["sentAt"] = sent_at
            watch_seen_at = None
            last_text = ""
            page_closed = False
            tool_timeout = args.timeout
            while time.time() - sent_at < tool_timeout:
                page.wait_for_timeout(400)
                watch = read_watch_file(args.watch_file)
                if watch and not result["watchFileSeen"]:
                    result["watchFileSeen"] = True
                    result["watchFile"] = watch
                    watch_seen_at = time.time()
                if watch_seen_at is not None and time.time() - watch_seen_at >= 1.2:
                    # Give the UI time to render the tool card; one more read happened at the top.
                    pass
                text = body_text(page)
                if text is None:
                    page_closed = True
                    break
                last_text = text
                if "预览版说明" in text:
                    labels = dismiss_preview_notice(page)
                    if labels:
                        result["modalsDismissed"] = result.get("modalsDismissed", []) + labels
                        text = body_text(page) or last_text
                        last_text = text
                residual = norm_ws(text).replace(norm_ws(prompt), "")
                if "dsh_restart" in residual or "continuePrompt" in residual or "e2e two-phase" in residual:
                    result["toolSeen"] = True
                labels = detect_approval(page)
                if labels:
                    result["approvalSeen"] = True
                    result["approvalButtons"] = labels
                result["residualTail"] = redact(residual[-1200:])
                if result["approvalSeen"]:
                    break
                if watch_seen_at is not None and time.time() - watch_seen_at >= 0.8:
                    break
                if not args.watch_file and result["toolSeen"]:
                    break
            result["pageClosed"] = page_closed
            result["elapsedMs"] = int((time.time() - sent_at) * 1000)
            page.wait_for_timeout(500)
            result["shots"].append(save_shot(page, shots_dir, "02-phase1.png"))
            result["sidebarSessions"] = sidebar_sessions(page)
            result["textTail"] = redact(last_text[-2000:])
            if args.storage_out:
                try:
                    context.storage_state(path=args.storage_out)
                    result["storageOut"] = args.storage_out
                except Exception as exc:
                    result["storageError"] = redact(str(exc))[:200]
        except Exception as exc:
            result["error"] = redact(str(exc))[:500]
            result["ok"] = False
            try:
                result["shots"].append(save_shot(page, shots_dir, "02-phase1-error.png"))
            except Exception:
                pass
        finally:
            try:
                browser.close()
            except Exception:
                pass
    result["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    write_result(args.result, result)
    ok = result.get("ok") and (result.get("toolSeen") or result.get("watchFileSeen") or result.get("approvalSeen"))
    return 0 if ok else 1


def cmd_phase2(args):
    result = {
        "command": "phase2",
        "ok": False,
        "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "expect": args.expect,
        "expectSeen": False,
        "continuationSeen": False,
        "shots": [],
    }
    try:
        url = read_url(args)
    except Exception as exc:
        result["error"] = str(exc)
        write_result(args.result, result)
        return 2
    result["urlRedacted"] = redact(url)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=not args.headed)
        context = None
        try:
            context, page = open_page(browser, url, args.storage_in)
            result["modalsDismissed"] = dismiss_preview_notice(page)
            result["sidebarSessionsInitial"] = sidebar_sessions(page)
            started = time.time()
            activation = None
            last_text = ""
            while time.time() - started < args.timeout:
                page.wait_for_timeout(600)
                text = body_text(page)
                if text is None:
                    continue
                last_text = text
                if "预览版说明" in text:
                    labels = dismiss_preview_notice(page)
                    if labels:
                        result["modalsDismissed"] = result.get("modalsDismissed", []) + labels
                        text = body_text(page) or last_text
                        last_text = text
                if args.expect and args.expect in text:
                    result["expectSeen"] = True
                    break
                if not args.expect:
                    break
                elapsed = time.time() - started
                if activation is None and elapsed >= 5.0:
                    activation = activate_session(page, args.session_id, args.session_hint)
                    result["sessionActivation"] = activation
                if elapsed >= args.activation_retry_delay and activation is not None and not result.get("activationRetry"):
                    result["activationRetry"] = True
                    # Page may still be loading the session; wait another cycle if needed.
            if args.expect and not result["expectSeen"] and activation is None:
                activation = activate_session(page, args.session_id, args.session_hint)
                result["sessionActivation"] = activation
                for _ in range(20):
                    page.wait_for_timeout(500)
                    text = body_text(page)
                    if text is None:
                        continue
                    last_text = text
                    if args.expect in text:
                        result["expectSeen"] = True
                        break
            result["elapsedMs"] = int((time.time() - started) * 1000)
            text = body_text(page) or last_text
            result["continuationSeen"] = bool(
                (args.expect and args.expect in text)
                or "Phase 2" in text
                or "E2E_TWO_PHASE_OK" in text
                or "e2e_phase_mark" in text
            )
            result["shots"].append(save_shot(page, args.shots_dir, "03-phase2.png"))
            result["sidebarSessions"] = sidebar_sessions(page)
            result["textTail"] = redact(text[-2500:])
            if args.storage_out:
                try:
                    context.storage_state(path=args.storage_out)
                except Exception as exc:
                    result["storageError"] = redact(str(exc))[:200]
            result["ok"] = bool(result["expectSeen"] or (args.accept_continuation and result["continuationSeen"]))
        except Exception as exc:
            result["error"] = redact(str(exc))[:500]
            try:
                result["shots"].append(save_shot(page, args.shots_dir, "03-phase2-error.png"))
            except Exception:
                pass
        finally:
            try:
                if context:
                    context.close()
            except Exception:
                pass
            try:
                browser.close()
            except Exception:
                pass
    result["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    write_result(args.result, result)
    return 0 if result.get("ok") else 1


def cmd_ready(args):
    result = {
        "command": "ready",
        "ok": False,
        "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "prompt": READY_PROMPT,
        "readySeen": False,
        "shots": [],
    }
    try:
        url = read_url(args)
    except Exception as exc:
        result["error"] = str(exc)
        write_result(args.result, result)
        return 2
    result["urlRedacted"] = redact(url)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=not args.headed)
        try:
            context, page = open_page(browser, url, args.storage_in)
            result["modalsDismissed"] = dismiss_preview_notice(page)
            page.wait_for_timeout(400)
            composer = find_composer(page)
            if not composer:
                result["error"] = "composer not found"
                result["shots"].append(save_shot(page, args.shots_dir, "00-preflight-error.png"))
                write_result(args.result, result)
                return 2
            send = send_message(page, composer, READY_PROMPT)
            result["send"] = send
            if not send.get("sent"):
                result["error"] = "failed to submit READY prompt"
                result["shots"].append(save_shot(page, args.shots_dir, "00-preflight-error.png"))
                write_result(args.result, result)
                return 2
            result["ok"] = True
            started = time.time()
            last_text = ""
            while time.time() - started < args.timeout:
                page.wait_for_timeout(500)
                text = body_text(page)
                if text is None:
                    continue
                last_text = text
                if "预览版说明" in text:
                    dismiss_preview_notice(page)
                    text = body_text(page) or last_text
                    last_text = text
                residual = norm_ws(text).replace(norm_ws(READY_PROMPT), "")
                if "READY" in residual:
                    result["readySeen"] = True
                    break
            result["elapsedMs"] = int((time.time() - started) * 1000)
            result["shots"].append(save_shot(page, args.shots_dir, "00-preflight-ready.png"))
            result["textTail"] = redact(last_text[-1500:])
            result["sidebarSessions"] = sidebar_sessions(page)
            if args.storage_out:
                try:
                    context.storage_state(path=args.storage_out)
                except Exception as exc:
                    result["storageError"] = redact(str(exc))[:200]
        except Exception as exc:
            result["error"] = redact(str(exc))[:500]
            result["ok"] = False
            try:
                result["shots"].append(save_shot(page, args.shots_dir, "00-preflight-error.png"))
            except Exception:
                pass
        finally:
            try:
                browser.close()
            except Exception:
                pass
    result["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    write_result(args.result, result)
    return 0 if result.get("readySeen") else 1


def build_parser():
    parser = argparse.ArgumentParser(description="Playwright UI driver for dsh-auto-restart E2E")
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common(p):
        p.add_argument("--url", default=None)
        p.add_argument("--url-file", default=None)
        p.add_argument("--shots-dir", required=True)
        p.add_argument("--result", required=True)
        p.add_argument("--storage-in", default=None)
        p.add_argument("--storage-out", default=None)
        p.add_argument("--headed", action="store_true")

    p1 = sub.add_parser("phase1")
    add_common(p1)
    p1.add_argument("--prompt-file", required=True)
    p1.add_argument("--watch-file", default=None)
    p1.add_argument("--timeout", type=float, default=150.0)
    p1.set_defaults(func=cmd_phase1)

    p2 = sub.add_parser("phase2")
    add_common(p2)
    p2.add_argument("--expect", default="PHASE2_COMPLETE")
    p2.add_argument("--session-id", default=None)
    p2.add_argument("--session-hint", default=None)
    p2.add_argument("--accept-continuation", action="store_true")
    p2.add_argument("--timeout", type=float, default=120.0)
    p2.add_argument("--activation-retry-delay", type=float, default=8.0)
    p2.set_defaults(func=cmd_phase2)

    pr = sub.add_parser("ready")
    add_common(pr)
    pr.add_argument("--timeout", type=float, default=90.0)
    pr.set_defaults(func=cmd_ready)
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except SystemExit:
        raise
    except Exception as exc:
        payload = {"command": args.command, "ok": False, "fatal": redact(str(exc))[:800]}
        try:
            write_result(args.result, payload)
        except Exception:
            pass
        print("DRIVE_UI_FATAL " + redact(str(exc))[:300], file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
