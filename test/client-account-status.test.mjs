import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function load() {
  let loaded = null
  const windowObj = { __ModuleLoader__: { load(spec) { loaded = spec } } }
  const store = new Map()
  const localStorage = {
    getItem(k) { return store.has(k) ? store.get(k) : null },
    setItem(k, v) { store.set(k, String(v)) },
    removeItem(k) { store.delete(k) },
    key(i) { return [...store.keys()][i] ?? null },
    get length() { return store.size },
  }
  vm.runInNewContext(code, { window: windowObj, console, localStorage })
  const fakeReact = { createElement() { return null }, useState() { return [null, () => {}] }, useEffect() {} }
  const exp = loaded.factory((name) => { if (name === 'react') return fakeReact; throw new Error('unexpected ' + name) })
  return { exp, localStorage }
}

test('account status ignores archived drafts, counts non-archived drafts and auto-resume, keeps running green-capable', () => {
  const { exp, localStorage } = load()
  localStorage.setItem('dsh.conversation.arch', JSON.stringify({ draft: { text: 'archived old draft', references: [] } }))
  localStorage.setItem('dsh.conversation.live', JSON.stringify({ draft: { text: '续写草稿', references: [] } }))
  const ctx = {
    uiSession: { adapter: { current: { getSnapshot() { return { key: 'run' } } } } },
    sessions: {
      list: { getSnapshot() { return {
        ids: ['arch', 'live', 'run'],
        byId: {
          arch: { displayTitle: 'Archived old', running: false, updatedAt: 1 },
          live: { displayTitle: '续写', running: false, updatedAt: 2 },
          run: { displayTitle: '进行中会话', running: true, updatedAt: 3 },
        },
      } } },
      scope() { return undefined },
    },
    workspaces: { list: { getSnapshot() { return { archivedSessionIds: ['arch'] } } } },
  }
  const auto = { loaded: true, error: false, count: 1, entries: [{ sessionId: 'live', status: 'pending', promptPreview: '下一次输出' }] }
  const state = exp.__internals.collectAccountStatus(ctx, auto)
  assert.equal(state.runningCount, 1)
  assert.equal(state.unsentCount, 1, 'archived drafts must not count as unsent')
  assert.equal(state.autoCount, 1)
  assert.deepEqual(Array.from(state.rows, (r) => r.id).sort(), ['live', 'run'])
  assert.equal(state.rows.some((r) => r.id === 'arch'), false)
  const live = state.rows.find((r) => r.id === 'live')
  assert.equal(live.draft.hasText, true)
  assert.equal(live.auto.sessionId, 'live')
  const running = state.rows.find((r) => r.id === 'run')
  assert.equal(running.running, true)
  assert.deepEqual(Array.from(exp.__internals.statusBadgeItems(running)).filter((b) => b.running).map((b) => b.text), ['进行中'])
  assert.equal(exp.__internals.statusBadgeItems(live).some((b) => b.text === '未发文字'), true)
})
