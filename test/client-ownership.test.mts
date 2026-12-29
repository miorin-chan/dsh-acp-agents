import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { makeHarness, waitUntil } from '../fixtures/session-harness.mts'
import type { AcpConversationView, AcpStateView } from '../src/lib/session-protocol.ts'
import type * as SessionStore from '../src/client/session-store.ts'
import { createMockSseStream, toUrl, type MockSseStream } from './sse-mock.mts'

const compiled = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/session-store.ts', import.meta.url))],
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
})
const { AcpSessionStore, readConversationState } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].contents).toString('base64')}`) as typeof SessionStore

function conversation(id: string, revision: number, status: AcpConversationView['status'] = 'idle'): AcpConversationView {
  return {
    id,
    revision,
    status,
    title: id,
    cwd: '/work',
    workspaceId: 'workspace',
    profileId: 'test',
    profileLabel: 'Test',
    live: true,
    hasSession: true,
    canLoadSession: true,
    pendingPermission: false,
    pendingPermissionRequests: [],
    pendingQuestion: false,
    pendingQuestionRequests: [],
    cancelling: false,
    updatedAt: 2,
    createdAt: 1,
    configOptions: [],
  }
}

async function fixture(t: TestContext, onAction?: () => Promise<Response>) {
  const globals = globalThis as Record<string, unknown>
  const oldDocument = globals.document
  globals.document = Object.assign(new EventTarget(), { hidden: false, baseURI: 'https://example.invalid/' })
  const streams: MockSseStream[] = []
  const store = new AcpSessionStore()
  t.after(() => {
    store.dispose()
    globals.document = oldDocument
  })
  const original = conversation('a', 10, 'running')
  const other = conversation('b', 1)
  const catalog = (a: AcpConversationView, revision: number): AcpStateView => ({
    defaultCwd: '/work', profiles: [{ id: 'test', label: 'Test' }], processes: [], conversations: [a, other], revision,
  })
  const actions: unknown[] = []
  let latest = catalog(original, 11)
  t.mock.method(globalThis, 'fetch', async (rawInput: string | URL | Request, init: RequestInit) => {
    const url = toUrl(rawInput)
    if (url.pathname.endsWith('/events')) {
      const s = createMockSseStream(init)
      streams.push(s)
      return s.response
    }
    if (url.pathname.endsWith('/state')) return Response.json(latest)
    if (url.pathname.endsWith('/conversation')) {
      const record = url.searchParams.get('id') === 'a' ? original : other
      return Response.json({ revision: record.revision, conversation: record })
    }
    if (url.pathname.endsWith('/action')) {
      actions.push(JSON.parse(String(init.body)))
      return onAction?.() ?? Response.json({ ok: true })
    }
    throw new Error(`Unexpected request to ${url}`)
  })
  const stopMain = store.start(false)
  await store.refresh()
  const stopWatch = store.watchConversation('a')
  t.after(() => { stopWatch(); stopMain() })
  const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))
  await tick()
  const stream = () => streams.at(-1)!
  const state = async (record: AcpConversationView, revision: number) => {
    latest = catalog(record, revision)
    stream().emit('state', latest)
    await tick()
  }
  const detail = async (record: AcpConversationView) => {
    stream().emit('conversation', { revision: record.revision, conversation: record })
    await tick()
  }
  await state(original, 11)
  await detail(original)
  return { store, stream, state, detail, actions, stopWatch, tick }
}

test('rewind can inspect the effective blank-session recipient without changing active ownership', async t => {
  const { store, actions } = await fixture(t)
  store.setHeroMode({ kind: 'native' })
  const { getHeroTarget, getSnapshot } = store.activeSessionService
  assert.deepEqual(getHeroTarget(), { kind: 'native' })
  store.setHeroMode({ kind: 'acp', profileId: 'test' })
  assert.deepEqual(getHeroTarget(), { kind: 'acp', profileId: 'test' })
  store.setHeroMode({ kind: 'acp', profileId: 'missing' })
  assert.deepEqual(getHeroTarget(), { kind: 'native' })
  store.focusStagedHero('test', '/work')
  assert.deepEqual(getHeroTarget(), { kind: 'acp', profileId: 'test' })
  assert.equal(getSnapshot().conversationId, 'a')
  assert.deepEqual(actions, [])
})

test('a lost response and two reopened clients recover one committed follow-up without replay', async t => {
  const first = Promise.withResolvers<string>()
  const received: unknown[] = []
  const host = makeHarness(t, {
    sessionId: 'original',
    onPrompt(params) {
      received.push(params.prompt)
      return received.length === 1 ? first.promise : 'end_turn'
    },
  })
  await host.ready
  const id = await host.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'One' })
  assert.ok(id)
  await waitUntil(() => received.length === 1)
  const globals = globalThis as Record<string, unknown>
  const oldDocument = globals.document
  globals.document = Object.assign(new EventTarget(), { hidden: false, baseURI: 'https://example.invalid/' })
  t.after(() => { globals.document = oldDocument })
  const actions: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init: RequestInit) => {
    const url = toUrl(input)
    if (url.pathname.endsWith('/events')) return createMockSseStream(init).response
    const res = await host.routes.get(url.pathname)!.fetch(new Request(url, init))
    if (url.pathname.endsWith('/action')) {
      actions.push(JSON.parse(String(init.body)).action)
      assert.equal(res.status, 200)
      throw new TypeError('lost response')
    }
    return res
  })
  const open = async () => {
    const client = new AcpSessionStore()
    t.after(() => client.dispose())
    client.start(false)
    client.watchConversation(id)
    await client.refresh()
    return client
  }
  const client = await open()
  assert.equal(await client.enqueue('Two', id), true)
  const rows = client.getSnapshot().active?.queuedPrompts
  assert.equal(rows?.[0]?.text, 'Two')
  client.dispose()
  const windows = await Promise.all([open(), open()])
  for (const tab of windows) assert.deepEqual(tab.getSnapshot().active?.queuedPrompts, rows)
  first.resolve('end_turn')
  await waitUntil(() => received.length === 2 && host.manager.conversation(id)?.status === 'idle')
  for (const tab of windows) {
    await tab.refresh()
    assert.equal(tab.getSnapshot().active?.queuedPrompts, undefined)
  }
  assert.deepEqual(actions, ['enqueue'])
  assert.deepEqual(received, [[{ type: 'text', text: 'One' }], [{ type: 'text', text: 'Two' }]])
})

const item = { id: crypto.randomUUID(), version: 0, state: 'pending', text: 'While starting', attachmentNames: [] } as const
const queued = { queue: { count: 1, revision: crypto.randomUUID() }, queuedPrompts: [item] }

test('a change of queue revision invalidates stale details and review items cannot be steered in bulk', async t => {
  const { store, detail, state, actions } = await fixture(t)
  await detail({ ...conversation('a', 11, 'running'), ...queued })
  const queue = { ...queued.queue, revision: crypto.randomUUID() }
  await state({ ...conversation('a', 12, 'running'), queue }, 13)
  assert.equal(readConversationState(store.getSnapshot(), 'a')?.view.queuedPrompts, undefined)
  await detail({ ...conversation('a', 12, 'running'), canSteer: true, queue, queuedPrompts: [{ ...item, state: 'review' }] })
  assert.equal(await store.steerAllQueued('a'), false)
  await detail({ ...conversation('a', 13), queue, queuedPrompts: [{ ...item, state: 'review' }] })
  assert.deepEqual(actions, [])
})

test('a missing remote binding after startup preserves drafts and queued prompts without waking a new session', async t => {
  const { store, detail, actions } = await fixture(t)
  await detail({ ...conversation('a', 11, 'starting'), live: false, hasSession: false, ...queued })
  store.setDraft('a', 'Keep this draft')

  await detail({ ...conversation('a', 12), live: false, hasSession: false, ...queued })
  assert.equal(store.isAcpOwned('a'), true)
  assert.equal(await store.create('test', '/work', 'Stale Hero draft', { sessionId: 'a' }), undefined)
  assert.equal(await store.sendQueuedNow(item, 'a'), false)
  assert.equal(await store.send('Keep this draft', 'a'), false)
  assert.equal(await store.steer('Steer', 'a'), false)
  assert.equal(await store.enqueue('Another follow-up', 'a'), false)
  await store.setConfig('mode', 'accept', 'a')
  await store.restart('a')
  assert.deepEqual(actions, [])
  assert.deepEqual(store.getSnapshot().active?.queuedPrompts, [item])
  assert.equal(store.getSnapshot().drafts.a, 'Keep this draft')
})

test('releasing a session locks ACP mutations and clears companion focus', async t => {
  const { store, state, detail, actions } = await fixture(t)
  await detail({ ...conversation('a', 11, 'running'), ...queued })
  store.setDraft('a', 'Typed draft')
  assert.equal(store.activeSessionService.getSnapshot().view, 'conversation')

  await state({ ...conversation('a', 12, 'released'), released: true }, 14)
  await detail(conversation('a', 11))
  assert.deepEqual(store.activeSessionService.getSnapshot(), { panelActive: false, view: 'none' })
  assert.equal(await store.send('Stale send', 'a'), false)
  assert.equal(await store.steer('Stale steer', 'a'), false)
  assert.equal(await store.removeQueued(item, 'a'), false)
  assert.equal(await store.updateQueued(item, 'other', 'a'), false)
  assert.equal(readConversationState(store.getSnapshot(), 'a'), undefined)
  assert.equal(await store.rename('Stale rename', 'a'), false)
  await store.cancel('a')
  await store.setConfig('mode', 'accept', 'a')
  await store.disconnect('a')
  await store.restart('a')
  assert.deepEqual(actions, [])
})

test('regular release never sends authorization to discard queued items', async t => {
  const { store, actions } = await fixture(t)
  assert.equal(await store.release('a', null), true)
  assert.equal(actions.length, 1)
  assert.deepEqual(actions[0], { action: 'release', id: 'a', confirmedDeleteId: null })
})

test('forced release sends the confirmed target even when a newer snapshot has a different binding', async t => {
  const { store, detail, actions } = await fixture(t)
  await detail({ ...conversation('a', 11, 'running'), acpSessionId: 'newer', canDeleteSession: true })
  assert.equal(await store.release('a', 'confirmed', true), true)
  assert.deepEqual(actions, [{ action: 'release', id: 'a', confirmedDeleteId: 'confirmed', force: true }])
})

test('release with onError isolates failure from store error state while still refreshing released conflicts', async t => {
  let stateFetches = 0
  const { store } = await fixture(t, async () =>
    Response.json({ ok: false, error: { code: 'released', message: 'already released' } }, { status: 409 }),
  )
  const originalFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (rawInput: string | URL | Request, init?: RequestInit) => {
    const url = toUrl(rawInput)
    if (url.pathname.endsWith('/state')) stateFetches += 1
    return originalFetch(url, init)
  })
  const before = store.getSnapshot()
  const seen: string[] = []
  assert.equal(await store.release('a', null, false, { onError: message => seen.push(message) }), false)
  assert.deepEqual(seen, ['already released'])
  assert.equal(store.getSnapshot().error, before.error)
  assert.equal(store.getSnapshot().errorSeq, before.errorSeq)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(stateFetches > 0)
})

test('session API and SSE prefer globalThis.__DSH_TRANSPORT__.fetch over globalThis.fetch', async t => {
  const globals = globalThis as Record<string, unknown>
  const oldDocument = globals.document
  const oldTransport = globals.__DSH_TRANSPORT__
  globals.document = Object.assign(new EventTarget(), { hidden: false, baseURI: 'https://example.invalid/harness/' })
  const seenUrls: string[] = []
  let globalCalled = false
  t.mock.method(globalThis, 'fetch', async () => {
    globalCalled = true
    throw new Error('globalThis.fetch should not be called when __DSH_TRANSPORT__.fetch is present')
  })
  globals.__DSH_TRANSPORT__ = {
    fetch: async (input: string, init?: RequestInit) => {
      const url = toUrl(input)
      seenUrls.push(url.pathname)
      if (url.pathname.endsWith('/events')) return createMockSseStream(init).response
      return Response.json({ defaultCwd: '/work', profiles: [], processes: [], conversations: [], revision: 1 })
    },
  }
  const store = new AcpSessionStore()
  t.after(() => {
    store.dispose()
    globals.document = oldDocument
    if (oldTransport === undefined) delete globals.__DSH_TRANSPORT__
    else globals.__DSH_TRANSPORT__ = oldTransport
  })
  const stop = store.start(false)
  await store.refresh()
  await new Promise(resolve => setTimeout(resolve, 0))
  stop()
  assert.equal(globalCalled, false)
  assert.ok(seenUrls.includes('/harness/api/acp-agents/sessions/state'))
  assert.ok(seenUrls.includes('/harness/api/acp-agents/sessions/events'))
})
