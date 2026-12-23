import { DEFAULTS, TERMINAL_REQUEST_STATUSES } from './constants.mjs'

export function isTerminalStatus(status) {
  return TERMINAL_REQUEST_STATUSES.includes(status)
}

export function isHeartbeatFresh(heartbeat, now, staleMs = DEFAULTS.heartbeatStaleMs) {
  if (!heartbeat || typeof heartbeat !== 'object') return false
  if (!Number.isFinite(heartbeat.updatedAt)) return false
  return now - heartbeat.updatedAt <= staleMs
}

/**
 * Decide direct vs deferred at request time.
 * @param {{callerSessionId?: string|null, activeAgents?: {id:string,origin?:string}[], runningJobs?: any[]}} input
 */
export function computeRequestMode({ callerSessionId = null, activeAgents = [], runningJobs = [] } = {}) {
  const caller = callerSessionId === null || callerSessionId === undefined ? null : String(callerSessionId)
  const others = caller === null
    ? activeAgents.slice()
    : activeAgents.filter((a) => a && a.id !== caller)
  const jobs = Array.isArray(runningJobs) ? runningJobs : []
  const mode = others.length === 0 && jobs.length === 0 ? 'direct' : 'deferred'
  return {
    mode,
    activeCount: activeAgents.length,
    otherActiveAgents: others.length,
    runningJobs: jobs.length,
  }
}

/**
 * Create a pending restart request object (data-model.md §3).
 */
export function createRestartRequest({
  id,
  requestedBy = null,
  reason = '',
  createdAt = Date.now(),
  config = {},
  activeAgents = [],
  runningJobs = [],
  manual = false,
} = {}) {
  if (!id || typeof id !== 'string') throw new Error('createRestartRequest: id is required')
  const pollIntervalMs = positiveOr(config.pollIntervalMs, DEFAULTS.pollIntervalMs)
  const idleWindowMs = positiveOr(config.idleWindowMs, DEFAULTS.idleWindowMs)
  const directGraceMs = positiveOr(config.directGraceMs, DEFAULTS.directGraceMs)
  const manualRequest = manual === true
  const decision = computeRequestMode({ callerSessionId: manualRequest ? null : requestedBy, activeAgents, runningJobs })
  const mode = decision.mode
  return {
    version: 1,
    id,
    status: 'pending',
    mode,
    manual: manualRequest,
    manualGraceMs: positiveOr(config.manualGraceMs, DEFAULTS.manualGraceMs),
    createdAt,
    requestedBy: requestedBy ?? null,
    reason: typeof reason === 'string' ? reason : '',
    otherActiveAtRequest: decision.otherActiveAgents,
    activeAtRequest: decision.activeCount,
    pollIntervalMs,
    idleWindowMs,
    directGraceMs,
    polls: [],
    nextPollAt: mode === 'deferred' ? createdAt + pollIntervalMs : null,
    restart: {
      attempt: 1,
      startedAt: null,
      oldHostPid: null,
      oldBootId: null,
      killedPid: null,
      newHostPid: null,
      newBootId: null,
      completedAt: null,
      error: null,
    },
    finishedAt: null,
  }
}

function positiveOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** Next poll grid point strictly after now (grid anchored at request.createdAt). */
export function nextPollGrid(request, now) {
  const interval = positiveOr(request.pollIntervalMs, DEFAULTS.pollIntervalMs)
  const anchor = Number.isFinite(request.createdAt) ? request.createdAt : now
  let n = Math.floor((now - anchor) / interval) + 1
  if (n < 1) n = 1
  let candidate = anchor + n * interval
  if (candidate <= now) candidate = now + interval
  return candidate
}

function quietSinceOf(request, heartbeat) {
  if (Number.isFinite(heartbeat?.quietSince)) return heartbeat.quietSince
  if (Number.isFinite(heartbeat?.lastActivityAt)) return heartbeat.lastActivityAt
  return request.createdAt
}

/**
 * Pure restart decision. Never mutates its inputs.
 *
 * Returns:
 *  none  — request is absent or not pending.
 *  wait  — keep waiting (reason: no-heartbeat | host-not-alive | active | grace | await-poll | idle-window-not-met).
 *  restart — execute restart now (reason: direct-grace-met | idle-window-met).
 *
 * recordPoll is present exactly when a deferred poll is due and evaluated; the caller MUST
 * append it to request.polls (dedupe by index) and persist nextPollAt when provided.
 */
