import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type { ActivityRow } from '../src/lib/activity.ts'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import { SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import { assertSupportedJsonSchema, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { deferred } from '../fixtures/session-harness.mts'
import { createFakeAcp, type FakeAgentOptions } from '../fixtures/fake-agent.mts'
import * as bundle from '../index.js'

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
  globalMs?: number, profileMs?: number, disposeEofGraceMs?: number, ensureDirectory?: () => Promise<string>,
  sessionOptions?: Record<string, string>
  permission?: 'ask'
} = {}) {
  const ctx = new Context()
  const fake = createFakeAcp(acp)
  const notice = deferred<UserMessage>()
  const reviews: UserMessage[] = []
  let reply: ToolDefinition | undefined
  const eof = deferred<void>()
  const caller = new AbortController()
  const cwd = process.cwd()
  const parent = {
    ctx, id: 'parent', status: 'running', session: { id: 'parent', header: {}, append() {} },
    steer(message: UserMessage) {
      if ((message.source as { kind: string }).kind === 'acp-permission') reviews.push(message)
      else notice.resolve(message)
    },
  }
  let child: SubprocessHandle | undefined
  let execute: Ask | undefined
  let toolIncluded = false
  const routes = new Map<string, ConnectionFetchRoute>()
  ctx.provide('connection', { fetch: { register(value: ConnectionFetchRoute) {
    routes.set(value.path, value)
    return () => { if (routes.get(value.path) === value) routes.delete(value.path) }
  } } })
  ctx.provide('agents', { get: (id: string) => id === parent.id ? parent : undefined })
  ctx.provide('sessionProjections', { register: () => ({ stateOf: () => ({}) }) })
  ctx.provide('workingDirectory', { ensure: options.ensureDirectory ?? (async () => cwd) })
  ctx.provide('subprocess', {
    spawn(spec: SubprocessSpawnSpec) {
      child = fake.spawn(spec)
      child.stdin?.once('finish', eof.resolve)
      return child
    },
  })
  ctx.provide('tools', {
    register(tool: ToolDefinition) {
      assertSupportedJsonSchema(tool.output.schema)
      assert.ok(!reply)
      reply = tool
      return () => { reply = undefined }
    },
    include: (registry: { getAll(): readonly { execute: Ask }[] }) => {
      execute = registry.getAll()[0]?.execute
      toolIncluded = true
      return () => { toolIncluded = false }
    },
  })
  // An old implementation may never settle. Reject independently, abort startup,
  // and stop the fake transport even if the manager has detached the caller's signal.
  async function bounded<T>(operation: PromiseLike<T>): Promise<T> {
    const watchdog = deferred<never>()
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
  const plugin = ctx.plugin(bundle, {
    delegation: true,
    timeoutMs: options.globalMs,
    disposeEofGraceMs: options.disposeEofGraceMs,
    profiles: [{ id: 'probe', command: 'fake-acp', timeoutMs: options.profileMs, sessionOptions: options.sessionOptions,
      permission: options.permission }],
  })
  await plugin
  const provider = ctx.subagents.getProvider('acp:probe')
  assert.ok(provider?.start)
  assert.ok(execute)
  const start = provider.start.bind(provider)
  const ask = execute

  return {
    parent, reviews, reply: () => reply,
    toolIncluded: () => toolIncluded,
    async patchSettings(patch: Record<string, unknown>) {
      const settingsRoute = routes.get('/api/acp-agents/settings')
      assert.ok(settingsRoute)
      const response = await settingsRoute.fetch(new Request(`http://fixture.invalid${settingsRoute.path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      }))
      assert.equal(response.status, 200)
    },
    unload: () => bounded(plugin.dispose()),
    fake,
    bounded,
    cancel: () => caller.abort(),
    eof: () => bounded(eof.promise),
    async start() {
      const run = await bounded(start({
        cwd, parent: parent as never, signal: caller.signal, prompt: [{ type: 'text', text: 'test' }],
      }))
      t.after(() => bounded(run.dispose()))
      return run
    },
    ask: (args: Record<string, unknown>) => bounded(ask(
      { profile: 'probe', prompt: 'test', ...args }, { agent: parent, signal: caller.signal, callId: 'test-call' },
    )),
    notice: () => bounded(notice.promise),
    async history(): Promise<ActivityRow[]> {
      // The host resolves the activation's result after sending the parent notice.
      await nextTurn()
      const activityRoute = routes.get('/api/acp-agents/activity')
      assert.ok(activityRoute)
      const response = await activityRoute.fetch(new Request(`http://fixture.invalid${activityRoute.path}?sessionId=parent`))
      assert.equal(response.status, 200)
      return (await response.json()).rows
    },
  }
}

test('ask uses parent delivery even with wait, accepts deferred decisions by id and removes the scoped tool', async t => {
  const outcomes: unknown[] = []
  const h = await host(t, {
    async onPrompt(_params, api) {
      await Promise.all(['first', 'second'].map(async title => {
        const answer = await api.requestPermission({ toolCall: { title }, options: [
          { optionId: 'always', kind: 'allow_always' },
          { optionId: `yes-${title}`, kind: 'allow_once' },
          { optionId: `no-${title}`, kind: 'reject_once' },
        ] })
        outcomes.push(answer)
      }))
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'both answered' } })
      return 'end_turn'
    },
  }, { permission: 'ask' })
  assert.equal(h.reply(), undefined)
  assert.equal((await h.ask({ title: 'Review files', wait: true })).state, 'started')
  await nextTurn()
  const tool = h.reply()
  assert.ok(tool)
  assert.equal(tool.name, 'answer_acp_permission')
  assert.equal(h.reviews.length, 2)
  const ids = h.reviews.map(message => {
    const text = (message.content[0] as { text: string }).text
    const { requestId } = message.source as unknown as { requestId: string }
    assert.ok(text.includes(requestId) && text.includes(tool.name) && text.includes('Review files'))
    return requestId
  })
  const exec = { agent: h.parent, signal: new AbortController().signal }
  const call = (args: unknown) => tool.execute(args, exec as never)
  h.parent.status = 'idle'
  await nextTurn()
  const permit = { requestId: ids[1], decision: 'allow_once' }
  await assert.rejects(tool.execute(permit, { ...exec, agent: { ...h.parent } } as never), /unavailable/)
  await assert.rejects(call({ requestId: ids[0] }), /Expected/)
  await assert.rejects(call({ ...permit, decision: 'allow_always' }), /Expected/)
  assert.deepEqual((await call({}) as { requestId: string }[]).map(item => item.requestId), ids)
  assert.deepEqual(outcomes, [])
  h.parent.status = 'running'
  await call(permit)
  await assert.rejects(call(permit), /No such pending/)
  assert.equal((await call({}) as unknown[]).length, 1)
  await call({ requestId: ids[0], decision: 'reject' })
  assert.equal(h.reply(), undefined)
  assert.match(JSON.stringify((await h.notice()).content), /both answered/)
  assert.deepEqual(outcomes, [
    { outcome: { outcome: 'selected', optionId: 'yes-second' } },
    { outcome: { outcome: 'selected', optionId: 'no-first' } },
  ])
})

