import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { createTestContext, installDomEnvironment } from '@miorin/dsh-plugin-test-kit'
import { act, createElement as h, type ComponentType } from 'react'
import { deferred } from '../fixtures/session-harness.mts'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'
import { createMockSseStream, toUrl } from './sse-mock.mts'

interface ReviewSessionFixture {
  id: string
  title: string
  profileId: string
  profileLabel: string
  cwd: string
  live: boolean
  status: string
  createdAt: number
  updatedAt: number
  revision: number
  cancelling: boolean
  hasSession: boolean
  pendingPermission: boolean
  pendingPermissions: { requestId: string; at: number; title: string }[]
  pendingQuestion: boolean
  pendingQuestions: never[]
}

interface ReviewHubSource {
  items: { getSnapshot(): { id: string; urgency: string; meta?: string; subtitle?: string; title?: string; ariaHasPopup?: string; active?: boolean }[] }
  keepMounted: { getSnapshot(): boolean }
  renderOverlay: ComponentType<Record<string, unknown>>
  onActivate(id: string, context: Record<string, unknown>): void
}

type FactorySlotRenderer = (name: string, input: unknown, opts?: { fallback?: React.ReactNode }) => React.ReactNode

const { plugin, primitives } = await loadClientBundle(new URL('../client.js', import.meta.url).href, createRequire(import.meta.url))
let trusted = false
const Button = primitives.Button as ComponentType<Record<string, unknown> & { onClick?: (event: unknown) => void }>
primitives.Button = (props: Record<string, unknown> & { onClick?: (event: unknown) => void }) =>
  h(Button, { ...props, onClick: (event: unknown) => props.onClick?.(trusted ? { isTrusted: true } : event) })
const decide = (count = 1) => act(async () => {
  const button = element('.diu-actions button')
  trusted = true
  try { for (let i = 0; i < count; i++) button.click() } finally { trusted = false }
})
const dom = installDomEnvironment({ fromUrl: import.meta.url, html: '<body></body>', url: 'https://test.invalid/' })
const { window, document, localStorage } = dom
window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
window.HTMLDialogElement.prototype.close = function () { this.open = false }
Object.defineProperties(document.documentElement, { clientWidth: { value: 360 }, clientHeight: { value: 580 } })
const { createRoot } = await import('react-dom/client')
const element = (selector: string): HTMLElement & { disabled?: boolean } => {
  const found = document.querySelector<HTMLElement>(selector)
  assert.ok(found !== null, `missing element: ${selector}`)
  return found
}
const click = (selector: string) => act(async () => element(selector).click())
const escape = () => act(async () => {
  assert.ok(document.activeElement !== null)
  document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
})

function session(id: string, requests: string[]): ReviewSessionFixture {
  return {
    id,
    title: `Title ${id}`,
    profileId: 'agent',
    profileLabel: 'Agent',
    cwd: '/work',
    live: true,
    status: 'running',
    createdAt: 10,
    updatedAt: 15,
    revision: 1,
    cancelling: false,
    hasSession: true,
    pendingPermission: requests.length > 0,
    pendingPermissions: requests.map((requestId, n) => ({ requestId, at: 10 + n, title: `Review ${requestId}` })),
    pendingQuestion: false,
    pendingQuestions: [],
  }
}

function child({ id, profileId, profileLabel, cwd, status }: ReviewSessionFixture) {
  return { id: `child-${id}`, conversationId: id, profileId, profileLabel, cwd, status, startedAt: 8 }
}

