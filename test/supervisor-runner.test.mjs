import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import {
  killPidTree,
  waitPidDead,
  launchTarget,
  waitForNewHeartbeat,
  isReadyHeartbeat,
  verifyProcessIdentity,
  focusProcessWindow,
  captureWindowGeometry,
  restoreWindowGeometry,
} from '../src/supervisor/runner.mjs'
import { createPaths } from '../src/shared/paths.mjs'

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sup-runner-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('waitPidDead: returns true when dead immediately, false on timeout, true after exit', async () => {
  let t = 0
  const now = () => t
  const sleep = async (ms) => { t += ms }
  assert.equal(await waitPidDead(1234, 100, { isPidAlive: () => false, now, sleep, pollMs: 10 }), true)
  assert.equal(t, 0)

  t = 0
  assert.equal(await waitPidDead(1234, 50, { isPidAlive: () => true, now, sleep, pollMs: 10 }), false)
  assert.ok(t >= 50, 'timeout clock advanced')

  t = 0
  let aliveChecks = 0
  const isPidAlive = () => { aliveChecks++; return aliveChecks <= 2 }
  assert.equal(await waitPidDead(1234, 100, { isPidAlive, now, sleep, pollMs: 10 }), true)
  assert.ok(aliveChecks >= 3)
})

