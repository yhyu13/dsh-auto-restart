import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSupervisorLoop, persistRequest } from '../src/supervisor/loop.mjs'
import { acquireSingletonLock, releaseSingletonLock, parseArgs } from '../src/supervisor/main.mjs'
import { createPaths } from '../src/shared/paths.mjs'
import { createRestartRequest } from '../src/shared/timing.mjs'
import { readJson, writeJsonAtomic } from '../src/shared/fs-store.mjs'

const T = 1_700_000_000_000

function makeHarness(t, overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sup-loop-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const paths = createPaths(tmp)
  const logs = []
  const clock = {
    t: overrides.start ?? T,
    now() { return clock.t },
    set(v) { clock.t = v },
    advance(ms) { clock.t += Number(ms) || 0 },
  }
  const config = {
    pollIntervalMs: 300000,
    idleWindowMs: 300000,
    directGraceMs: 2000,
    heartbeatIntervalMs: 500,
    heartbeatStaleMs: 5000,
    readyTimeoutMs: 1000,
    target: { command: 'C:/fake/target.exe', args: ['--run'], cwd: tmp, env: {} },
    ...(overrides.config || {}),
  }
  const alive = new Set(overrides.alivePids ?? [1111, 2222, 3333])
  const isPidAlive = (pid) => alive.has(Number(pid))
  const calls = { kill: [], killStatus: [], waitDead: [], launch: [], waitReady: [], verify: [], focus: [] }
  const h = {
    tmp,
    paths,
    logs,
    clock,
    config,
    alive,
    calls,
    readyQueue: [],
    launchHandler: null,
    waitReadyHandler: null,
    verifyHandler: null,
    focusHandler: null,
    onLog: null,
  }
  const runner = {
    async killPidTree(pid) {
      calls.kill.push(pid)
      const req = readJson(paths.request, null)
      calls.killStatus.push(req ? req.status : null)
      alive.delete(Number(pid))
      return { ok: true, pid, method: 'fake', stillAlive: false, exitCode: 0, error: null }
    },
    async waitPidDead(pid) {
      calls.waitDead.push(pid)
      return !alive.has(Number(pid))
    },
    async launchTarget(target, opts) {
      calls.launch.push({ target, opts })
      if (typeof h.launchHandler === 'function') return await h.launchHandler(target, opts)
      return { pid: 3333 }
    },
    async waitForNewHeartbeat(args) {
      calls.waitReady.push(args)
      if (typeof h.waitReadyHandler === 'function') return await h.waitReadyHandler(args, h)
      if (h.readyQueue.length > 0) return h.readyQueue.shift()
      return null
    },
    async verifyProcessIdentity(pid, opts) {
      calls.verify.push({ pid, opts })
      if (typeof h.verifyHandler === 'function') return await h.verifyHandler(pid, opts)
      return { ok: true, image: opts?.expectedImage ?? 'target.exe', error: null }
    },
    async focusWindow(pid) {
      calls.focus.push(pid)
      if (typeof h.focusHandler === 'function') return await h.focusHandler(pid)
      return { ok: true, pid, method: 'fake-focus', error: null }
    },
  }
  h.helperCalls = calls
  h.runner = runner
  h.writeHeartbeat = (over = {}) => {
    const hb = {
      version: 1,
      bootId: 'boot-old',
      hostPid: 1111,
      parentPid: 5678,
      killPid: 1111,
      targetKind: 'cli',
      startedAt: clock.now(),
      updatedAt: clock.now(),
      activeCount: 0,
      activeAgents: [],
      runningJobs: [],
      lastActivityAt: clock.now(),
      quietSince: clock.now(),
      ...over,
    }
    writeJsonAtomic(paths.heartbeat, hb)
    return hb
  }
  h.writeRequest = (req) => writeJsonAtomic(paths.request, req)
  h.readRequest = () => readJson(paths.request, null)
  h.makeLoop = (opts = {}) => {
    const { config: cfgOverride, ...rest } = opts
    return createSupervisorLoop({
      homeDir: tmp,
      env: {},
      now: clock.now,
      paths,
      config: { ...config, ...(cfgOverride || {}) },
      runner,
      log: (event) => {
        logs.push(event)
        if (typeof h.onLog === 'function') h.onLog(event)
      },
      sleep: async (ms) => { clock.t += Number(ms) || 0 },
      isPidAlive,
      tickMs: 50,
      readyPollMs: 50,
      readyHeartbeatPollMs: 10,
      killTimeoutMs: 100,
      ...rest,
    })
  }
  return h
}

