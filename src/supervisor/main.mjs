import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  appendJsonl,
  ensureDirSync,
  isPidAlive as sharedIsPidAlive,
  readJson,
} from '../shared/fs-store.mjs'
import { createPaths } from '../shared/paths.mjs'
import { normalizeLogEvent } from '../shared/logging.mjs'
import { resolveHomeDir } from '../shared/paths.mjs'
import { createSupervisorLoop } from './loop.mjs'

/** Parse CLI arguments: --home <dir> or --home=<dir>. */
export function parseArgs(argv = []) {
  let home = null
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--home') {
      const next = argv[i + 1]
      if (typeof next === 'string' && !next.startsWith('--')) {
        home = next
        i++
      }
    } else if (typeof arg === 'string' && arg.startsWith('--home=')) {
      const value = arg.slice('--home='.length)
      if (value.trim() !== '') home = value.trim()
    }
  }
  return {
    home: home !== null && String(home).trim() !== '' ? String(home).trim() : null,
  }
}

/**
 * Acquire the supervisor singleton lock.
 * - openSync(lockFile, 'wx') + write {pid, startedAt}
 * - if EEXIST: holder pid alive -> {acquired:false, holder, holderPid}
 * - dead pid / corrupt / invalid holder -> unlink stale and retry (atomic takeover)
 * Returns { acquired:true, lockFile, pid, startedAt, replacedStale, previousHolder, staleReason }
 * or { acquired:false, lockFile, reason, holder, holderPid? }.
 */
export function acquireSingletonLock({
  lockFile,
  pid = process.pid,
  startedAt = Date.now(),
  isPidAlive = sharedIsPidAlive,
  readJson: readJsonFn = readJson,
  maxAttempts = 8,
} = {}) {
  if (!lockFile) throw new Error('acquireSingletonLock: lockFile is required')
  ensureDirSync(path.dirname(lockFile))
  let replacedStale = false
  let previousHolder = null
  let staleReason = null

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let fd = null
    try {
      fd = fs.openSync(lockFile, 'wx')
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const holder = readJsonFn(lockFile, null)
      const holderPid = Number(holder?.pid)
      const holderPidValid = Number.isInteger(holderPid) && holderPid > 0
      let holderAlive = false
      if (holderPidValid) {
        try { holderAlive = Boolean(isPidAlive(holderPid)) } catch { holderAlive = false }
      }
      if (holderPidValid && holderAlive) {
        return {
          acquired: false,
          lockFile,
          reason: 'held-by-live-pid',
          holder: holder && typeof holder === 'object' ? holder : null,
          holderPid,
        }
      }
      if (!replacedStale) {
        previousHolder = holder && typeof holder === 'object' ? holder : null
        staleReason = !holder || typeof holder !== 'object'
          ? 'corrupt'
          : (holderPidValid ? 'dead-pid' : 'invalid-holder')
      }
      replacedStale = true
      try { fs.unlinkSync(lockFile) } catch (unlinkError) {
        if (unlinkError?.code !== 'ENOENT') {
          // another process may have replaced it; retry open and re-check
        }
      }
      continue
    }

    try {
      fs.writeFileSync(fd, JSON.stringify({ pid, startedAt }) + '\n', 'utf8')
      fs.closeSync(fd)
      fd = null
    } catch (error) {
      try { if (fd !== null) fs.closeSync(fd) } catch {}
      try { fs.unlinkSync(lockFile) } catch {}
      throw error
    }
    return {
      acquired: true,
      lockFile,
      pid,
      startedAt,
      replacedStale,
      previousHolder,
      staleReason,
    }
  }
  return {
    acquired: false,
    lockFile,
    reason: 'contention',
    holder: readJsonFn(lockFile, null),
  }
}

/** Release the lock only when we own it (or the lock file is corrupt). */
export function releaseSingletonLock({ lockFile, pid = process.pid } = {}) {
  if (!lockFile) return false
  let holder = null
  try { holder = readJson(lockFile, null) } catch {}
  if (holder && typeof holder === 'object' && holder.pid !== undefined && Number(holder.pid) !== Number(pid)) {
    return false
  }
  try {
    fs.unlinkSync(lockFile)
    return true
  } catch {
    return false
  }
}

