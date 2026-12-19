// Run explicitly against the adjacent activity hub build. Neither plugin needs the other to build or test.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import { JSDOM } from 'jsdom'
import { act, createElement as h } from 'react'
import { loadClientBundle } from './ui-primitives-stub.mts'

const require = createRequire(import.meta.url)
const { plugin: acp, primitives } = await loadClientBundle(new URL('../client.js', import.meta.url).href, require)
const { window } = new JSDOM('<body/>', { url: 'https://test.invalid/', pretendToBeVisual: true })
const { document, localStorage } = window
Object.assign(globalThis, { window, document, localStorage, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
let hub
window.__ModuleLoader__ = { load({ factory }) {
  hub = factory(id => id === '@deepseek-ai/dsh-client-ui-primitives' ? primitives : require(id))
} }
await import('../../dsh-activity-hub/client.js')
const session = { profileId: 'agent', profileLabel: 'Agent', createdAt: 1, updatedAt: 1, cwd: '/test',
  hasSession: true, canLoadSession: true, status: 'running', revision: 1, live: true, cancelling: false }
const conversations = [
  { ...session, id: 'sleep', title: 'Sleeping', live: false, status: 'idle' },
  { ...session, id: 'pending', title: 'Pending', pendingPermission: true,
    pendingPermissions: [{ requestId: 'review', at: 2, title: 'Review' }] },
  { ...session, id: 'running', title: 'Running' },
]
const catalog = { revision: 1, profiles: [{ id: 'agent', label: 'Agent' }], conversations }
const unexpected = []
globalThis.fetch = async url => {
  if (url.pathname.endsWith('/state')) return Response.json(catalog)
  if (url.pathname.endsWith('/conversation')) {
    const conversation = conversations.find(item => item.id === url.searchParams.get('id'))
    if (conversation) return Response.json({ revision: 1, conversation: { ...conversation, configOptions: [], entries: [] } })
  }
  unexpected.push(url.pathname)
  return new Response(null, { status: 404 })
}
const streams = new Set()
globalThis.EventSource = class extends EventTarget {
  constructor() { super(); streams.add(this) }
  close() { streams.delete(this) }
}
const element = selector => document.querySelector(selector)
const settle = () => new Promise(resolve => setImmediate(resolve))
for (const first of [hub, acp]) {
  localStorage.clear()
  const ctx = new Context()
  const slots = new Set(), labels = {}, panels = []
  ctx.provide('locale', {
    register(ns, locales) { labels[ns] = locales.en; return () => { delete labels[ns] } },
    bind(ns) { return key => labels[ns]?.[key] ?? key },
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
  for (const wide of [true, false]) {
    await act(async () => { root.render(h('div', {}, h(footer, { wide, t: key => key }),
      h(main, { t: ctx.locale.bind('acpSessions'), renderFactorySlot: () => null }))) })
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
    assert.deepEqual(rows.map(row => row.querySelector('.dah-row-title').textContent), ['Review', 'Running', 'Sleeping'])
    await act(async () => { rows[2].click() })
    assert.equal(localStorage.getItem('dsh-acp-agents.session.active'), 'sleep')
    await act(async () => { rows[0].dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, shiftKey: true, key: 'F10' })) })
    await act(async () => { element('[data-menu-item="open"]').click() })
    assert.equal(localStorage.getItem('dsh-acp-agents.session.active'), 'pending')
    assert.deepEqual(tabs().map(tab => tab.textContent), ['Sleeping', 'Pending'])
    assert.equal(selected().textContent, 'Pending')
    await key(selected(), 'ArrowLeft')
    assert.equal(document.activeElement, selected())
    assert.equal(selected().textContent, 'Sleeping')
    await act(async () => { element('.acp-tab-add').click() })
    assert.equal(localStorage.getItem('dsh-acp-agents.session.active'), null)
    assert.equal(document.activeElement, element('.acp-hero textarea'))
    await key(document.activeElement, 'Escape')
    assert.equal(selected().textContent, 'Sleeping')
    await key(selected(), 'Delete')
    assert.equal(selected().textContent, 'Pending')
    await act(async () => { element('.acp-tab-close').click() })
    assert.equal(tabs().length, 0)
    checkCount(3)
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
  console.log(`OK ${first === acp ? 'ACP' : 'Hub'} first, wide and rail, reconnect and disposal`)
}