async function mount(t: TestContext, { renderFactorySlot }: { renderFactorySlot?: FactorySlotRenderer } = {}) {
  document.body.innerHTML = '<button id="row">row</button><div id="root"></div>'
  const root = createRoot(element('#root'))
  const actions: unknown[] = [], details: string[] = [], panels: string[] = [], openedSessions: string[] = []
  let source!: ReviewHubSource
  let events!: ReturnType<typeof createMockSseStream>
  let registered = false
  const fixtures: Record<string, ReviewSessionFixture> = {
    a: session('a', ['a1']),
    b: session('b', ['b1', 'b2']),
    c: session('c', []),
    d: { ...session('d', []), status: 'idle' },
  }
  const state = {
    revision: 1,
    conversations: Object.values(fixtures),
    processes: Object.values(fixtures).map(child),
    defaultCwd: '/work',
    profiles: [{ id: 'agent', label: 'Agent' }],
  }
  const response: {
    state: () => Response | Promise<Response>
    action: () => Response | Promise<Response>
    detail: (id: string) => Response | Promise<Response>
  } = {
    state: () => Response.json(state),
    action: () => Response.json({ ok: true }),
    detail: (id: string) => {
      const conv = fixtures[id]!
      return Response.json({
        revision: conv.revision,
        conversation: {
          ...conv,
          configOptions: [],
          pendingPermissionRequests: conv.pendingPermissions.map(p => ({
            ...p,
            command: `echo ${p.requestId}`,
            detail: 'raw detail',
            diffs: [{ path: 'app.ts', oldText: 'a', newText: 'b' }],
            options: p.requestId === 'b2'
              ? []
              : (id === 'a' ? ['allow_once', 'reject_once'] : ['reject_once', 'allow_once', 'allow_always']).map(kind => ({
                  kind,
                  name: kind,
                  optionId: `id-${kind}`,
                })),
          })),
          pendingQuestionRequests: [],
        },
      })
    },
  }
  t.mock.method(globalThis, 'fetch', async (rawInput: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = toUrl(rawInput)
    if (url.pathname.endsWith('/events')) {
      events = createMockSseStream(init)
      return events.response
    }
    if (url.pathname.endsWith('/state')) return response.state()
    if (url.pathname.endsWith('/conversation')) {
      const id = url.searchParams.get('id')!
      details.push(id)
      return response.detail(id)
    }
    assert.ok(url.pathname.endsWith('/action'))
    actions.push(JSON.parse(String(init?.body)))
    return response.action()
  })
  const hub = {
    version: 1,
    surface: {
      getSnapshot: () => ({ wide: true, popoverOpen: false, dialogOpen: false, listVisible: true }),
      subscribe: () => () => {},
    },
    registerSource(feed: ReviewHubSource) {
      source = feed
      registered = true
      return () => { registered = false }
    },
  }
  const scope = createTestContext({
    activeLocale: 'zh',
    services: {
      layout: { selectPanel: (id: string) => panels.push(id) },
      uiWorkspace: { openSession: (id: string) => openedSessions.push(id) },
      sessions: { list: { getSnapshot: () => ({ byId: { a: {}, b: {}, c: {}, d: {} } }) }, async refresh() {} },
      sidebarActivityHub: hub,
    },
  })
  const composerRegs = () => scope.slots.entriesOfSlot('conversation.composer')
  const context = { rowElement: element('#row'), event: new window.MouseEvent('click'), closePopover() {}, focusHeading() {} }
  const factoryFallback: FactorySlotRenderer = (_name, _input, opts) => opts?.fallback ?? null
  function renderComposer(sessionId: string) {
    for (const reg of composerRegs()) {
      const select = (reg.options as { select?: (input: { sessionId: string }) => unknown }).select
      const matched = select?.({ sessionId })
      if (matched !== null) {
        return h(reg.component as ComponentType<Record<string, unknown>>, { matched, renderFactorySlot: renderFactorySlot ?? factoryFallback })
      }
    }
    return null
  }
  function render() {
    const ComposerDock = scope.slots.get('conversation.composer.dock')?.component as ComponentType<{ sessionId: string }> | undefined
    const InputDock = scope.slots.get('conversation.input.dock')?.component as ComponentType<{ sessionId: string }> | undefined
    root.render(h('div', {},
      ComposerDock ? h(ComposerDock, { sessionId: 'a' }) : null,
      InputDock ? h(InputDock, { sessionId: 'a' }) : null,
      renderComposer('a'),
      registered && h(source.renderOverlay, context),
    ))
  }
  t.after(async () => {
    await act(async () => root.unmount())
    scope.disposeSync()
    assert.ok(events.closed)
    localStorage.clear()
  })
  await act(async () => { plugin.apply(scope); render() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); render() })
  await act(async () => {
    events.emit('state', state)
    await new Promise(resolve => setTimeout(resolve, 0))
    render()
  })
  return {
    source,
    actions,
    details,
    response,
    panels,
    openedSessions,
    get composerRegs() { return composerRegs() },
    labels: scope.locale.getNamespace('acpSessions')!.zh,
    open: (id: string) => act(async () => source.onActivate(id, context)),
    disconnect: () => act(async () => { scope.removeService('sidebarActivityHub'); render() }),
    update: (conversations: ReviewSessionFixture[], processes = conversations.map(child)) => act(async () => {
      events.emit('state', { ...state, revision: ++state.revision, conversations, processes })
      await new Promise(resolve => setTimeout(resolve, 0))
      render()
    }),
  }
}

