import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createFakeAcp, type FakeAgentApi, type FakeAgentOptions } from '../fixtures/fake-agent.mts'
import { assertV4ToolInvariants, createMemoryNativeSessions, createMemoryStorage, deferred, makeHarness, waitUntil } from '../fixtures/session-harness.mts'
import { AcpError, AcpSessionProcess, DSH_ACP_CLIENT_INFO, normalizeConfig } from '../lib/acp-client.js'
import type { AcpSessionChangeEvent } from '../src/lib/companion.ts'
import type { AcpConfigOption, AcpPendingQuestion } from '../src/lib/session-protocol.ts'
import { AcpRuntimeSettingsStore } from '../lib/dsh/sessions/runtime-settings.js'
import { AcpSessionManager } from '../lib/dsh/sessions/manager.js'
import { SESSION_API_PREFIX } from '../lib/dsh/sessions/routes.js'
import { actionSchema, conversationDomain } from '../lib/dsh/sessions/schema.js'
import { MAX_ACTION_BODY_BYTES, NATIVE_TARGET_ID } from '../lib/session-protocol.js'

function assistantTexts(events: readonly { type: string; data: Record<string, unknown> }[]): string[] {
  const out: string[] = []
  for (const ev of events) {
    if (ev.type !== 'assistant/message') continue
    const content = ((ev.data.message as { content?: { type: string; text?: string }[] })?.content ?? [])
    for (const block of content) {
      if (block.type === 'text' && typeof block.text === 'string') out.push(block.text)
    }
  }
  return out
}

function userTexts(events: readonly { type: string; data: Record<string, unknown> }[]): string[] {
  const out: string[] = []
  for (const ev of events) {
    if (ev.type !== 'user/message') continue
    const content = (ev.data.content as { type: string; text?: string }[] | undefined) ?? []
    for (const block of content) {
      if (block.type === 'text' && typeof block.text === 'string') out.push(block.text)
    }
  }
  return out
}

function promptTextOf(params: Record<string, unknown>): string {
  const blocks = params.prompt
  if (!Array.isArray(blocks)) return ''
  return blocks.map(block => (typeof block === 'object' && block !== null && 'text' in block ? String((block as { text: unknown }).text) : '')).join('')
}

test('creates a native session-<uuid>, streams turns with tools, keeps native handle on idle hibernation, and resumes via session/load', async t => {
  const h = makeHarness(t, count => ({
    sessionId: count === 0 ? 'acp-orig-1' : 'acp-resumed-2',
    loadSession: true,
    onPrompt: async (params, api) => {
      const text = promptTextOf(params)
      api.update({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: `Thinking about ${text}` },
      })
      api.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Run tests',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'npm test' },
      })
      api.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'completed',
        content: [{ type: 'terminal', output: 'ok', exitCode: 0 }],
      })
      api.update({
        sessionUpdate: 'plan',
        entries: [
          { content: 'Run tests', status: 'completed' },
          { content: 'Ship fix', status: 'in_progress' },
        ],
      })
      api.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Reply(${String(params.sessionId)}): ${text}` },
      })
      return 'end_turn'
    },
  }), {}, { sessionIdleTimeoutMs: 60_000 })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    workspaceId: 'ws-default',
    initialPrompt: 'Hello native world',
  })
  assert.ok(id !== undefined && NATIVE_TARGET_ID.test(id))
  assert.equal(h.manager.isAcpOwned(id), true)
  assert.deepEqual(h.native.attached.get('ws-default'), [id])

  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  const session = h.native.stored.get(id)!
  assertV4ToolInvariants(session.events)
  assert.deepEqual(userTexts(session.events), ['Hello native world'])
  assert.ok(assistantTexts(session.events).some(text => text.includes('Reply(acp-orig-1): Hello native world')))
  assert.equal(h.manager.conversation(id)?.plan?.entries.length, 2)

  // Disconnect stops the ACP subprocess while keeping the native Session handle entered.
  const detachBefore = session.detachedCount
  await h.manager.act({ action: 'disconnect', id })
  assert.equal(h.manager.conversation(id)?.live, false)
  assert.equal(session.detachedCount, detachBefore)
  assert.ok(h.native.live.has(id))

  // Sending again wakes via session/load and appends Turn 2 into the same native Session.
  await h.manager.act({ action: 'prompt', id, text: 'Follow up' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle' && userTexts(session.events).length === 2)
  assertV4ToolInvariants(session.events)
  assert.ok(assistantTexts(session.events).some(text => text.includes('Follow up')))
  assert.equal(h.acps.length, 2)
  assert.ok(h.acps[1]!.recorded.some(rec => rec.method === 'session/load' && (rec.params as { sessionId?: string })?.sessionId === 'acp-orig-1'))
})

test('bridges negotiated model id, request/context, and valid PromptResponse.usage while ignoring malformed usage', async t => {
  let turn = 0
  const h = makeHarness(t, () => ({
    sessionId: 'acp-usage-1',
    loadSession: true,
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gpt-5.4',
        options: [{ value: 'gpt-5.4', name: 'GPT-5.4' }],
      },
    ],
    onPrompt: async (_params, api) => {
      turn += 1
      api.update({ sessionUpdate: 'usage_update', used: 1200, size: 200_000 })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Turn ${String(turn)} answer` } })
      if (turn === 1) {
        return {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 1000,
            outputTokens: 200,
            totalTokens: 1200,
            cachedReadTokens: 300,
            thoughtTokens: 40,
          },
        }
      }
      // Malformed/contradictory usage on Turn 2 must be dropped without breaking the turn.
      return {
        stopReason: 'end_turn',
        usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 500 },
      }
    },
  }))

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'First turn',
  })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')

  await h.manager.act({ action: 'prompt', id, text: 'Second turn' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle' && turn === 2)

  const session = h.native.stored.get(id)!
  assertV4ToolInvariants(session.events)
  const contexts = session.events.filter(ev => ev.type === 'request/context')
  assert.deepEqual(contexts.map(ev => ev.data), [
    { provider: 'acp', model: 'gpt-5.4', contextWindow: 200_000 },
  ])

  const assistants = session.events.filter(ev => ev.type === 'assistant/message')
  assert.equal(assistants.length, 2)
  assert.deepEqual((assistants[0]!.data.message as { source: unknown }).source, {
    kind: 'model',
    provider: 'acp',
    model: 'gpt-5.4',
  })
  assert.deepEqual(assistants[0]!.data.usage, {
    inputTokens: 700,
    outputTokens: 200,
    totalTokens: 1200,
    cacheReadTokens: 300,
    reasoningTokens: 40,
  })
  assert.equal(assistants[1]!.data.usage, undefined)
})

test('splits cumulative multi-step PromptResponse.usage against in-turn usage_update occupancy', async t => {
  const h = makeHarness(t, () => ({
    sessionId: 'acp-usage-split',
    loadSession: true,
    onPrompt: async (_params, api) => {
      api.update({ sessionUpdate: 'usage_update', used: 358_000, size: 1_000_000 })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Multi-step complete.' } })
      return {
        stopReason: 'end_turn',
        usage: {
          inputTokens: 3_800_000,
          outputTokens: 25_000,
          totalTokens: 3_825_000,
          cachedReadTokens: 3_572_000,
        },
      }
    },
  }))

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Run multi-step task',
  })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')

  const session = h.native.stored.get(id)!
  assertV4ToolInvariants(session.events)
  const summary = h.manager.state().conversations.find(item => item.id === id)
  assert.deepEqual(summary?.usage, { used: 358_000, size: 1_000_000 })

  const attempts = session.events.filter(ev => ev.type === 'assistant/attempt')
  assert.equal(attempts.length, 1)
  const assistant = session.events.find(ev => ev.type === 'assistant/message')
  assert.ok(assistant)
  const finalUsage = assistant.data.usage as {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    totalTokens: number
  }
  assert.equal(finalUsage.inputTokens + finalUsage.cacheReadTokens, 358_000)
  assert.equal(finalUsage.outputTokens, 25_000)
  assert.equal(finalUsage.totalTokens, 383_000)

  // Releasing to DSH records releasedPressureTokens on the persisted summary.
  await h.manager.act({ action: 'release', id, confirmedDeleteId: null })
  const releasedSummary = h.manager.state().conversations.find(item => item.id === id)
  assert.equal(releasedSummary?.released, true)
  assert.equal(releasedSummary?.releasedPressureTokens, 358_000)
})

test('splits PromptResponse.usage against trailing usage_update flushed immediately after prompt reply', async t => {
  const h = makeHarness(t, () => ({
    sessionId: 'acp-usage-trailing',
    loadSession: true,
    onPrompt: async (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Trailing done.' } })
      setImmediate(() => {
        api.update({ sessionUpdate: 'usage_update', used: 240_000, size: 1_000_000 })
      })
      return {
        stopReason: 'end_turn',
        usage: {
          inputTokens: 2_400_000,
          outputTokens: 12_000,
          totalTokens: 2_412_000,
          cachedReadTokens: 2_160_000,
        },
      }
    },
  }))

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Run trailing usage task',
  })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')

  const session = h.native.stored.get(id)!
  assertV4ToolInvariants(session.events)
  const attempts = session.events.filter(ev => ev.type === 'assistant/attempt')
  assert.equal(attempts.length, 1)
  const assistant = session.events.find(ev => ev.type === 'assistant/message')
  assert.ok(assistant)
  const finalUsage = assistant.data.usage as {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
  }
  assert.equal(finalUsage.inputTokens + finalUsage.cacheReadTokens, 240_000)
  assert.equal(finalUsage.outputTokens, 12_000)
})

test('permission approval lifecycle stays in memory, clears on cancel, and respects per-request choices', async t => {
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (_text, api) => {
      const outcome = await api.requestPermission({
        title: 'Run shell command',
        toolKind: 'execute',
        command: 'echo hi',
        options: [
          { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
        ],
      })
      api.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `outcome:${JSON.stringify(outcome)}` },
      })
      return 'end_turn'
    },
  })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Ask first',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.pendingPermission === true)

  const conv = h.manager.conversation(id)!
  assert.equal(conv.pendingPermissionRequests.length, 1)
  const req = conv.pendingPermissionRequests[0]!
  await assert.rejects(
    h.manager.act({ action: 'permission', id, requestId: req.requestId, optionId: 'non-existent' }),
  )
  await h.manager.act({ action: 'permission', id, requestId: req.requestId, optionId: 'allow-1' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.equal(h.manager.conversation(id)?.pendingPermission, false)
  assert.ok(assistantTexts(h.native.stored.get(id)!.events).some(text => text.includes('allow-1')))
})

test('mid-turn steering injects acpSteer user/message and keeps V4 tool invariants', async t => {
  let steered = ''
  const h = makeHarness(t, {
    loadSession: true,
    steering: true,
    onSteer: async params => {
      steered = promptTextOf(params)
      return { outcome: 'injected' }
    },
    onPrompt: async (_params, api) => {
      await waitUntil(() => steered !== '', 1_000)
      api.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Steered:${steered}` },
      })
      return 'end_turn'
    },
  })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Start task',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.status === 'running')
  await h.manager.act({ action: 'steer', id, text: 'Keep API compatible' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')

  const session = h.native.stored.get(id)!
  assertV4ToolInvariants(session.events)
  assert.ok(session.events.some(ev => ev.type === 'user/message' && (ev.data.source as { acpSteer?: boolean })?.acpSteer === true))
  assert.ok(assistantTexts(session.events).some(text => text.includes('Steered:Keep API compatible')))
})

test('zero-copy release hands session to DSH, persists released state, and blocks further ACP prompts', async t => {
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (text, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Done: ${text}` } })
      return 'end_turn'
    },
  })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Initial prompt',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.equal(h.manager.isAcpOwned(id), true)

  await h.manager.act({ action: 'release', id, confirmedDeleteId: null })
  assert.equal(h.manager.isAcpOwned(id), false)
  assert.equal(h.manager.conversation(id)?.released, true)
  assert.equal(h.manager.conversation(id)?.status, 'released')
  assert.deepEqual(h.native.resolvedAgents, [id])
  await assert.rejects(h.manager.act({ action: 'prompt', id, text: 'Should fail' }))

  // Persisted v2 binding retains released flag and carries no transcript entries.
  const bucket = h.domains.get(conversationDomain.name)?.tables.conversations?.[id] as Record<string, unknown>
  assert.equal(bucket.released, true)
  assert.equal('entries' in bucket, false)

  // Re-reading /transfer route confirms Route 1 endpoint is gone.
  assert.equal(h.routes.has(`${SESSION_API_PREFIX}/transfer`), false)
  assert.equal(h.routes.has(`${SESSION_API_PREFIX}/action`), true)
})

test('release refuses active or pending work until an explicit force', async t => {
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (_params, api) => {
      await api.requestPermission({
        title: 'Run shell command',
        toolKind: 'execute',
        command: 'echo hi',
        options: [
          { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
        ],
      })
      return 'end_turn'
    },
  })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Ask before running',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.pendingPermission === true)

  await assert.rejects(
    h.manager.act({ action: 'release', id, confirmedDeleteId: null }),
    /cannot hand this ACP session back to DSH while .*running.*pending-permissions/,
  )
  assert.equal(h.manager.conversation(id)?.released, undefined)

  await h.manager.act({ action: 'release', id, confirmedDeleteId: null, force: true })
  assert.equal(h.manager.conversation(id)?.released, true)
  assert.equal(h.manager.conversation(id)?.status, 'released')
  assert.deepEqual(h.native.resolvedAgents, [id])
  assertV4ToolInvariants(h.native.stored.get(id)!.events)
})

test('rename syncs session/title and external title updates mirror without loops', async t => {
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (_t, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return 'end_turn'
    },
  })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Old title',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')

  await h.manager.act({ action: 'rename', id, title: 'Renamed via ACP' })
  assert.equal(h.manager.conversation(id)?.title, 'Renamed via ACP')
  const titleEvents = h.native.stored.get(id)!.events.filter(ev => ev.type === 'session/title')
  assert.equal(titleEvents.at(-1)?.data.title, 'Renamed via ACP')

  h.manager.syncExternalTitle(id, 'Renamed in DSH sidebar')
  assert.equal(h.manager.conversation(id)?.title, 'Renamed in DSH sidebar')
})

