import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { safeDiagnostic, startAcpRun as rawStartAcpRun, startupCleanupDiagnostic } from '../lib/acp.js'
const startAcpRun = rawStartAcpRun as unknown as typeof import('../src/lib/acp.ts').startAcpRun
import {
  AcpConnection,
  AcpSessionProcess,
  AcpTimeoutError,
  DSH_ACP_CLIENT_INFO,
  extractToolFields,
} from '../lib/acp-client.js'
import type { AcpRunSpec } from '../src/lib/acp.ts'
import type { ResolvedSubagentStartRequest, SubagentResult } from '@deepseek-ai/dsh-subagent'
import { createFakeAcp } from '../fixtures/fake-agent.mts'
import type { FakeAcp } from '../fixtures/fake-agent.mts'
import { deferred } from '../fixtures/session-harness.mts'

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

function textFrame(text: string): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess-test',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    },
  })
}

async function runWithPromptBytes(writeFrames: (stdout: PassThrough) => void): Promise<SubagentResult> {
  let stdout: PassThrough
  const fake = createFakeAcp({
    onPrompt() {
      writeFrames(stdout)
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, {
    spawn(launch: Parameters<typeof fake.spawn>[0]) {
      const child = fake.spawn(launch)
      assert.ok(child.stdout instanceof PassThrough)
      stdout = child.stdout
      return child
    },
  }))
  try {
    return await run.result
  } finally {
    await run.dispose()
  }
}

test('preserves literal Unicode separators and split UTF-8 characters in one LF frame', async () => {
  const text = 'A\u2028B\u2029C\u0085中🙂'
  const result = await runWithPromptBytes(stdout => {
    const bytes = Buffer.from(`${textFrame(text)}\n`)
    for (let i = 0; i < bytes.length; i++) stdout.write(bytes.subarray(i, i + 1))
  })
  assert.equal(result.stopReason, 'completed')
  assert.equal(textOf(result), text)
})

test('reads coalesced LF and CRLF frames containing JSON-escaped separators in order', async () => {
  const first = textFrame('A\u2028').replace('\u2028', '\\u2028')
  const second = textFrame('B\u2029').replace('\u2029', '\\u2029')
  const result = await runWithPromptBytes(stdout => { stdout.write(`${first}\r\n${second}\n`) })
  assert.equal(result.stopReason, 'completed')
  assert.equal(textOf(result), 'A\u2028B\u2029')
})

test('rejects two JSON objects separated by a bare CR within one LF frame', async () => {
  const result = await runWithPromptBytes(stdout => { stdout.write(`${textFrame('first')}\r${textFrame('second')}\n`) })
  assert.equal(result.stopReason, 'error')
  assert.match(result.diagnostic ?? '', /non-JSON line/u)
  assert.equal(textOf(result), '')
})

test('reports malformed trailing JSON at EOF and keeps previously received text', async () => {
  const result = await runWithPromptBytes(stdout => { stdout.end(`${textFrame('received')}\n{"id":`) })
  assert.equal(result.stopReason, 'error')
  assert.match(result.diagnostic ?? '', /non-JSON line/u)
  assert.equal(textOf(result), 'received')
})

function configOptions(model = 'model-a', effort = 'low') {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: [{ value: 'model-a' }, { value: 'model-b' }],
    },
    {
      id: 'thought_level',
      name: 'Reasoning',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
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

test('model and effort take precedence over sessionOptions for the same advertised ids', async () => {
  const options = configOptions().map(option => ({ ...option, id: `vendor-${option.id}` }))
  const fake = createFakeAcp({ configOptions: options })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, {
    model: 'model-b', effort: 'high',
    sessionOptions: { 'vendor-model': 'model-a', 'vendor-thought_level': 'low' },
  }))
  try {
    assert.equal((await run.result).stopReason, 'completed')
    const writes = fake.recorded.filter(call => call.method === 'session/set_config_option')
    assert.deepEqual(writes.map(call => call.params), [
      { sessionId: 'sess-test', configId: 'vendor-model', value: 'model-b' },
      { sessionId: 'sess-test', configId: 'vendor-thought_level', value: 'high' },
    ])
  } finally {
    await run.dispose()
  }
})

for (const { name, snapshot, error } of [
  { name: 'reverted model', snapshot: configOptions('model-a', 'high'), error: /model.*model-b.*model-a/u },
  { name: 'reverted effort', snapshot: configOptions('model-b', 'low'), error: /thought_level.*high.*low/u },
  { name: 'removed effort', snapshot: configOptions('model-b').slice(0, 1), error: /thought_level.*high.*not advertised/u },
]) {
  test(`rejects a ${name} in the final configuration before sending the prompt`, async () => {
    const fake = createFakeAcp({
      configOptions: configOptions(),
      onSetConfig: ({ configId }) => configId === 'thought_level' ? snapshot : undefined,
    })
    await assert.rejects(
      startAcpRun(request(new AbortController().signal), spec(fake, { model: 'model-b', effort: 'high' })),
      error,
    )
    assert.equal(fake.recorded.some(call => call.method === 'session/prompt'), false)
    assert.deepEqual(fake.events, ['eof'])
  })
}

