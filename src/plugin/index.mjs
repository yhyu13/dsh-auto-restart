import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { PLUGIN_NAME, PLUGIN_VERSION, DEFAULTS } from '../shared/constants.mjs'
import { resolveHomeDir, createPaths } from '../shared/paths.mjs'
import { appendJsonl, ensureDirSync } from '../shared/fs-store.mjs'
import { normalizeLogEvent } from '../shared/logging.mjs'
import { ensureConfigFile, loadEffectiveConfig } from '../shared/config.mjs'
import { deriveTargetFromProcess } from './target.mjs'
import { createHeartbeatTracker } from './heartbeat.mjs'
import { registerTools } from './tools.mjs'
import { registerHumanRestartCommand } from './human-command.mjs'
import { registerStatusRoute } from './status-route.mjs'
import { registerExternalApi } from './external-api.mjs'
import { resumePendingOnBoot } from './resume.mjs'
import { ensureSupervisor, startSupervisorWatch } from './supervisor-control.mjs'

export const name = PLUGIN_NAME

const moduleDir = path.dirname(fileURLToPath(import.meta.url))
export const defaultPluginRoot = path.resolve(moduleDir, '..', '..')

function errorText(error) {
  if (!error) return 'unknown-error'
  if (typeof error === 'string') return error
  return error.message || error.code || String(error)
}

/**
 * Build the plugin runtime (config, heartbeat, tools, supervisor, resume).
 * Never throws for individual layer failures (fail-open).
 */