test('singleton lock: live holder blocks, dead pid and corrupt lock are taken over; release only by owner', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sup-lock-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const lockFile = path.join(dir, 'supervisor.lock')
  const readLock = () => readJson(lockFile, null)

  const a = acquireSingletonLock({ lockFile, pid: 4242, startedAt: 100, isPidAlive: (pid) => pid === 4242 })
  assert.equal(a.acquired, true)
  assert.equal(a.replacedStale, false)
  assert.deepEqual(readLock(), { pid: 4242, startedAt: 100 })

  const b = acquireSingletonLock({ lockFile, pid: 4343, startedAt: 200, isPidAlive: (pid) => pid === 4242 })
  assert.equal(b.acquired, false)
  assert.equal(b.holderPid, 4242)
  assert.equal(readLock().pid, 4242)

  assert.equal(releaseSingletonLock({ lockFile, pid: 4343 }), false)
  assert.equal(readLock().pid, 4242)
  assert.equal(releaseSingletonLock({ lockFile, pid: 4242 }), true)
  assert.equal(fs.existsSync(lockFile), false)

  // dead holder pid -> takeover
  writeJsonAtomic(lockFile, { pid: 9999, startedAt: 150 })
  const c = acquireSingletonLock({ lockFile, pid: 5555, startedAt: 300, isPidAlive: (pid) => pid === 5555 })
  assert.equal(c.acquired, true)
  assert.equal(c.replacedStale, true)
  assert.equal(c.staleReason, 'dead-pid')
  assert.equal(c.previousHolder.pid, 9999)
  assert.equal(readLock().pid, 5555)
  releaseSingletonLock({ lockFile, pid: 5555 })

  // corrupt lock file -> takeover
  fs.writeFileSync(lockFile, '{not-json', 'utf8')
  const d = acquireSingletonLock({ lockFile, pid: 6666, startedAt: 400, isPidAlive: (pid) => pid === 6666 })
  assert.equal(d.acquired, true)
  assert.equal(d.replacedStale, true)
  assert.equal(d.staleReason, 'corrupt')
  assert.equal(readLock().pid, 6666)

  assert.deepEqual(parseArgs(['--home', 'C:/tmp/home']), { home: 'C:/tmp/home' })
  assert.deepEqual(parseArgs(['--home=C:/tmp/home2']), { home: 'C:/tmp/home2' })
  assert.deepEqual(parseArgs([]), { home: null })
})

test('direct: wait while active; restarting persisted before kill; launch; old heartbeat ignored until new boot; completed', async (t) => {
  const h = makeHarness(t, { start: T })
  h.writeHeartbeat({ updatedAt: T, activeCount: 1, activeAgents: [{ id: 's1', origin: 'root' }], quietSince: null, lastActivityAt: T })
  const req = createRestartRequest({
    id: 'req-direct',
    requestedBy: 's1',
    createdAt: T,
    config: h.config,
    activeAgents: [{ id: 's1', origin: 'root' }],
  })
  assert.equal(req.mode, 'direct')
  h.writeRequest(req)
  const loop = h.makeLoop()

  await loop.tick()
  assert.equal(h.readRequest().status, 'pending')
  assert.equal(h.calls.kill.length, 0)
  assert.equal(loop.getState().phase, 'idle')
  assert.ok(h.logs.some((e) => e.event === 'tick.wait' && e.reason === 'active'))

  // caller goes idle; quiet long enough for directGraceMs
  h.clock.set(T + 3000)
  h.writeHeartbeat({ updatedAt: T + 3000, activeCount: 0, activeAgents: [], quietSince: T, lastActivityAt: T })
  const oldHb = { bootId: 'boot-old', hostPid: 2222, killPid: 1111, updatedAt: T + 3000, activeCount: 0 }
  const newHb = { bootId: 'boot-new', hostPid: 2222, updatedAt: T + 3000, activeCount: 0 }
  h.readyQueue.push(oldHb, newHb)

  await loop.tick()
  const afterFirst = h.readRequest()
  assert.equal(afterFirst.status, 'restarting')
  assert.equal(afterFirst.polls.length, 0)
  assert.equal(afterFirst.nextPollAt, null)
  assert.equal(afterFirst.restart.attempt, 1)
  assert.equal(afterFirst.restart.startedAt, T + 3000)
  assert.equal(afterFirst.restart.oldHostPid, 1111)
  assert.equal(afterFirst.restart.oldBootId, 'boot-old')
  assert.equal(afterFirst.restart.killedPid, 1111)
  assert.equal(afterFirst.restart.newHostPid, null)
  assert.equal(afterFirst.restart.launchPid, 3333)
  assert.equal(afterFirst.restart.launchStartedAt, T + 3000)
  assert.equal(loop.getState().phase, 'restarting')
  assert.equal(loop.getState().stage, 'ready')
  assert.equal(loop.getState().launchPid, 3333)
  assert.deepEqual(h.calls.kill, [1111])
  assert.equal(h.calls.killStatus[0], 'restarting', 'restarting must be persisted before kill')
  assert.equal(h.calls.verify.length, 1)
  assert.equal(h.calls.verify[0].pid, 1111)
  assert.equal(h.calls.verify[0].opts.expectedImage, 'target.exe')
  assert.equal(h.calls.launch.length, 1)
  assert.equal(h.calls.waitReady.length, 1)
  assert.equal(h.calls.waitReady[0].oldBootId, 'boot-old')
  assert.equal(h.calls.waitReady[0].launchStartedAt, T + 3000)
  assert.equal(h.logs.some((e) => e.event === 'ready'), false, 'old bootId heartbeat must not be ready')

  // second tick sees the new boot
  await loop.tick()
  const done = h.readRequest()
  assert.equal(done.status, 'completed')
  assert.equal(done.restart.newHostPid, 2222)
  assert.equal(done.restart.newBootId, 'boot-new')
  assert.equal(done.restart.completedAt, T + 3000)
  assert.equal(done.restart.error, null)
  assert.equal(done.finishedAt, T + 3000)
  assert.equal(loop.getState().phase, 'idle')
  assert.equal(h.calls.kill.length, 1)
  assert.equal(h.calls.launch.length, 1)

  const idxDecision = h.logs.findIndex((e) => e.event === 'decision')
  const idxKill = h.logs.findIndex((e) => e.event === 'kill')
  const idxKillDone = h.logs.findIndex((e) => e.event === 'kill.done')
  const idxLaunch = h.logs.findIndex((e) => e.event === 'launch')
  const idxReady = h.logs.findIndex((e) => e.event === 'ready')
  assert.ok(idxDecision >= 0 && idxDecision < idxKill, 'decision logged before kill')
  assert.deepEqual(h.calls.focus, [3333])
  assert.ok(h.logs.some((e) => e.event === 'window.focus' && e.ok === true && e.pid === 3333))
  assert.ok(idxKill < idxKillDone && idxKillDone < idxLaunch && idxLaunch < idxReady)

  // idempotent: repeated ticks never re-kill or re-launch
  await loop.tick()
  await loop.tick()
  assert.equal(h.calls.kill.length, 1)
  assert.equal(h.calls.launch.length, 1)
  assert.equal(h.readRequest().status, 'completed')
  assert.equal(h.logs.filter((e) => e.event === 'decision').length, 1)
})

