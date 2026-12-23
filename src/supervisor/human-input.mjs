import { spawnSync as defaultSpawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/**
 * Parse the helper's single output line. Returns null for malformed output.
 * @param {unknown} stdout
 * @returns {number|null}
 */
export function parseHumanInputIdleMs(stdout) {
  const match = /INPUT_IDLE_MS=(\d+)/.exec(String(stdout ?? ''))
  if (!match) return null
  const value = Number(match[1])
  return Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Milliseconds since the last keyboard/mouse input on this Windows session.
 * Returns null when unavailable (non-Windows, helper failure) so callers fail open.
 * @param {{platform?: string, spawnSync?: Function, powershellPath?: string, scriptPath?: string, timeoutMs?: number}} [opts]
 * @returns {number|null}
 */
export function getHumanInputIdleMs(opts = {}) {
  const platform = opts.platform ?? process.platform
  if (platform !== 'win32') return null
  const spawnSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : defaultSpawnSync
  const powershell = opts.powershellPath ?? 'powershell.exe'
  const scriptPath = opts.scriptPath ?? fileURLToPath(new URL('../../scripts/win-input-idle.ps1', import.meta.url))
  try {
    const res = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: opts.timeoutMs ?? 4000,
    })
    if (!res || res.error || res.status !== 0) return null
    return parseHumanInputIdleMs(res.stdout)
  } catch {
    return null
  }
}