test('uses the most recent response or config_option_update in wire order for this session', async () => {
  const [model, effort] = configOptions('model-b')
  const fake = createFakeAcp({
    configOptions: [],
    onSetConfig({ configId }, applied, api) {
      // An older notification must yield to the immediately following response.
      if (configId === 'thought_level') api.update({ sessionUpdate: 'config_option_update', configOptions: [] })
      return applied
    },
    afterConfigResponse(api, selection) {
      if (selection === undefined) {
        api.update({ sessionUpdate: 'config_option_update', configOptions: [configOptions()[0]] })
      } else if (selection.configId === 'model') {
        api.update({ sessionUpdate: 'config_option_update', configOptions: [model, effort] })
      }
      api.update({ sessionUpdate: 'config_option_update', configOptions: [] }, 'another-session')
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, { model: 'model-b', effort: 'high' }))
  try {
    assert.equal((await run.result).stopReason, 'completed')
    assert.deepEqual(fake.recorded.map(call => call.method), [
      'initialize', 'session/new', 'session/set_config_option', 'session/set_config_option', 'session/prompt',
    ])
  } finally {
    await run.dispose()
  }
})

test('checks a config_option_update received immediately after the final selection response', async () => {
  const fake = createFakeAcp({
    configOptions: configOptions(),
    afterConfigResponse(api, selection) {
      if (selection !== undefined) {
        api.update({ sessionUpdate: 'config_option_update', configOptions: configOptions() })
      }
    },
  })
  await assert.rejects(startAcpRun(request(new AbortController().signal), spec(fake, { model: 'model-b' })), /model.*model-b.*model-a/u)
  assert.equal(fake.recorded.some(call => call.method === 'session/prompt'), false)
  assert.deepEqual(fake.events, ['eof'])
})

test('requires a configuration receipt even when the original model matches', async () => {
  const fake = createFakeAcp({ configOptions: configOptions(), setConfigResult: {} })
  await assert.rejects(startAcpRun(request(new AbortController().signal), spec(fake, { model: 'model-a' })), /did not return configOptions.*model/u)
  assert.equal(fake.recorded.some(call => call.method === 'session/prompt'), false)
  assert.deepEqual(fake.events, ['eof'])
})

test('rechecks selections after applying other profile options', async () => {
  const mode = { id: 'mode', currentValue: 'default', type: 'select', options: [{ value: 'default' }, { value: 'auto' }] }
  const fake = createFakeAcp({
    configOptions: [...configOptions(), mode],
    onSetConfig: ({ configId }) => configId === 'mode' ? [...configOptions(), { ...mode, currentValue: 'auto' }] : undefined,
  })
  await assert.rejects(startAcpRun(request(new AbortController().signal), spec(fake, {
    model: 'model-b', sessionOptions: { mode: 'auto' },
  })), /model.*model-b.*model-a/u)
  assert.equal(fake.recorded.some(call => call.method === 'session/prompt'), false)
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

test('reports a denied permission request when the run completes without a final message', async () => {
  const fake = createFakeAcp({
    onPrompt: async (_params, api) => {
      await api.requestPermission({
        sessionId: 'sess-test',
        toolCall: { toolCallId: 'call-commit', title: 'Run git commit' },
        options: [{ optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
      })
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake))
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.deepEqual(result.output, [])
    assert.match(result.diagnostic ?? '', /completed without a final message/u)
    assert.match(result.diagnostic ?? '', /1 permission request\(s\) denied/u)
  } finally {
    await run.dispose()
  }
})

test('keeps a completed run with a final message free of the denial diagnostic', async () => {
  const fake = createFakeAcp({
    onPrompt: async (_params, api) => {
      await api.requestPermission({
        sessionId: 'sess-test',
        toolCall: { toolCallId: 'call-commit', title: 'Run git commit' },
        options: [{ optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
      })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'committed what I could' } })
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake))
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), 'committed what I could')
    assert.equal(result.diagnostic, undefined)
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

test('closes stdin first and lets a cooperative child exit without escalation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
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

test('preserves the timeout cause before spawn and while waiting for initialize', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fake = createFakeAcp({ silentInitialize: true })
  const timeout = new AcpTimeoutError('fake', 123)
  await assert.rejects(startAcpRun(request(AbortSignal.abort(timeout)), spec(fake)), error => error === timeout)
  assert.equal(fake.spawnSpecs.length, 0)

  const controller = new AbortController()
  const starting = startAcpRun(request(controller.signal), spec(fake))
  controller.abort(timeout)
  await assert.rejects(starting, error => error === timeout)
  assert.deepEqual(fake.events, ['eof'])
  assert.deepEqual(fake.recorded.map(call => call.method), ['initialize'])
})

test('timeout preserves partial output and diagnostics and disposes the child automatically', async () => {
  const fake = createFakeAcp({
    async onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } })
      api.update({ sessionUpdate: 'tool_call', toolCallId: 'tool' })
      await api.cancelled
      return 'cancelled'
    },
  })
  const controller = new AbortController()
  const run = await startAcpRun(request(controller.signal), spec(fake))
  controller.abort(new AcpTimeoutError('fake', 123))
  const result = await run.result
  assert.equal(result.stopReason, 'aborted')
  assert.equal(textOf(result), 'partial')
  assert.equal(result.diagnostic, 'ACP fake timed out after 123 ms; 1 tool call(s) observed')
  await nextTurn()
  assert.deepEqual(fake.events, ['eof'])
  await run.dispose()
  assert.equal(fake.recorded.filter(call => call.method === 'session/cancel').length, 1)
  assert.deepEqual(fake.events, ['eof'])
})

test('an already disposing run keeps its original cancellation reason when the budget expires', async () => {
  const fake = createFakeAcp({
    async onPrompt(_params, api) {
      await api.cancelled
      return 'cancelled'
    },
  })
  const controller = new AbortController()
  const run = await startAcpRun(request(controller.signal), spec(fake))
  const disposal = run.dispose()
  controller.abort(new AcpTimeoutError('fake', 123))
  const result = await run.result
  assert.equal(result.stopReason, 'aborted')
  assert.equal(result.diagnostic, 'ACP run ended with aborted')
  await disposal
  assert.deepEqual(fake.events, ['eof'])
})

for (const reason of ['configuration', 'timeout', 'cancellation'] as const) {
  test(`a ${reason} startup failure retains its cause and reports failed rollback`, async () => {
    const controller = new AbortController()
    const timeout = new AcpTimeoutError('fixture', 80)
    const fake = createFakeAcp({
      configOptions: configOptions(),
      waitForExitError: new Error('private operating system detail'),
      onInitialize() {
        if (reason === 'timeout') controller.abort(timeout)
        if (reason === 'cancellation') controller.abort()
      },
    })
    const originalMessage = reason === 'configuration' ? /"missing" is not offered/u
      : reason === 'timeout' ? /timed out after 80 ms/u : /cancelled before it started/u
    await assert.rejects(startAcpRun(request(controller.signal), spec(fake, { model: 'missing' })), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, originalMessage)
      assert.match(error.message, /could not verify ACP agent process range exited/u)
      assert.doesNotMatch(error.message, /private operating system detail/u)
      const diagnostic = startupCleanupDiagnostic(new Error('host startup failed', { cause: error }))
      assert.equal(diagnostic, 'ACP startup cleanup failed: could not verify ACP agent process range exited during teardown')
      assert.ok(error.cause instanceof Error)
      assert.equal(startupCleanupDiagnostic(error.cause), undefined)
      assert.match(error.cause.message, originalMessage)
      assert.doesNotMatch(error.cause.message, /cleanup|teardown/u)
      if (reason === 'timeout') {
        assert.ok(error instanceof AcpTimeoutError)
        assert.equal(error.cause, timeout)
      } else {
        assert.equal(error.name, 'AcpError')
        assert.equal((error as { stage?: string }).stage, reason === 'configuration' ? 'configuration' : 'spawn')
      }
      return true
    })
    assert.deepEqual(fake.events, ['eof', 'terminate'])
    assert.equal(fake.recorded.some(call => call.method === 'session/prompt'), false)
  })
}

