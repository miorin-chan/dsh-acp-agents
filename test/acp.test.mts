import assert from 'node:assert/strict'
import test from 'node:test'
import { startAcpRun } from '../lib/acp.js'
import type { AcpRunSpec } from '../lib/acp.js'
import type { ResolvedSubagentStartRequest, SubagentResult } from '@deepseek-ai/dsh-subagent'
import { createFakeAcp } from './fake-agent.mts'
import type { FakeAcp } from './fake-agent.mts'

function request(signal: AbortSignal): ResolvedSubagentStartRequest {
  return {
    cwd: '/tmp/acp-workspace',
    prompt: [{ type: 'text', text: 'do the task' }],
    parent: { id: 'parent' } as never,
    signal,
  }
}

function spec(fake: FakeAcp, overrides: Partial<AcpRunSpec> = {}): AcpRunSpec {
  return {
    command: 'fake-acp',
    args: [],
    env: {},
    sessionOptions: {},
    permission: 'reject',
    maxOutputChars: 10_000,
    disposeEofGraceMs: 50,
    disposeGraceMs: 50,
    spawn: fake.spawn,
    ...overrides,
  }
}

function textOf(result: SubagentResult): string {
  return result.output.map((block) => block.type === 'text' ? block.text : '').join('')
}

function configOptions(): unknown[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'model-a',
      options: [{ value: 'model-a' }, { value: 'model-b' }],
    },
    {
      id: 'thought_level',
      name: 'Reasoning',
      category: 'thought_level',
      type: 'select',
      currentValue: 'low',
      options: [{ value: 'low' }, { value: 'high' }],
    },
  ]
}

test('applies model and effort, then returns streamed text', async () => {
  const selected: { configId: string, value: string }[] = []
  const fake = createFakeAcp({
    configOptions: configOptions(),
    onSetConfig(params) {
      selected.push({ configId: String(params.configId), value: String(params.value) })
      return undefined
    },
    onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } })
      api.update({ sessionUpdate: 'usage_update', used: 12, size: 100, cost: { amount: 0, currency: 'USD' } })
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, {
    model: 'model-b',
    effort: 'high',
  }))
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), 'hello world')
    assert.deepEqual(selected, [
      { configId: 'model', value: 'model-b' },
      { configId: 'thought_level', value: 'high' },
    ])
    assert.equal(fake.spawnSpecs.length, 1)
    assert.deepEqual(fake.spawnSpecs[0]?.argv, ['fake-acp'])
  } finally {
    await run.dispose()
  }
})

test('rejects a model the agent does not advertise', async () => {
  const fake = createFakeAcp({ configOptions: [] })
  await assert.rejects(
    () => startAcpRun(request(new AbortController().signal), spec(fake, { model: 'model-b' })),
    /does not expose a model option/u,
  )
})

test('reports the offered values when a requested model is invalid', async () => {
  const fake = createFakeAcp({ configOptions: configOptions() })
  await assert.rejects(
    () => startAcpRun(request(new AbortController().signal), spec(fake, { model: 'missing' })),
    /"missing" is not offered.*model-a, model-b/u,
  )
})

test('applies extra session options by id and rejects an unknown one', async () => {
  const selected: { configId: string, value: string }[] = []
  const fake = createFakeAcp({
    configOptions: [
      ...configOptions(),
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default' }, { value: 'auto' }] },
    ],
    onSetConfig(params) {
      selected.push({ configId: String(params.configId), value: String(params.value) })
      return undefined
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, { sessionOptions: { mode: 'auto' } }))
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.deepEqual(selected, [{ configId: 'mode', value: 'auto' }])
  } finally {
    await run.dispose()
  }

  const unknown = createFakeAcp({ configOptions: configOptions() })
  await assert.rejects(
    () => startAcpRun(request(new AbortController().signal), spec(unknown, { sessionOptions: { mode: 'auto' } })),
    /does not advertise a "mode" session option; available: model, thought_level/u,
  )
})

test('rejects a mismatched ACP protocol version', async () => {
  const fake = createFakeAcp({ protocolVersion: 2 })
  await assert.rejects(
    () => startAcpRun(request(new AbortController().signal), spec(fake)),
    /protocol version 1/u,
  )
})

test('answers permission requests with the configured reject policy', async () => {
  let outcome: unknown
  const fake = createFakeAcp({
    onPrompt: async (_params, api) => {
      outcome = await api.requestPermission({
        sessionId: 'sess-test',
        toolCall: { toolCallId: 'call-1', title: 'Edit a file' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'finished' } })
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake))
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.deepEqual(outcome, { outcome: { outcome: 'cancelled' } })
    assert.equal(textOf(result), 'finished')
  } finally {
    await run.dispose()
  }
})

test('turns a cancelled prompt into an aborted result', async () => {
  const fake = createFakeAcp({
    onPrompt: async (_params, api) => {
      await api.cancelled
      return 'cancelled'
    },
  })
  const controller = new AbortController()
  const run = await startAcpRun(request(controller.signal), spec(fake))
  try {
    controller.abort()
    const result = await run.result
    assert.equal(result.stopReason, 'aborted')
  } finally {
    await run.dispose()
  }
})

test('closes stdin first and lets a cooperative child exit without escalation', async () => {
  const fake = createFakeAcp({})
  const run = await startAcpRun(request(new AbortController().signal), spec(fake))
  await run.result
  await run.dispose()
  assert.deepEqual(fake.events, ['eof'])
})

test('escalates after the EOF grace when the child ignores stdin', async () => {
  const fake = createFakeAcp({ exitsOnEof: false })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake))
  await run.result
  await run.dispose()
  assert.deepEqual(fake.events, ['eof', 'terminate'])
})

test('settles a cancelled run without waiting for the child to exit', async () => {
  const fake = createFakeAcp({
    exitsOnEof: false,
    onPrompt: async (_params, api) => {
      await api.cancelled
      return 'cancelled'
    },
  })
  const controller = new AbortController()
  const run = await startAcpRun(
    request(controller.signal),
    spec(fake, { disposeEofGraceMs: 200, disposeGraceMs: 50 }),
  )
  const started = Date.now()
  controller.abort()
  const result = await run.result
  const elapsed = Date.now() - started
  assert.equal(result.stopReason, 'aborted')
  assert.ok(elapsed < 150, `the result waited ${String(elapsed)} ms for the child`)
  await run.dispose()
  assert.deepEqual(fake.events, ['eof', 'terminate'])
  assert.equal(fake.recorded.filter((entry) => entry.method === 'session/cancel').length, 1)
})

test('stops waiting for a handshake that never answers', async () => {
  const fake = createFakeAcp({ silentInitialize: true })
  const controller = new AbortController()
  const pending = startAcpRun(
    request(controller.signal),
    spec(fake, { disposeEofGraceMs: 20, disposeGraceMs: 20 }),
  )
  controller.abort()
  await assert.rejects(() => pending, /cancelled before it started/u)
})

test('does not cancel a session that never received a prompt', async () => {
  const fake = createFakeAcp({ configOptions: configOptions() })
  await assert.rejects(
    () => startAcpRun(request(new AbortController().signal), spec(fake, { model: 'missing' })),
    /"missing" is not offered/u,
  )
  assert.equal(fake.recorded.some((entry) => entry.method === 'session/cancel'), false)
})
