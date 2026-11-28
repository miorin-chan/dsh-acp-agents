import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { safeDiagnostic, startAcpRun } from '../lib/acp.js'
import type { AcpRunSpec } from '../lib/acp.js'
import type { ResolvedSubagentStartRequest, SubagentResult } from '@deepseek-ai/dsh-subagent'
import { createFakeAcp } from '../fixtures/fake-agent.mts'
import type { FakeAcp } from '../fixtures/fake-agent.mts'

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
      onDiagnostic: (message) => { diagnostics.push(message) },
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

test('prefers allow_once under allow policy and answers cancelled when cancelling', async () => {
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

  let cancelledOutcome: unknown
  const cancelFake = createFakeAcp({
    onPrompt: async (_params, api) => {
      await api.cancelled
      cancelledOutcome = await api.requestPermission({
        sessionId: 'sess-test',
        toolCall: { toolCallId: 'call-late', title: 'Late request during cancel' },
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
      }, 'perm-during-cancel')
      return 'cancelled'
    },
  })
  const controller = new AbortController()
  const cancelRun = await startAcpRun(request(controller.signal), spec(cancelFake, { permission: 'allow' }))
  try {
    controller.abort()
    const result = await cancelRun.result
    await new Promise((resolve) => setTimeout(resolve, 15))
    assert.equal(result.stopReason, 'aborted')
    assert.deepEqual(cancelledOutcome, { outcome: { outcome: 'cancelled' } })
  } finally {
    await cancelRun.dispose()
  }
})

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
