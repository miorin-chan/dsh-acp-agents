import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { assertV4ToolInvariants, makeHarness, waitUntil } from '../fixtures/session-harness.mts'
import {
  ACP_SESSIONS_SERVICE,
  type AcpExtensionEvent,
  type AcpSessionsService,
} from '../lib/companion.js'
import * as hostPlugin from '../index.js'

test('host plugin exports companion service name and preserves acpSessions API surface', async t => {
  assert.equal(ACP_SESSIONS_SERVICE, 'acpSessions')
  assert.equal(typeof hostPlugin.apply, 'function')

  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (text, api) => {
      api.notify('x-harness/reflexes', { nodes: { lint: 'ok' } })
      api.update({ sessionUpdate: 'x-harness/custom', payload: text })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Reply:${text}` } })
      return 'end_turn'
    },
  })

  const service: AcpSessionsService = h.manager.createCompanionService(h.ready)
  const extEvents: AcpExtensionEvent[] = []
  const offExt = service.onExtension('codex', event => { extEvents.push(event) })
  t.after(offExt)

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Hello companion',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => service.getConversation(id)?.status === 'idle')

  const summaries = service.listSummaries()
  assert.equal(summaries.length, 1)
  assert.equal(summaries[0]!.id, id)
  assert.equal(summaries[0]!.profileId, 'codex')
  assert.equal(summaries[0]!.live, true)
  assert.ok(extEvents.some(ev => ev.kind === 'notification' && ev.method === 'x-harness/reflexes'))
  assert.ok(extEvents.some(ev => ev.kind === 'session_update' && ev.sessionUpdate === 'x-harness/custom' && ev.unhandled === true))

  // Autonomous wake turn streams synchronously right after beginAutonomousTurn without dropping updates.
  const turnId = service.beginAutonomousTurn(id, {
    source: 'the-harness:bt',
    trigger: 'REFLEX_FAILED',
    summary: 'Lint reflex escalated',
  })
  service.pushAutonomousUpdate(id, turnId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Autonomous check started.' },
  })
  service.pushAutonomousUpdate(id, turnId, {
    sessionUpdate: 'tool_call',
    toolCallId: 'auto-t1',
    title: 'Verify lint',
    kind: 'execute',
    status: 'completed',
    content: [{ type: 'terminal', output: 'clean', exitCode: 0 }],
  })
  await service.finishAutonomousTurn(id, turnId, { stopReason: 'end_turn' })

  const session = h.native.stored.get(id)!
  assertV4ToolInvariants(session.events)
  assert.ok(session.events.some(ev =>
    ev.type === 'user/message' && (ev.data.source as { acpWake?: { source?: string } })?.acpWake?.source === 'the-harness:bt',
  ))
  assert.ok(session.events.some(ev =>
    ev.type === 'assistant/message'
    && ((ev.data.message as { content?: { type: string; text?: string }[] })?.content ?? [])
      .some(block => block.text === 'Autonomous check started.'),
  ))
})

test('triggerWakePrompt wakes a sleeping ACP session and writes a wake user/message into the native log', async t => {
  const h = makeHarness(t, {
    loadSession: true,
    onPrompt: async (text, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Wake:${text}` } })
      return 'end_turn'
    },
  })
  const service = h.manager.createCompanionService(h.ready)

  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Setup',
  })
  assert.ok(id !== undefined)
  await waitUntil(() => service.getConversation(id)?.status === 'idle')
  await h.manager.act({ action: 'disconnect', id })
  assert.equal(service.getConversation(id)?.live, false)

  await service.triggerWakePrompt(id, 'Recheck CI', { source: 'ci-bot', summary: 'CI green' })
  await waitUntil(() => service.getConversation(id)?.status === 'idle' && service.getConversation(id)?.live === true)

  const session = h.native.stored.get(id)!
  assertV4ToolInvariants(session.events)
  assert.ok(session.events.some(ev =>
    ev.type === 'user/message' && (ev.data.source as { acpWake?: { source?: string } })?.acpWake?.source === 'ci-bot',
  ))
})

test('host plugin registers agent/pre-step guard and workspace archive hooks', async t => {
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>()
  const provided = new Map<string, unknown>()
  const ctx = new Context()
  const scope = Object.assign(Object.create(ctx), {
    connection: { fetch: { register: () => () => {} } },
    provide: (name: string, value: unknown) => { provided.set(name, value) },
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {}
    },
    effect: (fn: () => () => void) => { fn() },
    logger: { warn() {}, debug() {} },
    get: () => undefined,
  })
  const hostCtx = Object.assign(Object.create(ctx), {
    subagents: { registerProvider: () => () => {} },
    subprocess: { spawn: () => { throw new Error('unused') } },
    tools: { include: () => () => {} },
    commands: { register: () => () => {} },
    logger: { warn() {}, debug() {} },
    effect: (fn: () => () => void) => { fn() },
    get: () => undefined,
    inject: (deps: string[], fn: (s: Context) => void) => {
      if (deps.length === 1 && deps[0] === 'connection') {
        fn(scope as Context)
        return { dispose: () => {} }
      }
      return { dispose: () => {} }
    },
  })

  hostPlugin.apply(hostCtx as Context, { profiles: [{ id: 'codex', label: 'Codex', command: 'echo', args: [] }] })
  assert.ok(provided.has(ACP_SESSIONS_SERVICE))
  assert.ok(listeners.has('agent/pre-step'))
  assert.ok(listeners.has('session/event'))
  assert.ok(listeners.has('workspace/session-activity'))
  assert.ok(listeners.has('workspace/session-stop'))
  assert.ok(listeners.has('workspace/session-archived'))

  const preStep = listeners.get('agent/pre-step')![0]!
  let calledNext = false
  await preStep({ agent: { session: { id: 'session-unknown' } } }, async () => {
    calledNext = true
    return { kind: 'allow' }
  })
  assert.equal(calledNext, true)

  const activity = listeners.get('workspace/session-activity')![0]!
  const items = await activity({ sessionId: 'session-unknown' }, async () => [{ kind: 'job' }])
  assert.deepEqual(items, [{ kind: 'job' }])
})