for (const method of ['session/resume', 'session/load']) {
  test(`archive keeps the binding, closes the local writer and continues the same history via ${method}`, async t => {
    const h = makeHarness(t, count => ({
      sessionId: count === 0 ? 'original' : 'wrong-session',
      loadSession: method === 'session/load',
      sessionCapabilities: { resume: method === 'session/resume', delete: true, close: true },
      onPrompt: (params, api) => {
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Reply to ${promptTextOf(params)}` } })
        return 'end_turn'
      },
    }))
    const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Before' })
    assert.ok(id)
    await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
    await h.manager.stopForArchive(id)
    const archived = h.manager.conversation(id)!
    assert.equal(archived.live, false)
    assert.equal(archived.acpSessionId, 'original')
    assert.equal(archived.canDeleteSession, true)
    assert.equal(archived.canLoadSession, true)
    assert.equal(h.native.openWriters.has(id), false)
    const saved = h.domains.get(conversationDomain.name)!.tables.conversations![id] as Record<string, unknown>
    assert.equal(saved.acpSessionId, 'original')
    assert.equal(saved.canLoadSession, true)
    assert.equal(saved.canDeleteSession, true)
    await h.manager.restoreAfterArchive(id)
    const controller = h.ctx.get('sessionController') as { resolveAgent(sessionId: string): Promise<unknown> }
    await controller.resolveAgent(id) // The Web client opens the restored row before continuing.
    assert.equal(h.acps.length, 1)
    if (method === 'session/resume') await h.manager.act({ action: 'restart', id })
    await h.manager.act({ action: 'prompt', id, text: 'After' })
    await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
    const requests = h.acps.flatMap(fake => fake.recorded)
    assert.deepEqual(requests.filter(r => r.method === 'session/new' || r.method === 'session/delete').map(r => r.method), ['session/new'])
    assert.deepEqual(h.acps[1]!.recorded.filter(r => [method, 'session/prompt'].includes(r.method)).map(r => [r.method, (r.params as { sessionId?: string }).sessionId]), [
      [method, 'original'], ['session/prompt', 'original'],
    ])
    assert.deepEqual(userTexts(h.native.stored.get(id)!.events), ['Before', 'After'])
    assert.deepEqual(assistantTexts(h.native.stored.get(id)!.events), ['Reply to Before', 'Reply to After'])
    await h.manager.act({ action: 'release', id, confirmedDeleteId: 'original' })
    assert.equal(h.native.liveAgents.get(id)?.cachedLastTurn, 2)
  })
}

test('an immediate user prompt waits for archive shutdown before reconnecting to the original session', async t => {
  const h = makeHarness(t, { sessionId: 'original', sessionCapabilities: { resume: true, delete: true } })
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'First' })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  const shutdown = h.manager.stopForArchive(id)
  const wake = h.manager.act({ action: 'prompt', id, text: 'After' })
  await Promise.all([shutdown, wake])
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.equal(h.manager.conversation(id)?.live, true)
  assert.equal(h.acps.length, 2)
  assert.deepEqual(h.acps[1]!.recorded.filter(r => r.method.startsWith('session/')).map(r => [r.method, (r.params as { sessionId?: string }).sessionId]), [
    ['session/resume', 'original'], ['session/prompt', 'original'],
  ])
})

test('archive during a pending resume marks the wake cancelled even without an open turn', async t => {
  const h = makeHarness(t, {
    sessionId: 'original', sessionCapabilities: { resume: true, delete: true }, silentResumeSession: true,
  })
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'First' })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  await h.manager.act({ action: 'disconnect', id })
  const wake = assert.rejects(h.manager.act({ action: 'restart', id }), /cancelled/)
  await waitUntil(() => h.acps[1]?.recorded.some(r => r.method === 'session/resume') === true)
  await h.manager.stopForArchive(id)
  await wake
  const view = h.manager.conversation(id)
  assert.equal(view?.status, 'idle')
  assert.equal(view.stopReason, 'cancelled')
  assert.equal(view.acpSessionId, 'original')
  assert.equal(view.live, false)
  assert.deepEqual(h.acps[1]!.recorded.filter(r => r.method.startsWith('session/')).map(r => r.method), ['session/resume'])
  assert.deepEqual(userTexts(h.native.stored.get(id)!.events), ['First'])
})

test('archive of a running turn settles it once and never creates a replacement for an expired or memory-only session', async t => {
  for (const resumable of [true, false]) {
    const h = makeHarness(t, {
      sessionId: 'original',
      sessionCapabilities: { resume: resumable, delete: true },
      resumeSessionError: { code: -32602, message: 'expired' },
      onPrompt: async () => new Promise(() => {}),
    })
    const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'First' })
    assert.ok(id)
    await waitUntil(() => h.acps[0]?.recorded.some(r => r.method === 'session/prompt') === true)
    await Promise.all([h.manager.stopForArchive(id), h.manager.stopForArchive(id)])
    assert.equal(h.manager.conversation(id)?.live, false)
    assert.equal(h.native.openWriters.has(id), false)
    await assert.rejects(h.manager.act({ action: 'prompt', id, text: 'After' }), resumable ? /expired/ : /does not support/)
    assert.equal(h.manager.conversation(id)?.acpSessionId, 'original')
    assert.equal(h.acps.length, resumable ? 2 : 1)
    const methods = h.acps.flatMap(fake => fake.recorded.map(r => r.method))
    assert.deepEqual(methods.filter(m => ['session/new', 'session/delete', 'session/prompt'].includes(m)), ['session/new', 'session/prompt'])
    assert.equal(h.native.stored.get(id)!.events.filter(e => e.type === 'turn/end').length, 1)
    assert.deepEqual(userTexts(h.native.stored.get(id)!.events), ['First'])
  }
})

test('a persisted conversation missing its remote ID stays read-only until DSH takes over', async t => {
  const original = makeHarness(t, { loadSession: true })
  const id = await original.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'History' })
  assert.ok(id)
  await waitUntil(() => original.manager.conversation(id)?.status === 'idle')
  await original.manager.dispose()
  const binding = original.domains.get(conversationDomain.name)!.tables.conversations![id] as Record<string, unknown>
  for (const acpSessionId of [undefined, '  ']) {
    // The former archive cleanup cleared both capabilities and the ID. Also cover malformed stored IDs.
    Object.assign(binding, { acpSessionId, canLoadSession: false, canDeleteSession: acpSessionId !== undefined })
    const h = makeHarness(t, { sessionId: 'replacement', loadSession: true }, {}, {}, original.domains)
    h.native.stored.set(id, original.native.stored.get(id)!)
    await h.ready
    const service = h.manager.createCompanionService(h.ready)
    assert.equal(h.manager.conversation(id)?.hasSession, false)
    const missingId = /remote session ID/i
    await assert.rejects(h.manager.act({ action: 'prompt', id, text: 'Do not send' }), missingId)
    await assert.rejects(h.manager.act({ action: 'restart', id }), missingId)
    await assert.rejects(h.manager.act({ action: 'config', id, optionId: 'mode', value: 'plan' }), missingId)
    assert.equal(service.isAcpOwned(id), true)
    assert.deepEqual(userTexts(h.native.stored.get(id)!.events), ['History'])
    await h.manager.act({ action: 'release', id, confirmedDeleteId: null })
    assert.equal(service.isAcpOwned(id), false)
    assert.deepEqual(h.native.resolvedAgents, [id])
    assert.equal(h.acps.length, 0)
    await h.manager.dispose()
  }
})

test('an invalid initial session ID never receives a prompt and cannot trigger another session/new', async t => {
  const h = makeHarness(t, { sessionId: '   ', sessionCapabilities: { delete: true } })
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'First' })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status !== 'starting')
  assert.equal(h.manager.conversation(id)?.status, 'error')
  assert.match(h.manager.conversation(id)?.lastError ?? '', /did not return a session id/)
  await assert.rejects(h.manager.act({ action: 'prompt', id, text: 'Again' }), /remote session ID/i)
  assert.equal(h.acps.length, 1)
  assert.deepEqual(h.acps[0]!.recorded.filter(r => r.method.startsWith('session/')).map(r => r.method), ['session/new'])
})

test('recovers interrupted active bindings on reopen', async t => {
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async () => new Promise(() => {}),
  })
  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Long turn',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.status === 'running')
  await h.manager.dispose()

  const ctx2 = new Context()
  const store2 = createMemoryStorage(ctx2)
  for (const [k, v] of h.domains) store2.domains.set(k, structuredClone(v))
  const cfg = normalizeConfig({
    profiles: [{ id: 'codex', label: 'Codex', command: 'fake-codex', args: ['acp'] }],
  })
  const manager2 = new AcpSessionManager(ctx2, cfg, () => { throw new Error('unexpected spawn') })
  t.after(async () => {
    await manager2.dispose()
    await ctx2.fiber.dispose()
  })
  await manager2.open()
  const recovered = manager2.conversation(id)
  assert.equal(recovered?.status, 'error')
  assert.equal(recovered?.stopReason, 'interrupted')
})

test('action route rejects standalone deletion, fresh restart and handoff without a reviewed target', async t => {
  const h = makeHarness(t, { sessionId: 'remote', sessionCapabilities: { resume: true, delete: true } })
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Keep me' })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  const path = `${SESSION_API_PREFIX}/action`
  const post = (action: Record<string, unknown>) => h.routes.get(path)!.fetch(new Request(`http://dsh.local${path}`, {
    method: 'POST', body: JSON.stringify({ ...action, id }), headers: { 'Content-Type': 'application/json' },
  }))
  for (const action of [
    { action: 'delete' },
    { action: 'restart', fresh: true },
    { action: 'release' },
    { action: 'release', force: true },
    { action: 'release', confirmedDeleteId: '  ' },
    { action: 'release', confirmedDeleteId: 'remote', force: 'yes' },
  ]) {
    const res = await post(action)
    assert.equal(res.status, 400, JSON.stringify(action))
    assert.equal((await res.json()).error.code, 'invalid-action')
  }
  for (const confirmedDeleteId of [null, 'other-remote']) {
    const res = await post({ action: 'release', confirmedDeleteId, force: true })
    assert.equal(res.status, 409)
    assert.match((await res.json()).error.message, /confirm/i)
  }
  assert.equal(h.manager.conversation(id)?.live, true)
  assert.equal(h.manager.conversation(id)?.acpSessionId, 'remote')
  assert.deepEqual(h.native.resolvedAgents, [])
  assert.equal(h.acps.length, 1)
  assert.equal(h.acps[0]!.recorded.some(r => r.method === 'session/delete'), false)
  assert.equal((await post({ action: 'release', confirmedDeleteId: 'remote' })).status, 200)
  assert.equal(h.manager.conversation(id)?.released, true)
})

test('action route takes a full screenshot and refuses an oversized body with 413 before the manager sees it', async t => {
  const prompts: { type: string; data?: string }[][] = []
  const h = makeHarness(t, {
    promptCapabilities: { image: true },
    onPrompt: params => {
      prompts.push(params.prompt as { type: string; data?: string }[])
      return 'end_turn'
    },
  })
  await h.ready
  const path = `${SESSION_API_PREFIX}/action`
  const post = (body: string, headers: Record<string, string> = {}) => h.routes.get(path)!.fetch(
    new Request(`http://dsh.local${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body }),
  )
  const act = t.mock.method(h.manager, 'act')

  // A common screenshot of 843 KB passes 1 MiB once it is encoded as Base64.
  const data = Buffer.alloc(843_418, 7).toString('base64')
  const sent = await post(JSON.stringify({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'What is wrong here?',
    attachments: [{ type: 'image', mediaType: 'image/png', data }],
  }))
  assert.equal(sent.status, 200)
  await waitUntil(() => prompts.length === 1)
  assert.ok(prompts[0]!.some(block => block.type === 'image' && block.data === data), 'the agent receives the whole image')
  assert.equal(act.mock.callCount(), 1)

  const oversized = await post('{}', { 'Content-Length': String(MAX_ACTION_BODY_BYTES + 1) })
  assert.equal(oversized.status, 413)
  assert.deepEqual(await oversized.json(), {
    ok: false,
    error: { code: 'body-too-large', message: 'the request body exceeds 300 MiB' },
  })
  const malformed = await post('{')
  assert.equal(malformed.status, 400)
  assert.deepEqual(await malformed.json(), {
    ok: false,
    error: { code: 'invalid-body', message: 'the request body must be JSON' },
  })
  assert.equal(act.mock.callCount(), 1)
})

test('staged Hero preload promotes seamlessly into the newly created native session', async t => {
  const h = makeHarness(t, {
    loadSession: true,
    configOptions: [
      { id: 'model', name: 'Model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] },
    ],
    onPrompt: async (params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `staged:${promptTextOf(params)}` } })
      return 'end_turn'
    },
  })

  const stagedId = await h.manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() })
  assert.ok(stagedId !== undefined)
  await h.manager.act({ action: 'stage_config', id: stagedId, optionId: 'model', value: 'm2' })
  assert.equal(h.manager.state().staged?.configOptions[0]?.currentValue, 'm2')

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'From staged',
    stagedId,
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.equal(h.acps.length, 1)
  assert.equal(h.manager.conversation(id)?.configOptions[0]?.currentValue, 'm2')
  assert.ok(assistantTexts(h.native.stored.get(id)!.events).some(text => text.includes('staged:From staged')))
})

test('does not assume that an unconfirmed interactive fallback has replaced full access', async t => {
  const h = makeHarness(t, {
    configOptions: [{ id: 'mode', type: 'select', currentValue: 'agent-full-access',
      options: [{ value: 'workspace-write' }, { value: 'read-only' }, { value: 'agent-full-access' }] }],
    setConfigResult: {},
  }, { presetMode: 'agent' })
  await assert.rejects(h.manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() }), /configOptions/u)
  assert.equal(h.manager.state().staged, undefined)
  assert.equal((h.acps[0]!.recorded.find(call => call.method === 'session/set_config_option')?.params as { value?: unknown } | undefined)?.value, 'workspace-write')
})

test('shows a safe preset fallback across preload and promotion until the user switches mode', async t => {
  const h = makeHarness(t, {
    modes: { currentModeId: 'agent-full-access', availableModes: [
      { id: 'agent-full-access', name: 'Full' }, { id: 'read-only', name: 'Read' }, { id: 'plan', name: 'Plan' },
    ] },
  }, { presetMode: 'agent' })
  const stagedId = await h.manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() })
  assert.ok(stagedId)
  const notice = { preferred: 'agent', selected: 'read-only' }
  assert.deepEqual(h.manager.state().staged?.modeFallback, notice)
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'test', stagedId })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.deepEqual(h.manager.conversation(id)?.modeFallback, notice)
  await h.manager.act({ action: 'config', id, optionId: 'mode', value: 'plan' })
  assert.equal(h.manager.conversation(id)?.modeFallback, undefined)
})

test('persists per-profile model and effort across sessions and restarts without persisting mode', async t => {
  const baseOptions = () => ([
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] },
    { id: 'thought_level', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'agent', options: [{ value: 'agent', name: 'Agent' }, { value: 'plan', name: 'Plan' }] },
  ])

  const h = makeHarness(t, () => ({
    loadSession: true,
    configOptions: baseOptions(),
    onPrompt: async (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return 'end_turn'
    },
  }), { sessionOptions: { mode: 'agent' } })

  // Session 1: change model, effort, and mode; only model + effort should persist.
  const id1 = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'First' })
  assert.ok(id1 !== undefined)
  await waitUntil(() => h.manager.conversation(id1)?.status === 'idle')
  await h.manager.act({ action: 'config', id: id1, optionId: 'model', value: 'm2' })
  await h.manager.act({ action: 'config', id: id1, optionId: 'thought_level', value: 'high' })
  await h.manager.act({ action: 'config', id: id1, optionId: 'mode', value: 'plan' })

  // Session 2 (direct create without preloading): inherits m2 + high, while mode stays profile default ('agent').
  const id2 = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Second' })
  assert.ok(id2 !== undefined)
  await waitUntil(() => h.manager.conversation(id2)?.status === 'idle')
  const opts2 = h.manager.conversation(id2)!.configOptions
  assert.equal(opts2.find((o: AcpConfigOption) => o.id === 'model')?.currentValue, 'm2')
  assert.equal(opts2.find((o: AcpConfigOption) => o.id === 'thought_level')?.currentValue, 'high')
  assert.equal(opts2.find((o: AcpConfigOption) => o.id === 'mode')?.currentValue, 'agent')

  // Staged Hero preload also inherits m2 + high, and updating effort via stage_config updates persisted preference.
  const stagedId = await h.manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() })
  assert.ok(stagedId !== undefined)
  assert.equal(h.manager.state().staged?.configOptions.find((o: AcpConfigOption) => o.id === 'model')?.currentValue, 'm2')
  assert.equal(h.manager.state().staged?.configOptions.find((o: AcpConfigOption) => o.id === 'thought_level')?.currentValue, 'high')
  await h.manager.act({ action: 'stage_config', id: stagedId, optionId: 'thought_level', value: 'low' })
  await h.manager.act({ action: 'unstage', id: stagedId })

  // Reopen a fresh manager over the persisted storage domain: m2 + low survive restart.
  await h.manager.dispose()
  const h2 = makeHarness(t, () => ({
    loadSession: true,
    configOptions: baseOptions(),
    onPrompt: async (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after-restart' } })
      return 'end_turn'
    },
  }), { sessionOptions: { mode: 'agent' } }, {}, h.domains)
  await h2.ready

  const id3 = await h2.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Third' })
  assert.ok(id3 !== undefined)
  await waitUntil(() => h2.manager.conversation(id3)?.status === 'idle')
  const opts3 = h2.manager.conversation(id3)!.configOptions
  assert.equal(opts3.find((o: AcpConfigOption) => o.id === 'model')?.currentValue, 'm2')
  assert.equal(opts3.find((o: AcpConfigOption) => o.id === 'thought_level')?.currentValue, 'low')
  assert.equal(opts3.find((o: AcpConfigOption) => o.id === 'mode')?.currentValue, 'agent')

  // Resuming Session 1 via session/load still restores Session 1's own saved config (high + plan), not Session 3's.
  await h2.manager.act({ action: 'restart', id: id1 })
  const resumed1 = h2.manager.conversation(id1)!.configOptions
  assert.equal(resumed1.find((o: AcpConfigOption) => o.id === 'model')?.currentValue, 'm2')
  assert.equal(resumed1.find((o: AcpConfigOption) => o.id === 'thought_level')?.currentValue, 'high')
  assert.equal(resumed1.find((o: AcpConfigOption) => o.id === 'mode')?.currentValue, 'plan')
})

test('skips and clears stale remembered model or effort cleanly and falls back to profile defaults', async t => {
  let stage = 0
  const h = makeHarness(t, () => {
    stage += 1
    const modelChoices = stage === 1
      ? [{ value: 'm1', name: 'M1' }, { value: 'm-old', name: 'Old' }]
      : [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }]
    const effortChoices = stage === 1
      ? [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'XHigh' }]
      : [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }]
    return {
      loadSession: true,
      configOptions: [
        { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'm1', options: modelChoices },
        { id: 'thought_level', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: effortChoices },
      ],
      onPrompt: async (_params, api) => {
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
        return 'end_turn'
      },
    }
  }, { model: 'm1', effort: 'high' })

  // Save m-old + xhigh while available.
  const id1 = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'First' })
  assert.ok(id1 !== undefined)
  await waitUntil(() => h.manager.conversation(id1)?.status === 'idle')
  await h.manager.act({ action: 'config', id: id1, optionId: 'model', value: 'm-old' })
  await h.manager.act({ action: 'config', id: id1, optionId: 'thought_level', value: 'xhigh' })

  // Next session no longer offers m-old or xhigh: skips stale preferences without failing and falls back to profile defaults (m1 + high).
  const id2 = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Second' })
  assert.ok(id2 !== undefined)
  await waitUntil(() => h.manager.conversation(id2)?.status === 'idle')
  const opts2 = h.manager.conversation(id2)!.configOptions
  assert.equal(opts2.find((o: AcpConfigOption) => o.id === 'model')?.currentValue, 'm1')
  assert.equal(opts2.find((o: AcpConfigOption) => o.id === 'thought_level')?.currentValue, 'high')
  // Stale preferences record has been cleared from storage.
  assert.equal(h.domains.get(conversationDomain.name)?.tables.preferences?.codex, undefined)
})

test('explicit settings edits clear conflicting remembered preferences while hydration and unrelated overrides preserve them', async t => {
  const ctx = new Context()
  const store = createMemoryStorage(ctx)
  ctx.provide('workingDirectory', { defaultDirectory: process.cwd() })
  const config = normalizeConfig({
    profiles: [{ id: 'codex', label: 'Codex', command: 'fake-codex', args: ['acp'] }],
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
  })
  const settings = new AcpRuntimeSettingsStore(ctx, config)
  await settings.open()
  createMemoryNativeSessions(ctx)

  const spawn = (spec: Parameters<ReturnType<typeof createFakeAcp>['spawn']>[0]) => createFakeAcp({
    loadSession: true,
    configOptions: [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }, { value: 'm3', name: 'M3' }] },
      { id: 'thought_level', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
    ],
  }).spawn(spec)

  const manager = new AcpSessionManager(ctx, config, spawn, settings)
  t.after(async () => {
    await manager.dispose()
    await settings.dispose()
    await ctx.fiber.dispose()
  })
  await manager.open()

  // Remember m2 + high via Hero staging.
  const staged1 = await manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() })
  assert.ok(staged1 !== undefined)
  await manager.act({ action: 'stage_config', id: staged1, optionId: 'model', value: 'm2' })
  await manager.act({ action: 'stage_config', id: staged1, optionId: 'thought_level', value: 'high' })
  await manager.act({ action: 'unstage', id: staged1 })

  // Unrelated profile override (sessionPermission) keeps remembered model + effort intact.
  await settings.applyPatch({ profiles: { codex: { sessionPermission: 'allow' } } })
  const staged2 = await manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() })
  assert.ok(staged2 !== undefined)
  assert.equal(manager.state().staged?.configOptions.find((o: AcpConfigOption) => o.id === 'model')?.currentValue, 'm2')
  assert.equal(manager.state().staged?.configOptions.find((o: AcpConfigOption) => o.id === 'thought_level')?.currentValue, 'high')
  await manager.act({ action: 'unstage', id: staged2 })

  // Editing profile.model in Settings clears remembered model while preserving remembered effort.
  await settings.applyPatch({
    upsertProfile: { id: 'codex', label: 'Codex', command: 'fake-codex', args: ['acp'], model: 'm3' },
  })
  const staged3 = await manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() })
  assert.ok(staged3 !== undefined)
  assert.equal(manager.state().staged?.configOptions.find((o: AcpConfigOption) => o.id === 'model')?.currentValue, 'm3')
  assert.equal(manager.state().staged?.configOptions.find((o: AcpConfigOption) => o.id === 'thought_level')?.currentValue, 'high')
  await manager.act({ action: 'unstage', id: staged3 })
  assert.deepEqual(store.domains.get(conversationDomain.name)?.tables.preferences?.codex, { effort: 'high' })
})

test('release preflights agentPresets before stopping a live ACP process and records composed preset on success', async t => {
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (_params, api) => {
      await api.requestPermission({
        title: 'Run shell command',
        toolKind: 'execute',
        command: 'echo hi',
        options: [
          { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
        ],
      })
      return 'end_turn'
    },
  })

  let mode: 'broken' | 'healthy' = 'broken'
  const selected: string[] = []
  h.ctx.provide('agentPresets', {
    resolve: async () => {
      if (mode === 'broken') return { id: 'broken-preset', broken: 'missing tool' }
      return { id: 'default' }
    },
    presetForSession: () => null,
    composedPreset: () => 'default',
    select: async (agent: { readonly id: string; readonly session: { append(batch: readonly unknown[]): unknown } }, agentPreset: string) => {
      selected.push(`${agent.id}:${agentPreset}`)
      agent.session.append([['agent-preset/selected', { agentPreset }]])
      return agentPreset
    },
  })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Keep alive on failed preflight',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.pendingPermission === true)

  // Broken preset fails preflight before stopping the live process or clearing pending permission.
  await assert.rejects(
    h.manager.act({ action: 'release', id, confirmedDeleteId: null, force: true }),
    /Agent preset "broken-preset" failed to load: missing tool/,
  )
  assert.equal(h.manager.conversation(id)?.live, true)
  assert.equal(h.manager.conversation(id)?.pendingPermission, true)
  assert.equal(h.manager.conversation(id)?.released, undefined)
  assert.equal(h.manager.isAcpOwned(id), true)
  assert.deepEqual(h.native.resolvedAgents, [])

  // Once healthy, release stops the process, activates DSH agent, and records composed preset.
  mode = 'healthy'
  await h.manager.act({ action: 'release', id, confirmedDeleteId: null, force: true })
  assert.equal(h.manager.conversation(id)?.released, true)
  assert.equal(h.manager.conversation(id)?.status, 'released')
  assert.equal(h.manager.isAcpOwned(id), false)
  assert.deepEqual(h.native.resolvedAgents, [id])
  assert.deepEqual(selected, [`${id}:default`])
  assert.ok(h.native.stored.get(id)!.events.some(
    ev => ev.type === 'agent-preset/selected' && ev.data.agentPreset === 'default',
  ))
})

test('release keeps session un-released and clears isRunning when resolveAgent returns an error', async t => {
  const h = makeHarness(t, {
    sessionId: 'running-remote',
    sessionCapabilities: { delete: true },
    loadSession: true,
    onPrompt: async () => new Promise(() => {}),
  })
  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Running turn',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.status === 'running')

  let runningDuringResolve: boolean | undefined
  h.native.hooks.resolveAgent = async () => {
    runningDuringResolve = h.manager.isRunning(id)
    return { error: { message: 'activation failed' } }
  }

  await assert.rejects(
    h.manager.act({ action: 'release', id, confirmedDeleteId: 'running-remote', force: true }),
    /activation failed/,
  )
  assert.equal(runningDuringResolve, false)
  assert.equal(h.manager.isRunning(id), false)
  assert.equal(h.manager.isAcpOwned(id), true)
  assert.equal(h.manager.conversation(id)?.released, undefined)
  assert.equal(h.manager.conversation(id)?.status, 'idle')
  assert.equal(h.manager.conversation(id)?.lastError, 'activation failed')
  assert.equal(h.acps.length, 1)
  assert.equal(h.acps[0]!.recorded.some(r => r.method === 'session/delete'), false)
})

test('interactive sessions advertise elicitation.form, never auto-resolve it under allow policy, and validate HTTP question actions', async t => {
  const outcomes: unknown[] = []
  const h = makeHarness(t, {
    loadSession: true,
    steering: true,
    onPrompt: async (_params, api) => {
      const first = await api.requestElicitation({
        mode: 'form',
        message: 'Choose layout',
        requestedSchema: {
          type: 'object',
          required: ['layout'],
          properties: {
            layout: {
              type: 'string',
              title: 'Layout',
              oneOf: [
                { const: '(Recommended) flat', title: '(Recommended) Flat' },
                { const: 'nested', title: 'Nested' },
              ],
            },
          },
        },
      })
      outcomes.push(first)
      const second = await api.requestElicitation({
        mode: 'form',
        message: 'Confirm proceed?',
        requestedSchema: { type: 'object', properties: {} },
      })
      outcomes.push(second)
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'questions settled' } })
      return 'end_turn'
    },
  }, { permission: 'allow' })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Ask me first',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.pendingQuestion === true)

  const init = h.acps[0]!.recorded.find(rec => rec.method === 'initialize')
  assert.deepEqual(
    (init?.params as { clientCapabilities?: { elicitation?: unknown } })?.clientCapabilities?.elicitation,
    { form: {} },
  )

  const conv1 = h.manager.conversation(id)!
  assert.equal(conv1.pendingQuestionRequests.length, 1)
  const req1 = conv1.pendingQuestionRequests[0]!
  const actionRoute = h.routes.get(`${SESSION_API_PREFIX}/action`)!

  // Steering and safe release are blocked while a question awaits an answer.
  const steerRes = await actionRoute.fetch(new Request(`http://dsh.local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'steer', id, text: 'ignore question' }),
  }))
  assert.equal(steerRes.status, 409)
  await assert.rejects(h.manager.act({ action: 'release', id, confirmedDeleteId: null }), /pending-questions/)

  // Invalid answer returns 400 and leaves the question pending for retry.
  const badRes = await actionRoute.fetch(new Request(`http://dsh.local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'question',
      id,
      requestId: req1.requestId,
      outcome: 'accept',
      answers: [{ id: 'layout', selected: ['non-existent'] }],
    }),
  }))
  assert.equal(badRes.status, 400)
  assert.equal(h.manager.conversation(id)?.pendingQuestion, true)

  // Valid accept delivers exact ACP wire value (including `(Recommended)` prefix).
  const okRes = await actionRoute.fetch(new Request(`http://dsh.local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'question',
      id,
      requestId: req1.requestId,
      outcome: 'accept',
      answers: [{ id: 'layout', selected: [req1.questions[0]!.options![0]!.value] }],
    }),
  }))
  assert.equal(okRes.status, 200)

  await waitUntil(() => h.manager.conversation(id)?.pendingQuestionRequests.some((item: AcpPendingQuestion) => item.requestId !== req1.requestId) === true)
  const req2 = h.manager.conversation(id)!.pendingQuestionRequests[0]!
  const declineRes = await actionRoute.fetch(new Request(`http://dsh.local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'question',
      id,
      requestId: req2.requestId,
      outcome: 'decline',
    }),
  }))
  assert.equal(declineRes.status, 200)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')

  assert.deepEqual(outcomes, [
    { action: 'accept', content: { layout: '(Recommended) flat' } },
    { action: 'decline' },
  ])
  assert.equal(h.manager.conversation(id)?.pendingQuestion, false)
  assertV4ToolInvariants(h.native.stored.get(id)!.events)
})

test('cancelling a running turn resolves pending elicitations with cancel action', async t => {
  let outcome: unknown
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (_params, api) => {
      outcome = await api.requestElicitation({
        mode: 'form',
        message: 'Pick one',
        requestedSchema: {
          type: 'object',
          properties: { pick: { type: 'string', enum: ['a', 'b'] } },
        },
      })
      return 'cancelled'
    },
  })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Ask then cancel',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.pendingQuestion === true)
  await h.manager.act({ action: 'cancel', id })
  await waitUntil(() => outcome !== undefined && h.manager.conversation(id)?.pendingQuestion === false)
  assert.deepEqual(outcome, { action: 'cancel' })
})

function selectOption(id: string, currentValue: string, ...values: string[]) {
  return { id, name: id, type: 'select' as const, currentValue, options: values.map(value => ({ value, name: value })) }
}

async function resumeOptions(
  t: test.TestContext,
  saved: ReturnType<typeof selectOption>[],
  options: FakeAgentOptions,
) {
  const fake = createFakeAcp({ loadSession: true, ...options })
  const proc = await AcpSessionProcess.start({
    kind: 'resume', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws', spawn: fake.spawn,
    disposeEofGraceMs: 40, disposeGraceMs: 25, resumeSessionId: 'sess-test',
    restoreConfigOptions: saved, modelConfigId: 'engine', effortConfigId: 'depth',
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  t.after(() => proc.dispose())
  return { proc, fake }
}

test('restore retries saved choices only when the agent omits the catalog, never after explicit removal', async t => {
  const saved = [selectOption('engine', 'old', 'old')]
  const omitted = await resumeOptions(t, saved, { omitLoadOptions: true, configOptions: saved })
  assert.equal(omitted.proc.modelConfigConflict, undefined)
  assert.equal(omitted.fake.recorded.filter(r => r.method === 'session/set_config_option').length, 1)
  const cleared = await resumeOptions(t, saved, { configOptions: [], setConfigError: { code: -32601, message: 'removed' } })
  assert.match(cleared.proc.modelConfigConflict ?? '', /engine/)
  assert.deepEqual(cleared.proc.configOptions, [])
  assert.ok(!cleared.fake.recorded.some(r => r.method === 'session/set_config_option'))
})

test('resuming a stale model keeps live choices for repair and restores unrelated settings only', async t => {
  const { proc, fake } = await resumeOptions(t, [
    selectOption('engine', 'old'), selectOption('depth', 'high'), selectOption('style', 'short'),
  ], { configOptions: [
    selectOption('engine', 'new', 'new', 'other'), selectOption('depth', 'low', 'low', 'high'),
    selectOption('style', 'long', 'short', 'long'),
  ] })
  assert.match(proc.modelConfigConflict ?? '', /old.*engine/)
  const settings = fake.recorded.filter(r => r.method === 'session/set_config_option')
  assert.deepEqual(settings.map(r => (r.params as { configId: string }).configId), ['style'])
  await proc.setConfigOption('engine', 'other')
  assert.equal(proc.configOptions[0]?.currentValue, 'other')
})

test('resuming a model that removed the saved effort leaves the new model available', async t => {
  const model = selectOption('engine', 'new', 'new', 'other')
  const { proc } = await resumeOptions(t, [model, selectOption('depth', '')], {
    sessionCapabilities: { resume: true }, configOptions: [{ ...model, currentValue: 'other' }, selectOption('depth', '')],
    onSetConfig: () => [model],
  })
  assert.match(proc.modelConfigConflict ?? '', /depth/)
  assert.deepEqual(proc.configOptions, [model])
})

test('resuming an explicit empty effort requires confirmation, including when omitted by the agent', async t => {
  const depth = selectOption('depth', 'low', '', 'low')
  const saved = [{ ...depth, currentValue: '' }]
  const { proc: ok } = await resumeOptions(t, saved, { configOptions: [depth] })
  assert.equal(ok.modelConfigConflict, undefined)
  assert.equal(ok.configOptions[0]?.currentValue, '')
  for (const behavior of [
    { setConfigError: { code: -32602, message: 'invalid' } },
    { setConfigResult: {} },
    { onSetConfig: () => [depth] },
    { onSetConfig: () => [{ ...depth, currentValue: undefined }] },
  ]) {
    const { proc } = await resumeOptions(t, saved, { configOptions: [depth], ...behavior })
    assert.match(proc.modelConfigConflict ?? '', /depth/)
    await assert.rejects(proc.setConfigOption('depth', ''), AcpError)
  }
})

test('resuming checks the final model even after an unrelated option changed it', async t => {
  const model = selectOption('engine', 'first', 'first', 'second')
  const style = selectOption('style', 'short', 'long', 'short')
  const configOptions = [model, { ...style, currentValue: 'long' }]
  const { proc } = await resumeOptions(t, [model, style], {
    configOptions, onSetConfig: () => [{ ...model, currentValue: 'second' }, style],
  })
  assert.match(proc.modelConfigConflict ?? '', /engine.*first.*second/)
  await assert.rejects(resumeOptions(t, [model, style], { configOptions, onSetConfig: () => configOptions }), /style.*short.*long/)
})

test('live option updates after a receipt supersede it, including an empty snapshot', async t => {
  const model = selectOption('engine', 'first', 'first', 'second')
  const { proc } = await resumeOptions(t, [model], {
    configOptions: [model],
    afterConfigResponse(api, selection) {
      if (selection) api.update({ sessionUpdate: 'config_option_update', configOptions: [] })
    },
  })
  await assert.rejects(proc.setConfigOption('engine', 'second'), /engine/)
  assert.deepEqual(proc.configOptions, [])
})

test('a mode notification keeps the model selected by the preceding live receipt', async t => {
  const model = selectOption('engine', 'first', 'first', 'second')
  let agent!: FakeAgentApi
  const { proc } = await resumeOptions(t, [model], {
    configOptions: [model, selectOption('mode', 'plan', 'plan', 'ask')],
    onSessionReady(api) { agent = api },
  })
  await proc.setConfigOption('engine', 'second')
  agent.update({ sessionUpdate: 'current_mode_update', currentModeId: 'ask' })
  await waitUntil(() => proc.configOptions[1]?.currentValue === 'ask')
  assert.equal(proc.configOptions[0]?.currentValue, 'second')
})

test('sends type:boolean on strictBooleanConfig for startup and live setConfigOption', async t => {
  const fake = createFakeAcp({
    strictBooleanConfig: true,
    configOptions: [
      { id: 'plan_mode', name: 'Plan mode', type: 'boolean', currentValue: false },
    ],
  })
  const proc = await AcpSessionProcess.start({
    kind: 'new', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp',
    args: [],
    env: {},
    cwd: '/tmp/ws',
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    spawn: fake.spawn,
    sessionOptions: { plan_mode: true },
    strictConfigReceipt: true,
  }, {
    onUpdate() {},
    onPermission: () => false,
    onExit() {},
  }, new AbortController().signal)
  t.after(() => proc.dispose())

  assert.equal(proc.configOptions.find(opt => opt.id === 'plan_mode')?.currentValue, true)
  const setCalls = fake.recorded.filter(r => r.method === 'session/set_config_option')
  assert.deepEqual(setCalls[0]?.params, {
    sessionId: 'sess-test',
    configId: 'plan_mode',
    type: 'boolean',
    value: true,
  })

  await proc.setConfigOption('plan_mode', false)
  assert.equal(proc.configOptions.find(opt => opt.id === 'plan_mode')?.currentValue, false)
  assert.deepEqual(fake.recorded.filter(r => r.method === 'session/set_config_option')[1]?.params, {
    sessionId: 'sess-test',
    configId: 'plan_mode',
    type: 'boolean',
    value: false,
  })
})

test('synthesizes top-level modes, uses session/set_mode without strict receipt failures, and preserves across updates', async t => {
  const fake = createFakeAcp({
    sessionCapabilities: { resume: true },
    configOptions: [
      { id: 'model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1' }, { value: 'm2' }] },
    ],
    modes: {
      currentModeId: 'ask',
      availableModes: [
        { id: 'ask', name: 'Ask' },
        { id: 'agent', name: 'Agent' },
        { id: 'plan', name: 'Plan' },
      ],
    },
    onResumeSession(_params, api) {
      api.update({
        sessionUpdate: 'config_option_update',
        configOptions: [
          { id: 'model', category: 'model', type: 'select', currentValue: 'm2', options: [{ value: 'm1' }, { value: 'm2' }] },
        ],
      })
    },
  })
  const proc = await AcpSessionProcess.start({
    kind: 'new', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp',
    args: [],
    env: {},
    cwd: '/tmp/ws',
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    spawn: fake.spawn,
    sessionOptions: { mode: 'agent' },
    strictConfigReceipt: true,
  }, {
    onUpdate() {},
    onPermission: () => false,
    onExit() {},
  }, new AbortController().signal)
  assert.equal(proc.configOptions.find(opt => opt.id === 'mode')?.currentValue, 'agent')
  assert.deepEqual(
    fake.recorded.find(r => r.method === 'session/set_mode')?.params,
    { sessionId: 'sess-test', modeId: 'agent' },
  )

  await proc.setConfigOption('mode', 'plan')
  assert.equal(proc.configOptions.find(opt => opt.id === 'mode')?.currentValue, 'plan')
  const savedConfig = proc.configOptions
  await proc.dispose()

  let fake2Api: { update: (u: Record<string, unknown>) => void } | undefined
  const fake2 = createFakeAcp({
    sessionCapabilities: { resume: true },
    configOptions: [
      { id: 'model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1' }, { value: 'm2' }] },
    ],
    modes: {
      currentModeId: 'ask',
      availableModes: [
        { id: 'ask', name: 'Ask' },
        { id: 'agent', name: 'Agent' },
        { id: 'plan', name: 'Plan' },
      ],
    },
    onSessionReady(api) {
      fake2Api = api
    },
  })
  const resumed = await AcpSessionProcess.start({
    kind: 'resume', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp',
    args: [],
    env: {},
    cwd: '/tmp/ws',
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    spawn: fake2.spawn,
    resumeSessionId: 'sess-test',
    restoreConfigOptions: savedConfig,
    strictConfigReceipt: true,
  }, {
    onUpdate() {},
    onPermission: () => false,
    onExit() {},
  }, new AbortController().signal)
  t.after(() => resumed.dispose())
  assert.equal(resumed.configOptions.find(opt => opt.id === 'mode')?.currentValue, 'plan')
  assert.ok(fake2Api !== undefined)
  fake2Api.update({
    sessionUpdate: 'config_option_update',
    configOptions: [
      { id: 'model', category: 'model', type: 'select', currentValue: 'm2', options: [{ value: 'm1' }, { value: 'm2' }] },
    ],
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(resumed.configOptions.find(opt => opt.id === 'mode')?.currentValue, 'plan')
  assert.equal(resumed.configOptions.find(opt => opt.id === 'model')?.currentValue, 'm2')
  fake2Api.update({ sessionUpdate: 'current_mode_update', currentModeId: 'ask' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(resumed.configOptions.find(opt => opt.id === 'mode')?.currentValue, 'ask')
})

test('selects session/resume vs session/load by resumeHistoryMode and supports resume-only agents', async t => {
  // Default ('suppress') prefers session/resume even when loadSession is also advertised.
  const bothSuppress = createFakeAcp({ loadSession: true, sessionCapabilities: { resume: true } })
  const p1 = await AcpSessionProcess.start({
    kind: 'resume', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp',
    args: [],
    env: {},
    cwd: '/tmp/ws',
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    spawn: bothSuppress.spawn,
    resumeSessionId: 'sess-1',
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  assert.equal(p1.canLoadSession, true)
  assert.equal(p1.canLoadTranscript, true)
  assert.equal(p1.canResumeSession, true)
  assert.ok(bothSuppress.recorded.some(r => r.method === 'session/resume'))
  assert.equal(bothSuppress.recorded.some(r => r.method === 'session/load'), false)
  await p1.dispose()

  // Resume-only agent works without loadSession.
  const resumeOnly = createFakeAcp({ sessionCapabilities: { resume: true } })
  const p2 = await AcpSessionProcess.start({
    kind: 'resume', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp',
    args: [],
    env: {},
    cwd: '/tmp/ws',
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    spawn: resumeOnly.spawn,
    resumeSessionId: 'sess-2',
    resumeHistoryMode: 'replay',
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  assert.equal(p2.canLoadSession, true)
  assert.equal(p2.canLoadTranscript, false)
  assert.ok(resumeOnly.recorded.some(r => r.method === 'session/resume'))
  await p2.dispose()

  // 'replay' mode prefers session/load and delivers replayed updates to onReplayUpdate.
  const replayed: Record<string, unknown>[] = []
  const bothReplay = createFakeAcp({
    loadSession: true,
    sessionCapabilities: { resume: true },
    loadSessionReplayUpdates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
    ],
  })
  const p3 = await AcpSessionProcess.start({
    kind: 'resume', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp',
    args: [],
    env: {},
    cwd: '/tmp/ws',
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    spawn: bothReplay.spawn,
    resumeSessionId: 'sess-3',
    resumeHistoryMode: 'replay',
    onReplayUpdate: (update: Record<string, unknown>) => { replayed.push(update) },
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  assert.ok(bothReplay.recorded.some(r => r.method === 'session/load'))
  assert.equal(bothReplay.recorded.some(r => r.method === 'session/resume'), false)
  assert.equal(replayed.length, 2)
  await p3.dispose()
})

test('sends session/close on graceful dispose, skips on forceKill or after deleteSession, and bounds silent close', async () => {
  const normal = createFakeAcp({ sessionCapabilities: { close: true } })
  const pNormal = await AcpSessionProcess.start({
    kind: 'new', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
    disposeEofGraceMs: 80, disposeGraceMs: 25, spawn: normal.spawn,
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  await pNormal.dispose()
  assert.equal(normal.recorded.filter(r => r.method === 'session/close').length, 1)

  const forced = createFakeAcp({ sessionCapabilities: { close: true } })
  const pForced = await AcpSessionProcess.start({
    kind: 'new', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
    disposeEofGraceMs: 80, disposeGraceMs: 25, spawn: forced.spawn,
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  await pForced.dispose({ forceKill: true })
  assert.equal(forced.recorded.some(r => r.method === 'session/close'), false)

  const deleted = createFakeAcp({ sessionCapabilities: { close: true, delete: true } })
  const pDeleted = await AcpSessionProcess.start({
    kind: 'new', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
    disposeEofGraceMs: 80, disposeGraceMs: 25, spawn: deleted.spawn,
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  await pDeleted.deleteSession()
  await pDeleted.dispose()
  assert.equal(deleted.recorded.filter(r => r.method === 'session/delete').length, 1)
  assert.equal(deleted.recorded.some(r => r.method === 'session/close'), false)

  const silent = createFakeAcp({ sessionCapabilities: { close: true }, silentCloseSession: true })
  const pSilent = await AcpSessionProcess.start({
    kind: 'new', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
    disposeEofGraceMs: 80, disposeGraceMs: 25, spawn: silent.spawn,
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  const startedAt = Date.now()
  await pSilent.dispose()
  assert.ok(Date.now() - startedAt < 2_000)
})

test('serializes stdio/http/sse mcpServers without stdio type and enforces mcpCapabilities', async () => {
  const supported = createFakeAcp({ mcpCapabilities: { http: true, sse: true } })
  const proc = await AcpSessionProcess.start({
    kind: 'new', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
    disposeEofGraceMs: 40, disposeGraceMs: 25, spawn: supported.spawn,
    mcpServers: [
      { type: 'stdio', name: 'fs', command: 'node', args: ['fs.js'], env: { ROOT: '/tmp' } },
      { type: 'http', name: 'docs', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer 1' } },
      { type: 'sse', name: 'events', url: 'https://sse.example.com', headers: { 'X-App': 'dsh' } },
    ],
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  const wireServers = ((supported.recorded.find(r => r.method === 'session/new')?.params as Record<string, unknown>)?.mcpServers ?? []) as Record<string, unknown>[]
  assert.equal(wireServers.length, 3)
  assert.equal('type' in wireServers[0]!, false)
  assert.deepEqual(wireServers[0], { name: 'fs', command: 'node', args: ['fs.js'], env: [{ name: 'ROOT', value: '/tmp' }] })
  assert.deepEqual(wireServers[1], { type: 'http', name: 'docs', url: 'https://mcp.example.com', headers: [{ name: 'Authorization', value: 'Bearer 1' }] })
  assert.deepEqual(wireServers[2], { type: 'sse', name: 'events', url: 'https://sse.example.com', headers: [{ name: 'X-App', value: 'dsh' }] })
  await proc.dispose()

  const noHttp = createFakeAcp({ mcpCapabilities: { sse: true } })
  await assert.rejects(
    () => AcpSessionProcess.start({
      kind: 'new', clientInfo: DSH_ACP_CLIENT_INFO,
      command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
      disposeEofGraceMs: 40, disposeGraceMs: 25, spawn: noHttp.spawn,
      mcpServers: [{ type: 'http', name: 'docs', url: 'https://mcp.example.com', headers: {} }],
    }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal),
    error => error instanceof AcpError && error.stage === 'configuration' && /HTTP MCP/u.test(error.message),
  )

  const noSse = createFakeAcp({ mcpCapabilities: { http: true } })
  await assert.rejects(
    () => AcpSessionProcess.start({
      kind: 'new', clientInfo: DSH_ACP_CLIENT_INFO,
      command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
      disposeEofGraceMs: 40, disposeGraceMs: 25, spawn: noSse.spawn,
      mcpServers: [{ type: 'sse', name: 'events', url: 'https://sse.example.com', headers: {} }],
    }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal),
    error => error instanceof AcpError && error.stage === 'configuration' && /SSE MCP/u.test(error.message),
  )
})

test('normalizes additionalDirectories and enforces additionalDirectoriesRequired', async () => {
  const withCap = createFakeAcp({ sessionCapabilities: { additionalDirectories: true }, loadSession: true })
  const p1 = await AcpSessionProcess.start({
    kind: 'new', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
    disposeEofGraceMs: 40, disposeGraceMs: 25, spawn: withCap.spawn,
    additionalDirectories: ['/tmp/ws', '/tmp/extra', '/tmp/extra', 'sub'],
    additionalDirectoriesRequired: true,
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  assert.deepEqual(
    (withCap.recorded.find(r => r.method === 'session/new')?.params as Record<string, unknown>)?.additionalDirectories,
    ['/tmp/extra', '/tmp/ws/sub'],
  )
  await p1.dispose()

  const noCapOptional = createFakeAcp({})
  const p2 = await AcpSessionProcess.start({
    kind: 'new', clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
    disposeEofGraceMs: 40, disposeGraceMs: 25, spawn: noCapOptional.spawn,
    additionalDirectories: ['/tmp/extra'],
    additionalDirectoriesRequired: false,
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  assert.equal(
    'additionalDirectories' in (noCapOptional.recorded.find(r => r.method === 'session/new')?.params as Record<string, unknown>),
    false,
  )
  await p2.dispose()

  const noCapRequired = createFakeAcp({})
  await assert.rejects(
    () => AcpSessionProcess.start({
      kind: 'new', clientInfo: DSH_ACP_CLIENT_INFO,
      command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
      disposeEofGraceMs: 40, disposeGraceMs: 25, spawn: noCapRequired.spawn,
      additionalDirectories: ['/tmp/extra'],
      additionalDirectoriesRequired: true,
    }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal),
    error => error instanceof AcpError && error.stage === 'configuration' && /additionalDirectories/u.test(error.message),
  )
})

test('listExternalSessions and deleteExternalSession handle capability checks and RPC errors', async () => {
  const listFake = createFakeAcp({
    sessionCapabilities: { list: true, delete: true },
    externalSessions: [
      { sessionId: 'ext-1', cwd: '/tmp/ws', title: 'External 1', additionalDirectories: ['/tmp/lib'] },
    ],
    externalSessionsNextCursor: 'cursor-2',
  })
  const listed = await AcpSessionProcess.listExternalSessions({
    clientInfo: DSH_ACP_CLIENT_INFO,
    command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
    disposeEofGraceMs: 40, disposeGraceMs: 25, spawn: listFake.spawn,
  }, { cwd: '/tmp/ws', cursor: 'cursor-1' }, AbortSignal.timeout(2_000))
  assert.deepEqual(listed, {
    sessions: [{ sessionId: 'ext-1', cwd: '/tmp/ws', title: 'External 1', additionalDirectories: ['/tmp/lib'] }],
    nextCursor: 'cursor-2',
  })
  assert.deepEqual(listFake.recorded.find(r => r.method === 'session/list')?.params, {
    cwd: '/tmp/ws',
    cursor: 'cursor-1',
  })

  const noListFake = createFakeAcp({})
  await assert.rejects(
    () => AcpSessionProcess.listExternalSessions({
      clientInfo: DSH_ACP_CLIENT_INFO,
      command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
      disposeEofGraceMs: 40, disposeGraceMs: 25, spawn: noListFake.spawn,
    }, undefined, AbortSignal.timeout(2_000)),
    /does not support session\/list/u,
  )

  const deleteFake = createFakeAcp({ sessionCapabilities: { delete: true } })
  assert.equal(
    await AcpSessionProcess.deleteExternalSession({
      clientInfo: DSH_ACP_CLIENT_INFO,
      command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
      disposeEofGraceMs: 40, disposeGraceMs: 25, spawn: deleteFake.spawn,
    }, 'ext-1', AbortSignal.timeout(2_000)),
    'deleted',
  )
  assert.deepEqual(deleteFake.recorded.find(r => r.method === 'session/delete')?.params, { sessionId: 'ext-1' })

  const noDeleteFake = createFakeAcp({})
  assert.equal(
    await AcpSessionProcess.deleteExternalSession({
      clientInfo: DSH_ACP_CLIENT_INFO,
      command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
      disposeEofGraceMs: 40, disposeGraceMs: 25, spawn: noDeleteFake.spawn,
    }, 'ext-1', AbortSignal.timeout(2_000)),
    'unsupported',
  )

  const errorDeleteFake = createFakeAcp({
    sessionCapabilities: { delete: true },
    deleteSessionError: { code: -32603, message: 'boom' },
  })
  await assert.rejects(
    () => AcpSessionProcess.deleteExternalSession({
      clientInfo: DSH_ACP_CLIENT_INFO,
      command: 'fake-acp', args: [], env: {}, cwd: '/tmp/ws',
      disposeEofGraceMs: 40, disposeGraceMs: 25, spawn: errorDeleteFake.spawn,
    }, 'ext-1', AbortSignal.timeout(2_000)),
    /session\/delete failed.*-32603/u,
  )
})

test('merges cached tool_call context into minimal permission requests and falls back to *_always auto-policies', async t => {
  const outcomes: unknown[] = []
  let promptIdx = 0
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (_params, api) => {
      promptIdx += 1
      if (promptIdx === 1) {
        api.update({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'Write config',
          kind: 'edit',
          status: 'pending',
          content: [{ type: 'diff', path: '/tmp/a.ts', oldText: 'a', newText: 'b' }],
        })
        api.update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          rawInput: { command: 'apply' },
        })
        outcomes.push(await api.requestPermission({
          sessionId: 'sess-test',
          toolCall: { toolCallId: 'tc-1' },
          options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
        }, 'p-minimal'))
        outcomes.push(await api.requestPermission({
          sessionId: 'sess-test',
          toolCall: { toolCallId: 'tc-1', title: 'Inline override title' },
          options: [{ optionId: 'yes2', name: 'Allow', kind: 'allow_once' }],
        }, 'p-inline'))
      }
      return 'end_turn'
    },
  }, { sessionPermission: 'ask' })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Test permission context merge',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => (h.manager.conversation(id)?.pendingPermissionRequests.length ?? 0) === 1)
  const firstPerm = h.manager.conversation(id)!.pendingPermissionRequests[0]!
  assert.equal(firstPerm.title, 'Write config')
  assert.equal(firstPerm.toolKind, 'edit')
  assert.equal(firstPerm.command, 'apply')
  assert.deepEqual(firstPerm.diffs, [{ path: '/tmp/a.ts', oldText: 'a', newText: 'b' }])
  await h.manager.act({ action: 'permission', id, requestId: firstPerm.requestId, optionId: 'yes' })

  await waitUntil(() => (h.manager.conversation(id)?.pendingPermissionRequests.length ?? 0) === 1)
  const secondPerm = h.manager.conversation(id)!.pendingPermissionRequests[0]!
  assert.equal(secondPerm.title, 'Inline override title')
  assert.equal(secondPerm.command, 'apply')
  await h.manager.act({ action: 'permission', id, requestId: secondPerm.requestId, optionId: 'yes2' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.deepEqual(outcomes, [
    { outcome: { outcome: 'selected', optionId: 'yes' } },
    { outcome: { outcome: 'selected', optionId: 'yes2' } },
  ])

  // Auto-policy allow/reject fall back to allow_always / reject_always, and cancel when unmatched.
  for (const [policy, options, expected] of [
    ['allow', [{ optionId: 'aa', name: 'Always allow', kind: 'allow_always' }], { outcome: { outcome: 'selected', optionId: 'aa' } }],
    ['reject', [{ optionId: 'ra', name: 'Always reject', kind: 'reject_always' }], { outcome: { outcome: 'selected', optionId: 'ra' } }],
    ['allow', [{ optionId: 'ro', name: 'Reject only', kind: 'reject_once' }], { outcome: { outcome: 'cancelled' } }],
  ] as const) {
    let autoOutcome: unknown
    const autoHarness = makeHarness(t, {
      onPrompt: async (_params, api) => {
        autoOutcome = await api.requestPermission({
          sessionId: 'sess-test',
          toolCall: { toolCallId: 'tc-auto', title: 'Auto check' },
          options: [...options],
        })
        return 'end_turn'
      },
    }, { sessionPermission: policy })
    const autoId = await autoHarness.manager.act({
      action: 'create',
      profileId: 'codex',
      cwd: process.cwd(),
      initialPrompt: 'Auto policy fallback',
    })
    assert.ok(autoId !== undefined)
    await waitUntil(() => autoHarness.manager.conversation(autoId)?.status === 'idle')
    assert.deepEqual(autoOutcome, expected)
  }
})

test('maps non-normal ACP StopReason values to native V4 turn/end while keeping session idle', async t => {
  const cases = [
    ['max_tokens', { kind: 'max-tokens' }],
    ['refusal', { kind: 'error', error: { message: 'The ACP agent refused to continue this turn.', code: 'ACP_REFUSAL' } }],
    ['max_turn_requests', { kind: 'error', error: { message: 'The ACP agent reached its maximum per-turn request limit.', code: 'ACP_MAX_TURN_REQUESTS' } }],
    ['cancelled', { kind: 'aborted', reason: { kind: 'user' } }],
  ] as const
  let step = 0
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `turn-${String(step)}` } })
      return cases[step++]![0]
    },
  })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'StopReason 0',
  })
  assert.ok(id !== undefined)
  for (let i = 0; i < cases.length; i += 1) {
    if (i > 0) await h.manager.act({ action: 'prompt', id, text: `StopReason ${String(i)}` })
    await waitUntil(() => h.manager.conversation(id)?.status === 'idle' && h.manager.conversation(id)?.stopReason === cases[i]![0])
    const summary = h.manager.state().conversations.find(item => item.id === id)
    assert.equal(summary?.stopReason, cases[i]![0])
    const events = h.native.stored.get(id)!.events
    assertV4ToolInvariants(events)
    const turnEnds = events.filter(ev => ev.type === 'turn/end')
    assert.deepEqual(turnEnds.at(-1)?.data.reason, cases[i]![1])
  }
})

test('handles $/cancel_request for pending permission and elicitation requests cleanly', async t => {
  const registered = deferred<void>()
  let permOutcome: unknown
  let elicitOutcome: unknown
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (_params, api) => {
      const p = api.requestPermission({
        sessionId: 'sess-test',
        toolCall: { toolCallId: 'tc-perm', title: 'Run rm' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      }, 'perm-rpc-1').then(res => { permOutcome = res })
      const q = api.requestElicitation({
        mode: 'form',
        message: 'Pick',
        requestedSchema: { type: 'object', properties: { pick: { type: 'string', enum: ['a', 'b'] } } },
      }, 'elicit-rpc-1').then(res => { elicitOutcome = res })
      // Wait for client to register both requests, then cancel both + send unknown id.
      await registered.promise
      api.cancelRequest('nonexistent-id')
      api.cancelRequest('perm-rpc-1')
      api.cancelRequest('elicit-rpc-1')
      await Promise.all([p, q])
      return 'end_turn'
    },
  })
  let observedPermId: string | undefined
  let observedQuestionId: string | undefined
  const service = h.manager.createCompanionService(h.ready)
  t.after(service.subscribe((change: AcpSessionChangeEvent) => {
    if (change.kind !== 'conversation') return
    const view = service.getConversation(change.id)
    if (!view?.pendingPermission || !view.pendingQuestion) return
    observedPermId = view.pendingPermissionRequests[0]?.requestId
    observedQuestionId = view.pendingQuestionRequests[0]?.requestId
    registered.resolve()
  }))
  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Test cancel_request',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => service.getConversation(id)?.status === 'idle')

  assert.ok(observedPermId !== undefined && observedQuestionId !== undefined)
  assert.deepEqual(permOutcome, { code: -32800, message: 'Request cancelled' })
  assert.deepEqual(elicitOutcome, { code: -32800, message: 'Request cancelled' })
  assert.equal(h.manager.conversation(id)?.pendingPermission, false)
  assert.equal(h.manager.conversation(id)?.pendingQuestion, false)
  assertV4ToolInvariants(h.native.stored.get(id)!.events)

  const actionRoute = h.routes.get(`${SESSION_API_PREFIX}/action`)!
  const stalePermRes = await actionRoute.fetch(new Request(`http://dsh.local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'permission', id, requestId: observedPermId, optionId: 'allow' }),
  }))
  assert.equal(stalePermRes.status, 409)
  const staleQRes = await actionRoute.fetch(new Request(`http://dsh.local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'question', id, requestId: observedQuestionId, outcome: 'decline' }),
  }))
  assert.equal(staleQRes.status, 409)
})

test('handles session_info_update title:null reset and ISO updatedAt without overriding pinned titles', async t => {
  const validIso = '2026-12-25T12:00:00.000Z'
  const validMs = Date.parse(validIso)
  const laterIso = '2026-12-25T13:30:00.000Z'
  const laterMs = Date.parse(laterIso)
  let capturedApi: { update: (u: Record<string, unknown>) => void } | undefined
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (_params, api) => {
      capturedApi = api
      return 'end_turn'
    },
  })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Original prompt line\nSecond line',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.ok(capturedApi !== undefined)

  capturedApi.update({ sessionUpdate: 'session_info_update', title: 'Dynamic Title', updatedAt: validIso })
  await waitUntil(() => h.manager.conversation(id)?.title === 'Dynamic Title' && h.manager.conversation(id)?.updatedAt === validMs)

  capturedApi.update({ sessionUpdate: 'session_info_update', title: null, updatedAt: null })
  await waitUntil(() => h.manager.conversation(id)?.title === 'Original prompt line')
  assert.equal(h.manager.conversation(id)?.updatedAt, validMs)

  await h.manager.act({ action: 'rename', id, title: 'Pinned Title' })
  capturedApi.update({ sessionUpdate: 'session_info_update', title: 'Should Be Ignored', updatedAt: 'not-a-date' })
  capturedApi.update({ sessionUpdate: 'session_info_update', title: null, updatedAt: laterIso })
  await waitUntil(() => h.manager.conversation(id)?.updatedAt === laterMs)
  assert.equal(h.manager.conversation(id)?.title, 'Pinned Title')
})

test('a turn arriving during preflight blocks ordinary handoff until the user confirms a forced takeover', async t => {
  let peer: FakeAgentApi | undefined
  const h = makeHarness(t, {
    sessionId: 'original', sessionCapabilities: { delete: true }, onSessionReady(api) { peer = api },
  })
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'First' })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  h.ctx.provide('agentPresets', {
    resolve: async () => {
      if (!h.manager.isRunning(id)) {
        assert.ok(peer)
        peer.update({ sessionUpdate: 'autonomous_turn_start', summary: 'Background work' })
        await waitUntil(() => h.manager.isRunning(id))
      }
      return { id: 'default' }
    },
  })
  const request = { action: 'release', id, confirmedDeleteId: 'original' } as const
  await assert.rejects(h.manager.act(request), /cannot hand .*running/)
  assert.deepEqual(h.native.resolvedAgents, [])
  assert.equal(h.manager.isRunning(id), true)
  assert.equal(h.acps[0]!.recorded.some(r => r.method === 'session/delete'), false)
  await h.manager.act({ ...request, force: true })
  await h.manager.dispose()
  assert.deepEqual(h.native.resolvedAgents, [id])
  assert.equal(h.acps.length, 2)
  assert.deepEqual(h.acps[1]!.recorded.filter(r => r.method.startsWith('session/')).map(r => [r.method, (r.params as { sessionId?: string }).sessionId]), [
    ['session/delete', 'original'],
  ])
})

test('handoff needs the correct native Agent and failed remote cleanup leaves DSH in charge without retries', async t => {
  const h = makeHarness(t, {
    sessionId: 'original', sessionCapabilities: { delete: true, resume: true },
    deleteSessionError: { code: -32603, message: 'deletion refused' },
  })
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'History' })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  const release = () => h.manager.act({ action: 'release', id, confirmedDeleteId: 'original' })
  const deletions = () => h.acps.flatMap(fake => fake.recorded.filter(r => r.method === 'session/delete'))
  const service = h.manager.createCompanionService(h.ready)
  for (const reply of [undefined, {}, { agent: { id: 'another-session' } }]) {
    h.native.hooks.resolveAgent = async () => reply
    await assert.rejects(release(), /Could not activate native DSH agent/)
    assert.equal(service.isAcpOwned(id), true)
    assert.equal(deletions().length, 0)
  }
  h.native.hooks.resolveAgent = undefined
  await release()
  assert.equal(service.isAcpOwned(id), false)
  assert.equal(h.manager.conversation(id)?.status, 'released')
  assert.deepEqual(userTexts(h.native.stored.get(id)!.events), ['History'])
  await release()
  await h.manager.stopForArchive(id)
  await h.manager.dispose()
  assert.deepEqual(deletions().map(r => r.params), [{ sessionId: 'original' }])
})

test('a lost delete connection cannot change native ownership or append a late ACP turn', async t => {
  let peer: FakeAgentApi | undefined
  const h = makeHarness(t, {
    sessionId: 'original', sessionCapabilities: { delete: true }, silentDeleteSession: true,
    onSessionReady(api) { peer = api },
  })
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'First' })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  h.native.hooks.resolveAgent = async sessionId => {
    assert.ok(peer)
    peer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'During activation' } })
    await new Promise<void>(resolve => setImmediate(resolve))
    return { agent: { id: sessionId } }
  }
  const release = h.manager.act({ action: 'release', id, confirmedDeleteId: 'original' })
  await waitUntil(() => h.acps[0]!.recorded.some(r => r.method === 'session/delete'))
  const saved = h.domains.get(conversationDomain.name)!.tables.conversations![id] as Record<string, unknown>
  assert.equal(saved.released, true)
  assert.deepEqual(h.native.resolvedAgents, [id])
  assert.ok(peer)
  peer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Late ACP output' } })
  peer.closeOutput()
  await release
  assert.equal(h.manager.conversation(id)?.status, 'released')
  assert.equal(h.manager.conversation(id)?.lastError, undefined)
  assert.deepEqual(userTexts(h.native.stored.get(id)!.events), ['First'])
  assert.equal(h.native.stored.get(id)!.events.filter(event => event.type === 'turn/start').length, 1)
})

test('storage refusing writes rejects handoff before activation and keeps the original binding on reload', async t => {
  const fake = { sessionId: 'remote', sessionCapabilities: { delete: true, resume: true } }
  const h = makeHarness(t, fake)
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'History' })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  await h.manager.stopForArchive(id)
  h.faults.refusePut = true
  const path = `${SESSION_API_PREFIX}/action`
  const res = await h.routes.get(path)!.fetch(new Request(`http://dsh.local${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'release', id, confirmedDeleteId: 'remote' }),
  }))
  assert.equal(res.status, 409)
  const failure = await res.json()
  assert.equal(failure.error.code, 'handoff-storage')
  assert.match(failure.error.message, /could not save the handoff/i)
  assert.deepEqual(h.native.resolvedAgents, [])
  assert.equal(h.manager.isAcpOwned(id), true)
  await h.manager.dispose()
  assert.equal(h.acps.length, 1)
  assert.equal(h.acps[0]!.recorded.some(r => r.method === 'session/delete'), false)
  const resumed = makeHarness(t, fake, {}, {}, h.domains)
  resumed.native.stored.set(id, h.native.stored.get(id)!)
  await resumed.ready
  assert.equal(resumed.manager.isAcpOwned(id), true)
  await resumed.manager.act({ action: 'prompt', id, text: 'Continue' })
  await waitUntil(() => resumed.manager.conversation(id)?.status === 'idle')
  assert.deepEqual(resumed.acps[0]!.recorded.filter(r => r.method.startsWith('session/')).map(r => [r.method, (r.params as { sessionId?: string }).sessionId]), [
    ['session/resume', 'remote'], ['session/prompt', 'remote'],
  ])
  assert.deepEqual(userTexts(resumed.native.stored.get(id)!.events), ['History', 'Continue'])
})

