import { randomUUID } from 'node:crypto'
import { RESUME_ACTIVE_REQUEST_STATUSES } from '../shared/constants.mjs'
import { createPaths } from '../shared/paths.mjs'
import { readJson, sleep as sharedSleep } from '../shared/fs-store.mjs'
import { getService as defaultGetService } from './heartbeat.mjs'
import {
  normalizeRegistry,
  claimEntriesForBoot,
  markResumed,
  markFailed,
  bumpAttempt,
} from './registry.mjs'

function formatFailure(error) {
  if (!error) return 'ERROR: unknown error'
  const code = typeof error.code === 'string' && error.code !== '' ? error.code : (error.name || 'ERROR')
  const message = error.message || String(error)
  const text = message.startsWith(code + ':') ? message : code + ': ' + message
  return text.slice(0, 500)
}

function looksLikeSignatureError(error) {
  if (!error) return false
  if (error instanceof TypeError || error instanceof RangeError) return true
  if (error.code === 'ERR_INVALID_ARG_TYPE' || error.code === 'ERR_MISSING_ARGS') return true
  const message = String(error.message || '')
  if (/\b(boom|failed|denied|not found|timeout|aborted)\b/i.test(message)) return false
  return /(argument|parameter|signal|signature|expected .* got|content|request)/i.test(message)
}

async function callPromptCompat(sessionController, request, signal) {
  try {
    return await sessionController.prompt(request, signal)
  } catch (firstError) {
    if (!looksLikeSignatureError(firstError)) throw firstError
    try {
      return await sessionController.prompt({ ...request, signal })
    } catch {
      try {
        return await sessionController.prompt(request)
      } catch {
        throw firstError
      }
    }
  }
}

async function deliverViaSessionController(sessionController, entry) {
  const request = {
    requestId: randomUUID(),
    sessionId: entry.sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: entry.continuePrompt }],
  }
  const signal = AbortSignal.timeout(30000)
  const result = await callPromptCompat(sessionController, request, signal)
  const accepted = result === true || result?.accepted === true || result?.ok === true
  if (!accepted) {
    const error = new Error('prompt was not accepted: ' + JSON.stringify(result))
    error.code = 'PROMPT_NOT_ACCEPTED'
    throw error
  }
  return 'sessionController'
}

function deepFreezeLocal(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreezeLocal(value[key])
  }
  return value
}

function localCreateUserMessage(input) {
  const base = { ...(input || {}), role: 'user', id: randomUUID() }
  const cloned = typeof structuredClone === 'function' ? structuredClone(base) : base
  return deepFreezeLocal(cloned)
}

async function resolveCreateUserMessage(options) {
  if (typeof options.createUserMessage === 'function') return options.createUserMessage
  if (typeof options.loadCreateUserMessage === 'function') {
    const mod = await options.loadCreateUserMessage()
    const fn = mod?.createUserMessage ?? mod?.default?.createUserMessage
    if (typeof fn !== 'function') {
      const error = new Error('createUserMessage is not exported by @deepseek-ai/dsh-llm')
      error.code = 'LLM_UNAVAILABLE'
      throw error
    }
    return fn
  }
  // Linked plugins run outside the host's node_modules, where a bare import of
  // the host-only package fails (ERR_MODULE_NOT_FOUND). Prefer the host helper when it
  // resolves, but fall back to an equivalent local constructor so resume never dies on
  // package resolution. createUserMessage is a pure structural helper: role/id/content/source.
  try {
    const mod = await import('@deepseek-ai/dsh-llm')
    const fn = mod?.createUserMessage ?? mod?.default?.createUserMessage
    if (typeof fn === 'function') return fn
  } catch { /* host-only package is not resolvable from the linked plugin dir */ }
  return localCreateUserMessage
}

