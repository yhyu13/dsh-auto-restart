import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn as defaultSpawn, spawnSync as defaultSpawnSync } from 'node:child_process'
import {
  readJson as sharedReadJson,
  isPidAlive as sharedIsPidAlive,
  sleep as sharedSleep,
  ensureDirSync,
} from '../shared/fs-store.mjs'

function toPositiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function normalizePid(pid) {
  const n = Number(pid)
  return Number.isInteger(n) && n > 0 ? n : null
}

function errorText(error) {
  if (!error) return 'unknown-error'
  if (typeof error === 'string') return error
  return error.message || error.code || String(error)
}

function baseNameAny(value) {
  const s = String(value ?? '').trim()
  if (!s) return ''
  const parts = s.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1]
}

function parseCsvFirstColumn(line) {
  const s = String(line ?? '').trim()
  if (!s.startsWith('"')) return s.split(',')[0].trim()
  let out = ''
  for (let i = 1; i < s.length; i++) {
    const ch = s[i]
    if (ch === '"') {
      if (s[i + 1] === '"') {
        out += '"'
        i++
      } else {
        break
      }
    } else {
      out += ch
    }
  }
  return out
}

/**
 * Verify that pid still belongs to the expected executable image.
 * win32: tasklist.exe /FI "PID eq <pid>" /FO CSV /NH (first CSV column, quotes stripped).
 * other: ps -p <pid> -o comm= (basename of the first line).
 * Returns { ok, image, error }; missing pid -> error 'PROCESS_NOT_FOUND'.
 */
export function verifyProcessIdentity(pid, opts = {}) {
  const target = normalizePid(pid)
  const platform = opts.platform ?? process.platform
  if (target === null) return { ok: false, image: null, error: 'INVALID_PID' }
  const expected = baseNameAny(opts.expectedImage)
  if (!expected) return { ok: false, image: null, error: 'EXPECTED_IMAGE_MISSING' }
  const spawnSyncImpl = typeof opts.spawnSyncImpl === 'function' ? opts.spawnSyncImpl : defaultSpawnSync

  if (platform === 'win32') {
    let res
    try {
      res = spawnSyncImpl('tasklist.exe', ['/FI', `PID eq ${target}`, '/FO', 'CSV', '/NH'], {
        windowsHide: true,
        encoding: 'utf8',
      })
    } catch (error) {
      return { ok: false, image: null, error: 'TASKLIST_FAILED: ' + errorText(error) }
    }
    if (res?.error) return { ok: false, image: null, error: 'TASKLIST_FAILED: ' + errorText(res.error) }
    const stdout = res?.stdout != null ? String(res.stdout) : ''
    const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    const csvLine = lines.find((line) => line.startsWith('"'))
    if (!csvLine) return { ok: false, image: null, error: 'PROCESS_NOT_FOUND' }
    const image = parseCsvFirstColumn(csvLine).trim()
    if (!image) return { ok: false, image: null, error: 'PROCESS_NOT_FOUND' }
    if (image.toLowerCase() !== expected.toLowerCase()) {
      return { ok: false, image, error: `IMAGE_MISMATCH: expected ${expected}, got ${image}` }
    }
    return { ok: true, image, error: null }
  }

  let res
  try {
    res = spawnSyncImpl('ps', ['-p', String(target), '-o', 'comm='], { windowsHide: true, encoding: 'utf8' })
  } catch (error) {
    return { ok: false, image: null, error: 'PS_FAILED: ' + errorText(error) }
  }
  if (res?.error) return { ok: false, image: null, error: 'PS_FAILED: ' + errorText(res.error) }
  const stdout = res?.stdout != null ? String(res.stdout) : ''
  const status = res?.status != null ? res.status : (res?.exitCode != null ? res.exitCode : 0)
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (status !== 0 || lines.length === 0) return { ok: false, image: null, error: 'PROCESS_NOT_FOUND' }
  const image = baseNameAny(lines[0])
  if (!image) return { ok: false, image: null, error: 'PROCESS_NOT_FOUND' }
  if (image !== expected) {
    return { ok: false, image, error: `IMAGE_MISMATCH: expected ${expected}, got ${image}` }
  }
  return { ok: true, image, error: null }
}

