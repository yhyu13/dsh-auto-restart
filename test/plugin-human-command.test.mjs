import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHumanRestartCommand } from '../src/plugin/human-command.mjs'

function fakeCtx() {
  const registered = []
  const cleanups = []
  return {
    registered,
    cleanups,
    ctx: {
      inject(names, callback) {
        assert.deepEqual(names, ['commands'])
        callback({ commands: { register(definition) {
          registered.push(definition)
          return () => { cleanups.push('command') }
        } } })
        return () => { cleanups.push('inject') }
      },
    },
  }
}

test('human restart command registers restart + cancel and reuses the tool definitions', async () => {
  const fake = fakeCtx()
  const calls = []
  let cancelCalls = 0
  let cancelResult = { cancelled: true }
  const definitions = [{
    name: 'dsh_restart',
    execute: async (args, exec) => {
      calls.push({ args, exec })
      return JSON.stringify({ ok: true, mode: 'direct', next: 'turn-end-then-restart', requestId: 'req-1' })
    },
  }, {
    name: 'dsh_restart_cancel',
    execute: async () => {
      cancelCalls++
      return JSON.stringify(cancelResult)
    },
  }]
  const dispose = registerHumanRestartCommand(fake.ctx, { definitions })
  assert.equal(typeof dispose, 'function')
  assert.equal(fake.registered.length, 2)
  const command = fake.registered.find((item) => item.name === 'restart-dsh')
  const cancel = fake.registered.find((item) => item.name === 'restart-dsh-cancel')
  assert.ok(command)
  assert.ok(cancel)
  const agent = { session: { id: 'session-a' } }
  const direct = await command.handler({ agent })
  assert.equal(direct.kind, 'success')
  assert.match(direct.text, /5 秒内可取消/)
  assert.match(direct.text, /约 5 秒内自动重启|期满后/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args.reason, '用户通过设置页手动重启')
  assert.equal(calls[0].args.manual, true)
  assert.equal(calls[0].args.continuePrompt, undefined, 'manual restart must not start an extra model turn')
  assert.equal(calls[0].exec.agent, agent)

  definitions[0].execute = async () => JSON.stringify({ ok: true, mode: 'deferred', next: 'poll-wait' })
  const deferred = await command.handler({ agent })
  assert.equal(deferred.kind, 'success')
  assert.match(deferred.text, /已登记/)
  assert.match(deferred.text, /取消/)

  definitions[0].execute = async () => JSON.stringify({ ok: false, error: 'RESTART_IN_PROGRESS: busy' })
  const failed = await command.handler({ agent })
  assert.equal(failed.kind, 'error')
  assert.match(failed.text, /RESTART_IN_PROGRESS/)

  definitions[0].execute = async () => { throw new Error('boom') }
  const thrown = await command.handler({ agent })
  assert.equal(thrown.kind, 'error')
  assert.match(thrown.text, /boom/)

  const cancelled = await cancel.handler({ agent })
  assert.equal(cancelled.kind, 'success')
  assert.match(cancelled.text, /已取消/)
  cancelResult = { ok: true, cancelled: false }
  const noPending = await cancel.handler({ agent })
  assert.equal(noPending.kind, 'success')
  assert.match(noPending.text, /没有待执行/)
  assert.equal(cancelCalls, 2)

  dispose()
  assert.deepEqual(fake.cleanups, ['command', 'command', 'inject'])
})

test('human restart command is a no-op without a command service', () => {
  assert.equal(registerHumanRestartCommand(null, {}), null)
  const ctx = { inject(names, cb) { cb({}); return () => {} } }
  const dispose = registerHumanRestartCommand(ctx, { definitions: [] })
  assert.equal(typeof dispose, 'function')
  dispose()
})
