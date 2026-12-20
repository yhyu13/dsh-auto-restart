#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

function toMs(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function firstTs(events) {
  return events.length > 0 ? toMs(events[0].ts) : null
}

function delta(from, to) {
  return from !== null && to !== null ? to - from : null
}

function byTs(a, b) {
  return (toMs(a.ts) || 0) - (toMs(b.ts) || 0)
}

function sortedTs(events) {
  return events.filter((e) => toMs(e.ts) !== null).sort(byTs)
}

export function parseJsonl(text) {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const value = JSON.parse(line)
      if (value && typeof value === 'object') out.push(value)
    } catch {
      // Ignore a torn or malformed log line; the remaining events are still usable.
    }
  }
  return out
}

export function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

export function readJsonlFile(file) {
  try { return parseJsonl(fs.readFileSync(file, 'utf8')) } catch { return [] }
}

export function resolveHomeDir(env = process.env, homedir = os.homedir()) {
  const explicit = env.DSH_AUTO_RESTART_HOME && env.DSH_AUTO_RESTART_HOME.trim()
  if (explicit) return explicit
  const dshHome = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : path.join(homedir, '.dsh')
  return path.join(dshHome, 'auto-restart')
}

export function measureRestartTiming(input) {
  const supervisorEvents = Array.isArray(input.supervisorEvents) ? input.supervisorEvents : []
  const pluginEvents = Array.isArray(input.pluginEvents) ? input.pluginEvents : []
  const registryEntries = Array.isArray(input.registryEntries) ? input.registryEntries : []
  const wantedId = input.requestId || (input.request && input.request.id) || null
  if (!wantedId) throw new Error('measureRestartTiming: requestId is required')
  const request = input.request && input.request.id === wantedId ? input.request : null
  const createdEvent = pluginEvents.find((e) => e.event === 'request.created' && e.requestId === wantedId) || null
  const entry = (input.entryId && registryEntries.find((e) => e.id === input.entryId))
    || registryEntries.find((e) => e.requestId === wantedId)
    || null
  const entryId = entry && entry.id ? entry.id : (input.entryId || createdEvent && createdEvent.resumeEntryId || null)
  const pluginOwn = pluginEvents.filter((e) => e.requestId === wantedId || (entryId !== null && e.entryId === entryId))
  const supervisorOwn = supervisorEvents.filter((e) => e.requestId === wantedId)
  const sup = (name) => sortedTs(supervisorOwn.filter((e) => e.event === name))
  const pl = (name) => sortedTs(pluginOwn.filter((e) => e.event === name))

  const createdAt = toMs(request && request.createdAt) ?? toMs(createdEvent && createdEvent.ts)
  const activeTickAt = firstTs(sup('tick.wait').filter((e) => e.reason === 'active'))
  const graceTickAt = firstTs(sup('tick.wait').filter((e) => e.reason === 'grace'))
  const decisionEvents = sup('decision')
  const decisionEv = decisionEvents.find((e) => e.decision === 'restart') || decisionEvents[0] || null
  const decisionAt = decisionEv ? toMs(decisionEv.ts) : null
  const killStartAt = firstTs(sup('kill'))
  const killDoneAt = firstTs(sup('kill.done'))
  const launchAt = firstTs(sup('launch'))
  const launchSpawnedAt = firstTs(sup('launch.spawned'))
  const readyAt = firstTs(sup('ready'))
  const readyEv = sup('ready')[0] || null
  const focusEv = sup('window.focus')[0] || null
  const focusAt = focusEv ? toMs(focusEv.ts) : null
  const claimedAt = firstTs(pl('resume.claimed'))
  const deliveredEv = pl('resume.delivered')[0] || null
  const deliveredAt = firstTs(pl('resume.delivered')) ?? (entry && entry.status === 'resumed' ? toMs(entry.resumedAt) : null)
  const oldHostPid = toMs(request && request.restart && request.restart.oldHostPid) ?? (decisionEv ? toMs(decisionEv.oldHostPid) : null)
  const killedPid = toMs(request && request.restart && request.restart.killedPid) ?? (sup('kill')[0] ? toMs(sup('kill')[0].pid) : null)
  const newHostPid = toMs(request && request.restart && request.restart.newHostPid) ?? (readyEv ? toMs(readyEv.newHostPid) : null)
  const launchPid = toMs(request && request.restart && request.restart.launchPid) ?? (sup('launch.spawned')[0] ? toMs(sup('launch.spawned')[0].pid) : null)
  const oldBootId = (request && request.restart && request.restart.oldBootId) || (decisionEv && decisionEv.oldBootId) || null
  const newBootId = (request && request.restart && request.restart.newBootId) || (readyEv && readyEv.newBootId) || null
  const phasesMs = {
    requestToActiveMs: delta(createdAt, activeTickAt),
    activeToGraceMs: delta(activeTickAt, graceTickAt),
    graceToDecisionMs: delta(graceTickAt, decisionAt),
    requestToDecisionMs: delta(createdAt, decisionAt),
    decisionToKillMs: delta(decisionAt, killStartAt),
    killDurationMs: delta(killStartAt, killDoneAt),
    killDoneToLaunchMs: delta(killDoneAt, launchAt),
    launchToSpawnMs: delta(launchAt, launchSpawnedAt),
    launchToReadyMs: delta(launchAt, readyAt),
    spawnToReadyMs: delta(launchSpawnedAt, readyAt),
    killDoneToReadyMs: delta(killDoneAt, readyAt),
    killToReadyMs: delta(killStartAt, readyAt),
    decisionToReadyMs: delta(decisionAt, readyAt),
    readyToResumeMs: delta(readyAt, deliveredAt),
    focusDelayMs: delta(readyAt, focusAt),
    requestToReadyMs: delta(createdAt, readyAt),
    requestToResumeMs: delta(createdAt, deliveredAt),
  }
  const checks = [
    { id: 'request-completed', pass: Boolean(request && request.status === 'completed') },
    { id: 'host-changed', pass: oldHostPid !== null && newHostPid !== null && oldHostPid !== newHostPid },
    { id: 'boot-changed', pass: Boolean(oldBootId && newBootId && oldBootId !== newBootId) },
    { id: 'new-host-ready', pass: readyAt !== null },
    { id: 'resume-delivered', pass: deliveredAt !== null },
    { id: 'entry-resumed', pass: Boolean(entry && entry.status === 'resumed') },
    { id: 'window-focus-logged', pass: focusEv !== null, optional: true },
  ]
  const required = checks.filter((c) => !c.optional)
  return {
    schema: 'dsh-auto-restart.timing.v1',
    generatedAt: input.now ? new Date(input.now).toISOString() : null,
    request: request ? {
      id: request.id,
      status: request.status || null,
      mode: request.mode || null,
      createdAt: createdAt,
      finishedAt: toMs(request.finishedAt),
      directGraceMs: toMs(request.directGraceMs),
    } : { id: wantedId, status: null, mode: null, createdAt: createdAt, finishedAt: null, directGraceMs: null },
    host: { oldHostPid: oldHostPid, newHostPid: newHostPid, killedPid: killedPid, launchPid: launchPid, oldBootId: oldBootId, newBootId: newBootId },
    resume: { entryId: entryId, entryStatus: entry ? entry.status || null : null, method: deliveredEv ? deliveredEv.method || null : null, claimedAt: claimedAt, deliveredAt: deliveredAt },
    focus: focusEv ? { at: focusAt, ok: focusEv.ok === true, method: focusEv.method || null, attempts: toMs(focusEv.attempts), error: focusEv.error || null } : null,
    milestones: { createdAt: createdAt, activeTickAt: activeTickAt, graceTickAt: graceTickAt, decisionAt: decisionAt, killStartAt: killStartAt, killDoneAt: killDoneAt, launchAt: launchAt, launchSpawnedAt: launchSpawnedAt, readyAt: readyAt, focusAt: focusAt, resumeClaimedAt: claimedAt, resumeDeliveredAt: deliveredAt },
    phasesMs: phasesMs,
    checks: { passed: required.every((c) => c.pass), required: required.length, passedRequired: required.filter((c) => c.pass).length, items: checks },
  }
}