test('failed storage preflight leaves an active turn intact even on forced handoff without deletion', async t => {
  let finish!: () => void
  const running = new Promise<void>(resolve => { finish = resolve })
  const h = makeHarness(t, { onPrompt: async () => { await running; return 'end_turn' } })
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'In progress' })
  assert.ok(id)
  await waitUntil(() => h.acps[0]?.recorded.some(r => r.method === 'session/prompt') === true)
  h.faults.refusePut = true
  await assert.rejects(h.manager.act({ action: 'release', id, confirmedDeleteId: null, force: true }), /could not save the handoff/i)
  assert.equal(h.manager.isRunning(id), true)
  assert.equal(h.manager.conversation(id)?.live, true)
  assert.deepEqual(h.native.resolvedAgents, [])
  assert.equal(h.native.stored.get(id)!.events.some(event => event.type === 'turn/end'), false)
  h.faults.refusePut = false
  finish()
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  await h.manager.act({ action: 'prompt', id, text: 'Still ACP' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.deepEqual(h.acps[0]!.recorded.filter(r => r.method === 'session/prompt').map(r => promptTextOf(r.params as Record<string, unknown>)), ['In progress', 'Still ACP'])
})

test('an uncommitted handoff never publishes DSH ownership and explicit retry commits and deletes only once', async t => {
  let peer: FakeAgentApi | undefined
  const fake = { sessionId: 'original', sessionCapabilities: { delete: true, resume: true }, onSessionReady(api: FakeAgentApi) { peer = api } }
  const h = makeHarness(t, fake)
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'History' })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  const request = { action: 'release', id, confirmedDeleteId: 'original' } as const
  const service = h.manager.createCompanionService(h.ready)
  const deletions = () => h.acps.flatMap(peer => peer.recorded.filter(r => r.method === 'session/delete'))
  const observedOwners: boolean[] = []
  const unsubscribe = service.subscribe(() => { observedOwners.push(service.isAcpOwned!(id)) })
  let committing = false
  let failCommit!: () => void
  const blocked = new Promise<void>(resolve => { failCommit = resolve })
  h.faults.beforePut = async (table, key, value) => {
    if (table !== 'conversations' || key !== id || !(value as { released?: boolean }).released) return
    h.faults.beforePut = undefined
    committing = true
    await blocked
    throw new Error('single failed commit')
  }
  const first = h.manager.act(request)
  try {
    await waitUntil(() => committing)
    assert.deepEqual(h.native.resolvedAgents, [id])
    assert.equal(service.isAcpOwned!(id), true)
    assert.equal(h.manager.conversation(id)?.released, undefined)
    assert.equal(h.manager.state().conversations[0]?.status, 'idle')
    assert.equal(deletions().length, 0)
    await assert.rejects(h.manager.act(request), /already being handed back/)
    await assert.rejects(h.manager.act({ action: 'prompt', id, text: 'Not yet' }), /being handed back/)
  } finally {
    failCommit()
  }
  await assert.rejects(first, /could not save the handoff/i)
  unsubscribe()
  assert.ok(observedOwners.length > 0 && observedOwners.every(owned => owned))
  assert.equal(service.isAcpOwned!(id), true)
  assert.equal(h.manager.conversation(id)?.handoffPending, true)
  assert.equal(h.manager.conversation(id)?.canDeleteSession, true)
  assert.equal(h.manager.conversation(id)?.acpSessionId, 'original')
  assert.equal(deletions().length, 0)
  await assert.rejects(h.manager.act({ action: 'prompt', id, text: 'Blocked' }), /could not save the handoff/i)
  assert.ok(peer)
  peer.update({ sessionUpdate: 'autonomous_turn_start', summary: 'Late ACP wake' })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(userTexts(h.native.stored.get(id)!.events), ['History'])
  assert.equal((h.domains.get(conversationDomain.name)!.tables.conversations![id] as { released?: true }).released, undefined)
  h.faults.beforePut = (table, key, value) => {
    if (table === 'conversations' && key === id && (value as { released?: boolean }).released) {
      h.manager.syncExternalTitle(id, 'Renamed during commit')
    }
  }
  await h.manager.act(request)
  await h.manager.act(request)
  assert.equal(service.isAcpOwned!(id), false)
  assert.equal(h.manager.conversation(id)?.handoffPending, undefined)
  await h.manager.dispose()
  assert.deepEqual(deletions().map(r => r.params), [{ sessionId: 'original' }])
  const resumed = makeHarness(t, fake, {}, {}, h.domains)
  resumed.native.stored.set(id, h.native.stored.get(id)!)
  await resumed.ready
  assert.equal(resumed.manager.isAcpOwned(id), false)
  assert.equal(resumed.manager.conversation(id)?.status, 'released')
  assert.equal(resumed.manager.conversation(id)?.title, 'Renamed during commit')
  await resumed.manager.act(request)
  await assert.rejects(resumed.manager.act({ action: 'prompt', id, text: 'Cannot reach ACP' }), /handed back to DSH/)
  assert.equal(resumed.acps.length, 0)
})

