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
  return { id, revision, status, title: id, cwd: '/work', workspaceId: 'workspace', profileId: 'test', profileLabel: 'Test',
    live: true, hasSession: true, canLoadSession: true, pendingPermission: false, cancelling: false, updatedAt: 2,
    createdAt: 1, entries: [{ kind: 'user', text: `Request ${revision}`, id: 'u', at: 1 }], configOptions: [] }
}

const takeover = { phase: 'pending', operationId: 'operation', targetId: 'target', workspacePath: '/work',
  workspaceId: 'workspace', level: 'summary', revision: 1 } as const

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
  const reads: AbortSignal[] = []
  let pending: Promise<Response> | undefined
  let latest = catalog(original, 11)
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith('/state')) return Response.json(latest)
    if (url.pathname.endsWith('/conversation')) {
      reads.push(init.signal!)
      const record = url.searchParams.get('id') === 'a' ? original : other
      return pending ?? Response.json({ revision: record.revision, conversation: record })
    }
    if (url.pathname.endsWith('/action')) {
      actions.push(JSON.parse(String(init.body)))
      return onAction?.() ?? Response.json({ ok: true })
    }
    throw new Error(`Unexpected request to ${url}`)
  })
  store.start(true)
  await store.refresh()
  await store.select('a')
  const stream = () => streams.at(-1)!
  stream().dispatchEvent(new Event('open'))
  const state = (record: AcpConversationView, revision: number) => {
    latest = catalog(record, revision)
    stream().emit('state', latest)
  }
  const detail = (record: AcpConversationView) => stream().emit('conversation', { revision: record.revision, conversation: record })
  state(original, 11)
  detail(original)
  return { store, stream, state, detail, reads, actions, setPending(read: Promise<Response>) { pending = read } }
}

test('a delta gap resubscribes, accepts a recovered earlier checkpoint and ignores obsolete reads and frames', async t => {
  const { store, stream, state, detail, reads, setPending, actions } = await fixture(t)
  const previous = stream()
  const delayed = Promise.withResolvers<Response>()
  setPending(delayed.promise)
  assert.ok(store.enqueue('Keep for review'))
  const before = reads.length
  previous.emit('entries', { id: 'a', baseRevision: 11, revision: 12,
    entries: [{ kind: 'assistant', id: 'invalid', at: 3, text: 'Missing base', streaming: true }] })
  assert.equal(previous.closed, true)
  assert.notEqual(stream(), previous)
  assert.equal(reads.length, before + 1)
  assert.equal(store.getSnapshot().active?.revision, 10)
  const restored = conversation('a', 6)
  state(restored, 1)
  detail(restored)
  assert.equal(reads.at(-1)?.aborted, true)
  delayed.resolve(Response.json({ revision: 13, conversation: conversation('a', 13, 'running') }))
  previous.emit('conversation', { revision: 15, conversation: conversation('a', 15) })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(store.getSnapshot().active, restored)
  assert.equal(store.getSnapshot().state?.revision, 1)
  assert.deepEqual(actions, [])
  assert.equal(store.getSnapshot().queues.a?.length, 1)
  stream().emit('entries', { id: 'a', baseRevision: 6, revision: 9,
    entries: [{ kind: 'assistant', id: 'answer', at: 3, text: 'From checkpoint', streaming: true }] })
  detail(conversation('a', 8))
  stream().emit('entries', { id: 'a', baseRevision: 6, revision: 9, entries: [] })
  assert.equal(store.getSnapshot().active?.revision, 9)
  assert.equal(store.getSnapshot().active?.entries.at(-1)?.id, 'answer')
  assert.equal(reads.length, before + 1)
})

