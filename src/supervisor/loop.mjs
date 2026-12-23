import path from 'node:path'
import { createPaths } from '../shared/paths.mjs'
import {
  readJson,
  mutateJsonFile,
  appendJsonl,
  isPidAlive as sharedIsPidAlive,
  sleep as sharedSleep,
} from '../shared/fs-store.mjs'
import { DEFAULTS } from '../shared/constants.mjs'
import { loadEffectiveConfig } from '../shared/config.mjs'
import { evaluateRestart, isHeartbeatFresh } from '../shared/timing.mjs'
import * as defaultRunner from './runner.mjs'

function toPositiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function errorText(error) {
  if (!error) return 'unknown-error'
  if (typeof error === 'string') return error
  return error.message || error.code || String(error)
}

/** Validate config.target; returns an error string or null. */
export function validateTarget(target) {
  if (!target || typeof target !== 'object') return 'target is missing'
  if (typeof target.command !== 'string' || target.command.trim() === '') return 'target.command is required'
  if (target.args !== undefined && !Array.isArray(target.args)) return 'target.args must be an array'
  if (target.cwd !== undefined && target.cwd !== null && typeof target.cwd !== 'string') return 'target.cwd must be a string'
  if (target.env !== undefined && target.env !== null && (typeof target.env !== 'object' || Array.isArray(target.env))) return 'target.env must be an object'
  return null
}

/** Read-modify-write request.json via the shared file-lock + atomic writer. */
export async function persistRequest(paths, mutator) {
  const file = typeof paths === 'string' ? paths : paths?.request
  if (!file) throw new Error('persistRequest: paths.request is required')
  if (typeof mutator !== 'function') throw new Error('persistRequest: mutator is required')
  return mutateJsonFile(
    file,
    (current) => {
      if (!current || typeof current !== 'object') return undefined
      return mutator(current)
    },
    { fallback: null },
  )
}

/**
 * createSupervisorLoop({homeDir, env, now, paths, loadConfig, runner, sleep, log, tickMs, config})
 * Returns { tick, run, stop, getState }.
 */