test('a rejected handoff marker leaves ACP able to write without activating a native agent', async t => {
  const h = makeHarness(t, { sessionId: 'remote', sessionCapabilities: { delete: true } })
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Before' })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  h.faults.beforePut = (_table, _key, value) => {
    if ((value as { handoffPrepared?: true }).handoffPrepared) throw new Error('cannot reserve binding')
  }
  await assert.rejects(h.manager.act({ action: 'release', id, confirmedDeleteId: 'remote' }), /could not save the handoff/i)
  assert.deepEqual(h.native.resolvedAgents, [])
  assert.equal(h.manager.conversation(id)?.handoffPending, undefined)
  await h.manager.act({ action: 'prompt', id, text: 'After' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.deepEqual(userTexts(h.native.stored.get(id)!.events), ['Before', 'After'])
  assert.equal(h.acps[0]!.recorded.some(r => r.method === 'session/delete'), false)
})

test('a forced takeover that cannot reserve the handoff still closes the cancelled native turn', async t => {
  const h = makeHarness(t, { onPrompt: async () => new Promise(() => {}) })
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'In progress' })
  assert.ok(id)
  await waitUntil(() => h.manager.isRunning(id) && h.manager.conversation(id)?.live === true)
  h.faults.beforePut = (_table, _key, value) => {
    if ((value as { handoffPrepared?: true }).handoffPrepared) throw new Error('cannot reserve binding')
  }
  await assert.rejects(h.manager.act({ action: 'release', id, confirmedDeleteId: null, force: true }), /could not save the handoff/i)
  assert.equal(h.manager.isAcpOwned(id), true)
  assert.equal(h.manager.conversation(id)?.stopReason, 'cancelled')
  assert.equal(h.native.stored.get(id)!.events.filter(event => event.type === 'turn/end').length, 1)
  assert.deepEqual(h.native.resolvedAgents, [])
})