/**
 * Best-effort: bring a freshly launched app window to the foreground.
 * Windows only: uses WScript.Shell.AppActivate(pid) from a hidden PowerShell.
 * Returns { ok, pid?, method?, skipped?, error? } and never throws.
 */
export function focusProcessWindow(pid, opts = {}) {
  const target = normalizePid(pid)
  const platform = opts.platform ?? process.platform
  if (target === null) return { ok: false, error: 'INVALID_PID' }
  if (platform !== 'win32') return { ok: false, skipped: true, error: 'UNSUPPORTED_PLATFORM' }
  const spawnSyncImpl = typeof opts.spawnSyncImpl === 'function' ? opts.spawnSyncImpl : defaultSpawnSync
  const powershell = opts.powershellPath ?? 'powershell.exe'
  const script = "$ws = New-Object -ComObject WScript.Shell; if ($ws.AppActivate(" + target + ")) { 'FOCUSED' } else { 'NOT_FOCUSED' }"
  try {
    const res = spawnSyncImpl(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 8000,
    })
    const stdout = res?.stdout != null ? String(res.stdout).trim() : ''
    const ok = stdout.includes('FOCUSED') && !stdout.includes('NOT_FOCUSED') && !res?.error
    return {
      ok,
      pid: target,
      method: 'WScript.Shell.AppActivate',
      stdout: stdout.slice(0, 200),
      error: ok ? null : (res?.error ? errorText(res.error) : (stdout || 'NOT_FOCUSED')),
    }
  } catch (error) {
    return { ok: false, pid: target, method: 'WScript.Shell.AppActivate', error: errorText(error) }
  }
}

function parseWindowHelperOutput(stdout) {
  const text = stdout != null ? String(stdout).trim() : ''
  if (!text) return null
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const value = JSON.parse(lines[i])
      if (value && typeof value === 'object') return value
    } catch { /* try the previous line */ }
  }
  return null
}

function windowHelperDefaults(opts = {}) {
  return {
    spawnSyncImpl: typeof opts.spawnSyncImpl === 'function' ? opts.spawnSyncImpl : defaultSpawnSync,
    powershell: opts.powershellPath ?? 'powershell.exe',
    scriptPath: opts.windowScriptPath ?? fileURLToPath(new URL('../../scripts/win-window.ps1', import.meta.url)),
    platform: opts.platform ?? process.platform,
  }
}

function validWindowRect(rect) {
  if (!rect || typeof rect !== 'object') return false
  const left = Number(rect.left), top = Number(rect.top), right = Number(rect.right), bottom = Number(rect.bottom)
  return [left, top, right, bottom].every(Number.isFinite) && right > left && bottom > top && [left, top, right, bottom].every((v) => Math.abs(v) <= 1000000)
}

/**
 * Windows only: capture the top-level DSH window placement before a restart.
 * Returns a small, versioned snapshot (no window title); never throws.
 */
export function captureWindowGeometry(pid, opts = {}) {
  const target = normalizePid(pid)
  const defaults = windowHelperDefaults(opts)
  if (target === null) return { ok: false, error: 'INVALID_PID' }
  if (defaults.platform !== 'win32') return { ok: false, skipped: true, error: 'UNSUPPORTED_PLATFORM' }
  try {
    const res = defaults.spawnSyncImpl(defaults.powershell, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', defaults.scriptPath,
      '-Mode', 'capture', '-ProcessId', String(target),
    ], { windowsHide: true, encoding: 'utf8', timeout: 12000 })
    const payload = parseWindowHelperOutput(res?.stdout)
    if (!payload) return { ok: false, pid: target, method: 'Win32.GetWindowPlacement', error: res?.error ? errorText(res.error) : 'NO_JSON_OUTPUT' }
    if (payload.ok !== true) return { ok: false, pid: target, method: 'Win32.GetWindowPlacement', error: payload.error ?? 'WINDOW_NOT_FOUND' }
    if (!validWindowRect(payload.rect) || !validWindowRect(payload.normalRect)) {
      return { ok: false, pid: target, method: 'Win32.GetWindowPlacement', error: 'INVALID_WINDOW_RECT' }
    }
    return {
      ok: true,
      schema: payload.schema ?? 'dsh-auto-restart.window.v1',
      pid: target,
      rect: payload.rect,
      normalRect: payload.normalRect,
      showCmd: Number(payload.showCmd),
      placementFlags: Number.isFinite(Number(payload.placementFlags)) ? Number(payload.placementFlags) : 0,
      maximized: payload.maximized === true,
      minimized: payload.minimized === true,
      restoreToMaximized: payload.restoreToMaximized === true,
      capturedAt: payload.capturedAt ?? null,
      method: 'Win32.GetWindowPlacement',
    }
  } catch (error) {
    return { ok: false, pid: target, method: 'Win32.GetWindowPlacement', error: errorText(error) }
  }
}

