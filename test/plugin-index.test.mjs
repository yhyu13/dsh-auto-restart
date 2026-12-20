import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as entry from '../index.js'
import { createPluginRuntime, apply } from '../src/plugin/index.mjs'
import { createPaths } from '../src/shared/paths.mjs'
import { readJson } from '../src/shared/fs-store.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-index-'))
}

function readLogLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

function makeFullCtx() {
  const registered = []
  const effects = []
  const handlers = []
  const state = {
    agents: [{ id: 'session-a', status: 'running', session: { header: { origin: 'root' } } }],
    jobs: () => [],
  }
  const ctx = {
    agents: { list: () => state.agents },
    jobs: { list: (owner) => state.jobs(owner) },
    sessionController: { prompt: async () => ({ accepted: true }) },
    tools: {
      register(def) {
        registered.push(def)
        return () => {
          const i = registered.indexOf(def)
          if (i >= 0) registered.splice(i, 1)
        }
      },
    },
    effect(fn, label) {
      const disposer = fn()
      effects.push({ label, disposer })
      return () => { if (typeof disposer === 'function') disposer() }
    },
    on(event, handler) {
      if (event === 'agent/status') handlers.push(handler)
      return () => {
        const i = handlers.indexOf(handler)
        if (i >= 0) handlers.splice(i, 1)
      }
    },
  }
  return { ctx, registered, effects, handlers, state }
}

