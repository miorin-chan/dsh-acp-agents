import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement as h } from 'react'
import {
  effectiveShortcuts,
  parseShortcutDefinitions,
  presentBinding,
} from '@deepseek-ai/dsh-client-shortcuts/protocol'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'

const { plugin } = await loadClientBundle(
  new URL('../client.js', import.meta.url).href,
  createRequire(import.meta.url),
)

const { window } = new JSDOM('<body></body>', { url: 'https://test.invalid/', pretendToBeVisual: true })
const { document, localStorage } = window
Object.assign(globalThis, {
  window, document, localStorage,
  Element: window.Element, HTMLElement: window.HTMLElement, MutationObserver: window.MutationObserver,
  getComputedStyle: window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true,
})
window.ResizeObserver = class { observe() {} disconnect() {} }
const { createRoot } = await import('react-dom/client')

function catalogRow(overrides = {}) {
  return {
    id: 'acp.session.new', label: '新 ACP 会话', aliases: [],
    keys: ['⇧', '⌘', 'N'], aria: 'Shift+Meta+N',
    binding: { code: 'KeyN', modifiers: ['shift', 'meta'] },
    modified: false, conflicts: [], issue: null,
    ...overrides,
  }
}

function mountClient(t, {
  locale = 'zh', stateStatus = 200, initialCatalog = [],
  withoutShortcuts = false, failDefaultRegister = false, failAllRegister = false,
  conversations = [], collapsedNewButton, stopSequenceMs = 500,
} = {}) {
  document.documentElement.removeAttribute('data-platform')
  document.documentElement.removeAttribute('data-windows-titlebar')
  document.body.innerHTML = '<div id="root"></div>'
  const root = createRoot(document.querySelector('#root'))
  const slots = new Map()
  const labels = {}
  const effects = []
  const panels = []
  const actions = []
  const registered = []
  const disposed = []
  let rows = initialCatalog
  let events
  let currentState = {
    revision: 1,
    defaultCwd: '/work',
    ...collapsedNewButton === undefined ? {} : { collapsedNewButton },
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations,
    processes: [],
  }
  const listeners = new Set()
  const catalog = {
    getSnapshot: () => rows,
    subscribe: fn => { listeners.add(fn); return () => { listeners.delete(fn) } },
    set: next => { rows = next; for (const fn of [...listeners]) fn() },
    listenerCount: () => listeners.size,
  }

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.pathname.endsWith('/state')) {
      return stateStatus !== 200
        ? Response.json({ ok: false, error: 'disabled' }, { status: stateStatus })
        : Response.json(currentState)
    }
    if (url.pathname.endsWith('/action')) {
      actions.push(JSON.parse(init.body))
      return Response.json({ ok: true })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })
  globalThis.EventSource = class extends EventTarget {
    constructor() { super(); events = this }
    close() {}
  }

  let registerCalls = 0
  let currentStopMs = stopSequenceMs
  const shortcuts = withoutShortcuts ? undefined : {
    catalog,
    get stopSequenceMs() { return currentStopMs },
    register(command) {
      registerCalls += 1
      if (failAllRegister) throw new Error('Duplicate shortcut command: acp.session.new')
      if (failDefaultRegister && registerCalls === 1) throw new Error('Conflicting shortcut defaults')
      registered.push(command)
      return () => { disposed.push(command.id) }
    },
  }

  const bind = ns => key => labels[ns]?.[key] ?? key
  const scope = {
    locale: {
      bind,
      getLocale: () => ({ active: locale, locales: [{ id: locale }] }),
      register: (ns, locales) => { labels[ns] = locales[locale]; return () => {} },
    },
    slots: {
      inject: (_name, install) => install(),
      register: (meta, component) => { slots.set(meta.name, component); return () => { slots.delete(meta.name) } },
    },
    layout: { selectPanel: id => panels.push(id) },
    shortcuts,
    get: name => name === 'shortcuts' ? shortcuts : undefined,
    effect: install => { const stop = install(); effects.push(stop); return stop },
    inject(names, callback) {
      if (names.includes('layout')) callback(scope)
      if (names.includes('shortcuts') && shortcuts !== undefined) callback(scope)
    },
  }

  const disposeAll = () => { for (const stop of effects.splice(0).reverse()) stop?.() }
  t.after(async () => {
    await act(async () => root.unmount())
    disposeAll()
    localStorage.clear()
    document.documentElement.removeAttribute('data-platform')
    document.documentElement.removeAttribute('data-windows-titlebar')
    delete globalThis.EventSource
  })

  return {
    root, scope, slots, panels, actions, registered, disposed, catalog, disposeAll,
    events: () => events,
    setStopSequenceMs: next => { currentStopMs = next },
    pushState: next => act(async () => {
      currentState = next
      events.dispatchEvent(new MessageEvent('state', { data: JSON.stringify(next) }))
    }),
    render: (name, extraProps = {}) => h(slots.get(name), { t: bind('acpSessions'), ...extraProps }),
  }
}

