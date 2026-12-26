import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import type { AcpConversationView, AcpStateView } from '../src/lib/session-protocol.ts'
import type * as SessionStore from '../src/client/session-store.ts'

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
  const oldEventSource = globals.EventSource
  globals.document = Object.assign(new EventTarget(), { hidden: false, baseURI: 'https://example.invalid/' })
  const streams: Stream[] = []
  class Stream extends EventTarget {
    closed = false
    constructor() {
      super()
      streams.push(this)
    }
    close() { this.closed = true }
    emit(type: string, value: unknown) { this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(value) })) }
  }
  globals.EventSource = Stream
  const store = new AcpSessionStore()
  t.after(() => {
    store.dispose()
    globals.document = oldDocument
    globals.EventSource = oldEventSource
  })
  const original = conversation('a', 10, 'running')
  const other = conversation('b', 1)
  const catalog = (a: AcpConversationView, revision: number): AcpStateView => ({
    defaultCwd: '/work', profiles: [{ id: 'test', label: 'Test' }], processes: [], conversations: [a, other], revision,
  })
  const actions: unknown[] = []
  let latest = catalog(original, 11)
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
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
  const stream = () => streams.at(-1)!
  stream().dispatchEvent(new Event('open'))
  const state = (record: AcpConversationView, revision: number) => {
    latest = catalog(record, revision)
    stream().emit('state', latest)
  }
  const detail = (record: AcpConversationView) => stream().emit('conversation', { revision: record.revision, conversation: record })
  state(original, 11)
  detail(original)
  return { store, stream, state, detail, actions, stopWatch }
}

for (const background of [false, true]) {
  test(`another window stopping a turn keeps queued follow-ups paused in the ${background ? 'background' : 'foreground'}`, async t => {
    const { store, state, detail, actions, stream, stopWatch } = await fixture(t)
    assert.ok(store.enqueue('Only on normal completion', 'a'))
    if (background) {
      stopWatch()
      const stopB = store.watchConversation('b')
      t.after(stopB)
      stream().dispatchEvent(new Event('open'))
    }
    const update = (conv: AcpConversationView) => background ? state(conv, conv.revision + 1) : detail(conv)
    update({ ...conversation('a', 11), stopReason: 'cancelled' })
    assert.deepEqual(actions, [])
    assert.equal(store.getSnapshot().queues.a?.length, 1)
    update(conversation('a', 12, 'running'))
    update(conversation('a', 13))
    assert.deepEqual(actions, [{ action: 'prompt', id: 'a', text: 'Only on normal completion' }])
    assert.equal(store.getSnapshot().queues.a, undefined)
  })
}

test('non-normal ACP stop reasons pause queued follow-ups until a normal end_turn completes', async t => {
  const { store, detail, actions } = await fixture(t)
  let rev = 20
  for (const stopReason of ['refusal', 'max_tokens', 'max_turn_requests']) {
    assert.ok(store.enqueue(`after ${stopReason}`, 'a'))
    detail(conversation('a', rev++, 'running'))
    detail({ ...conversation('a', rev++), stopReason })
    assert.deepEqual(actions, [])
    assert.equal(store.getSnapshot().queues.a?.length, 1)
    store.removeQueued(store.getSnapshot().queues.a![0]!.id, 'a')
  }
  assert.ok(store.enqueue('after end_turn', 'a'))
  detail(conversation('a', rev++, 'running'))
  detail({ ...conversation('a', rev++), stopReason: 'end_turn' })
  assert.deepEqual(actions, [{ action: 'prompt', id: 'a', text: 'after end_turn' }])
  assert.equal(store.getSnapshot().queues.a, undefined)
})

test('releasing a session locks ACP mutations, clears companion focus, and drops pending queues', async t => {
  const { store, state, detail, actions } = await fixture(t)
  assert.ok(store.enqueue('Pending item', 'a'))
  store.setDraft('a', 'Typed draft')
  assert.equal(store.activeSessionService.getSnapshot().view, 'conversation')

  state({ ...conversation('a', 12, 'released'), released: true }, 14)
  detail(conversation('a', 11))
  assert.deepEqual(store.activeSessionService.getSnapshot(), { panelActive: false, view: 'none' })
  assert.equal(await store.send('Stale send', 'a'), false)
  assert.equal(await store.steer('Stale steer', 'a'), false)
  assert.equal(await store.rename('Stale rename', 'a'), false)
  await store.cancel('a')
  await store.setConfig('mode', 'accept', 'a')
  await store.disconnect('a')
  await store.restart(false, 'a')
  assert.deepEqual(actions, [])

  // Explicit delete remains allowed on released bindings.
  await store.remove('a')
  assert.deepEqual(actions, [{ action: 'delete', id: 'a' }])
})

test('explicit release dispatches release action and clears the queue on success', async t => {
  const { store, actions } = await fixture(t)
  assert.ok(store.enqueue('Queued before release', 'a'))
  assert.equal(await store.release('a'), true)
  assert.equal(actions.length, 1)
  assert.deepEqual(actions[0], { action: 'release', id: 'a' })
  assert.equal(store.getSnapshot().queues.a, undefined)
})

test('forced release forwards the explicit force flag', async t => {
  const { store, actions } = await fixture(t)
  assert.equal(await store.release('a', true), true)
  assert.deepEqual(actions, [{ action: 'release', id: 'a', force: true }])
})

test('release with onError isolates failure from store error state while still refreshing released conflicts', async t => {
  let stateFetches = 0
  const { store } = await fixture(t, async () =>
    Response.json({ ok: false, error: { code: 'released', message: 'already released' } }, { status: 409 }),
  )
  const originalFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url: URL, init?: RequestInit) => {
    if (url.pathname.endsWith('/state')) stateFetches += 1
    return originalFetch(url, init)
  })
  const before = store.getSnapshot()
  const seen: string[] = []
  assert.equal(await store.release('a', false, { onError: message => seen.push(message) }), false)
  assert.deepEqual(seen, ['already released'])
  assert.equal(store.getSnapshot().error, before.error)
  assert.equal(store.getSnapshot().errorSeq, before.errorSeq)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(stateFetches > 0)
})