/**
 * Supervisor entry point. Returns a process exit code (0 for normal exit or
 * when another live supervisor already owns the lock).
 */
export async function main(argv = process.argv.slice(2), opts = {}) {
  const env = opts.env ?? process.env
  const proc = opts.process ?? process
  const targetProcessPid = opts.pid ?? process.pid
  const now = typeof opts.now === 'function' ? opts.now : Date.now
  const cli = parseArgs(argv)
  const homeDir = cli.home ? path.resolve(cli.home) : resolveHomeDir(env)
  const paths = opts.paths ?? createPaths(homeDir)
  ensureDirSync(paths.homeDir ?? homeDir)
  const log = typeof opts.log === 'function'
    ? opts.log
    : (event) => {
        try { appendJsonl(paths.supervisorLog, normalizeLogEvent(event)) } catch {}
      }

  const lock = acquireSingletonLock({
    lockFile: paths.lock,
    pid: targetProcessPid,
    startedAt: now(),
    isPidAlive: opts.isPidAlive ?? sharedIsPidAlive,
  })
  if (!lock.acquired) {
    log({
      event: 'supervisor.exit',
      reason: 'already-running',
      pid: targetProcessPid,
      homeDir,
      holderPid: lock.holder?.pid ?? lock.holderPid ?? null,
    })
    return 0
  }

  log({
    event: 'supervisor.start',
    pid: targetProcessPid,
    homeDir,
    replacedStale: Boolean(lock.replacedStale),
    staleReason: lock.staleReason ?? null,
    previousHolderPid: lock.previousHolder?.pid ?? null,
  })

  let lockLost = false
  const loopOptions = {
    homeDir,
    env,
    now,
    paths,
    ...(opts.loopOptions && typeof opts.loopOptions === 'object' ? opts.loopOptions : {}),
  }
  if (typeof loopOptions.log !== 'function') loopOptions.log = log
  if (!loopOptions.runner && opts.runner) loopOptions.runner = opts.runner
  if (typeof loopOptions.shouldStop !== 'function') {
    loopOptions.shouldStop = () => {
      const holder = readJson(paths.lock, null)
      if (!holder || typeof holder !== 'object' || Number(holder.pid) !== Number(targetProcessPid)) {
        lockLost = true
        return true
      }
      return false
    }
  }
  const loop = createSupervisorLoop(loopOptions)

  let cleaned = false
  const cleanup = (reason) => {
    if (cleaned) return
    cleaned = true
    try { loop.stop() } catch {}
    log({ event: 'supervisor.exit', reason: reason || 'stop', pid: targetProcessPid, homeDir })
    releaseSingletonLock({ lockFile: paths.lock, pid: targetProcessPid })
  }
  const onSignal = (signal) => {
    cleanup(signal)
    if (opts.exitOnSignal !== false) {
      try { proc.exit?.(0) } catch {}
    }
  }
  const onSigint = () => onSignal('SIGINT')
  const onSigterm = () => onSignal('SIGTERM')
  if (typeof proc.once === 'function') {
    proc.once('SIGINT', onSigint)
    proc.once('SIGTERM', onSigterm)
  }
  try {
    await loop.run()
  } finally {
    if (typeof proc.removeListener === 'function') {
      proc.removeListener('SIGINT', onSigint)
      proc.removeListener('SIGTERM', onSigterm)
    }
    if (!cleaned) cleanup(lockLost ? 'lock-lost' : 'stop')
  }
  return 0
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false
  try {
    const a = path.resolve(process.argv[1])
    const b = path.resolve(fileURLToPath(metaUrl))
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  } catch {
    return false
  }
}

if (isMainModule(import.meta.url)) {
  main().then((code) => {
    process.exitCode = typeof code === 'number' ? code : 0
  }).catch((error) => {
    try { console.error('[dsh-auto-restart supervisor] ' + (error?.stack || error)) } catch {}
    process.exitCode = 1
  })
}
