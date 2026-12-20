import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement as h } from 'react'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'

const { plugin, primitives } = await loadClientBundle(new URL('../client.js', import.meta.url).href, createRequire(import.meta.url))
// jsdom cannot dispatch a trusted click. Model it only at the stubbed DSH button boundary.
let trusted = false
const Button = primitives.Button
primitives.Button = props => h(Button, { ...props, onClick: event => props.onClick?.(trusted ? { isTrusted: true } : event) })
const decide = (count = 1) => act(async () => {
  const button = element('.diu-actions button')
  trusted = true
  try { for (let i = 0; i < count; i++) button.click() } finally { trusted = false }
})
const { window } = new JSDOM('<body></body>', { url: 'https://test.invalid/', pretendToBeVisual: true })
const { document, localStorage } = window
Object.assign(globalThis, { window, document, localStorage, IS_REACT_ACT_ENVIRONMENT: true })
window.ResizeObserver = class { observe() {} disconnect() {} }
window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
window.HTMLDialogElement.prototype.close = function () { this.open = false }
Object.defineProperties(document.documentElement, { clientWidth: { value: 360 }, clientHeight: { value: 580 } })
const { createRoot } = await import('react-dom/client')
const element = selector => document.querySelector(selector)
const click = selector => act(async () => element(selector).click())
const activeKey = 'dsh-acp-agents.session.active'
const escape = () => act(async () => {
  document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
})

function session(id, requests) {
  return { id, title: `Title ${id}`, profileId: 'agent', profileLabel: 'Agent', cwd: '/work', live: true,
    status: 'running', createdAt: 10, updatedAt: 15, revision: 1, cancelling: false, hasSession: true,
    pendingPermission: !!requests.length,
    pendingPermissions: requests.map((requestId, n) => ({ requestId, at: 10 + n, title: `Review ${requestId}` })) }
}

function child({ id, profileId, profileLabel, cwd, status }) {
  return { id: `child-${id}`, conversationId: id, profileId, profileLabel, cwd, status, startedAt: 8 }
}

async function mount(t) {
  localStorage.setItem(activeKey, 'a')
  document.body.innerHTML = '<button id="row">row</button><div id="root"></div>'
  const root = createRoot(element('#root'))
  const slots = {}, labels = {}, effects = [], actions = [], details = [], panels = []
  let source, events, disconnect, registered = false
  const fixtures = {
    a: session('a', ['a1']), b: session('b', ['b1', 'b2']), c: session('c', []),
    d: { ...session('d', []), status: 'idle' },
  }
  const state = { revision: 1, conversations: Object.values(fixtures), processes: Object.values(fixtures).map(child),
    defaultCwd: '/work', profiles: [{ id: 'agent', label: 'Agent' }] }
  const response = {
    state: () => Response.json(state),
    action: () => Response.json({ ok: true }),
    detail: id => {
      const conv = fixtures[id]
      return Response.json({ conversation: { ...conv, configOptions: [], entries: [
        { kind: 'user', text: 'task', id: 'user', at: 1 },
        ...conv.pendingPermissions.map(p => ({ ...p, id: p.requestId, kind: 'permission', status: 'pending',
          command: `echo ${p.requestId}`, detail: 'raw detail', diffs: [{ path: 'app.ts', oldText: 'a', newText: 'b' }],
          options: p.requestId === 'b2' ? [] : (id === 'a' ? ['allow_once', 'reject_once'] : ['reject_once', 'allow_once', 'allow_always']).map(kind => ({
            kind, name: kind, optionId: `id-${kind}`,
          })) })),
      ] } })
    },
  }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.pathname.endsWith('/state')) return response.state()
    if (url.pathname.endsWith('/conversation')) {
      const id = url.searchParams.get('id')
      details.push(id)
      return response.detail(id)
    }
    assert.ok(url.pathname.endsWith('/action'))
    actions.push(JSON.parse(init.body))
    return response.action()
  })
  globalThis.EventSource = class extends EventTarget {
    constructor() { super(); events = this }
    close() { this.closed = true }
  }
  const hub = { version: 1, registerSource(feed) {
    source = feed
    registered = true
    return () => { registered = false }
  } }
  const effect = install => effects.push(install())
  const bind = ns => (key, args) => (labels[ns]?.[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => args[k])
  const scope = {
    locale: { bind, getLocale: () => ({ active: 'zh' }), register(ns, locales) { labels[ns] = locales.zh; return () => {} } },
    slots: { inject: (_, install) => install(), register(meta, component) { slots[meta.name] = component; return () => {} } },
    layout: { selectPanel: id => panels.push(id) }, effect,
    inject([name], callback) {
      if (name === 'layout') callback(scope)
      if (name === 'sidebarActivityHub') callback({ get: () => hub, effect(install) { disconnect = install() } })
    },
  }
  const context = { rowElement: element('#row'), event: new window.MouseEvent('click'), closePopover() {}, focusHeading() {} }
  function render() {
    root.render(h('div', {}, h(slots.main, { t: bind('acpSessions'), renderFactorySlot: () => null }),
      registered && h(source.renderOverlay, context)))
  }
  t.after(async () => {
    await act(async () => root.unmount())
    disconnect()
    for (const stop of effects.reverse()) stop()
    assert.ok(events.closed)
    localStorage.clear()
    delete globalThis.EventSource
  })
  await act(async () => { plugin.apply(scope); render() })
  events.dispatchEvent(new Event('open'))
  return { source, actions, details, response, panels, labels: labels.acpSessions,
    open: id => act(async () => source.onActivate(id, context)),
    disconnect: () => act(async () => { disconnect(); render() }),
    update: (conversations, processes = conversations.map(child)) => act(async () => events.dispatchEvent(new MessageEvent('state', {
      data: JSON.stringify({ ...state, revision: ++state.revision, conversations, processes }),
    }))),
  }
}