test('disabling delegation hides ask_acp without interrupting an in-flight permission review', async t => {
  const outcome = deferred<unknown>()
  const h = await host(t, {
    async onPrompt(_params, api) {
      outcome.resolve(await api.requestPermission({ options: [{ kind: 'allow_once', optionId: 'yes' }] }))
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'finished after hide' } })
      return 'end_turn'
    },
  }, { permission: 'ask' })
  assert.equal(h.toolIncluded(), true)
  assert.equal((await h.ask({ title: 'Pending review' })).state, 'started')
  await nextTurn()
  const tool = h.reply()
  assert.ok(tool)
  const { requestId } = h.reviews[0]!.source as unknown as { requestId: string }

  await h.patchSettings({ delegation: false })
  assert.equal(h.toolIncluded(), false)
  assert.equal(h.reply(), tool)

  await tool.execute({ requestId, decision: 'allow_once' }, {
    agent: h.parent, signal: new AbortController().signal,
  } as never)
  assert.deepEqual(await h.bounded(outcome.promise), { outcome: { outcome: 'selected', optionId: 'yes' } })
  assert.match(JSON.stringify((await h.notice()).content), /finished after hide/u)
  assert.equal(h.reply(), undefined)
})

test('unloading the plugin withdraws pending ask_acp reviews from an idle parent', async t => {
  const outcome = deferred<unknown>()
  const h = await host(t, {
    async onPrompt(_params, api) {
      outcome.resolve(await api.requestPermission({ options: [{ kind: 'allow_once', optionId: 'yes' }] }))
      return 'end_turn'
    },
  }, { permission: 'ask' })
  await h.ask({})
  await nextTurn()
  assert.ok(h.reply())
  h.parent.status = 'idle'
  await h.unload()
  assert.equal(h.reply(), undefined)
  assert.deepEqual(await h.bounded(outcome.promise), { outcome: { outcome: 'cancelled' } })
})