test('registers acp.session.new with Desktop Mod+Shift+N defaults, unbound Web defaults, and valid DSH protocol contract', async t => {
  const f = mountClient(t, { locale: 'zh' })
  await act(async () => { plugin.apply(f.scope) })

  assert.equal(f.registered.length, 1)
  const command = f.registered[0]
  assert.equal(command.id, 'acp.session.new')
  assert.equal(command.label(), '新 ACP 会话')
  assert.deepEqual(command.aliases, ['acp', 'new acp session', 'new acp chat', 'acp session'])
  assert.deepEqual(command.regions, ['page', 'editable'])
  assert.deepEqual(command.modals, ['sidebar'])

  const definitions = parseShortcutDefinitions([
    {
      id: 'session.new',
      defaults: {
        'desktop:macos': { code: 'KeyN', modifiers: ['primary'] },
        'desktop:windows': { code: 'KeyN', modifiers: ['primary'] },
        'desktop:linux': { code: 'KeyN', modifiers: ['primary'] },
        'web:macos': { code: 'KeyN', modifiers: ['primary', 'alt'] },
        'web:windows': { code: 'KeyN', modifiers: ['primary', 'alt'] },
      },
    },
    { id: command.id, defaults: command.defaults },
  ])

  const emptyDoc = { schemaVersion: 2, profiles: {} }
  for (const [platform, keys] of [
    ['macos', ['⇧', '⌘', 'N']],
    ['windows', ['Ctrl', '+', 'Shift', '+', 'N']],
    ['linux', ['Ctrl', 'Shift', 'N']],
  ]) {
    const row = effectiveShortcuts(definitions, emptyDoc, 'desktop', platform).find(item => item.id === 'acp.session.new')
    assert.equal(row?.issue, null)
    assert.deepEqual(row?.conflicts, [])
    assert.deepEqual(presentBinding(row.binding, platform).keys, keys)
  }

  for (const platform of ['macos', 'windows', 'linux']) {
    const row = effectiveShortcuts(definitions, emptyDoc, 'web', platform).find(item => item.id === 'acp.session.new')
    assert.equal(row?.binding, null)
    assert.equal(row?.issue, null)
    assert.deepEqual(row?.conflicts, [])
  }

  const webOverride = {
    schemaVersion: 2,
    profiles: {
      'web:macos': { 'acp.session.new': { code: 'KeyN', modifiers: ['primary', 'alt', 'shift'] } },
      'web:windows': { 'acp.session.new': { code: 'KeyN', modifiers: ['primary', 'alt', 'shift'] } },
    },
  }
  for (const platform of ['macos', 'windows']) {
    const row = effectiveShortcuts(definitions, webOverride, 'web', platform).find(item => item.id === 'acp.session.new')
    assert.ok(row?.binding)
    assert.equal(row.issue, null)
    assert.deepEqual(row.conflicts, [])
  }

  assert.equal(f.catalog.listenerCount(), 1)
  f.disposeAll()
  assert.deepEqual(f.disposed, ['acp.session.new'])
  assert.equal(f.catalog.listenerCount(), 0)
})