test('killPidTree win32: uses taskkill.exe /PID <pid> /T /F and reports diagnostics', async () => {
  const calls = []
  const spawnSync = (command, args, options) => {
    calls.push({ command, args, options })
    return { status: 0, stdout: 'SUCCESS: The process with PID 4321 has been terminated.\n', stderr: '' }
  }
  const result = await killPidTree(4321, {
    platform: 'win32',
    isPidAlive: () => true,
    spawnSync,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'taskkill.exe')
  assert.deepEqual(calls[0].args, ['/PID', '4321', '/T', '/F'])
  assert.equal(calls[0].options.windowsHide, true)
  assert.equal(calls[0].options.encoding, 'utf8')
  assert.equal(result.ok, true)
  assert.equal(result.method, 'taskkill')
  assert.equal(result.exitCode, 0)
  assert.equal(result.pid, 4321)

  // taskkill failure while the process is still alive
  const failed = await killPidTree(4321, {
    platform: 'win32',
    isPidAlive: () => true,
    spawnSync: () => ({ status: 1, stdout: '', stderr: 'ERROR: Access is denied.' }),
  })
  assert.equal(failed.ok, false)
  assert.match(String(failed.error), /TASKKILL_FAILED/)
  assert.equal(failed.exitCode, 1)

  // already dead: no taskkill spawn
  let spawned = 0
  const dead = await killPidTree(4321, {
    platform: 'win32',
    isPidAlive: () => false,
    spawnSync: () => { spawned++; return { status: 0, stdout: '', stderr: '' } },
  })
  assert.equal(spawned, 0)
  assert.equal(dead.ok, true)
  assert.equal(dead.method, 'already-dead')
})

test('killPidTree posix: SIGTERM then escalate to SIGKILL when still alive', async () => {
  let t = 0
  const now = () => t
  const sleep = async (ms) => { t += ms }
  let alive = true
  const signals = []
  const processKill = (pid, signal) => {
    signals.push(signal)
    if (signal === 'SIGKILL') alive = false
  }
  const result = await killPidTree(777, {
    platform: 'linux',
    isPidAlive: () => alive,
    processKill,
    now,
    sleep,
    graceMs: 20,
    waitTimeoutMs: 50,
    pollMs: 10,
  })
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
  assert.equal(result.ok, true)
  assert.equal(result.method, 'signal')
  assert.equal(result.stillAlive, false)
  assert.deepEqual(result.signals, ['SIGTERM', 'SIGKILL'])

  // SIGTERM kills immediately: no SIGKILL
  let t2 = 0
  const signals2 = []
  let alive2 = true
  const result2 = await killPidTree(778, {
    platform: 'darwin',
    isPidAlive: () => alive2,
    processKill: (pid, signal) => { signals2.push(signal); alive2 = false },
    now: () => t2,
    sleep: async (ms) => { t2 += ms },
    graceMs: 20,
    waitTimeoutMs: 50,
    pollMs: 10,
  })
  assert.deepEqual(signals2, ['SIGTERM'])
  assert.equal(result2.ok, true)

  // ESRCH on SIGTERM is treated as already dead
  const result3 = await killPidTree(779, {
    platform: 'linux',
    isPidAlive: () => true,
    processKill: () => { const e = new Error('no such process'); e.code = 'ESRCH'; throw e },
  })
  assert.equal(result3.ok, true)
  assert.equal(result3.stillAlive, false)
})

test('launchTarget: spawn options, env merge, stdio fds and pid result', async (t) => {
  const dir = tmpDir(t)
  const outFile = path.join(dir, 'host-out.log')
  const errFile = path.join(dir, 'host-err.log')
  const calls = []
  const spawn = (command, args, options) => {
    calls.push({ command, args, options })
    return { pid: 5555, unref() {} }
  }
  const target = {
    command: 'C:/app/node.exe',
    args: ['-e', 'console.log(1)'],
    cwd: dir,
    env: { TARGET_ONLY: 'yes', TEST_BASE: 'target-wins' },
  }
  const launched = await launchTarget(target, {
    outFile,
    errFile,
    env: { TEST_BASE: 'base' },
    spawn,
  })
  assert.deepEqual(launched, { pid: 5555 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'C:/app/node.exe')
  assert.deepEqual(calls[0].args, ['-e', 'console.log(1)'])
  const opts = calls[0].options
  assert.equal(opts.cwd, dir)
  assert.equal(opts.windowsHide, true)
  assert.equal(opts.stdio[0], 'ignore')
  assert.equal(typeof opts.stdio[1], 'number')
  assert.equal(typeof opts.stdio[2], 'number')
  assert.equal(opts.env.TEST_BASE, 'target-wins')
  assert.equal(opts.env.TARGET_ONLY, 'yes')
  const inheritedPathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path')
  assert.ok(inheritedPathKey, 'process.env exposes a PATH-like key')
  assert.equal(opts.env[inheritedPathKey], process.env[inheritedPathKey])
  assert.equal(fs.existsSync(outFile), true)
  assert.equal(fs.existsSync(errFile), true)
})

test('launchTarget: target.unsetEnv deletes merged keys (e.g. ELECTRON_RUN_AS_NODE) without breaking env merge', async () => {
  const calls = []
  const spawn = (command, args, options) => {
    calls.push({ command, args, options })
    return { pid: 5556 }
  }
  const target = {
    command: 'C:/app/DeepSeek Harness.exe',
    args: [],
    env: { ELECTRON_RUN_AS_NODE: '1', KEEP_ME: 'yes' },
    unsetEnv: ['ELECTRON_RUN_AS_NODE'],
  }
  const launched = await launchTarget(target, { env: { BASE_ONLY: 'base' }, spawn })
  assert.deepEqual(launched, { pid: 5556 })
  const receivedEnv = calls[0].options.env
  assert.equal(Object.prototype.hasOwnProperty.call(receivedEnv, 'ELECTRON_RUN_AS_NODE'), false)
  assert.equal(receivedEnv.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(receivedEnv.KEEP_ME, 'yes')
  assert.equal(receivedEnv.BASE_ONLY, 'base')
  const inheritedPathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path')
  assert.ok(inheritedPathKey, 'process.env exposes a PATH-like key')
  assert.equal(receivedEnv[inheritedPathKey], process.env[inheritedPathKey])
  // without unsetEnv the same key is still passed through (merge behavior unchanged)
  const keepCalls = []
  await launchTarget({ ...target, unsetEnv: undefined }, {
    env: { BASE_ONLY: 'base' },
    spawn: (command, args, options) => { keepCalls.push({ command, args, options }); return { pid: 5557 } },
  })
  assert.equal(keepCalls[0].options.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(keepCalls[0].options.env.KEEP_ME, 'yes')
  assert.equal(keepCalls[0].options.env.BASE_ONLY, 'base')
})

test('launchTarget: rejects missing target, sync spawn throw and async spawn error', async () => {
  await assert.rejects(() => launchTarget({ args: [] }), /NO_TARGET/)
  await assert.rejects(
    () => launchTarget({ command: 'x', args: 'not-array' }),
    /INVALID_TARGET/,
  )
  await assert.rejects(
    () => launchTarget({ command: 'x', args: [] }, { spawn: () => { throw new Error('boom') } }),
    /LAUNCH_FAILED/,
  )
  await assert.rejects(
    () => launchTarget({ command: 'x', args: [] }, {
      spawn: () => {
        const child = new EventEmitter()
        child.pid = undefined
        queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })))
        return child
      },
    }),
    /LAUNCH_FAILED/,
  )
})

