import { randomUUID } from 'node:crypto'
import { DEFAULTS } from '../shared/constants.mjs'
import { createPaths } from '../shared/paths.mjs'
import { readJson, writeJsonAtomic, readTail, isPidAlive, withFileLock } from '../shared/fs-store.mjs'
import { loadEffectiveConfig } from '../shared/config.mjs'
import { computeRequestMode, createRestartRequest, isHeartbeatFresh } from '../shared/timing.mjs'
import { observeActivity } from './heartbeat.mjs'
import {
  normalizeRegistry,
  loadRegistry,
  registerResume,
  attachUnboundEntries,
  cancelRequestEntries,
  summarizeRegistry,
} from './registry.mjs'

function positive(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function failure(code, message) {
  return { ok: false, error: code + ': ' + message }
}

function formatToolError(error) {
  if (!error) return 'ERROR: unknown error'
  const code = typeof error.code === 'string' && error.code !== '' ? error.code : 'ERROR'
  const message = error.message || String(error)
  if (message.startsWith(code + ':')) return message
  return code + ': ' + message
}

function shortError(error) {
  return formatToolError(error).slice(0, 500)
}

export function getCallerSessionId(exec) {
  try {
    const id = exec?.agent?.session?.id ?? exec?.session?.id ?? exec?.agent?.id
    return typeof id === 'string' && id.trim() !== '' ? id : null
  } catch {
    return null
  }
}

function validateOptionalString(value, name, maxLen) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.trim() === '') {
    return failure('INVALID_ARGS', name + ' must be a non-empty string')
  }
  if (maxLen && value.length > maxLen) {
    return failure('INVALID_ARGS', name + ' exceeds ' + maxLen + ' characters')
  }
  return null
}

function withRequestLock(paths, fn) {
  return withFileLock(paths.request + '.mutex', fn, { timeoutMs: 10000, staleMs: 15000, retryMs: 20 })
}

function checkTargetSession(args, caller) {
  const requested = args.sessionId
  if (requested === undefined || requested === null) return null
  if (typeof requested !== 'string' || requested !== caller) {
    return failure('CROSS_SESSION_FORBIDDEN', 'sessionId must match the caller session; only the caller session can be registered for resume')
  }
  return null
}

