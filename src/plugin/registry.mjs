import { randomUUID } from 'node:crypto'
import { DEFAULTS } from '../shared/constants.mjs'
import { createPaths } from '../shared/paths.mjs'
import { mutateJsonFile, readJson } from '../shared/fs-store.mjs'

export const REGISTRY_STATUSES = Object.freeze(['pending', 'resuming', 'resumed', 'failed', 'cancelled'])
export const REGISTRY_TERMINAL_STATUSES = Object.freeze(['resumed', 'failed', 'cancelled'])
const STATUS_SET = new Set(REGISTRY_STATUSES)
const TERMINAL_SET = new Set(REGISTRY_TERMINAL_STATUSES)
const PROMPT_SUMMARY_LIMIT = 200

export function registryError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function nonEmptyStringOrNull(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

export function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' && raw.id.trim() !== '' ? raw.id : null
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim() !== '' ? raw.sessionId : null
  if (!id || !sessionId) return null
  return {
    id,
    requestId: nonEmptyStringOrNull(raw.requestId),
    sessionId,
    continuePrompt: typeof raw.continuePrompt === 'string' ? raw.continuePrompt : '',
    cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
    createdBy: nonEmptyStringOrNull(raw.createdBy),
    status: STATUS_SET.has(raw.status) ? raw.status : 'pending',
    attempts: Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
    resumedAt: finiteOrNull(raw.resumedAt),
    hostPid: finiteOrNull(raw.hostPid),
    bootId: nonEmptyStringOrNull(raw.bootId),
    error: typeof raw.error === 'string' ? raw.error : null,
  }
}

export function normalizeRegistry(raw) {
  const list = Array.isArray(raw?.entries) ? raw.entries : (Array.isArray(raw) ? raw : [])
  const entries = []
  const seen = new Set()
  for (const item of list) {
    const entry = normalizeEntry(item)
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  return { version: 1, entries }
}

function cloneEntry(entry) {
  return entry ? { ...entry } : null
}

function resolveLimit(value, fallback = DEFAULTS.registryMaxEntries) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function resolveMaxChars(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULTS.continuePromptMaxChars
}

function validateSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw registryError('INVALID_SESSION', 'sessionId must be a non-empty string')
  }
}

function validatePrompt(continuePrompt, maxPromptChars) {
  if (typeof continuePrompt !== 'string' || continuePrompt.trim() === '') {
    throw registryError('INVALID_PROMPT', 'continuePrompt must be a non-empty string')
  }
  const max = resolveMaxChars(maxPromptChars)
  if (continuePrompt.length > max) {
    throw registryError('PROMPT_TOO_LONG', `continuePrompt exceeds ${max} characters (${continuePrompt.length})`)
  }
}

function validateOptionalRequestId(requestId) {
  if (requestId === null || requestId === undefined) return null
  if (typeof requestId !== 'string' || requestId.trim() === '') {
    throw registryError('INVALID_REQUEST_ID', 'requestId must be a non-empty string or null')
  }
  return requestId
}

/**
 * Trim a registry to maxEntries (default 100). Oldest terminal entries
 * (resumed/failed/cancelled) are removed first; active entries are kept when
 * possible, and only if still over the limit are the oldest remaining dropped.
 */
export function trimRegistry(registry, maxEntries = DEFAULTS.registryMaxEntries) {
  const limit = resolveLimit(maxEntries)
  const entries = Array.isArray(registry?.entries) ? registry.entries.slice() : []
  if (entries.length <= limit) return { version: 1, entries }
  while (entries.length > limit) {
    let oldest = -1
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (!entry || !TERMINAL_SET.has(entry.status)) continue
      if (oldest === -1 || (entry.createdAt || 0) < (entries[oldest].createdAt || 0)) oldest = i
    }
    if (oldest === -1) break
    entries.splice(oldest, 1)
  }
  while (entries.length > limit) {
    let oldest = 0
    for (let i = 1; i < entries.length; i++) {
      if ((entries[i].createdAt || 0) < (entries[oldest].createdAt || 0)) oldest = i
    }
    entries.splice(oldest, 1)
  }
  return { version: 1, entries }
}

async function updateRegistry(homeDir, mutate, { maxEntries } = {}) {
  const paths = createPaths(homeDir)
  let outcome = null
  await mutateJsonFile(
    paths.registry,
    (current) => {
      const registry = normalizeRegistry(current)
      const result = mutate(registry)
      if (!result) return undefined
      const entries = Array.isArray(result.entries) ? result.entries : registry.entries
      const next = trimRegistry({ version: 1, entries }, maxEntries ?? DEFAULTS.registryMaxEntries)
      outcome = result.result === undefined ? next : result.result
      return next
    },
    { fallback: null },
  )
  return outcome
}