test('window placement: capture before kill, persist part of the request, restore after ready', async (t) => {
  const h = makeHarness(t, { start: T })
  h.writeHeartbeat({ updatedAt: T, activeCount: 1, activeAgents: [{ id: 's1', origin: 'root' }], quietSince: null, lastActivityAt: T })
  const req = createRestartRequest({
    id: 'req-window',
    requestedBy: 's1',
    createdAt: T,
    config: h.config,
    activeAgents: [{ id: 's1', origin: 'root' }],
  })
  h.writeRequest(req)
  const captureCalls = []
  const restoreCalls = []
  h.runner.captureWindow = async (pid) => {
    captureCalls.push(pid)
    return {
      ok: true,
      schema: 'dsh-auto-restart.window.v1',
      pid,
      rect: { left: -7, top: -7, right: 2759, bottom: 1129 },
      normalRect: { left: 728, top: 150, right: 2023, bottom: 979 },
      showCmd: 3,
      maximized: true,
      minimized: false,
      capturedAt: '2026-12-22T12:00:00.000Z',
    }
  }
  h.runner.restoreWindow = async (snapshot, opts) => {
    restoreCalls.push({ snapshot, opts })
    return {
      ok: true,
      focusOk: true,
      placementAttempted: true,
      placementOk: true,
      method: 'SetForegroundWindow',
      pid: opts.launchPid,
      attempts: 2,
      waitedMs: 150,
    }
  }
  const loop = h.makeLoop()
  await loop.tick()
  assert.equal(h.readRequest().status, 'pending')

  h.clock.set(T + 3000)
  h.writeHeartbeat({ updatedAt: T + 3000, activeCount: 0, activeAgents: [], quietSince: T, lastActivityAt: T })
  h.readyQueue.push(
    { bootId: 'boot-old', hostPid: 2222, killPid: 1111, updatedAt: T + 3000, activeCount: 0 },
    { bootId: 'boot-new', hostPid: 2222, updatedAt: T + 3000, activeCount: 0 },
  )
  await loop.tick()
  await loop.tick()
  const done = h.readRequest()
  assert.equal(done.status, 'completed')
  assert.deepEqual(captureCalls, [1111])
  assert.ok(done.restart.window)
  assert.equal(done.restart.window.showCmd, 3)
  assert.equal(done.restart.window.maximized, true)
  assert.equal(done.restart.window.normalRect.left, 728)
  assert.equal(done.restart.window.title, undefined)
  assert.equal(restoreCalls.length, 1)
  assert.equal(restoreCalls[0].opts.launchPid, 3333)
  assert.equal(restoreCalls[0].opts.hostPid, 2222)
  assert.equal(restoreCalls[0].opts.timeoutMs, 30000)
  assert.equal(restoreCalls[0].opts.pollMs, 250)
  assert.equal(restoreCalls[0].snapshot.normalRect.left, 728)
  const idxCapture = h.logs.findIndex((e) => e.event === 'window.capture')
  const idxKill = h.logs.findIndex((e) => e.event === 'kill')
  assert.ok(idxCapture >= 0 && idxCapture < idxKill, 'window snapshot is captured before kill')
  assert.ok(h.logs.some((e) => e.event === 'window.capture' && e.ok === true && e.maximized === true))
  assert.ok(h.logs.some((e) => e.event === 'window.restore' && e.ok === true && e.focusOk === true && e.placementOk === true))
  assert.ok(h.logs.some((e) => e.event === 'window.focus' && e.ok === true && e.placementOk === true))
  assert.equal(h.calls.focus.length, 0, 'legacy AppActivate path is not called when restoreWindow exists')
})