function fmtMs(ms) {
  if (ms === null || ms === undefined) return 'n/a'
  return (ms / 1000).toFixed(2) + ' s (' + ms + ' ms)'
}

export function formatTimingReport(result) {
  const lines = []
  lines.push('dsh-auto-restart timing report')
  lines.push('request: ' + result.request.id + '  status=' + (result.request.status || 'unknown') + '  mode=' + (result.request.mode || 'unknown'))
  lines.push('host: ' + (result.host.oldHostPid ?? 'n/a') + ' -> ' + (result.host.newHostPid ?? 'n/a') + '  (killedPid=' + (result.host.killedPid ?? 'n/a') + ', launchPid=' + (result.host.launchPid ?? 'n/a') + ')')
  lines.push('boot: ' + (result.host.oldBootId || 'n/a') + ' -> ' + (result.host.newBootId || 'n/a'))
  lines.push('resume: entry=' + (result.resume.entryId || 'n/a') + '  status=' + (result.resume.entryStatus || 'n/a') + '  method=' + (result.resume.method || 'n/a'))
  lines.push(result.focus ? ('window.focus: ok=' + result.focus.ok + '  attempts=' + result.focus.attempts + '  method=' + result.focus.method + '  error=' + result.focus.error) : 'window.focus: (no event)')
  lines.push('')
  lines.push('Phase                                   Elapsed')
  const rows = [
    ['request.created -> tick.wait(active)', result.phasesMs.requestToActiveMs],
    ['tick.wait(active) -> tick.wait(grace)', result.phasesMs.activeToGraceMs],
    ['tick.wait(grace) -> restart decision', result.phasesMs.graceToDecisionMs],
    ['request.created -> restart decision', result.phasesMs.requestToDecisionMs],
    ['restart decision -> kill starts', result.phasesMs.decisionToKillMs],
    ['kill starts -> kill.done', result.phasesMs.killDurationMs],
    ['kill.done -> launch', result.phasesMs.killDoneToLaunchMs],
    ['launch -> launch.spawned', result.phasesMs.launchToSpawnMs],
    ['launch.spawned -> new host ready', result.phasesMs.spawnToReadyMs],
    ['kill.done -> new host ready', result.phasesMs.killDoneToReadyMs],
    ['kill starts -> new host ready', result.phasesMs.killToReadyMs],
    ['restart decision -> new host ready', result.phasesMs.decisionToReadyMs],
    ['new host ready -> resume delivered', result.phasesMs.readyToResumeMs],
    ['new host ready -> window.focus attempt', result.phasesMs.focusDelayMs],
    ['request.created -> new host ready', result.phasesMs.requestToReadyMs],
    ['request.created -> resume delivered', result.phasesMs.requestToResumeMs],
  ]
  for (const [label, ms] of rows) lines.push(label.padEnd(42) + fmtMs(ms))
  lines.push('')
  lines.push('checks: ' + (result.checks.passed ? 'PASS' : 'FAIL') + ' (' + result.checks.passedRequired + '/' + result.checks.required + ' required)')
  for (const item of result.checks.items) lines.push('  ' + (item.pass ? 'ok  ' : 'FAIL') + ' ' + item.id + (item.optional ? ' (optional)' : ''))
  return lines.join('\n')
}