test('a failed final write without deletion stays blocked until retry or restart with a fresh writer', async t => {
  const fake = { sessionId: 'original', sessionCapabilities: { resume: true } }
  const h = makeHarness(t, fake)
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Before' })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  h.faults.beforePut = (_table, _key, value) => {
    if ((value as { released?: boolean }).released) h.faults.refusePut = true
  }
  const request = { action: 'release', id, confirmedDeleteId: null } as const
  await assert.rejects(h.manager.act(request), /could not save the handoff/i)
  await assert.rejects(h.manager.act(request), /could not save the handoff/i)
  assert.deepEqual(h.native.resolvedAgents, [id])
  assert.equal(h.manager.isAcpOwned(id), true)
  assert.equal(h.manager.conversation(id)?.handoffPending, true)
  await h.manager.dispose()
  const hot = makeHarness(t, fake, {}, {}, h.domains)
  hot.native.stored.set(id, h.native.stored.get(id)!)
  hot.native.liveAgents.set(id, h.native.liveAgents.get(id)!)
  await hot.ready
  assert.equal(hot.manager.isAcpOwned(id), true)
  assert.equal(hot.manager.conversation(id)?.handoffPending, true)
  await assert.rejects(hot.manager.act({ action: 'prompt', id, text: 'Blocked' }), /could not save the handoff/i)
  await hot.manager.act(request)
  assert.equal(hot.manager.conversation(id)?.status, 'released')
  assert.equal(hot.acps.length, 0)

  const resumed = makeHarness(t, fake, {}, {}, h.domains)
  resumed.native.stored.set(id, h.native.stored.get(id)!)
  await resumed.ready
  assert.equal(resumed.manager.isAcpOwned(id), true)
  assert.equal(resumed.manager.conversation(id)?.handoffPending, undefined)
  await resumed.manager.act({ action: 'prompt', id, text: 'After' })
  await waitUntil(() => resumed.manager.conversation(id)?.status === 'idle')
  await resumed.manager.act(request)
  assert.equal(resumed.native.liveAgents.get(id)?.cachedLastTurn, 2)
  assert.deepEqual(userTexts(resumed.native.stored.get(id)!.events), ['Before', 'After'])
})

