// Run explicitly against the adjacent activity hub build. Neither plugin needs the other to build or test.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import { JSDOM } from 'jsdom'
import { act, createElement as h } from 'react'
import type { AcpProcessView, AcpStateView } from '../src/lib/session-protocol.ts'
import { loadClientBundle } from './ui-primitives-stub.mts'

const require = createRequire(import.meta.url)
const { plugin: acp, primitives } = await loadClientBundle(new URL('../client.js', import.meta.url).href, require)
const { window } = new JSDOM('<body/>', { url: 'https://test.invalid/', pretendToBeVisual: true })
const { document, localStorage } = window
Object.assign(globalThis, { window, document, localStorage, IS_REACT_ACT_ENVIRONMENT: true })
window.ResizeObserver = class { observe() {} disconnect() {} }
window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
window.HTMLDialogElement.prototype.close = function () { this.open = false }
Object.defineProperties(document.documentElement, { clientWidth: { value: 360 }, clientHeight: { value: 580 } })
const { createRoot } = await import('react-dom/client')
let hub
window.__ModuleLoader__ = { load({ factory }) {
  hub = factory(id => id === '@deepseek-ai/dsh-client-ui-primitives' ? primitives : require(id))
} }
await import('../../dsh-activity-hub/client.js')
const profile = { profileId: 'agent', profileLabel: 'Agent', cwd: '/test' }
const session = { ...profile, updatedAt: 1, hasSession: true, canLoadSession: true, status: 'idle' as const,
  revision: 1, live: false, cancelling: false, pendingPermission: false }
