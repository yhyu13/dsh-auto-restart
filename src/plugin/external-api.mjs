import { randomUUID } from 'node:crypto'
import { createToolDefinitions } from './tools.mjs'

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

function safeHandler(fn, log) {
  return async (req, res) => {
    try { await fn(req, res) } catch (error) {
      try { log('external_api.unhandled_error', { error: error?.message || String(error) }) } catch { /* ignore */ }
      try { if (!res.headersSent) json(res, 500, { ok: false, error: 'UNHANDLED: ' + (error?.message || String(error)) }) } catch { /* ignore */ }
    }
  }
}

function json(res, status, payload) {
  res.writeHead(status, JSON_HEADERS)
  res.end(JSON.stringify(payload))
}

function parseToolResult(text) {
  if (typeof text !== 'string') return null
  try { const value = JSON.parse(text); return value && typeof value === 'object' ? value : null } catch { return null }
}

async function readBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) { reject(new Error('BODY_TOO_LARGE')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try { const value = JSON.parse(raw); resolve(value && typeof value === 'object' && !Array.isArray(value) ? value : null) }
      catch { resolve(null) }
    })
    req.on('error', reject)
  })
}

/** Validate prompt body; return error string or null. */
export function validatePromptBody(body) {
  if (!body || typeof body !== 'object') return 'INVALID_JSON: body must be an object'
  const sessionId = body.sessionId
  if (typeof sessionId !== 'string' || sessionId.trim() === '' || sessionId.length > 512) return 'INVALID_SESSION_ID'
  const prompt = body.prompt
  if (typeof prompt !== 'string' || prompt.trim() === '' || prompt.length > 8000) return 'INVALID_PROMPT'
  const requestId = body.requestId
  if (requestId !== undefined && (typeof requestId !== 'string' || requestId.trim() === '' || requestId.length > 512)) return 'INVALID_REQUEST_ID'
  const mode = body.mode ?? 'queue'
  if (mode !== 'queue' && mode !== 'steer') return 'INVALID_MODE'
  return null
}

/** Build the Typert SessionPromptRequest from our external API body. */
export function buildPromptRequest(body, now = () => new Date().toISOString()) {
  return {
    requestId: body.requestId || 'ext-' + randomUUID(),
    sessionId: body.sessionId,
    mode: body.mode ?? 'queue',
    content: [{ type: 'text', text: body.prompt }],
    clientTimeZone: typeof body.clientTimeZone === 'string' ? body.clientTimeZone : 'Asia/Shanghai',
  }
}

/**
 * Register the authenticated external-driver HTTP API on the host webServer.
 * Every route requires DSH's live Peer (same token as the Web GUI); no route
 * bypasses the manual restart guards or resume registry semantics.
 */