test('release reuses live idle connection, backgrounds cold-spawn delete drained by dispose, and skips legacy undefined canDeleteSession', async t => {
  // 1. Live idle release reuses the existing ACP connection for session/delete (0 extra spawns).
  const liveHarness = makeHarness(t, {
    sessionId: 'live-remote',
    sessionCapabilities: { resume: true, delete: true, close: true },
    onPrompt: async (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return 'end_turn'
    },
  })
  const liveId = await liveHarness.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Live release',
  })
  assert.ok(liveId !== undefined)
  await waitUntil(() => liveHarness.manager.conversation(liveId)?.status === 'idle')
  await liveHarness.manager.act({ action: 'release', id: liveId, confirmedDeleteId: 'live-remote' })
  assert.equal(liveHarness.acps.length, 1)
  assert.deepEqual(liveHarness.acps[0]!.recorded.filter(r => r.method === 'session/delete').map(r => r.params), [{ sessionId: 'live-remote' }])
  assert.equal(liveHarness.manager.conversation(liveId)?.canDeleteSession, false)

  // 2. Hibernated release returns immediately without waiting on slow cold-spawn delete; dispose() drains it.
  let resolveDeleteStarted!: () => void
  const deleteStarted = new Promise<void>(resolve => { resolveDeleteStarted = resolve })
  let resolveAllowDelete!: () => void
  const allowDelete = new Promise<void>(resolve => { resolveAllowDelete = resolve })
  const bgHarness = makeHarness(t, count => ({
    sessionId: count === 0 ? 'cold-remote' : 'unrelated',
    sessionCapabilities: { resume: true, delete: true, close: true },
    ...count === 1 ? {
      onInitialize: async () => {
        resolveDeleteStarted()
        await allowDelete
      },
    } : {},
    onPrompt: async (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return 'end_turn'
    },
  }))
  const bgId = await bgHarness.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Offline release',
  })
  assert.ok(bgId !== undefined)
  await waitUntil(() => bgHarness.manager.conversation(bgId)?.status === 'idle')
  await bgHarness.manager.act({ action: 'disconnect', id: bgId })
  assert.equal(bgHarness.manager.conversation(bgId)?.live, false)

  await bgHarness.manager.act({ action: 'release', id: bgId, confirmedDeleteId: 'cold-remote' })
  assert.equal(bgHarness.manager.conversation(bgId)?.released, true)
  assert.equal(bgHarness.manager.conversation(bgId)?.status, 'released')
  assert.equal(bgHarness.manager.conversation(bgId)?.canDeleteSession, false)
  await deleteStarted

  let disposed = false
  const disposing = bgHarness.manager.dispose().then(() => { disposed = true })
  await Promise.resolve()
  assert.equal(disposed, false)
  resolveAllowDelete()
  await disposing
  assert.equal(bgHarness.acps.length, 2)
  assert.deepEqual(bgHarness.acps[1]!.recorded.filter(r => r.method === 'session/delete').map(r => r.params), [{ sessionId: 'cold-remote' }])
  assert.equal(bgHarness.acps[1]!.recorded.some(r => r.method === 'session/new'), false)

  // 3. Legacy record with canDeleteSession: undefined never cold-spawns a delete process.
  const ctx = new Context()
  const store = createMemoryStorage(ctx)
  createMemoryNativeSessions(ctx)
  const legacyId = 'session-77777777-1111-4111-8111-777777777777'
  store.domains.set(conversationDomain.name, {
    global: undefined,
    tables: {
      conversations: {
        [legacyId]: {
          id: legacyId,
          profileId: 'codex',
          profileLabel: 'Codex',
          title: 'Legacy',
          cwd: process.cwd(),
          createdAt: 1,
          updatedAt: 1,
          revision: 1,
          status: 'idle',
          acpSessionId: 'legacy-acp-1',
          configOptions: [],
        },
      },
      preferences: {},
    },
  })
  let legacySpawns = 0
  const legacyCfg = normalizeConfig({
    profiles: [{ id: 'codex', label: 'Codex', command: 'fake-codex', args: ['acp'] }],
  })
  const legacyManager = new AcpSessionManager(ctx, legacyCfg, () => {
    legacySpawns += 1
    throw new Error('unexpected cold spawn for legacy canDeleteSession: undefined')
  })
  t.after(async () => {
    await legacyManager.dispose()
    await ctx.fiber.dispose()
  })
  await legacyManager.open()
  await legacyManager.act({ action: 'release', id: legacyId, confirmedDeleteId: null })
  assert.equal(legacySpawns, 0)
})