test('deferred: await-poll; due poll records activity once across concurrent/sequential ticks; idle window; restart', async (t) => {
  const h = makeHarness(t, { start: T })
  h.writeHeartbeat({ updatedAt: T, activeCount: 1, activeAgents: [{ id: 's1' }, { id: 's2' }], quietSince: null, lastActivityAt: T })
  const req = createRestartRequest({
    id: 'req-deferred',
    requestedBy: 's1',
    createdAt: T,
    config: h.config,
    activeAgents: [{ id: 's1' }, { id: 's2' }],
  })
  assert.equal(req.mode, 'deferred')
  assert.equal(req.nextPollAt, T + 300000)
  h.writeRequest(req)
  h.waitReadyHandler = (args, harness) => ({
    bootId: 'boot-new',
    hostPid: 2222,
    updatedAt: harness.clock.now(),
    activeCount: 0,
  })
  const loop = h.makeLoop()

  // before the first poll point: no poll, no kill
  h.clock.set(T + 100000)
  h.writeHeartbeat({ updatedAt: T + 100000, activeCount: 1, activeAgents: [{ id: 's1' }], quietSince: null })
  await loop.tick()
  assert.equal(h.readRequest().polls.length, 0)
  assert.equal(h.readRequest().nextPollAt, T + 300000)
  assert.equal(h.calls.kill.length, 0)
  assert.ok(h.logs.some((e) => e.event === 'tick.wait' && e.reason === 'await-poll'))

  // due: activity -> poll recorded, nextPollAt advanced; two ticks must not duplicate poll.index
  h.clock.set(T + 300000)
  h.writeHeartbeat({ updatedAt: T + 300000, activeCount: 1, activeAgents: [{ id: 's2', origin: 'root' }], quietSince: null })
  await Promise.all([loop.tick(), loop.tick()])
  await loop.tick()
  let current = h.readRequest()
  assert.equal(current.polls.length, 1)
  assert.equal(current.polls[0].index, 1)
  assert.equal(current.polls[0].decision, 'wait')
  assert.equal(current.polls[0].reason, 'activity')
  assert.equal(current.polls[0].activeCount, 1)
  assert.equal(current.polls[0].runningJobs, 0)
  assert.equal(current.polls[0].at, T + 300000)
  assert.equal(current.nextPollAt, T + 600000)
  assert.equal(h.calls.kill.length, 0)
  assert.equal(h.logs.filter((e) => e.event === 'poll').length, 1)
  assert.equal(current.status, 'pending')

  // due again: quiet but idle window not met -> wait poll, next grid point
  h.clock.set(T + 600000)
  h.writeHeartbeat({ updatedAt: T + 600000, activeCount: 0, activeAgents: [], quietSince: T + 400000, lastActivityAt: T + 400000 })
  await loop.tick()
  current = h.readRequest()
  assert.equal(current.polls.length, 2)
  assert.equal(current.polls[1].index, 2)
  assert.equal(current.polls[1].decision, 'wait')
  assert.equal(current.polls[1].reason, 'idle-window-not-met')
  assert.equal(current.nextPollAt, T + 900000)
  assert.equal(h.calls.kill.length, 0)

  // due again: idle window met -> restart poll + restarting -> kill -> launch -> ready -> completed
  h.clock.set(T + 900000)
  h.writeHeartbeat({ updatedAt: T + 900000, activeCount: 0, activeAgents: [], quietSince: T + 400000, lastActivityAt: T + 400000 })
  await loop.tick()
  const done = h.readRequest()
  assert.equal(done.status, 'completed')
  assert.equal(done.polls.length, 3)
  assert.equal(done.polls[2].index, 3)
  assert.equal(done.polls[2].decision, 'restart')
  assert.equal(done.polls[2].reason, 'idle-window-met')
  assert.equal(done.nextPollAt, null)
  assert.equal(done.restart.startedAt, T + 900000)
  assert.equal(done.restart.oldHostPid, 1111)
  assert.equal(done.restart.oldBootId, 'boot-old')
  assert.equal(done.restart.killedPid, 1111)
  assert.equal(done.restart.newHostPid, 2222)
  assert.equal(done.restart.newBootId, 'boot-new')
  assert.equal(done.restart.completedAt, T + 900000)
  assert.equal(done.finishedAt, T + 900000)
  assert.deepEqual(h.calls.kill, [1111])
  assert.equal(h.calls.launch.length, 1)
  const pollLogs = h.logs.filter((e) => e.event === 'poll')
  assert.equal(pollLogs.length, 3)
  assert.equal(pollLogs[2].decision, 'restart')
  assert.equal(loop.getState().phase, 'idle')
})

test('terminal requests (cancelled/superseded/completed/failed) are ignored', async (t) => {
  const h = makeHarness(t, { start: T })
  h.writeHeartbeat({ updatedAt: T, activeCount: 0, quietSince: T - 10000, lastActivityAt: T - 10000 })
  const loop = h.makeLoop()
  for (const status of ['cancelled', 'superseded', 'completed', 'failed']) {
    const base = createRestartRequest({
      id: 'req-' + status,
      requestedBy: 's1',
      createdAt: T,
      config: h.config,
      activeAgents: [],
    })
    const req = { ...base, status, finishedAt: T }
    h.writeRequest(req)
    await loop.tick()
    assert.equal(h.readRequest().status, status)
    assert.deepEqual(h.readRequest(), req)
  }
  assert.equal(h.calls.kill.length, 0)
  assert.equal(h.calls.launch.length, 0)
  assert.equal(h.logs.filter((e) => e.event === 'decision').length, 0)
  fs.rmSync(h.paths.request, { force: true })
  await loop.tick()
  assert.equal(h.calls.kill.length, 0)
})

test('ready timeout marks request failed with READY_TIMEOUT and does not retry', async (t) => {
  const h = makeHarness(t, { start: T, config: { readyTimeoutMs: 100 } })
  h.writeHeartbeat({ updatedAt: T, activeCount: 0, quietSince: T - 5000, lastActivityAt: T - 5000 })
  h.writeRequest(createRestartRequest({
    id: 'req-timeout',
    requestedBy: 's1',
    createdAt: T - 5000,
    config: h.config,
    activeAgents: [],
  }))
  const loop = h.makeLoop()
  await loop.tick()
  assert.equal(h.readRequest().status, 'restarting')
  assert.equal(loop.getState().stage, 'ready')
  assert.equal(h.calls.launch.length, 1)
  assert.equal(h.calls.waitReady.length, 1)

  h.clock.advance(200)
  await loop.tick()
  const req = h.readRequest()
  assert.equal(req.status, 'failed')
  assert.equal(req.error, 'READY_TIMEOUT')
  assert.equal(req.restart.error, 'READY_TIMEOUT')
  assert.equal(req.finishedAt, T + 200)
  assert.equal(loop.getState().phase, 'idle')
  assert.ok(h.logs.some((e) => e.event === 'failed' && e.error === 'READY_TIMEOUT' && e.stage === 'ready'))

  await loop.tick()
  assert.equal(h.calls.kill.length, 1)
  assert.equal(h.calls.launch.length, 1)
  assert.equal(h.readRequest().status, 'failed')
})