const history = Array.from({ length: 500 }, (_, i) => ({ ...session, id: `sleep-${i}`, title: `Sleeping ${i}` }))
const children: AcpProcessView[] = [
  { ...profile, id: 'child-idle', conversationId: 'idle', status: 'idle', startedAt: 1 },
  { ...profile, id: 'child-stop', conversationId: 'stop', status: 'stopping', startedAt: 2 },
  { ...profile, id: 'child-pending', conversationId: 'pending', status: 'running', startedAt: 3 },
]
const requests = [{ requestId: 'p1', at: 4, title: 'Review one' }, { requestId: 'p2', at: 5, title: 'Review two' }]
function snapshot(revision: number, pendingPermissions = requests, processes = children): AcpStateView {
  const running = processes.some(child => child.conversationId === 'pending')
  return { revision, defaultCwd: '/test', profiles: [{ id: 'agent', label: 'Agent' }], processes, conversations: [
    ...history,
    { ...session, id: 'companion', title: 'Companion turn', status: 'running' },
    { ...session, id: 'idle', title: 'Idle', revision, live: processes.some(child => child.conversationId === 'idle') },
    { ...session, id: 'stop', title: 'Stopping' },
    { ...session, id: 'pending', title: 'Pending', revision, live: running, status: running ? 'running' : 'idle',
      pendingPermission: pendingPermissions.length > 0, pendingPermissions },
  ] }
}
let catalog = snapshot(1)
const unexpected = []
globalThis.fetch = async url => {
  if (url.pathname.endsWith('/state')) return Response.json(catalog)
  if (url.pathname.endsWith('/conversation')) {
    const conversation = catalog.conversations.find(item => item.id === url.searchParams.get('id'))
    if (conversation) {
      const entries = (conversation.pendingPermissions ?? []).map(request => ({ ...request, id: request.requestId,
        kind: 'permission', status: 'pending', options: [], command: `echo ${request.requestId}` }))
      return Response.json({ revision: conversation.revision, conversation: { ...conversation, createdAt: 1, configOptions: [], entries } })
    }
  }
  unexpected.push(url.pathname)
  return new Response(null, { status: 404 })
}
const streams = new Set<EventTarget>()
globalThis.EventSource = class extends EventTarget {
  constructor() { super(); streams.add(this) }
  close() { streams.delete(this) }
}
async function publish(pending = requests, processes = children) {
  catalog = snapshot(catalog.revision + 1, pending, processes)
  assert.equal(streams.size, 1)
  await act(async () => {
    for (const stream of streams) stream.dispatchEvent(new MessageEvent('state', { data: JSON.stringify(catalog) }))
  })
}
const element = selector => document.querySelector(selector)
const settle = () => new Promise(resolve => setImmediate(resolve))
for (const first of [hub, acp]) {
  localStorage.clear()
  catalog = snapshot(1)
  assert.equal(catalog.conversations.length, 504)
  const ctx = new Context()
  const slots = new Set(), labels = {}, panels = []
  ctx.provide('locale', {
    getLocale: () => ({ active: 'en' }),
    register(ns, locales) { labels[ns] = locales.en; return () => { delete labels[ns] } },
    bind(ns) { return (key, args) => (labels[ns]?.[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => args[k]) },
  })
  ctx.provide('slots', {
    inject: (_, install) => install(),
    register(meta, component) {
      const slot = { ...meta, component }
      slots.add(slot)
      return () => slots.delete(slot)
    },
  })
  ctx.provide('layout', { selectPanel: id => panels.push(id) })
  const byName = name => [...slots].filter(slot => slot.name === name)
  const fibers = new Map()
  for (const plugin of [first, first === hub ? acp : hub]) {
    const fiber = ctx.plugin(plugin)
    fibers.set(plugin, fiber)
    await fiber
  }
  await settle()
  assert.equal(byName('main').length, 1)
  assert.equal(byName('sidebar.footer.action').length, 1)
  assert.deepEqual(byName('sidebar.panellist').map(slot => slot.id), ['acp-sessions'])
  assert.equal(byName('shell.overlay').length, 2)
  const footer = byName('sidebar.footer.action')[0].component
  const main = byName('main')[0].component
  const root = createRoot(document.body)
  const tabs = () => [...document.querySelectorAll('[role="tab"]')]
  const selected = () => element('[role="tab"][aria-selected="true"]')
  const key = (target, key) => act(async () => {
    target.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key }))
  })
  const t = ctx.locale.bind('acpSessions')
  for (const wide of [true, false]) {
    if (!wide) await publish()
    await act(async () => { root.render(h('div', {}, h(footer, { wide, t: key => key }),
      h(main, { t, renderFactorySlot: () => null }))) })
    const checkCount = total => {
      assert.equal(document.querySelectorAll('.dah-count').length, 1)
      assert.equal(element('.dah-count').textContent, String(total))
      assert.equal(element('.dah-header-actions'), null)
      assert.equal(document.querySelectorAll('.dah-row').length, total)
      if (!wide) assert.equal(element('.dah-badge').getAttribute('aria-label'), `heading ${total}`)
    }
    checkCount(3)
    let unregister
    await act(async () => {
      const items = [{ id: 'task', title: 'Task', kindLabel: 'Other', urgency: 'info', timestamp: 3 }]
      unregister = ctx.get('sidebarActivityHub').registerSource({
        id: 'other', items: { getSnapshot: () => items, subscribe: () => () => {} },
      })
    })
    checkCount(4)
    await act(async () => { unregister() })
    checkCount(3)
    const rows = [...document.querySelectorAll('.dah-row')]
    assert.deepEqual(rows.map(row => row.querySelector('.dah-row-title').textContent), ['Pending', 'Stopping', 'Idle'])
    assert.deepEqual(rows.map(row => row.querySelector('.dah-dot').dataset.tone), ['warn', 'warn', 'neutral'])
    assert.deepEqual(rows.map(row => row.querySelector('.dah-meta').textContent),
      [t('processPending', { count: 2 }), t('processStopping'), t('processIdle')])
    await act(async () => { rows[2].click() })
    assert.equal(localStorage.getItem('dsh-acp-agents.session.active'), 'idle')
    assert.equal(rows[2].getAttribute('aria-current'), 'page')
    await act(async () => { rows[0].dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, shiftKey: true, key: 'F10' })) })
    await act(async () => { element('[data-menu-item="open"]').click() })
    assert.equal(localStorage.getItem('dsh-acp-agents.session.active'), 'pending')
    assert.deepEqual(tabs().map(tab => tab.textContent), ['Idle', 'Pending'])
    assert.equal(selected().textContent, 'Pending')
    await key(selected(), 'ArrowLeft')
    assert.equal(document.activeElement, selected())
    assert.equal(selected().textContent, 'Idle')
    await act(async () => { element('.acp-tab-add').click() })
    assert.equal(localStorage.getItem('dsh-acp-agents.session.active'), null)
    assert.equal(document.activeElement, element('.acp-hero textarea'))
    await key(document.activeElement, 'Escape')
    assert.equal(selected().textContent, 'Idle')
    await key(selected(), 'Delete')
    assert.equal(selected().textContent, 'Pending')
    await act(async () => { element('.acp-tab-close').click() })
    assert.equal(tabs().length, 0)
    checkCount(3)

    // Both approvals share a single stable row. Simulate the Host settling each request independently.
    await act(async () => { rows[0].click() })
    assert.equal(element('dialog code').textContent, 'echo p1')
    await act(async () => { element('dialog footer button:last-child').click() })
    assert.equal(element('dialog code').textContent, 'echo p2')
    await publish(requests.slice(1))
    checkCount(3)
    assert.equal(rows[0].querySelector('.dah-meta').textContent, t('processPending', { count: 1 }))
    assert.equal(element('dialog code').textContent, 'echo p2')
    assert.equal(element('dialog footer'), null)
    await publish([])
    checkCount(3)
    assert.equal(element('dialog').dataset.phase, 'expired')
    await key(document.activeElement, 'Escape')
    assert.equal(element('dialog'), null)
    assert.equal(rows[0].querySelector('.dah-meta').textContent, t('working'))
    assert.equal(rows[0].querySelector('.dah-dot').dataset.tone, 'business')
    assert.equal(tabs().length, 0)
    await publish([], children.filter(child => child.status !== 'stopping'))
    checkCount(2)
    assert.equal(rows[1].isConnected, false)
    assert.ok(rows[0].isConnected && rows[2].isConnected)
    await publish([], [])
    checkCount(0)
    assert.equal(catalog.conversations.length, 504)
  }
  assert.deepEqual(panels, Array(4).fill('acp-sessions'))
  await act(async () => root.unmount())
  await fibers.get(hub).dispose()
  await settle()
  assert.equal(byName('sidebar.footer.action').length, 0)
  assert.equal(byName('sidebar.panellist').length, 1)
  assert.equal(byName('shell.overlay').length, 1)
  await ctx.plugin(hub)
  await settle()
  assert.equal(byName('sidebar.panellist').length, 1)
  assert.equal(byName('sidebar.footer.action').length, 1)
  await fibers.get(acp).dispose()
  assert.equal(byName('sidebar.panellist').length, 0)
  await ctx.fiber.dispose()
  assert.equal(slots.size, 0)
  assert.equal(streams.size, 0)
  assert.deepEqual(unexpected, [])
  console.log(`OK ${first === acp ? 'ACP' : 'Hub'} first, wide and rail, 504 sessions, 2 approvals, 3→3→3→2→0, reconnect and disposal`)
}
