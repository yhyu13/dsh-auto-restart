import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  computeRequestMode, createRestartRequest, evaluateRestart, applyDecisionToRequest,
  isHeartbeatFresh, nextPollGrid, computeActivity, normalizeActiveAgents, collectRunningJobs,
  writeJsonAtomic, readJson, mutateJsonFile, readTail, appendJsonl,
} from '../src/shared/index.mjs'

const T = 1_700_000_000_000
const hb = (over = {}) => ({
  updatedAt: T, activeCount: 0, activeAgents: [], runningJobs: [],
  lastActivityAt: T, quietSince: T, ...over,
})
const cfg = { pollIntervalMs: 300000, idleWindowMs: 300000, directGraceMs: 2000 }

test('computeRequestMode: direct only when no other agents and no jobs', () => {
  const caller = 's1'
  assert.equal(computeRequestMode({ callerSessionId: caller, activeAgents: [{ id: 's1', origin: 'root' }] }).mode, 'direct')
  assert.equal(computeRequestMode({ callerSessionId: caller, activeAgents: [{ id: 's1' }, { id: 's2' }] }).mode, 'deferred')
  assert.equal(computeRequestMode({ callerSessionId: caller, activeAgents: [{ id: 's1' }], runningJobs: [{ id: 'j1' }] }).mode, 'deferred')
  assert.equal(computeRequestMode({ callerSessionId: caller, activeAgents: [{ id: 's1' }, { id: 'sub1' }] }).otherActiveAgents, 1)
})

test('createRestartRequest: direct has no nextPollAt; deferred schedules createdAt+pollInterval', () => {
  const direct = createRestartRequest({ id: 'r1', requestedBy: 's1', createdAt: T, config: cfg, activeAgents: [{ id: 's1' }] })
  assert.equal(direct.mode, 'direct')
  assert.equal(direct.nextPollAt, null)
  const deferred = createRestartRequest({ id: 'r2', requestedBy: 's1', createdAt: T, config: cfg, activeAgents: [{ id: 's1' }, { id: 's2' }] })
  assert.equal(deferred.mode, 'deferred')
  assert.equal(deferred.nextPollAt, T + 300000)
})

test('direct: waits while caller still active, restarts after quiet grace', () => {
  const req = createRestartRequest({ id: 'r1', requestedBy: 's1', createdAt: T, config: cfg, activeAgents: [{ id: 's1' }] })
  const w1 = evaluateRestart({ request: req, heartbeat: hb({ updatedAt: T + 10, activeCount: 1, activeAgents: [{ id: 's1' }], quietSince: null }), now: T + 10 })
  assert.equal(w1.kind, 'wait')
  assert.equal(w1.reason, 'active')
  const w2 = evaluateRestart({ request: req, heartbeat: hb({ updatedAt: T + 3000, activeCount: 0, quietSince: T + 3000 }), now: T + 3500 })
  assert.equal(w2.kind, 'wait')
  assert.equal(w2.reason, 'grace')
  const r = evaluateRestart({ request: req, heartbeat: hb({ updatedAt: T + 5000, activeCount: 0, quietSince: T + 3000 }), now: T + 5001 })
  assert.equal(r.kind, 'restart')
  assert.equal(r.reason, 'direct-grace-met')
})

test('direct: stale/missing heartbeat waits', () => {
  const req = createRestartRequest({ id: 'r1', requestedBy: 's1', createdAt: T, config: cfg, activeAgents: [{ id: 's1' }] })
  assert.equal(evaluateRestart({ request: req, heartbeat: null, now: T + 9999 }).reason, 'no-heartbeat')
  assert.equal(evaluateRestart({ request: req, heartbeat: hb({ updatedAt: T - 10000, quietSince: T - 10000 }), now: T, staleMs: 5000 }).reason, 'no-heartbeat')
  assert.equal(evaluateRestart({ request: req, heartbeat: hb({ updatedAt: T, quietSince: T }), now: T, hostAlive: false }).reason, 'host-not-alive')
})

