// Redaction and structured classification for dsh-auto-restart log events.
// Only the persisted log stream is redacted; resume-registry prompt text stays intact
// because post-restart resume needs the original instruction.

const SENSITIVE_KEY = /(token|auth|cookie|secret|password|apikey|api_key|authorization|credential)/i
const REDACTED = '<redacted>'

/** Redact paths, URL tokens, emails and API-key-like literals from free text. */
export function redactText(value, depth = 0) {
  if (value === null || value === undefined) return value
  if (depth > 8) return '[truncated]'
  if (typeof value === 'string') {
    return value
      .replace(/(https?:\/\/[^\s?"']*?[?&]token=)[^\s&"']+/gi, '$1' + REDACTED)
      .replace(/\b(dsh-auth-[A-Za-z0-9_\-]+)\b/g, REDACTED)
      .replace(/\b[A-Za-z]:[\\/][^\s"']+/g, REDACTED)
      .replace(/\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g, REDACTED)
      .replace(/\b(sk-[A-Za-z0-9_\-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16})\b/g, REDACTED)
  }
  if (Array.isArray(value)) return value.map((item) => redactText(item, depth + 1))
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) ? REDACTED : redactText(item, depth + 1)
    }
    return out
  }
  return value
}

const CATEGORY_RULES = [
  [/^supervisor\./, 'supervisor'],
  [/^window\./, 'window'],
  [/^resume\./, 'resume'],
  [/^request\./, 'request'],
  [/^command\./, 'command'],
  [/^external_api\./, 'external_api'],
  [/^status_route|^human_busy_route/, 'api'],
  [/^config\./, 'config'],
  [/^heartbeat\./, 'heartbeat'],
  [/^tools\./, 'tools'],
  [/^tick\./, 'decision'],
  [/^decision$|^poll$/, 'decision'],
  [/^failed$/, 'error'],
]

/** Classify one log event into level + category without mutating its payload. */
export function classifyEvent(event = {}) {
  const name = typeof event.event === 'string' ? event.event : 'unknown'
  let category = 'other'
  for (const [pattern, value] of CATEGORY_RULES) {
    if (pattern.test(name)) { category = value; break }
  }
  const transient = /ECONNRESET|ECONNREFUSED|Desktop Host authentication failed|dsh desktop host exited/i.test(String(event.error || ''))
  let level = 'info'
  if (/failed|error|rejected|fatal|unhandled/i.test(name) || event.ok === false || event.error) {
    level = transient ? 'transient' : 'error'
    if (name === 'window.focus' || name === 'window.restore' || name === 'resume.failed') level = 'warn'
  }
  if (name === 'supervisor.reuse') level = 'debug'
  return { level, category, transient }
}

/** Normalize and redact an event before appending to JSONL. */
export function normalizeLogEvent(event = {}) {
  const { level, category, transient } = classifyEvent(event)
  const normalized = redactText(event)
  return { ...normalized, level, category, ...(transient ? { transient: true } : {}) }
}