test('launch failure marks request failed with LAUNCH_FAILED and logs failed', async (t) => {
  const h = makeHarness(t, { start: T })
  h.writeHeartbeat({ updatedAt: T, activeCount: 0, quietSince: T - 5000, lastActivityAt: T - 5000 })
  h.writeRequest(createRestartRequest({
    id: 'req-launchfail',
    requestedBy: 's1',
    createdAt: T - 5000,
    config: h.config,
    activeAgents: [],
  }))
  h.launchHandler = async () => { throw new Error('spawn exploded') }
  const loop = h.makeLoop()
  await loop.tick()
  const req = h.readRequest()
  assert.equal(req.status, 'failed')
  assert.match(req.error, /^LAUNCH_FAILED:.*spawn exploded/)
  assert.equal(req.restart.error, req.error)
  assert.equal(req.finishedAt, T)
  assert.equal(h.calls.kill.length, 1)
  assert.equal(h.calls.launch.length, 1)
  assert.equal(loop.getState().phase, 'idle')
  assert.ok(h.logs.some((e) => e.event === 'failed' && /LAUNCH_FAILED/.test(e.error)))
  await loop.tick()
  assert.equal(h.calls.launch.length, 1)
  assert.equal(h.readRequest().status, 'failed')
})

test('missing or invalid target marks request failed with NO_TARGET without throwing', async (t) => {
  for (const target of [null, { command: '' }, { command: 'x', args: 'not-an-array' }]) {
    const h = makeHarness(t, { start: T, config: { target } })
    h.writeHeartbeat({ updatedAt: T, activeCount: 0, quietSince: T - 5000, lastActivityAt: T - 5000 })
    h.writeRequest(createRestartRequest({
      id: 'req-notarget',
      requestedBy: 's1',
      createdAt: T - 5000,
      config: h.config,
      activeAgents: [],
    }))
    const loop = h.makeLoop()
    await loop.tick()
    const req = h.readRequest()
    assert.equal(req.status, 'failed')
    assert.equal(req.error, 'NO_TARGET')
    assert.equal(req.finishedAt, T)
    assert.equal(h.calls.kill.length, 0)
    assert.equal(h.calls.launch.length, 0)
    assert.equal(loop.getState().phase, 'idle')
    assert.ok(h.logs.some((e) => e.event === 'failed' && e.error === 'NO_TARGET'))
  }
})

test('loop with real runner.waitForNewHeartbeat reads heartbeat.json and waits for a new boot', async (t) => {
  const h = makeHarness(t, { start: T })
  h.writeHeartbeat({ updatedAt: T, activeCount: 0, quietSince: T - 5000, lastActivityAt: T - 5000, bootId: 'boot-old', hostPid: 1111, killPid: 1111 })
  h.writeRequest(createRestartRequest({
    id: 'req-real-ready',
    requestedBy: 's1',
    createdAt: T - 5000,
    config: h.config,
    activeAgents: [],
  }))
  const partialRunner = {
    killPidTree: h.runner.killPidTree,
    waitPidDead: h.runner.waitPidDead,
    launchTarget: h.runner.launchTarget,
    verifyProcessIdentity: h.runner.verifyProcessIdentity,
  }
  const loop = h.makeLoop({ runner: partialRunner, readyPollMs: 100, readyHeartbeatPollMs: 50 })
  await loop.tick()
  const still = h.readRequest()
  assert.equal(still.status, 'restarting')
  assert.equal(loop.getState().phase, 'restarting')
  assert.equal(loop.getState().stage, 'ready')
  assert.equal(h.calls.waitReady.length, 0, 'real runner is used, fake waitReady not called')
  assert.ok(h.clock.now() >= T + 100, 'real runner polled heartbeat file with fake clock')

  h.writeHeartbeat({
    bootId: 'boot-new',
    hostPid: 2222,
    killPid: 2222,
    updatedAt: T,
    activeCount: 0,
    activeAgents: [],
    quietSince: T,
    lastActivityAt: T,
  })
  await loop.tick()
  const done = h.readRequest()
  assert.equal(done.status, 'completed')
  assert.equal(done.restart.newHostPid, 2222)
  assert.equal(done.restart.newBootId, 'boot-new')
  assert.equal(done.restart.completedAt, h.clock.now())
  assert.ok(h.logs.some((e) => e.event === 'ready' && e.newBootId === 'boot-new'))
})

