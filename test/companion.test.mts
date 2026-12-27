import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { assertV4ToolInvariants, createMemoryNativeSessions, createMemoryStorage, makeHarness, waitUntil } from '../fixtures/session-harness.mts'
import { createFakeAcp, type FakeAgentOptions } from '../fixtures/fake-agent.mts'
import { normalizeConfig } from '../lib/config.js'
import { AcpRuntimeSettingsStore } from '../lib/runtime-settings.js'
import { AcpSessionManager } from '../lib/session-manager.js'
import { registerSessionRoutes, SESSION_API_PREFIX } from '../lib/session-routes.js'
import { SETTINGS_API_PATH } from '../lib/session-protocol.js'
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
  assert.equal(service.isAcpOwned?.(id), true)
  assert.equal(service.isAcpOwned?.('session-unknown'), false)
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

  // DSH 0.4.0-rc.1 passes SessionStopRequest `{ sessionIds }` to workspace/session-stop and awaits it.
  const stopHook = listeners.get('workspace/session-stop')![0]!
  const stopped: string[] = []
  let resolveStop!: () => void
  const stopPending = new Promise<void>(resolve => { resolveStop = resolve })
  t.mock.method(AcpSessionManager.prototype, 'isAcpOwned', (id: string) => id === 'acp-owned-1')
  t.mock.method(AcpSessionManager.prototype, 'stopForArchive', async (id: string) => {
    stopped.push(id)
    await stopPending
  })
  let stopSettled = false
  const stopPromise = Promise.resolve(stopHook({ sessionIds: ['acp-owned-1', 'other-unknown'] })).then(() => { stopSettled = true })
  await Promise.resolve()
  assert.deepEqual(stopped, ['acp-owned-1'])
  assert.equal(stopSettled, false, 'workspace/session-stop must await stopForArchive')
  resolveStop()
  await stopPromise
  assert.equal(stopSettled, true)
})

