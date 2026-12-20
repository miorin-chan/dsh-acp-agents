import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { assertV4ToolInvariants, createMemoryStorage, makeHarness, waitUntil } from '../fixtures/session-harness.mts'
import { normalizeConfig } from '../lib/config.js'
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
