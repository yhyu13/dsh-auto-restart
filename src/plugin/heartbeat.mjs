import { randomUUID } from 'node:crypto'
import { DEFAULTS, PLUGIN_VERSION } from '../shared/constants.mjs'
import { createPaths } from '../shared/paths.mjs'
import { writeJsonAtomic } from '../shared/fs-store.mjs'
import { normalizeActiveAgents, collectRunningJobs, computeActivity } from '../shared/activity.mjs'
import { deriveTargetFromProcess } from './target.mjs'

function positive(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function errorText(error) {
  if (!error) return 'unknown-error'
  if (typeof error === 'string') return error
  return error.message || error.code || String(error)
}

/** Read a Cordis service from ctx.get(name) or ctx[name]. Never throws. */
export function getService(ctx, name) {
  if (!ctx) return null
  try {
    if (typeof ctx.get === 'function') {
      let value
      try { value = ctx.get(name) } catch { value = undefined }
      if (value !== undefined && value !== null) return value
    }
  } catch { /* ignore */ }
  try {
    const value = ctx[name]
    return value === undefined ? null : value
  } catch {
    return null
  }
}

/**
 * Observe current activity from agents/jobs services.
 * Any missing/throwing service degrades gracefully (jobs=false) and never throws.
 */
export async function observeActivity(ctx, now = Date.now()) {
  let agentList = []
  const agentsService = getService(ctx, 'agents')
  if (agentsService && typeof agentsService.list === 'function') {
    try {
      const list = await Promise.resolve(agentsService.list())
      if (Array.isArray(list)) agentList = list
    } catch {
      agentList = []
    }
  }
  const activeAgents = normalizeActiveAgents(agentList)

  const jobsService = getService(ctx, 'jobs')
  let jobsOk = !!(jobsService && typeof jobsService.list === 'function')
  const jobLists = []
  if (jobsOk) {
    for (const agent of agentList) {
      const id = typeof agent?.id === 'string'
        ? agent.id
        : (typeof agent?.session?.id === 'string' ? agent.session.id : null)
      if (!id) continue
      try {
        const list = await Promise.resolve(jobsService.list(id))
        if (Array.isArray(list)) jobLists.push(list)
      } catch {
        jobsOk = false
      }
    }
    try {
      const list = await Promise.resolve(jobsService.list())
      if (Array.isArray(list)) jobLists.push(list)
    } catch {
      jobsOk = false
    }
  }
  const runningJobs = collectRunningJobs(jobLists)
  const sessionController = getService(ctx, 'sessionController')
  const services = {
    jobs: jobsOk,
    sessionController: !!(sessionController && typeof sessionController.prompt === 'function'),
  }
  return { activeAgents, runningJobs, services }
}

/**
 * Heartbeat tracker: periodically writes heartbeat.json with activity state.
 * Returns { start, stop, snapshot, writeNow }.
 */
export function createHeartbeatTracker({
  ctx,
  homeDir,
  env = process.env,
  paths,
  config,
  bootId,
  version = PLUGIN_VERSION,
  log,
  now = Date.now,
  derivedTarget,
} = {}) {
  const resolvedPaths = paths ?? createPaths(homeDir)
  const effectiveBootId = typeof bootId === 'string' && bootId !== '' ? bootId : randomUUID()
  const startedAt = typeof now === 'function' ? now() : Date.now()
  const nowFn = typeof now === 'function' ? now : () => Date.now()
  const heartbeatIntervalMs = positive(config?.heartbeatIntervalMs, DEFAULTS.heartbeatIntervalMs)

  let targetInfo = derivedTarget
  if (!targetInfo) {
    try {
      targetInfo = deriveTargetFromProcess()
    } catch {
      targetInfo = { kind: 'cli', killPid: process.pid }
    }
  }
  const targetKind = targetInfo?.kind ?? targetInfo?.target?.kind ?? 'cli'
  const derivedKillPid = Number(targetInfo?.killPid)
  const killPid = Number.isInteger(derivedKillPid) && derivedKillPid > 0 ? derivedKillPid : process.pid

  let prev = { lastActivityAt: null, quietSince: null }
  let cached = null
  let timer = null
  let offStatus = null
  let stopped = false
  let lastWriteErrorLogged = false

  const emit = (event, fields = {}) => {
    try {
      if (typeof log === 'function') log(event, fields)
    } catch { /* ignore */ }
  }

  function buildSnapshot(activity, ts) {
    return {
      version: 1,
      bootId: effectiveBootId,
      hostPid: process.pid,
      parentPid: process.ppid,
      killPid,
      targetKind,
      startedAt,
      updatedAt: ts,
      pluginVersion: version,
      activeAgents: activity.activeAgents,
      runningJobs: activity.runningJobs,
      activeCount: activity.activeCount,
      lastActivityAt: activity.lastActivityAt,
      quietSince: activity.quietSince,
      services: activity.services,
    }
  }

  async function writeNow(reason = 'manual') {
    const ts = nowFn()
    try {
      const observed = await observeActivity(ctx, ts)
      const activity = computeActivity(observed.activeAgents, observed.runningJobs, prev, ts)
      prev = { lastActivityAt: activity.lastActivityAt, quietSince: activity.quietSince }
      const snapshot = buildSnapshot({ ...activity, services: observed.services }, ts)
      writeJsonAtomic(resolvedPaths.heartbeat, snapshot)
      cached = snapshot
      lastWriteErrorLogged = false
      return snapshot
    } catch (error) {
      if (!lastWriteErrorLogged) {
        lastWriteErrorLogged = true
        emit('heartbeat.write_failed', { reason, error: errorText(error) })
      }
      return cached
    }
  }

  function start() {
    if (stopped) return { started: false, stopped: true }
    if (timer) return { started: true, already: true }
    try {
      const initial = writeNow('start')
      if (initial && typeof initial.catch === 'function') initial.catch(() => {})
    } catch { /* ignore */ }
    timer = setInterval(() => {
      if (!stopped) writeNow('interval').catch(() => {})
    }, heartbeatIntervalMs)
    if (typeof timer.unref === 'function') timer.unref()
    if (ctx && typeof ctx.on === 'function') {
      try {
        const handler = () => {
          if (!stopped) writeNow('agent/status').catch(() => {})
        }
        const result = ctx.on('agent/status', handler)
        if (typeof result === 'function') {
          offStatus = result
        } else {
          offStatus = () => {
            try {
              if (typeof ctx.off === 'function') ctx.off('agent/status', handler)
              else if (typeof ctx.removeListener === 'function') ctx.removeListener('agent/status', handler)
            } catch { /* ignore */ }
          }
        }
      } catch (error) {
        emit('heartbeat.listen_failed', { error: errorText(error) })
      }
    }
    return { started: true }
  }

  function stop() {
    if (stopped) return
    stopped = true
    if (timer) {
      try { clearInterval(timer) } catch { /* ignore */ }
      timer = null
    }
    if (offStatus) {
      try { offStatus() } catch { /* ignore */ }
      offStatus = null
    }
  }

  function snapshot() {
    if (!cached) return null
    return {
      ...cached,
      activeAgents: cached.activeAgents.map((a) => ({ ...a })),
      runningJobs: cached.runningJobs.map((j) => ({ ...j })),
      services: { ...cached.services },
    }
  }

  return {
    start,
    stop,
    snapshot,
    writeNow,
    get bootId() { return effectiveBootId },
    get startedAt() { return startedAt },
    heartbeatIntervalMs,
  }
}
