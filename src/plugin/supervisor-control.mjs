import path from 'node:path'
import { spawn as nodeSpawn } from 'node:child_process'
import { createPaths } from '../shared/paths.mjs'
import { readJson, isPidAlive as defaultIsPidAlive } from '../shared/fs-store.mjs'

function errorText(error) {
  if (!error) return 'unknown-error'
  if (typeof error === 'string') return error
  return error.message || error.code || String(error)
}

/**
 * Build the spawn command/args/options for the detached supervisor.
 * Windows: daemonize through cmd.exe "start /b" so the supervisor is
 * orphaned and survives taskkill /T /F of the host process tree.
 */
export function buildSupervisorSpawn({
  homeDir,
  pluginRoot,
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
  comspec = env?.ComSpec || 'cmd.exe',
} = {}) {
  const scriptPath = path.join(pluginRoot, 'src', 'supervisor', 'main.mjs')
  const spawnEnv = {
    ...env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_AUTO_RESTART_HOME: homeDir,
  }
  if (platform === 'win32') {
    const inner = 'start "" /b "' + execPath + '" "' + scriptPath + '" --home "' + homeDir + '"'
    return {
      command: comspec,
      args: ['/d', '/s', '/c', inner],
      options: {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: spawnEnv,
        windowsVerbatimArguments: true,
      },
      inner,
      scriptPath,
    }
  }
  return {
    command: execPath,
    args: [scriptPath, '--home', homeDir],
    options: {
      detached: true,
      stdio: 'ignore',
      env: spawnEnv,
    },
    scriptPath,
  }
}

/**
 * Ensure the supervisor is alive. Reuses a lock whose pid is alive;
 * honors DSH_AUTO_RESTART_NO_SPAWN=1; otherwise spawns detached.
 */
export function ensureSupervisor({
  homeDir,
  pluginRoot,
  env = process.env,
  log,
  spawnImpl = nodeSpawn,
  isAlive = defaultIsPidAlive,
  platform = process.platform,
  execPath = process.execPath,
  comspec,
} = {}) {
  const emit = (event, fields = {}) => {
    try {
      if (typeof log === 'function') log(event, fields)
    } catch { /* ignore */ }
  }
  const paths = createPaths(homeDir)
  const lock = readJson(paths.lock, null)
  const lockPid = lock && typeof lock === 'object' ? Number(lock.pid) : NaN
  if (Number.isInteger(lockPid) && lockPid > 0) {
    let alive = false
    try { alive = Boolean(isAlive(lockPid)) } catch { alive = false }
    if (alive) {
      emit('supervisor.reuse', { pid: lockPid })
      return { running: true, pid: lockPid, spawned: false }
    }
  }
  if (env && env.DSH_AUTO_RESTART_NO_SPAWN === '1') {
    emit('supervisor.spawn_disabled', { reason: 'DSH_AUTO_RESTART_NO_SPAWN=1' })
    return { running: false, spawned: false, reason: 'disabled' }
  }
  const plan = buildSupervisorSpawn({
    homeDir,
    pluginRoot,
    env,
    platform,
    execPath: execPath ?? process.execPath,
    comspec: comspec ?? env?.ComSpec ?? 'cmd.exe',
  })
  let child
  try {
    child = spawnImpl(plan.command, plan.args, plan.options)
  } catch (error) {
    emit('supervisor.spawn_failed', { error: errorText(error) })
    return { running: false, spawned: false, error: errorText(error) }
  }
  try {
    if (child && typeof child.unref === 'function') child.unref()
  } catch { /* ignore */ }
  try {
    if (child && typeof child.on === 'function') child.on('error', () => {})
  } catch { /* ignore */ }
  const pid = Number.isInteger(child?.pid) ? child.pid : null
  const method = platform === 'win32' ? 'cmd-start' : 'detached'
  emit('supervisor.spawned', { pid, method, script: plan.scriptPath })
  return { running: true, spawned: true, pid, method }
}

/**
 * Periodically ensure the supervisor stays alive. Stop with stop().
 * Disabled without creating a timer when DSH_AUTO_RESTART_NO_SPAWN=1.
 */
export function startSupervisorWatch({
  homeDir,
  pluginRoot,
  env = process.env,
  log,
  spawnImpl = nodeSpawn,
  isAlive = defaultIsPidAlive,
  intervalMs = 5000,
  immediate = false,
  platform = process.platform,
  execPath = process.execPath,
  comspec,
} = {}) {
  let stopped = false
  let timer = null
  let last = null

  const ensure = () => {
    if (stopped) return null
    try {
      last = ensureSupervisor({ homeDir, pluginRoot, env, log, spawnImpl, isAlive, platform, execPath, comspec })
      return last
    } catch (error) {
      try { if (typeof log === 'function') log('supervisor.watch_error', { error: errorText(error) }) } catch { /* ignore */ }
      return null
    }
  }

  if (env && env.DSH_AUTO_RESTART_NO_SPAWN === '1') {
    return {
      disabled: true,
      ensure,
      stop() {
        stopped = true
        if (timer) { clearInterval(timer); timer = null }
      },
      get last() { return last },
    }
  }

  if (immediate) ensure()
  const delay = Number.isFinite(Number(intervalMs)) && Number(intervalMs) > 0 ? Math.floor(Number(intervalMs)) : 5000
  timer = setInterval(ensure, Math.max(1, delay))
  if (typeof timer.unref === 'function') timer.unref()

  return {
    disabled: false,
    ensure,
    stop() {
      if (stopped) return
      stopped = true
      if (timer) {
        try { clearInterval(timer) } catch { /* ignore */ }
        timer = null
      }
    },
    get last() { return last },
  }
}