test('waitForNewHeartbeat: rejects old boot, future timestamp and dead hostPid', async (t) => {
  const dir = tmpDir(t)
  const paths = createPaths(dir)
  const writeHb = (value) => fs.writeFileSync(paths.heartbeat, JSON.stringify(value), 'utf8')

  writeHb({ bootId: 'old-boot', hostPid: process.pid, updatedAt: 1000, activeCount: 0 })
  assert.equal(
    await waitForNewHeartbeat({ paths, oldBootId: 'old-boot', launchStartedAt: 1000, timeoutMs: 0 }),
    null,
    'old bootId must not be ready',
  )

  writeHb({ bootId: 'new-boot', hostPid: process.pid, updatedAt: 1000, activeCount: 0 })
  assert.equal(
    await waitForNewHeartbeat({ paths, oldBootId: 'old-boot', launchStartedAt: 1500, timeoutMs: 0 }),
    null,
    'updatedAt before launchStartedAt must not be ready',
  )

  writeHb({ bootId: 'new-boot', hostPid: 123, updatedAt: 2000, activeCount: 0 })
  assert.equal(
    await waitForNewHeartbeat({
      paths,
      oldBootId: 'old-boot',
      launchStartedAt: 1500,
      timeoutMs: 0,
      deps: { isPidAlive: () => false },
    }),
    null,
    'dead hostPid must not be ready',
  )

  const fresh = { bootId: 'new-boot', hostPid: process.pid, updatedAt: 2000, activeCount: 0 }
  writeHb(fresh)
  const ready = await waitForNewHeartbeat({ paths, oldBootId: 'old-boot', launchStartedAt: 1500, timeoutMs: 0 })
  assert.deepEqual(ready, fresh)

  assert.equal(isReadyHeartbeat(fresh, { oldBootId: 'old-boot', launchStartedAt: 1500 }), true)
  assert.equal(isReadyHeartbeat({ ...fresh, bootId: '' }, { oldBootId: 'old-boot', launchStartedAt: 1500 }), false)
})

test('waitForNewHeartbeat: polls until a new heartbeat appears in the file', async (t) => {
  const dir = tmpDir(t)
  const paths = createPaths(dir)
  fs.writeFileSync(paths.heartbeat, JSON.stringify({ bootId: 'old', hostPid: process.pid, updatedAt: 0 }), 'utf8')
  let fakeNow = 0
  let sleeps = 0
  const newHb = { bootId: 'new', hostPid: process.pid, updatedAt: 20, activeCount: 0 }
  const sleep = async (ms) => {
    sleeps++
    fakeNow += ms
    if (sleeps === 2) fs.writeFileSync(paths.heartbeat, JSON.stringify(newHb), 'utf8')
  }
  const result = await waitForNewHeartbeat({
    paths,
    oldBootId: 'old',
    launchStartedAt: 0,
    timeoutMs: 100,
    pollMs: 10,
    deps: { now: () => fakeNow, sleep, isPidAlive: () => true },
  })
  assert.deepEqual(result, newHb)
  assert.equal(sleeps, 2)
})

