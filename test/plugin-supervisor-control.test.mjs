import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPaths } from '../src/shared/paths.mjs'
import { writeJsonAtomic, readJson } from '../src/shared/fs-store.mjs'
import { ensureSupervisor, startSupervisorWatch, buildSupervisorSpawn } from '../src/plugin/supervisor-control.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-supervisor-control-'))
}

function stubSpawn(calls, pid = 555) {
  let unrefCalled = false
  const impl = (command, args, options) => {
    calls.push({ command, args, options })
    return {
      pid,
      unref() { unrefCalled = true },
      on() {},
    }
  }
  return { impl, wasUnrefCalled: () => unrefCalled }
}

test('ensureSupervisor: live lock pid is reused without spawning', async () => {
  const home = tempHome()
  try {
    const paths = createPaths(home)
    writeJsonAtomic(paths.lock, { pid: 4242, startedAt: 123 })
    const calls = []
    const stub = stubSpawn(calls)
    const logs = []
    const result = ensureSupervisor({
      homeDir: home,
      pluginRoot: 'C:/plugin-root',
      env: {},
      log: (event, fields) => logs.push({ event, ...fields }),
      spawnImpl: stub.impl,
      isAlive: (pid) => pid === 4242,
    })
    assert.deepEqual(result, { running: true, pid: 4242, spawned: false })
    assert.equal(calls.length, 0)
    assert.equal(logs.some((e) => e.event === 'supervisor.reuse'), true)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('ensureSupervisor: NO_SPAWN disables spawning', async () => {
  const home = tempHome()
  try {
    const calls = []
    const stub = stubSpawn(calls)
    const result = ensureSupervisor({
      homeDir: home,
      pluginRoot: 'C:/plugin-root',
      env: { DSH_AUTO_RESTART_NO_SPAWN: '1' },
      spawnImpl: stub.impl,
      isAlive: () => false,
    })
    assert.equal(result.spawned, false)
    assert.equal(result.reason, 'disabled')
    assert.equal(result.running, false)
    assert.equal(calls.length, 0)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('ensureSupervisor win32: orphans via cmd.exe start /b with windowsVerbatimArguments', async () => {
  const home = tempHome()
  try {
    const paths = createPaths(home)
    writeJsonAtomic(paths.lock, { pid: 999999, startedAt: 1 })
    const calls = []
    const stub = stubSpawn(calls, 555)
    const logs = []
    const pluginRoot = 'C:/plugin-root'
    const env = {
      ComSpec: 'C:/Windows/System32/cmd.exe',
      DSH_AUTO_RESTART_HEARTBEAT_MS: '20',
      SOME_FLAG: 'yes',
    }
    const execPath = 'C:/Apps/DeepSeek Harness.exe'
    const result = ensureSupervisor({
      homeDir: home,
      pluginRoot,
      env,
      log: (event, fields) => logs.push({ event, ...fields }),
      spawnImpl: stub.impl,
      isAlive: () => false,
      platform: 'win32',
      execPath,
      comspec: env.ComSpec,
    })
    assert.equal(result.spawned, true)
    assert.equal(result.running, true)
    assert.equal(result.pid, 555)
    assert.equal(result.method, 'cmd-start')
    assert.equal(stub.wasUnrefCalled(), true)
    assert.equal(calls.length, 1)
    const { command, args, options } = calls[0]
    const scriptPath = path.join(pluginRoot, 'src', 'supervisor', 'main.mjs')
    const inner = 'start "" /b "' + execPath + '" "' + scriptPath + '" --home "' + home + '"'
    assert.equal(command, env.ComSpec)
    assert.deepEqual(args, ['/d', '/s', '/c', inner])
    assert.equal(options.detached, true)
    assert.equal(options.stdio, 'ignore')
    assert.equal(options.windowsHide, true)
    assert.equal(options.windowsVerbatimArguments, true)
    assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1')
    assert.equal(options.env.DSH_AUTO_RESTART_HOME, home)
    assert.equal(options.env.DSH_AUTO_RESTART_HEARTBEAT_MS, '20')
    assert.equal(options.env.SOME_FLAG, 'yes')
    assert.equal(logs.some((e) => e.event === 'supervisor.spawned' && e.method === 'cmd-start'), true)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('ensureSupervisor POSIX: spawns detached process.execPath with script args', async () => {
  const home = tempHome()
  try {
    const calls = []
    const stub = stubSpawn(calls, 777)
    const pluginRoot = '/opt/dsh-auto-restart'
    const env = { DSH_HOME: '/tmp/dsh' }
    const execPath = '/usr/bin/node'
    const result = ensureSupervisor({
      homeDir: '/tmp/ar-home',
      pluginRoot,
      env,
      spawnImpl: stub.impl,
      isAlive: () => false,
      platform: 'linux',
      execPath,
      comspec: undefined,
    })
    assert.equal(result.spawned, true)
    assert.equal(result.pid, 777)
    assert.equal(result.method, 'detached')
    assert.equal(stub.wasUnrefCalled(), true)
    assert.equal(calls.length, 1)
    const { command, args, options } = calls[0]
    const scriptPath = path.join(pluginRoot, 'src', 'supervisor', 'main.mjs')
    assert.equal(command, execPath)
    assert.deepEqual(args, [scriptPath, '--home', '/tmp/ar-home'])
    assert.equal(options.detached, true)
    assert.equal(options.stdio, 'ignore')
    assert.equal(options.windowsVerbatimArguments, undefined)
    assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1')
    assert.equal(options.env.DSH_AUTO_RESTART_HOME, '/tmp/ar-home')
    assert.equal(options.env.DSH_HOME, '/tmp/dsh')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('buildSupervisorSpawn and ensureSupervisor: does not overwrite a stale lock and handles spawn throw', async () => {
  const home = tempHome()
  try {
    const plan = buildSupervisorSpawn({
      homeDir: 'C:/home dir',
      pluginRoot: 'C:/plugin root',
      env: { ComSpec: 'cmd.exe', X: '1' },
      platform: 'win32',
      execPath: 'C:/node.exe',
      comspec: 'cmd.exe',
    })
    assert.equal(plan.command, 'cmd.exe')
    assert.equal(plan.options.windowsVerbatimArguments, true)
    assert.equal(plan.inner, 'start "" /b "C:/node.exe" "' + path.join('C:/plugin root', 'src', 'supervisor', 'main.mjs') + '" --home "C:/home dir"')

    const result = ensureSupervisor({
      homeDir: home,
      pluginRoot: 'C:/plugin-root',
      env: {},
      spawnImpl: () => { throw new Error('spawn boom') },
      isAlive: () => false,
      platform: 'linux',
    })
    assert.equal(result.spawned, false)
    assert.match(result.error, /spawn boom/)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('startSupervisorWatch: disabled under NO_SPAWN; otherwise retries and stops cleanly', async () => {
  const home = tempHome()
  try {
    const disabledCalls = []
    const disabledStub = stubSpawn(disabledCalls)
    const disabled = startSupervisorWatch({
      homeDir: home,
      pluginRoot: 'C:/plugin-root',
      env: { DSH_AUTO_RESTART_NO_SPAWN: '1' },
      spawnImpl: disabledStub.impl,
      isAlive: () => false,
      intervalMs: 10,
    })
    assert.equal(disabled.disabled, true)
    await sleep(35)
    assert.equal(disabledCalls.length, 0)
    disabled.stop()

    const calls = []
    const stub = stubSpawn(calls)
    const watch = startSupervisorWatch({
      homeDir: home,
      pluginRoot: 'C:/plugin-root',
      env: {},
      spawnImpl: stub.impl,
      isAlive: () => false,
      intervalMs: 15,
      immediate: false,
      platform: 'linux',
      execPath: '/usr/bin/node',
    })
    assert.equal(watch.disabled, false)
    await sleep(55)
    const countBeforeStop = calls.length
    assert.ok(countBeforeStop >= 2, 'watch should retry ensure on interval, got ' + countBeforeStop)
    watch.stop()
    const afterStop = calls.length
    await sleep(45)
    assert.equal(calls.length, afterStop)
    assert.ok(afterStop === countBeforeStop)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
