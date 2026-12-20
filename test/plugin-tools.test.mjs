import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPaths } from '../src/shared/paths.mjs'
import { readJson, writeJsonAtomic, appendJsonl } from '../src/shared/fs-store.mjs'
import { loadRegistry } from '../src/plugin/registry.mjs'
import { createToolDefinitions, registerTools } from '../src/plugin/tools.mjs'

const DEFAULTS_CFG = {
  pollIntervalMs: 300000,
  idleWindowMs: 300000,
  directGraceMs: 2000,
  heartbeatStaleMs: 5000,
  registryMaxEntries: 100,
  continuePromptMaxChars: 8000,
}

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-tools-'))
}

function makeMockCtx({ agents = [], jobs = () => [], sessionController } = {}) {
  const state = { agents, jobs, sessionController }
  const ctx = {
    agents: { list: () => state.agents },
    jobs: { list: (owner) => state.jobs(owner) },
  }
  if (sessionController) ctx.sessionController = sessionController
  return { ctx, state }
}

function makeHarness(home, ctx, config = {}) {
  const paths = createPaths(home)
  const logs = []
  const clock = { t: 1_700_000_000_000 }
  const cfg = { ...DEFAULTS_CFG, ...config }
  const defs = createToolDefinitions({
    ctx,
    homeDir: home,
    env: {},
    paths,
    config: cfg,
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.t,
  })
  const map = Object.fromEntries(defs.map((d) => [d.name, d]))
  const call = async (name, args, exec) => {
    const raw = await map[name].execute(args, exec)
    assert.equal(typeof raw, 'string')
    return JSON.parse(raw)
  }
  return { home, paths, logs, clock, cfg, defs, map, call }
}

const execFor = (id = 'caller-1', cwd = 'C:/repo') => ({
  agent: { session: { id, header: { cwd } } },
})

