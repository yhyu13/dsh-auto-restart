import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPaths } from '../src/shared/paths.mjs'
import { readJson } from '../src/shared/fs-store.mjs'
import {
  normalizeRegistry,
  normalizeEntry,
  loadRegistry,
  registerResume,
  attachUnboundEntries,
  cancelRequestEntries,
  claimEntriesForBoot,
  markResumed,
  markFailed,
  bumpAttempt,
  summarizeRegistry,
  trimRegistry,
} from '../src/plugin/registry.mjs'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-registry-'))
}

async function expectCode(fn, code) {
  await assert.rejects(fn, (error) => {
    assert.equal(error.code, code)
    return true
  })
}

test('normalizeRegistry: tolerant to bad input, dedupes ids, fills defaults', () => {
  assert.deepEqual(normalizeRegistry(null), { version: 1, entries: [] })
  assert.deepEqual(normalizeRegistry({ entries: 'nope' }), { version: 1, entries: [] })
  const normalized = normalizeRegistry({
    entries: [
      { id: 'a', sessionId: 's1', status: 'weird' },
      { id: '', sessionId: 's2' },
      { id: 'a', sessionId: 'dup' },
      null,
      { id: 'b', sessionId: 's3', status: 'resumed', attempts: 2, requestId: 'req-1' },
    ],
  })
  assert.equal(normalized.version, 1)
  assert.deepEqual(normalized.entries.map((e) => e.id), ['a', 'b'])
  assert.equal(normalized.entries[0].status, 'pending')
  assert.equal(normalized.entries[0].requestId, null)
  assert.equal(normalized.entries[0].attempts, 0)
  assert.equal(normalized.entries[0].resumedAt, null)
  assert.equal(normalized.entries[1].status, 'resumed')
  assert.equal(normalized.entries[1].requestId, 'req-1')
  assert.equal(normalizeEntry({ id: 'x', sessionId: 's', attempts: -3 }).attempts, 0)
})

