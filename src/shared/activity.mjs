import { JOB_ACTIVE_STATUSES } from './constants.mjs'

/** Normalize live Agent objects (or plain descriptors) into heartbeat activity rows. */
export function normalizeActiveAgents(agents) {
  const out = []
  for (const a of agents || []) {
    if (!a || typeof a !== 'object') continue
    const status = a.status
    if (status !== 'running') continue
    const id = typeof a.id === 'string' ? a.id : (typeof a.session?.id === 'string' ? a.session.id : undefined)
    if (!id) continue
    const origin = a.session?.header?.origin ?? a.header?.origin ?? a.origin ?? 'root'
    out.push({ id, origin })
  }
  return out
}

/** Dedupe jobs from one or more lists and keep only running/stopping ones. */
export function collectRunningJobs(jobLists) {
  const seen = new Map()
  for (const list of jobLists || []) {
    if (!Array.isArray(list)) continue
    for (const job of list) {
      if (!job || typeof job !== 'object' || !job.id) continue
      if (!JOB_ACTIVE_STATUSES.has(job.status)) continue
      seen.set(job.id, {
        id: job.id,
        kind: job.kind ?? null,
        owner: typeof job.owner === 'string' ? job.owner : (typeof job.ownerId === 'string' ? job.ownerId : null),
      })
    }
  }
  return [...seen.values()]
}

/**
 * Fold a fresh observation into the previous activity totals.
 * lastActivityAt advances while active; quietSince is set at the moment activity reaches 0.
 */
export function computeActivity(activeAgents, runningJobs, prev = {}, now = Date.now()) {
  const activeCount = activeAgents.length
  const prevQuiet = typeof prev.quietSince === 'number' ? prev.quietSince : null
  const prevLast = typeof prev.lastActivityAt === 'number' ? prev.lastActivityAt : null
  if (activeCount > 0) {
    return {
      activeAgents,
      runningJobs,
      activeCount,
      lastActivityAt: now,
      quietSince: null,
    }
  }
  return {
    activeAgents,
    runningJobs,
    activeCount: 0,
    lastActivityAt: prevLast ?? now,
    quietSince: prevQuiet ?? now,
  }
}

export function countActivity(heartbeat) {
  return Number.isFinite(heartbeat?.activeCount) ? heartbeat.activeCount : 0
}