test('both surfaces use a warning dialog, preserve active selection and close without answering', async t => {
  const f = await mount(t)
  assert.deepEqual(f.source.items.getSnapshot().map(row => [row.id, row.urgency]), [
    ['child-a', 'attention'], ['child-b', 'attention'], ['child-c', 'active'], ['child-d', 'info'],
  ])
  const pending = f.source.items.getSnapshot()[1]
  assert.equal(pending.meta, f.labels.processPending.replace('{count}', '2'))
  assert.equal(pending.subtitle, 'Agent')
  assert.equal(pending.title, 'Title b')
  assert.equal(pending.ariaHasPopup, 'dialog')
  assert.deepEqual(f.details, ['a'])
  assert.equal(element('.acp-approval-card'), null)
  assert.equal(element('.diu-notice button').style.color, 'var(--dsw-alias-state-warn-primary)')
  await click('.diu-notice button')
  assert.equal(element('dialog h2').textContent, f.labels.permissionTag)
  assert.equal(element('dialog code').textContent, 'echo a1')
  assert.equal(element('dialog[data-drawer="warn"] .diu-panel > .diu-actions button').textContent, 'reject_once')
  await click('.diu-actions button')
  assert.deepEqual(f.actions, [])
  await escape()
  assert.equal(element('dialog'), null)
  await f.open('child-b')
  assert.equal(f.source.items.getSnapshot()[1].active, true)
  assert.equal(element('dialog code').textContent, 'echo b1')
  assert.equal(element('dialog [data-primitive="CodeBlock"]').textContent, 'raw detail')
  assert.ok(element('dialog [data-diff-count="1"]'))
  assert.equal(document.querySelectorAll('.diu-actions button').length, 3)
  assert.equal(localStorage.getItem(activeKey), 'a')
  await click('.diu-source button')
  assert.equal(localStorage.getItem(activeKey), 'b')
  assert.deepEqual(f.panels, ['acp-sessions'])
  assert.deepEqual(f.actions, [])
})

test('failed submissions can retry, concurrent clicks and reopens cannot submit twice or target the active session', async t => {
  const f = await mount(t)
  f.response.action = () => Response.json({ ok: false, error: { code: 'session', message: 'Try again' } }, { status: 400 })
  await f.open('child-b')
  await decide()
  assert.match(element('dialog [role=alert]').textContent, /Try again/)
  const gate = Promise.withResolvers()
  f.response.action = () => gate.promise
  await decide(2)
  assert.equal(element('dialog').dataset.phase, 'submitting')
  assert.equal(f.actions.length, 2)
  assert.deepEqual(f.actions[1], { action: 'permission', id: 'b', requestId: 'b1', optionId: 'id-reject_once' })
  await escape()
  await f.open('child-b')
  assert.ok(element('.diu-actions button').disabled)
  await act(async () => gate.resolve(Response.json({ ok: true })))
  assert.ok(element('.diu-actions button').disabled)
  await f.update([session('a', ['a1']), session('b', ['b3'])])
  assert.equal(element('dialog').dataset.phase, 'expired')
  assert.equal(element('.diu-actions button').textContent, f.labels.closeReview)
  await escape()
  await f.open('b1')
  assert.equal(element('dialog'), null)
  assert.equal(f.actions.length, 2)
})