/**
 * Windows only: wait for the freshly launched window, apply the captured
 * placement when available, then try to bring it to the foreground.
 * The helper tries SetForegroundWindow / AttachThreadInput / AllowSetForegroundWindow /
 * SwitchToThisWindow and reports what actually worked; never throws.
 */
export function restoreWindowGeometry(snapshot, opts = {}) {
  const defaults = windowHelperDefaults(opts)
  if (defaults.platform !== 'win32') return { ok: false, skipped: true, error: 'UNSUPPORTED_PLATFORM' }
  const rawPids = Array.isArray(opts.pids) ? opts.pids : [opts.launchPid]
  const pids = [...new Set(rawPids.map(normalizePid).filter((p) => p !== null))]
  if (pids.length === 0) return { ok: false, error: 'INVALID_PID' }
  const timeoutMs = toPositiveInt(opts.timeoutMs, 30000)
  const pollMs = toPositiveInt(opts.pollMs, 250)
  let safeSnapshot = null
  if (snapshot && typeof snapshot === 'object' && snapshot.ok === true && validWindowRect(snapshot.normalRect) && Number.isFinite(Number(snapshot.showCmd))) {
    safeSnapshot = {
      schema: 'dsh-auto-restart.window.v1',
      normalRect: {
        left: Number(snapshot.normalRect.left),
        top: Number(snapshot.normalRect.top),
        right: Number(snapshot.normalRect.right),
        bottom: Number(snapshot.normalRect.bottom),
      },
      showCmd: Number(snapshot.showCmd),
      maximized: snapshot.maximized === true,
      minimized: snapshot.minimized === true,
      restoreToMaximized: snapshot.restoreToMaximized === true,
    }
  }
  const base64 = safeSnapshot ? Buffer.from(JSON.stringify(safeSnapshot), 'utf8').toString('base64') : ''
  try {
    const res = defaults.spawnSyncImpl(defaults.powershell, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', defaults.scriptPath,
      '-Mode', 'restore', '-ProcessIds', pids.join(','),
      '-SnapshotBase64', base64, '-TimeoutMs', String(timeoutMs), '-PollMs', String(pollMs),
      '-SettleMs', String(toPositiveInt(opts.settleMs, 15000)),
      '-ExpectedPath', String(opts.expectedImagePath ?? ''),
      '-MinStartMs', String(Number.isFinite(Number(opts.launchStartedAt)) ? Number(opts.launchStartedAt) : 0),
      '-MaxStartMs', String(Number.isFinite(Number(opts.launchStartedAt)) && Number(opts.launchStartedAt) > 0 ? Number(opts.launchStartedAt) + 120000 : 0),
    ], { windowsHide: true, encoding: 'utf8', timeout: timeoutMs + 15000 })
    const payload = parseWindowHelperOutput(res?.stdout)
    if (!payload) return { ok: false, focusOk: false, error: res?.error ? errorText(res.error) : 'NO_JSON_OUTPUT' }
    return payload
  } catch (error) {
    return { ok: false, focusOk: false, error: errorText(error) }
  }
}

