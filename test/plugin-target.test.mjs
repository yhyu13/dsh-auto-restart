import test from 'node:test'
import assert from 'node:assert/strict'
import { deriveTargetFromProcess } from '../src/plugin/target.mjs'

test('deriveTargetFromProcess: desktop host branch', () => {
  const proc = {
    execPath: 'C:/Apps/DeepSeek Harness.exe',
    argv: [
      'C:/Apps/DeepSeek Harness.exe',
      '--expose-internals',
      'C:/prog/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js',
      '--profile',
      'desktop',
    ],
    execArgv: ['--expose-internals'],
    env: { ELECTRON_RUN_AS_NODE: '1', FOO: 'bar' },
    ppid: 4321,
    pid: 8765,
    cwd: () => 'C:/work',
  }
  const derived = deriveTargetFromProcess(proc)
  assert.equal(derived.kind, 'desktop')
  assert.equal(derived.command, proc.execPath)
  assert.deepEqual(derived.args, [])
  assert.equal(derived.cwd, 'C:/work')
  assert.equal(derived.killPid, 4321)
  assert.equal(Object.prototype.hasOwnProperty.call(derived.env, 'ELECTRON_RUN_AS_NODE'), false)
  assert.equal(derived.target.kind, 'desktop')
  assert.deepEqual(derived.target.unsetEnv, ['ELECTRON_RUN_AS_NODE'])
  assert.equal(derived.target.unsetEnv.includes('ELECTRON_RUN_AS_NODE'), true)
  assert.equal(derived.env.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(derived.target.env.ELECTRON_RUN_AS_NODE, undefined)
  assert.deepEqual(derived.target, {
    command: proc.execPath,
    args: [],
    cwd: 'C:/work',
    env: {},
    unsetEnv: ['ELECTRON_RUN_AS_NODE'],
    kind: 'desktop',
  })
})

test('deriveTargetFromProcess: desktop host with backslash path still detected', () => {
  const proc = {
    execPath: 'C:/Apps/DeepSeek Harness.exe',
    argv: [
      'C:/Apps/DeepSeek Harness.exe',
      'C:\\prog\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js',
    ],
    execArgv: [],
    env: {},
    ppid: 1234,
    pid: 5678,
  }
  const derived = deriveTargetFromProcess(proc)
  assert.equal(derived.kind, 'desktop')
  assert.equal(derived.killPid, 1234)
})

test('deriveTargetFromProcess: cli branch keeps execArgv + argv tail and sets ELECTRON_RUN_AS_NODE', () => {
  const argv = [
    'C:/Apps/DeepSeek Harness.exe',
    '--expose-internals',
    'C:/prog/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js',
    'web',
    '--port',
    '0',
  ]
  const proc = {
    execPath: 'C:/Apps/DeepSeek Harness.exe',
    argv,
    execArgv: ['--expose-internals'],
    env: {},
    ppid: 999,
    pid: 222,
    cwd: () => 'C:/repo',
  }
  const derived = deriveTargetFromProcess(proc)
  assert.equal(derived.kind, 'cli')
  assert.equal(derived.command, proc.execPath)
  assert.deepEqual(derived.args, ['--expose-internals', ...argv.slice(1)])
  assert.equal(derived.cwd, 'C:/repo')
  assert.equal(derived.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(derived.killPid, 222)
  assert.equal(derived.target.kind, 'cli')
  assert.deepEqual(derived.target.env, { ELECTRON_RUN_AS_NODE: '1' })
  assert.equal(derived.target.unsetEnv === undefined || derived.target.unsetEnv.length === 0, true)
})

test('deriveTargetFromProcess: argv containing index.js plus cli.js is treated as cli', () => {
  const proc = {
    execPath: 'C:/Apps/node.exe',
    argv: [
      'C:/Apps/node.exe',
      'C:/x/dsh-desktop-host/lib/index.js',
      'C:/x/dsh-desktop-host/lib/cli.js',
      'headless',
    ],
    execArgv: [],
    env: {},
    ppid: 10,
    pid: 20,
  }
  const derived = deriveTargetFromProcess(proc)
  assert.equal(derived.kind, 'cli')
  assert.equal(derived.killPid, 20)
})