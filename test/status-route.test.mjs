import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPaths } from '../src/shared/paths.mjs'
import { readJson, writeJsonAtomic } from '../src/shared/fs-store.mjs'
import { createStatusPayload, registerStatusRoute } from '../src/plugin/status-route.mjs'

test('status route reports pending/resuming auto-resume entries and request mode', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-status-route-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const paths = createPaths(tmp)
  writeJsonAtomic(paths.registry, { version: 1, entries: [
    { id: 'r1', sessionId: 's1', status: 'pending', continuePrompt: '  first   prompt  ', createdAt: 10 },
    { id: 'r2', sessionId: 's2', status: 'resumed', continuePrompt: 'old', createdAt: 11 },
    { id: 'r3', sessionId: 's3', status: 'resuming', continuePrompt: 'second', createdAt: 12 },
  ] })
  writeJsonAtomic(paths.request, { id: 'req-1', status: 'pending', mode: 'deferred', nextPollAt: 1234 })
  const payload = createStatusPayload({ paths, getConfig: () => ({ humanInputGuardMs: 5000 }), now: () => 42 })
  assert.equal(payload.version, 1)
  assert.equal(payload.generatedAt, 42)
  assert.equal(payload.autoResume.count, 2)
  assert.deepEqual(payload.autoResume.entries.map((e) => e.id), ['r1', 'r3'])
  assert.equal(payload.autoResume.entries[0].promptPreview, 'first prompt')
  assert.deepEqual(payload.request, { id: 'req-1', status: 'pending', mode: 'deferred', nextPollAt: 1234, createdAt: null, manualGraceMs: null, manual: false })
  assert.equal(payload.guard.humanInputGuardMs, 5000)

  const captured = []
  const ctx = { inject(names, cb) { assert.deepEqual(names, ['webServer']); cb({ webServer: { register(route) { captured.push(route); return () => {} } } }); return () => {} } }
  const dispose = registerStatusRoute(ctx, { paths, getConfig: () => ({ humanInputGuardMs: 5000 }), now: () => 42 })
  assert.equal(typeof dispose, 'function')
  assert.equal(captured.length, 2)
  const statusRoute = captured.find((r) => r.path === '/dsh-auto-restart/status')
  const busyRoute = captured.find((r) => r.path === '/dsh-auto-restart/human-busy')
  assert.ok(statusRoute)
  assert.ok(busyRoute)
  assert.equal(statusRoute.kind, 'exact')
  assert.equal(statusRoute.auth, 'required')
  assert.equal(busyRoute.kind, 'exact')
  assert.equal(busyRoute.auth, 'required')
  const busyResponse = await busyRoute.resource(new Request('http://127.0.0.1/dsh-auto-restart/human-busy?busy=1'))
  assert.equal(busyResponse.status, 200)
  assert.equal((await busyResponse.json()).busy, true)
  assert.equal(readJson(paths.humanBusy, null).busy, true)
  const idleResponse = await busyRoute.resource(new Request('http://127.0.0.1/dsh-auto-restart/human-busy?busy=0'))
  assert.equal((await idleResponse.json()).busy, false)
  assert.equal(readJson(paths.humanBusy, null).busy, false)
  const response = await statusRoute.resource(new Request('http://127.0.0.1/dsh-auto-restart/status'))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /application\/json/)
  const body = await response.json()
  assert.equal(body.autoResume.count, 2)
  dispose()
})
