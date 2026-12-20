import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { build } from 'esbuild'
import { createElement } from 'react'
import { act, create } from 'react-test-renderer'
import { createUiPrimitivesStub } from '../fixtures/ui-primitives-stub.mts'

// Exercise the real ACP adapter without a network stream or a running shell. The shared package
// tests the independent browser registrations, native rows, menu keys, drag, paging and search.
const require = createRequire(import.meta.url)
const result = await build({
  absWorkingDir: import.meta.dirname, entryPoints: ['../src/client/session-list.tsx'], bundle: true,
  platform: 'browser', write: false, format: 'cjs', jsx: 'automatic',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives', '@miorin/dsh-session-list'],
})
const module = { exports: {} }
const primitives = createUiPrimitivesStub()
globalThis.IS_REACT_ACT_ENVIRONMENT = true
Function('module', 'require', '__SESSION_LIST_STYLES__', result.outputFiles[0].text)(module, name => {
  if (name === '@miorin/dsh-session-list') return { mountSessionList(ctx, options) {
    ctx.browser = options
    return () => { delete ctx.browser }
  } }
  if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
  return require(name)
}, 'test-styles')
const { conversationItems, attachSessionList } = module.exports
const t = key => key
const conversation = (id, extra = {}) => ({
  id, title: `Project ${id}`, cwd: '/projects', workspaceId: 'work', profileLabel: 'Agent', updatedAt: 122,
  live: false, status: 'closed', revision: 2, ...extra,
})
const snapshot = (...conversations) => ({ state: { conversations }, drafts: {}, queues: {}, unsent: {}, handoffs: new Map() })

test('only a completed takeover matches a native target, never an export, local receipt or pending id', () => {
  const state = snapshot(conversation('copy'), conversation('branch'), conversation('waiting', {
    takeover: { phase: 'pending', targetId: 'collision' },
  }), conversation('confirmed', { takeover: { phase: 'complete', targetId: 'real' } }), conversation('saved'))
  state.handoffs.set('copy', { mode: 'copy', phase: 'saved', receipt: { id: 'exported' } })
  state.handoffs.set('branch', { mode: 'branch', phase: 'saved', receipt: { id: 'fork' } })
  state.handoffs.set('saved', { mode: 'takeover', phase: 'saved', receipt: { id: 'unconfirmed' } })
  state.active = conversation('confirmed', { revision: 1 })
  const items = conversationItems(state, t)
  assert.deepEqual(items.map(row => row.targetId), [undefined, undefined, undefined, 'real', undefined])
  assert.deepEqual(items.map(row => row.label), ['Agent', 'Agent', 'takeover.pending', 'takeover.viewOriginal', 'takeover.pending'])
  assert.deepEqual(conversationItems({ ...state, unavailable: true }, t), [])
  const active = conversation('waiting', { revision: 3, takeover: { phase: 'complete', targetId: 'committed' } })
  assert.equal(conversationItems({ ...state, active }, t)[2].targetId, 'committed')
})

test('source rows keep local metadata and draft flags without shipping drafts, transcripts or process ids', () => {
  const state = snapshot(conversation('sleeping'), conversation('queued', { live: true, status: 'idle' }),
    conversation('approval', { pendingPermission: true, status: 'running' }), conversation('run', { status: 'starting' }),
    conversation('failed', { status: 'error' }))
  state.drafts.sleeping = 'private unsent draft'
  state.queues.queued = [{ text: 'private queued draft' }]
  state.unsent.approval = ['private unsent message']
  state.active = { ...state.state.conversations[0], entries: [{ text: 'private text' }], processId: 'private-id' }
  const rows = conversationItems(state, t)
  assert.deepEqual(rows.map(row => row.state), ['disconnected', 'idle', 'approval', 'running', 'error'])
  assert.equal(rows.at(-1).description, 'handoffError · runtimeUnstarted')
  assert.deepEqual(rows.map(row => row.draft), [true, true, true, false, false])
  assert.ok(rows.every(row => row.workspaceId === 'work' && row.updatedAt === 122))
  assert.doesNotMatch(JSON.stringify(rows), /private/)
})

function observable(initial) {
  const listeners = new Set()
  let value = initial
  return {
    getSnapshot: () => value,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    update(next) { value = next; for (const listener of listeners) listener() },
    size: () => listeners.size,
  }
}

test('original action follows live binding and panel selection, rechecks stale clicks and releases observers', async () => {
  const panelInfo = observable({ activePanelId: null })
  const locale = observable('en')
  const selected = []
  const entry = conversation('old', { takeover: { phase: 'pending', targetId: 'native' } })
  const confirmed = { ...entry, takeover: { phase: 'complete', targetId: 'native' } }
  let observers = 0
  const store = {
    ...observable(snapshot(entry)),
    start(watchTranscript) {
      assert.equal(watchTranscript, false)
      observers++
      return () => { observers-- }
    },
    select(id) { selected.push(id); store.update({ ...store.getSnapshot(), activeId: id }) },
  }
  const header = 'conversation.session.header.actions'
  let Action
  const ctx = { layout: { panelInfo }, locale, slots: {
    entries: () => [], inject(name, run) { assert.equal(name, header); return run() },
    register({ name }, component) { assert.equal(name, header); Action = component; return () => { Action = undefined } },
  } }
  const stop = attachSessionList(ctx, store, 'acp', t, t, () => panelInfo.update({ activePanelId: 'acp' }), () => {})
  const { catalog, role, styles } = ctx.browser
  assert.equal(role, 'acp')
  assert.equal(styles, 'test-styles')
  assert.equal(observers, 1)
  const headerFor = sessionId => createElement(Action, { sessionId, t })
  let tree
  try {
    await act(async () => { tree = create(headerFor('native')) })
    assert.equal(tree.toJSON(), null)
    assert.equal(catalog.open('old', true), false)
    await act(async () => store.update(snapshot(confirmed)))
    assert.equal(catalog.open('old', false), false)
    const button = tree.root.findByType('button')
    assert.equal(button.props['aria-label'], 'takeover.viewOriginal')
    const click = button.props.onClick
    await act(async () => click())
    assert.deepEqual(selected, ['old'])
    assert.equal(catalog.getSnapshot().currentId, 'old')
    await act(async () => panelInfo.update({ activePanelId: null }))
    assert.equal(catalog.getSnapshot().currentId, undefined)
    await act(async () => tree.update(headerFor('unrelated')))
    assert.equal(tree.toJSON(), null)
    await act(async () => store.update(snapshot()))
    click()
    assert.deepEqual(selected, ['old'])
    assert.equal(catalog.open('unknown', false), false)
  } finally {
    await act(async () => tree.unmount())
    stop()
    stop()
  }
  assert.equal(catalog.open('old', true), false)
  assert.equal(ctx.browser, undefined)
  assert.equal(Action, undefined)
  assert.equal(store.size() + panelInfo.size() + locale.size() + observers, 0)
})