test('a delegation deadline withdraws the pending decision and rejects late grants', async t => {
  const h = await host(t, {
    async onPrompt(_params, api) {
      await api.requestPermission({ options: [{ kind: 'allow_once', optionId: 'yes' }] })
      return 'end_turn'
    },
  }, { permission: 'ask' })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  await h.ask({ timeoutMs: 1000 })
  await nextTurn()
  const tool = h.reply()
  assert.ok(tool)
  const { requestId } = h.reviews[0]!.source as unknown as { requestId: string }
  t.mock.timers.tick(1000)
  await h.notice()
  assert.equal(h.reply(), undefined)
  await assert.rejects(tool.execute({ requestId, decision: 'allow_once' }, {
    agent: h.parent, signal: new AbortController().signal,
  } as never), /No such pending/)
})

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

for (const cause of ['timeout', 'caller cancellation'] as const) {
  test(`startup rollback keeps the ${cause} and safe cleanup diagnostic`, async t => {
    const initializing = deferred<void>()
    const h = await host(t, {
      onInitialize: initializing.resolve,
      silentSessionNew: true,
      waitForExitError: new Error('private fixture diagnostic'),
    }, { globalMs: 1000 })
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    const pending = h.ask({ timeoutMs: 40 })
    await initializing.promise
    await nextTurn()
    if (cause === 'timeout') t.mock.timers.tick(40)
    else h.cancel()
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal(error.name, cause === 'timeout' ? 'Error' : 'AbortError')
      assert.match(error.message, cause === 'timeout' ? /did not start within 40 ms/u : /cancelled before it started/u)
      assert.match(error.message, /could not verify ACP agent process range exited/u)
      assert.doesNotMatch(error.message, /private fixture diagnostic/u)
      return true
    })
    assert.deepEqual(h.fake.events, ['eof', 'terminate'])
    assert.equal(h.fake.recorded.some(call => call.method === 'session/prompt'), false)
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

for (const first of ['timeout', 'caller cancellation', 'process exit'] as const) {
  test(`wait:true receives the answer before ${first} during EOF grace`, async (t) => {
    const answer = 'the finished answer'
    const h = await host(t, {
      exitsOnEof: false,
      onPrompt(_params, api) {
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } })
        return 'end_turn'
      },
    }, { globalMs: 1_000, disposeEofGraceMs: 80 })
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const pending = h.ask({ wait: true, timeoutMs: first === 'process exit' ? 100 : 20 })
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await h.eof()
    assert.deepEqual(h.fake.events, ['eof'])
    if (first === 'caller cancellation') h.cancel()
    t.mock.timers.tick(20)
    if (first === 'timeout') h.cancel()
    await nextTurn()
    assert.equal(settled, false, 'the tool is still waiting for process cleanup')
    assert.deepEqual(h.fake.events, ['eof'])
    t.mock.timers.tick(60)
    if (first === 'process exit') {
      const result = await pending
      assert.equal(result.state, 'completed')
      assert.equal(result.text, answer)
    } else {
      await assert.rejects(pending, (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(error.name, first === 'timeout' ? 'Error' : 'AbortError')
        assert.match(error.message, first === 'timeout' ? /timed out/u : /cancelled/u)
        if (first === 'timeout') assert.match(error.message, /\b20 ms\b/u)
        assert.ok(error.message.includes(answer), error.message)
        return true
      })
    }
    assert.deepEqual(h.fake.events, ['eof', 'terminate'])
    assert.equal(h.fake.recorded.some(call => call.method === 'session/cancel'), false)
  })
}

