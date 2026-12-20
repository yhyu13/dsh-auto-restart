import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPaths } from '../src/shared/paths.mjs'
import { readJson } from '../src/shared/fs-store.mjs'
import { createHeartbeatTracker, observeActivity } from '../src/plugin/heartbeat.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-heartbeat-'))
}

function makeCtx(state = {}) {
  const handlers = []
  const jobCalls = []
  const ctx = {
    agents: state.agentsService === undefined
      ? { list: () => state.agents ?? [] }
      : state.agentsService,
    on(event, handler) {
      if (event === 'agent/status') handlers.push(handler)
      return () => {
        const i = handlers.indexOf(handler)
        if (i >= 0) handlers.splice(i, 1)
      }
    },
    emitStatus() {
      for (const handler of handlers.slice()) handler({ status: 'running' })
    },
    handlerCount: () => handlers.length,
    jobCalls,
  }
  if (state.jobsService !== undefined) {
    ctx.jobs = state.jobsService
  } else if (state.jobs !== undefined) {
    ctx.jobs = {
      list(owner) {
        jobCalls.push(owner)
        if (typeof state.jobs === 'function') return state.jobs(owner)
        return owner === undefined ? (state.jobs.unowned ?? []) : (state.jobs.byOwner?.[owner] ?? [])
      },
    }
  }
  if (state.sessionController !== undefined) ctx.sessionController = state.sessionController
  return ctx
}