export function evaluateRestart({ request, heartbeat, now = Date.now(), staleMs = DEFAULTS.heartbeatStaleMs, hostAlive } = {}) {
  if (!request || typeof request !== 'object' || request.status !== 'pending') {
    return { kind: 'none', reason: 'no-pending-request' }
  }
  const alive = hostAlive === undefined ? true : Boolean(hostAlive)
  const fresh = heartbeat !== null && heartbeat !== undefined && isHeartbeatFresh(heartbeat, now, staleMs)
  if (!fresh) return { kind: 'wait', reason: 'no-heartbeat' }
  if (!alive) return { kind: 'wait', reason: 'host-not-alive' }
  // Safety (ARCH-03): background jobs cannot be observed in this boot; never treat the host as idle.
  if (heartbeat.services && heartbeat.services.jobs === false) {
    return { kind: 'wait', reason: 'jobs-unavailable' }
  }

  const activeCount = Number.isFinite(heartbeat.activeCount) ? heartbeat.activeCount : 0
  const activeAgents = Array.isArray(heartbeat.activeAgents) ? heartbeat.activeAgents : []
  const runningJobs = Array.isArray(heartbeat.runningJobs) ? heartbeat.runningJobs : []
  const quietSince = quietSinceOf(request, heartbeat)

  if (request.manual === true) {
    const manualGrace = positiveOr(request.manualGraceMs, DEFAULTS.manualGraceMs)
    const createdAt = Number.isFinite(request.createdAt) ? request.createdAt : now
    if (now - createdAt < manualGrace) {
      return { kind: 'wait', reason: 'manual-grace', remainingMs: manualGrace - (now - createdAt) }
    }
  }

  if (request.mode === 'direct') {
    if (activeCount > 0) return { kind: 'wait', reason: 'active', activeCount }
    const grace = positiveOr(request.directGraceMs, DEFAULTS.directGraceMs)
    if (now - quietSince >= grace) return { kind: 'restart', reason: 'direct-grace-met' }
    return { kind: 'wait', reason: 'grace', remainingMs: grace - (now - quietSince) }
  }

  // deferred
  const interval = positiveOr(request.pollIntervalMs, DEFAULTS.pollIntervalMs)
  const due = Number.isFinite(request.nextPollAt)
    ? request.nextPollAt
    : (Number.isFinite(request.createdAt) ? request.createdAt + interval : now)
  if (now < due) return { kind: 'wait', reason: 'await-poll', nextPollAt: due }

  const index = (Array.isArray(request.polls) ? request.polls.length : 0) + 1
  const basePoll = {
    index,
    at: now,
    activeCount,
    activeAgents: activeAgents.map((a) => ({ id: a.id, origin: a.origin ?? 'root' })),
    runningJobs: runningJobs.length,
  }
  if (activeCount > 0) {
    return {
      kind: 'wait',
      reason: 'activity',
      poll: { ...basePoll, decision: 'wait', reason: 'activity' },
      nextPollAt: nextPollGrid(request, now),
    }
  }
  const idleMs = positiveOr(request.idleWindowMs, DEFAULTS.idleWindowMs)
  if (now - quietSince >= idleMs) {
    return {
      kind: 'restart',
      reason: 'idle-window-met',
      poll: { ...basePoll, decision: 'restart', reason: 'idle-window-met' },
      nextPollAt: null,
    }
  }
  return {
    kind: 'wait',
    reason: 'idle-window-not-met',
    poll: { ...basePoll, decision: 'wait', reason: 'idle-window-not-met' },
    nextPollAt: nextPollGrid(request, now),
  }
}

/** Apply a decision's poll record + nextPollAt to a request (returns a new object). */
export function applyDecisionToRequest(request, decision, { now = Date.now() } = {}) {
  if (!request || !decision) return request
  if (decision.kind === 'restart') {
    return {
      ...request,
      status: 'restarting',
      polls: decision.poll ? [...(request.polls || []), decision.poll] : (request.polls || []),
      nextPollAt: null,
      restart: {
        ...(request.restart || {}),
        startedAt: now,
        oldHostPid: null,
        oldBootId: null,
        killedPid: null,
      },
    }
  }
  if (!decision.poll) return request
  return {
    ...request,
    polls: [...(request.polls || []), decision.poll],
    nextPollAt: decision.nextPollAt === undefined ? request.nextPollAt ?? null : decision.nextPollAt,
  }
}

export function pollCount(request) {
  return Array.isArray(request?.polls) ? request.polls.length : 0
}