/**
 * A heartbeat is "ready" for a freshly launched target only when:
 * - bootId is a non-empty string different from oldBootId
 * - updatedAt is numeric and >= launchStartedAt
 * - hostPid is a live positive pid
 */
export function isReadyHeartbeat(heartbeat, { oldBootId = null, launchStartedAt = 0, isPidAlive = sharedIsPidAlive } = {}) {
  if (!heartbeat || typeof heartbeat !== 'object') return false
  if (typeof heartbeat.bootId !== 'string' || heartbeat.bootId === '') return false
  if (oldBootId !== null && oldBootId !== undefined && heartbeat.bootId === oldBootId) return false
  if (!Number.isFinite(heartbeat.updatedAt)) return false
  if (Number.isFinite(launchStartedAt) && heartbeat.updatedAt < launchStartedAt) return false
  const hostPid = normalizePid(heartbeat.hostPid)
  if (hostPid === null) return false
  try {
    if (!isPidAlive(hostPid)) return false
  } catch {
    return false
  }
  return true
}

/**
 * Poll until pid is no longer alive or timeoutMs elapses.
 * Returns true when dead, false on timeout. All deps are injectable.
 */
export async function waitPidDead(pid, timeoutMs = 5000, deps = {}) {
  const target = normalizePid(pid)
  if (target === null) return true
  const isAlive = typeof deps.isPidAlive === 'function' ? deps.isPidAlive : sharedIsPidAlive
  const now = typeof deps.now === 'function' ? deps.now : Date.now
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : sharedSleep
  const pollMs = toPositiveInt(deps.pollMs, 50)
  const numericTimeout = Number(timeoutMs)
  const total = Number.isFinite(numericTimeout) ? Math.max(0, numericTimeout) : 0
  const deadline = now() + total
  const maxIterations = Math.max(1, Math.ceil(total / pollMs)) + 10
  for (let i = 0; i < maxIterations; i++) {
    let alive = true
    try { alive = Boolean(isAlive(target)) } catch { alive = false }
    if (!alive) return true
    if (now() >= deadline) return false
    await sleep(pollMs)
  }
  try { return !isAlive(target) } catch { return true }
}

/**
 * Kill a pid tree.
 * win32: taskkill.exe /PID <pid> /T /F
 * other: SIGTERM, wait grace, then SIGKILL and wait again.
 * Always returns a diagnosable result object (never throws for normal failures).
 */
