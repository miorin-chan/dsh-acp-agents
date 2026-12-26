import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createFakeAcp } from '../fixtures/fake-agent.mts'
import { assertV4ToolInvariants, createMemoryNativeSessions, createMemoryStorage, makeHarness, waitUntil } from '../fixtures/session-harness.mts'
import { normalizeConfig } from '../lib/config.js'
import { AcpRuntimeSettingsStore } from '../lib/runtime-settings.js'
import { AcpSessionManager } from '../lib/session-manager.js'
import { SESSION_API_PREFIX } from '../lib/session-routes.js'
import { actionSchema, conversationDomain } from '../lib/session-schema.js'
import { NATIVE_TARGET_ID } from '../lib/session-protocol.js'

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

  await h.manager.act({ action: 'release', id })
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
    h.manager.act({ action: 'release', id }),
    /cannot hand this ACP session back to DSH while .*running.*pending-permissions/,
  )
  assert.equal(h.manager.conversation(id)?.released, undefined)

  await h.manager.act({ action: 'release', id, force: true })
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

test('HTTP routes validate action payloads and recover interrupted active bindings on reopen', async t => {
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

  assert.equal(actionSchema.safeParse({ action: 'release', id }).success, true)
  assert.equal(actionSchema.safeParse({ action: 'release', id, force: true }).success, true)
  assert.equal(actionSchema.safeParse({ action: 'release', id, force: 'yes' }).success, false)
  assert.equal(actionSchema.safeParse({ action: 'invalid' }).success, false)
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
  assert.equal(opts2.find(o => o.id === 'model')?.currentValue, 'm2')
  assert.equal(opts2.find(o => o.id === 'thought_level')?.currentValue, 'high')
  assert.equal(opts2.find(o => o.id === 'mode')?.currentValue, 'agent')

  // Staged Hero preload also inherits m2 + high, and updating effort via stage_config updates persisted preference.
  const stagedId = await h.manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() })
  assert.ok(stagedId !== undefined)
  assert.equal(h.manager.state().staged?.configOptions.find(o => o.id === 'model')?.currentValue, 'm2')
  assert.equal(h.manager.state().staged?.configOptions.find(o => o.id === 'thought_level')?.currentValue, 'high')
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
  assert.equal(opts3.find(o => o.id === 'model')?.currentValue, 'm2')
  assert.equal(opts3.find(o => o.id === 'thought_level')?.currentValue, 'low')
  assert.equal(opts3.find(o => o.id === 'mode')?.currentValue, 'agent')

  // Resuming Session 1 via session/load still restores Session 1's own saved config (high + plan), not Session 3's.
  await h2.manager.act({ action: 'restart', id: id1, fresh: false })
  const resumed1 = h2.manager.conversation(id1)!.configOptions
  assert.equal(resumed1.find(o => o.id === 'model')?.currentValue, 'm2')
  assert.equal(resumed1.find(o => o.id === 'thought_level')?.currentValue, 'high')
  assert.equal(resumed1.find(o => o.id === 'mode')?.currentValue, 'plan')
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
  assert.equal(opts2.find(o => o.id === 'model')?.currentValue, 'm1')
  assert.equal(opts2.find(o => o.id === 'thought_level')?.currentValue, 'high')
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
  assert.equal(manager.state().staged?.configOptions.find(o => o.id === 'model')?.currentValue, 'm2')
  assert.equal(manager.state().staged?.configOptions.find(o => o.id === 'thought_level')?.currentValue, 'high')
  await manager.act({ action: 'unstage', id: staged2 })

  // Editing profile.model in Settings clears remembered model while preserving remembered effort.
  await settings.applyPatch({
    upsertProfile: { id: 'codex', label: 'Codex', command: 'fake-codex', args: ['acp'], model: 'm3' },
  })
  const staged3 = await manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() })
  assert.ok(staged3 !== undefined)
  assert.equal(manager.state().staged?.configOptions.find(o => o.id === 'model')?.currentValue, 'm3')
  assert.equal(manager.state().staged?.configOptions.find(o => o.id === 'thought_level')?.currentValue, 'high')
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
    h.manager.act({ action: 'release', id, force: true }),
    /Agent preset "broken-preset" failed to load: missing tool/,
  )
  assert.equal(h.manager.conversation(id)?.live, true)
  assert.equal(h.manager.conversation(id)?.pendingPermission, true)
  assert.equal(h.manager.conversation(id)?.released, undefined)
  assert.equal(h.manager.isAcpOwned(id), true)
  assert.deepEqual(h.native.resolvedAgents, [])

  // Once healthy, release stops the process, activates DSH agent, and records composed preset.
  mode = 'healthy'
  await h.manager.act({ action: 'release', id, force: true })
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
    h.manager.act({ action: 'release', id, force: true }),
    /activation failed/,
  )
  assert.equal(runningDuringResolve, false)
  assert.equal(h.manager.isRunning(id), false)
  assert.equal(h.manager.isAcpOwned(id), true)
  assert.equal(h.manager.conversation(id)?.released, undefined)
  assert.equal(h.manager.conversation(id)?.status, 'idle')
  assert.equal(h.manager.conversation(id)?.lastError, 'activation failed')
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
  await assert.rejects(h.manager.act({ action: 'release', id }), /pending-questions/)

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

  await waitUntil(() => h.manager.conversation(id)?.pendingQuestionRequests.some(item => item.requestId !== req1.requestId) === true)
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