for (const background of [false, true]) {
  test(`another window stopping a turn keeps queued follow-ups paused in the ${background ? 'background' : 'foreground'}`, async t => {
    const { store, state, detail, actions, stream } = await fixture(t)
    assert.ok(store.enqueue('Only on normal completion'))
    if (background) {
      await store.select('b')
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

test('a reconnect that missed takeover and cancellation holds the old queue and uses the new token for manual writes', async t => {
  const { store, state, detail, actions, stream } = await fixture(t)
  assert.ok(store.enqueue('Before transfer'))
  store.setDraft('a', 'Unsubmitted draft')
  await store.select('b')
  stream().dispatchEvent(new Event('open'))
  const restored = { ...conversation('a', 16), ownerToken: takeover.operationId }
  state(restored, 2)
  assert.deepEqual(actions, [])
  assert.equal(store.getSnapshot().queues.a, undefined)
  assert.deepEqual(store.getSnapshot().unsent.a, ['Before transfer'])
  assert.equal(store.getSnapshot().drafts.a, 'Unsubmitted draft')
  await store.select('a')
  stream().dispatchEvent(new Event('open'))
  detail(restored)
  assert.ok(await store.send('Deliberate send'))
  assert.ok(await store.rename('Recovered'))
  assert.deepEqual(actions, [
    { action: 'prompt', id: 'a', text: 'Deliberate send', ownerToken: takeover.operationId },
    { action: 'rename', id: 'a', title: 'Recovered', ownerToken: takeover.operationId },
  ])
  assert.deepEqual(store.getSnapshot().unsent.a, ['Before transfer'])
})

test('catalog takeover locks stale detail, draft and companion before a queue can flush', async t => {
  const { store, state, detail, actions } = await fixture(t)
  assert.ok(store.enqueue('Never send'))
  store.setDraft('a', 'Typed draft')
  state({ ...conversation('a', 12), takeover }, 14)
  detail(conversation('a', 11))
  assert.deepEqual(store.activeSessionService.getSnapshot(), { panelActive: false, view: 'none' })
  store.setDraft('a', 'Stale edit')
  assert.equal(store.getSnapshot().drafts.a, 'Typed draft')
  assert.equal(store.getSnapshot().queues.a, undefined)
  assert.deepEqual(store.getSnapshot().unsent.a, ['Never send'])
  assert.equal(store.enqueue('Stale queued send'), false)
  assert.equal(await store.send('Stale send'), false)
  assert.equal(await store.steer('Stale steer'), false)
  assert.equal(await store.rename('Stale rename'), false)
  await store.cancel()
  await store.setConfig('mode', 'accept')
  await store.disconnect()
  await store.restart()
  await store.remove()
  state({ ...conversation('a', 13), takeover: { ...takeover, phase: 'complete' } }, 15)
  assert.equal(await store.send('Also stale'), false)
  assert.deepEqual(actions, [])
})

for (const action of ['prompt', 'steer']) {
  test(`a late ${action} rejection preserves the frozen queue order after takeover`, async t => {
    const delayed = Promise.withResolvers<Response>()
    const { store, state, detail, actions } = await fixture(t, () => delayed.promise)
    detail({ ...conversation('a', 11, 'running'), canSteer: true })
    for (const text of ['first', 'second', 'third']) assert.ok(store.enqueue(text))
    const item = store.getSnapshot().queues.a![1]!
    if (action === 'prompt') detail({ ...conversation('a', 12), stopReason: 'cancelled' })
    const result = action === 'prompt' ? store.sendQueuedNow(item.id) : store.steerQueued(item.id)
    assert.deepEqual(actions, [{ action, id: 'a', text: 'second' }])
    state({ ...conversation('a', 13), takeover }, 14)
    assert.deepEqual(store.getSnapshot().unsent.a, ['first', 'third'])
    delayed.resolve(Response.json({ ok: false, error: { code: 'takeover-conflict', message: 'Frozen' } }, { status: 409 }))
    assert.equal(await result, false)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(store.getSnapshot().unsent.a, ['first', 'second', 'third'])
    assert.equal(store.getSnapshot().queues.a, undefined)
    assert.equal(actions.length, 1)
  })
}