test('run/stop: loop ticks in background and stop resolves run()', async (t) => {
  const h = makeHarness(t, { start: T })
  h.writeHeartbeat({ updatedAt: T, activeCount: 0, quietSince: T - 5000, lastActivityAt: T - 5000 })
  h.writeRequest(createRestartRequest({
    id: 'req-run',
    requestedBy: 's1',
    createdAt: T - 5000,
    config: h.config,
    activeAgents: [],
  }))
  h.readyQueue.push({ bootId: 'boot-new', hostPid: 2222, updatedAt: T, activeCount: 0 })
  let resolveReady
  const ready = new Promise((resolve) => { resolveReady = resolve })
  h.onLog = (event) => { if (event.event === 'ready') resolveReady() }
  const loop = h.makeLoop({
    tickMs: 5,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, 2)),
  })
  const runPromise = loop.run()
  assert.equal(loop.getState().running, true)
  let timer
  try {
    await Promise.race([
      ready,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('run() did not reach ready in time')), 2000)
        if (typeof timer.unref === 'function') timer.unref()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
  loop.stop()
  await runPromise
  assert.equal(loop.getState().running, false)
  assert.equal(loop.getState().stopped, true)
  assert.equal(h.readRequest().status, 'completed')
  assert.equal(h.calls.kill.length, 1)
  assert.equal(h.calls.launch.length, 1)
})

function makeRestartingRequest(h, id, restartOverrides = {}) {
  const base = createRestartRequest({
    id,
    requestedBy: 's1',
    createdAt: h.clock.now() - 5000,
    config: h.config,
    activeAgents: [],
  })
  return {
    ...base,
    status: 'restarting',
    nextPollAt: null,
    polls: [],
    finishedAt: null,
    restart: {
      ...base.restart,
      startedAt: h.clock.now(),
      oldHostPid: 1111,
      oldBootId: 'boot-old',
      killedPid: 1111,
      launchPid: null,
      launchStartedAt: null,
      newHostPid: null,
      newBootId: null,
      completedAt: null,
      error: null,
      ...restartOverrides,
    },
  }
}

test('ARCH-01 recovery: restarting with old host dead resumes at launch→ready→completed', async (t) => {
  const h = makeHarness(t, { start: T, alivePids: [2222, 3333] })
  h.writeHeartbeat({ bootId: 'boot-old', hostPid: 1111, killPid: 1111, updatedAt: T, activeCount: 0, quietSince: T })
  h.writeRequest(makeRestartingRequest(h, 'req-rec-dead', { startedAt: T }))
  h.readyQueue.push({ bootId: 'boot-new', hostPid: 2222, updatedAt: T, activeCount: 0 })
  const loop = h.makeLoop()
  await loop.tick()
  const done = h.readRequest()
  assert.equal(done.status, 'completed')
  assert.equal(done.restart.oldHostPid, 1111)
  assert.equal(done.restart.oldBootId, 'boot-old')
  assert.equal(done.restart.killedPid, 1111)
  assert.equal(done.restart.launchPid, 3333)
  assert.equal(done.restart.launchStartedAt, T)
  assert.equal(done.restart.newHostPid, 2222)
  assert.equal(done.restart.newBootId, 'boot-new')
  assert.equal(done.restart.completedAt, T)
  assert.equal(done.restart.error, null)
  assert.equal(done.finishedAt, T)
  assert.equal(h.calls.kill.length, 0)
  assert.equal(h.calls.verify.length, 0)
  assert.equal(h.calls.launch.length, 1)
  assert.equal(h.calls.waitReady.length, 1)
  const resume = h.logs.find((e) => e.event === 'recover.resume')
  assert.ok(resume, 'recover.resume logged')
  assert.equal(resume.stage, 'launch')
  assert.ok(h.logs.some((e) => e.event === 'ready' && e.newBootId === 'boot-new'))
  assert.equal(loop.getState().phase, 'idle')
})

test('ARCH-01 recovery: restarting with new heartbeat already ready completes without kill/launch', async (t) => {
  const h = makeHarness(t, { start: T })
  h.writeHeartbeat({ bootId: 'boot-new', hostPid: 2222, killPid: 2222, updatedAt: T, activeCount: 0, quietSince: T })
  h.writeRequest(makeRestartingRequest(h, 'req-rec-ready', { startedAt: T - 1000 }))
  const loop = h.makeLoop()
  await loop.tick()
  const done = h.readRequest()
  assert.equal(done.status, 'completed')
  assert.equal(done.restart.newHostPid, 2222)
  assert.equal(done.restart.newBootId, 'boot-new')
  assert.equal(done.restart.completedAt, T)
  assert.equal(done.restart.error, null)
  assert.equal(done.error, null)
  assert.equal(done.finishedAt, T)
  assert.equal(done.restart.oldHostPid, 1111)
  assert.equal(done.restart.launchPid, null)
  assert.equal(h.calls.kill.length, 0)
  assert.equal(h.calls.verify.length, 0)
  assert.equal(h.calls.launch.length, 0)
  assert.equal(h.calls.waitReady.length, 0)
  const recovered = h.logs.find((e) => e.event === 'recover.completed')
  assert.ok(recovered, 'recover.completed logged')
  assert.equal(recovered.newHostPid, 2222)
  assert.equal(recovered.newBootId, 'boot-new')
  assert.equal(loop.getState().phase, 'idle')
})