async function deliverViaAgents(ctx, entry, options, getService) {
  const agents = getService(ctx, 'agents')
  if (!agents) {
    const error = new Error('agents service unavailable')
    error.code = 'SERVICE_UNAVAILABLE'
    throw error
  }
  const createUserMessage = await resolveCreateUserMessage(options)

  let agent = null
  if (typeof agents.get === 'function') {
    try { agent = agents.get(entry.sessionId) } catch { agent = null }
  }
  if (!agent) {
    if (typeof agents.resume !== 'function') {
      const error = new Error('agents.get and agents.resume are unavailable')
      error.code = 'AGENT_UNAVAILABLE'
      throw error
    }
    let selection
    try {
      const defaultModel = getService(ctx, 'agentDefaultModel')
      if (defaultModel && typeof defaultModel.currentSelection === 'function') {
        selection = defaultModel.currentSelection()
      }
    } catch { selection = undefined }
    let setup
    try {
      const presets = getService(ctx, 'agentPresets')
      if (presets && typeof presets.mount === 'function') {
        let resolvedId
        if (typeof presets.resolve === 'function') {
          try {
            const resolved = await presets.resolve(undefined)
            resolvedId = resolved?.id
          } catch { resolvedId = undefined }
        }
        setup = async (agentCtx) => {
          if (resolvedId !== undefined) await presets.mount(agentCtx, resolvedId)
        }
      }
    } catch { setup = undefined }
    const resumeOptions = { resumeSessionId: entry.sessionId }
    if (selection !== undefined) resumeOptions.agentOptions = selection
    if (setup) resumeOptions.setup = setup
    const resumed = await agents.resume(resumeOptions)
    agent = resumed?.agent ?? resumed
  }
  if (!agent || typeof agent.followup !== 'function') {
    const error = new Error('agent unavailable for session ' + entry.sessionId)
    error.code = 'AGENT_UNAVAILABLE'
    throw error
  }
  const message = createUserMessage({
    content: [{ type: 'text', text: entry.continuePrompt }],
    source: { kind: 'user' },
  })
  await agent.followup(message)
  return 'agents.followup'
}

/**
 * Resume pending entries after a restart boot.
 * Handles only entries bound to a request in {restarting, completed}.
 */
