import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPaths } from '../src/shared/paths.mjs'
import { readJson, writeJsonAtomic } from '../src/shared/fs-store.mjs'
import { loadRegistry } from '../src/plugin/registry.mjs'
import { resumePendingOnBoot } from '../src/plugin/resume.mjs'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ar-resume-'))
}

function entry(over = {}) {
  return {
    id: 'res-1',
    requestId: 'req-1',
    sessionId: 'session-a',
    continuePrompt: 'Continue phase 2 please',
    cwd: null,
    createdAt: 1,
    createdBy: 'session-a',
    status: 'pending',
    attempts: 0,
    resumedAt: null,
    hostPid: null,
    bootId: null,
    error: null,
    ...over,
  }
}

function writeState(home, { request, entries }) {
  const paths = createPaths(home)
  if (request !== undefined) {
    if (request === null) fs.rmSync(paths.request, { force: true })
    else writeJsonAtomic(paths.request, request)
  }
  if (entries !== undefined) writeJsonAtomic(paths.registry, { version: 1, entries })
  return paths
}

const requestOk = { version: 1, id: 'req-1', status: 'completed' }

test('resume main path: sessionController.prompt receives contract args and entry becomes resumed', async () => {
  const home = tempHome()
  try {
    const paths = writeState(home, {
      request: { version: 1, id: 'req-1', status: 'restarting' },
      entries: [
        entry(),
        entry({ id: 'res-2', requestId: 'req-other', sessionId: 'session-b', continuePrompt: 'other' }),
        entry({ id: 'res-3', requestId: null, sessionId: 'session-c', continuePrompt: 'unbound' }),
        entry({ id: 'res-4', requestId: 'req-1', sessionId: 'session-d', continuePrompt: 'done', status: 'resumed', attempts: 1 }),
      ],
    })
    const calls = []
    const sessionController = {
      async prompt(...args) {
        calls.push(args)
        return { accepted: true }
      },
    }
    const ctx = { sessionController, agents: { list: () => [], get: () => null } }
    const logs = []
    const result = await resumePendingOnBoot({
      ctx,
      homeDir: home,
      paths,
      bootId: 'boot-1',
      hostPid: 4242,
      log: (event, fields) => logs.push({ event, ...fields }),
      sleepFn: async () => {},
      now: () => 1000,
      waitMs: 100,
      pollMs: 5,
    })
    assert.equal(result.ok, true)
    assert.equal(result.requestId, 'req-1')
    assert.equal(result.claimed, 1)
    assert.equal(result.resumed, 1)
    assert.equal(result.failed, 0)
    assert.deepEqual(result.results.map((r) => r.status), ['resumed'])
    assert.equal(calls.length, 1)
    const [promptRequest, signal] = calls[0]
    assert.match(promptRequest.requestId, /^[0-9a-f-]{36}$/)
    assert.equal(promptRequest.sessionId, 'session-a')
    assert.equal(promptRequest.mode, 'queue')
    assert.deepEqual(promptRequest.content, [{ type: 'text', text: 'Continue phase 2 please' }])
    assert.equal(typeof signal?.aborted, 'boolean')
    assert.equal(typeof signal?.addEventListener, 'function')

    const reg = loadRegistry(home)
    const byId = Object.fromEntries(reg.entries.map((e) => [e.id, e]))
    assert.equal(byId['res-1'].status, 'resumed')
    assert.equal(byId['res-1'].attempts, 1)
    assert.equal(byId['res-1'].bootId, 'boot-1')
    assert.equal(byId['res-1'].hostPid, 4242)
    assert.equal(typeof byId['res-1'].resumedAt, 'number')
    assert.equal(byId['res-1'].error, null)
    assert.equal(byId['res-2'].status, 'pending')
    assert.equal(byId['res-3'].status, 'pending')
    assert.equal(byId['res-4'].status, 'resumed')
    assert.equal(byId['res-4'].attempts, 1)

    assert.equal(logs.filter((e) => e.event === 'resume.claimed').length, 1)
    const delivered = logs.filter((e) => e.event === 'resume.delivered')
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].entryId, 'res-1')
    assert.equal(delivered[0].sessionId, 'session-a')
    assert.equal(delivered[0].status, 'resumed')
    assert.equal(delivered[0].hostPid, 4242)
    const serialized = JSON.stringify(logs)
    assert.equal(serialized.includes('Continue phase 2 please'), false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('resume failures: retries once then failed with attempts 2; success on retry resumes with attempts 2', async () => {
  const home = tempHome()
  try {
    // always fails
    let paths = writeState(home, { request: requestOk, entries: [entry()] })
    let calls = 0
    const failingSc = {
      async prompt() {
        calls += 1
        throw new Error('boom')
      },
    }
    const logs = []
    let result = await resumePendingOnBoot({
      ctx: { sessionController: failingSc, agents: { list: () => [] } },
      homeDir: home,
      paths,
      bootId: 'boot-f',
      hostPid: 111,
      log: (event, fields) => logs.push({ event, ...fields }),
      sleepFn: async () => {},
      now: () => 1000,
    })
    assert.equal(result.claimed, 1)
    assert.equal(result.failed, 1)
    assert.equal(result.resumed, 0)
    assert.equal(calls, 2)
    assert.equal(result.results[0].status, 'failed')
    assert.equal(result.results[0].attempts, 2)
    assert.match(result.results[0].error, /boom/)
    let reg = loadRegistry(home)
    assert.equal(reg.entries[0].status, 'failed')
    assert.equal(reg.entries[0].attempts, 2)
    assert.match(reg.entries[0].error, /boom/)
    assert.equal(reg.entries[0].hostPid, 111)
    assert.equal(reg.entries[0].bootId, 'boot-f')
    assert.equal(logs.filter((e) => e.event === 'resume.claimed').length, 1)
    assert.equal(logs.filter((e) => e.event === 'resume.failed').length, 1)
    assert.equal(logs.filter((e) => e.event === 'resume.delivered').length, 0)

    // fails once then succeeds
    paths = writeState(home, { request: requestOk, entries: [entry({ id: 'res-retry', sessionId: 'session-r' })] })
    let calls2 = 0
    const flakySc = {
      async prompt() {
        calls2 += 1
        if (calls2 === 1) throw new Error('first attempt fails')
        return { accepted: true }
      },
    }
    result = await resumePendingOnBoot({
      ctx: { sessionController: flakySc, agents: { list: () => [] } },
      homeDir: home,
      paths,
      bootId: 'boot-ok',
      hostPid: 222,
      sleepFn: async () => {},
      now: () => 1000,
    })
    assert.equal(calls2, 2)
    assert.equal(result.resumed, 1)
    assert.equal(result.results[0].attempts, 2)
    reg = loadRegistry(home)
    assert.equal(reg.entries[0].status, 'resumed')
    assert.equal(reg.entries[0].attempts, 2)
    assert.equal(reg.entries[0].hostPid, 222)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('resume skips when no active request or no matching pending entries', async () => {
  const home = tempHome()
  try {
    let promptCalls = 0
    const sc = { async prompt() { promptCalls += 1; return { accepted: true } } }
    const ctx = { sessionController: sc, agents: { list: () => [] } }
    let paths = writeState(home, { request: null, entries: [entry()] })
    let result = await resumePendingOnBoot({ ctx, homeDir: home, paths, bootId: 'b', hostPid: 1, sleepFn: async () => {}, now: () => 0 })
    assert.deepEqual(result, { skipped: true, reason: 'no-active-restart-request', requestId: null })

    for (const status of ['pending', 'failed', 'cancelled', 'superseded']) {
      paths = writeState(home, { request: { id: 'req-1', status }, entries: [entry()] })
      result = await resumePendingOnBoot({ ctx, homeDir: home, paths, bootId: 'b', hostPid: 1, sleepFn: async () => {}, now: () => 0 })
      assert.equal(result.skipped, true)
      assert.equal(result.reason, 'no-active-restart-request')
    }

    // active request but no matching pending entries -> immediate skip without waiting
    let sleeps = 0
    paths = writeState(home, {
      request: requestOk,
      entries: [
        entry({ id: 'res-x', requestId: 'other', status: 'pending' }),
        entry({ id: 'res-y', requestId: 'req-1', status: 'resumed' }),
        entry({ id: 'res-z', requestId: null, status: 'pending' }),
      ],
    })
    result = await resumePendingOnBoot({
      ctx: { agents: { list: () => [] } }, homeDir: home, paths, bootId: 'b', hostPid: 1,
      sleepFn: async () => { sleeps += 1 }, now: () => 0, waitMs: 99999,
    })
    assert.deepEqual(result, { skipped: true, reason: 'no-pending-entries', requestId: 'req-1' })
    assert.equal(sleeps, 0)
    assert.equal(promptCalls, 0)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('resume idempotency: resuming with same hostPid is not redelivered, different hostPid is reclaimed', async () => {
  const home = tempHome()
  try {
    let promptCalls = 0
    const sc = { async prompt() { promptCalls += 1; return { accepted: true } } }
    const ctx = { sessionController: sc, agents: { list: () => [] } }
    let paths = writeState(home, {
      request: requestOk,
      entries: [entry({ status: 'resuming', hostPid: 555, bootId: 'old-boot', attempts: 1 })],
    })
    let result = await resumePendingOnBoot({ ctx, homeDir: home, paths, bootId: 'boot-new', hostPid: 555, sleepFn: async () => {}, now: () => 0 })
    assert.equal(result.skipped, true)
    assert.equal(promptCalls, 0)
    let reg = loadRegistry(home)
    assert.equal(reg.entries[0].status, 'resuming')
    assert.equal(reg.entries[0].attempts, 1)
    assert.equal(reg.entries[0].hostPid, 555)

    // different hostPid (new boot) can reclaim and redeliver
    paths = writeState(home, {
      request: requestOk,
      entries: [entry({ status: 'resuming', hostPid: 555, bootId: 'old-boot', attempts: 1 })],
    })
    result = await resumePendingOnBoot({ ctx, homeDir: home, paths, bootId: 'boot-new', hostPid: 777, sleepFn: async () => {}, now: () => 0 })
    assert.equal(result.claimed, 1)
    assert.equal(result.resumed, 1)
    assert.equal(promptCalls, 1)
    reg = loadRegistry(home)
    assert.equal(reg.entries[0].status, 'resumed')
    assert.equal(reg.entries[0].attempts, 2)
    assert.equal(reg.entries[0].hostPid, 777)
    assert.equal(reg.entries[0].bootId, 'boot-new')

    // repeated boot after resume does not resend
    result = await resumePendingOnBoot({ ctx, homeDir: home, paths, bootId: 'boot-next', hostPid: 888, sleepFn: async () => {}, now: () => 0 })
    assert.equal(result.skipped, true)
    assert.equal(promptCalls, 1)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('resume waits until sessionController/agents service appears, then delivers', async () => {
  const home = tempHome()
  try {
    const paths = writeState(home, { request: requestOk, entries: [entry()] })
    let clock = 0
    const state = { ready: false }
    let promptCalls = 0
    const sc = { async prompt() { promptCalls += 1; return { accepted: true } } }
    const ctx = {
      get(name) {
        if (name === 'sessionController') return state.ready ? sc : undefined
        return undefined
      },
    }
    const sleeps = []
    const result = await resumePendingOnBoot({
      ctx,
      homeDir: home,
      paths,
      bootId: 'boot-wait',
      hostPid: 333,
      sleepFn: async (ms) => {
        sleeps.push(ms)
        clock += ms
        if (clock >= 1000) state.ready = true
      },
      now: () => clock,
      waitMs: 5000,
      pollMs: 500,
    })
    assert.equal(result.resumed, 1)
    assert.equal(promptCalls, 1)
    assert.equal(sleeps.length, 2)
    assert.deepEqual(sleeps, [500, 500])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('resume waits for sessionController even when agents is ready first (Desktop boot order)', async () => {
  const home = tempHome()
  try {
    const paths = writeState(home, { request: requestOk, entries: [entry()] })
    let clock = 0
    const state = { sessionControllerReady: false }
    let promptCalls = 0
    let agentCalls = 0
    const sc = { async prompt() { promptCalls += 1; return { accepted: true } } }
    const agent = { followup: async () => { agentCalls += 1 } }
    const ctx = {
      get(name) {
        if (name === 'sessionController') return state.sessionControllerReady ? sc : undefined
        if (name === 'agents') return { get: () => agent, list: () => [], resume: async () => { agentCalls += 1; return { agent } } }
        return undefined
      },
    }
    const sleeps = []
    const result = await resumePendingOnBoot({
      ctx,
      homeDir: home,
      paths,
      bootId: 'boot-order',
      hostPid: 444,
      createUserMessage: (input) => input,
      sleepFn: async (ms) => {
        sleeps.push(ms)
        clock += ms
        if (clock >= 1000) state.sessionControllerReady = true
      },
      now: () => clock,
      waitMs: 5000,
      pollMs: 500,
    })
    assert.equal(result.resumed, 1)
    assert.equal(result.results[0].method, 'sessionController')
    assert.equal(promptCalls, 1)
    assert.equal(agentCalls, 0)
    assert.deepEqual(sleeps, [500, 500])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('resume waits then gives up when no service ever appears (entries stay pending)', async () => {
  const home = tempHome()
  try {
    const paths = writeState(home, { request: requestOk, entries: [entry()] })
    let clock = 0
    const result = await resumePendingOnBoot({
      ctx: {},
      homeDir: home,
      paths,
      bootId: 'boot-timeout',
      hostPid: 333,
      sleepFn: async (ms) => { clock += ms },
      now: () => clock,
      waitMs: 100,
      pollMs: 30,
    })
    assert.equal(result.skipped, true)
    assert.equal(result.reason, 'services-unavailable')
    const reg = loadRegistry(home)
    assert.equal(reg.entries[0].status, 'pending')
    assert.equal(reg.entries[0].attempts, 0)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('resume fallback: agents.get + agent.followup(createUserMessage(...))', async () => {
  const home = tempHome()
  try {
    const paths = writeState(home, { request: requestOk, entries: [entry({ continuePrompt: 'Fallback prompt' })] })
    const followups = []
    const agent = { followup: async (message) => { followups.push(message) } }
    const ctx = { agents: { get: (id) => (id === 'session-a' ? agent : null), list: () => [] } }
    const result = await resumePendingOnBoot({
      ctx,
      homeDir: home,
      paths,
      bootId: 'boot-fb',
      hostPid: 444,
      createUserMessage: (input) => input,
      sleepFn: async () => {},
      now: () => 0,
    })
    assert.equal(result.resumed, 1)
    assert.equal(result.results[0].method, 'agents.followup')
    assert.equal(followups.length, 1)
    assert.deepEqual(followups[0], {
      content: [{ type: 'text', text: 'Fallback prompt' }],
      source: { kind: 'user' },
    })
    const reg = loadRegistry(home)
    assert.equal(reg.entries[0].status, 'resumed')
    assert.equal(reg.entries[0].attempts, 1)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('resume fallback: agents.resume with agentOptions + preset mount setup', async () => {
  const home = tempHome()
  try {
    const paths = writeState(home, { request: requestOk, entries: [entry({ continuePrompt: 'Resume cold session' })] })
    const followups = []
    const resumeCalls = []
    const mounted = []
    const resolveArgs = []
    const selection = { provider: 'prov-x', model: 'model-y', reasoningEffort: 'high' }
    let resumeOptions = null
    const ctx = {
      agents: {
        get: () => undefined,
        list: () => [],
        async resume(options) {
          resumeOptions = options
          resumeCalls.push(options)
          return { agent: { followup: async (message) => { followups.push(message) } } }
        },
      },
      agentDefaultModel: { currentSelection: () => selection },
      agentPresets: {
        async resolve(presetId) {
          resolveArgs.push(presetId)
          return { id: 'resolved-preset' }
        },
        async mount(agentCtx, presetId) {
          mounted.push([agentCtx, presetId])
        },
      },
    }
    const result = await resumePendingOnBoot({
      ctx,
      homeDir: home,
      paths,
      bootId: 'boot-resume',
      hostPid: 555,
      createUserMessage: (input) => input,
      sleepFn: async () => {},
      now: () => 0,
    })
    assert.equal(result.resumed, 1)
    assert.equal(result.results[0].method, 'agents.followup')
    assert.equal(resumeCalls.length, 1)
    assert.equal(resumeOptions.resumeSessionId, 'session-a')
    assert.deepEqual(resumeOptions.agentOptions, selection)
    assert.equal(typeof resumeOptions.setup, 'function')
    assert.deepEqual(resolveArgs, [undefined])
    await resumeOptions.setup('agent-ctx')
    assert.deepEqual(mounted, [['agent-ctx', 'resolved-preset']])
    assert.equal(followups.length, 1)
    assert.deepEqual(followups[0].content, [{ type: 'text', text: 'Resume cold session' }])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('resume fallback works without host @deepseek-ai/dsh-llm package (local createUserMessage)', async () => {
  const home = tempHome()
  try {
    const paths = writeState(home, { request: requestOk, entries: [entry({ continuePrompt: 'Local fallback prompt' })] })
    const followups = []
    const agent = { followup: async (message) => { followups.push(message) } }
    const ctx = { agents: { get: (id) => (id === 'session-a' ? agent : null), list: () => [] } }
    const result = await resumePendingOnBoot({
      ctx,
      homeDir: home,
      paths,
      bootId: 'boot-local-fb',
      hostPid: 445,
      sleepFn: async () => {},
      now: () => 0,
    })
    assert.equal(result.resumed, 1)
    assert.equal(result.results[0].method, 'agents.followup')
    assert.equal(followups.length, 1)
    assert.equal(followups[0].role, 'user')
    assert.equal(typeof followups[0].id, 'string')
    assert.deepEqual(followups[0].content, [{ type: 'text', text: 'Local fallback prompt' }])
    assert.deepEqual(followups[0].source, { kind: 'user' })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('resume fallback import failure marks entry failed after retry', async () => {
  const home = tempHome()
  try {
    const paths = writeState(home, { request: requestOk, entries: [entry()] })
    const ctx = {
      agents: {
        get: () => ({ followup: async () => {} }),
        list: () => [],
      },
    }
    const result = await resumePendingOnBoot({
      ctx,
      homeDir: home,
      paths,
      bootId: 'boot-imp',
      hostPid: 666,
      loadCreateUserMessage: async () => { throw new Error('module not found') },
      sleepFn: async () => {},
      now: () => 0,
    })
    assert.equal(result.failed, 1)
    assert.equal(result.results[0].attempts, 2)
    assert.match(result.results[0].error, /module not found/)
    const reg = loadRegistry(home)
    assert.equal(reg.entries[0].status, 'failed')
    assert.equal(reg.entries[0].attempts, 2)
    assert.equal(reg.entries[0].hostPid, 666)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
