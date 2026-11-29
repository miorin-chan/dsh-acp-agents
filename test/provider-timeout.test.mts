import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import { SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { createFakeAcp, type FakeAgentOptions } from '../fixtures/fake-agent.mts'
import { apply } from '../index.js'

const timeoutMessage = /timed out|timeout|deadline|did not start within/iu
// Keep cleanup on wall time even when a test advances the plugin's clock.
const startWatchdog = globalThis.setTimeout
const clearWatchdog = globalThis.clearTimeout
const partial = 'first part of the answer'
const stalledPrompt: FakeAgentOptions = {
  async onPrompt(_params, api) {
    api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: partial } })
    api.update({ sessionUpdate: 'usage_update', used: 17 })
    await api.cancelled
    return 'cancelled'
  },
}

type Ask = (args: unknown, exec: unknown) => Promise<{ state: string, text?: string }>

async function host(t: TestContext, acp: FakeAgentOptions, options: {
  globalMs: number, profileMs?: number, ensureDirectory?: () => Promise<string>
}) {
  const ctx = new Context()
  const fake = createFakeAcp(acp)
  const notice = Promise.withResolvers<UserMessage>()
  const caller = new AbortController()
  const cwd = process.cwd()
  const parent = {
    ctx, id: 'parent', status: 'running', session: { header: {}, append() {} }, steer: notice.resolve,
  }
  let child: SubprocessHandle | undefined
  let execute: Ask | undefined
  ctx.provide('agents', { get: (id: string) => id === parent.id ? parent : undefined })
  ctx.provide('sessionProjections', { register: () => ({ stateOf: () => ({}) }) })
  ctx.provide('workingDirectory', { ensure: options.ensureDirectory ?? (async () => cwd) })
  ctx.provide('subprocess', {
    spawn(spec: SubprocessSpawnSpec) {
      child = fake.spawn(spec)
      return child
    },
  })
  ctx.provide('tools', { register: (tool: { execute: Ask }) => { execute = tool.execute } })
  // An old implementation may never settle. Reject independently, abort startup,
  // and stop the fake transport even if the manager has detached the caller's signal.
  async function bounded<T>(operation: PromiseLike<T>): Promise<T> {
    const watchdog = Promise.withResolvers<never>()
    const timer = startWatchdog(() => {
      watchdog.reject(new Error('test watchdog had to stop the ACP child'))
      caller.abort()
      child?.terminate()
    }, 1_500)
    try {
      return await Promise.race([operation, watchdog.promise])
    } finally {
      clearWatchdog(timer)
    }
  }
  t.after(() => bounded(ctx.fiber.dispose()))
  await bounded(ctx.plugin(SubagentRuntime))
  apply(ctx, {
    timeoutMs: options.globalMs,
    profiles: [{ id: 'probe', command: 'fake-acp', timeoutMs: options.profileMs }],
  })
  const provider = ctx.subagents.getProvider('acp:probe')
  assert.ok(provider?.start)
  assert.ok(execute)
  const start = provider.start.bind(provider)
  const ask = execute

  return {
    fake,
    bounded,
    async start() {
      const run = await bounded(start({
        cwd, parent: parent as never, signal: caller.signal, prompt: [{ type: 'text', text: 'test' }],
      }))
      t.after(() => bounded(run.dispose()))
      return run
    },
    ask: (args: Record<string, unknown>) => bounded(ask(
      { profile: 'probe', prompt: 'test', ...args }, { agent: parent, signal: caller.signal },
    )),
    notice: () => bounded(notice.promise),
  }
}

for (const [source, options] of [
  ['profile', { profileMs: 40, globalMs: 10_000 }],
  ['global fallback', { globalMs: 40 }],
] as const) {
  test(`registered provider applies ${source} timeout during handshake`, async (t) => {
    const initialize = source === 'profile'
    const h = await host(t, initialize ? { silentInitialize: true } : { silentSessionNew: true }, options)
    await assert.rejects(h.start(), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, timeoutMessage)
      assert.match(error.message, /\b40 ms\b/u)
      return true
    })
    const expectedMethods = initialize ? ['initialize'] : ['initialize', 'session/new']
    assert.deepEqual(h.fake.recorded.map(({ method }) => method), expectedMethods)
    assert.deepEqual(h.fake.events, ['eof'])
  })

  test(`registered provider applies ${source} timeout to a published prompt`, async (t) => {
    const h = await host(t, stalledPrompt, options)
    const run = await h.start()
    const result = await h.bounded(run.result)
    assert.equal(result.stopReason, 'aborted')
    assert.match(result.diagnostic ?? '', timeoutMessage)
    assert.match(result.diagnostic ?? '', /\b40 ms\b/u)
    assert.deepEqual(result.output, [{ type: 'text', text: partial }])
    await h.bounded(run.dispose())
    assert.equal(h.fake.recorded.filter(({ method }) => method === 'session/cancel').length, 1)
    assert.deepEqual(h.fake.events, ['eof'])
  })
}