test('verifyProcessIdentity win32: parses tasklist CSV, compares image case-insensitively, handles mismatch/not-found', () => {
  const calls = []
  const spawnSyncImpl = (command, args, options) => {
    calls.push({ command, args, options })
    return { status: 0, stdout: '"DeepSeek Harness.exe","4321","Console","1","123,456 K"\r\n', stderr: '' }
  }
  const ok = verifyProcessIdentity(4321, {
    expectedImage: 'C:/Program Files/DeepSeek Harness/DeepSeek Harness.exe',
    platform: 'win32',
    spawnSyncImpl,
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.image, 'DeepSeek Harness.exe')
  assert.equal(ok.error, null)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'tasklist.exe')
  assert.deepEqual(calls[0].args, ['/FI', 'PID eq 4321', '/FO', 'CSV', '/NH'])
  assert.equal(calls[0].options.windowsHide, true)
  assert.equal(calls[0].options.encoding, 'utf8')

  // case-insensitive match
  const ci = verifyProcessIdentity(4321, {
    expectedImage: 'deepseek harness.EXE',
    platform: 'win32',
    spawnSyncImpl,
  })
  assert.equal(ci.ok, true)

  // image mismatch
  const mismatch = verifyProcessIdentity(4321, {
    expectedImage: 'DeepSeek Harness.exe',
    platform: 'win32',
    spawnSyncImpl: () => ({ status: 0, stdout: '"notepad.exe","4321","Console","1","10 K"\r\n', stderr: '' }),
  })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.image, 'notepad.exe')
  assert.match(String(mismatch.error), /IMAGE_MISMATCH/)

  // pid not found (INFO line or empty output)
  const notFound = verifyProcessIdentity(4321, {
    expectedImage: 'DeepSeek Harness.exe',
    platform: 'win32',
    spawnSyncImpl: () => ({ status: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\r\n', stderr: '' }),
  })
  assert.equal(notFound.ok, false)
  assert.equal(notFound.image, null)
  assert.equal(notFound.error, 'PROCESS_NOT_FOUND')

  const empty = verifyProcessIdentity(4321, {
    expectedImage: 'DeepSeek Harness.exe',
    platform: 'win32',
    spawnSyncImpl: () => ({ status: 0, stdout: '', stderr: '' }),
  })
  assert.equal(empty.ok, false)
  assert.equal(empty.error, 'PROCESS_NOT_FOUND')

  // spawn error
  const failed = verifyProcessIdentity(4321, {
    expectedImage: 'DeepSeek Harness.exe',
    platform: 'win32',
    spawnSyncImpl: () => ({ status: null, stdout: '', stderr: '', error: new Error('ENOENT') }),
  })
  assert.equal(failed.ok, false)
  assert.match(String(failed.error), /TASKLIST_FAILED/)
})

test('verifyProcessIdentity posix: uses ps -p <pid> -o comm= and compares basename', () => {
  const calls = []
  const spawnSyncImpl = (command, args, options) => {
    calls.push({ command, args, options })
    return { status: 0, stdout: '/usr/bin/node\n', stderr: '' }
  }
  const ok = verifyProcessIdentity(4321, { expectedImage: 'node', platform: 'linux', spawnSyncImpl })
  assert.equal(ok.ok, true)
  assert.equal(ok.image, 'node')
  assert.equal(ok.error, null)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'ps')
  assert.deepEqual(calls[0].args, ['-p', '4321', '-o', 'comm='])

  const mismatch = verifyProcessIdentity(4321, {
    expectedImage: 'python3',
    platform: 'linux',
    spawnSyncImpl,
  })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.image, 'node')
  assert.match(String(mismatch.error), /IMAGE_MISMATCH/)

  const notFound = verifyProcessIdentity(4321, {
    expectedImage: 'node',
    platform: 'linux',
    spawnSyncImpl: () => ({ status: 1, stdout: '', stderr: '' }),
  })
  assert.equal(notFound.ok, false)
  assert.equal(notFound.error, 'PROCESS_NOT_FOUND')
})


test('focusProcessWindow: AppActivate(pid) result reported; unsupported platform skipped', () => {
  let captured = null
  const ok = focusProcessWindow(4321, {
    platform: 'win32',
    spawnSyncImpl: (cmd, args, opts) => {
      captured = { cmd, args, opts }
      return { status: 0, stdout: 'FOCUSED\r\n', stderr: '' }
    },
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.pid, 4321)
  assert.equal(captured.cmd, 'powershell.exe')
  assert.ok(captured.args.join(' ').includes('AppActivate(4321)'))
  assert.equal(captured.opts.windowsHide, true)

  const notFocused = focusProcessWindow(4321, {
    platform: 'win32',
    spawnSyncImpl: () => ({ status: 0, stdout: 'NOT_FOCUSED', stderr: '' }),
  })
  assert.equal(notFocused.ok, false)
  assert.match(notFocused.error, /NOT_FOCUSED/)

  const skipped = focusProcessWindow(4321, { platform: 'linux' })
  assert.equal(skipped.ok, false)
  assert.equal(skipped.skipped, true)

  const invalid = focusProcessWindow(0, { platform: 'win32' })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error, 'INVALID_PID')
})