test('opens ACP Hero and focuses the composer on valid contexts, while passing on dialogs and preserving caret', async t => {
  const f = mountClient(t, { locale: 'en' })
  await act(async () => { plugin.apply(f.scope) })

  const command = f.registered[0]
  assert.equal(command.label(), 'New ACP Session')

  for (const modal of ['settings', 'shortcuts', 'other', 'dsh-global-overlay']) {
    assert.deepEqual(command.resolve({ region: 'page', modal, target: null }), { status: 'pass' })
  }
  assert.deepEqual(f.panels, [])

  const fromSidebar = command.resolve({ region: 'page', modal: 'sidebar', target: null })
  assert.equal(fromSidebar.status, 'handled')
  await act(async () => { fromSidebar.run() })
  assert.deepEqual(f.panels, ['acp-sessions'])
  assert.deepEqual(f.actions, [])

  await act(async () => { f.root.render(f.render('main')) })
  const area = document.querySelector('textarea')
  assert.ok(area)
  assert.equal(document.activeElement, area)

  const other = document.createElement('button')
  document.body.appendChild(other)
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, 'hello')
  await act(async () => { area.dispatchEvent(new window.Event('input', { bubbles: true })) })
  other.focus()

  const retrigger = command.resolve({ region: 'editable', modal: null, target: other })
  assert.equal(retrigger.status, 'handled')
  await act(async () => { retrigger.run() })
  assert.equal(document.activeElement, area)
  assert.equal(area.selectionStart, 5)
  assert.equal(area.selectionEnd, 5)

  area.setSelectionRange(2, 2)
  const sameFocus = command.resolve({ region: 'editable', modal: null, target: area })
  assert.equal(sameFocus.status, 'handled')
  await act(async () => { sameFocus.run() })
  assert.equal(area.selectionStart, 2)
  assert.equal(area.selectionEnd, 2)
})

test('blocks shortcut when interactive ACP sessions are disabled (HTTP 404)', async t => {
  const f = mountClient(t, { locale: 'zh', stateStatus: 404 })
  await act(async () => {
    plugin.apply(f.scope)
    f.root.render(f.render('shell.overlay'))
  })

  const res = f.registered[0].resolve({ region: 'page', modal: null, target: null })
  assert.deepEqual(res, { status: 'blocked', reason: '交互式 ACP 会话已在插件设置中关闭。' })
  assert.deepEqual(f.panels, [])
})

test('falls back to unbound registration on default conflict and degrades cleanly without shortcuts service', async t => {
  const warnings = []
  t.mock.method(console, 'warn', (...args) => { warnings.push(args.join(' ')) })

  const conflicted = mountClient(t, { failDefaultRegister: true })
  await act(async () => { plugin.apply(conflicted.scope) })
  assert.equal(conflicted.registered.length, 1)
  assert.deepEqual(conflicted.registered[0].defaults, {})
  assert.equal(warnings.length, 1)

  const totalFailure = mountClient(t, { failAllRegister: true })
  await act(async () => { plugin.apply(totalFailure.scope) })
  assert.equal(totalFailure.registered.length, 0)
  assert.equal(warnings.length, 3)

  const noShortcuts = mountClient(t, { withoutShortcuts: true })
  await act(async () => { plugin.apply(noShortcuts.scope) })
  assert.equal(noShortcuts.registered.length, 0)
  assert.ok(noShortcuts.slots.has('main') && noShortcuts.slots.has('shell.overlay'))
})

test('collapsed-sidebar New ACP button syncs Tooltip shortcutKeys and aria-keyshortcuts from shortcuts catalog', async t => {
  const f = mountClient(t, { locale: 'zh', initialCatalog: [catalogRow()] })
  document.documentElement.setAttribute('data-platform', 'darwin')
  document.body.innerHTML = '<div data-sidebar-collapsed="true"><div data-shell-leading=""></div><div data-shell-overlay=""><div id="overlay-root"></div></div></div>'
  const overlayRoot = createRoot(document.querySelector('#overlay-root'))
  t.after(async () => { await act(async () => overlayRoot.unmount()) })

  await act(async () => {
    plugin.apply(f.scope)
    overlayRoot.render(f.render('shell.overlay'))
  })

  const button = () => document.querySelector('[data-acp-collapsed-new]')
  const tooltip = () => button()?.closest('[data-primitive="Tooltip"]')
  assert.equal(tooltip()?.getAttribute('data-tooltip-shortcut'), '⇧ ⌘ N')
  assert.equal(button()?.getAttribute('aria-keyshortcuts'), 'Shift+Meta+N')

  await act(async () => { button().click() })
  assert.deepEqual(f.panels, ['acp-sessions'])

  await act(async () => { f.catalog.set([catalogRow({ keys: ['⌥', '⌘', 'A'], aria: 'Alt+Meta+A', modified: true })]) })
  assert.equal(tooltip()?.getAttribute('data-tooltip-shortcut'), '⌥ ⌘ A')
  assert.equal(button()?.getAttribute('aria-keyshortcuts'), 'Alt+Meta+A')

  for (const hidden of [
    catalogRow({ aria: undefined, conflicts: ['other.command'], modified: true }),
    catalogRow({ keys: [], aria: undefined, binding: null, modified: true }),
  ]) {
    await act(async () => { f.catalog.set([hidden]) })
    assert.equal(tooltip()?.getAttribute('data-tooltip-shortcut'), null)
    assert.equal(button()?.getAttribute('aria-keyshortcuts'), null)
  }
})