test('rememberSelection persists empty effort when advertised and rejects unadvertised empty or whitespace effort', async t => {
  const optionsWithDefault = () => ([
    {
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: '', name: 'Provider default' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
  ])
  const h = makeHarness(t, () => ({
    loadSession: true,
    configOptions: optionsWithDefault(),
    onPrompt: async (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return 'end_turn'
    },
  }))

  const id1 = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'First' })
  assert.ok(id1 !== undefined)
  await waitUntil(() => h.manager.conversation(id1)?.status === 'idle')
  await h.manager.act({ action: 'config', id: id1, optionId: 'thought_level', value: 'high' })
  await h.manager.act({ action: 'config', id: id1, optionId: 'thought_level', value: '' })
  assert.deepEqual(h.domains.get(conversationDomain.name)?.tables.preferences?.codex, { effort: '' })

  // Survives reopening a fresh manager over the same storage domain.
  await h.manager.dispose()
  const h2 = makeHarness(t, () => ({
    loadSession: true,
    configOptions: optionsWithDefault(),
    onPrompt: async (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return 'end_turn'
    },
  }), {}, {}, h.domains)
  await h2.ready
  const id2 = await h2.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Second' })
  assert.ok(id2 !== undefined)
  await waitUntil(() => h2.manager.conversation(id2)?.status === 'idle')
  assert.equal(h2.manager.conversation(id2)!.configOptions.find((o: AcpConfigOption) => o.id === 'thought_level')?.currentValue, '')

  // Rejected counterparts: unadvertised "" rejects without overwriting "high"; whitespace-only is ignored by rememberSelection.
  const strictHarness = makeHarness(t, () => ({
    loadSession: true,
    configOptions: [
      {
        id: 'thought_level',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
          { value: '   ', name: 'Blank' },
        ],
      },
    ],
    onPrompt: async (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return 'end_turn'
    },
  }))
  const strictId = await strictHarness.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Strict effort',
  })
  assert.ok(strictId !== undefined)
  await waitUntil(() => strictHarness.manager.conversation(strictId)?.status === 'idle')
  await strictHarness.manager.act({ action: 'config', id: strictId, optionId: 'thought_level', value: 'high' })
  await assert.rejects(
    () => strictHarness.manager.act({ action: 'config', id: strictId, optionId: 'thought_level', value: '' }),
  )
  await strictHarness.manager.act({ action: 'config', id: strictId, optionId: 'thought_level', value: '   ' })
  assert.deepEqual(strictHarness.domains.get(conversationDomain.name)?.tables.preferences?.codex, { effort: 'high' })
})

