/** Derive the restart launch target and killPid from a process-like object. */
export function deriveTargetFromProcess(proc = process) {
  const rawArgv = Array.isArray(proc?.argv) ? proc.argv.map(String) : []
  const normalizedArgv = rawArgv.map((a) => a.replace(/\\/g, '/'))
  const hasDesktopHost = normalizedArgv.some((a) => a.includes('dsh-desktop-host/lib/index.js'))
  const hasCli = normalizedArgv.some((a) => a.endsWith('dsh-desktop-host/lib/cli.js') || /(?:^|\/)cli\.js$/.test(a))
  const isDesktop = hasDesktopHost && !hasCli

  const execPath = typeof proc?.execPath === 'string' && proc.execPath !== '' ? proc.execPath : process.execPath
  let cwd = process.cwd()
  try {
    if (typeof proc?.cwd === 'function') {
      const value = proc.cwd()
      if (typeof value === 'string' && value !== '') cwd = value
    }
  } catch {
    // keep process.cwd()
  }

  if (isDesktop) {
    const unsetEnv = ['ELECTRON_RUN_AS_NODE']
    const target = {
      command: execPath,
      args: [],
      cwd,
      env: {},
      unsetEnv: unsetEnv.slice(),
      kind: 'desktop',
    }
    const ppid = Number(proc?.ppid)
    return {
      kind: 'desktop',
      command: execPath,
      args: [],
      cwd,
      env: {},
      unsetEnv,
      killPid: Number.isInteger(ppid) && ppid > 0 ? ppid : null,
      target,
    }
  }

  const execArgv = Array.isArray(proc?.execArgv) ? proc.execArgv.map(String) : []
  const argv = Array.isArray(proc?.argv) ? proc.argv.map(String) : []
  const args = [...execArgv, ...argv.slice(1)]
  const env = { ELECTRON_RUN_AS_NODE: '1' }
  const target = {
    command: execPath,
    args,
    cwd,
    env,
    kind: 'cli',
  }
  const pid = Number(proc?.pid)
  return {
    kind: 'cli',
    command: execPath,
    args,
    cwd,
    env,
    killPid: Number.isInteger(pid) && pid > 0 ? pid : null,
    target,
  }
}