test('replaces an unexpected process cleanup exception with a safe caller diagnostic', async () => {
  const fake = createFakeAcp({ protocolVersion: 2, exitsOnEof: false })
  await assert.rejects(startAcpRun(request(new AbortController().signal), spec(fake, {
    spawn(launch: Parameters<typeof fake.spawn>[0]) {
      const child = fake.spawn(launch)
      return {
        ...child,
        terminate() {
          child.terminate()
          throw new Error('private process detail')
        },
      }
    },
  })), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /protocol version 1/u)
    assert.equal(startupCleanupDiagnostic(error), 'ACP startup cleanup failed: could not verify ACP agent process exit')
    assert.doesNotMatch(error.message, /private process detail/u)
    return true
  })
  assert.deepEqual(fake.events, ['eof', 'terminate'])
})

test('does not cancel a session that never received a prompt', async () => {
  const fake = createFakeAcp({ configOptions: configOptions() })
  await assert.rejects(
    () => startAcpRun(request(new AbortController().signal), spec(fake, { model: 'missing' })),
    /"missing" is not offered/u,
  )
  assert.equal(fake.recorded.some((entry) => entry.method === 'session/cancel'), false)
})

test('escalates when direct child exits on EOF but managed range still has a descendant', async () => {
  const fake = createFakeAcp({ survivingDescendantOnEof: true })
  const run = await startAcpRun(
    request(new AbortController().signal),
    spec(fake, { disposeEofGraceMs: 25, disposeGraceMs: 25 }),
  )
  await run.result
  await run.dispose()
  assert.deepEqual(fake.events, ['eof', 'terminate'])
})

test('waits through a SIGKILL reaping window after disposeGraceMs on escalation', async () => {
  const fake = createFakeAcp({
    exitsOnEof: false,
    rangeExitDelayAfterTerminateMs: 55,
  })
  const run = await startAcpRun(
    request(new AbortController().signal),
    spec(fake, { disposeEofGraceMs: 20, disposeGraceMs: 25 }),
  )
  await run.result
  await run.dispose()
  assert.deepEqual(fake.events, ['eof', 'terminate'])
})

test('rejects dispose when waitForExit reports the range never quiesced', async () => {
  const diagnostics: string[] = []
  const fake = createFakeAcp({ exitsOnEof: false, neverQuiesces: true })
  const run = await startAcpRun(
    request(new AbortController().signal),
    spec(fake, {
      disposeEofGraceMs: 20,
      disposeGraceMs: 20,
      onDiagnostic: (message: string) => { diagnostics.push(message) },
    }),
  )
  await run.result
  await assert.rejects(
    () => run.dispose(),
    /process range did not exit within the teardown grace period/u,
  )
  assert.deepEqual(fake.events, ['eof', 'terminate'])
  assert.ok(diagnostics.some((line) => line.includes('did not exit within the teardown grace period')))
})

test('rejects dispose when waitForExit throws an observation error', async () => {
  const fake = createFakeAcp({
    exitsOnEof: false,
    waitForExitError: new Error('cgroup handle lost'),
  })
  const run = await startAcpRun(
    request(new AbortController().signal),
    spec(fake, { disposeEofGraceMs: 20, disposeGraceMs: 20 }),
  )
  await run.result
  await assert.rejects(
    () => run.dispose(),
    /could not verify ACP agent process range exited/u,
  )
  assert.deepEqual(fake.events, ['eof', 'terminate'])
})

