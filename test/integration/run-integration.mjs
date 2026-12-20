import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..', '..')
const fakeHost = path.join(here, 'fake-host.mjs')
const supervisorMain = path.join(pkgRoot, 'src', 'supervisor', 'main.mjs')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-integration-'))
const homeDir = path.join(temp, 'auto-restart')
fs.mkdirSync(homeDir, { recursive: true })
const keep = process.env.INTEGRATION_KEEP === '1'
const cleanEnv = { ...process.env }
for (const k of Object.keys(cleanEnv)) if (k.startsWith('DSH_AUTO_RESTART_')) delete cleanEnv[k]
const children = []

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }
function readJson(file, fb = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fb } }
function writeJsonAtomic(file, value) {
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}
function isAlive(pid) { try { process.kill(Number(pid), 0); return true } catch (e) { return e && e.code === 'EPERM' } }
async function waitFor(desc, fn, timeoutMs = 20000, pollMs = 50) {
  const start = Date.now()
  let last
  while (Date.now() - start < timeoutMs) {
    try { const v = await fn(); if (v) return v } catch (e) { last = e }
    await sleep(pollMs)
  }
  throw new Error('TIMEOUT waiting for ' + desc + (last ? ' (' + last.message + ')' : ''))
}
function spawnOrphanSupervisor() {
  const comspec = process.env.ComSpec || 'cmd.exe'
  const inner = 'start "" /b "' + process.execPath + '" "' + supervisorMain + '" --home "' + homeDir + '"'
  const child = spawn(comspec, ['/d', '/s', '/c', inner], {
    detached: true, stdio: 'ignore', windowsHide: true, env: cleanEnv, windowsVerbatimArguments: true,
  })
  child.unref()
  return child
}
function startFakeHost() {
  const child = spawn(process.execPath, [fakeHost, homeDir], { stdio: 'ignore', windowsHide: true, env: cleanEnv })
  children.push(child)
  return child
}
function killPid(pid) {
  if (!pid || !isAlive(pid)) return
  spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' })
}

const checks = []
function check(id, cond, detail = '') {
  checks.push({ id, ok: Boolean(cond), detail })
  console.log((cond ? 'PASS ' : 'FAIL ') + id + (detail ? ' :: ' + detail : ''))
  if (!cond) throw new Error('CHECK FAILED: ' + id + ' ' + detail)
}