export async function killPidTree(pid, opts = {}) {
  const target = normalizePid(pid)
  const platform = opts.platform ?? process.platform
  if (target === null) {
    return { ok: false, pid, platform, method: 'none', error: 'INVALID_PID', stillAlive: false }
  }
  const isAlive = typeof opts.isPidAlive === 'function' ? opts.isPidAlive : sharedIsPidAlive
  let initiallyAlive = false
  try { initiallyAlive = Boolean(isAlive(target)) } catch { initiallyAlive = false }
  if (!initiallyAlive) {
    return { ok: true, pid: target, platform, method: 'already-dead', stillAlive: false, exitCode: null, error: null }
  }

  if (platform === 'win32') {
    const spawnSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : defaultSpawnSync
    const taskkill = opts.taskkillPath ?? 'taskkill.exe'
    const args = ['/PID', String(target), '/T', '/F']
    let res
    try {
      res = spawnSync(taskkill, args, { windowsHide: true, encoding: 'utf8' })
    } catch (error) {
      return {
        ok: false, pid: target, platform, method: 'taskkill', exitCode: null,
        error: errorText(error), stillAlive: true,
      }
    }
    const exitCode = res?.status != null ? res.status : (res?.exitCode != null ? res.exitCode : null)
    const stdout = res?.stdout != null ? String(res.stdout).trim() : ''
    const stderr = res?.stderr != null ? String(res.stderr).trim() : ''
    const spawnError = res?.error ? errorText(res.error) : null
    let stillAlive = false
    try { stillAlive = Boolean(isAlive(target)) } catch { stillAlive = false }
    const ok = !spawnError && (exitCode === 0 || !stillAlive)
    return {
      ok,
      pid: target,
      platform,
      method: 'taskkill',
      exitCode,
      signal: res?.signal ?? null,
      stdout,
      stderr,
      error: spawnError ?? (ok ? null : `TASKKILL_FAILED: exit ${exitCode}${stderr ? ' ' + stderr : ''}`),
      stillAlive,
    }
  }

  // POSIX: SIGTERM -> wait grace -> SIGKILL -> wait
  const processKill = typeof opts.processKill === 'function'
    ? opts.processKill
    : (targetPid, signal) => process.kill(targetPid, signal)
  const now = typeof opts.now === 'function' ? opts.now : Date.now
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : sharedSleep
  const graceMs = toPositiveInt(opts.graceMs ?? opts.timeoutMs, 1500)
  const killWaitMs = toPositiveInt(opts.waitTimeoutMs ?? opts.timeoutMs, 5000)
  const pollMs = toPositiveInt(opts.pollMs, 50)
  const waitDeps = { isPidAlive: isAlive, now, sleep, pollMs }
  const signals = []

  try {
    processKill(target, 'SIGTERM')
    signals.push('SIGTERM')
  } catch (error) {
    if (error?.code === 'ESRCH') {
      return { ok: true, pid: target, platform, method: 'signal', signals, stillAlive: false, exitCode: null, error: null, note: 'ESRCH' }
    }
    return { ok: false, pid: target, platform, method: 'signal', signals, stillAlive: true, exitCode: null, error: errorText(error) }
  }

  let dead = await waitPidDead(target, graceMs, waitDeps)
  if (!dead) {
    try {
      processKill(target, 'SIGKILL')
      signals.push('SIGKILL')
    } catch (error) {
      if (error?.code !== 'ESRCH') {
        return { ok: false, pid: target, platform, method: 'signal', signals, stillAlive: true, exitCode: null, error: errorText(error) }
      }
    }
    dead = await waitPidDead(target, killWaitMs, waitDeps)
  }
  const stillAlive = !dead
  return {
    ok: !stillAlive,
    pid: target,
    platform,
    method: 'signal',
    signals,
    stillAlive,
    exitCode: null,
    error: stillAlive ? 'KILL_TIMEOUT' : null,
  }
}

function waitForChildSpawn(child, command) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      if (error) return reject(error)
      const pid = Number(child?.pid)
      if (!Number.isInteger(pid) || pid <= 0) {
        return reject(new Error(`spawn produced no pid for ${command}`))
      }
      resolve({ pid })
    }
    const hasOnce = typeof child?.once === 'function'
    if (hasOnce) {
      child.once('error', (error) => finish(error))
      child.once('spawn', () => finish(null))
    }
    const pid = Number(child?.pid)
    if (Number.isInteger(pid) && pid > 0) return finish(null)
    if (!hasOnce) return finish(new Error(`spawn did not return a pid for ${command}`))
    // real ChildProcess will emit 'spawn' or 'error'
  })
}

/**
 * Spawn the configured target detached from stdio, appending stdout/stderr to files.
 * Returns { pid } or throws an Error whose code is NO_TARGET / INVALID_TARGET / LAUNCH_FAILED.
 */
