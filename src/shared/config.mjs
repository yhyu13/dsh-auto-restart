import path from 'node:path'
import { DEFAULTS, ENV } from './constants.mjs'
import { readJson, writeJsonAtomic } from './fs-store.mjs'
import { createPaths } from './paths.mjs'

const NUMBER_ENV_KEYS = Object.freeze({
  pollIntervalMs: ENV.pollMs,
  idleWindowMs: ENV.idleMs,
  directGraceMs: ENV.graceMs,
  heartbeatIntervalMs: ENV.heartbeatMs,
  readyTimeoutMs: ENV.readyTimeoutMs,
  heartbeatStaleMs: ENV.heartbeatStaleMs,
})

function readPositiveInt(env, name) {
  const raw = env?.[name]
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
}

export function envNumericOverrides(env = process.env) {
  const out = {}
  for (const [key, name] of Object.entries(NUMBER_ENV_KEYS)) {
    const n = readPositiveInt(env, name)
    if (n !== undefined) out[key] = n
  }
  return out
}

export function parseTargetJson(env = process.env) {
  const raw = env?.[ENV.targetJson]
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && typeof parsed.command === 'string' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Effective config = defaults < config.json < env numeric overrides; target = config.json < env target JSON. */
export function loadEffectiveConfig(homeDir, env = process.env) {
  const paths = createPaths(homeDir)
  const stored = readJson(paths.config, null)
  const fileObj = stored && typeof stored === 'object' ? stored : {}
  const merged = { version: 1, ...DEFAULTS, ...fileObj, ...envNumericOverrides(env) }
  if (!merged.target || typeof merged.target.command !== 'string') {
    const envTarget = parseTargetJson(env)
    if (envTarget) merged.target = envTarget
    else merged.target = null
  } else if (parseTargetJson(env)) {
    merged.target = parseTargetJson(env)
  }
  if (fileObj.registryMaxEntries) merged.registryMaxEntries = fileObj.registryMaxEntries
  return merged
}

/**
 * Ensure config.json exists with defaults; never overwrite an existing target.
 * Returns { config (effective), created, file }.
 */
export function ensureConfigFile(homeDir, { derivedTarget = null, env = process.env } = {}) {
  const paths = createPaths(homeDir)
  const stored = readJson(paths.config, null)
  const existing = stored && typeof stored === 'object' ? stored : null
  const fileObj = { version: 1 }
  for (const key of Object.keys(DEFAULTS)) {
    if (key === 'registryMaxEntries') continue
    fileObj[key] = existing?.[key] ?? readPositiveInt(env, NUMBER_ENV_KEYS[key]) ?? DEFAULTS[key]
  }
  const target = existing?.target && typeof existing.target.command === 'string' ? existing.target : (derivedTarget || null)
  if (target) fileObj.target = target
  else fileObj.target = null
  if (!existing || JSON.stringify(existing) !== JSON.stringify(fileObj)) {
    writeJsonAtomic(paths.config, fileObj)
  }
  return { config: loadEffectiveConfig(homeDir, env), created: !existing, file: paths.config }
}