test('tool definitions: 4 tools with contract schemas and render output', () => {
  const home = tempHome()
  try {
    const { ctx } = makeMockCtx({})
    const h = makeHarness(home, ctx)
    assert.deepEqual(h.defs.map((d) => d.name), [
      'dsh_restart', 'dsh_resume_register', 'dsh_restart_cancel', 'dsh_restart_status',
    ])
    for (const def of h.defs) {
      assert.equal(typeof def.description, 'string')
      assert.ok(def.description.length > 10)
      assert.deepEqual(def.output.schema, { type: 'string' })
      assert.deepEqual(def.output.render(null, 'hello'), [{ type: 'text', text: 'hello' }])
      assert.equal(typeof def.execute, 'function')
    }
    const restart = h.map.dsh_restart.parameters
    assert.equal(restart.type, 'object')
    assert.deepEqual(restart.required, [])
    assert.deepEqual(Object.keys(restart.properties).sort(), ['continuePrompt', 'reason', 'sessionId'])
    assert.equal(h.map.dsh_resume_register.parameters.required[0], 'continuePrompt')
    assert.equal(h.map.dsh_restart_cancel.parameters.properties.requestId.type, 'string')
    assert.deepEqual(h.map.dsh_restart_status.parameters.properties, {})
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('validation errors: missing context, invalid types, empty prompt, overlong prompt', async () => {
  const home = tempHome()
  try {
    const { ctx } = makeMockCtx({ agents: [] })
    const h = makeHarness(home, ctx)
    let res = await h.call('dsh_restart', {}, {})
    assert.equal(res.ok, false)
    assert.match(res.error, /^NO_SESSION_CONTEXT:/)
    res = await h.call('dsh_restart', {}, { agent: {} })
    assert.match(res.error, /^NO_SESSION_CONTEXT:/)
    res = await h.call('dsh_restart', { reason: 123 }, execFor())
    assert.match(res.error, /^INVALID_ARGS:/)
    res = await h.call('dsh_restart', { sessionId: '' }, execFor())
    assert.match(res.error, /^INVALID_ARGS:/)
    res = await h.call('dsh_restart', { continuePrompt: 42 }, execFor())
    assert.match(res.error, /^INVALID_ARGS:/)
    res = await h.call('dsh_restart', { continuePrompt: '   ' }, execFor())
    assert.match(res.error, /^INVALID_PROMPT:/)
    res = await h.call('dsh_restart', { continuePrompt: 'x'.repeat(8001) }, execFor())
    assert.match(res.error, /^PROMPT_TOO_LONG:/)
    res = await h.call('dsh_restart', { reason: 'r'.repeat(2001) }, execFor())
    assert.match(res.error, /^INVALID_ARGS:/)

    res = await h.call('dsh_resume_register', {}, execFor())
    assert.match(res.error, /^INVALID_PROMPT:/)
    res = await h.call('dsh_resume_register', { continuePrompt: '' }, execFor())
    assert.match(res.error, /^INVALID_PROMPT:/)
    res = await h.call('dsh_resume_register', { continuePrompt: 'ok' }, {})
    assert.match(res.error, /^NO_SESSION_CONTEXT:/)
    res = await h.call('dsh_resume_register', { continuePrompt: 'y'.repeat(8001) }, execFor())
    assert.match(res.error, /^PROMPT_TOO_LONG:/)

    res = await h.call('dsh_restart_cancel', { requestId: 123 })
    assert.match(res.error, /^INVALID_ARGS:/)
    res = await h.call('dsh_restart_cancel', { requestId: '   ' })
    assert.match(res.error, /^INVALID_ARGS:/)
    assert.equal(fs.existsSync(h.paths.request), false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('SEC-2: cross-session sessionId is forbidden for restart and resume_register; own sessionId allowed', async () => {
  const home = tempHome()
  try {
    const agents = [{ id: 'caller-1', status: 'running' }]
    const { ctx } = makeMockCtx({ agents, jobs: () => [] })
    const h = makeHarness(home, ctx)

    let res = await h.call('dsh_restart', { sessionId: 'other-session', continuePrompt: 'hijack' }, execFor('caller-1'))
    assert.equal(res.ok, false)
    assert.match(res.error, /^CROSS_SESSION_FORBIDDEN:/)
    assert.equal(fs.existsSync(h.paths.request), false)
    assert.equal(loadRegistry(home).entries.length, 0)

    res = await h.call('dsh_resume_register', { continuePrompt: 'hijack', sessionId: 'other-session' }, execFor('caller-1'))
    assert.equal(res.ok, false)
    assert.match(res.error, /^CROSS_SESSION_FORBIDDEN:/)
    assert.equal(loadRegistry(home).entries.length, 0)

    // explicit sessionId equal to the caller is allowed
    res = await h.call('dsh_resume_register', { continuePrompt: 'mine', sessionId: 'caller-1' }, execFor('caller-1'))
    assert.equal(res.ok, true)
    assert.equal(res.sessionId, 'caller-1')

    // another session can register its own unbound entry...
    const other = await h.call('dsh_resume_register', { continuePrompt: 'other unbound', sessionId: 'caller-2' }, execFor('caller-2'))
    assert.equal(other.ok, true)
    assert.equal(other.sessionId, 'caller-2')

    // ...but caller-1's restart only attaches caller-1's unbound entry, never caller-2's
    res = await h.call('dsh_restart', { continuePrompt: 'mine restart', sessionId: 'caller-1' }, execFor('caller-1'))
    assert.equal(res.ok, true)
    assert.equal(res.resume.registered, true)
    assert.equal(res.resume.sessionId, 'caller-1')
    const registry = loadRegistry(home)
    const byId = Object.fromEntries(registry.entries.map((e) => [e.id, e]))
    assert.equal(byId[res.resume.entryId].requestId, res.requestId)
    assert.equal(byId[res.resume.entryId].status, 'pending')
    assert.equal(byId[other.id].requestId, null)
    assert.equal(byId[other.id].status, 'pending')
    assert.equal(byId[other.id].createdBy, 'caller-2')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('dsh_restart direct mode: request + registry + response fields', async () => {
  const home = tempHome()
  try {
    const agents = [{ id: 'caller-1', status: 'running', session: { header: { origin: 'root' } } }]
    const { ctx } = makeMockCtx({ agents, jobs: () => [] })
    const h = makeHarness(home, ctx)
    const res = await h.call('dsh_restart', { reason: 'load plugin', continuePrompt: 'Phase 2 work' }, execFor())
    assert.equal(res.ok, true)
    assert.match(res.requestId, /^req-/)
    assert.equal(res.mode, 'direct')
    assert.equal(res.next, 'turn-end-then-restart')
    assert.deepEqual(res.active, { activeCount: 1, otherActiveAgents: 0, runningJobs: 0 })
    assert.equal(res.resume.registered, true)
    assert.match(res.resume.entryId, /^res-/)
    assert.equal(res.resume.sessionId, 'caller-1')
    assert.deepEqual(res.timing, { pollIntervalMs: 300000, idleWindowMs: 300000, directGraceMs: 2000 })

    const request = readJson(h.paths.request, null)
    assert.equal(request.version, 1)
    assert.equal(request.id, res.requestId)
    assert.equal(request.status, 'pending')
    assert.equal(request.mode, 'direct')
    assert.equal(request.requestedBy, 'caller-1')
    assert.equal(request.reason, 'load plugin')
    assert.equal(request.createdAt, h.clock.t)
    assert.equal(request.activeAtRequest, 1)
    assert.equal(request.otherActiveAtRequest, 0)
    assert.equal(request.nextPollAt, null)
    assert.equal(request.restart.attempt, 1)
    assert.equal(request.finishedAt, null)

    const registry = loadRegistry(home)
    assert.equal(registry.entries.length, 1)
    const entry = registry.entries[0]
    assert.equal(entry.id, res.resume.entryId)
    assert.equal(entry.requestId, res.requestId)
    assert.equal(entry.sessionId, 'caller-1')
    assert.equal(entry.continuePrompt, 'Phase 2 work')
    assert.equal(entry.cwd, 'C:/repo')
    assert.equal(entry.createdBy, 'caller-1')
    assert.equal(entry.status, 'pending')
    assert.equal(entry.attempts, 0)
    assert.equal(h.logs.some((e) => e.event === 'request.created' && e.requestId === res.requestId && e.mode === 'direct'), true)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('dsh_restart deferred mode: other running agent OR running background job', async () => {
  const home = tempHome()
  try {
    const agents = [
      { id: 'caller-1', status: 'running', session: { header: { origin: 'root' } } },
      { id: 'other-1', status: 'running', session: { header: { origin: 'root' } } },
    ]
    const { ctx } = makeMockCtx({ agents, jobs: () => [] })
    const h = makeHarness(home, ctx)
    let res = await h.call('dsh_restart', {}, execFor())
    assert.equal(res.mode, 'deferred')
    assert.equal(res.next, 'poll-wait')
    assert.deepEqual(res.active, { activeCount: 2, otherActiveAgents: 1, runningJobs: 0 })
    assert.equal(res.resume.registered, false)
    let request = readJson(h.paths.request, null)
    assert.equal(request.mode, 'deferred')
    assert.equal(request.nextPollAt, request.createdAt + 300000)
    assert.equal(request.otherActiveAtRequest, 1)

    // second scenario: caller only, but an unowned running job exists
    const agents2 = [{ id: 'caller-1', status: 'running' }]
    const { ctx: ctx2 } = makeMockCtx({
      agents: agents2,
      jobs: (owner) => (owner === undefined ? [{ id: 'j1', status: 'running', kind: 'bash' }] : []),
    })
    const h2 = makeHarness(home, ctx2, { pollIntervalMs: 1234 })
    res = await h2.call('dsh_restart', { reason: 'job running' }, execFor())
    assert.equal(res.mode, 'deferred')
    assert.deepEqual(res.active, { activeCount: 1, otherActiveAgents: 0, runningJobs: 1 })
    assert.equal(res.timing.pollIntervalMs, 1234)
    request = readJson(h2.paths.request, null)
    assert.equal(request.id, res.requestId)
    assert.equal(request.mode, 'deferred')
    assert.equal(request.otherActiveAtRequest, 0)
    assert.equal(request.nextPollAt, request.createdAt + 1234)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('dsh_restart supersede: old pending request superseded, old entries cancelled with cleared requestId, new registered', async () => {
  const home = tempHome()
  try {
    const agents = [{ id: 'caller-1', status: 'running' }]
    const { ctx } = makeMockCtx({ agents, jobs: () => [] })
    const h = makeHarness(home, ctx)

    // unbound entry created by the same caller
    const regRes = await h.call('dsh_resume_register', { continuePrompt: 'unbound later' }, execFor())
    assert.equal(regRes.ok, true)
    assert.equal(regRes.status, 'pending')
    assert.equal(regRes.sessionId, 'caller-1')
    let registry = loadRegistry(home)
    assert.equal(registry.entries.length, 1)
    assert.equal(registry.entries[0].requestId, null)
    assert.equal(registry.entries[0].createdBy, 'caller-1')

    const first = await h.call('dsh_restart', { continuePrompt: 'first prompt' }, execFor())
    assert.equal(first.mode, 'direct')
    registry = loadRegistry(home)
    // The attached unbound entry (same caller session + same requestId) is updated in place.
    assert.equal(registry.entries.length, 1)
    assert.equal(first.resume.entryId, regRes.id)
    assert.equal(registry.entries.filter((e) => e.requestId === first.requestId && e.status === 'pending').length, 1)
    assert.equal(registry.entries[0].requestId, first.requestId)
    assert.equal(registry.entries[0].continuePrompt, 'first prompt')

    const second = await h.call('dsh_restart', { continuePrompt: 'second prompt' }, execFor())
    assert.notEqual(second.requestId, first.requestId)
    assert.notEqual(second.resume.entryId, first.resume.entryId)
    const request = readJson(h.paths.request, null)
    assert.equal(request.id, second.requestId)
    assert.equal(request.status, 'pending')

    registry = loadRegistry(home)
    assert.equal(registry.entries.length, 2)
    // No entry keeps pointing at the superseded request, and no pending orphans remain.
    assert.equal(registry.entries.some((e) => e.requestId === first.requestId), false)
    assert.equal(registry.entries.some((e) => e.status === 'pending' && e.requestId === null), false)
    const oldEntries = registry.entries.filter((e) => e.id === regRes.id)
    assert.equal(oldEntries.length, 1)
    for (const entry of oldEntries) {
      assert.equal(entry.status, 'cancelled')
      assert.equal(entry.error, 'superseded')
      assert.equal(entry.requestId, null)
    }
    const newEntries = registry.entries.filter((e) => e.requestId === second.requestId)
    assert.equal(newEntries.length, 1)
    assert.equal(newEntries[0].sessionId, 'caller-1')
    assert.equal(newEntries[0].continuePrompt, 'second prompt')
    assert.equal(newEntries[0].status, 'pending')
    assert.deepEqual(
      registry.entries.filter((e) => e.status === 'pending').map((e) => e.requestId),
      [second.requestId],
    )

    const supersededLog = h.logs.find((e) => e.event === 'request.superseded')
    assert.ok(supersededLog)
    assert.equal(supersededLog.requestId, first.requestId)
    assert.equal(supersededLog.status, 'superseded')
    assert.equal(supersededLog.supersededBy, second.requestId)
    assert.equal(typeof supersededLog.finishedAt, 'number')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('ARCH-02: concurrent dsh_restart calls serialize; only the last pending request remains with no orphan pending entries', async () => {
  const home = tempHome()
  try {
    const agents = [{ id: 'caller-1', status: 'running' }]
    const { ctx } = makeMockCtx({ agents, jobs: () => [] })
    const h = makeHarness(home, ctx)
    const results = await Promise.all([
      h.call('dsh_restart', { reason: 'first', continuePrompt: 'prompt A' }, execFor()),
      h.call('dsh_restart', { reason: 'second', continuePrompt: 'prompt B' }, execFor()),
    ])
    for (const res of results) {
      assert.equal(res.ok, true)
      assert.equal(res.mode, 'direct')
    }
    const request = readJson(h.paths.request, null)
    assert.equal(request.status, 'pending')
    const ids = results.map((r) => r.requestId)
    assert.equal(ids.includes(request.id), true)
    const supersededId = ids.find((id) => id !== request.id)
    assert.ok(supersededId)
    assert.equal(request.id, (h.logs.find((e) => e.event === 'request.superseded') || {}).supersededBy)

    const registry = loadRegistry(home)
    assert.equal(registry.entries.some((e) => e.requestId === supersededId), false)
    const pending = registry.entries.filter((e) => e.status === 'pending')
    assert.equal(pending.length, 1)
    assert.equal(pending[0].requestId, request.id)
    assert.equal(pending[0].status, 'pending')
    assert.equal(registry.entries.filter((e) => e.status === 'pending' && e.requestId === null).length, 0)
    assert.equal(registry.entries.filter((e) => e.status === 'cancelled').length, 1)
    const supersededLogs = h.logs.filter((e) => e.event === 'request.superseded')
    assert.equal(supersededLogs.length, 1)
    assert.equal(supersededLogs[0].requestId, supersededId)
    assert.equal(supersededLogs[0].supersededBy, request.id)
    assert.equal(h.logs.filter((e) => e.event === 'request.created').length, 2)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('ARCH-02/SEC-6: dsh_restart rejects while request is restarting; request and registry stay untouched', async () => {
  const home = tempHome()
  try {
    const agents = [{ id: 'caller-1', status: 'running' }]
    const { ctx } = makeMockCtx({ agents, jobs: () => [] })
    const h = makeHarness(home, ctx)
    const restarting = {
      version: 1,
      id: 'req-restarting',
      status: 'restarting',
      mode: 'direct',
      createdAt: 1,
      requestedBy: 'caller-1',
      reason: '',
      otherActiveAtRequest: 0,
      activeAtRequest: 1,
      pollIntervalMs: 300000,
      idleWindowMs: 300000,
      directGraceMs: 2000,
      polls: [],
      nextPollAt: null,
      restart: {
        attempt: 1, startedAt: 2, oldHostPid: null, oldBootId: null, killedPid: null,
        newHostPid: null, newBootId: null, completedAt: null, error: null,
      },
      finishedAt: null,
    }
    const beforeEntries = [
      {
        id: 'res-old', requestId: 'req-restarting', sessionId: 'caller-1', continuePrompt: 'already bound',
        cwd: null, createdAt: 1, createdBy: 'caller-1', status: 'pending', attempts: 0,
        resumedAt: null, hostPid: null, bootId: null, error: null,
      },
      {
        id: 'res-unbound', requestId: null, sessionId: 'caller-1', continuePrompt: 'unbound',
        cwd: null, createdAt: 2, createdBy: 'caller-1', status: 'pending', attempts: 0,
        resumedAt: null, hostPid: null, bootId: null, error: null,
      },
    ]
    writeJsonAtomic(h.paths.request, restarting)
    writeJsonAtomic(h.paths.registry, { version: 1, entries: beforeEntries })
    const beforeRequestRaw = readJson(h.paths.request, null)
    const beforeRegistryRaw = readJson(h.paths.registry, null)

    const res = await h.call('dsh_restart', { continuePrompt: 'must not register', reason: 'again' }, execFor())
    assert.equal(res.ok, false)
    assert.match(res.error, /^RESTART_IN_PROGRESS:/)
    assert.equal(res.requestId, 'req-restarting')
    assert.deepEqual(readJson(h.paths.request, null), beforeRequestRaw)
    assert.deepEqual(readJson(h.paths.registry, null), beforeRegistryRaw)

    // cancel is a no-op while restarting and must not touch state either
    const cancelRes = await h.call('dsh_restart_cancel', {})
    assert.equal(cancelRes.ok, true)
    assert.equal(cancelRes.cancelled, false)
    assert.deepEqual(readJson(h.paths.request, null), beforeRequestRaw)
    assert.deepEqual(readJson(h.paths.registry, null), beforeRegistryRaw)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('ARCH-02/SEC-6: concurrent dsh_restart_cancel calls serialize; exactly one cancels, state stays consistent', async () => {
  const home = tempHome()
  try {
    const agents = [{ id: 'caller-1', status: 'running' }]
    const { ctx } = makeMockCtx({ agents, jobs: () => [] })
    const h = makeHarness(home, ctx)
    const created = await h.call('dsh_restart', { continuePrompt: 'cancel me' }, execFor())
    const results = await Promise.all([
      h.call('dsh_restart_cancel', {}),
      h.call('dsh_restart_cancel', {}),
      h.call('dsh_restart_cancel', { requestId: created.requestId }),
    ])
    const winners = results.filter((r) => r.ok && r.cancelled === true)
    assert.equal(winners.length, 1)
    assert.equal(winners[0].requestId, created.requestId)
    assert.equal(winners[0].cancelledResumeEntries, 1)
    for (const r of results.filter((r) => r.cancelled === false)) {
      assert.equal(r.ok, true)
      assert.equal(r.message, 'no pending restart request')
    }
    const request = readJson(h.paths.request, null)
    assert.equal(request.status, 'cancelled')
    assert.equal(typeof request.finishedAt, 'number')
    const registry = loadRegistry(home)
    assert.equal(registry.entries.length, 1)
    assert.equal(registry.entries[0].status, 'cancelled')
    assert.equal(registry.entries[0].error, 'request-cancelled')
    assert.equal(h.logs.filter((e) => e.event === 'request.cancelled').length, 1)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('dsh_restart without continuePrompt attaches own unbound entries and still works with empty agents service', async () => {
  const home = tempHome()
  try {
    const { ctx } = makeMockCtx({ agents: [], jobs: () => [] })
    const h = makeHarness(home, ctx)
    const regRes = await h.call('dsh_resume_register', { continuePrompt: 'later' }, execFor('caller-x'))
    const res = await h.call('dsh_restart', { reason: 'plain' }, execFor('caller-x'))
    assert.equal(res.ok, true)
    assert.equal(res.mode, 'direct')
    assert.equal(res.resume.registered, false)
    assert.equal('entryId' in res.resume, false)
    // caller is always included as running even if agents list omitted it
    assert.deepEqual(res.active, { activeCount: 1, otherActiveAgents: 0, runningJobs: 0 })
    const registry = loadRegistry(home)
    assert.equal(registry.entries.length, 1)
    assert.equal(registry.entries[0].id, regRes.id)
    assert.equal(registry.entries[0].requestId, res.requestId)
    assert.equal(registry.entries[0].status, 'pending')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('dsh_restart_cancel: matches pending request, id mismatch stays, cancels registry entries', async () => {
  const home = tempHome()
  try {
    const agents = [{ id: 'caller-1', status: 'running' }]
    const { ctx } = makeMockCtx({ agents, jobs: () => [] })
    const h = makeHarness(home, ctx)
    let res = await h.call('dsh_restart_cancel', {})
    assert.equal(res.ok, true)
    assert.equal(res.cancelled, false)
    assert.equal(res.message, 'no pending restart request')

    const created = await h.call('dsh_restart', { continuePrompt: 'resume me' }, execFor())
    res = await h.call('dsh_restart_cancel', { requestId: 'req-other' })
    assert.equal(res.ok, true)
    assert.equal(res.cancelled, false)
    assert.equal(res.requestId, 'req-other')
    assert.equal(readJson(h.paths.request, null).status, 'pending')

    res = await h.call('dsh_restart_cancel', { requestId: created.requestId })
    assert.equal(res.ok, true)
    assert.equal(res.cancelled, true)
    assert.equal(res.requestId, created.requestId)
    assert.equal(res.cancelledResumeEntries, 1)
    const request = readJson(h.paths.request, null)
    assert.equal(request.status, 'cancelled')
    assert.equal(typeof request.finishedAt, 'number')
    const registry = loadRegistry(home)
    assert.equal(registry.entries[0].status, 'cancelled')
    assert.equal(registry.entries[0].error, 'request-cancelled')

    res = await h.call('dsh_restart_cancel', {})
    assert.equal(res.cancelled, false)
    assert.equal(res.message, 'no pending restart request')

    // omitted requestId cancels the current pending one
    const created2 = await h.call('dsh_restart', { continuePrompt: 'again' }, execFor())
    res = await h.call('dsh_restart_cancel', {})
    assert.equal(res.cancelled, true)
    assert.equal(res.requestId, created2.requestId)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('dsh_restart_status: heartbeat freshness, request, truncated registry, supervisor lock and log tail', async () => {
  const home = tempHome()
  try {
    const agents = [{ id: 'caller-1', status: 'running' }]
    const { ctx } = makeMockCtx({ agents, jobs: () => [] })
    const h = makeHarness(home, ctx)
    const longPrompt = 'P'.repeat(250)
    const created = await h.call('dsh_restart', { continuePrompt: longPrompt }, execFor())
    writeJsonAtomic(h.paths.heartbeat, {
      version: 1, bootId: 'boot-a', updatedAt: h.clock.t, activeCount: 1, activeAgents: [{ id: 'caller-1', origin: 'root' }], runningJobs: [],
    })
    writeJsonAtomic(h.paths.lock, { pid: process.pid, startedAt: 1 })
    for (let i = 1; i <= 12; i++) {
      appendJsonl(h.paths.supervisorLog, { event: 'line-' + i, n: i })
    }
    let res = await h.call('dsh_restart_status', {}, undefined)
    assert.equal(res.ok, true)
    assert.equal(res.homeDir, home)
    assert.equal(res.heartbeat.bootId, 'boot-a')
    assert.equal(res.heartbeatFresh, true)
    assert.equal(res.request.id, created.requestId)
    assert.equal(res.registry.pending, 1)
    assert.equal(res.registry.entries.length, 1)
    assert.equal(res.registry.entries[0].continuePrompt.length, 200)
    assert.equal(res.registry.entries[0].continuePrompt, 'P'.repeat(200))
    assert.equal(res.supervisor.lockAlive, true)
    assert.equal(res.supervisor.pid, process.pid)
    assert.equal(res.supervisor.logTail.length, 10)
    assert.equal(JSON.parse(res.supervisor.logTail[0]).event, 'line-3')
    assert.equal(JSON.parse(res.supervisor.logTail[9]).event, 'line-12')

    // stale heartbeat -> fresh false
    writeJsonAtomic(h.paths.heartbeat, {
      version: 1, bootId: 'boot-a', updatedAt: h.clock.t - 6000, activeCount: 0,
    })
    res = await h.call('dsh_restart_status', {})
    assert.equal(res.heartbeatFresh, false)

    // dead lock pid -> lockAlive false, pid still reported
    writeJsonAtomic(h.paths.lock, { pid: 999999, startedAt: 1 })
    res = await h.call('dsh_restart_status', {})
    assert.equal(res.supervisor.lockAlive, false)
    assert.equal(res.supervisor.pid, 999999)

    // missing lock + malformed files tolerated
    fs.rmSync(h.paths.lock, { force: true })
    res = await h.call('dsh_restart_status', {})
    assert.equal(res.supervisor.lockAlive, false)
    assert.equal(res.supervisor.pid, null)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('registerTools: registers via ctx.inject when available, disposes idempotently; falls back to ctx.tools', async () => {
  const home = tempHome()
  try {
    const registered = []
    const removed = []
    const toolsService = {
      register(def) {
        registered.push(def.name)
        return () => removed.push(def.name)
      },
    }
    let injectDisposed = false
    const injectedCtx = {
      inject(services, callback) {
        assert.deepEqual(services, ['tools'])
        callback({ tools: toolsService })
        return () => { injectDisposed = true }
      },
    }
    const dispose = registerTools(injectedCtx, { homeDir: home, env: {}, paths: createPaths(home) })
    assert.deepEqual(registered, ['dsh_restart', 'dsh_resume_register', 'dsh_restart_cancel', 'dsh_restart_status'])
    assert.equal(dispose.definitions.length, 4)
    dispose()
    dispose()
    assert.deepEqual(removed, ['dsh_restart', 'dsh_resume_register', 'dsh_restart_cancel', 'dsh_restart_status'])
    assert.equal(injectDisposed, true)

    const registered2 = []
    const removed2 = []
    const directCtx = {
      tools: {
        register(def) {
          registered2.push(def.name)
          return () => removed2.push(def.name)
        },
      },
    }
    const dispose2 = registerTools(directCtx, { homeDir: home, env: {} })
    assert.equal(registered2.length, 4)
    dispose2()
    assert.equal(removed2.length, 4)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})