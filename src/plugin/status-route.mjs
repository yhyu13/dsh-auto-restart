import { readJson, writeJsonAtomic } from '../shared/fs-store.mjs'
import { DEFAULTS } from '../shared/constants.mjs'
import { normalizeRegistry } from './registry.mjs'

function promptPreview(text) {
  if (typeof text !== 'string') return ''
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 96 ? flat.slice(0, 95) + '…' : flat
}

/** Build the JSON-safe status payload served to the Settings/account menu UI. */
export function createStatusPayload({ paths, getConfig, now = Date.now } = {}) {
  let entries = []
  try {
    const registry = normalizeRegistry(readJson(paths.registry, null))
    entries = Array.isArray(registry.entries) ? registry.entries : []
  } catch { entries = [] }
  const auto = entries.filter((entry) => entry && (entry.status === 'pending' || entry.status === 'resuming'))
  let request = null
  try {
    const current = readJson(paths.request, null)
    if (current && (current.status === 'pending' || current.status === 'restarting')) {
      request = {
        id: typeof current.id === 'string' ? current.id : null,
        status: current.status,
        mode: current.mode ?? null,
        nextPollAt: Number.isFinite(current.nextPollAt) ? current.nextPollAt : null,
        createdAt: Number.isFinite(current.createdAt) ? current.createdAt : null,
        manualGraceMs: Number.isFinite(current.manualGraceMs) ? current.manualGraceMs : null,
        manual: current.manual === true,
      }
    }
  } catch { request = null }
  let config = {}
  try { config = typeof getConfig === 'function' ? getConfig() : {} } catch { config = {} }
  const guard = Number(config && config.humanInputGuardMs)
  return {
    version: 1,
    generatedAt: typeof now === 'function' ? now() : Date.now(),
    autoResume: {
      count: auto.length,
      entries: auto.map((entry) => ({
        id: entry.id,
        sessionId: entry.sessionId,
        status: entry.status,
        promptPreview: promptPreview(entry.continuePrompt),
        createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : null,
      })),
    },
    request,
    guard: { humanInputGuardMs: Number.isFinite(guard) && guard > 0 ? guard : DEFAULTS.humanInputGuardMs },
  }
}

/** Register the read-only host status route used by the account-menu UI. */
export function registerStatusRoute(ctx, deps = {}) {
  if (!ctx || typeof ctx.inject !== 'function') return null
  let disposeRoute = null
  let disposeBusyRoute = null
  let disposed = false
  const disposeInject = ctx.inject(['webServer'], (target) => {
    if (disposed) return
    const ws = target?.webServer ?? (typeof target?.get === 'function' ? target.get('webServer') : null)
    if (!ws || typeof ws.register !== 'function') return
    try {
      disposeRoute = ws.register({
        kind: 'exact',
        path: '/dsh-auto-restart/status',
        auth: 'required',
        resource: async () => {
          try {
            return new Response(JSON.stringify(createStatusPayload(deps)), {
              status: 200,
              headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
            })
          } catch {
            return new Response(JSON.stringify({ version: 1, error: 'STATUS_UNAVAILABLE' }), {
              status: 500,
              headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
            })
          }
        },
      })
      try {
        disposeBusyRoute = ws.register({
          kind: 'exact',
          path: '/dsh-auto-restart/human-busy',
          auth: 'required',
          resource: async (request) => {
            try {
              const value = new URL(request.url).searchParams.get('busy')
              const busy = value === '1' || value === 'true'
              writeJsonAtomic(deps.paths.humanBusy, { busy, updatedAt: Date.now() })
              return new Response(JSON.stringify({ ok: true, busy }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
            } catch {
              return new Response(JSON.stringify({ ok: false }), { status: 500, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
            }
          },
        })
      } catch (busyError) {
        try { if (typeof deps.log === 'function') deps.log('human_busy_route.register_failed', { error: busyError?.message || String(busyError) }) } catch { /* ignore */ }
      }
    } catch (error) {
      try { if (typeof deps.log === 'function') deps.log('status_route.register_failed', { error: error?.message || String(error) }) } catch { /* ignore */ }
    }
  })
  return function disposeStatusRoute() {
    if (disposed) return
    disposed = true
    try { if (typeof disposeRoute === 'function') disposeRoute() } catch { /* ignore */ }
    try { if (typeof disposeBusyRoute === 'function') disposeBusyRoute() } catch { /* ignore */ }
    try { if (typeof disposeInject === 'function') disposeInject() } catch { /* ignore */ }
  }
}