for (const [reply, noticeReason, historyState] of [
  ['end_turn', 'completed', 'completed'], ['cancelled', 'aborted', 'cancelled'],
] as const) {
  test(`background ${reply} keeps its prompt outcome through slow cleanup`, async t => {
    const h = await host(t, {
      exitsOnEof: false,
      onPrompt(_params, api) {
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: partial } })
        return reply
      },
    }, { globalMs: 20, disposeEofGraceMs: 80 })
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    assert.equal((await h.ask({})).state, 'started')
    await h.eof()
    t.mock.timers.tick(80)
    const message = await h.notice() as UserMessage
    assert.equal(message.source.kind, 'subagent-settled')
    assert.equal(message.source.stopReason, noticeReason)
    assert.ok(message.content.some(block => block.type === 'text' && block.text === partial))
    assert.deepEqual((await h.history()).map(row => row.state), [historyState])
    assert.deepEqual(h.fake.events, ['eof', 'terminate'])
  })
}

test('background timeout delivers its diagnostic and partial text to the parent', async (t) => {
  const h = await host(t, stalledPrompt, { profileMs: 8_000, globalMs: 10_000 })
  assert.equal((await h.ask({ timeoutMs: 65 })).state, 'started')
  const message = await h.notice() as UserMessage
  assert.equal(message.source.kind, 'subagent-settled')
  assert.equal(message.source.stopReason, 'aborted')
  const blocks = message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
  assert.ok(blocks.includes(partial))
  const text = blocks.join('\n')
  assert.match(text, /17 tokens used/u)
  assert.match(text, timeoutMessage)
  assert.match(text, /\b65 ms\b/u)
  assert.deepEqual((await h.history()).map(row => row.state), ['timeout'])
  assert.deepEqual(h.fake.events, ['eof'])
})

for (const accepted of [true, false]) {
  test(`ask_acp with a ${accepted ? 'confirmed' : 'reverted'} profile option`, async t => {
    const mode = { id: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'plan' }, { value: 'default' }] }
    const h = await host(t, {
      configOptions: [mode],
      onSetConfig: (_selection, applied) => accepted ? applied : [mode],
      afterConfigResponse(api) {
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'opening session' } })
      },
      onPrompt(_params, api) {
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'checking' } })
        api.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'in_progress' })
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FI' } })
        api.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed' })
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'NAL' } })
        return 'end_turn'
      },
      afterPromptResponse(api) {
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'closing session' } })
      },
    }, { globalMs: 1_000, sessionOptions: { mode: 'plan' } })
    if (accepted) {
      const value = await h.ask({ wait: true })
      assert.equal(value.state, 'completed')
      assert.equal(value.text, 'FINAL')
    } else {
      await assert.rejects(h.ask({}), /"mode".*"plan".*"default"/u)
    }
    assert.equal(h.fake.recorded.some(call => call.method === 'session/prompt'), accepted)
    assert.deepEqual(h.fake.events, ['eof'])
  })
}

