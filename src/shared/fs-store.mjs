import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)))
}

export function ensureDirSync(dir) {
  // State dir holds continuePrompt text and target env: keep it private to the current user (0700 where supported).
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700) } catch { /* best effort on shared dirs */ }
  }
}

export function isPidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (error) {
    return error && error.code === 'EPERM'
  }
}

/** Tolerant JSON read: ENOENT or malformed JSON returns fallback. */
export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

/** Atomic JSON write (temp sibling + rename, retried on transient Windows locks). */
export function writeJsonAtomic(file, value, { spaces = 2 } = {}) {
  const dir = path.dirname(file)
  ensureDirSync(dir)
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  const text = JSON.stringify(value, null, spaces) + '\n'
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
  const retryable = new Set(['EACCES', 'EBUSY', 'EPERM'])
  let lastError
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      fs.renameSync(tmp, file)
      return value
    } catch (error) {
      lastError = error
      if (!retryable.has(error?.code)) break
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1))
    }
  }
  try { fs.unlinkSync(tmp) } catch {}
  throw lastError
}

export function appendJsonl(file, event) {
  ensureDirSync(path.dirname(file))
  const line = JSON.stringify({ ts: Date.now(), ...event }) + '\n'
  fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 })
}

export function readTail(file, maxLines = 20, maxBytes = 65536) {
  try {
    const st = fs.statSync(file)
    const start = Math.max(0, st.size - maxBytes)
    const length = st.size - start
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(length)
      if (length > 0) fs.readSync(fd, buf, 0, length, start)
      const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean)
      return lines.slice(-maxLines)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return []
  }
}

/**
 * Cross-process advisory lock using a sidecar file created with O_EXCL.
 * Stale when older than staleMs or the recorded holder pid is dead.
 */
export async function withFileLock(lockFile, fn, { timeoutMs = 5000, staleMs = 15000, retryMs = 20 } = {}) {
  ensureDirSync(path.dirname(lockFile))
  const started = Date.now()
  let fd
  for (;;) {
    try {
      fd = fs.openSync(lockFile, 'wx')
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })) } catch {}
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const st = fs.statSync(lockFile)
        const holder = readJson(lockFile, null)
        const stale = Date.now() - st.mtimeMs > staleMs || (holder?.pid && !isPidAlive(holder.pid))
        if (stale) {
          try { fs.unlinkSync(lockFile) } catch {}
          continue
        }
      } catch {}
      if (Date.now() - started > timeoutMs) {
        const timeout = new Error(`LOCK_TIMEOUT: ${lockFile}`)
        timeout.code = 'LOCK_TIMEOUT'
        throw timeout
      }
      await sleep(retryMs)
    }
  }
  try {
    return await fn()
  } finally {
    try { fs.closeSync(fd) } catch {}
    try { fs.unlinkSync(lockFile) } catch {}
  }
}

/** Serialized read-modify-write of a JSON file. Mutator returns undefined to skip writing. */
export async function mutateJsonFile(file, mutate, { fallback = null, lock = true, timeoutMs = 5000, staleMs = 15000 } = {}) {
  const run = () => {
    const current = readJson(file, fallback)
    const next = mutate(current)
    if (next === undefined) return current
    writeJsonAtomic(file, next)
    return next
  }
  if (!lock) return run()
  return withFileLock(`${file}.mutex`, async () => run(), { timeoutMs, staleMs })
}

export function jsonSize(value) {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8') } catch { return 0 }
}
