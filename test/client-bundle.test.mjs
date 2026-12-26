import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function loadBundle(windowObj = {}) {
  let loaded = null
  windowObj.__ModuleLoader__ = { load(spec) { loaded = spec } }
  vm.runInNewContext(code, { window: windowObj, console })
  assert.ok(loaded, 'bundle called __ModuleLoader__.load')
  const hookStates = []
  let cursor = 0
  let pendingEffects = []
  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
    useState(initial) {
      const index = cursor++
      if (!(index in hookStates)) hookStates[index] = typeof initial === 'function' ? initial() : initial
      const set = (value) => { hookStates[index] = typeof value === 'function' ? value(hookStates[index]) : value }
      return [hookStates[index], set]
    },
    useEffect() {},
  }
  const exp = loaded.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error('unexpected require: ' + name)
  })
  function render(component, props = {}) {
    cursor = 0
    pendingEffects = []
    const node = component(props)
    return node
  }
  return { loaded, exp, render }
}

function walk(node, visit) {
  if (node == null || typeof node === 'boolean') return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  if (typeof node === 'object') {
    visit(node)
    for (const child of node.children || []) walk(child, visit)
  }
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children || []).map(textOf).join('')
}

test('client bundle registers restart Settings section and icon', async () => {
  const { loaded, exp } = loadBundle({})
  assert.equal(loaded.id, 'dsh-auto-restart')
  assert.ok(Array.isArray(exp.inject))
  assert.deepEqual([...exp.inject].sort(), ['conversation', 'remote', 'remote.commands', 'sessions', 'slots', 'uiSession', 'uiWorkspace', 'workspaces'])
  assert.equal(typeof exp.apply, 'function')

  const { exp: exp2, render } = loadBundle({})
  const registrations = []
  const injections = []
  const disposers = []
  let executed = []
  const ctx = {
    slots: {
      inject(name, callback) { injections.push(name); disposers.push(callback()); return () => {} },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
    effect(factory) { const d = factory(); disposers.push(d); return () => {} },
    remote: { commands: { execute: async (...args) => { executed.push(args); return { ok: true } } } },
    uiSession: { adapter: { current: { getSnapshot() { return { key: 'session-a' } }, subscribe() { return () => {} } } } },
  }
  exp2.apply(ctx)
  assert.equal(injections.filter((n) => n === 'settings.section').length, 1)
  assert.equal(injections.filter((n) => n === 'settings.section.icon').length, 1)
  assert.equal(injections.filter((n) => n === 'conversation.chat.commandview').length, 2)
  const commandViews = registrations.filter((r) => r.options.name === 'conversation.chat.commandview')
  assert.deepEqual(commandViews.map((r) => r.options.key).sort(), ['restart-dsh', 'restart-dsh-cancel'])
  const section = registrations.find((r) => r.options.name === 'settings.section')
  assert.ok(section, 'settings.section registered')
  assert.equal(section.options.id, 'restart-dsh')
  assert.equal(section.options.order, -5)
  assert.equal(section.options.label(), '重启 DSH')
  const icon = registrations.find((r) => r.options.name === 'settings.section.icon')
  assert.equal(icon.options.id, 'restart-dsh')
  assert.equal(typeof section.component, 'function')

  let tree = render(section.component)
  assert.equal(tree.props['data-dsh-restart-section'], 'true')
  assert.match(textOf(tree), /重启 DeepSeek Harness/)
  const buttons = []
  walk(tree, (node) => { if (node.type === 'button') buttons.push(node) })
  assert.equal(buttons.length, 1, 'only one restart button; no extra confirm/cancel buttons')
  const restartButton = buttons[0]
  assert.match(textOf(restartButton), /重启 DSH/)
  assert.equal(restartButton.props.disabled, false, 'button enabled when a session is selected')

  // One click must submit immediately; no confirmation dialog or second click.
  restartButton.props.onClick()
  tree = render(section.component)
  assert.match(textOf(tree), /正在提交重启请求/)
  assert.equal(textOf(tree).includes('确认重启'), false, 'no confirmation step')
  assert.equal(buttons.length, 1, 'first click must not produce confirm/cancel buttons')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(executed.length, 1, 'one click issued exactly one commands.execute call')
  tree = render(section.component)
  assert.match(textOf(tree), /重启请求已受理/)
  assert.equal(executed[0][0], 'session-a')
  assert.equal(executed[0][1], '/restart-dsh')
})