for (const wait of [true, false]) {
  for (const reason of ['end_turn', 'refusal'] as const) {
    test(`wait:${wait} reports failed process cleanup after ${reason} and keeps the answer`, async (t) => {
      const answer = 'reply before EOF'
      const h = await host(t, {
        waitForExitError: new Error('fixture observation unavailable'),
        onPrompt(_params, api) {
          api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } })
          return reason
        },
      }, { globalMs: 1_000 })
      const checkDetail = (text: string) => {
        assert.match(text, /could not verify ACP agent process range exited/u)
        assert.ok(text.includes(answer), text)
        if (reason === 'refusal') assert.match(text, /refusal/u)
      }
      if (wait) {
        await assert.rejects(h.ask({ wait }), (error: unknown) => {
          assert.ok(error instanceof Error)
          checkDetail(error.message)
          return true
        })
      } else {
        assert.equal((await h.ask({ wait })).state, 'started')
        const message = await h.notice() as UserMessage
        assert.equal(message.source.kind, 'subagent-settled')
        assert.equal(message.source.stopReason, 'error')
        checkDetail(message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n'))
      }
      assert.deepEqual((await h.history()).map(row => row.state), ['error'])
      assert.deepEqual(h.fake.events, ['eof', 'terminate'])
      assert.equal(h.fake.recorded.some(call => call.method === 'session/cancel'), false)
    })
  }
}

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

for (const [label, options] of [
  ['default config without timeouts', {}],
  ['profile timeoutMs:0 overriding a short global timeout', { globalMs: 40, profileMs: 0 }],
] as const) {
  test(`registered provider has no execution time limit with ${label}`, async (t) => {
    const release = deferred<void>()
    const started = deferred<void>()
    const h = await host(t, {
      async onPrompt(_params, api) {
        started.resolve()
        await release.promise
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'finished late' } })
        return 'end_turn'
      },
    }, options)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const run = await h.start()
    await started.promise
    t.mock.timers.tick(2 * 60 * 60 * 1000)
    await nextTurn()
    assert.equal(h.fake.recorded.some(({ method }) => method === 'session/cancel'), false)
    release.resolve()
    const result = await h.bounded(run.result)
    assert.equal(result.stopReason, 'completed')
    assert.deepEqual(result.output, [{ type: 'text', text: 'finished late' }])
  })
}

test('ask_acp timeoutMs:0 disables configured profile and global timeouts', async (t) => {
  const h = await host(t, {
    async onPrompt(_params, api) {
      await delay(100)
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'unlimited ok' } })
      return 'end_turn'
    },
  }, { profileMs: 30, globalMs: 20 })
  const value = await h.ask({ timeoutMs: 0, wait: true })
  assert.equal(value.state, 'completed')
  assert.equal(value.text, 'unlimited ok')
  assert.equal(h.fake.recorded.some(({ method }) => method === 'session/cancel'), false)
})

test('explicit timeoutMs exceeding 32-bit timer max does not fire prematurely and fires at full duration', async (t) => {
  const started = deferred<void>()
  const h = await host(t, {
    async onPrompt(_params, api) {
      started.resolve()
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: partial } })
      await api.cancelled
      return 'cancelled'
    },
  }, { profileMs: 2_500_000_000 })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const run = await h.start()
  await started.promise
  // A naive setTimeout(fn, 2_500_000_000) overflows 32-bit int and fires at 1 ms.
  t.mock.timers.tick(1_000)
  await nextTurn()
  assert.equal(h.fake.recorded.some(({ method }) => method === 'session/cancel'), false)
  // Finish the first 2^31-1 chunk and stop 1 ms short of the full 2,500,000,000 ms budget.
  t.mock.timers.tick(2_147_483_647 - 1_000)
  await nextTurn()
  assert.equal(h.fake.recorded.some(({ method }) => method === 'session/cancel'), false)
  t.mock.timers.tick(2_500_000_000 - 2_147_483_647 - 1)
  await nextTurn()
  assert.equal(h.fake.recorded.some(({ method }) => method === 'session/cancel'), false)
  // The final millisecond expires the full budget.
  t.mock.timers.tick(1)
  const result = await h.bounded(run.result)
  assert.equal(result.stopReason, 'aborted')
  assert.match(result.diagnostic ?? '', /\b2500000000 ms\b/u)
  assert.deepEqual(result.output, [{ type: 'text', text: partial }])
})