export function loadRegistry(homeDir) {
  const paths = createPaths(homeDir)
  return normalizeRegistry(readJson(paths.registry, null))
}

/**
 * Register (or update) a pending resume entry.
 * Same sessionId + requestId + pending updates continuePrompt in place.
 * Returns the saved entry.
 */
export async function registerResume(
  homeDir,
  {
    sessionId,
    continuePrompt,
    cwd,
    createdBy = null,
    requestId = null,
    maxPromptChars = DEFAULTS.continuePromptMaxChars,
    maxEntries = DEFAULTS.registryMaxEntries,
    now = Date.now(),
  } = {},
) {
  validateSessionId(sessionId)
  validatePrompt(continuePrompt, maxPromptChars)
  const reqId = validateOptionalRequestId(requestId)
  let saved = null
  await updateRegistry(
    homeDir,
    (registry) => {
      const entries = registry.entries.map((entry) => ({ ...entry }))
      const existing = entries.find(
        (entry) => entry.status === 'pending' && entry.sessionId === sessionId && (entry.requestId ?? null) === reqId,
      )
      if (existing) {
        existing.continuePrompt = continuePrompt
        if (cwd !== undefined) existing.cwd = typeof cwd === 'string' ? cwd : null
        if (createdBy !== undefined && createdBy !== null) existing.createdBy = createdBy
        saved = cloneEntry(existing)
        return { entries, result: saved }
      }
      const entry = {
        id: `res-${randomUUID()}`,
        requestId: reqId,
        sessionId,
        continuePrompt,
        cwd: typeof cwd === 'string' ? cwd : null,
        createdAt: Number.isFinite(now) ? now : Date.now(),
        createdBy: typeof createdBy === 'string' && createdBy !== '' ? createdBy : null,
        status: 'pending',
        attempts: 0,
        resumedAt: null,
        hostPid: null,
        bootId: null,
        error: null,
      }
      entries.push(entry)
      saved = cloneEntry(entry)
      return { entries, result: saved }
    },
    { maxEntries },
  )
  return saved
}

/**
 * Attach pending unbound entries created by the same caller to requestId.
 * Only entries with requestId === null, status === 'pending', and createdBy === options.createdBy
 * are attached (prevents one session from hijacking another session's registration).
 * Returns count attached.
 */
export async function attachUnboundEntries(homeDir, requestId, { createdBy, maxEntries } = {}) {
  if (typeof requestId !== 'string' || requestId.trim() === '') {
    throw registryError('INVALID_REQUEST_ID', 'requestId must be a non-empty string')
  }
  if (typeof createdBy !== 'string' || createdBy.trim() === '') {
    throw registryError('INVALID_CREATED_BY', 'createdBy is required to attach unbound entries')
  }
  let count = 0
  await updateRegistry(
    homeDir,
    (registry) => {
      let changed = false
      const entries = registry.entries.map((entry) => {
        if (entry.requestId === null && entry.status === 'pending' && entry.createdBy === createdBy) {
          changed = true
          count += 1
          return { ...entry, requestId }
        }
        return entry
      })
      if (!changed) return undefined
      return { entries }
    },
    { maxEntries },
  )
  return count
}

/**
 * Cancel pending entries bound to requestId. Returns count cancelled.
 * With { clearRequestId: true } the cancelled entries no longer reference the
 * cancelled/superseded request (used when a pending request is superseded).
 */
export async function cancelRequestEntries(homeDir, requestId, reason = null, { maxEntries, clearRequestId = false } = {}) {
  if (typeof requestId !== 'string' || requestId.trim() === '') {
    throw registryError('INVALID_REQUEST_ID', 'requestId must be a non-empty string')
  }
  let count = 0
  await updateRegistry(
    homeDir,
    (registry) => {
      let changed = false
      const entries = registry.entries.map((entry) => {
        if (entry.status === 'pending' && entry.requestId === requestId) {
          changed = true
          count += 1
          return {
            ...entry,
            ...(clearRequestId ? { requestId: null } : {}),
            status: 'cancelled',
            error: reason !== null && reason !== undefined ? String(reason) : entry.error,
          }
        }
        return entry
      })
      if (!changed) return undefined
      return { entries }
    },
    { maxEntries },
  )
  return count
}

/**
 * Atomically claim entries for this boot.
 * Condition: entry.requestId === request.id AND (pending OR (resuming && hostPid differs)).
 * Claimed entries become resuming with attempts+1.
 */