test('bounds the wait for a cancelled prompt and reserves time for EOF within the teardown budget', { timeout: 2_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let sendLatePermission!: () => Promise<unknown>
  let writes!: () => number
  const fake = createFakeAcp({
    exitsOnEof: false,
    onPrompt(_params, api) {
      sendLatePermission = () => api.requestPermission({ sessionId: 'sess-test', options: [] })
      return new Promise(() => {})
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, {
    disposeEofGraceMs: 40,
    spawn(spec: Parameters<typeof fake.spawn>[0]) {
      const child = fake.spawn(spec)
      const write = t.mock.method(child.stdin!, 'write')
      writes = () => write.mock.callCount()
      return child
    },
  }))
  const disposal = run.dispose()
  assert.equal((await run.result).stopReason, 'aborted')
  await nextTurn()
  assert.deepEqual(fake.events, [])
  t.mock.timers.tick(20)
  await nextTurn()
  assert.deepEqual(fake.events, ['eof'])
  const writesAtEof = writes()
  void sendLatePermission()
  t.mock.timers.tick(19)
  await nextTurn()
  assert.equal(writes(), writesAtEof, 'a permission reply attempted to write after EOF')
  assert.deepEqual(fake.events, ['eof'])
  t.mock.timers.tick(1)
  await disposal
  assert.deepEqual(fake.events, ['eof', 'terminate'])
})

test('ends stdin when a cancelling agent closes ACP stdout without replying to the prompt', { timeout: 2_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fake = createFakeAcp({
    async onPrompt(_params, api) {
      await api.cancelled
      api.closeOutput()
      return new Promise(() => {})
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake))
  await run.dispose()
  assert.equal((await run.result).stopReason, 'aborted')
  assert.deepEqual(fake.events, ['eof'])
})

test('direct dispose deterministically cancels and settles result as aborted', async () => {
  const fake = createFakeAcp({
    exitsOnEof: false,
    onPrompt: async (_params, api) => {
      await api.cancelled
      // Keep the prompt open to prove dispose settles result locally without waiting for a response.
      await new Promise(() => {})
      return 'cancelled'
    },
  })
  const run = await startAcpRun(
    request(new AbortController().signal),
    spec(fake, { disposeEofGraceMs: 30, disposeGraceMs: 25 }),
  )
  await new Promise((resolve) => setImmediate(resolve))
  const disposePromise = run.dispose()
  const result = await run.result
  await disposePromise
  assert.equal(result.stopReason, 'aborted')
  assert.equal(fake.recorded.filter((entry) => entry.method === 'session/cancel').length, 1)
})

test('does not hang when startup signal aborts between initialize and session/new', async () => {
  const controller = new AbortController()
  const fake = createFakeAcp({
    silentSessionNew: true,
    onInitialize: () => { controller.abort() },
  })
  await assert.rejects(
    () => startAcpRun(request(controller.signal), spec(fake, { disposeEofGraceMs: 20, disposeGraceMs: 20 })),
    /cancelled before it started/u,
  )
})

test('handles async stdin write errors without crashing or hanging', async () => {
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
  const fake = createFakeAcp({
    silentInitialize: true,
    stdinErrorOnWrite: epipe,
  })
  await assert.rejects(
    () => startAcpRun(request(new AbortController().signal), spec(fake, { disposeEofGraceMs: 20, disposeGraceMs: 20 })),
    /could not write to the ACP agent stdin \(EPIPE\)/u,
  )
})

test('classifies async spawn ENOENT even when stdout closes first', async () => {
  const enoent = Object.assign(new Error('spawn missing-acp ENOENT'), { code: 'ENOENT' })
  const fake = createFakeAcp({
    asyncSpawnError: enoent,
    closeStdoutBeforeSpawnError: true,
  })
  await assert.rejects(
    () => startAcpRun(
      request(new AbortController().signal),
      spec(fake, { command: 'missing-acp', disposeEofGraceMs: 50, disposeGraceMs: 20 }),
    ),
    /could not start ACP agent "missing-acp": command or working directory not found \(ENOENT\)/u,
  )
})

test('classifies sync and async spawn EACCES instead of masking as stream close', async () => {
  const eacces = Object.assign(new Error('spawn locked-acp EACCES'), { code: 'EACCES' })
  const fake = createFakeAcp({ asyncSpawnError: eacces })
  await assert.rejects(
    () => startAcpRun(
      request(new AbortController().signal),
      spec(fake, { command: 'locked-acp', disposeEofGraceMs: 50, disposeGraceMs: 20 }),
    ),
    /could not start ACP agent "locked-acp": permission denied \(EACCES\)/u,
  )

  await assert.rejects(
    () => startAcpRun(
      request(new AbortController().signal),
      spec(fake, {
        command: 'locked-acp',
        spawn: () => { throw eacces },
      }),
    ),
    /permission denied \(EACCES\)/u,
  )
})

test('responds to string JSON-RPC request IDs and selects reject_once under reject policy', async () => {
  let outcome: unknown
  const fake = createFakeAcp({
    onPrompt: async (_params, api) => {
      outcome = await api.requestPermission({
        sessionId: 'sess-test',
        toolCall: { toolCallId: 'call-str', title: 'Write file' },
        options: [
          { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
        ],
      }, 'req-perm-string-1')
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'handled' } })
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, { permission: 'reject' }))
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.deepEqual(outcome, { outcome: { outcome: 'selected', optionId: 'reject-1' } })
    assert.equal(textOf(result), 'handled')
  } finally {
    await run.dispose()
  }
})

