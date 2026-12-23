import test from 'node:test'
import assert from 'node:assert/strict'
import { createRestartRequest, evaluateRestart } from '../src/shared/timing.mjs'

test('manual restart waits the 5s manualGraceMs even when idle', () => {
  const T = 1000
  const config = { directGraceMs: 2000, manualGraceMs: 5000 }
  const request = createRestartRequest({ id: 'manual-1', requestedBy: 's1', createdAt: T, config, activeAgents: [], runningJobs: [], manual: true })
  assert.equal(request.manual, true)
  assert.equal(request.manualGraceMs, 5000)
  assert.equal(request.mode, 'direct')
  const heartbeat = { updatedAt: T, activeCount: 0, activeAgents: [], runningJobs: [], quietSince: T - 10000, lastActivityAt: T - 10000, services: { jobs: true } }
  let decision = evaluateRestart({ request, heartbeat, now: T + 1000, staleMs: 5000, hostAlive: true })
  assert.equal(decision.kind, 'wait')
  assert.equal(decision.reason, 'manual-grace')
  decision = evaluateRestart({ request, heartbeat, now: T + 4999, staleMs: 5000, hostAlive: true })
  assert.equal(decision.reason, 'manual-grace')
  decision = evaluateRestart({ request, heartbeat, now: T + 5000, staleMs: 5000, hostAlive: true })
  assert.equal(decision.kind, 'restart')
  assert.equal(decision.reason, 'direct-grace-met')

  const automatic = createRestartRequest({ id: 'auto-1', requestedBy: 's1', createdAt: T, config, activeAgents: [], runningJobs: [] })
  assert.equal(automatic.manual, false)
  decision = evaluateRestart({ request: automatic, heartbeat, now: T + 1000, staleMs: 5000, hostAlive: true })
  assert.equal(decision.kind, 'restart')
})