test('ARCH-01 recovery: restarting with old host alive and dead persisted launchPid kills→launches→completes', async (t) => {
  const h = makeHarness(t, { start: T })
  h.writeHeartbeat({ bootId: 'boot-old', hostPid: 1111, killPid: 1111, updatedAt: T, activeCount: 0, quietSince: T })
  h.writeRequest(makeRestartingRequest(h, 'req-rec-alive', {
    startedAt: T,
    launchPid: 4444,
    launchStartedAt: T - 500,
  }))
  h.readyQueue.push({ bootId: 'boot-new', hostPid: 2222, updatedAt: T, activeCount: 0 })
  const loop = h.makeLoop()
  await loop.tick()
  const done = h.readRequest()
  assert.equal(done.status, 'completed')
  assert.deepEqual(h.calls.kill, [1111])
  assert.equal(h.calls.killStatus[0], 'restarting')
  assert.equal(h.calls.verify.length, 1)
  assert.equal(h.calls.verify[0].pid, 1111)
  assert.equal(h.calls.verify[0].opts.expectedImage, 'target.exe')
  assert.equal(h.calls.launch.length, 1)
  assert.equal(done.restart.launchPid, 3333)
  assert.equal(done.restart.launchStartedAt, T)
  assert.equal(done.restart.newHostPid, 2222)
  assert.equal(done.restart.newBootId, 'boot-new')
  const resume = h.logs.find((e) => e.event === 'recover.resume')
  assert.ok(resume)
  assert.equal(resume.stage, 'kill')
  assert.ok(h.logs.some((e) => e.event === 'kill'))
  assert.ok(h.logs.some((e) => e.event === 'ready'))
})

test('ARCH-01 recovery: restarting with live persisted launchPid waits for new heartbeat without relaunch', async (t) => {
  const h = makeHarness(t, { start: T })
  h.writeHeartbeat({ bootId: 'boot-old', hostPid: 1111, killPid: 1111, updatedAt: T, activeCount: 0, quietSince: T })
  h.writeRequest(makeRestartingRequest(h, 'req-rec-wait', {
    startedAt: T - 1000,
    launchPid: 3333,
    launchStartedAt: T - 500,
  }))
  const loop = h.makeLoop()
  await loop.tick()
  let cur = h.readRequest()
  assert.equal(cur.status, 'restarting')
  assert.equal(loop.getState().phase, 'restarting')
  assert.equal(loop.getState().stage, 'ready')
  assert.equal(loop.getState().launchPid, 3333)
  assert.equal(loop.getState().launchStartedAt, T - 500)
  assert.equal(loop.getState().readyDeadline, T + 500)
  assert.equal(h.calls.kill.length, 0)
  assert.equal(h.calls.verify.length, 0)
  assert.equal(h.calls.launch.length, 0)
  assert.equal(h.calls.waitReady.length, 1)
  assert.equal(h.calls.waitReady[0].oldBootId, 'boot-old')
  assert.equal(h.calls.waitReady[0].launchStartedAt, T - 500)
  const resume = h.logs.find((e) => e.event === 'recover.resume')
  assert.ok(resume)
  assert.equal(resume.stage, 'ready')

  // second tick still waiting: must not relaunch
  await loop.tick()
  assert.equal(h.calls.launch.length, 0)
  assert.equal(h.calls.kill.length, 0)
  assert.equal(h.calls.waitReady.length, 2)
  assert.equal(h.readRequest().status, 'restarting')

  // new boot heartbeat arrives -> completed while reusing persisted launchPid
  h.readyQueue.push({ bootId: 'boot-new', hostPid: 2222, updatedAt: T - 500, activeCount: 0 })
  await loop.tick()
  const done = h.readRequest()
  assert.equal(done.status, 'completed')
  assert.equal(done.restart.launchPid, 3333)
  assert.equal(done.restart.launchStartedAt, T - 500)
  assert.equal(done.restart.newHostPid, 2222)
  assert.equal(done.restart.newBootId, 'boot-new')
  assert.equal(done.restart.completedAt, T)
  assert.equal(done.finishedAt, T)
  assert.equal(h.calls.launch.length, 0)
  assert.equal(h.calls.kill.length, 0)
})

test('SEC-1: heartbeat bootId change aborts kill and fails request with IDENTITY_MISMATCH', async (t) => {
  const h = makeHarness(t, { start: T })
  // bootId differs from oldBootId, hostPid is dead -> recovery enters kill (old killedPid alive)
  h.writeHeartbeat({ bootId: 'boot-other', hostPid: 9999, killPid: 9999, updatedAt: T, activeCount: 0, quietSince: T })
  h.writeRequest(makeRestartingRequest(h, 'req-hb-changed', { startedAt: T }))
  const loop = h.makeLoop()
  await loop.tick()
  const req = h.readRequest()
  assert.equal(req.status, 'failed')
  assert.equal(req.error, 'IDENTITY_MISMATCH: heartbeat changed')
  assert.equal(req.restart.error, 'IDENTITY_MISMATCH: heartbeat changed')
  assert.equal(req.finishedAt, T)
  assert.equal(h.calls.kill.length, 0)
  assert.equal(h.calls.verify.length, 0)
  assert.equal(h.calls.launch.length, 0)
  const mismatch = h.logs.find((e) => e.event === 'identity.mismatch')
  assert.ok(mismatch, 'identity.mismatch logged')
  assert.equal(mismatch.reason, 'heartbeat')
  assert.ok(h.logs.some((e) => e.event === 'failed' && e.error === 'IDENTITY_MISMATCH: heartbeat changed'))
  assert.equal(loop.getState().phase, 'idle')
})