test('prefers allow_once under allow policy', async () => {
  let allowedOutcome: unknown
  const allowFake = createFakeAcp({
    onPrompt: async (_params, api) => {
      allowedOutcome = await api.requestPermission({
        sessionId: 'sess-test',
        toolCall: { toolCallId: 'call-allow', title: 'Run tool' },
        options: [
          { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        ],
      })
      return 'end_turn'
    },
  })
  const allowRun = await startAcpRun(request(new AbortController().signal), spec(allowFake, { permission: 'allow' }))
  try {
    const result = await allowRun.result
    assert.equal(result.stopReason, 'completed')
    assert.deepEqual(allowedOutcome, { outcome: { outcome: 'selected', optionId: 'allow-once' } })
  } finally {
    await allowRun.dispose()
  }
})

const reviewOptions = [
  { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
  { optionId: 'no', name: 'Reject', kind: 'reject_once' },
]

test('one-shot ask forwards cached tool details and counts only denied answers', async () => {
  const outcomes: unknown[] = []
  let command: string | undefined
  const fake = createFakeAcp({
    async onPrompt(_params, api) {
      api.update({
        sessionUpdate: 'tool_call', toolCallId: 'build', kind: 'execute', title: 'Build',
        rawInput: { command: 'npm run build' },
      })
      for (const toolCallId of ['build', 'write', 'invalid', 'cancel', 'failed']) {
        outcomes.push(await api.requestPermission({ toolCall: { toolCallId }, options: reviewOptions }))
      }
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, {
    permission: 'ask',
    async onPermission(entry: { toolCallId?: string; command?: string }) {
      switch (entry.toolCallId) {
        case 'build':
          command = entry.command
          return 'yes'
        case 'write': return 'no'
        case 'invalid': return 'unoffered'
        case 'failed': throw new Error('review unavailable')
        default: return undefined
      }
    },
  }))
  try {
    const result = await run.result
    assert.equal(command, 'npm run build')
    assert.deepEqual(outcomes, [
      { outcome: { outcome: 'selected', optionId: 'yes' } },
      { outcome: { outcome: 'selected', optionId: 'no' } },
      ...Array(3).fill({ outcome: { outcome: 'cancelled' } }),
    ])
    assert.match(result.diagnostic ?? '', /4 permission request\(s\) denied/u)
  } finally {
    await run.dispose()
  }
})

test('one-shot ask without a reviewer fails closed even when the peer offers rejection', async () => {
  let outcome: unknown
  const fake = createFakeAcp({
    async onPrompt(_params, api) {
      outcome = await api.requestPermission({ options: reviewOptions })
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, { permission: 'ask' }))
  try {
    assert.match((await run.result).diagnostic ?? '', /1 permission request\(s\) denied/u)
    assert.deepEqual(outcome, { outcome: { outcome: 'cancelled' } })
  } finally {
    await run.dispose()
  }
})

test('one-shot ask skips ambiguous options and requests outside the live prompt', async () => {
  let reviews = 0
  const replies: Promise<unknown>[] = []
  const fake = createFakeAcp({
    async onPrompt(_params, api) {
      for (const options of [[], reviewOptions.map(option => ({ ...option, optionId: 'yes' }))]) {
        const reply = api.requestPermission({ options })
        replies.push(reply)
        await reply
      }
      return 'end_turn'
    },
    afterPromptResponse(api) {
      replies.push(api.requestPermission({ options: reviewOptions }))
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, {
    permission: 'ask',
    async onPermission() {
      reviews += 1
      return 'yes'
    },
  }))
  try {
    assert.match((await run.result).diagnostic ?? '', /2 permission request\(s\) denied/u)
    assert.equal(reviews, 0)
    assert.deepEqual(await Promise.all(replies), Array(3).fill({ outcome: { outcome: 'cancelled' } }))
  } finally {
    await run.dispose()
  }
})

test('one-shot ask withdraws only the cancelled review and ignores its late answer', async () => {
  const signals: AbortSignal[] = []
  const answer = deferred<string>()
  let outcomes: unknown[] = []
  const fake = createFakeAcp({
    async onPrompt(_params, api) {
      const pending = [1, 2].map(id => api.requestPermission({ options: reviewOptions }, id))
      await nextTurn()
      api.cancelRequest(1)
      answer.resolve('yes')
      outcomes = await Promise.all(pending)
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, {
    permission: 'ask',
    onPermission(_entry: unknown, signal: AbortSignal) {
      signals.push(signal)
      return answer.promise
    },
  }))
  try {
    const result = await run.result
    assert.deepEqual(signals.map(signal => signal.aborted), [true, false])
    assert.deepEqual(outcomes, [
      { code: -32800, message: 'Request cancelled' },
      { outcome: { outcome: 'selected', optionId: 'yes' } },
    ])
    assert.equal(result.diagnostic, undefined)
  } finally {
    await run.dispose()
  }
})

for (const finish of ['abort', 'complete'] as const) {
  test(`one-shot ask closes unanswered reviews on prompt ${finish}`, async () => {
    const controller = new AbortController()
    let signal: AbortSignal | undefined
    let reply: Promise<unknown> | undefined
    const fake = createFakeAcp({
      async onPrompt(_params, api) {
        reply = api.requestPermission({ options: reviewOptions })
        await nextTurn()
        if (finish === 'abort') controller.abort()
        return 'end_turn'
      },
    })
    const run = await startAcpRun(request(controller.signal), spec(fake, {
      permission: 'ask',
      onPermission(_entry: unknown, pending: AbortSignal) {
        signal = pending
        return new Promise(() => {})
      },
    }))
    try {
      const result = await run.result
      assert.equal(result.stopReason, finish === 'abort' ? 'aborted' : 'completed')
      assert.ok(signal?.aborted)
      assert.deepEqual(await reply, { outcome: { outcome: 'cancelled' } })
      assert.doesNotMatch(result.diagnostic ?? '', /denied/u)
    } finally {
      await run.dispose()
    }
  })
}

for (const [delivery, disposeEofGraceMs] of [
  ['already received', 1], ['already received', 500], ['delayed until after dispose starts', 500],
] as const) {
  test(`delivers a cancelled permission reply for a request ${delivery} with ${disposeEofGraceMs} ms grace`, async () => {
    let sendPermission!: () => void
    let outcome: unknown
    let eventsAtPromptReply: string[] | undefined
    const fake = createFakeAcp({
      async onPrompt(_params, api) {
        const reply = new Promise<unknown>(resolve => {
          sendPermission = () => resolve(api.requestPermission({
            sessionId: 'sess-test',
            toolCall: { toolCallId: 'call-late', title: 'Late request during cancel' },
            options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
          }, 'perm-during-cancel'))
        })
        if (delivery !== 'already received') {
          await api.cancelled
          await nextTurn()
          sendPermission()
        }
        outcome = await reply
        await nextTurn()
        eventsAtPromptReply = [...fake.events]
        return 'cancelled'
      },
    })
    const controller = new AbortController()
    const run = await startAcpRun(request(controller.signal), spec(fake, { permission: 'allow', disposeEofGraceMs }))
    if (delivery === 'already received') {
      // The pipe dispatches the request now. Cancel before its reply microtask.
      sendPermission()
    } else {
      controller.abort()
      assert.equal((await run.result).stopReason, 'aborted')
    }
    const disposal = run.dispose()
    assert.equal((await run.result).stopReason, 'aborted')
    await disposal
    assert.deepEqual(outcome, { outcome: { outcome: 'cancelled' } })
    if (disposeEofGraceMs > 1) assert.deepEqual(eventsAtPromptReply, [])
    assert.deepEqual(fake.events, ['eof'])
    assert.equal(fake.recorded.filter(call => call.method === 'session/cancel').length, 1)
  })
}

test('shows sign-in hint only for auth-required (-32000) errors in applicable stages', async () => {
  const authMethods = [{ id: 'oauth', name: 'OAuth Login' }]

  const authSessionFake = createFakeAcp({
    authMethods,
    sessionNewError: { code: -32000, message: 'Authentication required' },
  })
  await assert.rejects(
    () => startAcpRun(request(new AbortController().signal), spec(authSessionFake)),
    /rejected session setup \(ACP code -32000\); sign in with the agent first \(OAuth Login\)/u,
  )

  const invalidParamsSessionFake = createFakeAcp({
    authMethods,
    sessionNewError: { code: -32602, message: 'Invalid params' },
  })
  await assert.rejects(
    () => startAcpRun(request(new AbortController().signal), spec(invalidParamsSessionFake)),
    (error: unknown) => error instanceof Error
      && /rejected session setup \(ACP code -32602\)$/u.test(error.message),
  )

  const configStageFake = createFakeAcp({
    authMethods,
    configOptions: configOptions(),
    setConfigError: { code: -32000, message: 'Unexpected code during config' },
  })
  await assert.rejects(
    () => startAcpRun(request(new AbortController().signal), spec(configStageFake, { model: 'model-b' })),
    (error: unknown) => error instanceof Error
      && /rejected session configuration \(ACP code -32000\)$/u.test(error.message),
  )

  const promptAuthFake = createFakeAcp({
    authMethods,
    promptError: { code: -32000, message: 'Authentication required' },
  })
  const promptAuthRun = await startAcpRun(request(new AbortController().signal), spec(promptAuthFake))
  try {
    const result = await promptAuthRun.result
    assert.equal(result.stopReason, 'error')
    assert.match(result.diagnostic ?? '', /code -32000\); sign in with the agent first \(OAuth Login\)/u)
  } finally {
    await promptAuthRun.dispose()
  }

  const promptOtherFake = createFakeAcp({
    authMethods,
    promptError: { code: -32603, message: 'Internal error' },
  })
  const promptOtherRun = await startAcpRun(request(new AbortController().signal), spec(promptOtherFake))
  try {
    const result = await promptOtherRun.result
    assert.equal(result.stopReason, 'error')
    assert.equal(result.diagnostic, 'ACP prompt failed (code -32603)')
  } finally {
    await promptOtherRun.dispose()
  }
})

test('bounds streamed output during accumulation and ignores updates from other sessions', async () => {
  const fake = createFakeAcp({
    sessionId: 'sess-primary',
    onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WRONG-SESSION' } }, 'sess-other')
      api.update({ sessionUpdate: 'tool_call', toolCallId: 'foreign' }, 'sess-other')
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '123456' } })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '7890abcdef' } })
      return 'end_turn'
    },
  })
  const run = await startAcpRun(
    request(new AbortController().signal),
    spec(fake, { maxOutputChars: 10 }),
  )
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), '1234567890\n[truncated 6 characters]')
  } finally {
    await run.dispose()
  }
})

