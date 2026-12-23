import test from 'node:test'
import assert from 'node:assert/strict'
import { getHumanInputIdleMs, parseHumanInputIdleMs } from '../src/supervisor/human-input.mjs'

test('parseHumanInputIdleMs accepts only non-negative numeric output', () => {
  assert.equal(parseHumanInputIdleMs('INPUT_IDLE_MS=1234\n'), 1234)
  assert.equal(parseHumanInputIdleMs('junk\nINPUT_IDLE_MS=0'), 0)
  assert.equal(parseHumanInputIdleMs('INPUT_IDLE_MS=-1'), null)
  assert.equal(parseHumanInputIdleMs(''), null)
  assert.equal(parseHumanInputIdleMs(null), null)
})

test('getHumanInputIdleMs fails open to null off-Windows and on helper failures', () => {
  assert.equal(getHumanInputIdleMs({ platform: 'linux' }), null)
  let calls = 0
  const ok = getHumanInputIdleMs({ platform: 'win32', spawnSync: () => { calls++; return { status: 0, stdout: 'INPUT_IDLE_MS=777\n' } } })
  assert.equal(ok, 777)
  assert.equal(calls, 1)
  assert.equal(getHumanInputIdleMs({ platform: 'win32', spawnSync: () => ({ status: 1, stdout: '' }) }), null)
  assert.equal(getHumanInputIdleMs({ platform: 'win32', spawnSync: () => ({ status: 0, stdout: 'nope' }) }), null)
  assert.equal(getHumanInputIdleMs({ platform: 'win32', spawnSync: () => { throw new Error('spawn failed') } }), null)
})