test('lists and attaches external ACP sessions via HTTP and companion service (replay, resume-only, duplicate guard)', async t => {
  const h = makeHarness(t, count => ({
    sessionCapabilities: { list: true, resume: true },
    loadSession: count !== 3,
    externalSessions: [
      { sessionId: 'ext-replay', cwd: process.cwd(), title: 'Replayed Session' },
      { sessionId: 'ext-resume', cwd: process.cwd(), title: 'Resume Only Session' },
    ],
    externalSessionsNextCursor: 'page-2',
    loadSessionReplayUpdates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Part 1 ' } },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Part 2' } },
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } },
      { sessionUpdate: 'tool_call', toolCallId: 'r-t1', title: 'Read', kind: 'read', status: 'completed' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } },
    ],
  }))
  const service = h.manager.createCompanionService(h.ready)

  const missingProfile = await h.routes.get(`${SESSION_API_PREFIX}/external`)!.fetch(
    new Request(`http://dsh.local${SESSION_API_PREFIX}/external`),
  )
  assert.equal(missingProfile.status, 400)

  const extRes = await h.routes.get(`${SESSION_API_PREFIX}/external`)!.fetch(
    new Request(`http://dsh.local${SESSION_API_PREFIX}/external?profileId=codex&cwd=${encodeURIComponent(process.cwd())}`),
  )
  assert.equal(extRes.status, 200)
  const extBody = await extRes.json() as { ok: boolean; sessions: { sessionId: string }[]; nextCursor?: string }
  assert.equal(extBody.ok, true)
  assert.deepEqual(extBody.sessions.map(s => s.sessionId), ['ext-replay', 'ext-resume'])
  assert.equal(extBody.nextCursor, 'page-2')

  const serviceList = await service.listExternalSessions('codex', { cwd: process.cwd() })
  assert.equal(serviceList.sessions.length, 2)

  // Attach via session/load replay merges consecutive user_message_chunk updates into one user message.
  const actionRoute = h.routes.get(`${SESSION_API_PREFIX}/action`)!
  const attachRes = await actionRoute.fetch(new Request(`http://dsh.local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'attach_external',
      profileId: 'codex',
      sessionId: 'ext-replay',
      cwd: process.cwd(),
      title: 'Attached Replay',
    }),
  }))
  assert.equal(attachRes.status, 200)
  const attachedId = ((await attachRes.json()) as { id: string }).id
  const replayedEvents = h.native.stored.get(attachedId)!.events
  assertV4ToolInvariants(replayedEvents)
  const userMsgs = replayedEvents.filter(ev => ev.type === 'user/message')
  assert.equal(userMsgs.length, 1)
  assert.equal(((userMsgs[0]!.data.content as { text?: string }[])[0]?.text), 'Part 1 Part 2')

  // Duplicate attach for the same external sessionId is rejected.
  await assert.rejects(
    () => service.attachExternalSession({ profileId: 'codex', sessionId: 'ext-replay', cwd: process.cwd() }),
    /already attached/u,
  )

  // Attach resume-only session creates an empty 0-turn native session.
  const resumeId = await service.attachExternalSession({
    profileId: 'codex',
    sessionId: 'ext-resume',
    cwd: process.cwd(),
    title: 'Attached Resume',
  })
  assert.ok(h.native.stored.get(resumeId) !== undefined)
  assert.equal(h.native.stored.get(resumeId)!.events.some(ev => ev.type === 'turn/start'), false)
  assert.equal(service.getConversation(resumeId)?.acpSessionId, 'ext-resume')
})

test('remote session/delete honors stop vs archive, release ordering, explicit delete, and staged global MCP invalidation', async t => {
  const createManagedHarness = (
    fakeOptions: FakeAgentOptions | ((count: number) => FakeAgentOptions),
    deleteRemoteOnReleaseOrArchive: boolean,
  ) => {
    const ctx = new Context()
    const routes = new Map<string, { path: string; fetch: (req: Request) => Promise<Response> }>()
    ctx.provide('connection', {
      fetch: {
        register(route: { path: string; fetch: (req: Request) => Promise<Response> }) {
          routes.set(route.path, route)
          return () => { routes.delete(route.path) }
        },
      },
    })
    ctx.provide('workingDirectory', { defaultDirectory: process.cwd() })
    createMemoryStorage(ctx)
    const native = createMemoryNativeSessions(ctx)
    const acps: ReturnType<typeof createFakeAcp>[] = []
    let count = 0
    const spawn = (spec: Parameters<ReturnType<typeof createFakeAcp>['spawn']>[0]) => {
      const opts = typeof fakeOptions === 'function' ? fakeOptions(count) : fakeOptions
      count += 1
      const fake = createFakeAcp(opts)
      acps.push(fake)
      return fake.spawn(spec)
    }
    const config = normalizeConfig({
      deleteRemoteOnReleaseOrArchive,
      profiles: [{ id: 'codex', label: 'Codex', command: 'fake-codex', args: ['acp'] }],
      disposeEofGraceMs: 40,
      disposeGraceMs: 25,
    })
    const settingsStore = new AcpRuntimeSettingsStore(ctx, config)
    const manager = new AcpSessionManager(ctx, config, spawn, settingsStore)
    const ready = Promise.all([manager.open(), settingsStore.open()]).then(() => undefined)
    registerSessionRoutes(ctx, manager, ready, settingsStore)
    t.after(async () => {
      await manager.dispose()
      await settingsStore.dispose()
      await ctx.fiber.dispose()
    })
    return { ctx, manager, settingsStore, native, acps, ready, routes }
  }

  // Case 1: toggle=true -> stopForArchive does NOT delete; handleArchived deletes & clears flags;
  // failed release does NOT delete; successful release deletes & sets canDeleteSession=false (no double delete).
  const on = createManagedHarness({
    sessionCapabilities: { resume: true, delete: true, close: true },
    onPrompt: (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return 'end_turn'
    },
  }, true)
  await on.ready

  const archiveId = await on.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'archive me' })
  assert.ok(archiveId !== undefined)
  await waitUntil(() => on.manager.conversation(archiveId)?.status === 'idle')
  await on.manager.stopForArchive(archiveId)
  assert.equal(on.manager.conversation(archiveId)?.live, false)
  assert.equal(on.acps[0]!.recorded.some(r => r.method === 'session/delete'), false)

  await on.manager.handleArchived(archiveId)
  assert.ok(on.acps.some(fake => fake.recorded.some(r => r.method === 'session/delete')))
  assert.equal(on.manager.conversation(archiveId)?.acpSessionId, undefined)
  assert.equal(on.manager.conversation(archiveId)?.canLoadSession, false)
  assert.equal(on.manager.conversation(archiveId)?.canDeleteSession, false)

  const deleteCountBeforeRelease = on.acps.reduce((n, fake) => n + fake.recorded.filter(r => r.method === 'session/delete').length, 0)
  const releaseId = await on.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'release me' })
  assert.ok(releaseId !== undefined)
  await waitUntil(() => on.manager.conversation(releaseId)?.status === 'idle')

  on.native.hooks.resolveAgent = async () => { throw new Error('takeover failed') }
  await assert.rejects(() => on.manager.act({ action: 'release', id: releaseId }), /takeover failed/u)
  assert.equal(
    on.acps.reduce((n, fake) => n + fake.recorded.filter(r => r.method === 'session/delete').length, 0),
    deleteCountBeforeRelease,
  )

  const releaseService = on.manager.createCompanionService(on.ready)
  assert.equal(releaseService.isAcpOwned?.(releaseId), true)
  on.native.hooks.resolveAgent = undefined
  await on.manager.act({ action: 'release', id: releaseId })
  assert.equal(releaseService.isAcpOwned?.(releaseId), false)
  const deleteCountAfterRelease = on.acps.reduce((n, fake) => n + fake.recorded.filter(r => r.method === 'session/delete').length, 0)
  assert.equal(deleteCountAfterRelease, deleteCountBeforeRelease + 1)
  assert.equal(on.manager.conversation(releaseId)?.canDeleteSession, false)
  await on.manager.handleArchived(releaseId)
  assert.equal(
    on.acps.reduce((n, fake) => n + fake.recorded.filter(r => r.method === 'session/delete').length, 0),
    deleteCountAfterRelease,
  )

  // Changing global mcpServers invalidates an idle staged Hero runtime.
  await on.manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() })
  assert.ok(on.manager.state().staged !== undefined)
  const settingsRes = await on.routes.get(SETTINGS_API_PATH)!.fetch(new Request(`http://dsh.local${SETTINGS_API_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mcpServers: [{ type: 'stdio', name: 'new-srv', command: 'node', args: [] }] }),
  }))
  assert.equal(settingsRes.status, 200)
  await waitUntil(() => on.manager.state().staged === undefined)

  // Case 2: toggle=false -> handleArchived and release skip session/delete, explicit delete still calls it.
  const off = createManagedHarness({
    sessionCapabilities: { resume: true, delete: true },
    onPrompt: (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return 'end_turn'
    },
  }, false)
  await off.ready

  const keepId = await off.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'keep remote' })
  assert.ok(keepId !== undefined)
  await waitUntil(() => off.manager.conversation(keepId)?.status === 'idle')
  await off.manager.handleArchived(keepId)
  assert.equal(off.acps.reduce((n, fake) => n + fake.recorded.filter(r => r.method === 'session/delete').length, 0), 0)

  await off.manager.act({ action: 'delete', id: keepId })
  await waitUntil(() => off.acps.reduce((n, fake) => n + fake.recorded.filter(r => r.method === 'session/delete').length, 0) === 1)
})