test('interactive sessions render resource and resource_link content blocks and ignore invalid blocks', async t => {
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (_params, api) => {
      api.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'resource', resource: { uri: 'file:///tmp/notes.md', text: 'hello notes' } },
      })
      api.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'resource_link', uri: 'https://example.com/spec', title: 'Spec' },
      })
      api.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'unknown_future_block' },
      })
      return 'end_turn'
    },
  })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Show resources',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')

  const texts = assistantTexts(h.native.stored.get(id)!.events)
  assert.equal(texts.length, 1)
  assert.match(texts[0]!, /\[Resource: file:\/\/\/tmp\/notes\.md\]\nhello notes/)
  assert.match(texts[0]!, /\[Resource: Spec\]\(https:\/\/example\.com\/spec\)/)
})

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('blank-session handling adopts agentless blank sessions, mints fresh ids for live Agent-owned blanks preserving lastTurn on release, and falls back when non-blank', async t => {
  const worktreeCwd = `${process.cwd()}/.worktrees/native-wt`
  const blankId = 'session-91919191-1111-4111-8111-111111111111'
  const agentBlankId = 'session-93939393-3333-4333-8333-333333333333'
  const usedId = 'session-92929292-2222-4222-8222-222222222222'
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'adopted ok' } })
      return 'end_turn'
    },
  })

  const makeLive = (id: string, cwd: string, events: { seq: number; type: string; data: Record<string, unknown>; surfaceOp?: unknown }[]) => {
    const obj = {
      id,
      cwd,
      events,
      flushedCount: 0,
      closedCount: 0,
      detachedCount: 0,
      append(batch: readonly unknown[]) {
        const added = []
        for (const item of batch) {
          const tuple = item as [string, Record<string, unknown>, { surfaceOp?: unknown }?]
          const ev = {
            seq: events.length,
            type: tuple[0],
            data: structuredClone(tuple[1]),
            ...tuple[2]?.surfaceOp === undefined ? {} : { surfaceOp: tuple[2].surfaceOp },
          }
          events.push(ev)
          added.push(ev)
        }
        return added
      },
    }
    h.native.stored.set(id, obj)
    h.native.live.set(id, obj)
    return obj
  }

  const blankSession = makeLive(blankId, worktreeCwd, [
    { seq: 0, type: 'system/message', surfaceOp: 'append', data: { message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [] } } },
  ])
  const agentBlankSession = makeLive(agentBlankId, process.cwd(), [])
  const liveAgentCtx = new Context()
  const liveAgent = { id: agentBlankId, ctx: liveAgentCtx, session: agentBlankSession }
  const turnBoundaryOf = (session: { events: { type: string; data: Record<string, unknown> }[] }) => {
    let lastTurn = 0
    for (const ev of session.events) {
      if ((ev.type === 'turn/start' || ev.type === 'turn/end') && typeof ev.data.turn === 'number') {
        if (ev.data.turn > lastTurn) lastTurn = ev.data.turn
      }
    }
    return { lastTurn }
  }
  Object.assign(h.ctx.get('agents') as unknown as Record<string, unknown>, {
    get: (id: string) => (id === agentBlankId ? liveAgent : undefined),
    turnBoundaryOf,
  })
  Object.assign(h.ctx.get('workingDirectory') as unknown as Record<string, unknown>, {
    get: (target: unknown) => (target === liveAgent ? worktreeCwd : undefined),
  })
  Object.assign(h.native.workspace, { sessionIds: [agentBlankId] })
  makeLive(usedId, process.cwd(), [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])

  // 1. Agentless blank session adopts in place.
  const adoptedId = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: worktreeCwd,
    workspaceId: 'ws-default',
    sessionId: blankId,
    initialPrompt: 'First turn inside agentless blank session',
  })
  assert.equal(adoptedId, blankId)
  assert.equal(h.manager.conversation(blankId)?.cwd, worktreeCwd)
  await waitUntil(() => h.manager.conversation(blankId)?.status === 'idle')
  const sessionNewParams = h.acps[0]!.recorded.find(rec => rec.method === 'session/new')?.params as { cwd?: string }
  assert.equal(sessionNewParams.cwd, worktreeCwd)
  assert.equal(blankSession.events.filter(ev => ev.type === 'system/message').length, 1)
  assertV4ToolInvariants(blankSession.events)

  // 2. Live Agent-owned blank session mints a fresh sessionId, inherits workingDirectory cwd + workspaceId,
  // leaves the blank session at 0 turns, and preserves lastTurn === 2 across releaseToDsh.
  const mintedFromAgent = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    sessionId: agentBlankId,
    initialPrompt: 'Turn 1 from Hero',
  })
  assert.ok(mintedFromAgent !== undefined && mintedFromAgent !== agentBlankId && NATIVE_TARGET_ID.test(mintedFromAgent))
  assert.equal(h.manager.conversation(mintedFromAgent)?.cwd, worktreeCwd)
  assert.equal(h.manager.conversation(mintedFromAgent)?.workspaceId, 'ws-default')
  assert.equal(agentBlankSession.events.length, 0)
  await waitUntil(() => h.manager.conversation(mintedFromAgent)?.status === 'idle')
  const mintedSessionNew = h.acps[1]!.recorded.find(rec => rec.method === 'session/new')?.params as { cwd?: string }
  assert.equal(mintedSessionNew.cwd, worktreeCwd)
  await h.manager.act({ action: 'prompt', id: mintedFromAgent, text: 'Turn 2' })
  await waitUntil(() => h.manager.conversation(mintedFromAgent)?.status === 'idle' && userTexts(h.native.stored.get(mintedFromAgent)!.events).length === 2)
  await h.manager.act({ action: 'release', id: mintedFromAgent, confirmedDeleteId: null })
  assert.equal(turnBoundaryOf(h.native.stored.get(mintedFromAgent)!).lastTurn, 2)
  assert.equal(agentBlankSession.events.length, 0)

  // 3. Non-blank sessionId falls back to minting a fresh session-<uuid>.
  const fallbackFromUsed = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    sessionId: usedId,
    initialPrompt: 'Should mint fresh id',
  })
  assert.ok(fallbackFromUsed !== undefined && fallbackFromUsed !== usedId && NATIVE_TARGET_ID.test(fallbackFromUsed))

  // 4. Already-adopted sessionId also falls back to minting a fresh session-<uuid>.
  const fallbackFromDuplicate = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    sessionId: blankId,
    initialPrompt: 'Duplicate should mint fresh id',
  })
  assert.ok(fallbackFromDuplicate !== undefined && fallbackFromDuplicate !== blankId && NATIVE_TARGET_ID.test(fallbackFromDuplicate))

  // Releasing adopted agentless blank session keeps borrowed handle untouched.
  await h.manager.act({ action: 'release', id: blankId, confirmedDeleteId: null })
  assert.equal(blankSession.closedCount, 0)
  assert.equal(blankSession.detachedCount, 0)
})

test('actionSchema and session manager handle multimodal image/file attachments, enforce promptCapabilities.image, and expose dshCallId', async t => {
  // Valid and rejected schema cases.
  assert.equal(actionSchema.safeParse({
    action: 'create',
    profileId: 'codex',
    cwd: '/tmp',
    initialPrompt: '',
    attachments: [{ type: 'image', mediaType: 'image/png', data: TINY_PNG_BASE64, name: 'tiny.png' }],
  }).success, true)
  assert.equal(actionSchema.safeParse({
    action: 'prompt',
    id: 'session-1',
    text: '',
    attachments: [{ type: 'file', name: 'README.md', path: '/tmp/README.md' }],
  }).success, true)
  assert.equal(actionSchema.safeParse({
    action: 'steer',
    id: 'session-1',
    text: '',
    attachments: [{ type: 'image', mediaType: 'image/jpeg', data: TINY_PNG_BASE64 }],
  }).success, true)
  for (const invalid of [
    { action: 'create', profileId: 'codex', cwd: '/tmp', initialPrompt: '' },
    { action: 'create', profileId: 'codex', cwd: '/tmp', initialPrompt: '   ', attachments: [] },
    { action: 'prompt', id: 'session-1', text: '' },
    { action: 'steer', id: 'session-1', text: '   ' },
    { action: 'create', profileId: 'codex', cwd: '/tmp', initialPrompt: 'x', sessionId: 'not-a-session-uuid' },
    {
      action: 'prompt',
      id: 'session-1',
      text: 'x',
      attachments: [{ type: 'image', mediaType: 'image/png', data: 'not-canonical-base64!!!' }],
    },
    {
      action: 'prompt',
      id: 'session-1',
      text: 'x',
      attachments: [{ type: 'image', mediaType: 'image/bmp', data: TINY_PNG_BASE64 }],
    },
  ]) {
    assert.equal(actionSchema.safeParse(invalid).success, false, `expected schema rejection for ${JSON.stringify(invalid)}`)
  }

  // 1. Agent advertising image + embeddedContext receives image + resource_link blocks and exposes dshCallId.
  const capturedPrompts: unknown[] = []
  const capturedSteers: unknown[] = []
  let releaseSteerWait!: () => void
  const steerArrived = new Promise<void>(resolve => { releaseSteerWait = resolve })
  const h = makeHarness(t, {
    loadSession: true,
    steering: true,
    promptCapabilities: { image: true, embeddedContext: true },
    onSteer: async params => {
      capturedSteers.push(params.prompt)
      releaseSteerWait()
      return { outcome: 'injected' }
    },
    onPrompt: async (params, api) => {
      capturedPrompts.push(params.prompt)
      if (capturedPrompts.length === 1) {
        api.update({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-perm-1',
          title: 'Run shell',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: 'ls' },
        })
        await api.requestPermission({
          sessionId: 'sess-test',
          toolCall: { toolCallId: 'tc-perm-1', title: 'Run shell', kind: 'execute' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ],
        })
        await api.requestPermission({
          sessionId: 'sess-test',
          toolCall: { title: 'Unlinked approval' },
          options: [{ optionId: 'allow2', name: 'Allow', kind: 'allow_once' }],
        })
        api.update({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-perm-1',
          status: 'completed',
          content: [{ type: 'terminal', output: 'done', exitCode: 0 }],
        })
      } else if (capturedPrompts.length === 2) {
        await steerArrived
      }
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return 'end_turn'
    },
  })

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: '',
    attachments: [
      { type: 'image', mediaType: 'image/png', data: TINY_PNG_BASE64, name: 'shot.png' },
      { type: 'file', name: 'spec.md', path: '/tmp/spec.md', mimeType: 'text/markdown' },
    ],
  })
  assert.ok(id !== undefined)
  await waitUntil(() => h.manager.conversation(id)?.pendingPermission === true)
  const firstPerm = h.manager.conversation(id)!.pendingPermissionRequests[0]!
  const loggedToolCall = h.native.stored.get(id)!.events.find(ev => ev.type === 'tool/call')!
  assert.equal(firstPerm.dshCallId, loggedToolCall.data.callId)

  await h.manager.act({ action: 'permission', id, requestId: firstPerm.requestId, optionId: 'allow' })
  await waitUntil(() => h.manager.conversation(id)?.pendingPermissionRequests.length === 1)
  const unlinkedPerm = h.manager.conversation(id)!.pendingPermissionRequests[0]!
  assert.equal(unlinkedPerm.dshCallId, undefined)
  await h.manager.act({ action: 'permission', id, requestId: unlinkedPerm.requestId, optionId: 'allow2' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')

  assert.deepEqual(capturedPrompts[0], [
    { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
    { type: 'resource_link', uri: 'file:///tmp/spec.md', name: 'spec.md', mimeType: 'text/markdown' },
  ])
  assert.equal(h.manager.conversation(id)?.title, 'shot.png')

  // Multimodal steer delivers image + text blocks to _session/steering.
  await h.manager.act({ action: 'prompt', id, text: 'Start second turn' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'running')
  await h.manager.act({
    action: 'steer',
    id,
    text: 'Focus on top',
    attachments: [{ type: 'image', mediaType: 'image/png', data: TINY_PNG_BASE64 }],
  })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.deepEqual(capturedSteers, [[
    { type: 'image', data: TINY_PNG_BASE64, mimeType: 'image/png' },
    { type: 'text', text: 'Focus on top' },
  ]])

  // File attachment without embeddedContext falls back to text block.
  const textFallbackHarness = makeHarness(t, {
    loadSession: true,
    steering: true,
    promptCapabilities: { image: false, embeddedContext: false },
    onPrompt: async (params, api) => {
      capturedPrompts.push(params.prompt)
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'saw file' } })
      return 'end_turn'
    },
  })
  const fallbackId = await textFallbackHarness.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Read attached',
    attachments: [{ type: 'file', name: 'snippet.ts', text: 'export const x = 1' }],
  })
  assert.ok(fallbackId !== undefined)
  await waitUntil(() => textFallbackHarness.manager.conversation(fallbackId)?.status === 'idle')
  assert.deepEqual(capturedPrompts.at(-1), [
    { type: 'text', text: '[File: snippet.ts]\nexport const x = 1' },
    { type: 'text', text: 'Read attached' },
  ])

  // 2. Agent without image capability rejects fresh create cleanly after initialize (never sends session/prompt).
  const noImagePrompts: unknown[] = []
  const noImageHarness = makeHarness(t, {
    loadSession: true,
    promptCapabilities: { image: false },
    onPrompt: async params => {
      noImagePrompts.push(params.prompt)
      return 'end_turn'
    },
  })
  const failedId = await noImageHarness.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Describe image',
    attachments: [{ type: 'image', mediaType: 'image/png', data: TINY_PNG_BASE64 }],
  })
  assert.ok(failedId !== undefined)
  await waitUntil(() => noImageHarness.manager.conversation(failedId)?.status === 'error')
  assert.equal(noImageHarness.manager.conversation(failedId)?.lastError, 'The selected ACP agent does not advertise image prompt support.')
  assert.equal(noImagePrompts.length, 0)
  const failedTurnEnd = noImageHarness.native.stored.get(failedId)!.events.find(ev => ev.type === 'turn/end')!
  assert.equal((failedTurnEnd.data.reason as { kind?: string }).kind, 'error')

  // Subsequent prompt on an existing non-image session rejects before opening a turn.
  const eventsBefore = noImageHarness.native.stored.get(failedId)!.events.length
  await assert.rejects(
    noImageHarness.manager.act({
      action: 'prompt',
      id: failedId,
      text: 'Retry image',
      attachments: [{ type: 'image', mediaType: 'image/png', data: TINY_PNG_BASE64 }],
    }),
    /does not advertise image prompt support/,
  )
  assert.equal(noImageHarness.native.stored.get(failedId)!.events.length, eventsBefore)

  // Ready staged preload rejects unsupported image synchronously before creating a session.
  const stagedId = await noImageHarness.manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() })
  assert.ok(stagedId !== undefined)
  await assert.rejects(
    noImageHarness.manager.act({
      action: 'create',
      profileId: 'codex',
      cwd: process.cwd(),
      stagedId,
      initialPrompt: 'Preload image',
      attachments: [{ type: 'image', mediaType: 'image/png', data: TINY_PNG_BASE64 }],
    }),
    /does not advertise image prompt support/,
  )
  assert.equal(noImageHarness.manager.state().staged?.id, stagedId)
})