test('a longer tool timeout lets a prompt finish past both configured defaults', async (t) => {
  const h = await host(t, {
    async onPrompt(_params, api) {
      await delay(100)
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
      return 'end_turn'
    },
  }, { profileMs: 30, globalMs: 20 })
  const value = await h.ask({ timeoutMs: 1_000, wait: true })
  assert.equal(value.state, 'completed')
  assert.equal(value.text, 'done')
  assert.equal(h.fake.recorded.some(({ method }) => method === 'session/cancel'), false)
})

test('a shorter tool timeout spends one budget across host admission and the prompt', async (t) => {
  // Each phase alone fits 500 ms. If provider start or publication resets that budget,
  // the prompt finishes normally and this call unexpectedly succeeds.
  const h = await host(t, {
    async onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: partial } })
      await delay(350)
      return 'end_turn'
    },
  }, {
    profileMs: 8_000,
    globalMs: 10_000,
    async ensureDirectory() {
      await delay(300)
      return process.cwd()
    },
  })
  await assert.rejects(h.ask({ timeoutMs: 500, wait: true }), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, timeoutMessage)
    assert.ok(error.message.includes(partial), error.message)
    return true
  })
  assert.equal(h.fake.recorded.filter(({ method }) => method === 'session/cancel').length, 1)
})

test('background timeout delivers its diagnostic and partial text to the parent', async (t) => {
  const h = await host(t, stalledPrompt, { profileMs: 8_000, globalMs: 10_000 })
  assert.equal((await h.ask({ timeoutMs: 65 })).state, 'started')
  const message = await h.notice()
  assert.equal(message.source.kind, 'subagent-settled')
  assert.equal(message.source.stopReason, 'aborted')
  const blocks = message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
  assert.ok(blocks.includes(partial))
  const text = blocks.join('\n')
  assert.match(text, /17 tokens used/u)
  assert.match(text, timeoutMessage)
  assert.match(text, /\b65 ms\b/u)
  assert.deepEqual(h.fake.events, ['eof'])
})

test('disposing a direct provider run before its deadline reports ordinary cancellation', async (t) => {
  const h = await host(t, stalledPrompt, { profileMs: 1_000, globalMs: 20 })
  const run = await h.start()
  await delay(75) // The global fallback would already have expired.
  await h.bounded(run.dispose())
  const result = await h.bounded(run.result)
  assert.equal(result.stopReason, 'aborted')
  assert.doesNotMatch(result.diagnostic ?? '', timeoutMessage)
  assert.deepEqual(result.output, [{ type: 'text', text: partial }])
  assert.deepEqual(h.fake.events, ['eof'])
})

for (const outcome of ['prompt completion', 'handshake failure'] as const) {
  test(`registered provider clears its timer after ${outcome}`, async (t) => {
    const h = await host(t, { protocolVersion: outcome === 'prompt completion' ? 1 : 2 }, { globalMs: 10_000 })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const schedule = globalThis.setTimeout
    let callbacksFired = 0
    t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => schedule(() => {
      callbacksFired += 1
      callback()
    }, ms))
    if (outcome === 'prompt completion') {
      const run = await h.start()
      assert.equal((await h.bounded(run.result)).stopReason, 'completed')
      // In the provider API the caller can retain a settled handle until later disposal.
    } else {
      await assert.rejects(h.start(), /protocol version/iu)
      assert.deepEqual(h.fake.events, ['eof'])
    }
    t.mock.timers.tick(10_001)
    assert.equal(callbacksFired, 0, 'a timer fired after the provider settled')
  })
}