test('extracts the final anonymous text after a tool call with a fresh output budget', async () => {
  const fake = createFakeAcp({
    onPrompt(_params, api) {
      const text = (value: string) => api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
      text('checking')
      api.update({ sessionUpdate: 'tool_call', toolCallId: 'read', status: 'pending' })
      api.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed' })
      text('FI')
      api.update({ sessionUpdate: 'usage_update', used: 12, size: 100 })
      api.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', title: 'Read complete' })
      text('NAL')
      api.update({ sessionUpdate: 'tool_call', toolCallId: 'last' })
      text('')
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, { maxOutputChars: 8 }))
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), 'FINAL')
  } finally {
    await run.dispose()
  }
})

test('keeps chunks with the same messageId together across tool activity and trailing empty text', async () => {
  const fake = createFakeAcp({
    onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', messageId: 'same', content: { type: 'text', text: 'FI' } })
      api.update({ sessionUpdate: 'tool_call', toolCallId: 'read' })
      api.update({ sessionUpdate: 'agent_message_chunk', messageId: 'same', content: { type: 'text', text: 'NAL' } })
      api.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed' })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } })
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake))
  try {
    assert.equal(textOf(await run.result), 'FINAL')
  } finally {
    await run.dispose()
  }
})

test('keeps the last non-empty assistant message when messageId changes', async () => {
  const fake = createFakeAcp({
    onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Let me check...' } })
      api.update({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'Final ' } })
      api.update({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'answer.' } })
      // A trailing empty message (for example usage-only or blank) must not wipe out m2.
      api.update({ sessionUpdate: 'agent_message_chunk', messageId: 'm3', content: { type: 'text', text: '' } })
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake))
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), 'Final answer.')
  } finally {
    await run.dispose()
  }
})

test('reports max_turn_requests explicitly and sends package.json version in clientInfo', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  const fake = createFakeAcp({
    onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } })
      return 'max_turn_requests'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake))
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'error')
    assert.equal(textOf(result), 'partial')
    assert.match(result.diagnostic ?? '', /max_turn_requests/u)
    const init = fake.recorded.find((entry) => entry.method === 'initialize')
    const clientInfo = (init?.params as { clientInfo?: { version?: string } } | undefined)?.clientInfo
    assert.equal(clientInfo?.version, pkg.version)
  } finally {
    await run.dispose()
  }
})

test('reports a clean error when sessionOptions are requested but agent advertises none', async () => {
  const fake = createFakeAcp({ configOptions: [] })
  await assert.rejects(
    () => startAcpRun(request(new AbortController().signal), spec(fake, { sessionOptions: { mode: 'auto' } })),
    /does not advertise any session options \(requested "mode"\)/u,
  )
})

test('truncates diagnostics within 4096 UTF-8 bytes without splitting multibyte sequences', () => {
  const cjk = '中'.repeat(2_000)
  const truncatedCjk = safeDiagnostic(cjk)
  assert.ok(Buffer.byteLength(truncatedCjk, 'utf8') <= 4_096)
  assert.ok(truncatedCjk.endsWith('\n[diagnostic truncated]'))
  assert.equal(truncatedCjk.includes('\uFFFD'), false)

  const emoji = '🚀'.repeat(1_500)
  const truncatedEmoji = safeDiagnostic(emoji)
  assert.ok(Buffer.byteLength(truncatedEmoji, 'utf8') <= 4_096)
  assert.ok(truncatedEmoji.endsWith('\n[diagnostic truncated]'))
  assert.equal(truncatedEmoji.includes('\uFFFD'), false)

  const exact = 'a'.repeat(4_096)
  assert.equal(safeDiagnostic(exact), exact)
})

test('teardownMode detach closes stdin without terminating on normal exit, but force-kills on timeout', async () => {
  // Normal completion with an attached external daemon process group: stdin EOF only, no terminate, no AcpCleanupError.
  const detachNormal = createFakeAcp({
    exitsOnEof: false,
    survivingDescendantOnEof: true,
    neverQuiesces: true,
    onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'detached ok' } })
      return 'end_turn'
    },
  })
  const normalRun = await startAcpRun(
    request(new AbortController().signal),
    spec(detachNormal, { teardownMode: 'detach', disposeEofGraceMs: 25, disposeGraceMs: 25 }),
  )
  const normalResult = await normalRun.result
  assert.equal(normalResult.stopReason, 'completed')
  assert.equal(textOf(normalResult), 'detached ok')
  await normalRun.dispose()
  assert.deepEqual(detachNormal.events, ['eof'])

  // Delegation timeout (AcpTimeoutError abort): must escalate and terminate the hung bridge process.
  const detachTimeout = createFakeAcp({
    exitsOnEof: false,
    survivingDescendantOnEof: true,
    onPrompt(_params, api) {
      return new Promise(() => {
        void api.cancelled
      })
    },
  })
  const controller = new AbortController()
  const timedRun = await startAcpRun(
    request(controller.signal),
    spec(detachTimeout, { teardownMode: 'detach', disposeEofGraceMs: 25, disposeGraceMs: 25 }),
  )
  controller.abort(new AcpTimeoutError('delegation timed out after 50ms'))
  const timedResult = await timedRun.result
  assert.equal(timedResult.stopReason, 'aborted')
  assert.match(timedResult.diagnostic ?? '', /timed out/u)
  await timedRun.dispose()
  assert.ok(detachTimeout.events.includes('terminate'), `expected terminate on timeout, got ${JSON.stringify(detachTimeout.events)}`)
})

