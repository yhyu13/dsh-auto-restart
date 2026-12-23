import os from 'node:os'
import path from 'node:path'
import { FILE_NAMES } from './constants.mjs'

/** Precedence: explicit configured path, $DSH_HOME (non-blank), then ~/.dsh. */
export function resolveDshHome(env = process.env) {
  const v = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return v ? path.resolve(v) : path.join(os.homedir(), '.dsh')
}

export function resolveHomeDir(env = process.env) {
  const v = typeof env?.DSH_AUTO_RESTART_HOME === 'string' ? env.DSH_AUTO_RESTART_HOME.trim() : ''
  return v ? path.resolve(v) : path.join(resolveDshHome(env), 'auto-restart')
}

export function createPaths(homeDir) {
  const h = path.resolve(homeDir)
  const f = (name) => path.join(h, name)
  return {
    homeDir: h,
    config: f(FILE_NAMES.config),
    heartbeat: f(FILE_NAMES.heartbeat),
    request: f(FILE_NAMES.request),
    registry: f(FILE_NAMES.registry),
    lock: f(FILE_NAMES.lock),
    pluginLog: f(FILE_NAMES.pluginLog),
    supervisorLog: f(FILE_NAMES.supervisorLog),
    hostOut: f(FILE_NAMES.hostOut),
    hostErr: f(FILE_NAMES.hostErr),
    humanBusy: f(FILE_NAMES.humanBusy),
  }
}
