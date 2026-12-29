import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { AcpConversationView, AcpStateView } from '../src/lib/session-protocol.ts'
import type * as SessionStore from '../src/client/session-store.ts'
import { createMockSseStream, toUrl, type MockSseStream } from './sse-mock.mts'

const compiled = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/session-store.ts', import.meta.url))],
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
})
const { AcpSessionStore } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].contents).toString('base64')}`) as typeof SessionStore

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

for (const background of [false, true]) {
  test(`another window stopping a turn keeps queued follow-ups paused in the ${background ? 'background' : 'foreground'}`, async t => {
    const { store, state, detail, actions, stopWatch, tick } = await fixture(t)
    assert.ok(store.enqueue('Only on normal completion', 'a'))
    if (background) {
      stopWatch()
      const stopB = store.watchConversation('b')
      t.after(stopB)
      await tick()
    }
    const update = (conv: AcpConversationView) => background ? state(conv, conv.revision + 1) : detail(conv)
    await update({ ...conversation('a', 11), stopReason: 'cancelled' })
    assert.deepEqual(actions, [])
    assert.equal(store.getSnapshot().queues.a?.length, 1)
    await update(conversation('a', 12, 'running'))
    await update(conversation('a', 13))
    assert.deepEqual(actions, [{ action: 'prompt', id: 'a', text: 'Only on normal completion' }])
    assert.equal(store.getSnapshot().queues.a, undefined)
  })
}

test('non-normal ACP stop reasons pause queued follow-ups until a normal end_turn completes', async t => {
  const { store, detail, actions } = await fixture(t)
  let rev = 20
  for (const stopReason of ['refusal', 'max_tokens', 'max_turn_requests']) {
    assert.ok(store.enqueue(`after ${stopReason}`, 'a'))
    await detail(conversation('a', rev++, 'running'))
    await detail({ ...conversation('a', rev++), stopReason })
    assert.deepEqual(actions, [])
    assert.equal(store.getSnapshot().queues.a?.length, 1)
    store.removeQueued(store.getSnapshot().queues.a![0]!.id, 'a')
  }
  assert.ok(store.enqueue('after end_turn', 'a'))
  await detail(conversation('a', rev++, 'running'))
  await detail({ ...conversation('a', rev++), stopReason: 'end_turn' })
  assert.deepEqual(actions, [{ action: 'prompt', id: 'a', text: 'after end_turn' }])
  assert.equal(store.getSnapshot().queues.a, undefined)
})

test('archiving during a wake keeps queued prompts paused when the original binding goes idle', async t => {
  const { store, detail, actions } = await fixture(t)
  await detail({ ...conversation('a', 11, 'starting'), live: false })
  assert.ok(store.enqueue('After wake', 'a'))
  await detail({ ...conversation('a', 12), live: false, stopReason: 'cancelled' })
  assert.deepEqual(actions, [])
  assert.equal(store.getSnapshot().queues.a?.[0]?.text, 'After wake')
})

test('a missing remote binding after startup preserves drafts and queued prompts without waking a new session', async t => {
  const { store, detail, actions } = await fixture(t)
  await detail({ ...conversation('a', 11, 'starting'), live: false, hasSession: false })
  assert.ok(store.enqueue('While starting', 'a'))
  const queue = store.getSnapshot().queues.a!
  store.setDraft('a', 'Keep this draft')

  await detail({ ...conversation('a', 12), live: false, hasSession: false })
  assert.equal(store.isAcpOwned('a'), true)
  assert.equal(await store.create('test', '/work', 'Stale Hero draft', { sessionId: 'a' }), undefined)
  assert.equal(await store.sendQueuedNow(queue[0]!.id, 'a'), false)
  assert.equal(await store.send('Keep this draft', 'a'), false)
  assert.equal(await store.steer('Steer', 'a'), false)
  assert.equal(store.enqueue('Another follow-up', 'a'), false)
  await store.setConfig('mode', 'accept', 'a')
  await store.restart('a')
  assert.deepEqual(actions, [])
  assert.deepEqual(store.getSnapshot().queues.a, queue)
  assert.equal(store.getSnapshot().drafts.a, 'Keep this draft')
})

test('releasing a session locks ACP mutations and clears companion focus', async t => {
  const { store, state, detail, actions } = await fixture(t)
  assert.ok(store.enqueue('Pending item', 'a'))
  store.setDraft('a', 'Typed draft')
  assert.equal(store.activeSessionService.getSnapshot().view, 'conversation')

  await state({ ...conversation('a', 12, 'released'), released: true }, 14)
  await detail(conversation('a', 11))
  assert.deepEqual(store.activeSessionService.getSnapshot(), { panelActive: false, view: 'none' })
  assert.equal(await store.send('Stale send', 'a'), false)
  assert.equal(await store.steer('Stale steer', 'a'), false)
  assert.equal(await store.rename('Stale rename', 'a'), false)
  await store.cancel('a')
  await store.setConfig('mode', 'accept', 'a')
  await store.disconnect('a')
  await store.restart('a')
  assert.deepEqual(actions, [])
})

test('explicit release dispatches release action and clears the queue on success', async t => {
  const { store, actions } = await fixture(t)
  assert.ok(store.enqueue('Queued before release', 'a'))
  assert.equal(await store.release('a', null), true)
  assert.equal(actions.length, 1)
  assert.deepEqual(actions[0], { action: 'release', id: 'a', confirmedDeleteId: null })
  assert.equal(store.getSnapshot().queues.a, undefined)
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