test('SEC-1: process image mismatch aborts kill and logs identity.mismatch', async (t) => {
  const h = makeHarness(t, { start: T })
  h.writeHeartbeat({ updatedAt: T, activeCount: 0, quietSince: T - 5000, lastActivityAt: T - 5000 })
  h.writeRequest(createRestartRequest({
    id: 'req-img-mismatch',
    requestedBy: 's1',
    createdAt: T - 5000,
    config: h.config,
    activeAgents: [],
  }))
  h.verifyHandler = async () => ({
    ok: false,
    image: 'notepad.exe',
    error: 'IMAGE_MISMATCH: expected target.exe, got notepad.exe',
  })
  const loop = h.makeLoop()
  await loop.tick()
  const req = h.readRequest()
  assert.equal(req.status, 'failed')
  assert.match(req.error, /^IDENTITY_MISMATCH: IMAGE_MISMATCH/)
  assert.equal(req.finishedAt, T)
  assert.equal(h.calls.verify.length, 1)
  assert.equal(h.calls.kill.length, 0)
  assert.equal(h.calls.launch.length, 0)
  const mismatch = h.logs.find((e) => e.event === 'identity.mismatch')
  assert.ok(mismatch, 'identity.mismatch logged')
  assert.equal(mismatch.reason, 'image')
  assert.equal(mismatch.expectedImage, 'target.exe')
  assert.equal(mismatch.image, 'notepad.exe')
  assert.ok(h.logs.some((e) => e.event === 'failed' && /^IDENTITY_MISMATCH: IMAGE_MISMATCH/.test(e.error)))
  assert.equal(loop.getState().phase, 'idle')
})


test('human-input guard: recent typing holds direct restart, then restart proceeds once idle', async (t) => {
  const h = makeHarness(t, { start: T })
  h.clock.set(T + 3000)
  h.writeHeartbeat({ updatedAt: T + 3000, activeCount: 0, activeAgents: [], quietSince: T, lastActivityAt: T })
  const req = createRestartRequest({
    id: 'req-human-input',
    requestedBy: 's1',
    createdAt: T,
    config: h.config,
    activeAgents: [],
  })
  assert.equal(req.mode, 'direct')
  h.writeRequest(req)
  let idleValue = 1200
  let queries = 0
  const loop = h.makeLoop({ humanInputIdleMs: async () => { queries++; return idleValue } })

  await loop.tick()
  assert.equal(h.readRequest().status, 'pending', 'recent keyboard input must hold the restart')
  assert.equal(h.calls.kill.length, 0)
  assert.equal(loop.getState().phase, 'idle')
  assert.equal(queries, 1)
  assert.equal(h.logs.filter((e) => e.event === 'tick.wait' && e.reason === 'human-input').length, 1)

  // Still typing two seconds later: no kill, no duplicate wait spam.
  h.clock.set(T + 5000)
  h.writeHeartbeat({ updatedAt: T + 5000, activeCount: 0, activeAgents: [], quietSince: T, lastActivityAt: T })
  await loop.tick()
  assert.equal(h.readRequest().status, 'pending')
  assert.equal(h.calls.kill.length, 0)
  assert.equal(queries, 2)
  assert.equal(h.logs.filter((e) => e.event === 'tick.wait' && e.reason === 'human-input').length, 1)

  // Human has been idle for 6 seconds: the held restart proceeds.
  idleValue = 6000
  h.readyQueue.push(
    { bootId: 'boot-old', hostPid: 2222, killPid: 1111, updatedAt: T + 5000, activeCount: 0 },
    { bootId: 'boot-new', hostPid: 2222, updatedAt: T + 5000, activeCount: 0 },
  )
  await loop.tick()
  assert.equal(h.readRequest().status, 'restarting')
  assert.equal(h.calls.kill.length, 1)
  assert.equal(queries, 3)
})


test('human-busy lease: fresh busy=true holds restart, then busy=false proceeds', async (t) => {
  const h = makeHarness(t, { start: T })
  h.clock.set(T + 3000)
  h.writeHeartbeat({ updatedAt: T + 3000, activeCount: 0, activeAgents: [], quietSince: T, lastActivityAt: T })
  const req = createRestartRequest({
    id: 'req-human-busy',
    requestedBy: 's1',
    createdAt: T,
    config: h.config,
    activeAgents: [],
  })
  assert.equal(req.mode, 'direct')
  h.writeRequest(req)
  writeJsonAtomic(h.paths.humanBusy, { busy: true, updatedAt: T + 3000 })
  const loop = h.makeLoop()

  await loop.tick()
  assert.equal(h.readRequest().status, 'pending')
  assert.equal(h.calls.kill.length, 0)
  assert.equal(h.logs.filter((e) => e.event === 'tick.wait' && e.reason === 'human-busy').length, 1)

  h.clock.set(T + 5000)
  h.writeHeartbeat({ updatedAt: T + 5000, activeCount: 0, activeAgents: [], quietSince: T, lastActivityAt: T })
  writeJsonAtomic(h.paths.humanBusy, { busy: true, updatedAt: T + 5000 })
  await loop.tick()
  assert.equal(h.readRequest().status, 'pending')
  assert.equal(h.calls.kill.length, 0)
  assert.equal(h.logs.filter((e) => e.event === 'tick.wait' && e.reason === 'human-busy').length, 1)

  writeJsonAtomic(h.paths.humanBusy, { busy: false, updatedAt: T + 5000 })
  h.readyQueue.push(
    { bootId: 'boot-old', hostPid: 2222, killPid: 1111, updatedAt: T + 5000, activeCount: 0 },
    { bootId: 'boot-new', hostPid: 2222, updatedAt: T + 5000, activeCount: 0 },
  )
  await loop.tick()
  assert.equal(h.readRequest().status, 'restarting')
  assert.equal(h.calls.kill.length, 1)
})