test('registerResume: creates, updates same session+request, separates by requestId/session, validates', async () => {
  const home = tempHome()
  try {
    const first = await registerResume(home, {
      sessionId: 'session-a', continuePrompt: 'prompt one', cwd: 'C:/repo', createdBy: 'session-a', requestId: null,
    })
    assert.match(first.id, /^res-/)
    assert.equal(first.status, 'pending')
    assert.equal(first.requestId, null)
    assert.equal(first.attempts, 0)
    assert.equal(first.continuePrompt, 'prompt one')

    const updated = await registerResume(home, {
      sessionId: 'session-a', continuePrompt: 'prompt two', requestId: null,
    })
    assert.equal(updated.id, first.id)
    let reg = loadRegistry(home)
    assert.equal(reg.entries.length, 1)
    assert.equal(reg.entries[0].continuePrompt, 'prompt two')

    const bound = await registerResume(home, {
      sessionId: 'session-a', continuePrompt: 'prompt three', requestId: 'req-1',
    })
    assert.notEqual(bound.id, first.id)
    assert.equal(bound.requestId, 'req-1')
    reg = loadRegistry(home)
    assert.equal(reg.entries.length, 2)

    const otherSession = await registerResume(home, {
      sessionId: 'session-b', continuePrompt: 'prompt four', requestId: null,
    })
    assert.notEqual(otherSession.id, first.id)
    reg = loadRegistry(home)
    assert.equal(reg.entries.length, 3)

    await expectCode(() => registerResume(home, { sessionId: 's', continuePrompt: '   ' }), 'INVALID_PROMPT')
    await expectCode(() => registerResume(home, { sessionId: 's', continuePrompt: '123456', maxPromptChars: 5 }), 'PROMPT_TOO_LONG')
    await expectCode(() => registerResume(home, { sessionId: '', continuePrompt: 'x' }), 'INVALID_SESSION')
    await expectCode(() => registerResume(home, { sessionId: 's', continuePrompt: 'x', requestId: '' }), 'INVALID_REQUEST_ID')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('attachUnboundEntries: binds only own pending entries with requestId null (createdBy scope)', async () => {
  const home = tempHome()
  try {
    await registerResume(home, { sessionId: 's1', continuePrompt: 'p1', requestId: null, createdBy: 'caller-a' })
    await registerResume(home, { sessionId: 's2', continuePrompt: 'p2', requestId: 'req-old', createdBy: 'caller-a' })
    const cancelled = await registerResume(home, { sessionId: 's3', continuePrompt: 'p3', requestId: null, createdBy: 'caller-a' })
    await cancelRequestEntries(home, 'req-old')
    await markFailed(home, cancelled.id, { error: 'nope' })
    // s3 has requestId null but is failed -> must not be attached
    await registerResume(home, { sessionId: 's4', continuePrompt: 'p4', requestId: null, createdBy: 'caller-b' })
    await expectCode(() => attachUnboundEntries(home, 'req-new'), 'INVALID_CREATED_BY')
    const count = await attachUnboundEntries(home, 'req-new', { createdBy: 'caller-a' })
    assert.equal(count, 1)
    const reg = loadRegistry(home)
    const bySession = Object.fromEntries(reg.entries.map((e) => [e.sessionId, e]))
    assert.equal(bySession.s1.requestId, 'req-new')
    assert.equal(bySession.s2.requestId, 'req-old')
    assert.equal(bySession.s2.status, 'cancelled')
    assert.equal(bySession.s3.requestId, null)
    assert.equal(bySession.s3.status, 'failed')
    // other caller's unbound entry stays unbound and pending
    assert.equal(bySession.s4.requestId, null)
    assert.equal(bySession.s4.status, 'pending')
    assert.equal(bySession.s4.createdBy, 'caller-b')
    // second attach finds nothing for caller-a
    assert.equal(await attachUnboundEntries(home, 'req-new-2', { createdBy: 'caller-a' }), 0)
    // caller-b's own unbound entry can be attached to caller-b's request
    assert.equal(await attachUnboundEntries(home, 'req-new-b', { createdBy: 'caller-b' }), 1)
    const reg2 = loadRegistry(home)
    const s4 = reg2.entries.find((e) => e.sessionId === 's4')
    assert.equal(s4.requestId, 'req-new-b')
    assert.equal(s4.status, 'pending')
    assert.equal(reg2.entries.find((e) => e.sessionId === 's1').requestId, 'req-new')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('cancelRequestEntries: cancels pending entries of that request only and returns count', async () => {
  const home = tempHome()
  try {
    const e1 = await registerResume(home, { sessionId: 's1', continuePrompt: 'p1', requestId: 'req-1' })
    const e2 = await registerResume(home, { sessionId: 's2', continuePrompt: 'p2', requestId: 'req-1' })
    const e3 = await registerResume(home, { sessionId: 's3', continuePrompt: 'p3', requestId: 'req-2' })
    const done = await registerResume(home, { sessionId: 's4', continuePrompt: 'p4', requestId: 'req-1' })
    await markResumed(home, done.id, { bootId: 'b', hostPid: 1 })
    const count = await cancelRequestEntries(home, 'req-1', 'superseded')
    assert.equal(count, 2)
    const reg = loadRegistry(home)
    const byId = Object.fromEntries(reg.entries.map((e) => [e.id, e]))
    assert.equal(byId[e1.id].status, 'cancelled')
    assert.equal(byId[e1.id].error, 'superseded')
    assert.equal(byId[e2.id].status, 'cancelled')
    assert.equal(byId[e3.id].status, 'pending')
    assert.equal(byId[done.id].status, 'resumed')
    assert.equal(await cancelRequestEntries(home, 'req-1', 'again'), 0)

    // clearRequestId removes the reference to the superseded/cancelled request
    const clearEntry = await registerResume(home, { sessionId: 's5', continuePrompt: 'p5', requestId: 'req-clear' })
    const cleared = await cancelRequestEntries(home, 'req-clear', 'superseded', { clearRequestId: true })
    assert.equal(cleared, 1)
    const reg2 = loadRegistry(home)
    const clearedEntry = reg2.entries.find((e) => e.id === clearEntry.id)
    assert.equal(clearedEntry.status, 'cancelled')
    assert.equal(clearedEntry.requestId, null)
    assert.equal(clearedEntry.error, 'superseded')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('claimEntriesForBoot: pending claimed once per pid, resuming reclaimed only by different pid; markResumed/markFailed/bumpAttempt', async () => {
  const home = tempHome()
  try {
    const e1 = await registerResume(home, { sessionId: 's1', continuePrompt: 'p1', requestId: 'req-1' })
    const e2 = await registerResume(home, { sessionId: 's2', continuePrompt: 'p2', requestId: 'req-1' })
    const e3 = await registerResume(home, { sessionId: 's3', continuePrompt: 'p3', requestId: 'req-2' })
    const request = { id: 'req-1', status: 'restarting' }

    const claimed1 = await claimEntriesForBoot(home, request, { bootId: 'boot-1', hostPid: 100 })
    assert.equal(claimed1.length, 2)
    assert.deepEqual(claimed1.map((e) => e.id).sort(), [e1.id, e2.id].sort())
    for (const entry of claimed1) {
      assert.equal(entry.status, 'resuming')
      assert.equal(entry.bootId, 'boot-1')
      assert.equal(entry.hostPid, 100)
      assert.equal(entry.attempts, 1)
    }
    let reg = loadRegistry(home)
    assert.equal(reg.entries.find((e) => e.id === e3.id).status, 'pending')
    assert.equal(reg.entries.find((e) => e.id === e3.id).attempts, 0)

    // Same hostPid: resuming entries are not re-claimed.
    const claimedSame = await claimEntriesForBoot(home, request, { bootId: 'boot-1b', hostPid: 100 })
    assert.deepEqual(claimedSame, [])
    reg = loadRegistry(home)
    assert.equal(reg.entries.find((e) => e.id === e1.id).attempts, 1)

    // Different hostPid: resuming entries are reclaimed with attempts+1.
    const claimed2 = await claimEntriesForBoot(home, request, { bootId: 'boot-2', hostPid: 200 })
    assert.equal(claimed2.length, 2)
    for (const entry of claimed2) {
      assert.equal(entry.attempts, 2)
      assert.equal(entry.hostPid, 200)
      assert.equal(entry.bootId, 'boot-2')
    }

    const resumed = await markResumed(home, e1.id, { bootId: 'boot-2', hostPid: 200 })
    assert.equal(resumed.status, 'resumed')
    assert.equal(typeof resumed.resumedAt, 'number')
    assert.equal(resumed.error, null)
    const failed = await markFailed(home, e2.id, { error: new Error('boom'), bootId: 'boot-2', hostPid: 200 })
    assert.equal(failed.status, 'failed')
    assert.equal(failed.error, 'boom')
    assert.equal(failed.attempts, 2)

    reg = loadRegistry(home)
    assert.equal(reg.entries.find((e) => e.id === e1.id).status, 'resumed')
    assert.equal(reg.entries.find((e) => e.id === e2.id).status, 'failed')
    // terminal entries are never claimed again
    assert.deepEqual(await claimEntriesForBoot(home, request, { bootId: 'boot-3', hostPid: 300 }), [])

    // bumpAttempt increments only the target entry
    const bumped = await bumpAttempt(home, e3.id, { bootId: 'boot-3', hostPid: 300 })
    assert.equal(bumped.attempts, 1)
    assert.equal(bumped.status, 'pending')
    assert.equal(await markResumed(home, 'missing-id', { bootId: 'x', hostPid: 1 }), null)
    assert.equal(await markFailed(home, 'missing-id', { error: 'x' }), null)
    assert.equal(await bumpAttempt(home, 'missing-id'), null)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('trimRegistry/registerResume: trims oldest terminal entries first and enforces limit', async () => {
  const home = tempHome()
  try {
    const e1 = await registerResume(home, { sessionId: 's1', continuePrompt: 'p1', now: 1000 })
    const e2 = await registerResume(home, { sessionId: 's2', continuePrompt: 'p2', now: 1001 })
    const e3 = await registerResume(home, { sessionId: 's3', continuePrompt: 'p3', now: 1002 })
    await markResumed(home, e1.id, { bootId: 'b', hostPid: 1 })
    await markFailed(home, e2.id, { error: 'e' })
    const e4 = await registerResume(home, { sessionId: 's4', continuePrompt: 'p4', now: 1004, maxEntries: 3 })
    let reg = loadRegistry(home)
    assert.equal(reg.entries.length, 3)
    assert.deepEqual(reg.entries.map((e) => e.id), [e2.id, e3.id, e4.id])
    assert.equal(reg.entries.find((e) => e.id === e1.id), undefined)

    const e5 = await registerResume(home, { sessionId: 's5', continuePrompt: 'p5', now: 1005, maxEntries: 3 })
    reg = loadRegistry(home)
    assert.equal(reg.entries.length, 3)
    assert.deepEqual(reg.entries.map((e) => e.id), [e3.id, e4.id, e5.id])

    // all pending over the limit: oldest pending dropped as last resort
    const trimmed = trimRegistry({
      entries: [e1, e2, e3, e4, e5].map((e) => ({ ...e, status: 'pending' })),
    }, 2)
    assert.equal(trimmed.entries.length, 2)
    assert.deepEqual(trimmed.entries.map((e) => e.id), [e4.id, e5.id])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('registerResume: concurrent unique writes all persist and same-key writes are idempotent', async () => {
  const home = tempHome()
  try {
    const results = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        registerResume(home, { sessionId: 'sess-' + i, continuePrompt: 'p-' + i, createdBy: 'c', now: 1000 + i }),
      ),
    )
    assert.equal(new Set(results.map((r) => r.id)).size, 15)
    let reg = loadRegistry(home)
    assert.equal(reg.entries.length, 15)
    const sessions = new Set(reg.entries.map((e) => e.sessionId))
    for (let i = 0; i < 15; i++) assert.equal(sessions.has('sess-' + i), true)

    const pair = await Promise.all([
      registerResume(home, { sessionId: 'same', continuePrompt: 'A', requestId: null }),
      registerResume(home, { sessionId: 'same', continuePrompt: 'B', requestId: null }),
    ])
    assert.equal(pair[0].id, pair[1].id)
    reg = loadRegistry(home)
    assert.equal(reg.entries.filter((e) => e.sessionId === 'same').length, 1)
    assert.equal(reg.entries.filter((e) => e.sessionId === 'same').length, 1)
    const parsed = readJson(createPaths(home).registry, null)
    assert.equal(parsed.entries.length, reg.entries.length)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('summarizeRegistry: counts statuses and truncates continuePrompt to 200 chars', async () => {
  const home = tempHome()
  try {
    const pending = await registerResume(home, { sessionId: 's1', continuePrompt: 'x'.repeat(250), requestId: 'req-1' })
    const failed = await registerResume(home, { sessionId: 's2', continuePrompt: 'f', requestId: 'req-1' })
    await markFailed(home, failed.id, { error: 'bad' })
    const resumed = await registerResume(home, { sessionId: 's3', continuePrompt: 'r', requestId: 'req-1' })
    await markResumed(home, resumed.id, { bootId: 'b', hostPid: 2 })
    const cancelled = await registerResume(home, { sessionId: 's4', continuePrompt: 'c', requestId: 'req-1' })
    await cancelRequestEntries(home, 'req-1')
    // pending was cancelled by cancelRequestEntries; add a new pending one
    await registerResume(home, { sessionId: 's5', continuePrompt: 'new', requestId: 'req-2' })
    const summary = summarizeRegistry(loadRegistry(home))
    assert.equal(summary.cancelled, 2)
    assert.equal(summary.failed, 1)
    assert.equal(summary.resumed, 1)
    assert.equal(summary.pending, 1)
    assert.equal(summary.resuming, 0)
    assert.equal(summary.entries.length, 5)
    const longEntry = summary.entries.find((e) => e.id === pending.id)
    assert.equal(longEntry.continuePrompt.length, 200)
    assert.equal(longEntry.continuePrompt, 'x'.repeat(200))
    assert.equal(longEntry.status, 'cancelled')
    for (const entry of summary.entries) {
      assert.deepEqual(Object.keys(entry).sort(), ['continuePrompt', 'error', 'id', 'requestId', 'resumedAt', 'sessionId', 'status'])
    }
    assert.equal(cancelled.id !== undefined, true)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})