export function registerExternalApi(ctx, deps = {}) {
  if (!ctx || typeof ctx.inject !== 'function') return null
  const paths = deps.paths
  const log = (event, fields = {}) => { try { if (typeof deps.log === 'function') deps.log(event, fields) } catch { /* ignore */ } }
  const definitions = Array.isArray(deps.definitions) ? deps.definitions : createToolDefinitions({ ...deps, ctx })
  const restartTool = definitions.find((d) => d && d.name === 'dsh_restart')
  const cancelTool = definitions.find((d) => d && d.name === 'dsh_restart_cancel')
  const seenPromptIds = new Map()
  const disposers = []
  let disposed = false
  const disposeInject = ctx.inject(['webServer'], (target) => {
    if (disposed) return
    const ws = target?.webServer ?? (typeof target?.get === 'function' ? target.get('webServer') : null)
    if (!ws || typeof ws.register !== 'function') return
    const routes = [
      {
        path: '/dsh-auto-restart/restart',
        handler: safeHandler(async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
          if (!restartTool) return json(res, 503, { ok: false, error: 'RESTART_TOOL_UNAVAILABLE' })
          let body
          try { body = await readBody(req) } catch (error) { return json(res, 413, { ok: false, error: error.message || 'BODY_TOO_LARGE' }) }
          if (!body) return json(res, 400, { ok: false, error: 'INVALID_JSON' })
          const reason = body.reason === undefined ? '外部驱动手动重启' : body.reason
          if (typeof reason !== 'string' || reason.length > 2000) return json(res, 400, { ok: false, error: 'INVALID_REASON' })
          const continuePrompt = body.continuePrompt
          if (continuePrompt !== undefined && continuePrompt !== null && (typeof continuePrompt !== 'string' || continuePrompt.trim() === '' || continuePrompt.length > 8000)) {
            return json(res, 400, { ok: false, error: 'INVALID_PROMPT' })
          }
          const sessionId = body.sessionId
          if (sessionId !== undefined && sessionId !== null && (typeof sessionId !== 'string' || sessionId.trim() === '' || sessionId.length > 512)) {
            return json(res, 400, { ok: false, error: 'INVALID_SESSION_ID' })
          }
          const agent = { session: { id: sessionId || undefined, header: { cwd: body.cwd || undefined } } }
          try {
            const raw = await restartTool.execute({ reason, manual: true, ...(continuePrompt ? { continuePrompt } : {}), ...(sessionId ? { sessionId } : {}) }, { agent, session: agent.session })
            const result = parseToolResult(raw)
            log('external_api.restart', { ok: Boolean(result && result.ok), mode: result?.mode ?? null, requestId: result?.requestId ?? null, reason })
            json(res, result && result.ok ? 200 : 409, result || { ok: false, error: 'RESTART_FAILED' })
          } catch (error) {
            log('external_api.restart_error', { error: error?.message || String(error) })
            json(res, 500, { ok: false, error: error?.message || String(error) })
          }
        }),
      },
      {
        path: '/dsh-auto-restart/cancel',
        handler: safeHandler(async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
          if (!cancelTool) return json(res, 503, { ok: false, error: 'CANCEL_TOOL_UNAVAILABLE' })
          let body
          try { body = await readBody(req) } catch (error) { return json(res, 413, { ok: false, error: error.message || 'BODY_TOO_LARGE' }) }
          if (!body) return json(res, 400, { ok: false, error: 'INVALID_JSON' })
          try {
            const raw = await cancelTool.execute(body.requestId ? { requestId: body.requestId } : {}, {})
            const result = parseToolResult(raw)
            log('external_api.cancel', { ok: Boolean(result && result.ok), cancelled: Boolean(result?.cancelled), requestId: body.requestId ?? null })
            json(res, 200, result || { ok: false, error: 'CANCEL_FAILED' })
          } catch (error) {
            json(res, 500, { ok: false, error: error?.message || String(error) })
          }
        }),
      },
      {
        path: '/dsh-auto-restart/prompt',
        handler: safeHandler(async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' })
          let body
          try { body = await readBody(req) } catch (error) { return json(res, 413, { ok: false, error: error.message || 'BODY_TOO_LARGE' }) }
          const invalid = validatePromptBody(body)
          if (invalid) return json(res, 400, { ok: false, error: invalid })
          const promptRequest = buildPromptRequest(body)
          if (seenPromptIds.has(promptRequest.requestId)) return json(res, 200, { ok: true, duplicate: true, requestId: promptRequest.requestId })
          const controller = typeof deps.getSessionController === 'function'
            ? deps.getSessionController()
            : (ctx.sessionController ?? (typeof ctx.get === 'function' ? ctx.get('sessionController') : null))
          const fn = controller && typeof controller.prompt === 'function'
            ? controller.prompt.bind(controller)
            : (typeof deps.prompt === 'function' ? deps.prompt : null)
          if (!fn) return json(res, 503, { ok: false, error: 'SESSION_CONTROLLER_UNAVAILABLE' })
          const now = Date.now()
          for (const [id, ts] of seenPromptIds) if (now - ts > 600000) seenPromptIds.delete(id)
          seenPromptIds.set(promptRequest.requestId, now)
          try {
            const value = await fn(promptRequest, new AbortController().signal)
            log('external_api.prompt', { ok: true, requestId: promptRequest.requestId, sessionId: promptRequest.sessionId })
            json(res, 200, { ok: true, requestId: promptRequest.requestId, sessionId: promptRequest.sessionId, accepted: Boolean(value && value.accepted) })
          } catch (error) {
            log('external_api.prompt_error', { requestId: promptRequest.requestId, sessionId: promptRequest.sessionId, error: error?.message || String(error) })
            json(res, 502, { ok: false, error: error?.message || String(error) })
          }
        }),
      },
    ]
    for (const route of routes) {
      try { disposers.push(ws.register({ kind: 'exact', path: route.path, auth: 'required', handler: route.handler })) }
      catch (error) { log('external_api.route_failed', { path: route.path, error: error?.message || String(error) }) }
    }
  })
  return function disposeExternalApi() {
    if (disposed) return
    disposed = true
    for (const dispose of disposers.splice(0)) { try { dispose() } catch { /* ignore */ } }
    try { if (typeof disposeInject === 'function') disposeInject() } catch { /* ignore */ }
  }
}
