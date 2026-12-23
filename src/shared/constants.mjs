export const PLUGIN_NAME = 'dsh-auto-restart'
export const PACKAGE_NAME = 'dsh-auto-restart'
export const PLUGIN_VERSION = '0.1.0'

export const FILE_NAMES = Object.freeze({
  config: 'config.json',
  heartbeat: 'heartbeat.json',
  request: 'request.json',
  registry: 'resume-registry.json',
  lock: 'supervisor.lock',
  pluginLog: 'plugin.log',
  supervisorLog: 'supervisor.log',
  hostOut: 'host-out.log',
  hostErr: 'host-err.log',
  humanBusy: 'human-busy.json',
})

export const DEFAULTS = Object.freeze({
  pollIntervalMs: 300000,
  idleWindowMs: 300000,
  directGraceMs: 2000,
  humanInputGuardMs: 5000,
  manualGraceMs: 5000,
  heartbeatIntervalMs: 500,
  readyTimeoutMs: 120000,
  heartbeatStaleMs: 5000,
  registryMaxEntries: 100,
  continuePromptMaxChars: 8000,
})

export const ENV = Object.freeze({
  home: 'DSH_AUTO_RESTART_HOME',
  dshHome: 'DSH_HOME',
  pollMs: 'DSH_AUTO_RESTART_POLL_MS',
  idleMs: 'DSH_AUTO_RESTART_IDLE_MS',
  graceMs: 'DSH_AUTO_RESTART_GRACE_MS',
  heartbeatMs: 'DSH_AUTO_RESTART_HEARTBEAT_MS',
  readyTimeoutMs: 'DSH_AUTO_RESTART_READY_TIMEOUT_MS',
  heartbeatStaleMs: 'DSH_AUTO_RESTART_HEARTBEAT_STALE_MS',
  targetJson: 'DSH_AUTO_RESTART_TARGET_JSON',
  noSpawn: 'DSH_AUTO_RESTART_NO_SPAWN',
})

export const TERMINAL_REQUEST_STATUSES = Object.freeze(['completed', 'failed', 'cancelled', 'superseded'])
export const RESUME_ACTIVE_REQUEST_STATUSES = Object.freeze(['restarting', 'completed'])
export const JOB_ACTIVE_STATUSES = new Set(['running', 'stopping'])