let supervisorPid = null
let host1Pid = null
let host2Pid = null
let host3Pid = null
try {
  // config: short timings for the test
  writeJsonAtomic(path.join(homeDir, 'config.json'), {
    version: 1, pollIntervalMs: 700, idleWindowMs: 600, directGraceMs: 250,
    heartbeatIntervalMs: 60, heartbeatStaleMs: 3000, readyTimeoutMs: 10000,
    target: { command: process.execPath, args: [fakeHost, homeDir], cwd: temp, env: {} },
  })
  writeJsonAtomic(path.join(homeDir, 'control.json'), { activeCount: 1, activeAgents: [{ id: 's1', origin: 'root' }], runningJobs: [] })

  // 1) orphan supervisor + initial fake host (simulating DSH already running)
  spawnOrphanSupervisor()
  await waitFor('supervisor.lock', () => {
    const lock = readJson(path.join(homeDir, 'supervisor.lock'))
    return lock && isAlive(lock.pid) ? lock : null
  }, 10000)
  supervisorPid = readJson(path.join(homeDir, 'supervisor.lock')).pid
  check('supervisor_alive', isAlive(supervisorPid), 'pid=' + supervisorPid)

  host1Pid = startFakeHost().pid
  const hb1 = await waitFor('first heartbeat', () => {
    const hb = readJson(path.join(homeDir, 'heartbeat.json'))
    return hb && hb.hostPid === host1Pid ? hb : null
  }, 8000)
  check('initial_host_ready', hb1 && hb1.activeCount === 1, 'host1=' + host1Pid + ' boot=' + hb1.bootId.slice(0, 8))

  // 2) direct request: active first, then idle -> restart after grace
  const now0 = Date.now()
  writeJsonAtomic(path.join(homeDir, 'request.json'), {
    version: 1, id: 'req-direct', status: 'pending', mode: 'direct',
    createdAt: now0, requestedBy: 's1', reason: 'integration direct',
    otherActiveAtRequest: 0, activeAtRequest: 1, pollIntervalMs: 700, idleWindowMs: 600, directGraceMs: 250,
    polls: [], nextPollAt: null,
    restart: { attempt: 1, startedAt: null, oldHostPid: null, oldBootId: null, killedPid: null, newHostPid: null, newBootId: null, completedAt: null, error: null },
    finishedAt: null,
  })
  await sleep(300)
  let r = readJson(path.join(homeDir, 'request.json'))
  check('direct_waits_while_active', r.status === 'pending' && isAlive(host1Pid), 'status=' + r.status)
  // drop activity (quietSince is set by fake host at transition)
  writeJsonAtomic(path.join(homeDir, 'control.json'), { activeCount: 0, activeAgents: [], runningJobs: [] })
  const completedDirect = await waitFor('direct restart completed', () => {
    const req = readJson(path.join(homeDir, 'request.json'))
    const hb = readJson(path.join(homeDir, 'heartbeat.json'))
    return req && req.id === 'req-direct' && req.status === 'completed' && hb && hb.bootId !== hb1.bootId && isAlive(hb.hostPid) ? { req, hb } : null
  }, 15000)
  host2Pid = completedDirect.hb.hostPid
  children.push({ pid: host2Pid })
  check('direct_killed_old_host', !isAlive(host1Pid), 'old=' + host1Pid)
  check('direct_new_host_booted', host2Pid !== host1Pid && completedDirect.req.restart.newBootId === completedDirect.hb.bootId, 'new=' + host2Pid)
  check('direct_request_fields', completedDirect.req.restart.oldHostPid === host1Pid && completedDirect.req.restart.killedPid === host1Pid && completedDirect.req.restart.completedAt > 0, 'completedAt=' + completedDirect.req.restart.completedAt)
  check('supervisor_survived_direct', isAlive(supervisorPid), 'pid=' + supervisorPid)

  // 3) deferred request: set active before request, poll records activity, idle then restart at a later poll
  writeJsonAtomic(path.join(homeDir, 'control.json'), { activeCount: 1, activeAgents: [{ id: 'other', origin: 'root' }], runningJobs: [] })
  await waitFor('heartbeat active=1', () => {
    const hb = readJson(path.join(homeDir, 'heartbeat.json'))
    return hb && hb.activeCount === 1 ? hb : null
  }, 5000)
  const now2 = Date.now()
  writeJsonAtomic(path.join(homeDir, 'request.json'), {
    version: 1, id: 'req-deferred', status: 'pending', mode: 'deferred',
    createdAt: now2, requestedBy: 's1', reason: 'integration deferred',
    otherActiveAtRequest: 1, activeAtRequest: 2, pollIntervalMs: 700, idleWindowMs: 600, directGraceMs: 250,
    polls: [], nextPollAt: now2 + 700,
    restart: { attempt: 1, startedAt: null, oldHostPid: null, oldBootId: null, killedPid: null, newHostPid: null, newBootId: null, completedAt: null, error: null },
    finishedAt: null,
  })
  const poll1 = await waitFor('first deferred poll while active', () => {
    const req = readJson(path.join(homeDir, 'request.json'))
    return req && req.id === 'req-deferred' && Array.isArray(req.polls) && req.polls.length >= 1 ? req : null
  }, 8000)
  const hbB = readJson(path.join(homeDir, 'heartbeat.json'))
  check('deferred_active_poll_recorded', poll1.polls[0].decision === 'wait' && poll1.polls[0].reason === 'activity' && poll1.status === 'pending' && hbB.bootId === completedDirect.hb.bootId, 'poll1=' + JSON.stringify({ decision: poll1.polls[0].decision, reason: poll1.polls[0].reason, active: poll1.polls[0].activeCount }))
  // activity ends right after poll 1; next polls: idle may not be met at poll 2, must restart at a poll once idle >= idleWindowMs
  writeJsonAtomic(path.join(homeDir, 'control.json'), { activeCount: 0, activeAgents: [], runningJobs: [] })
  const completedDeferred = await waitFor('deferred restart completed', () => {
    const req = readJson(path.join(homeDir, 'request.json'))
    const hb = readJson(path.join(homeDir, 'heartbeat.json'))
    return req && req.id === 'req-deferred' && req.status === 'completed' && hb && hb.bootId !== completedDirect.hb.bootId && isAlive(hb.hostPid) ? { req, hb } : null
  }, 20000)
  host3Pid = completedDeferred.hb.hostPid
  children.push({ pid: host3Pid })
  const lastPoll = completedDeferred.req.polls[completedDeferred.req.polls.length - 1]
  check('deferred_restart_only_at_poll', lastPoll.decision === 'restart' && lastPoll.reason === 'idle-window-met' && completedDeferred.req.polls.every((p, i) => i === completedDeferred.req.polls.length - 1 || p.decision === 'wait'), 'pollCount=' + completedDeferred.req.polls.length)
  check('deferred_old_host_killed', !isAlive(host2Pid), 'old=' + host2Pid + ' new=' + host3Pid)
  check('deferred_new_boot', host3Pid !== host2Pid && completedDeferred.req.restart.newBootId === completedDeferred.hb.bootId)
  check('supervisor_survived_deferred', isAlive(supervisorPid), 'pid=' + supervisorPid)

  // 4) logs contain expected events
  const slog = fs.readFileSync(path.join(homeDir, 'supervisor.log'), 'utf8').trim().split(/\r?\n/).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  const kinds = new Set(slog.map((e) => e.event))
  check('supervisor_log_events', kinds.has('supervisor.start') && kinds.has('kill') && kinds.has('launch') && kinds.has('ready') && slog.filter((e) => e.event === 'poll').length >= 2, 'events=' + [...kinds].join(','))

  console.log('INTEGRATION PASS checks=' + checks.length + ' temp=' + temp)
  fs.writeFileSync(path.join(temp, 'integration-result.json'), JSON.stringify({ ok: true, checks, supervisorPid, host1Pid, host2Pid, host3Pid }, null, 2))
  process.exitCode = 0
} catch (error) {
  console.error('INTEGRATION FAIL: ' + (error && error.stack ? error.stack : error))
  try {
    console.error('request=' + JSON.stringify(readJson(path.join(homeDir, 'request.json'))))
    console.error('heartbeat=' + JSON.stringify(readJson(path.join(homeDir, 'heartbeat.json'))))
    const log = path.join(homeDir, 'supervisor.log')
    if (fs.existsSync(log)) console.error('supervisor.log tail:\n' + fs.readFileSync(log, 'utf8').split(/\r?\n/).slice(-15).join('\n'))
  } catch {}
  process.exitCode = 1
} finally {
  for (const p of [host1Pid, host2Pid, host3Pid].filter(Boolean)) killPid(p)
  if (supervisorPid) killPid(supervisorPid)
  try { if (host2Pid && children.length) { /* no-op */ } } catch {}
  if (!keep) { try { fs.rmSync(temp, { recursive: true, force: true }) } catch {} }
  else console.log('kept temp: ' + temp)
}