test('captureWindowGeometry parses placement JSON, drops title, validates rects and platform', () => {
  const payload = {
    ok: true, schema: 'dsh-auto-restart.window.v1', pid: 4321, hwnd: '0x123', title: 'DeepSeek Harness',
    rect: { left: -7, top: -7, right: 2759, bottom: 1129 },
    normalRect: { left: 728, top: 150, right: 2023, bottom: 979 },
    showCmd: 3, maximized: true, minimized: false, capturedAt: '2026-12-22T12:00:00.000Z',
  }
  let captured = null
  const ok = captureWindowGeometry(4321, {
    platform: 'win32',
    spawnSyncImpl: (cmd, args, opts) => {
      captured = { cmd, args, opts }
      return { status: 0, stdout: JSON.stringify(payload) + '\r\n', stderr: '' }
    },
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.showCmd, 3)
  assert.equal(ok.maximized, true)
  assert.equal(ok.minimized, false)
  assert.equal(ok.normalRect.left, 728)
  assert.equal(ok.title, undefined, 'no window title persisted in the snapshot')
  assert.equal(captured.cmd, 'powershell.exe')
  assert.ok(captured.args.includes('-File'))
  assert.ok(captured.args.join(' ').includes('-Mode capture -ProcessId 4321'))
  assert.equal(captured.opts.windowsHide, true)

  const badRect = captureWindowGeometry(4321, {
    platform: 'win32',
    spawnSyncImpl: () => ({ status: 0, stdout: JSON.stringify({ ...payload, normalRect: { left: 0, top: 0, right: 0, bottom: 0 } }), stderr: '' }),
  })
  assert.equal(badRect.ok, false)
  assert.equal(badRect.error, 'INVALID_WINDOW_RECT')
  const notFound = captureWindowGeometry(4321, {
    platform: 'win32',
    spawnSyncImpl: () => ({ status: 0, stdout: '{"ok":false,"error":"WINDOW_NOT_FOUND"}', stderr: '' }),
  })
  assert.equal(notFound.ok, false)
  assert.equal(notFound.error, 'WINDOW_NOT_FOUND')
  const skipped = captureWindowGeometry(4321, { platform: 'linux' })
  assert.equal(skipped.skipped, true)
  assert.equal(captureWindowGeometry(0, { platform: 'win32' }).error, 'INVALID_PID')
})

test('restoreWindowGeometry waits with launchPid/hostPid and sends a validated snapshot', () => {
  let captured = null
  const snapshot = {
    ok: true, normalRect: { left: 728, top: 150, right: 2023, bottom: 979 }, showCmd: 3,
    maximized: true, minimized: false, title: 'must-not-be-sent', hwnd: '0x1',
  }
  const result = restoreWindowGeometry(snapshot, {
    platform: 'win32', launchPid: 4321, hostPid: 5555, timeoutMs: 7000, pollMs: 120,
    spawnSyncImpl: (cmd, args, opts) => {
      captured = { cmd, args, opts }
      return { status: 0, stdout: '{"ok":true,"focusOk":true,"placementOk":true,"method":"SetForegroundWindow","pid":4321,"attempts":3,"waitedMs":250}', stderr: '' }
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.method, 'SetForegroundWindow')
  assert.ok(captured.args.join(' ').includes('-Mode restore -ProcessIds 4321'))
  assert.equal(captured.args.join(' ').includes('4321,5555'), false, 'hostPid is not an automatic restore fallback')
  assert.ok(captured.args.join(' ').includes('-TimeoutMs 7000'))
  assert.ok(captured.args.join(' ').includes('-PollMs 120'))
  const i = captured.args.indexOf('-SnapshotBase64')
  const sent = JSON.parse(Buffer.from(captured.args[i + 1], 'base64').toString('utf8'))
  assert.equal(sent.normalRect.left, 728)
  assert.equal(sent.showCmd, 3)
  assert.equal(sent.maximized, true)
  assert.equal(sent.schema, 'dsh-auto-restart.window.v1')
  assert.equal(sent.title, undefined)

  const focusOnly = restoreWindowGeometry(null, {
    platform: 'win32', launchPid: 4321,
    spawnSyncImpl: (cmd, args) => {
      captured = { args }
      return { status: 0, stdout: '{"ok":true,"focusOk":true,"placementAttempted":false,"method":"SwitchToThisWindow"}', stderr: '' }
    },
  })
  assert.equal(focusOnly.ok, true)
  const j = captured.args.indexOf('-SnapshotBase64')
  assert.equal(captured.args[j + 1], '')
  const invalid = restoreWindowGeometry(snapshot, {
    platform: 'win32', launchPid: null, hostPid: null,
    spawnSyncImpl: () => { throw new Error('should not be called') },
  })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error, 'INVALID_PID')
  assert.equal(restoreWindowGeometry(snapshot, { platform: 'linux' }).skipped, true)
})