test('Web 56px collapsed rail renders via native sidebar.session.action HOC slot without shell.overlay rail portaling', async t => {
  const f = mountClient(t, { locale: 'zh', initialCatalog: [catalogRow()] })
  await act(async () => {
    plugin.apply(f.scope)
    f.root.render(h('div', {},
      f.render('sidebar.session.action', { wide: false, children: h('button', { 'data-native-new': '' }, 'Native') }),
      f.render('shell.overlay'),
    ))
  })

  assert.ok(document.querySelector('[data-native-new]'))
  const railButtons = document.querySelectorAll('[data-acp-collapsed-new]')
  assert.equal(railButtons.length, 1, 'renders once inside sidebar.session.action without duplicate overlay portal')
  assert.equal(railButtons[0].getAttribute('data-layout'), 'rail')
  assert.equal(railButtons[0].getAttribute('aria-keyshortcuts'), 'Shift+Meta+N')
  assert.equal(document.querySelector('[data-dsh-acp-collapsed-new-rail]'), null)

  await act(async () => { railButtons[0].click() })
  assert.deepEqual(f.panels, ['acp-sessions'])

  // Wide sidebar returns children unchanged.
  await act(async () => {
    f.root.render(f.render('sidebar.session.action', { wide: true, children: h('button', { 'data-native-new': '' }, 'Native') }))
  })
  assert.ok(document.querySelector('[data-native-new]'))
  assert.equal(document.querySelector('[data-acp-collapsed-new]'), null)

  // macOS Desktop and Windows custom titlebar stay out of sidebar.session.action.
  for (const attr of [['data-platform', 'darwin'], ['data-windows-titlebar', '']]) {
    document.documentElement.removeAttribute('data-platform')
    document.documentElement.removeAttribute('data-windows-titlebar')
    document.documentElement.setAttribute(attr[0], attr[1])
    await act(async () => {
      f.root.render(f.render('sidebar.session.action', { wide: false, children: h('button', { 'data-native-new': '' }, 'Native') }))
    })
    assert.equal(document.querySelector('[data-acp-collapsed-new]'), null)
  }

  // Disabled setting hides the rail button too.
  document.documentElement.removeAttribute('data-platform')
  document.documentElement.removeAttribute('data-windows-titlebar')
  await f.pushState({
    revision: 2, defaultCwd: '/work', collapsedNewButton: false,
    profiles: [{ id: 'codex', label: 'Codex' }], conversations: [], processes: [],
  })
  await act(async () => {
    f.root.render(f.render('sidebar.session.action', { wide: false, children: h('button', { 'data-native-new': '' }, 'Native') }))
  })
  assert.equal(document.querySelector('[data-acp-collapsed-new]'), null)
})