export function createPluginRuntime(ctx, config = {}, deps = {}) {
  const env = deps.env ?? process.env
  const homeDir = deps.homeDir ?? resolveHomeDir(env)
  const paths = deps.paths ?? createPaths(homeDir)
  const bootId = deps.bootId ?? randomUUID()
  const version = deps.version ?? PLUGIN_VERSION
  const pluginRoot = deps.pluginRoot ?? defaultPluginRoot
  const now = typeof deps.now === 'function' ? deps.now : Date.now

  let lastLoggedSupervisorPid = null
  const log = (event, fields = {}) => {
    try {
      const payload = { event, ...(fields && typeof fields === 'object' && !Array.isArray(fields) ? fields : {}) }
      const normalized = normalizeLogEvent(payload)
      // Suppress repeated same-pid reuse heartbeats: heartbeat.json already records liveness.
      if (normalized.event === 'supervisor.reuse' && normalized.pid === lastLoggedSupervisorPid) return
      if (normalized.event === 'supervisor.reuse') lastLoggedSupervisorPid = normalized.pid
      appendJsonl(paths.pluginLog, normalized)
    } catch { /* ignore logging failures */ }
  }

  let stopped = false
  const cleanups = []
  const addCleanup = (fn) => {
    if (typeof fn === 'function') cleanups.push(fn)
  }

  const cleanup = () => {
    if (stopped) return
    stopped = true
    for (const fn of cleanups.splice(0).reverse()) {
      try { fn() } catch { /* ignore */ }
    }
    log('plugin.stop', { bootId, pid: process.pid })
  }

  // 1. Derive target and ensure config.json
  let derived
  try {
    derived = deriveTargetFromProcess(deps.proc ?? process)
  } catch (error) {
    log('config.target_derive_failed', { error: errorText(error) })
    derived = {
      kind: 'cli',
      command: process.execPath,
      args: [],
      cwd: process.cwd(),
      env: { ELECTRON_RUN_AS_NODE: '1' },
      killPid: process.pid,
      target: {
        command: process.execPath,
        args: [],
        cwd: process.cwd(),
        env: { ELECTRON_RUN_AS_NODE: '1' },
        kind: 'cli',
      },
    }
  }

  let effectiveConfig = { ...DEFAULTS }
  try {
    ensureDirSync(homeDir)
    const ensured = ensureConfigFile(homeDir, { derivedTarget: derived.target, env })
    effectiveConfig = { ...DEFAULTS, ...(ensured?.config || {}) }
    log(ensured?.created ? 'config.created' : 'config.reused', { file: paths.config })
  } catch (error) {
    log('config.ensure_failed', { error: errorText(error) })
    try {
      effectiveConfig = { ...DEFAULTS, ...loadEffectiveConfig(homeDir, env) }
    } catch {
      effectiveConfig = { ...DEFAULTS }
    }
  }
  if (config && typeof config === 'object' && !Array.isArray(config)) {
    for (const [key, value] of Object.entries(config)) {
      if (key === 'env') continue
      if (value !== undefined) effectiveConfig[key] = value
    }
  }

  // 2. Heartbeat tracker
  let tracker = null
  try {
    tracker = createHeartbeatTracker({
      ctx,
      homeDir,
      env,
      paths,
      config: effectiveConfig,
      bootId,
      version,
      log,
      now,
      derivedTarget: derived,
    })
    tracker.start()
    addCleanup(() => tracker.stop())
  } catch (error) {
    log('heartbeat.start_failed', { error: errorText(error) })
  }

  // 3. Tools registration
  const toolDeps = {
    ctx,
    homeDir,
    env,
    paths,
    config: effectiveConfig,
    getConfig: () => effectiveConfig,
    tracker,
    log,
    now,
  }
  let toolsDisposer = null
  try {
    toolsDisposer = registerTools(ctx, toolDeps)
    addCleanup(() => {
      try { if (typeof toolsDisposer === 'function') toolsDisposer() } catch { /* ignore */ }
    })
  } catch (error) {
    log('tools.register_failed', { error: errorText(error) })
  }

  // 3b. Human-facing /restart-dsh command (Settings button uses it)
  let humanCommandDisposer = null
  try {
    humanCommandDisposer = registerHumanRestartCommand(ctx, toolDeps)
    if (typeof humanCommandDisposer === 'function') addCleanup(humanCommandDisposer)
    log('command.register', { name: 'restart-dsh', ok: Boolean(humanCommandDisposer) })
  } catch (error) {
    log('command.register_failed', { name: 'restart-dsh', error: errorText(error) })
  }

  // 3c. Read-only status route for the account-menu UI
  let statusRouteDisposer = null
  try {
    statusRouteDisposer = registerStatusRoute(ctx, { paths, getConfig: () => effectiveConfig, log, now })
    if (typeof statusRouteDisposer === 'function') addCleanup(statusRouteDisposer)
    log('status_route.register', { path: '/dsh-auto-restart/status', ok: Boolean(statusRouteDisposer) })
  } catch (error) {
    log('status_route.register_failed', { error: errorText(error) })
  }

  // 3d. Authenticated external-driver HTTP API
  let externalApiDisposer = null
  try {
    externalApiDisposer = registerExternalApi(ctx, {
      paths,
      getConfig: () => effectiveConfig,
      log,
      now,
      definitions: typeof toolsDisposer === 'function' ? toolsDisposer.definitions : undefined,
    })
    if (typeof externalApiDisposer === 'function') addCleanup(externalApiDisposer)
    log('external_api.register', { ok: Boolean(externalApiDisposer) })
  } catch (error) {
    log('external_api.register_failed', { error: errorText(error) })
  }

  // 4. Ensure supervisor + watch
  let watch = null
  try {
    const ensured = ensureSupervisor({
      homeDir,
      pluginRoot,
      env,
      log,
      spawnImpl: deps.spawnImpl,
      isAlive: deps.isAlive,
      platform: deps.platform,
      execPath: deps.execPath,
      comspec: deps.comspec,
    })
    log('supervisor.ensure', {
      running: Boolean(ensured?.running),
      spawned: Boolean(ensured?.spawned),
      pid: ensured?.pid ?? null,
      reason: ensured?.reason ?? null,
    })
    watch = startSupervisorWatch({
      homeDir,
      pluginRoot,
      env,
      log,
      spawnImpl: deps.spawnImpl,
      isAlive: deps.isAlive,
      intervalMs: deps.watchIntervalMs ?? 5000,
      immediate: false,
      platform: deps.platform,
      execPath: deps.execPath,
      comspec: deps.comspec,
    })
    addCleanup(() => {
      try { if (watch && typeof watch.stop === 'function') watch.stop() } catch { /* ignore */ }
    })
  } catch (error) {
    log('supervisor.start_failed', { error: errorText(error) })
  }

  // 5. Boot resume coroutine (never blocks apply)
  let resumePromise
  try {
    const resumeOptions = deps.resumeOptions && typeof deps.resumeOptions === 'object' ? deps.resumeOptions : {}
    resumePromise = Promise.resolve()
      .then(() => resumePendingOnBoot({
        ctx,
        homeDir,
        env,
        paths,
        bootId,
        hostPid: process.pid,
        log,
        ...resumeOptions,
      }))
      .then((result) => {
        try { log('resume.boot', { skipped: Boolean(result?.skipped), reason: result?.reason ?? null, requestId: result?.requestId ?? null, claimed: result?.claimed ?? 0, resumed: result?.resumed ?? 0, failed: result?.failed ?? 0 }) } catch { /* ignore */ }
        return result
      })
      .catch((error) => {
        log('resume.error', { error: errorText(error).slice(0, 500) })
        return { skipped: true, reason: 'resume-error', error: errorText(error) }
      })
  } catch (error) {
    log('resume.start_failed', { error: errorText(error) })
    resumePromise = Promise.resolve({ skipped: true, reason: 'resume-start-failed' })
  }

  // 6. Lifecycle via ctx.effect when available
  if (ctx && typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => cleanup(), 'dsh-auto-restart.cleanup')
    } catch (error) {
      log('lifecycle.effect_failed', { error: errorText(error) })
    }
  }

  log('plugin.start', {
    pid: process.pid,
    bootId,
    homeDir,
    version,
    targetKind: derived?.kind ?? 'cli',
    killPid: derived?.killPid ?? process.pid,
  })

  return {
    name,
    homeDir,
    paths,
    bootId,
    version,
    pluginRoot,
    config: effectiveConfig,
    derivedTarget: derived,
    tracker,
    log,
    cleanup,
    resumePromise,
    get watch() { return watch },
    get toolsDisposer() { return toolsDisposer },
    get stopped() { return stopped },
  }
}

export function apply(ctx, config = {}) {
  try {
    const runtime = createPluginRuntime(ctx, config)
    const cleanup = () => {
      try { runtime.cleanup() } catch { /* ignore */ }
    }
    cleanup.runtime = runtime
    return cleanup
  } catch (error) {
    try { console.error?.('[dsh-auto-restart] apply failed:', error) } catch { /* ignore */ }
    return () => {}
  }
}