export async function resumePendingOnBoot(options = {}) {
  const {
    ctx,
    homeDir,
    env = process.env,
    paths = createPaths(homeDir),
    bootId,
    hostPid = process.pid,
    log,
    waitMs = 60000,
    pollMs = 500,
    now = Date.now,
    sleepFn = sharedSleep,
  } = options
  const getService = typeof options.getService === 'function' ? options.getService : defaultGetService
  const emit = (event, fields = {}) => {
    try {
      if (typeof log === 'function') log(event, fields)
    } catch { /* ignore */ }
  }

  const request = readJson(paths.request, null)
  if (!request || typeof request !== 'object' || !RESUME_ACTIVE_REQUEST_STATUSES.includes(request.status)) {
    return { skipped: true, reason: 'no-active-restart-request', requestId: request?.id ?? null }
  }
  const registry = normalizeRegistry(readJson(paths.registry, null))
  const eligible = registry.entries.filter((entry) =>
    entry.requestId === request.id &&
    (entry.status === 'pending' || (entry.status === 'resuming' && entry.hostPid !== hostPid)),
  )
  if (eligible.length === 0) {
    return { skipped: true, reason: 'no-pending-entries', requestId: request.id }
  }

  const sessionReady = () => {
    try {
      const sc = getService(ctx, 'sessionController')
      return !!(sc && typeof sc.prompt === 'function')
    } catch { return false }
  }
  const agentsReady = () => {
    try {
      const agents = getService(ctx, 'agents')
      return !!(agents && (typeof agents.get === 'function' || typeof agents.resume === 'function'))
    } catch { return false }
  }

  const started = now()
  const maxIterations = Math.max(1, Math.ceil(waitMs / Math.max(1, pollMs))) + 2
  let iterations = 0
  // Primary path is sessionController.prompt. Desktop boots can expose `agents` before
  // `sessionController` is ready; waiting for either service used to fall into the agents
  // fallback too early (and that fallback needs a host-only package a linked plugin directory
  // cannot resolve). Wait for sessionController for the full budget; only fall back to agents
  // when sessionController never appears.
  while (!sessionReady()) {
    if (iterations++ >= maxIterations || now() - started >= waitMs) {
      if (agentsReady()) break
      emit('resume.wait_timeout', { requestId: request.id, waitMs, eligible: eligible.length })
      return { skipped: true, reason: 'services-unavailable', requestId: request.id }
    }
    await sleepFn(pollMs)
  }

  const claimed = await claimEntriesForBoot(homeDir, request, { bootId, hostPid })
  if (claimed.length === 0) {
    return { ok: true, requestId: request.id, claimed: 0, results: [], resumed: 0, failed: 0 }
  }
  for (const entry of claimed) {
    emit('resume.claimed', {
      entryId: entry.id,
      sessionId: entry.sessionId,
      status: 'resuming',
      attempt: entry.attempts,
      bootId,
      hostPid,
    })
  }

  const results = []
  for (const entry of claimed) {
    let attempts = Number(entry.attempts) || 0
    let delivered = false
    let method = null
    let lastError = null
    for (;;) {
      let usedMethod = 'agents.followup'
      try {
        const sessionController = getService(ctx, 'sessionController')
        if (sessionController && typeof sessionController.prompt === 'function') {
          usedMethod = 'sessionController'
          emit('resume.attempt', { entryId: entry.id, sessionId: entry.sessionId, attempt: attempts + 1, method: usedMethod, sessionController: true })
          method = await deliverViaSessionController(sessionController, entry)
        } else {
          emit('resume.attempt', { entryId: entry.id, sessionId: entry.sessionId, attempt: attempts + 1, method: usedMethod, sessionController: false })
          method = await deliverViaAgents(ctx, entry, options, getService)
        }
        delivered = true
        break
      } catch (error) {
        emit('resume.attempt_failed', { entryId: entry.id, sessionId: entry.sessionId, attempt: attempts + 1, method: usedMethod, error: formatFailure(error).slice(0, 300) })
        lastError = error
        if (attempts < 2) {
          try {
            const bumped = await bumpAttempt(homeDir, entry.id, { bootId, hostPid })
            attempts = bumped && Number.isFinite(bumped.attempts) ? bumped.attempts : attempts + 1
          } catch {
            attempts += 1
          }
          continue
        }
        break
      }
    }
    if (delivered) {
      try {
        await markResumed(homeDir, entry.id, { bootId, hostPid })
      } catch (error) {
        emit('resume.mark_failed', { entryId: entry.id, sessionId: entry.sessionId, status: 'resumed', error: formatFailure(error) })
      }
      emit('resume.delivered', {
        entryId: entry.id,
        sessionId: entry.sessionId,
        status: 'resumed',
        hostPid,
        bootId,
        method,
      })
      results.push({ entryId: entry.id, sessionId: entry.sessionId, status: 'resumed', method, attempts })
    } else {
      const errorStr = formatFailure(lastError)
      try {
        await markFailed(homeDir, entry.id, { error: errorStr, bootId, hostPid })
      } catch { /* ignore */ }
      emit('resume.failed', {
        entryId: entry.id,
        sessionId: entry.sessionId,
        status: 'failed',
        hostPid,
        bootId,
        error: errorStr,
        attempts,
      })
      results.push({ entryId: entry.id, sessionId: entry.sessionId, status: 'failed', error: errorStr, attempts })
    }
  }

  return {
    ok: true,
    requestId: request.id,
    claimed: claimed.length,
    results,
    resumed: results.filter((r) => r.status === 'resumed').length,
    failed: results.filter((r) => r.status === 'failed').length,
  }
}
