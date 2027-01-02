// Run explicitly against the adjacent activity hub build. Neither plugin needs the other to build or test.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import {
  createTestLocaleRuntime,
  createTestSlotRegistry,
  installDomEnvironment,
  loadClientBundle as loadTestClientBundle,
} from '@miorin/dsh-plugin-test-kit'
import { act, createElement as h } from 'react'
import type { AcpProcessView, AcpStateView } from '../src/lib/session-protocol.ts'
import { loadClientBundle } from './ui-primitives-stub.mts'

const require = createRequire(import.meta.url)
const { plugin: acp, primitives } = await loadClientBundle(new URL('../client.js', import.meta.url).href, require)
const dom = installDomEnvironment({ fromUrl: import.meta.url, html: '<body/>', url: 'https://test.invalid/' })
const { window, document, localStorage } = dom
window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
window.HTMLDialogElement.prototype.close = function () { this.open = false }
Object.defineProperties(document.documentElement, { clientWidth: { value: 360 }, clientHeight: { value: 580 } })
const { createRoot } = await import('react-dom/client')
const hub = loadTestClientBundle(new URL('../../dsh-activity-hub/client.js', import.meta.url), {
  react: require('react'),
  jsxRuntime: require('react/jsx-runtime'),
  primitives,
  modules: { 'react-dom': require('react-dom') },
}).plugin
const profile = { profileId: 'agent', profileLabel: 'Agent', cwd: '/test' }
const session = { ...profile, updatedAt: 1, hasSession: true, canLoadSession: true, status: 'idle' as const,
  revision: 1, live: false, cancelling: false, pendingPermission: false, pendingQuestion: false }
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
const unexpected: string[] = []
globalThis.fetch = async (input) => {
  const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url)
  if (url.pathname.endsWith('/state')) return Response.json(catalog)
  if (url.pathname.endsWith('/conversation')) {
    const conversation = catalog.conversations.find(item => item.id === url.searchParams.get('id'))
    if (conversation) {
      const pendingPermissionRequests = (conversation.pendingPermissions ?? []).map(request => ({
        ...request,
        options: [],
        command: `echo ${request.requestId}`,
      }))
      return Response.json({
        revision: conversation.revision,
        conversation: { ...conversation, createdAt: 1, configOptions: [], pendingPermissionRequests, pendingQuestionRequests: [] },
      })
    }
  }
  unexpected.push(url.pathname)
  return new Response(null, { status: 404 })
}
const streams = new Set<EventTarget>()
class MockEventSource extends window.EventTarget {
  static readonly CONNECTING = 0 as const
  static readonly OPEN = 1 as const
  static readonly CLOSED = 2 as const
  readonly CONNECTING = 0 as const
  readonly OPEN = 1 as const
  readonly CLOSED = 2 as const
  readonly readyState = 1
  readonly url: string
  readonly withCredentials = false
  onopen: ((this: EventSource, ev: Event) => unknown) | null = null
  onmessage: ((this: EventSource, ev: MessageEvent) => unknown) | null = null
  onerror: ((this: EventSource, ev: Event) => unknown) | null = null
  constructor(url: string | URL) { super(); this.url = String(url); streams.add(this) }
  close() { streams.delete(this) }
}
globalThis.EventSource = MockEventSource as unknown as typeof EventSource
async function publish(pending = requests, processes = children) {
  catalog = snapshot(catalog.revision + 1, pending, processes)
  assert.equal(streams.size, 1)
  await act(async () => {
    for (const stream of streams) stream.dispatchEvent(new window.MessageEvent('state', { data: JSON.stringify(catalog) }))
  })
}
const element = (selector: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(selector)
  assert.ok(found !== null, `missing element: ${selector}`)
  return found
}
const settle = () => new Promise(resolve => setImmediate(resolve))
for (const first of [hub, acp]) {
  localStorage.clear()
  catalog = snapshot(1)
  assert.equal(catalog.conversations.length, 504)
  const ctx = new Context()
  const slots = createTestSlotRegistry()
  const locale = createTestLocaleRuntime({ active: 'en' })
  const panels: string[] = [], openedSessions: string[] = [], startedSessions: string[] = []
  ctx.provide('locale', locale)
  ctx.provide('slots', slots)
  ctx.provide('layout', { selectPanel: (id: string) => panels.push(id) })
  ctx.provide('workspaces', { list: { getSnapshot: () => ({ items: [{ workspaceId: 'ws-test', path: '/test' }] }) } })
  ctx.provide('uiWorkspace', {
    openSession: (id: string) => openedSessions.push(id),
    startSession: (wsId: string) => startedSessions.push(wsId),
  })
  const byName = (name: string) => slots.entriesOfSlot(name)
  const fibers = new Map()
  for (const plugin of [first, first === hub ? acp : hub]) {
    const fiber = ctx.plugin(plugin)
    fibers.set(plugin, fiber)
    await fiber
  }
  await settle()
  assert.equal(byName('main').length, 0)
  assert.equal(byName('sidebar.panellist').length, 0)
  assert.equal(byName('sidebar.footer.action').length, 1)
  assert.equal(byName('shell.overlay').length, 2)
  const footer = byName('sidebar.footer.action')[0]!.component as React.ComponentType<{ wide: boolean; t: (key: string) => string }>
  const root = createRoot(document.body)
  const key = (target: EventTarget | null, keyName: string) => act(async () => {
    assert.ok(target !== null)
    target.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: keyName }))
  })
  const t = locale.bind('acpSessions')
  for (const wide of [true, false]) {
    if (!wide) await publish()
    await act(async () => { root.render(h('div', {}, h(footer, { wide, t: (k: string) => k }))) })
    const checkCount = (total: number) => {
      assert.equal(document.querySelectorAll('.dah-count').length, 1)
      assert.equal(element('.dah-count').textContent, String(total))
      assert.ok(!document.querySelector('.dah-header-actions'))
      assert.equal(document.querySelectorAll('.dah-row').length, total)
      if (!wide) assert.equal(element('.dah-badge').getAttribute('aria-label'), `heading ${total}`)
    }
    checkCount(3)
    let unregister: (() => void) | undefined
    await act(async () => {
      const items = [{ id: 'task', title: 'Task', kindLabel: 'Other', urgency: 'info', timestamp: 3 }]
      const hubSvc = ctx.get('sidebarActivityHub') as { registerSource(source: unknown): () => void }
      unregister = hubSvc.registerSource({
        id: 'other', items: { getSnapshot: () => items, subscribe: () => () => {} },
      })
    })
    checkCount(4)
    await act(async () => { unregister?.() })
    checkCount(3)
    const rows = [...document.querySelectorAll<HTMLElement>('.dah-row')]
    assert.deepEqual(rows.map(row => row.querySelector('.dah-row-title')?.textContent), ['Pending', 'Stopping', 'Idle'])
    assert.deepEqual(rows.map(row => row.querySelector<HTMLElement>('.dah-dot')?.dataset.tone), ['warn', 'warn', 'neutral'])
    assert.deepEqual(rows.map(row => row.querySelector('.dah-meta')?.textContent),
      [t('processPending', { count: 2 }), t('processStopping'), t('processIdle')])
    await act(async () => { rows[2]!.click() })
    assert.equal(openedSessions.at(-1), 'idle')
    assert.equal(panels.at(-1), null)

    // Both approvals share a single stable row. Simulate the Host settling each request independently.
    await act(async () => { rows[0]!.click() })
    assert.equal(element('dialog code').textContent, 'echo p1')
    await act(async () => { element('dialog footer button:last-child').click() })
    assert.equal(element('dialog code').textContent, 'echo p2')
    await publish(requests.slice(1))
    checkCount(3)
    assert.equal(rows[0]!.querySelector('.dah-meta')?.textContent, t('processPending', { count: 1 }))
    assert.equal(element('dialog code').textContent, 'echo p2')
    assert.ok(!document.querySelector('dialog footer'))
    await publish([])
    checkCount(3)
    assert.equal(element('dialog').dataset.phase, 'expired')
    await key(document.activeElement, 'Escape')
    assert.ok(!document.querySelector('dialog'))
    assert.equal(rows[0]!.querySelector('.dah-meta')?.textContent, t('working'))
    assert.equal(rows[0]!.querySelector<HTMLElement>('.dah-dot')?.dataset.tone, 'business')
    await publish([], children.filter(child => child.status !== 'stopping'))
    checkCount(2)
    assert.equal(rows[1]!.isConnected, false)
    assert.ok(rows[0]!.isConnected && rows[2]!.isConnected)
    await publish([], [])
    checkCount(0)
    assert.equal(catalog.conversations.length, 504)
  }
  await act(async () => root.unmount())
  await fibers.get(hub).dispose()
  await settle()
  assert.equal(byName('sidebar.footer.action').length, 0)
  assert.equal(byName('shell.overlay').length, 1)
  await ctx.plugin(hub)
  await settle()
  assert.equal(byName('sidebar.footer.action').length, 1)
  await fibers.get(acp).dispose()
  await ctx.fiber.dispose()
  assert.equal(slots.size, 0)
  assert.equal(streams.size, 0)
  assert.deepEqual(unexpected, [])
  console.log(`OK ${first === acp ? 'ACP' : 'Hub'} first, wide and rail, 504 sessions, 2 approvals, 3→3→3→2→0, reconnect and disposal`)
}