test('deferred: no poll before due; active at poll records activity and advances grid', () => {
  const req = createRestartRequest({ id: 'r2', requestedBy: 's1', createdAt: T, config: cfg, activeAgents: [{ id: 's1' }, { id: 's2' }] })
  const pre = evaluateRestart({ request: req, heartbeat: hb({ updatedAt: T + 299999, activeCount: 1, quietSince: null }), now: T + 299999 })
  assert.equal(pre.kind, 'wait')
  assert.equal(pre.reason, 'await-poll')
  assert.equal(pre.poll, undefined)
  const due = T + 300000
  const p1 = evaluateRestart({ request: req, heartbeat: hb({ updatedAt: due, activeCount: 1, activeAgents: [{ id: 's2' }], quietSince: null }), now: due })
  assert.equal(p1.kind, 'wait')
  assert.equal(p1.poll.index, 1)
  assert.equal(p1.poll.decision, 'wait')
  assert.equal(p1.poll.reason, 'activity')
  assert.equal(p1.nextPollAt, T + 600000)
  const req2 = applyDecisionToRequest(req, p1, { now: due })
  assert.equal(req2.polls.length, 1)
  assert.equal(req2.nextPollAt, T + 600000)
  assert.equal(req2.status, 'pending')
})

test('deferred: idle shorter than window at poll waits; next poll meeting window restarts', () => {
  const req = createRestartRequest({ id: 'r2', requestedBy: 's1', createdAt: T, config: cfg, activeAgents: [{ id: 's1' }, { id: 's2' }] })
  // activity ended at T+200000; poll at T+300000 -> idle 100000 < 300000
  const due1 = T + 300000
  const p1 = evaluateRestart({ request: req, heartbeat: hb({ updatedAt: due1, activeCount: 0, quietSince: T + 200000 }), now: due1 })
  assert.equal(p1.kind, 'wait')
  assert.equal(p1.reason, 'idle-window-not-met')
  assert.equal(p1.poll.decision, 'wait')
  assert.equal(p1.nextPollAt, T + 600000)
  const req2 = applyDecisionToRequest(req, p1, { now: due1 })
  const due2 = T + 600000
  const p2 = evaluateRestart({ request: req2, heartbeat: hb({ updatedAt: due2, activeCount: 0, quietSince: T + 200000 }), now: due2 })
  assert.equal(p2.kind, 'restart')
  assert.equal(p2.reason, 'idle-window-met')
  assert.equal(p2.poll.index, 2)
  assert.equal(p2.poll.decision, 'restart')
  assert.equal(p2.nextPollAt, null)
  const req3 = applyDecisionToRequest(req2, p2, { now: due2 })
  assert.equal(req3.status, 'restarting')
  assert.equal(req3.polls.length, 2)
  assert.equal(req3.restart.startedAt, due2)
})

test('deferred: queued poll indices stay monotonic even if ticks are late', () => {
  const req = createRestartRequest({ id: 'r2', requestedBy: 's1', createdAt: T, config: cfg, activeAgents: [{ id: 's1' }, { id: 's2' }] })
  const due = T + 300000
  const p1 = evaluateRestart({ request: req, heartbeat: hb({ updatedAt: due, activeCount: 1 }), now: due + 100 })
  const r2 = applyDecisionToRequest(req, p1, { now: due + 100 })
  // next tick arrives late at T+600100
  const p2 = evaluateRestart({ request: r2, heartbeat: hb({ updatedAt: T + 600100, activeCount: 1 }), now: T + 600100 })
  assert.equal(p2.poll.index, 2)
  assert.equal(p2.nextPollAt, T + 900000)
  assert.equal(nextPollGrid(r2, T + 700000), T + 900000)
})

test('terminal requests are ignored', () => {
  for (const status of ['completed', 'failed', 'cancelled', 'superseded']) {
    assert.equal(evaluateRestart({ request: { ...createRestartRequest({ id: 'r', requestedBy: 's', config: cfg }), status }, heartbeat: hb(), now: T }).kind, 'none')
  }
})