export function createSupervisorLoop(options = {}) {
  const env = options.env ?? process.env
  const now = typeof options.now === 'function' ? options.now : Date.now
  const paths = options.paths ?? createPaths(options.homeDir)
  const homeDir = options.homeDir ?? paths.homeDir
  const loadConfig = typeof options.loadConfig === 'function'
    ? options.loadConfig
    : (dir, e) => loadEffectiveConfig(dir, e)
  const configOverride = options.config && typeof options.config === 'object' ? options.config : null
  const sleepFn = typeof options.sleep === 'function' ? options.sleep : sharedSleep
  const isPidAliveFn = typeof options.isPidAlive === 'function' ? options.isPidAlive : sharedIsPidAlive
  const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : null
  const humanInputIdleMs = typeof options.humanInputIdleMs === 'function' ? options.humanInputIdleMs : null
  const defaultLog = (event) => {
    try { appendJsonl(paths.supervisorLog, event) } catch {}
  }
  const logFn = typeof options.log === 'function' ? options.log : defaultLog
  const emit = (event) => {
    try { logFn(event) } catch {}
  }
  const injectedRunner = options.runner && typeof options.runner === 'object' ? options.runner : {}
  const runner = {
    killPidTree: typeof injectedRunner.killPidTree === 'function' ? injectedRunner.killPidTree : defaultRunner.killPidTree,
    waitPidDead: typeof injectedRunner.waitPidDead === 'function' ? injectedRunner.waitPidDead : defaultRunner.waitPidDead,
    launchTarget: typeof injectedRunner.launchTarget === 'function' ? injectedRunner.launchTarget : defaultRunner.launchTarget,
    waitForNewHeartbeat: typeof injectedRunner.waitForNewHeartbeat === 'function' ? injectedRunner.waitForNewHeartbeat : defaultRunner.waitForNewHeartbeat,
    verifyProcessIdentity: typeof injectedRunner.verifyProcessIdentity === 'function' ? injectedRunner.verifyProcessIdentity : defaultRunner.verifyProcessIdentity,
    focusWindow: typeof injectedRunner.focusWindow === 'function' ? injectedRunner.focusWindow : (Object.keys(injectedRunner).length === 0 && typeof defaultRunner.focusProcessWindow === 'function' ? defaultRunner.focusProcessWindow : null),
    captureWindow: typeof injectedRunner.captureWindow === 'function' ? injectedRunner.captureWindow : (Object.keys(injectedRunner).length === 0 && typeof defaultRunner.captureWindowGeometry === 'function' ? defaultRunner.captureWindowGeometry : null),
    restoreWindow: typeof injectedRunner.restoreWindow === 'function' ? injectedRunner.restoreWindow : (Object.keys(injectedRunner).length === 0 && typeof defaultRunner.restoreWindowGeometry === 'function' ? defaultRunner.restoreWindowGeometry : null),
  }
  const readyPollMs = toPositiveInt(options.readyPollMs, 250)
  const readyHeartbeatPollMs = toPositiveInt(options.readyHeartbeatPollMs, 100)

  const st = {
    phase: 'idle', // idle | restarting
    stage: null, // kill | launch | ready
    requestId: null,
    oldHostPid: null,
    oldBootId: null,
    killedPid: null,
    killResult: null,
    launchPid: null,
    launchStartedAt: null,
    readyDeadline: null,
    newHostPid: null,
    newBootId: null,
    startedAt: null,
    windowSnapshot: null,
  }

  let lastConfig = null
  let lastWaitKey = null
  let ticking = null
  let running = false
  let runPromise = null
  let stopRequested = false
  const waiters = new Set()

  function resetPhase() {
    st.phase = 'idle'
    st.stage = null
    st.requestId = null
    st.oldHostPid = null
    st.oldBootId = null
    st.killedPid = null
    st.killResult = null
    st.launchPid = null
    st.launchStartedAt = null
    st.readyDeadline = null
    st.newHostPid = null
    st.newBootId = null
    st.startedAt = null
    st.windowSnapshot = null
  }

  function getConfig() {
    if (configOverride) {
      lastConfig = { ...DEFAULTS, ...configOverride }
      return lastConfig
    }
    try {
      const loaded = loadConfig(homeDir, env)
      lastConfig = loaded && typeof loaded === 'object' ? { ...DEFAULTS, ...loaded } : { ...DEFAULTS }
    } catch (error) {
      emit({ event: 'failed', scope: 'config', error: errorText(error) })
      lastConfig = { ...DEFAULTS }
    }
    return lastConfig
  }

  function resolveTickMs(config = lastConfig) {
    const override = Number(options.tickMs)
    if (Number.isFinite(override) && override > 0) return Math.max(1, Math.floor(override))
    const poll = toPositiveInt(config?.pollIntervalMs, DEFAULTS.pollIntervalMs)
    return Math.min(1000, Math.max(100, Math.floor(poll / 4)))
  }

  async function markRequestFailed(id, error, failedStage = null) {
    const at = now()
    try {
      await persistRequest(paths, (req) => {
        if (!req || req.id !== id) return undefined
        if (req.status !== 'pending' && req.status !== 'restarting') return undefined
        return {
          ...req,
          status: 'failed',
          error,
          restart: { ...(req.restart || {}), error },
          finishedAt: at,
        }
      })
    } catch (persistError) {
      emit({ event: 'failed', requestId: id, error: 'PERSIST_FAILED: ' + errorText(persistError), stage: failedStage })
      resetPhase()
      return
    }
    emit({ event: 'failed', requestId: id, error, stage: failedStage })
    resetPhase()
  }

  async function restoreWindowAfterReady({ requestId, launchPid, hostPid, snapshot, fallbackPid = null, expectedImagePath = '', launchStartedAt = 0 }) {
    if (typeof runner.restoreWindow === 'function') {
      const timeoutMs = toPositiveInt(options.windowRestoreTimeoutMs, 30000)
      const pollMs = toPositiveInt(options.windowRestorePollMs, 250)
      let restore = null
      let spawnAttempts = 0
      for (let attempt = 1; attempt <= 2; attempt++) {
        spawnAttempts = attempt
        try {
          restore = await runner.restoreWindow(snapshot, { launchPid, hostPid, timeoutMs, pollMs, settleMs: toPositiveInt(options.windowRestoreSettleMs, 15000), expectedImagePath, launchStartedAt })
        } catch (error) {
          restore = { ok: false, focusOk: false, placementOk: false, error: 'RESTORE_ERROR: ' + errorText(error) }
        }
        if (restore && restore.ok) break
        if (attempt < 2) {
          try { await sleepFn(500) } catch { /* ignore */ }
        }
      }
      const targetPid = restore && restore.pid != null ? restore.pid : (launchPid ?? hostPid ?? null)
      const error = restore && restore.error ? String(restore.error).slice(0, 200) : null
      emit({
        event: 'window.restore',
        requestId,
        pid: targetPid,
        ok: Boolean(restore && restore.ok),
        focusOk: Boolean(restore && restore.focusOk),
        placementAttempted: Boolean(restore && restore.placementAttempted),
        placementOk: Boolean(restore && restore.placementOk),
        visible: Boolean(restore && restore.visible),
        method: restore && restore.method ? restore.method : null,
        attempts: restore && restore.attempts != null ? restore.attempts : spawnAttempts,
        waitedMs: restore && restore.waitedMs != null ? restore.waitedMs : null,
        error,
        snapshot: snapshot ? {
          showCmd: snapshot.showCmd ?? null,
          maximized: Boolean(snapshot.maximized),
          minimized: Boolean(snapshot.minimized),
          normalRect: snapshot.normalRect ?? null,
        } : null,
      })
      emit({
        event: 'window.focus',
        requestId,
        pid: targetPid,
        ok: Boolean(restore && restore.focusOk),
        method: restore && restore.method ? restore.method : null,
        attempts: restore && restore.attempts != null ? restore.attempts : spawnAttempts,
        error,
        placementOk: Boolean(restore && restore.placementOk),
      })
      return
    }
    if (typeof runner.focusWindow === 'function') {
      const focusTarget = fallbackPid ?? launchPid ?? hostPid ?? null
      let focus = null
      let focusAttempts = 0
      for (let attempt = 1; attempt <= 3; attempt++) {
        focusAttempts = attempt
        try {
          focus = await runner.focusWindow(focusTarget)
        } catch (error) {
          focus = { ok: false, method: null, error: 'FOCUS_ERROR: ' + errorText(error) }
        }
        if (focus && focus.ok) break
        if (attempt < 3) {
          try { await sleepFn(500) } catch { /* ignore */ }
        }
      }
      emit({
        event: 'window.focus',
        requestId,
        pid: focusTarget,
        ok: Boolean(focus && focus.ok),
        method: focus && focus.method ? focus.method : null,
        attempts: focusAttempts,
        error: focus && focus.error ? focus.error : null,
      })
    }
  }

  async function advanceRestarting(config) {
    if (st.phase !== 'restarting') return
    const id = st.requestId

    if (st.stage === 'kill') {
      const pid = st.killedPid
      const targetForKill = config.target
      const invalidTarget = validateTarget(targetForKill)
      if (invalidTarget) {
        await markRequestFailed(id, 'NO_TARGET', 'target')
        return
      }

      // SEC-1a: re-read heartbeat and refuse to kill if the host identity changed or went stale.
      const hb = readJson(paths.heartbeat, null)
      const staleMsForKill = toPositiveInt(config.heartbeatStaleMs, DEFAULTS.heartbeatStaleMs)
      const hbFresh = hb !== null && hb !== undefined && isHeartbeatFresh(hb, now(), staleMsForKill)
      const hbBootId = hb && typeof hb === 'object' ? hb.bootId : undefined
      const hbKilledPid = hb && typeof hb === 'object' ? Number(hb.killPid ?? hb.hostPid) : NaN
      const heartbeatMatches = Boolean(
        hb &&
        hbFresh &&
        hbBootId === st.oldBootId &&
        Number.isFinite(hbKilledPid) &&
        hbKilledPid === Number(pid),
      )
      if (!heartbeatMatches) {
        const detail = !hb || typeof hb !== 'object'
          ? 'heartbeat missing'
          : (!hbFresh ? 'heartbeat stale' : (hbBootId !== st.oldBootId ? 'heartbeat changed' : 'heartbeat pid changed'))
        emit({
          event: 'identity.mismatch',
          requestId: id,
          pid,
          reason: 'heartbeat',
          detail,
          oldBootId: st.oldBootId,
          heartbeatBootId: hbBootId ?? null,
          expectedKilledPid: pid,
          heartbeatKilledPid: Number.isFinite(hbKilledPid) ? hbKilledPid : null,
        })
        await markRequestFailed(id, 'IDENTITY_MISMATCH: heartbeat changed', 'kill')
        return
      }

      // SEC-1b: verify the pid still belongs to the configured target image.
      const expectedImage = path.basename(String(targetForKill.command))
      let identity = null
      try {
        identity = await runner.verifyProcessIdentity(pid, { expectedImage })
      } catch (error) {
        identity = { ok: false, image: null, error: errorText(error) }
      }
      if (!identity || identity.ok !== true) {
        const reason = identity && identity.error ? String(identity.error) : 'image verification failed'
        emit({
          event: 'identity.mismatch',
          requestId: id,
          pid,
          reason: 'image',
          expectedImage,
          image: identity?.image ?? null,
          error: reason,
        })
        await markRequestFailed(id, 'IDENTITY_MISMATCH: ' + reason, 'kill')
        return
      }

      if (st.windowSnapshot === null && typeof runner.captureWindow === 'function') {
        let captured = null
        try {
          captured = await runner.captureWindow(pid)
        } catch (error) {
          captured = { ok: false, error: 'CAPTURE_ERROR: ' + errorText(error) }
        }
        const captureOk = Boolean(captured && captured.ok === true)
        st.windowSnapshot = captureOk ? captured : null
        emit({
          event: 'window.capture',
          requestId: id,
          pid,
          ok: captureOk,
          showCmd: captured && captured.showCmd != null ? captured.showCmd : null,
          maximized: Boolean(captured && captured.maximized),
          minimized: Boolean(captured && captured.minimized),
          normalRect: captured && captured.normalRect ? captured.normalRect : null,
          rect: captured && captured.rect ? captured.rect : null,
          error: captureOk ? null : (captured && captured.error ? captured.error : 'WINDOW_NOT_FOUND'),
        })
        if (captureOk) {
          try {
            await persistRequest(paths, (req) => {
              if (!req || req.id !== id || req.status !== 'restarting') return undefined
              return { ...req, restart: { ...(req.restart || {}), window: captured } }
            })
          } catch (error) {
            emit({ event: 'failed', scope: 'window.capture.persist', requestId: id, error: 'PERSIST_FAILED: ' + errorText(error), stage: 'kill' })
          }
        }
      }

      emit({ event: 'kill', requestId: id, pid, oldHostPid: st.oldHostPid, oldBootId: st.oldBootId })
      let result = null
      try {
        result = await runner.killPidTree(pid)
      } catch (error) {
        result = { ok: false, pid, error: errorText(error), stillAlive: null }
      }
      st.killResult = result && typeof result === 'object' ? result : { ok: false, error: 'NO_KILL_RESULT' }
      emit({
        event: 'kill.done',
        requestId: id,
        pid,
        ok: Boolean(st.killResult.ok),
        method: st.killResult.method ?? null,
        exitCode: st.killResult.exitCode ?? null,
        stillAlive: st.killResult.stillAlive ?? null,
        error: st.killResult.error ?? null,
      })
      const killWaitMs = toPositiveInt(
        options.killTimeoutMs,
        toPositiveInt(config.killTimeoutMs, Math.min(toPositiveInt(config.readyTimeoutMs, DEFAULTS.readyTimeoutMs), 10000)),
      )
      let dead = false
      try {
        dead = Boolean(await runner.waitPidDead(pid, killWaitMs, {
          isPidAlive: isPidAliveFn,
          now,
          sleep: sleepFn,
          pollMs: toPositiveInt(options.killPollMs, 50),
        }))
      } catch (error) {
        emit({ event: 'failed', requestId: id, error: 'KILL_WAIT_ERROR: ' + errorText(error), stage: 'kill' })
        dead = false
        try { dead = !isPidAliveFn(pid) } catch { dead = false }
      }
      if (!dead) {
        const errorCode = st.killResult.ok === false
          ? 'KILL_FAILED: ' + (st.killResult.error || 'unknown-error')
          : 'KILL_TIMEOUT'
        await markRequestFailed(id, errorCode, 'kill')
        return
      }
      st.stage = 'launch'
    }

    if (st.stage === 'launch') {
      const target = config.target
      const invalid = validateTarget(target)
      if (invalid) {
        await markRequestFailed(id, 'NO_TARGET', 'target')
        return
      }
      const launchStartedAt = now()
      st.launchStartedAt = launchStartedAt
      emit({
        event: 'launch',
        requestId: id,
        command: target.command,
        argc: Array.isArray(target.args) ? target.args.length : 0,
      })
      let launched
      try {
        launched = await runner.launchTarget(target, {
          outFile: paths.hostOut,
          errFile: paths.hostErr,
          env,
          cwd: target.cwd,
        })
      } catch (error) {
        await markRequestFailed(id, 'LAUNCH_FAILED: ' + errorText(error), 'launch')
        return
      }
      const launchPid = Number(launched?.pid)
      if (!Number.isInteger(launchPid) || launchPid <= 0) {
        await markRequestFailed(id, 'LAUNCH_FAILED: target did not return a pid', 'launch')
        return
      }
      st.launchPid = launchPid
      st.readyDeadline = launchStartedAt + toPositiveInt(config.readyTimeoutMs, DEFAULTS.readyTimeoutMs)
      try {
        await persistRequest(paths, (req) => {
          if (!req || req.id !== id || req.status !== 'restarting') return undefined
          return {
            ...req,
            restart: {
              ...(req.restart || {}),
              launchPid,
              launchStartedAt,
            },
          }
        })
      } catch (error) {
        emit({ event: 'failed', scope: 'launch.persist', requestId: id, error: 'PERSIST_FAILED: ' + errorText(error), stage: 'launch' })
      }
      st.stage = 'ready'
      emit({ event: 'launch.spawned', requestId: id, pid: launchPid })
    }

    if (st.stage === 'ready') {
      const current = now()
      const remaining = st.readyDeadline - current
      if (remaining <= 0) {
        await markRequestFailed(id, 'READY_TIMEOUT', 'ready')
        return
      }
      const slice = Math.min(remaining, readyPollMs)
      const pollMs = Math.min(readyHeartbeatPollMs, Math.max(1, slice))
      let heartbeat = null
      try {
        heartbeat = await runner.waitForNewHeartbeat({
          paths,
          oldBootId: st.oldBootId,
          launchStartedAt: st.launchStartedAt,
          timeoutMs: slice,
          pollMs,
          deps: { isPidAlive: isPidAliveFn, now, sleep: sleepFn, pollMs },
        })
      } catch (error) {
        emit({ event: 'failed', scope: 'ready', requestId: id, error: 'READY_WAIT_ERROR: ' + errorText(error), stage: 'ready' })
        heartbeat = null
      }
      const ready = Boolean(
        heartbeat &&
        defaultRunner.isReadyHeartbeat(heartbeat, {
          oldBootId: st.oldBootId,
          launchStartedAt: st.launchStartedAt,
          isPidAlive: isPidAliveFn,
        }),
      )
      if (!ready) {
        if (now() >= st.readyDeadline) {
          await markRequestFailed(id, 'READY_TIMEOUT', 'ready')
        }
        return
      }
      const completedAt = now()
      try {
        await persistRequest(paths, (req) => {
          if (!req || req.id !== id) return undefined
          if (req.status !== 'restarting') return undefined
          return {
            ...req,
            status: 'completed',
            error: null,
            restart: {
              ...(req.restart || {}),
              newHostPid: heartbeat.hostPid ?? null,
              newBootId: heartbeat.bootId ?? null,
              completedAt,
              error: null,
            },
            finishedAt: completedAt,
          }
        })
      } catch (error) {
        emit({ event: 'failed', requestId: id, error: 'PERSIST_FAILED: ' + errorText(error), stage: 'ready' })
        resetPhase()
        return
      }
      st.newHostPid = heartbeat.hostPid ?? null
      st.newBootId = heartbeat.bootId ?? null
      emit({
        event: 'ready',
        requestId: id,
        newHostPid: heartbeat.hostPid ?? null,
        newBootId: heartbeat.bootId ?? null,
        launchPid: st.launchPid,
      })
      await restoreWindowAfterReady({
        requestId: id,
        launchPid: st.launchPid,
        hostPid: heartbeat.hostPid ?? null,
        snapshot: st.windowSnapshot,
        expectedImagePath: config.target?.command ?? '',
        launchStartedAt: st.launchStartedAt ?? 0,
      })
      resetPhase()
    }
  }

  async function recoverRestarting({ config, request, heartbeat, nowMs }) {
    const id = request.id
    const restart = request.restart && typeof request.restart === 'object' ? request.restart : {}
    const oldHostPid = restart.oldHostPid ?? null
    const oldBootId = restart.oldBootId ?? null
    const killedPid = restart.killedPid ?? oldHostPid
    const restartStartedAtRaw = Number(restart.startedAt)
    const restartStartedAt = Number.isFinite(restartStartedAtRaw) ? restartStartedAtRaw : 0
    const hb = heartbeat && typeof heartbeat === 'object' ? heartbeat : null
    const hbBootId = hb && typeof hb.bootId === 'string' && hb.bootId !== '' ? hb.bootId : null
    const hbHostPid = hb ? Number(hb.hostPid) : NaN
    const hbUpdatedAt = hb ? Number(hb.updatedAt) : NaN
    let hbHostAlive = false
    if (Number.isInteger(hbHostPid) && hbHostPid > 0) {
      try { hbHostAlive = Boolean(isPidAliveFn(hbHostPid)) } catch { hbHostAlive = false }
    }
    const newHostReady = Boolean(
      hbBootId &&
      hbBootId !== oldBootId &&
      hbHostAlive &&
      Number.isFinite(hbUpdatedAt) &&
      hbUpdatedAt >= restartStartedAt,
    )

    if (newHostReady) {
      const completedAt = now()
      const recoveredLaunchPid = Number(restart.launchPid) > 0 ? Number(restart.launchPid) : null
      const recoveredWindowSnapshot = restart.window && restart.window.ok === true ? restart.window : null
      try {
        await persistRequest(paths, (req) => {
          if (!req || req.id !== id || req.status !== 'restarting') return undefined
          return {
            ...req,
            status: 'completed',
            error: null,
            restart: {
              ...(req.restart || {}),
              newHostPid: hb.hostPid,
              newBootId: hb.bootId,
              completedAt,
              error: null,
            },
            finishedAt: completedAt,
          }
        })
      } catch (error) {
        emit({ event: 'failed', requestId: id, error: 'PERSIST_FAILED: ' + errorText(error), stage: 'recover' })
        return
      }
      resetPhase()
      emit({
        event: 'recover.completed',
        requestId: id,
        newHostPid: hb.hostPid,
        newBootId: hb.bootId,
        completedAt,
      })
      if (recoveredLaunchPid !== null || recoveredWindowSnapshot !== null) {
        await restoreWindowAfterReady({
          requestId: id,
          launchPid: recoveredLaunchPid,
          hostPid: hb.hostPid ?? null,
          snapshot: recoveredWindowSnapshot,
          expectedImagePath: config.target?.command ?? '',
          launchStartedAt: Number(restart.launchStartedAt) || 0,
        })
      }
      return
    }

    // Resume the in-memory restarting phase without repeating already-completed steps.
    st.phase = 'restarting'
    st.requestId = id
    st.oldHostPid = oldHostPid
    st.oldBootId = oldBootId
    st.killedPid = killedPid
    st.killResult = null
    st.newHostPid = null
    st.newBootId = null
    st.startedAt = restartStartedAt
    st.windowSnapshot = restart.window && restart.window.ok === true ? restart.window : null
    const persistedLaunchPidRaw = Number(restart.launchPid)
    const persistedLaunchStartedAtRaw = Number(restart.launchStartedAt)
    const hasPersistedLaunchPid = Number.isInteger(persistedLaunchPidRaw) && persistedLaunchPidRaw > 0
    const hasPersistedLaunchStartedAt = restart.launchStartedAt !== null &&
      restart.launchStartedAt !== undefined &&
      Number.isFinite(persistedLaunchStartedAtRaw)
    let launchPidAlive = false
    if (hasPersistedLaunchPid) {
      try { launchPidAlive = Boolean(isPidAliveFn(persistedLaunchPidRaw)) } catch { launchPidAlive = false }
    }
    let killedPidAlive = false
    const killedPidNum = Number(killedPid)
    if (Number.isInteger(killedPidNum) && killedPidNum > 0) {
      try { killedPidAlive = Boolean(isPidAliveFn(killedPidNum)) } catch { killedPidAlive = false }
    }
    st.launchPid = null
    st.launchStartedAt = null
    st.readyDeadline = null
    if (hasPersistedLaunchPid && launchPidAlive && hasPersistedLaunchStartedAt) {
      st.launchPid = persistedLaunchPidRaw
      st.launchStartedAt = persistedLaunchStartedAtRaw
      st.readyDeadline = st.launchStartedAt + toPositiveInt(config.readyTimeoutMs, DEFAULTS.readyTimeoutMs)
      st.stage = 'ready'
    } else if (killedPidAlive) {
      st.stage = 'kill'
    } else {
      st.stage = 'launch'
    }
    emit({
      event: 'recover.resume',
      requestId: id,
      stage: st.stage,
      oldHostPid,
      oldBootId,
      killedPid,
      launchPid: st.launchPid,
      launchStartedAt: st.launchStartedAt,
      readyDeadline: st.readyDeadline,
    })
    await advanceRestarting(config)
  }

  async function tickOnce() {
    if (stopRequested) return
    const config = getConfig()
    const nowMs = now()
    const heartbeat = readJson(paths.heartbeat, null)
    const request = readJson(paths.request, null)

    if (st.phase === 'restarting') {
      await advanceRestarting(config)
      return
    }

    if (request && typeof request === 'object' && request.status === 'restarting') {
      await recoverRestarting({ config, request, heartbeat, nowMs })
      return
    }

    if (!request || typeof request !== 'object') {
      lastWaitKey = null
      return
    }
    if (request.status !== 'pending') {
      lastWaitKey = null
      return
    }

    const staleMs = toPositiveInt(config.heartbeatStaleMs, DEFAULTS.heartbeatStaleMs)
    const killPidCandidate = heartbeat?.killPid ?? heartbeat?.hostPid
    const fresh = heartbeat !== null && heartbeat !== undefined && isHeartbeatFresh(heartbeat, nowMs, staleMs)
    let hostAlive = false
    if (fresh && killPidCandidate !== undefined && killPidCandidate !== null) {
      try { hostAlive = Boolean(isPidAliveFn(killPidCandidate)) } catch { hostAlive = false }
    }
    const decision = evaluateRestart({
      request,
      heartbeat,
      now: nowMs,
      staleMs,
      hostAlive,
    })
    if (!decision || decision.kind === 'none') return

    if (decision.kind === 'wait') {
      if (decision.poll) {
        let changed = false
        await persistRequest(paths, (req) => {
          if (!req || req.status !== 'pending' || req.id !== request.id) return undefined
          const polls = Array.isArray(req.polls) ? req.polls.slice() : []
          const nextPollAt = decision.nextPollAt === undefined ? (req.nextPollAt ?? null) : decision.nextPollAt
          if (polls.some((p) => p && p.index === decision.poll.index)) {
            if (req.nextPollAt === nextPollAt) return undefined
            changed = true
            return { ...req, nextPollAt }
          }
          polls.push(decision.poll)
          changed = true
          return { ...req, polls, nextPollAt }
        })
        if (changed) {
          emit({
            event: 'poll',
            requestId: request.id,
            ...decision.poll,
            nextPollAt: decision.nextPollAt === undefined ? null : decision.nextPollAt,
          })
        }
      }
      const waitKey = `${request.id}:${decision.reason}`
      if (lastWaitKey !== waitKey) {
        lastWaitKey = waitKey
        emit({
          event: 'tick.wait',
          requestId: request.id,
          mode: request.mode,
          reason: decision.reason,
          activeCount: decision.activeCount ?? heartbeat?.activeCount ?? null,
        })
      }
      return
    }

    if (decision.kind === 'restart') {
      // Client-driven typing/draft lease: only actual keyboard input or a non-empty
      // composer draft holds the restart (mouse movement no longer delays it).
      try {
        const busyRecord = readJson(paths.humanBusy, null)
        if (busyRecord && busyRecord.busy === true && Number.isFinite(busyRecord.updatedAt) && nowMs - busyRecord.updatedAt <= 3500) {
          const waitKey = request.id + ':human-busy'
          if (lastWaitKey !== waitKey) {
            lastWaitKey = waitKey
            emit({ event: 'tick.wait', requestId: request.id, mode: request.mode, reason: 'human-busy', activeCount: heartbeat?.activeCount ?? null })
          }
          return
        }
      } catch { /* ignore */ }
      // Legacy fallback used only when a provider is injected (unit tests).
      // Do not take the app away while the human is actively typing or clicking.
      const humanInputGuardMs = toPositiveInt(config.humanInputGuardMs, DEFAULTS.humanInputGuardMs)
      let inputIdleMs = null
      if (typeof humanInputIdleMs === 'function') {
        try { inputIdleMs = await humanInputIdleMs() } catch { inputIdleMs = null }
      }
      if (Number.isFinite(inputIdleMs) && inputIdleMs >= 0 && inputIdleMs < humanInputGuardMs) {
        const waitKey = request.id + ':human-input'
        if (lastWaitKey !== waitKey) {
          lastWaitKey = waitKey
          emit({
            event: 'tick.wait',
            requestId: request.id,
            mode: request.mode,
            reason: 'human-input',
            activeCount: heartbeat?.activeCount ?? null,
            inputIdleMs: Math.round(inputIdleMs),
            humanInputGuardMs,
          })
        }
        return
      }
      lastWaitKey = null
      const invalid = validateTarget(config.target)
      if (invalid) {
        await markRequestFailed(request.id, 'NO_TARGET', 'target')
        return
      }
      const killed = heartbeat?.killPid ?? heartbeat?.hostPid ?? null
      const oldHostPid = heartbeat?.hostPid ?? null
      const oldBootId = heartbeat?.bootId ?? null
      const attempt = Number.isInteger(request.restart?.attempt) && request.restart.attempt > 0
        ? request.restart.attempt
        : 1
      let persisted = null
      await persistRequest(paths, (req) => {
        if (!req || req.status !== 'pending' || req.id !== request.id) return undefined
        const polls = Array.isArray(req.polls) ? req.polls.slice() : []
        if (decision.poll && !polls.some((p) => p && p.index === decision.poll.index)) {
          polls.push(decision.poll)
        }
        persisted = {
          ...req,
          status: 'restarting',
          polls,
          nextPollAt: null,
          restart: {
            ...(req.restart || {}),
            attempt,
            startedAt: nowMs,
            oldHostPid,
            oldBootId,
            killedPid: killed,
            newHostPid: null,
            newBootId: null,
            completedAt: null,
            error: null,
          },
        }
        return persisted
      })
      if (!persisted) return
      if (decision.poll) {
        emit({
          event: 'poll',
          requestId: request.id,
          ...decision.poll,
          nextPollAt: null,
        })
      }
      emit({
        event: 'decision',
        requestId: request.id,
        decision: 'restart',
        reason: decision.reason,
        mode: request.mode,
        attempt,
        oldHostPid,
        oldBootId,
        killedPid: killed,
      })
      st.phase = 'restarting'
      st.stage = 'kill'
      st.requestId = request.id
      st.oldHostPid = oldHostPid
      st.oldBootId = oldBootId
      st.killedPid = killed
      st.killResult = null
      st.launchPid = null
      st.launchStartedAt = null
      st.readyDeadline = null
      st.newHostPid = null
      st.newBootId = null
      st.startedAt = nowMs
      st.windowSnapshot = null
      await advanceRestarting(config)
    }
  }

  function tick() {
    if (ticking) return ticking
    ticking = (async () => {
      try {
        await tickOnce()
      } finally {
        ticking = null
      }
    })()
    return ticking
  }

  function waitForSleep(ms) {
    if (stopRequested) return Promise.resolve()
    return new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        waiters.delete(done)
        resolve()
      }
      waiters.add(done)
      try {
        Promise.resolve(sleepFn(ms)).then(done, done)
      } catch {
        done()
      }
    })
  }

  async function run() {
    if (runPromise) return runPromise
    if (stopRequested) return undefined
    running = true
    runPromise = (async () => {
      try {
        while (!stopRequested) {
          if (shouldStop) {
            let stopNow = false
            try { stopNow = Boolean(shouldStop()) } catch { stopNow = false }
            if (stopNow) {
              emit({ event: 'supervisor.lock.lost' })
              break
            }
          }
          try {
            await tick()
          } catch (error) {
            emit({ event: 'failed', scope: 'tick', error: errorText(error) })
          }
          if (stopRequested) break
          const interval = resolveTickMs(getConfig())
          await waitForSleep(interval)
        }
      } finally {
        running = false
        runPromise = null
      }
    })()
    return runPromise
  }

  function stop() {
    stopRequested = true
    running = false
    for (const wake of [...waiters]) {
      try { wake() } catch {}
    }
  }

  function getState() {
    return {
      phase: st.phase,
      stage: st.stage,
      requestId: st.requestId,
      oldHostPid: st.oldHostPid,
      oldBootId: st.oldBootId,
      killedPid: st.killedPid,
      killResult: st.killResult ? { ...st.killResult } : null,
      launchPid: st.launchPid,
      launchStartedAt: st.launchStartedAt,
      readyDeadline: st.readyDeadline,
      newHostPid: st.newHostPid,
      newBootId: st.newBootId,
      startedAt: st.startedAt,
      running,
      stopped: stopRequested,
      tickMs: resolveTickMs(lastConfig),
    }
  }

  return { tick, run, stop, getState }
}
