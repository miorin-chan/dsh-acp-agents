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
  window,
  document,
  localStorage,
  Element: window.Element,
  HTMLElement: window.HTMLElement,
  MutationObserver: window.MutationObserver,
  getComputedStyle: window.getComputedStyle,
  IS_REACT_ACT_ENVIRONMENT: true,
})
window.ResizeObserver = class { observe() {} disconnect() {} }
const { createRoot } = await import('react-dom/client')

function createCatalogStore(initial = []) {
  let rows = initial
  const listeners = new Set()
  return {
    getSnapshot: () => rows,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) {
      rows = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

function mountShortcutClient(t, opts = {}) {
  document.documentElement.removeAttribute('data-platform')
  document.body.innerHTML = '<div id="root"></div>'
  const root = createRoot(document.querySelector('#root'))
  const slots = new Map()
  const labels = {}
  const effects = []
  const panels = []
  const actions = []
  const registered = []
  const disposedCommands = []
  const catalog = createCatalogStore(opts.initialCatalog ?? [])
  let events

  const statePayload = opts.state ?? {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [],
    processes: [],
  }
  const stateStatus = opts.stateStatus ?? 200

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.pathname.endsWith('/state')) {
      if (stateStatus !== 200) {
        return Response.json({ ok: false, error: 'disabled' }, { status: stateStatus })
      }
      return Response.json(statePayload)
    }
    if (url.pathname.endsWith('/action')) {
      actions.push(JSON.parse(init.body))
      return Response.json({ ok: true })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })

  globalThis.EventSource = class extends EventTarget {
    constructor() { super(); events = this }
    close() { this.closed = true }
  }

  let registerCalls = 0
  const shortcutsService = opts.withoutShortcuts
    ? undefined
    : {
        catalog,
        register(command) {
          registerCalls += 1
          if (opts.failDefaultRegister && registerCalls === 1) {
            throw new Error('Conflicting shortcut defaults: acp.session.new and other.cmd (desktop:macos)')
          }
          if (opts.failAllRegister) {
            throw new Error('Duplicate shortcut command: acp.session.new')
          }
          registered.push(command)
          return () => { disposedCommands.push(command.id) }
        },
      }

  const localeId = opts.locale ?? 'zh'
  const bind = ns => (key, args) => (labels[ns]?.[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(args?.[k] ?? ''))
  const scope = {
    locale: {
      bind,
      getLocale: () => ({ active: localeId, locales: [{ id: localeId }] }),
      register(ns, locales) { labels[ns] = locales[localeId]; return () => {} },
    },
    slots: {
      inject: (_, install) => install(),
      register(meta, component) {
        slots.set(meta.name, { meta, component })
        return () => { slots.delete(meta.name) }
      },
    },
    layout: { selectPanel: id => panels.push(id) },
    shortcuts: shortcutsService,
    get(name) {
      if (name === 'shortcuts') return shortcutsService
      return undefined
    },
    effect(install) {
      const stop = install()
      effects.push(stop)
      return stop
    },
    inject(names, callback) {
      if (names.includes('layout')) callback(scope)
      if (names.includes('shortcuts') && shortcutsService !== undefined) callback(scope)
    },
  }

  t.after(async () => {
    await act(async () => root.unmount())
    for (const stop of effects.splice(0).reverse()) stop?.()
    localStorage.clear()
    document.documentElement.removeAttribute('data-platform')
    delete globalThis.EventSource
  })

  const renderHero = () => {
    const entry = slots.get('main')
    return entry ? h(entry.component, { t: bind('acpSessions') }) : null
  }

  const renderOverlay = () => {
    const entry = slots.get('shell.overlay')
    return entry ? h(entry.component, { t: bind('acpSessions') }) : null
  }

  return {
    root,
    scope,
    slots,
    panels,
    actions,
    registered,
    disposedCommands,
    catalog,
    effects,
    events: () => events,
    renderHero,
    renderOverlay,
    disposeAll() {
      for (const stop of effects.splice(0).reverse()) stop?.()
    },
  }
}

test('registers acp.session.new with Desktop Mod+Shift+N defaults, unbound Web defaults, and valid DSH protocol contract', async t => {
  const f = mountShortcutClient(t, { locale: 'zh' })
  await act(async () => { plugin.apply(f.scope) })

  assert.equal(f.registered.length, 1)
  const command = f.registered[0]
  assert.equal(command.id, 'acp.session.new')
  assert.equal(command.label(), '新 ACP 会话')
  assert.deepEqual(command.aliases, ['acp', 'new acp session', 'new acp chat', 'acp session'])
  assert.deepEqual(command.regions, ['page', 'editable'])
  assert.deepEqual(command.modals, ['sidebar'])

  // Validate against DSH's real protocol validator alongside native session.new.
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
  for (const [platform, expectedKeys] of [
    ['macos', ['⇧', '⌘', 'N']],
    ['windows', ['Ctrl', '+', 'Shift', '+', 'N']],
    ['linux', ['Ctrl', 'Shift', 'N']],
  ]) {
    const row = effectiveShortcuts(definitions, emptyDoc, 'desktop', platform).find(item => item.id === 'acp.session.new')
    assert.ok(row)
    assert.equal(row.issue, null)
    assert.deepEqual(row.conflicts, [])
    assert.deepEqual(presentBinding(row.binding, platform).keys, expectedKeys)
  }

  for (const platform of ['macos', 'windows', 'linux']) {
    const row = effectiveShortcuts(definitions, emptyDoc, 'web', platform).find(item => item.id === 'acp.session.new')
    assert.ok(row)
    assert.equal(row.binding, null)
    assert.equal(row.issue, null)
    assert.deepEqual(row.conflicts, [])
  }

  // Web users can still bind a supported combination (e.g. Mod+Alt+Shift+N) in Settings > Shortcuts.
  const customWebDoc = {
    schemaVersion: 2,
    profiles: {
      'web:macos': { 'acp.session.new': { code: 'KeyN', modifiers: ['primary', 'alt', 'shift'] } },
      'web:windows': { 'acp.session.new': { code: 'KeyN', modifiers: ['primary', 'alt', 'shift'] } },
    },
  }
  for (const platform of ['macos', 'windows']) {
    const row = effectiveShortcuts(definitions, customWebDoc, 'web', platform).find(item => item.id === 'acp.session.new')
    assert.ok(row?.binding)
    assert.equal(row.issue, null)
    assert.deepEqual(row.conflicts, [])
  }

  // Cleanup disposes registration and catalog subscription cleanly.
  assert.equal(f.catalog.listenerCount(), 1)
  f.disposeAll()
  assert.deepEqual(f.disposedCommands, ['acp.session.new'])
  assert.equal(f.catalog.listenerCount(), 0)
})

test('opens ACP Hero and focuses the composer on valid contexts, while passing on dialogs and blocking when sessions are disabled', async t => {
  const f = mountShortcutClient(t, { locale: 'en' })
  await act(async () => { plugin.apply(f.scope) })

  const command = f.registered[0]
  assert.equal(command.label(), 'New ACP Session')

  // Reject non-sidebar modals (including under macOS/Windows Desktop priority dispatch).
  for (const modal of ['settings', 'shortcuts', 'other', 'dsh-global-overlay']) {
    const res = command.resolve({ region: 'page', modal, target: null })
    assert.deepEqual(res, { status: 'pass' })
  }
  assert.deepEqual(f.panels, [])

  // Allow page/editable with no modal or the narrow sidebar drawer.
  const fromSidebar = command.resolve({ region: 'page', modal: 'sidebar', target: null })
  assert.equal(fromSidebar.status, 'handled')
  await act(async () => { fromSidebar.run() })
  assert.deepEqual(f.panels, ['acp-sessions'])
  assert.deepEqual(f.actions, [])

  // Mounting Hero consumes the pending focus request and focuses the prompt textarea.
  await act(async () => { f.root.render(f.renderHero()) })
  const area = document.querySelector('textarea')
  assert.ok(area)
  assert.equal(document.activeElement, area)

  // Moving focus elsewhere and re-triggering the shortcut focuses the composer again with caret at end.
  const otherButton = document.createElement('button')
  document.body.appendChild(otherButton)
  otherButton.focus()
  assert.equal(document.activeElement, otherButton)
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(area, 'hello')
  await act(async () => {
    area.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  otherButton.focus()

  const retrigger = command.resolve({ region: 'editable', modal: null, target: otherButton })
  assert.equal(retrigger.status, 'handled')
  await act(async () => { retrigger.run() })
  assert.equal(document.activeElement, area)
  assert.equal(area.selectionStart, 5)
  assert.equal(area.selectionEnd, 5)

  // When focus is already inside the composer, pressing the shortcut preserves the user's caret.
  area.setSelectionRange(2, 2)
  const sameFocus = command.resolve({ region: 'editable', modal: null, target: area })
  assert.equal(sameFocus.status, 'handled')
  await act(async () => { sameFocus.run() })
  assert.equal(area.selectionStart, 2)
  assert.equal(area.selectionEnd, 2)
})

test('blocks shortcut when interactive ACP sessions are disabled (HTTP 404)', async t => {
  const f = mountShortcutClient(t, { locale: 'zh', stateStatus: 404 })
  await act(async () => {
    plugin.apply(f.scope)
    f.root.render(f.renderOverlay())
  })

  const command = f.registered[0]
  const res = command.resolve({ region: 'page', modal: null, target: null })
  assert.equal(res.status, 'blocked')
  assert.equal(res.reason, '交互式 ACP 会话已在插件设置中关闭。')
  assert.deepEqual(f.panels, [])
})

test('falls back to unbound registration when Mod+Shift+N conflicts and degrades cleanly without shortcuts service', async t => {
  const warnings = []
  t.mock.method(console, 'warn', (...args) => { warnings.push(args.join(' ')) })

  const conflicted = mountShortcutClient(t, { failDefaultRegister: true })
  await act(async () => { plugin.apply(conflicted.scope) })
  assert.equal(conflicted.registered.length, 1)
  assert.equal(conflicted.registered[0].id, 'acp.session.new')
  assert.deepEqual(conflicted.registered[0].defaults, {})
  assert.equal(warnings.length, 1)

  const totalFailure = mountShortcutClient(t, { failAllRegister: true })
  await act(async () => { plugin.apply(totalFailure.scope) })
  assert.equal(totalFailure.registered.length, 0)
  assert.equal(warnings.length, 3)

  const noShortcuts = mountShortcutClient(t, { withoutShortcuts: true })
  await act(async () => { plugin.apply(noShortcuts.scope) })
  assert.equal(noShortcuts.registered.length, 0)
  assert.ok(noShortcuts.slots.has('main'))
  assert.ok(noShortcuts.slots.has('shell.overlay'))
})

test('collapsed-sidebar New ACP button syncs Tooltip shortcutKeys and aria-keyshortcuts from shortcuts catalog', async t => {
  const f = mountShortcutClient(t, {
    locale: 'zh',
    initialCatalog: [
      {
        id: 'acp.session.new',
        label: '新 ACP 会话',
        aliases: [],
        keys: ['⇧', '⌘', 'N'],
        aria: 'Shift+Meta+N',
        binding: { code: 'KeyN', modifiers: ['shift', 'meta'] },
        modified: false,
        conflicts: [],
        issue: null,
      },
    ],
  })
  document.documentElement.setAttribute('data-platform', 'darwin')
  document.body.innerHTML = '<div data-sidebar-collapsed="true"><div data-shell-leading=""></div><div data-shell-overlay=""><div id="overlay-root"></div></div></div>'
  const overlayRoot = createRoot(document.querySelector('#overlay-root'))
  t.after(async () => { await act(async () => overlayRoot.unmount()) })

  await act(async () => {
    plugin.apply(f.scope)
    overlayRoot.render(f.renderOverlay())
  })

  const button = () => document.querySelector('[data-acp-collapsed-new]')
  const tooltip = () => button()?.closest('[data-primitive="Tooltip"]')
  assert.ok(button())
  assert.equal(tooltip()?.getAttribute('data-tooltip-shortcut'), '⇧ ⌘ N')
  assert.equal(button()?.getAttribute('aria-keyshortcuts'), 'Shift+Meta+N')

  await act(async () => { button().click() })
  assert.deepEqual(f.panels, ['acp-sessions'])

  // Live customization updates Tooltip and aria-keyshortcuts immediately.
  await act(async () => {
    f.catalog.set([
      {
        id: 'acp.session.new',
        label: '新 ACP 会话',
        aliases: [],
        keys: ['⌥', '⌘', 'A'],
        aria: 'Alt+Meta+A',
        binding: { code: 'KeyA', modifiers: ['alt', 'meta'] },
        modified: true,
        conflicts: [],
        issue: null,
      },
    ])
  })
  assert.equal(tooltip()?.getAttribute('data-tooltip-shortcut'), '⌥ ⌘ A')
  assert.equal(button()?.getAttribute('aria-keyshortcuts'), 'Alt+Meta+A')

  // Conflicting or unbound rows hide shortcut hints rather than advertising a dead chord.
  await act(async () => {
    f.catalog.set([
      {
        id: 'acp.session.new',
        label: '新 ACP 会话',
        aliases: [],
        keys: ['⇧', '⌘', 'N'],
        aria: undefined,
        binding: { code: 'KeyN', modifiers: ['shift', 'meta'] },
        modified: true,
        conflicts: ['other.command'],
        issue: null,
      },
    ])
  })
  assert.equal(tooltip()?.getAttribute('data-tooltip-shortcut'), null)
  assert.equal(button()?.getAttribute('aria-keyshortcuts'), null)

  await act(async () => {
    f.catalog.set([
      {
        id: 'acp.session.new',
        label: '新 ACP 会话',
        aliases: [],
        keys: [],
        aria: undefined,
        binding: null,
        modified: true,
        conflicts: [],
        issue: null,
      },
    ])
  })
  assert.equal(tooltip()?.getAttribute('data-tooltip-shortcut'), null)
  assert.equal(button()?.getAttribute('aria-keyshortcuts'), null)
})
