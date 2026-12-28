import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { redactText, classifyEvent, normalizeLogEvent } from '../src/shared/logging.mjs'
import { buildReport } from '../scripts/log-report.mjs'

test('redactText strips paths, tokens, emails, secrets and sensitive keys', () => {
  const text = 'GET http://127.0.0.1:54079/?token=abc123def456 C:\\Users\\yuhang\\secret.txt user@example.com sk-abcdefghijklmnop dsh-auth-xyz123'
  const out = redactText(text)
  assert.equal(out.includes('abc123def456'), false)
  assert.equal(out.includes('C:\\Users\\yuhang\\secret.txt'), false)
  assert.equal(out.includes('user@example.com'), false)
  assert.equal(out.includes('sk-abcdefghijklmnop'), false)
  assert.equal(out.includes('dsh-auth-xyz123'), false)
  assert.deepEqual(redactText({ token: 'abc', nested: { apiKey: 'xyz', ok: true } }), { token: '<redacted>', nested: { apiKey: '<redacted>', ok: true } })
})

test('classifyEvent assigns level and category including transient connection failures', () => {
  assert.deepEqual(classifyEvent({ event: 'supervisor.reuse' }), { level: 'debug', category: 'supervisor', transient: false })
  assert.deepEqual(classifyEvent({ event: 'window.focus', ok: false, error: 'NOT_FOCUSED' }), { level: 'warn', category: 'window', transient: false })
  assert.deepEqual(classifyEvent({ event: 'failed', error: 'ECONNRESET' }), { level: 'transient', category: 'error', transient: true })
  assert.equal(classifyEvent({ event: 'request.created' }).category, 'request')
  assert.equal(classifyEvent({ event: 'external_api.restart' }).category, 'external_api')
})

test('normalizeLogEvent adds level/category and redacts payload fields', () => {
  const out = normalizeLogEvent({ event: 'external_api.prompt_error', error: 'C:\\Users\\yuhang\\foo.txt', requestId: 'r1' })
  assert.equal(out.level, 'error')
  assert.equal(out.category, 'external_api')
  assert.equal(out.error, '<redacted>')
  assert.equal(out.requestId, 'r1')
})

test('buildReport summarizes window failures by reason and hour from real JSONL files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-log-report-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const now = new Date('2026-12-28T16:00:00+08:00').getTime()
  const lines = [
    { ts: now - 1000, event: 'request.created', mode: 'direct', reason: 'C:\\Users\\yuhang\\secret' },
    { ts: now - 900, event: 'resume.delivered' },
  ]
  fs.writeFileSync(path.join(dir, 'plugin.log'), lines.map((x) => JSON.stringify(x)).join('\n') + '\n')
  const sup = [
    { ts: now - 800, event: 'decision', decision: 'restart' },
    { ts: now - 700, event: 'ready' },
    { ts: now - 600, event: 'window.focus', ok: true, method: 'AttachThreadInput+SetForegroundWindow' },
    { ts: now - 500, event: 'window.focus', ok: false, error: 'NOT_FOCUSED' },
    { ts: now - 400, event: 'window.restore', ok: false, error: 'NOT_FOCUSED' },
    { ts: now - 300, event: 'window.restore', ok: false, error: 'OUT_OF_SCREEN' },
  ]
  fs.writeFileSync(path.join(dir, 'supervisor.log'), sup.map((x) => JSON.stringify(x)).join('\n') + '\n')
  fs.writeFileSync(path.join(dir, 'host-err.log'), '[TypeError: fetch failed]\n')
  const report = buildReport({ homeDir: dir, days: 7, now })
  assert.equal(report.totals.decisions, 1)
  assert.equal(report.totals.ready, 1)
  assert.equal(report.totals.resumeDelivered, 1)
  assert.equal(report.totals.windowSuccess, 1)
  assert.equal(report.totals.windowFailure, 3)
  assert.equal(report.totals.hostErrLines, 1)
  assert.equal(report.windowSuccessRate, 25)
  assert.deepEqual(report.windowFailureReasons, { NOT_FOCUSED: 2, OUT_OF_SCREEN: 1 })
  assert.equal(Object.keys(report.windowFailureByHour).length, 1)
  assert.ok(report.sampleErrors.length > 0, 'report has error samples')
  assert.equal(JSON.stringify(report.sampleErrors).includes('C:\\\\Users\\\\yuhang\\\\secret'), false, 'report samples must be redacted')
  // Negative check: empty directory windowSuccessRate is null, not 0
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-log-empty-'))
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }))
  assert.equal(buildReport({ homeDir: empty, days: 7, now }).windowSuccessRate, null)
})