test('isHeartbeatFresh boundary', () => {
  assert.equal(isHeartbeatFresh(hb({ updatedAt: T }), T + 5000, 5000), true)
  assert.equal(isHeartbeatFresh(hb({ updatedAt: T }), T + 5001, 5000), false)
})

test('activity helpers + computeActivity quietSince transitions', () => {
  const agents = [
    { id: 'a', status: 'running', session: { header: { origin: 'root' } } },
    { id: 'b', status: 'idle' },
    { id: 'c', status: 'running', session: { header: { origin: 'subagent' } } },
  ]
  const active = normalizeActiveAgents(agents)
  assert.deepEqual(active, [{ id: 'a', origin: 'root' }, { id: 'c', origin: 'subagent' }])
  const jobs = collectRunningJobs([
    [{ id: 'j1', status: 'running', kind: 'bash', owner: 'a' }, { id: 'j1', status: 'running', kind: 'bash', owner: 'a' }, { id: 'j2', status: 'completed' }],
    [{ id: 'j3', status: 'stopping', kind: 'pwsh' }],
  ])
  assert.deepEqual(jobs.map((j) => j.id), ['j1', 'j3'])
  const a1 = computeActivity(active, [], {}, T)
  assert.equal(a1.activeCount, 2)
  assert.equal(a1.quietSince, null)
  assert.equal(a1.lastActivityAt, T)
  const a2 = computeActivity([], [], a1, T + 5000)
  assert.equal(a2.activeCount, 0)
  assert.equal(a2.quietSince, T + 5000)
  assert.equal(a2.lastActivityAt, T)
  const a3 = computeActivity([], [], a2, T + 8000)
  assert.equal(a3.quietSince, T + 5000, 'quietSince stays fixed while idle')
})

test('fs-store: atomic write/read, mutate, tail, stale-safe lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-test-'))
  try {
    const file = path.join(dir, 'a.json')
    writeJsonAtomic(file, { x: 1 })
    assert.deepEqual(readJson(file), { x: 1 })
    await mutateJsonFile(file, (cur) => ({ ...cur, x: cur.x + 1 }))
    assert.deepEqual(readJson(file), { x: 2 })
    appendJsonl(path.join(dir, 'log.jsonl'), { event: 'a' })
    appendJsonl(path.join(dir, 'log.jsonl'), { event: 'b' })
    assert.equal(readTail(path.join(dir, 'log.jsonl'), 1).length, 1)
    assert.equal(readJson(path.join(dir, 'missing.json'), { d: true }).d, true)
    assert.equal(readJson(path.join(dir, 'bad.json')), null)
    fs.writeFileSync(path.join(dir, 'bad.json'), '{not json')
    assert.equal(readJson(path.join(dir, 'bad.json')), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('jobs unavailable blocks restart safely (ARCH-03)', () => {
  const req = createRestartRequest({ id: 'r-jobs', requestedBy: 's1', createdAt: T, config: cfg, activeAgents: [{ id: 's1' }] })
  const d = evaluateRestart({ request: req, heartbeat: hb({ updatedAt: T + 1000, activeCount: 0, quietSince: T, services: { jobs: false, sessionController: true } }), now: T + 5000 })
  assert.equal(d.kind, 'wait')
  assert.equal(d.reason, 'jobs-unavailable')
  const ok = evaluateRestart({ request: req, heartbeat: hb({ updatedAt: T + 1000, activeCount: 0, quietSince: T, services: { jobs: true, sessionController: true } }), now: T + 5000 })
  assert.equal(ok.kind, 'restart')
})

test('state dir and files are private on POSIX (SEC-3)', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-perm-'))
  try {
    const f = path.join(dir, 'state.json')
    writeJsonAtomic(f, { a: 1 })
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(f).mode & 0o777, 0o600)
    appendJsonl(path.join(dir, 'log.jsonl'), { event: 'x' })
    assert.equal(fs.statSync(path.join(dir, 'log.jsonl')).mode & 0o777, 0o600)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