test('both surfaces use a warning dialog, preserve active session and close without answering', async t => {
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
  assert.ok(!document.querySelector('.acp-approval-card'))
  assert.equal(element('.diu-notice button').style.color, 'var(--dsw-alias-state-warn-primary)')
  await click('.diu-notice button')
  assert.equal(element('dialog h2').textContent, f.labels.permissionTag)
  assert.equal(element('dialog code').textContent, 'echo a1')
  assert.equal(element('dialog[data-drawer="warn"] .diu-panel > .diu-actions button').textContent, 'reject_once')
  await click('.diu-actions button')
  assert.deepEqual(f.actions, [])
  await escape()
  assert.ok(!document.querySelector('dialog'))
  await f.open('child-b')
  assert.equal(f.source.items.getSnapshot()[1].active, true)
  assert.equal(element('dialog code').textContent, 'echo b1')
  assert.equal(element('dialog [data-primitive="CodeBlock"]').textContent, 'raw detail')
  assert.ok(element('dialog [data-diff-count="1"]'))
  assert.equal(document.querySelectorAll('.diu-actions button').length, 3)
  await click('.diu-source button')
  assert.deepEqual(f.openedSessions, ['b'])
  assert.deepEqual(f.panels, [null])
  assert.deepEqual(f.actions, [])
})

test('failed submissions can retry, concurrent clicks and reopens cannot submit twice', async t => {
  const f = await mount(t)
  f.response.action = () => Response.json({ ok: false, error: { code: 'session', message: 'Try again' } }, { status: 400 })
  await f.open('child-b')
  await decide()
  assert.match(element('dialog [role=alert]').textContent ?? '', /Try again/)
  const gate = deferred<Response>()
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
  assert.ok(!document.querySelector('dialog'))
  assert.equal(f.actions.length, 2)
})

test('a delayed detail response cannot attach to a replacement, and removing the hub restores the standalone dock', async t => {
  const cardCalls: unknown[] = []
  const f = await mount(t, {
    renderFactorySlot: (name, input, opts) => {
      if (name === 'conversation.approval.card') {
        cardCalls.push(input)
        return opts?.fallback ?? null
      }
      return null
    },
  })
  const gate = deferred<Response>()
  const detail = f.response.detail('b')
  f.response.detail = () => gate.promise
  await f.open('child-b')
  assert.equal(element('dialog [role=status]').textContent, f.labels.permissionLoading)
  await f.update([session('a', ['a1']), session('b', ['b2'])])
  await act(async () => gate.resolve(detail))
  assert.equal(element('dialog').dataset.phase, 'expired')
  assert.equal(element('.diu-actions button').textContent, f.labels.closeReview)
  await f.disconnect()
  assert.ok(f.composerRegs.length > 0, 'standalone temporary approval composer registers when hub leaves')
  assert.equal(f.composerRegs[0]!.options.priority, 1)
  assert.equal(cardCalls.length, 1, 'standard 2-option approval delegates to conversation.approval.card')
  await f.open('child-b')
  assert.ok(element('.acp-approval-card'))
  assert.ok(!document.querySelector('.diu-notice'))
  assert.deepEqual(f.source.items.getSnapshot(), [])
  assert.deepEqual(f.actions, [])
})

test('a delayed catalog read cannot revive a withdrawn permission after a newer event', async t => {
  const f = await mount(t)
  const stale = f.response.state()
  const gate = deferred<Response>()
  f.response.state = () => gate.promise
  await act(async () => { document.dispatchEvent(new window.Event('visibilitychange')) })
  await f.update([session('a', []), session('b', [])])
  await act(async () => gate.resolve(stale))
  assert.ok(f.source.items.getSnapshot().every(row => row.urgency === 'active'))
  await f.open('b1')
  assert.ok(!document.querySelector('dialog'))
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
  assert.ok(!document.querySelector('dialog'))
  await f.update([session('a', ['a1']), session('b', ['b1']), session('c', []), session('d', [])])
  assert.equal(f.source.items.getSnapshot().length, 4)
  assert.equal(f.source.items.getSnapshot()[1]!.meta, f.labels.processPending.replace('{count}', '1'))
  await f.open('child-b')
  assert.equal(element('dialog code').textContent, 'echo b1')
  assert.ok(!document.querySelector('dialog footer'))
  await decide()
  assert.deepEqual(f.actions[1], { action: 'permission', id: 'b', requestId: 'b1', optionId: 'id-reject_once' })
  await f.update([session('a', ['a1']), session('b', []), session('c', []), session('d', [])])
  assert.equal(f.source.items.getSnapshot().length, 4)
  assert.equal(f.source.items.getSnapshot()[1]!.urgency, 'active')
  await f.open('child-c')
  assert.deepEqual(f.openedSessions, ['c'])
  assert.deepEqual(f.panels, [null])
})

test('stopping and exited children cannot keep an approval active or inherit the replacement process approvals', async t => {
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
  assert.ok(!document.querySelector('dialog'))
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