test('heartbeat: collects running agents + jobs (per-agent + unowned), full field set, quiet transitions', async () => {
  const home = tempHome()
  try {
    const paths = createPaths(home)
    let clock = 1_700_000_000_000
    const agents = [
      { id: 'a1', status: 'running', session: { header: { origin: 'root' } } },
      { id: 'a2', status: 'idle' },
      { id: 'sub1', status: 'running', session: { header: { origin: 'subagent' } } },
      { id: 'a3', status: 'running' },
    ]
    const jobsByOwner = {
      a1: [
        { id: 'j1', status: 'running', kind: 'bash', owner: 'a1' },
        { id: 'jdone', status: 'completed', kind: 'bash', owner: 'a1' },
      ],
      a2: [{ id: 'j1', status: 'running', kind: 'bash', owner: 'a1' }],
      sub1: [{ id: 'jstop', status: 'stopping', kind: 'pwsh', owner: 'sub1' }],
      a3: [],
    }
    const unowned = [
      { id: 'junowned', status: 'running', kind: 'pwsh' },
      { id: 'jfail', status: 'failed', kind: 'pwsh' },
    ]
    const state = {
      agents,
      jobs: (owner) => (owner === undefined ? unowned : (jobsByOwner[owner] ?? [])),
      sessionController: { prompt: async () => ({ accepted: true }) },
    }
    const ctx = makeCtx(state)
    const logs = []
    const tracker = createHeartbeatTracker({
      ctx,
      homeDir: home,
      paths,
      config: { heartbeatIntervalMs: 100000 },
      bootId: 'boot-1',
      version: '0.1.0',
      derivedTarget: { kind: 'cli', killPid: 777 },
      log: (event, fields) => logs.push({ event, ...fields }),
      now: () => clock,
    })
    const hb1 = await tracker.writeNow('test')
    assert.ok(hb1)
    const onDisk = readJson(paths.heartbeat, null)
    assert.deepEqual(onDisk, hb1)
    assert.equal(onDisk.version, 1)
    assert.equal(onDisk.bootId, 'boot-1')
    assert.equal(onDisk.hostPid, process.pid)
    assert.equal(onDisk.parentPid, process.ppid)
    assert.equal(onDisk.killPid, 777)
    assert.equal(onDisk.targetKind, 'cli')
    assert.equal(onDisk.startedAt, clock)
    assert.equal(onDisk.updatedAt, clock)
    assert.equal(onDisk.pluginVersion, '0.1.0')
    assert.deepEqual(onDisk.activeAgents, [
      { id: 'a1', origin: 'root' },
      { id: 'sub1', origin: 'subagent' },
      { id: 'a3', origin: 'root' },
    ])
    assert.equal(onDisk.activeCount, 3)
    assert.equal(onDisk.quietSince, null)
    assert.equal(onDisk.lastActivityAt, clock)
    assert.deepEqual(onDisk.runningJobs.map((j) => j.id).sort(), ['j1', 'jstop', 'junowned'].sort())
    assert.equal(onDisk.runningJobs.find((j) => j.id === 'j1').kind, 'bash')
    assert.equal(onDisk.runningJobs.find((j) => j.id === 'j1').owner, 'a1')
    assert.deepEqual(onDisk.services, { jobs: true, sessionController: true })
    assert.deepEqual(ctx.jobCalls.slice().sort(), ['a1', 'a2', 'a3', 'sub1', undefined].sort())
    const snap = tracker.snapshot()
    assert.deepEqual(snap.activeAgents, onDisk.activeAgents)
    snap.activeAgents.push({ id: 'mutated' })
    assert.equal(tracker.snapshot().activeAgents.length, 3)

    // Activity ends -> quietSince set, lastActivityAt preserved.
    const activeClock = clock
    state.agents = [
      { id: 'a1', status: 'idle' },
      { id: 'a2', status: 'idle' },
      { id: 'sub1', status: 'idle' },
      { id: 'a3', status: 'idle' },
    ]
    state.jobs = () => []
    clock += 1000
    const hb2 = await tracker.writeNow('test')
    assert.equal(hb2.activeCount, 0)
    assert.equal(hb2.quietSince, clock)
    assert.equal(hb2.lastActivityAt, activeClock)
    assert.equal(hb2.services.jobs, true)

    clock += 5000
    const hb3 = await tracker.writeNow('test')
    assert.equal(hb3.activeCount, 0)
    assert.equal(hb3.quietSince, hb2.quietSince)
    assert.equal(hb3.lastActivityAt, activeClock)

    // Reactivation clears quietSince and advances lastActivityAt.
    state.agents = [{ id: 'a1', status: 'running' }]
    clock += 1000
    const hb4 = await tracker.writeNow('test')
    assert.equal(hb4.activeCount, 1)
    assert.equal(hb4.quietSince, null)
    assert.equal(hb4.lastActivityAt, clock)
    assert.equal(logs.some((e) => e.event === 'heartbeat.write_failed'), false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('heartbeat: degrades gracefully when jobs service is missing or throws', async () => {
  const home = tempHome()
  try {
    const paths = createPaths(home)
    const clock = 1_700_000_100_000
    // jobs service missing
    const ctxNoJobs = makeCtx({ agents: [{ id: 'a1', status: 'running' }, { id: 'a2', status: 'idle' }] })
    const t1 = createHeartbeatTracker({ ctx: ctxNoJobs, homeDir: home, paths, config: { heartbeatIntervalMs: 100000 }, bootId: 'b1', now: () => clock })
    const hb1 = await t1.writeNow('test')
    assert.equal(hb1.activeCount, 1)
    assert.equal(hb1.services.jobs, false)
    assert.equal(hb1.services.sessionController, false)
    assert.equal(readJson(paths.heartbeat, null).services.jobs, false)

    // jobs service throws on both per-agent and unowned calls
    const calls = []
    const ctxThrowingJobs = makeCtx({
      agents: [{ id: 'a1', status: 'running' }],
      jobsService: {
        list(owner) {
          calls.push(owner)
          throw new Error('jobs boom')
        },
      },
    })
    const t2 = createHeartbeatTracker({ ctx: ctxThrowingJobs, homeDir: home, paths, config: { heartbeatIntervalMs: 100000 }, bootId: 'b2', now: () => clock })
    const hb2 = await t2.writeNow('test')
    assert.equal(hb2.activeCount, 1)
    assert.equal(hb2.services.jobs, false)
    assert.deepEqual(hb2.runningJobs, [])
    assert.equal(calls.includes(undefined), true)
    assert.equal(readJson(paths.heartbeat, null).services.jobs, false)

    // agents service throwing -> empty snapshot, still writes
    const ctxBadAgents = makeCtx({
      agentsService: { list() { throw new Error('agents boom') } },
      sessionController: { prompt: async () => ({ accepted: true }) },
    })
    const t3 = createHeartbeatTracker({ ctx: ctxBadAgents, homeDir: home, paths, config: { heartbeatIntervalMs: 100000 }, bootId: 'b3', now: () => clock })
    const hb3 = await t3.writeNow('test')
    assert.equal(hb3.activeCount, 0)
    assert.deepEqual(hb3.activeAgents, [])
    assert.equal(hb3.services.jobs, false)
    assert.equal(hb3.services.sessionController, true)
    assert.equal(readJson(paths.heartbeat, null).services.jobs, false)

    // jobs service object present but without list() -> jobs unavailable
    const ctxNoList = makeCtx({ agents: [{ id: 'a1', status: 'running' }], jobsService: {} })
    const t4 = createHeartbeatTracker({ ctx: ctxNoList, homeDir: home, paths, config: { heartbeatIntervalMs: 100000 }, bootId: 'b4', now: () => clock })
    const hb4 = await t4.writeNow('test')
    assert.equal(hb4.services.jobs, false)
    assert.equal(readJson(paths.heartbeat, null).services.jobs, false)

    // observeActivity directly never throws on null ctx
    const observed = await observeActivity(null, clock)
    assert.deepEqual(observed, { activeAgents: [], runningJobs: [], services: { jobs: false, sessionController: false } })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('heartbeat: timer and agent/status listener write, stop clears both', async () => {
  const home = tempHome()
  try {
    const paths = createPaths(home)
    const state = {
      agents: [{ id: 'a1', status: 'running' }],
      jobs: () => [],
      sessionController: { prompt: async () => ({ accepted: true }) },
    }
    const ctx = makeCtx(state)
    const tracker = createHeartbeatTracker({
      ctx,
      homeDir: home,
      paths,
      config: { heartbeatIntervalMs: 20 },
      bootId: 'boot-timer',
    })
    tracker.start()
    assert.equal(ctx.handlerCount(), 1)
    await sleep(80)
    const first = readJson(paths.heartbeat, null)
    assert.ok(first)
    assert.equal(first.activeCount, 1)
    const firstUpdated = first.updatedAt
    await sleep(60)
    const second = readJson(paths.heartbeat, null)
    assert.ok(second.updatedAt >= firstUpdated)
    assert.ok(second.updatedAt > firstUpdated, 'timer should refresh updatedAt')

    // agent/status event triggers an immediate write
    state.agents = [{ id: 'a1', status: 'idle' }]
    ctx.emitStatus()
    await sleep(40)
    const afterEvent = readJson(paths.heartbeat, null)
    assert.equal(afterEvent.activeCount, 0)
    assert.equal(typeof afterEvent.quietSince, 'number')

    tracker.stop()
    assert.equal(ctx.handlerCount(), 0)
    const stoppedAt = readJson(paths.heartbeat, null).updatedAt
    state.agents = [{ id: 'a1', status: 'running' }]
    await sleep(90)
    const afterStop = readJson(paths.heartbeat, null)
    assert.equal(afterStop.activeCount, 0)
    assert.equal(afterStop.updatedAt, stoppedAt)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('heartbeat: handles ctx without on() or any services', async () => {
  const home = tempHome()
  try {
    const paths = createPaths(home)
    const tracker = createHeartbeatTracker({
      ctx: {},
      homeDir: home,
      paths,
      config: { heartbeatIntervalMs: 100000 },
      bootId: 'boot-empty',
    })
    const started = tracker.start()
    assert.equal(started.started, true)
    const hb = await tracker.writeNow('test')
    assert.equal(hb.activeCount, 0)
    assert.deepEqual(hb.services, { jobs: false, sessionController: false })
    assert.equal(typeof hb.quietSince, 'number')
    assert.equal(typeof hb.lastActivityAt, 'number')
    tracker.stop()
    tracker.stop()
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})