export function createToolDefinitions(deps = {}) {
  const ctx = deps.ctx
  const homeDir = deps.homeDir
  const env = deps.env ?? process.env
  const paths = deps.paths ?? createPaths(homeDir)
  const tracker = deps.tracker ?? null
  const now = typeof deps.now === 'function' ? deps.now : Date.now
  const emit = (event, fields = {}) => {
    try {
      if (typeof deps.log === 'function') deps.log(event, fields)
    } catch { /* ignore */ }
  }

  function currentConfig() {
    try {
      const supplied = typeof deps.getConfig === 'function' ? deps.getConfig() : deps.config
      if (supplied && typeof supplied === 'object') return { ...DEFAULTS, ...supplied }
    } catch { /* fall through */ }
    try {
      return { ...DEFAULTS, ...loadEffectiveConfig(homeDir, env) }
    } catch {
      return { ...DEFAULTS }
    }
  }

  const output = {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  }

  function wrap(name, description, parameters, handler) {
    return {
      name,
      description,
      parameters,
      output,
      async execute(args, exec) {
        try {
          const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
          const safeExec = exec && typeof exec === 'object' ? exec : {}
          return await handler(safeArgs, safeExec)
        } catch (error) {
          return JSON.stringify({ ok: false, error: formatToolError(error) })
        }
      },
    }
  }

  const dshRestart = wrap(
    'dsh_restart',
    '请求重启 DeepSeek Harness 宿主（用于加载插件改动）。若现场无其他活跃 Agent/后台任务则本轮结束后直接重启；否则登记重启事件，等待轮询确认空闲满窗口后自动重启。可传 continuePrompt 在重启后自动续跑本会话。',
    {
      type: 'object',
      properties: {
        reason: { type: 'string', description: '重启原因（可选）' },
        continuePrompt: { type: 'string', description: '可选：重启后自动发给登记会话的续跑指令；提供即登记恢复' },
        sessionId: { type: 'string', description: '可选：要恢复的会话 id，默认当前会话' },
      },
      required: [],
    },
    async (args, exec) => {
      let reason = ''
      if (args.reason !== undefined && args.reason !== null) {
        if (typeof args.reason !== 'string') {
          return JSON.stringify(failure('INVALID_ARGS', 'reason must be a string'))
        }
        if (args.reason.length > 2000) {
          return JSON.stringify(failure('INVALID_ARGS', 'reason exceeds 2000 characters'))
        }
        reason = args.reason
      }
      const sessionCheck = validateOptionalString(args.sessionId, 'sessionId', 512)
      if (sessionCheck) return JSON.stringify(sessionCheck)
      const config = currentConfig()
      const maxPromptChars = positive(config.continuePromptMaxChars, DEFAULTS.continuePromptMaxChars)

      let continuePrompt
      if (args.continuePrompt !== undefined && args.continuePrompt !== null) {
        if (typeof args.continuePrompt !== 'string') {
          return JSON.stringify(failure('INVALID_ARGS', 'continuePrompt must be a string'))
        }
        if (args.continuePrompt.trim() === '') {
          return JSON.stringify(failure('INVALID_PROMPT', 'continuePrompt must be a non-empty string when provided'))
        }
        if (args.continuePrompt.length > maxPromptChars) {
          return JSON.stringify(failure('PROMPT_TOO_LONG', 'continuePrompt exceeds ' + maxPromptChars + ' characters (' + args.continuePrompt.length + ')'))
        }
        continuePrompt = args.continuePrompt
      }

      const caller = getCallerSessionId(exec)
      if (!caller) {
        return JSON.stringify(failure('NO_SESSION_CONTEXT', 'missing caller session context (exec.agent.session.id)'))
      }
      const crossSession = checkTargetSession(args, caller)
      if (crossSession) return JSON.stringify(crossSession)
      const targetSessionId = caller
      const nowMs = now()
      const manualRequest = args.manual === true
      const observed = await observeActivity(ctx, nowMs)
      const activeAgents = observed.activeAgents.map((a) => ({ ...a }))
      if (!manualRequest && !activeAgents.some((a) => a && a.id === caller)) {
        activeAgents.push({ id: caller, origin: 'root' })
      }
      const runningJobs = observed.runningJobs.map((j) => ({ ...j }))
      // A manual restart must treat every actually observed running agent (including the caller's
      // own session) as active: never exclude the caller and never fabricate it as active.
      const decision = computeRequestMode({ callerSessionId: manualRequest ? null : caller, activeAgents, runningJobs })
      const requestId = 'req-' + randomUUID()
      const request = createRestartRequest({
        id: requestId,
        requestedBy: caller,
        reason,
        manual: manualRequest,
        createdAt: nowMs,
        config,
        activeAgents,
        runningJobs,
      })
      const maxEntries = positive(config.registryMaxEntries, DEFAULTS.registryMaxEntries)
      let cwd = null
      try { cwd = exec?.agent?.session?.header?.cwd ?? null } catch { cwd = null }

      // The whole read-current -> registry -> write-request sequence is inside one request mutex.
      // Lock order is fixed: request mutex -> registry mutex (registry helpers use their own lock).
      let outcome
      try {
        outcome = await withRequestLock(paths, async () => {
          const current = readJson(paths.request, null)
          if (current && typeof current === 'object' && current.status === 'restarting') {
            return {
              kind: 'restarting',
              requestId: typeof current.id === 'string' && current.id !== '' ? current.id : null,
            }
          }
          const oldPending = current && typeof current === 'object' && current.status === 'pending' ? current : null
          const writeTime = now()
          try {
            if (oldPending && typeof oldPending.id === 'string' && oldPending.id !== '') {
              await cancelRequestEntries(homeDir, oldPending.id, 'superseded', {
                clearRequestId: true,
                maxEntries,
              })
            }
            await attachUnboundEntries(homeDir, requestId, { createdBy: caller, maxEntries })
            let entry = null
            if (typeof continuePrompt === 'string') {
              entry = await registerResume(homeDir, {
                sessionId: targetSessionId,
                continuePrompt,
                cwd,
                createdBy: caller,
                requestId,
                maxPromptChars,
                maxEntries,
                now: writeTime,
              })
            }
            let superseded = null
            if (oldPending) {
              superseded = { ...oldPending, status: 'superseded', finishedAt: writeTime }
              writeJsonAtomic(paths.request, superseded)
            }
            writeJsonAtomic(paths.request, request)
            return { kind: 'created', entry, oldPending, superseded }
          } catch (error) {
            try {
              await cancelRequestEntries(homeDir, requestId, 'request-write-failed', { maxEntries })
            } catch { /* ignore cleanup failure */ }
            return { kind: 'error', error }
          }
        })
      } catch (error) {
        outcome = { kind: 'error', error }
      }

      if (outcome.kind === 'restarting') {
        emit('request.rejected', {
          requestId: outcome.requestId,
          code: 'RESTART_IN_PROGRESS',
          requestedBy: caller,
        })
        const payload = {
          ok: false,
          error: 'RESTART_IN_PROGRESS: a restart request is already in progress' +
            (outcome.requestId ? ' (' + outcome.requestId + ')' : ''),
        }
        if (outcome.requestId) payload.requestId = outcome.requestId
        return JSON.stringify(payload)
      }
      if (outcome.kind === 'error') {
        emit('request.write_failed', { requestId, error: shortError(outcome.error) })
        return JSON.stringify({ ok: false, error: formatToolError(outcome.error) })
      }

      const { entry, oldPending, superseded } = outcome
      if (superseded) {
        emit('request.superseded', {
          requestId: superseded.id,
          status: 'superseded',
          finishedAt: superseded.finishedAt,
          supersededBy: requestId,
        })
      }

      const resume = entry
        ? { registered: true, entryId: entry.id, sessionId: entry.sessionId }
        : { registered: false }
      const result = {
        ok: true,
        requestId,
        mode: request.mode,
        active: {
          activeCount: activeAgents.length,
          otherActiveAgents: decision.otherActiveAgents,
          runningJobs: runningJobs.length,
        },
        resume,
        timing: {
          pollIntervalMs: request.pollIntervalMs,
          idleWindowMs: request.idleWindowMs,
          directGraceMs: request.directGraceMs,
        },
        next: request.mode === 'direct' ? 'turn-end-then-restart' : 'poll-wait',
      }
      emit('request.created', {
        requestId,
        mode: request.mode,
        requestedBy: caller,
        resumeEntryId: entry?.id ?? null,
        supersededRequestId: oldPending?.id ?? null,
      })
      return JSON.stringify(result)
    },
  )

  const dshResumeRegister = wrap(
    'dsh_resume_register',
    '登记一个会话在下次重启完成后自动续跑（只写恢复登记表，不触发重启）。',
    {
      type: 'object',
      properties: {
        continuePrompt: { type: 'string', description: '重启后发送给该会话的续跑指令' },
        sessionId: { type: 'string', description: '可选：目标会话 id，默认当前会话' },
      },
      required: ['continuePrompt'],
    },
    async (args, exec) => {
      if (typeof args.continuePrompt !== 'string' || args.continuePrompt.trim() === '') {
        return JSON.stringify(failure('INVALID_PROMPT', 'continuePrompt is required and must be a non-empty string'))
      }
      const config = currentConfig()
      const maxPromptChars = positive(config.continuePromptMaxChars, DEFAULTS.continuePromptMaxChars)
      if (args.continuePrompt.length > maxPromptChars) {
        return JSON.stringify(failure('PROMPT_TOO_LONG', 'continuePrompt exceeds ' + maxPromptChars + ' characters (' + args.continuePrompt.length + ')'))
      }
      const sessionCheck = validateOptionalString(args.sessionId, 'sessionId', 512)
      if (sessionCheck) return JSON.stringify(sessionCheck)
      const caller = getCallerSessionId(exec)
      if (!caller) {
        return JSON.stringify(failure('NO_SESSION_CONTEXT', 'missing caller session context (exec.agent.session.id)'))
      }
      const crossSession = checkTargetSession(args, caller)
      if (crossSession) return JSON.stringify(crossSession)
      const targetSessionId = caller
      let cwd = null
      try { cwd = exec?.agent?.session?.header?.cwd ?? null } catch { cwd = null }
      const entry = await registerResume(homeDir, {
        sessionId: targetSessionId,
        continuePrompt: args.continuePrompt,
        cwd,
        createdBy: caller,
        requestId: null,
        maxPromptChars,
        maxEntries: positive(config.registryMaxEntries, DEFAULTS.registryMaxEntries),
        now: now(),
      })
      emit('resume.registered', { entryId: entry.id, sessionId: entry.sessionId, status: entry.status })
      return JSON.stringify({ ok: true, id: entry.id, sessionId: entry.sessionId, status: entry.status })
    },
  )

  const dshRestartCancel = wrap(
    'dsh_restart_cancel',
    '取消待执行的重启请求，并把其关联的未续跑登记标为 cancelled。',
    {
      type: 'object',
      properties: {
        requestId: { type: 'string', description: '可选：要取消的请求 id；缺省取消当前 pending 请求' },
      },
      required: [],
    },
    async (args) => {
      const requestIdArg = args.requestId
      if (requestIdArg !== undefined && requestIdArg !== null) {
        if (typeof requestIdArg !== 'string' || requestIdArg.trim() === '') {
          return JSON.stringify(failure('INVALID_ARGS', 'requestId must be a non-empty string'))
        }
      }
      const requestFile = paths.request
      const maxEntries = positive(currentConfig().registryMaxEntries, DEFAULTS.registryMaxEntries)
      const outcome = await withRequestLock(paths, async () => {
        const current = readJson(requestFile, null)
        if (!current || typeof current !== 'object') {
          return { cancelled: false, why: 'no pending restart request' }
        }
        if (current.status !== 'pending') {
          return { cancelled: false, why: 'no pending restart request' }
        }
        if (typeof requestIdArg === 'string' && current.id !== requestIdArg) {
          return { cancelled: false, why: 'pending request id does not match' }
        }
        if (typeof current.id !== 'string' || current.id === '') {
          return { cancelled: false, why: 'pending request has no id' }
        }
        const cancelledAt = now()
        writeJsonAtomic(requestFile, { ...current, status: 'cancelled', finishedAt: cancelledAt })
        const cancelledResumeEntries = await cancelRequestEntries(homeDir, current.id, 'request-cancelled', { maxEntries })
        return {
          cancelled: true,
          requestId: current.id,
          finishedAt: cancelledAt,
          cancelledResumeEntries,
        }
      })
      if (!outcome.cancelled) {
        const payload = { ok: true, cancelled: false, message: outcome.why || 'no pending restart request' }
        if (typeof requestIdArg === 'string') payload.requestId = requestIdArg
        return JSON.stringify(payload)
      }
      emit('request.cancelled', {
        requestId: outcome.requestId,
        status: 'cancelled',
        finishedAt: outcome.finishedAt,
        cancelledResumeEntries: outcome.cancelledResumeEntries,
      })
      return JSON.stringify({
        ok: true,
        cancelled: true,
        requestId: outcome.requestId,
        cancelledResumeEntries: outcome.cancelledResumeEntries,
      })
    },
  )

  const dshRestartStatus = wrap(
    'dsh_restart_status',
    '查看重启插件状态：heartbeat 活动快照、重启请求、恢复登记摘要、supervisor lock 与日志尾。',
    { type: 'object', properties: {}, required: [] },
    async () => {
      const config = currentConfig()
      const nowMs = now()
      const heartbeat = readJson(paths.heartbeat, null)
      const heartbeatFresh = isHeartbeatFresh(heartbeat, nowMs, positive(config.heartbeatStaleMs, DEFAULTS.heartbeatStaleMs))
      const request = readJson(paths.request, null)
      let registry
      try {
        registry = summarizeRegistry(loadRegistry(homeDir))
      } catch {
        registry = summarizeRegistry(normalizeRegistry(null))
      }
      const lock = readJson(paths.lock, null)
      let lockAlive = false
      let pid = null
      if (lock && typeof lock === 'object') {
        const lockPid = Number(lock.pid)
        if (Number.isInteger(lockPid) && lockPid > 0) {
          pid = lockPid
          try { lockAlive = Boolean(isPidAlive(lockPid)) } catch { lockAlive = false }
        }
      }
      const logTail = readTail(paths.supervisorLog, 10)
      return JSON.stringify({
        ok: true,
        homeDir,
        heartbeat,
        heartbeatFresh,
        request,
        registry,
        supervisor: { lockAlive, pid, logTail },
      })
    },
  )

  return [dshRestart, dshResumeRegister, dshRestartCancel, dshRestartStatus]
}