test('one-shot delegation omits elicitation capability and declines elicitation/create without blocking', async () => {
  let outcome: unknown
  const fake = createFakeAcp({
    onPrompt: async (_params, api) => {
      outcome = await api.requestElicitation({
        mode: 'form',
        message: 'Ask user during delegation',
        requestedSchema: {
          type: 'object',
          properties: { choice: { type: 'string', enum: ['a', 'b'] } },
        },
      })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'continued' } })
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake))
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.equal(textOf(result), 'continued')
    assert.deepEqual(outcome, { action: 'decline' })
    const init = fake.recorded.find(call => call.method === 'initialize')
    assert.equal((init?.params as { clientCapabilities?: { elicitation?: unknown } })?.clientCapabilities?.elicitation, undefined)
  } finally {
    await run.dispose()
  }
})

test('one-shot delegation forwards mcpServers and additionalDirectories with required flag enforcement', async () => {
  const fake = createFakeAcp({
    mcpCapabilities: { http: true },
    sessionCapabilities: { additionalDirectories: true },
    onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, {
    mcpServers: [
      { type: 'stdio', name: 'local', command: 'node', args: ['srv.js'], env: { KEY: 'v' } },
      { type: 'http', name: 'docs', url: 'https://mcp.example.com', headers: { 'X-T': '1' } },
    ],
    additionalDirectories: ['/tmp/shared', 'extra'],
    additionalDirectoriesRequired: true,
  }))
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    const sessionNewParams = fake.recorded.find(call => call.method === 'session/new')?.params as Record<string, unknown>
    assert.deepEqual(sessionNewParams.additionalDirectories, ['/tmp/shared', '/tmp/acp-workspace/extra'])
    assert.deepEqual(sessionNewParams.mcpServers, [
      { name: 'local', command: 'node', args: ['srv.js'], env: [{ name: 'KEY', value: 'v' }] },
      { type: 'http', name: 'docs', url: 'https://mcp.example.com', headers: [{ name: 'X-T', value: '1' }] },
    ])
  } finally {
    await run.dispose()
  }

  const unsupported = createFakeAcp({})
  await assert.rejects(
    () => startAcpRun(request(new AbortController().signal), spec(unsupported, {
      additionalDirectories: ['/tmp/shared'],
      additionalDirectoriesRequired: true,
    })),
    /additionalDirectories/u,
  )
})

test('cancels coalesced pre-microtask permission request via $/cancel_request without counting denial', async () => {
  let permOutcome: unknown
  const fake = createFakeAcp({
    onPrompt: async (_params, api) => {
      const pending = api.requestPermission({
        sessionId: 'sess-test',
        toolCall: { toolCallId: 'tc-race', title: 'Race op' },
        options: [{ optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
      }, 77)
      api.cancelRequest(77)
      permOutcome = await pending
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } })
      return 'end_turn'
    },
  })
  const run = await startAcpRun(request(new AbortController().signal), spec(fake, { permission: 'reject' }))
  try {
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.deepEqual(permOutcome, { code: -32800, message: 'Request cancelled' })
    assert.equal(result.diagnostic, undefined)
  } finally {
    await run.dispose()
  }
})