async function withEnv(vars, fn) {
  const saved = {}
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('entrypoint index.js exposes name and apply matching src/plugin/index.mjs', () => {
  assert.equal(entry.name, 'dsh-auto-restart')
  assert.equal(entry.name, 'dsh-auto-restart')
  assert.equal(typeof entry.apply, 'function')
  assert.equal(typeof apply, 'function')
  assert.equal(entry.name, 'dsh-auto-restart')
  assert.equal(typeof createPluginRuntime, 'function')
})

test('apply: creates config/heartbeat/log, registers 4 tools and effect, cleanup stops timers/listeners', async () => {
  const home = tempHome()
  const { ctx, registered, effects, handlers } = makeFullCtx()
  let cleanup
  try {
    await withEnv({
      DSH_AUTO_RESTART_HOME: home,
      DSH_AUTO_RESTART_NO_SPAWN: '1',
      DSH_AUTO_RESTART_HEARTBEAT_MS: '25',
      DSH_AUTO_RESTART_TARGET_JSON: undefined,
    }, async () => {
      cleanup = entry.apply(ctx, {})
    })
    assert.equal(typeof cleanup, 'function')
    const runtime = cleanup.runtime
    assert.ok(runtime)
    assert.equal(runtime.homeDir, home)
    const paths = createPaths(home)
    assert.equal(paths.config, runtime.paths.config)
    await runtime.resumePromise

    // config.json created with defaults + env override + derived target (cli in node test)
    const config = readJson(paths.config, null)
    assert.ok(config)
    assert.equal(config.version, 1)
    assert.equal(config.heartbeatIntervalMs, 25)
    assert.equal(config.target.kind, 'cli')
    assert.equal(config.target.command, process.execPath)
    assert.equal(config.target.env.ELECTRON_RUN_AS_NODE, '1')
    assert.deepEqual(Array.isArray(config.target.args), true)

    const hb = await runtime.tracker.writeNow('test')
    assert.ok(hb)
    const heartbeat = readJson(paths.heartbeat, null)
    assert.equal(heartbeat.bootId, runtime.bootId)
    assert.equal(heartbeat.hostPid, process.pid)
    assert.equal(heartbeat.pluginVersion, '0.1.0')
    assert.equal(heartbeat.targetKind, 'cli')
    assert.equal(heartbeat.activeCount, 1)
    assert.equal(heartbeat.services.sessionController, true)
    assert.equal(heartbeat.services.jobs, true)

    assert.deepEqual(registered.map((t) => t.name).sort(), [
      'dsh_restart', 'dsh_restart_cancel', 'dsh_restart_status', 'dsh_resume_register',
    ])
    assert.equal(effects.length, 1)
    assert.equal(effects[0].label, 'dsh-auto-restart.cleanup')
    assert.equal(handlers.length, 1)

    const logs = readLogLines(paths.pluginLog)
    assert.equal(logs.some((l) => l.event === 'plugin.start' && l.bootId === runtime.bootId), true)
    assert.equal(logs.some((l) => l.event === 'config.created'), true)

    // registered tool works through the runtime
    const restartTool = registered.find((t) => t.name === 'dsh_restart')
    const raw = await restartTool.execute(
      { continuePrompt: 'resume after boot' },
      { agent: { session: { id: 'session-a', header: { cwd: 'C:/repo' } } } },
    )
    const parsed = JSON.parse(raw)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.mode, 'direct')
    assert.ok(readJson(paths.request, null))

    const before = readJson(paths.heartbeat, null).updatedAt
    cleanup()
    assert.equal(registered.length, 0)
    assert.equal(handlers.length, 0)
    assert.equal(runtime.stopped, true)
    await sleep(40)
    const settled = readJson(paths.heartbeat, null).updatedAt
    await sleep(80)
    const after = readJson(paths.heartbeat, null).updatedAt
    assert.equal(after, settled)
    assert.ok(settled >= before)
    const logsAfter = readLogLines(paths.pluginLog)
    assert.equal(logsAfter.some((l) => l.event === 'plugin.stop'), true)
    // effect disposer still safe to call
    effects[0].disposer()
    cleanup()
  } finally {
    try { if (cleanup) cleanup() } catch {}
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('apply is fail-open with a bare ctx and createPluginRuntime accepts injected env/deps', async () => {
  const home = tempHome()
  const home2 = tempHome()
  try {
    await withEnv({
      DSH_AUTO_RESTART_HOME: home,
      DSH_AUTO_RESTART_NO_SPAWN: '1',
      DSH_AUTO_RESTART_HEARTBEAT_MS: '30',
      DSH_AUTO_RESTART_TARGET_JSON: undefined,
    }, async () => {
      const cleanup = apply({}, {})
      assert.equal(typeof cleanup, 'function')
      await cleanup.runtime.resumePromise
      await cleanup.runtime.tracker.writeNow('test')
      const paths = createPaths(home)
      assert.ok(readJson(paths.config, null))
      assert.ok(readJson(paths.heartbeat, null))
      const logs = readLogLines(paths.pluginLog)
      assert.equal(logs.some((l) => l.event === 'plugin.start'), true)
      cleanup()
    })

    // createPluginRuntime with all deps injected (no process.env mutation)
    const spawned = []
    const runtime = createPluginRuntime({}, {}, {
      env: {
        DSH_AUTO_RESTART_HOME: home2,
        DSH_AUTO_RESTART_NO_SPAWN: '1',
        DSH_AUTO_RESTART_HEARTBEAT_MS: '40',
        DSH_AUTO_RESTART_POLL_MS: '1111',
      },
      bootId: 'boot-injected',
      spawnImpl: (...args) => {
        spawned.push(args)
        return { pid: 1, unref() {}, on() {} }
      },
      resumeOptions: { sleepFn: async () => {}, now: () => 0 },
    })
    await runtime.resumePromise
    await runtime.tracker.writeNow('test')
    const paths2 = createPaths(home2)
    const config2 = readJson(paths2.config, null)
    assert.equal(config2.heartbeatIntervalMs, 40)
    assert.equal(config2.pollIntervalMs, 1111)
    const hb2 = readJson(paths2.heartbeat, null)
    assert.equal(hb2.bootId, 'boot-injected')
    assert.equal(spawned.length, 0)
    runtime.cleanup()
    assert.equal(runtime.stopped, true)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(home2, { recursive: true, force: true })
  }
})