test('Esc Esc intercepts running ACP sessions before window shortcuts, supports force stop, and passes native/idle/modal cases through', async t => {
  const acpId = 'session-11111111-1111-4111-8111-111111111111'
  const nativeId = 'session-22222222-2222-4222-8222-222222222222'
  const baseConv = {
    id: acpId, title: 'Running ACP', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'running', live: true, hasSession: true, pendingPermission: false, cancelling: false, updatedAt: 1, revision: 1,
  }
  const f = mountClient(t, { locale: 'en', conversations: [baseConv], stopSequenceMs: 250 })

  const windowEscapes = []
  const onWindowKeyDown = event => {
    if (event.code === 'Escape') windowEscapes.push({ defaultPrevented: event.defaultPrevented })
  }
  window.addEventListener('keydown', onWindowKeyDown)
  t.after(() => { window.removeEventListener('keydown', onWindowKeyDown) })

  await act(async () => { plugin.apply(f.scope) })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })

  document.body.innerHTML = `
    <div data-conversation-session="${acpId}" data-conversation-region="chat">
      <div id="acp-chat" tabindex="0"></div>
      <div data-conversation-region="composer">
        <textarea id="acp-input"></textarea>
        <div class="xterm"><div id="acp-term" tabindex="0"></div></div>
      </div>
    </div>
    <div data-conversation-session="${nativeId}" data-conversation-region="chat">
      <div data-conversation-region="composer"><textarea id="native-input"></textarea></div>
    </div>
  `
  const pressEsc = (el, init = {}) => {
    const ev = new window.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true, ...init })
    el.dispatchEvent(ev)
    return ev
  }

  const acpInput = document.querySelector('#acp-input')
  const acpChat = document.querySelector('#acp-chat')
  const acpTerm = document.querySelector('#acp-term')
  const nativeInput = document.querySelector('#native-input')

  // First Esc consumes before window listener (blocking DSH native stop-shortcut) without cancelling yet.
  const first = pressEsc(acpInput)
  assert.equal(first.defaultPrevented, true)
  assert.equal(windowEscapes.at(-1)?.defaultPrevented, true)
  assert.deepEqual(f.actions, [])

  // Second Esc in the same region triggers graceful cancel (omits force when false).
  const second = pressEsc(acpInput)
  assert.equal(second.defaultPrevented, true)
  assert.deepEqual(f.actions, [{ action: 'cancel', id: acpId }])

  // While cancelling a running turn, another Esc Esc escalates to force stop.
  await f.pushState({
    revision: 2, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, cancelling: true, revision: 2 }], processes: [],
  })
  pressEsc(acpChat)
  pressEsc(acpChat)
  assert.deepEqual(f.actions.at(-1), { action: 'cancel', id: acpId, force: true })

  // While starting and already cancelling, Esc Esc does not send a duplicate cancel.
  const countAfterForce = f.actions.length
  await f.pushState({
    revision: 3, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, status: 'starting', cancelling: true, revision: 3 }], processes: [],
  })
  pressEsc(acpInput)
  pressEsc(acpInput)
  assert.equal(f.actions.length, countAfterForce)

  // Restore running non-cancelling state for sequence-reset and expiry checks.
  await f.pushState({
    revision: 4, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, status: 'running', cancelling: false, revision: 4 }], processes: [],
  })

  // Expired sequence (> stopSequenceMs) resets and does not cancel.
  f.setStopSequenceMs(10)
  pressEsc(acpInput)
  await new Promise(resolve => setTimeout(resolve, 25))
  pressEsc(acpInput)
  assert.equal(f.actions.length, countAfterForce)
  f.setStopSequenceMs(250)
  document.dispatchEvent(new window.Event('pointerdown', { bubbles: true }))

  // Cross-region move or pointerdown resets sequence; does not trigger cancel.
  const countBefore = f.actions.length
  pressEsc(acpInput)
  pressEsc(acpChat)
  assert.equal(f.actions.length, countBefore)

  pressEsc(acpInput)
  document.dispatchEvent(new window.Event('pointerdown', { bubbles: true }))
  pressEsc(acpInput)
  assert.equal(f.actions.length, countBefore)

  // Repeat or modified Escape and terminal target do not trigger cancel.
  pressEsc(acpInput, { repeat: true })
  pressEsc(acpInput, { ctrlKey: true })
  pressEsc(acpTerm)
  pressEsc(acpTerm)
  assert.equal(f.actions.length, countBefore)

  // Open modal guards Escape without consuming it.
  const modal = document.createElement('div')
  modal.setAttribute('role', 'dialog')
  modal.setAttribute('aria-modal', 'true')
  document.body.appendChild(modal)
  assert.equal(pressEsc(acpInput).defaultPrevented, false)
  assert.equal(pressEsc(acpInput).defaultPrevented, false)
  assert.equal(f.actions.length, countBefore)
  modal.remove()

  // Non-ACP sessions are untouched so DSH native Esc Esc works normally.
  assert.equal(pressEsc(nativeInput).defaultPrevented, false)
  assert.equal(windowEscapes.at(-1)?.defaultPrevented, false)

  // Pending permission or idle ACP sessions also pass through untouched.
  await f.pushState({
    revision: 5, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, pendingPermission: true, revision: 5 }], processes: [],
  })
  assert.equal(pressEsc(acpInput).defaultPrevented, false)
  await f.pushState({
    revision: 6, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, status: 'idle', revision: 6 }], processes: [],
  })
  assert.equal(pressEsc(acpInput).defaultPrevented, false)
  assert.equal(f.actions.length, countBefore)
})