export async function claimEntriesForBoot(homeDir, request, { bootId = null, hostPid = null } = {}, options = {}) {
  const requestId = request && typeof request === 'object' ? request.id : undefined
  if (typeof requestId !== 'string' || requestId.trim() === '') return []
  const claimed = []
  await updateRegistry(
    homeDir,
    (registry) => {
      let changed = false
      const entries = registry.entries.map((entry) => {
        const matchesRequest = entry.requestId === requestId
        const claimablePending = entry.status === 'pending'
        const claimableResuming = entry.status === 'resuming' && entry.hostPid !== hostPid
        if (!matchesRequest || (!claimablePending && !claimableResuming)) return entry
        changed = true
        const updated = {
          ...entry,
          status: 'resuming',
          bootId: bootId ?? null,
          hostPid: hostPid ?? null,
          attempts: (Number.isInteger(entry.attempts) ? entry.attempts : 0) + 1,
          error: null,
        }
        claimed.push(cloneEntry(updated))
        return updated
      })
      if (!changed) return undefined
      return { entries, result: claimed }
    },
    { maxEntries: options.maxEntries },
  )
  return claimed
}

export async function markResumed(
  homeDir,
  entryId,
  { bootId = null, hostPid = null, now = Date.now() } = {},
  options = {},
) {
  let updated = null
  await updateRegistry(
    homeDir,
    (registry) => {
      let found = false
      const entries = registry.entries.map((entry) => {
        if (entry.id !== entryId) return entry
        found = true
        const next = {
          ...entry,
          status: 'resumed',
          resumedAt: Number.isFinite(now) ? now : Date.now(),
          bootId: bootId ?? null,
          hostPid: hostPid ?? null,
          error: null,
        }
        updated = cloneEntry(next)
        return next
      })
      if (!found) return undefined
      return { entries, result: updated }
    },
    { maxEntries: options.maxEntries },
  )
  return updated
}

export async function markFailed(
  homeDir,
  entryId,
  { error = null, bootId = null, hostPid = null } = {},
  options = {},
) {
  let updated = null
  await updateRegistry(
    homeDir,
    (registry) => {
      let found = false
      const entries = registry.entries.map((entry) => {
        if (entry.id !== entryId) return entry
        found = true
        const message = error === null || error === undefined
          ? 'unknown-error'
          : (typeof error === 'string' ? error : (error?.message || String(error)))
        const next = {
          ...entry,
          status: 'failed',
          error: message,
          bootId: bootId ?? null,
          hostPid: hostPid ?? null,
        }
        updated = cloneEntry(next)
        return next
      })
      if (!found) return undefined
      return { entries, result: updated }
    },
    { maxEntries: options.maxEntries },
  )
  return updated
}

/** Increment attempts for a resuming entry during an in-boot retry. Returns the updated entry or null. */
export async function bumpAttempt(homeDir, entryId, { bootId = null, hostPid = null } = {}, options = {}) {
  let updated = null
  await updateRegistry(
    homeDir,
    (registry) => {
      let found = false
      const entries = registry.entries.map((entry) => {
        if (entry.id !== entryId) return entry
        found = true
        const next = {
          ...entry,
          attempts: (Number.isInteger(entry.attempts) ? entry.attempts : 0) + 1,
          ...(bootId !== null && bootId !== undefined ? { bootId } : {}),
          ...(hostPid !== null && hostPid !== undefined ? { hostPid } : {}),
        }
        updated = cloneEntry(next)
        return next
      })
      if (!found) return undefined
      return { entries, result: updated }
    },
    { maxEntries: options.maxEntries },
  )
  return updated
}

export function truncatePrompt(value, max = PROMPT_SUMMARY_LIMIT) {
  if (typeof value !== 'string') return ''
  return value.length > max ? value.slice(0, max) : value
}

export function summarizeRegistry(registry) {
  const normalized = normalizeRegistry(registry)
  const counts = { pending: 0, resuming: 0, resumed: 0, failed: 0, cancelled: 0 }
  for (const entry of normalized.entries) counts[entry.status] += 1
  return {
    pending: counts.pending,
    resuming: counts.resuming,
    resumed: counts.resumed,
    failed: counts.failed,
    cancelled: counts.cancelled,
    entries: normalized.entries.map((entry) => ({
      id: entry.id,
      requestId: entry.requestId,
      sessionId: entry.sessionId,
      status: entry.status,
      resumedAt: entry.resumedAt,
      error: entry.error,
      continuePrompt: truncatePrompt(entry.continuePrompt, PROMPT_SUMMARY_LIMIT),
    })),
  }
}