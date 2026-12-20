import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { measureRestartTiming, formatTimingReport, parseJsonl } from '../scripts/restart-timing.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const scriptPath = path.resolve(here, '../scripts/restart-timing.mjs')

function fixture() {
  const createdAt = 1000000
  const request = {
    id: 'req-fixture',
    status: 'completed',
    mode: 'direct',
    createdAt,
    finishedAt: 1035010,
    directGraceMs: 2000,
    restart: { oldHostPid: 100, newHostPid: 200, killedPid: 150, launchPid: 180, oldBootId: 'old-boot', newBootId: 'new-boot' },
  }
  const supervisorEvents = [
    { ts: 1001000, event: 'tick.wait', requestId: 'req-fixture', mode: 'direct', reason: 'active', activeCount: 1 },
    { ts: 1004000, event: 'tick.wait', requestId: 'req-fixture', mode: 'direct', reason: 'grace', activeCount: 0 },
    { ts: 1006000, event: 'decision', requestId: 'req-fixture', decision: 'restart', oldHostPid: 100, oldBootId: 'old-boot' },
    { ts: 1008000, event: 'kill', requestId: 'req-fixture', pid: 150 },
    { ts: 1012000, event: 'kill.done', requestId: 'req-fixture', pid: 150, ok: true },
    { ts: 1012010, event: 'launch', requestId: 'req-fixture' },
    { ts: 1015010, event: 'launch.spawned', requestId: 'req-fixture', pid: 180 },
    { ts: 1035010, event: 'ready', requestId: 'req-fixture', newHostPid: 200, newBootId: 'new-boot' },
    { ts: 1040010, event: 'window.focus', requestId: 'req-fixture', ok: false, method: 'WScript.Shell.AppActivate', attempts: 3, error: 'NOT_FOCUSED' },
  ]
  const pluginEvents = [
    { ts: createdAt, event: 'request.created', requestId: 'req-fixture', mode: 'direct', resumeEntryId: 'res-fixture' },
    { ts: 1035500, event: 'resume.claimed', entryId: 'res-fixture', requestId: 'req-fixture', attempt: 1 },
    { ts: 1038010, event: 'resume.delivered', entryId: 'res-fixture', requestId: 'req-fixture', method: 'sessionController' },
  ]
  const registryEntries = [{ id: 'res-fixture', requestId: 'req-fixture', status: 'resumed', resumedAt: 1038010 }]
  return { request, supervisorEvents, pluginEvents, registryEntries }
}

test('timing measures request, kill, relaunch, and resume phases', () => {
  const result = measureRestartTiming(fixture())
  assert.equal(result.request.id, 'req-fixture')
  assert.equal(result.request.status, 'completed')
  assert.equal(result.host.oldHostPid, 100)
  assert.equal(result.host.newHostPid, 200)
  assert.equal(result.host.oldBootId, 'old-boot')
  assert.equal(result.host.newBootId, 'new-boot')
  assert.equal(result.resume.entryStatus, 'resumed')
  assert.equal(result.resume.method, 'sessionController')
  const p = result.phasesMs
  assert.equal(p.requestToActiveMs, 1000)
  assert.equal(p.activeToGraceMs, 3000)
  assert.equal(p.graceToDecisionMs, 2000)
  assert.equal(p.requestToDecisionMs, 6000)
  assert.equal(p.decisionToKillMs, 2000)
  assert.equal(p.killDurationMs, 4000)
  assert.equal(p.killDoneToLaunchMs, 10)
  assert.equal(p.launchToSpawnMs, 3000)
  assert.equal(p.launchToReadyMs, 23000)
  assert.equal(p.spawnToReadyMs, 20000)
  assert.equal(p.killDoneToReadyMs, 23010)
  assert.equal(p.killToReadyMs, 27010)
  assert.equal(p.decisionToReadyMs, 29010)
  assert.equal(p.readyToResumeMs, 3000)
  assert.equal(p.focusDelayMs, 5000)
  assert.equal(p.requestToReadyMs, 35010)
  assert.equal(p.requestToResumeMs, 38010)
  assert.equal(result.focus.ok, false)
  assert.equal(result.focus.attempts, 3)
  assert.equal(result.checks.passed, true)
  assert.equal(result.checks.passedRequired, 6)
})

test('timing survives missing events and reports null phases plus FAIL checks', () => {
  const result = measureRestartTiming({
    request: { id: 'req-empty', status: 'pending', mode: 'deferred', createdAt: 0 },
    supervisorEvents: [],
    pluginEvents: [],
    registryEntries: [],
  })
  assert.equal(result.phasesMs.requestToDecisionMs, null)
  assert.equal(result.phasesMs.requestToResumeMs, null)
  assert.equal(result.resume.entryId, null)
  assert.equal(result.checks.passed, false)
  assert.match(formatTimingReport(result), /checks: FAIL/)
})

test('parseJsonl skips malformed and blank lines', () => {
  assert.deepEqual(parseJsonl('{"a":1}\nbroken\n\n{"b":2}\n'), [{ a: 1 }, { b: 2 }])
})

test('timing CLI reads a state dir, writes JSON, and passes --assert', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-restart-timing-'))
  try {
    const f = fixture()
    fs.writeFileSync(path.join(home, 'request.json'), JSON.stringify(f.request))
    fs.writeFileSync(path.join(home, 'supervisor.log'), f.supervisorEvents.map((e) => JSON.stringify(e)).join('\n') + '\n')
    fs.writeFileSync(path.join(home, 'plugin.log'), f.pluginEvents.map((e) => JSON.stringify(e)).join('\n') + '\n')
    fs.writeFileSync(path.join(home, 'resume-registry.json'), JSON.stringify({ version: 1, entries: f.registryEntries }))
    const out = path.join(home, 'timing.json')
    const jsonRun = spawnSync(process.execPath, [scriptPath, '--home', home, '--json', '--out', out, '--assert'], { encoding: 'utf8' })
    assert.equal(jsonRun.status, 0, jsonRun.stderr)
    const parsed = JSON.parse(jsonRun.stdout)
    assert.equal(parsed.phasesMs.requestToDecisionMs, 6000)
    assert.equal(parsed.checks.passed, true)
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).request.id, 'req-fixture')
    const humanRun = spawnSync(process.execPath, [scriptPath, '--home', home], { encoding: 'utf8' })
    assert.equal(humanRun.status, 0, humanRun.stderr)
    assert.match(humanRun.stdout, /request.created -> resume delivered/)
    assert.match(humanRun.stdout, /checks: PASS/)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