function usageText() {
  return [
    'Usage: node scripts/restart-timing.mjs [options]',
    '  --home DIR         auto-restart state dir (default $DSH_AUTO_RESTART_HOME or $DSH_HOME/auto-restart)',
    '  --request-id ID    request to measure (default: id in request.json)',
    '  --json             print machine-readable JSON',
    '  --out FILE         write machine-readable JSON to FILE',
    '  --assert           exit 1 unless the required restart/resume checks pass',
    '  --help             show this help',
  ].join('\n')
}

function parseArgs(argv) {
  const args = { json: false, assert: false, help: false, home: null, requestId: null, out: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') args.json = true
    else if (arg === '--assert') args.assert = true
    else if (arg === '--help' || arg === '-h') args.help = true
    else if (arg === '--home' || arg === '--request-id' || arg === '--out') {
      const value = argv[++i]
      if (!value || value.startsWith('--')) throw new Error('missing value for ' + arg)
      if (arg === '--home') args.home = value
      if (arg === '--request-id') args.requestId = value
      if (arg === '--out') args.out = value
    } else if (arg.startsWith('--home=')) args.home = arg.slice('--home='.length)
    else if (arg.startsWith('--request-id=')) args.requestId = arg.slice('--request-id='.length)
    else if (arg.startsWith('--out=')) args.out = arg.slice('--out='.length)
    else throw new Error('unknown argument: ' + arg)
  }
  return args
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help) { process.stdout.write(usageText() + '\n'); return 0 }
  const homeDir = args.home || resolveHomeDir(process.env, os.homedir())
  const request = readJsonFile(path.join(homeDir, 'request.json'))
  const supervisorEvents = readJsonlFile(path.join(homeDir, 'supervisor.log'))
  const pluginEvents = readJsonlFile(path.join(homeDir, 'plugin.log'))
  const registryRaw = readJsonFile(path.join(homeDir, 'resume-registry.json'))
  const registryEntries = Array.isArray(registryRaw) ? registryRaw : (registryRaw && Array.isArray(registryRaw.entries) ? registryRaw.entries : [])
  let requestId = args.requestId || (request && request.id) || null
  if (!requestId) {
    const last = [...supervisorEvents].reverse().find((e) => e.requestId)
    requestId = last ? last.requestId : null
  }
  if (!requestId) { console.error('restart-timing: no restart request found under ' + homeDir); return 2 }
  const result = measureRestartTiming({ request: request, requestId: requestId, supervisorEvents: supervisorEvents, pluginEvents: pluginEvents, registryEntries: registryEntries, now: Date.now() })
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true })
    fs.writeFileSync(args.out, JSON.stringify(result, null, 2) + '\n')
  }
  process.stdout.write(args.json ? JSON.stringify(result, null, 2) + '\n' : formatTimingReport(result) + '\n')
  if (args.assert && !result.checks.passed) return 1
  return 0
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error('restart-timing: ' + (error && error.message ? error.message : String(error)))
    process.exitCode = 2
  }
}