/**
 * Register the 4 tools via ctx.inject(['tools']) when available, else ctx.tools.
 * Returns an idempotent disposer.
 */
export function registerTools(ctx, deps = {}) {
  const definitions = createToolDefinitions({ ...deps, ctx: deps.ctx ?? ctx })
  const disposers = []
  let disposed = false

  const registerOn = (target) => {
    if (disposed) return
    const tools = target?.tools
    if (!tools || typeof tools.register !== 'function') {
      try { deps.log?.('tools.unavailable', {}) } catch { /* ignore */ }
      return
    }
    for (const definition of definitions) {
      try {
        const disposer = tools.register(definition)
        if (typeof disposer === 'function') disposers.push(disposer)
      } catch (error) {
        try { deps.log?.('tools.register_failed', { name: definition.name, error: shortError(error) }) } catch { /* ignore */ }
      }
    }
  }

  let injectDisposer = null
  try {
    if (ctx && typeof ctx.inject === 'function') {
      const result = ctx.inject(['tools'], (target) => registerOn(target))
      if (typeof result === 'function') injectDisposer = result
    } else {
      registerOn(ctx)
    }
  } catch (error) {
    try { deps.log?.('tools.inject_failed', { error: shortError(error) }) } catch { /* ignore */ }
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    if (typeof injectDisposer === 'function') {
      try { injectDisposer() } catch { /* ignore */ }
    }
    for (const disposer of disposers.splice(0)) {
      try { disposer() } catch { /* ignore */ }
    }
  }
  dispose.definitions = definitions
  return dispose
}