export async function launchTarget(target, opts = {}) {
  const command = typeof target?.command === 'string' ? target.command.trim() : ''
  if (!command) {
    const error = new Error('NO_TARGET: target.command is required')
    error.code = 'NO_TARGET'
    throw error
  }
  if (target.args !== undefined && !Array.isArray(target.args)) {
    const error = new Error('INVALID_TARGET: target.args must be an array')
    error.code = 'INVALID_TARGET'
    throw error
  }
  const args = Array.isArray(target.args) ? target.args.map((a) => String(a)) : []
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : (typeof opts.deps?.spawn === 'function' ? opts.deps.spawn : defaultSpawn)
  const fsImpl = opts.fs ?? fs
  const opened = []
  try {
    const openFd = (file, label) => {
      try {
        if (typeof fsImpl.mkdirSync === 'function') {
          fsImpl.mkdirSync(path.dirname(path.resolve(file)), { recursive: true })
        }
        const fd = fsImpl.openSync(file, 'a')
        opened.push(fd)
        return fd
      } catch (error) {
        throw new Error(`cannot open ${label} log file ${file}: ${errorText(error)}`)
      }
    }
    let outFd = 'ignore'
    let errFd = 'ignore'
    if (typeof opts.outFile === 'string' && opts.outFile) {
      if (typeof fsImpl.openSync !== 'function') ensureDirSync(path.dirname(path.resolve(opts.outFile)))
      outFd = openFd(opts.outFile, 'stdout')
    }
    if (typeof opts.errFile === 'string' && opts.errFile) {
      if (opts.errFile === opts.outFile) errFd = outFd
      else {
        if (typeof fsImpl.openSync !== 'function') ensureDirSync(path.dirname(path.resolve(opts.errFile)))
        errFd = openFd(opts.errFile, 'stderr')
      }
    }
    const baseEnv = opts.env && typeof opts.env === 'object' ? opts.env : {}
    const targetEnv = target.env && typeof target.env === 'object' ? target.env : {}
    const env = { ...process.env, ...baseEnv, ...targetEnv }
    if (Array.isArray(target.unsetEnv)) {
      for (const key of target.unsetEnv) {
        if (typeof key === 'string' && key !== '') delete env[key]
      }
    }
    const cwd = target.cwd || opts.cwd || process.cwd()
    let child
    try {
      child = spawnFn(command, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', outFd, errFd],
      })
    } catch (error) {
      throw new Error(`spawn threw: ${errorText(error)}`)
    }
    const launched = await waitForChildSpawn(child, command)
    try { child.unref?.() } catch {}
    return { pid: launched.pid }
  } catch (error) {
    if (error?.code === 'NO_TARGET' || error?.code === 'INVALID_TARGET') throw error
    const wrapped = new Error(`LAUNCH_FAILED: ${errorText(error)}`)
    wrapped.code = 'LAUNCH_FAILED'
    wrapped.cause = error
    throw wrapped
  } finally {
    for (const fd of opened) {
      try { fsImpl.closeSync(fd) } catch {}
    }
  }
}

/**
 * Poll heartbeat.json until a new boot is ready:
 * bootId !== oldBootId, updatedAt >= launchStartedAt, hostPid alive.
 * Returns the heartbeat object, or null on timeout.
 */
export async function waitForNewHeartbeat(args = {}) {
  const paths = args.paths
  const heartbeatPath = typeof paths === 'string' ? paths : paths?.heartbeat
  if (!heartbeatPath) throw new Error('waitForNewHeartbeat: paths.heartbeat is required')
  const oldBootId = args.oldBootId ?? null
  const launchStartedAt = Number.isFinite(Number(args.launchStartedAt)) ? Number(args.launchStartedAt) : 0
  const deps = args.deps && typeof args.deps === 'object' ? args.deps : {}
  const readJsonFn = typeof deps.readJson === 'function' ? deps.readJson : sharedReadJson
  const isAlive = typeof deps.isPidAlive === 'function' ? deps.isPidAlive : sharedIsPidAlive
  const now = typeof deps.now === 'function' ? deps.now : Date.now
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : sharedSleep
  const interval = toPositiveInt(args.pollMs ?? deps.pollMs, 100)
  const numericTimeout = Number(args.timeoutMs)
  const total = Number.isFinite(numericTimeout) ? Math.max(0, numericTimeout) : 120000
  const deadline = now() + total
  const maxIterations = Math.max(1, Math.ceil(total / interval)) + 10
  for (let i = 0; i < maxIterations; i++) {
    const heartbeat = readJsonFn(heartbeatPath, null)
    if (isReadyHeartbeat(heartbeat, { oldBootId, launchStartedAt, isPidAlive: isAlive })) return heartbeat
    const current = now()
    if (current >= deadline) return null
    const remaining = deadline - current
    await sleep(Math.min(interval, Math.max(1, remaining)))
  }
  return null
}