test('advertises session.configOptions.boolean on initialize and parses promptCapabilities', async t => {
  const configured = createFakeAcp({
    promptCapabilities: { image: true, embeddedContext: true },
  })
  const proc = await AcpSessionProcess.start({
    kind: 'new',
    clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp',
    args: [],
    env: {},
    cwd: '/tmp/acp-workspace',
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    spawn: configured.spawn,
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  t.after(() => proc.dispose())

  const init = configured.recorded.find(call => call.method === 'initialize')
  const caps = (init?.params as { clientCapabilities?: Record<string, unknown> })?.clientCapabilities
  assert.deepEqual(caps?.session, { configOptions: { boolean: {} } })
  assert.deepEqual(proc.promptCapabilities, { image: true, audio: false, embeddedContext: true })

  const defaulted = createFakeAcp({})
  const proc2 = await AcpSessionProcess.start({
    kind: 'new',
    clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp',
    args: [],
    env: {},
    cwd: '/tmp/acp-workspace',
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    spawn: defaulted.spawn,
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  t.after(() => proc2.dispose())
  assert.deepEqual(proc2.promptCapabilities, { image: false, audio: false, embeddedContext: false })
})

test('AcpConnection.request rejects pre-aborted signals, clears pending on abort, and emits $/cancel_request except initialize', async () => {
  const toChild = new PassThrough()
  const fromChild = new PassThrough()
  const sent: Record<string, unknown>[] = []
  toChild.on('data', chunk => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim() !== '') sent.push(JSON.parse(line) as Record<string, unknown>)
    }
  })
  const conn = new AcpConnection(toChild, fromChild, () => {}, () => {})
  try {
    // Pre-aborted signal rejects before writing anything.
    await assert.rejects(
      conn.request('session/set_mode', { modeId: 'x' }, undefined, AbortSignal.abort(new Error('already aborted'))),
      /already aborted/u,
    )
    assert.equal(sent.length, 0)
    assert.equal(conn.hasPendingRequest('session/set_mode'), false)

    // Aborting initialize clears pending without emitting $/cancel_request.
    const initAbort = new AbortController()
    const initReq = conn.request('initialize', { protocolVersion: 1 }, undefined, initAbort.signal)
    assert.equal(conn.hasPendingRequest('initialize'), true)
    initAbort.abort(new Error('init timeout'))
    await assert.rejects(initReq, /init timeout/u)
    assert.equal(conn.hasPendingRequest('initialize'), false)
    assert.equal(sent.some(msg => msg.method === '$/cancel_request'), false)

    // Aborting other RPCs clears pending and emits $/cancel_request with matching requestId.
    const rpcAbort = new AbortController()
    const rpcReq = conn.request('session/set_config_option', { configId: 'mode', value: 'plan' }, undefined, rpcAbort.signal)
    assert.equal(conn.hasPendingRequest('session/set_config_option'), true)
    rpcAbort.abort(new Error('rpc timeout'))
    await assert.rejects(rpcReq, /rpc timeout/u)
    assert.equal(conn.hasPendingRequest('session/set_config_option'), false)
    const cancelMsg = sent.find(msg => msg.method === '$/cancel_request')
    const rpcMsg = sent.find(msg => msg.method === 'session/set_config_option')
    assert.deepEqual(cancelMsg?.params, { requestId: rpcMsg?.id })
  } finally {
    conn.close()
  }
})

test('AcpSessionProcess outbound RPC timeouts emit $/cancel_request and session/resume sends mcpServers: []', async t => {
  // session/resume always passes mcpServers: [] when none are configured.
  const resumeFake = createFakeAcp({ sessionCapabilities: { resume: true } })
  const resumed = await AcpSessionProcess.start({
    kind: 'resume',
    clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp',
    args: [],
    env: {},
    cwd: '/tmp/acp-workspace',
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    spawn: resumeFake.spawn,
    resumeSessionId: 'sess-existing',
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  t.after(() => resumed.dispose())
  const resumeParams = resumeFake.recorded.find(call => call.method === 'session/resume')?.params as Record<string, unknown>
  assert.deepEqual(resumeParams.mcpServers, [])

  // Hung setConfigOption, deleteSession, and steer time out and send $/cancel_request.
  const slowFake = createFakeAcp({
    configOptions: [{ id: 'mode', type: 'select', currentValue: 'a', options: [{ value: 'a' }, { value: 'b' }] }],
    sessionCapabilities: { delete: true },
    steering: true,
    silentSetConfig: true,
    silentDeleteSession: true,
    silentSteer: true,
    onPrompt: async (_params, api) => {
      await api.cancelled
      return 'cancelled'
    },
  })
  const slow = await AcpSessionProcess.start({
    kind: 'new',
    clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp',
    args: [],
    env: {},
    cwd: '/tmp/acp-workspace',
    startupTimeoutMs: 40,
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    spawn: slowFake.spawn,
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  t.after(() => slow.dispose())

  await assert.rejects(() => slow.setConfigOption('mode', 'b'), /timed out/u)
  await assert.rejects(() => slow.deleteSession(), /timed out/u)
  const promptPromise = slow.promptRaw('long turn')
  await assert.rejects(() => slow.steer('nudge'), /timed out/u)
  slow.cancel()
  await promptPromise
  assert.equal(slowFake.recorded.filter(call => call.method === '$/cancel_request').length, 3)
})

test('startup handles elicitation/create and permission requests without -32601 and handles unknown elicitation types', async t => {
  let elicitValid: unknown
  let elicitBad: unknown
  let permStartup: unknown
  let unknownStartup: unknown
  const fake = createFakeAcp({
    onSessionNew: async (_params, api) => {
      elicitValid = await api.requestElicitation({
        mode: 'form',
        message: 'Startup question',
        requestedSchema: { type: 'object', properties: {} },
      })
      elicitBad = await api.requestElicitation('not-a-record' as unknown as Record<string, unknown>)
      permStartup = await api.requestPermission({
        sessionId: 'sess-test',
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      })
      unknownStartup = await api.request('custom/unknown_startup_method', {})
    },
  })
  const proc = await AcpSessionProcess.start({
    kind: 'new',
    clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp',
    args: [],
    env: {},
    cwd: '/tmp/acp-workspace',
    enableFormElicitation: true,
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    spawn: fake.spawn,
  }, {
    onUpdate() {},
    onPermission: () => false,
    onElicitation: () => false,
    onExit() {},
  }, new AbortController().signal)
  t.after(() => proc.dispose())

  assert.deepEqual(elicitValid, { action: 'decline' })
  assert.equal((elicitBad as { code?: number })?.code, -32602)
  assert.deepEqual(permStartup, { outcome: { outcome: 'cancelled' } })
  assert.equal((unknownStartup as { code?: number })?.code, -32601)

  // Live session declines unsupported property types and returns -32602 on malformed property schemas.
  let unsupportedOutcome: unknown
  let malformedOutcome: unknown
  let callbackCalls = 0
  const liveFake = createFakeAcp({
    onPrompt: async (_params, api) => {
      unsupportedOutcome = await api.requestElicitation({
        mode: 'form',
        message: 'Future field',
        requestedSchema: { type: 'object', properties: { ext: { type: '_future' } } },
      })
      malformedOutcome = await api.requestElicitation({
        mode: 'form',
        message: 'Bad field',
        requestedSchema: { type: 'object', properties: { broken: { type: 'array' } } },
      })
      return 'end_turn'
    },
  })
  const live = await AcpSessionProcess.start({
    kind: 'new',
    clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp',
    args: [],
    env: {},
    cwd: '/tmp/acp-workspace',
    enableFormElicitation: true,
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    spawn: liveFake.spawn,
  }, {
    onUpdate() {},
    onPermission: () => false,
    onElicitation: () => { callbackCalls += 1; return false },
    onExit() {},
  }, new AbortController().signal)
  t.after(() => live.dispose())
  await live.promptRaw('check elicitation')
  assert.deepEqual(unsupportedOutcome, { action: 'decline' })
  assert.equal((malformedOutcome as { code?: number })?.code, -32602)
  assert.equal(callbackCalls, 0)
})

test('extractToolFields extracts trimmed toolName and renders ACP content blocks with bare text fallback', () => {
  const fields = extractToolFields({
    name: '  Bash  ',
    title: 'Run command',
    kind: 'other',
    content: [
      { type: 'content', content: { text: 'legacy bare text' } },
      { type: 'content', content: { type: 'resource_link', uri: 'file:///a.ts', title: 'a.ts' } },
      { type: 'content', content: { type: 'image', mimeType: 'image/png' } },
    ],
  })
  assert.equal(fields.toolName, 'Bash')
  assert.equal(fields.detail, 'legacy bare text\n[Resource: a.ts](file:///a.ts)\n[Image: image/png]')

  const blankName = extractToolFields({ name: '   ', title: 'Untitled' })
  assert.equal('toolName' in blankName, false)

  const fromClaudeMeta = extractToolFields({
    title: 'Read file',
    _meta: { claudeCode: { toolName: '  Read  ' } },
  })
  assert.equal(fromClaudeMeta.toolName, 'Read')

  const fromTopMeta = extractToolFields({
    title: 'Custom',
    _meta: { toolName: 'update_steps' },
  })
  assert.equal(fromTopMeta.toolName, 'update_steps')

  const codexArrayCmd = extractToolFields({
    title: 'Run tests',
    kind: 'execute',
    rawInput: { command: ['/bin/bash', '-lc', 'npm test'] },
  })
  assert.equal(codexArrayCmd.command, 'npm test')

  const plainArrayCmd = extractToolFields({
    title: 'Echo',
    kind: 'execute',
    rawInput: { command: ['echo', 'hello', 'world'] },
  })
  assert.equal(plainArrayCmd.command, 'echo hello world')

  const invalidMeta = extractToolFields({
    title: 'Broken meta',
    _meta: { claudeCode: { toolName: 123 } },
  })
  assert.equal('toolName' in invalidMeta, false)
})
