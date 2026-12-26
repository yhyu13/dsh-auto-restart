import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerExternalApi, validatePromptBody, buildPromptRequest } from '../src/plugin/external-api.mjs'

function makeCtx(routes, { restartResult, cancelResult, promptFn } = {}) {
  const registered = []
  const ctx = {
    inject(names, cb) {
      assert.deepEqual(names, ['webServer'])
      cb({ webServer: { register(route) { registered.push(route); routes.push(route); return () => {} } } })
      return () => {}
    },
  }
  const definitions = [
    { name: 'dsh_restart', execute: async (args, exec) => { ctx.lastRestart = { args, exec }; return JSON.stringify(restartResult || { ok: true, mode: 'direct', requestId: 'req-x' }) } },
    { name: 'dsh_restart_cancel', execute: async (args) => { ctx.lastCancel = args; return JSON.stringify(cancelResult || { ok: true, cancelled: true }) } },
  ]
  return { ctx, registered, definitions, promptFn }
}

function callRoute(route, method, body) {
  const req = new EventEmitter()
  req.method = method
  let status = 200, text = ''
  const res = {
    writeHead(code) { status = code },
    end(payload) { text = payload || '' },
  }
  const promise = route.handler(req, res)
  if (body !== undefined) {
    req.emit('data', Buffer.from(JSON.stringify(body)))
    req.emit('end')
  } else {
    req.emit('end')
  }
  return promise.then(() => ({ status, json: JSON.parse(text || '{}') }))
}

test('validatePromptBody and buildPromptRequest enforce safe fields', () => {
  assert.equal(validatePromptBody(null), 'INVALID_JSON: body must be an object')
  assert.equal(validatePromptBody({ sessionId: 's1', prompt: '   ' }), 'INVALID_PROMPT')
  assert.equal(validatePromptBody({ sessionId: 's1', prompt: 'hi', mode: 'steer' }), null)
  assert.equal(validatePromptBody({ sessionId: 's1', prompt: 'hi', mode: 'force' }), 'INVALID_MODE')
  const req = buildPromptRequest({ sessionId: 's1', prompt: 'hello', requestId: 'r1' })
  assert.equal(req.requestId, 'r1')
  assert.equal(req.sessionId, 's1')
  assert.equal(req.mode, 'queue')
  assert.deepEqual(req.content, [{ type: 'text', text: 'hello' }])
})

test('external API registers required-auth routes and drives restart/cancel/prompt', async () => {
  const routes = []
  let promptCalls = 0
  const h = makeCtx(routes, { promptFn: async (request) => { promptCalls++; return { accepted: true } } })
  const dispose = registerExternalApi(h.ctx, { definitions: h.definitions, prompt: h.promptFn, log: () => {} })
  assert.equal(typeof dispose, 'function')
  assert.deepEqual(routes.map((r) => r.path).sort(), ['/dsh-auto-restart/cancel', '/dsh-auto-restart/prompt', '/dsh-auto-restart/restart'])
  for (const r of routes) assert.equal(r.auth, 'required')

  const restartRoute = routes.find((r) => r.path === '/dsh-auto-restart/restart')
  const ok = await callRoute(restartRoute, 'POST', { reason: 'RSI iter', sessionId: 's1', continuePrompt: '继续验证' })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.mode, 'direct')
  assert.equal(h.ctx.lastRestart.args.manual, true)
  assert.equal(h.ctx.lastRestart.args.reason, 'RSI iter')
  assert.equal(h.ctx.lastRestart.args.continuePrompt, '继续验证')
  assert.equal(h.ctx.lastRestart.exec.agent.session.id, 's1')
  assert.equal((await callRoute(restartRoute, 'GET')).status, 405)
  assert.equal((await callRoute(restartRoute, 'POST', { reason: 123 })).status, 400)

  const cancelRoute = routes.find((r) => r.path === '/dsh-auto-restart/cancel')
  const cancelled = await callRoute(cancelRoute, 'POST', { requestId: 'req-x' })
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.json.cancelled, true)
  assert.deepEqual(h.ctx.lastCancel, { requestId: 'req-x' })

  const promptRoute = routes.find((r) => r.path === '/dsh-auto-restart/prompt')
  const bad = await callRoute(promptRoute, 'POST', { sessionId: 's1', prompt: '' })
  assert.equal(bad.status, 400)
  const good = await callRoute(promptRoute, 'POST', { sessionId: 's1', prompt: '继续改插件', requestId: 'ext-1' })
  assert.equal(good.status, 200)
  assert.equal(good.json.accepted, true)
  assert.equal(promptCalls, 1)
  const duplicate = await callRoute(promptRoute, 'POST', { sessionId: 's1', prompt: '继续改插件', requestId: 'ext-1' })
  assert.equal(duplicate.status, 200)
  assert.equal(duplicate.json.duplicate, true)
  assert.equal(promptCalls, 1)
  dispose()
})