test('a delayed detail response cannot attach to a replacement, and removing the hub restores the standalone dock', async t => {
  const f = await mount(t)
  const gate = Promise.withResolvers()
  const detail = f.response.detail('b')
  f.response.detail = () => gate.promise
  await f.open('child-b')
  assert.equal(element('dialog [role=status]').textContent, f.labels.permissionLoading)
  await f.update([session('a', ['a1']), session('b', ['b2'])])
  await act(async () => gate.resolve(detail))
  assert.equal(element('dialog').dataset.phase, 'expired')
  assert.equal(element('.diu-actions button').textContent, f.labels.closeReview)
  await f.disconnect()
  await f.open('child-b')
  assert.ok(element('.acp-approval-card'))
  assert.equal(element('.diu-notice'), null)
  assert.deepEqual(f.source.items.getSnapshot(), [])
  assert.deepEqual(f.actions, [])
})

test('a delayed catalog read cannot revive a withdrawn permission after a newer event', async t => {
  const f = await mount(t)
  const stale = f.response.state()
  const gate = Promise.withResolvers()
  f.response.state = () => gate.promise
  await act(async () => { document.dispatchEvent(new window.Event('visibilitychange')) })
  await f.update([session('a', []), session('b', [])])
  await act(async () => gate.resolve(stale))
  assert.ok(f.source.items.getSnapshot().every(row => row.urgency === 'active'))
  await f.open('b1')
  assert.equal(element('dialog'), null)
  assert.deepEqual(f.actions, [])
})

test('one process can review either pending request in place and empty options cancel only the chosen request', async t => {
  const f = await mount(t)
  await f.open('child-b')
  assert.equal(element('dialog code').textContent, 'echo b1')
  assert.equal(element('dialog footer button:first-child').disabled, true)
  await click('dialog footer button:last-child')
  assert.equal(element('dialog code').textContent, 'echo b2')
  assert.equal(element('dialog footer button:last-child').disabled, true)
  await click('dialog footer button:first-child')
  assert.equal(element('dialog code').textContent, 'echo b1')
  await click('dialog footer button:last-child')
  assert.deepEqual(f.actions, [])
  assert.equal(f.source.items.getSnapshot().length, 4)
  assert.equal(document.querySelectorAll('.diu-actions button').length, 1)
  await decide()
  assert.deepEqual(f.actions, [{ action: 'permission', id: 'b', requestId: 'b2' }])
  assert.equal(element('dialog'), null)
  await f.update([session('a', ['a1']), session('b', ['b1']), session('c', []), session('d', [])])
  assert.equal(f.source.items.getSnapshot().length, 4)
  assert.equal(f.source.items.getSnapshot()[1].meta, f.labels.processPending.replace('{count}', '1'))
  await f.open('child-b')
  assert.equal(element('dialog code').textContent, 'echo b1')
  assert.equal(element('dialog footer'), null)
  await decide()
  assert.deepEqual(f.actions[1], { action: 'permission', id: 'b', requestId: 'b1', optionId: 'id-reject_once' })
  await f.update([session('a', ['a1']), session('b', []), session('c', []), session('d', [])])
  assert.equal(f.source.items.getSnapshot().length, 4)
  assert.equal(f.source.items.getSnapshot()[1].urgency, 'active')
  await f.open('child-c')
  assert.equal(localStorage.getItem(activeKey), 'c')
  assert.deepEqual(f.panels, ['acp-sessions'])
})

test('stopping and exited children cannot keep an approval active or inherit the replacement process’s approvals', async t => {
  const f = await mount(t)
  const a = session('a', [])
  const b = { ...session('b', ['b1', 'b2']), live: false }
  const d = { ...session('d', []), status: 'idle' }
  const conversations = [session('companion', ['unmanaged']), d, b, a]
  const stopping = { ...child(a), status: 'stopping' }
  await f.update(conversations, [child(d), stopping, child(b)])
  assert.deepEqual(f.source.items.getSnapshot().map(row => [row.id, row.urgency]), [
    ['child-d', 'info'], ['child-a', 'warning'], ['child-b', 'attention'],
  ])
  await f.open('b1')
  assert.equal(element('dialog'), null)
  await f.open('child-b')
  assert.equal(element('dialog code').textContent, 'echo b1')
  const replacement = { ...child(b), id: 'next-b' }
  await f.update(conversations, [child(d), { ...child(b), status: 'stopping' }, replacement])
  assert.deepEqual(f.source.items.getSnapshot().map(row => [row.id, row.urgency]), [
    ['child-d', 'info'], ['child-b', 'warning'], ['next-b', 'attention'],
  ])
  assert.equal(element('dialog').dataset.phase, 'expired')
  await escape()
  await f.update(conversations, [child(d), replacement])
  assert.equal(f.source.items.getSnapshot().length, 2)
  await f.open('next-b')
  assert.equal(element('dialog code').textContent, 'echo b1')
  await f.update(conversations, [])
  assert.deepEqual(f.source.items.getSnapshot(), [])
  assert.equal(element('dialog').dataset.phase, 'expired')
  await escape()
  assert.equal(f.source.keepMounted.getSnapshot(), false)
  assert.deepEqual(f.actions, [])
})
