import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement as h } from 'react'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'

const { plugin } = await loadClientBundle(new URL('../client.js', import.meta.url).href, createRequire(import.meta.url))
const { window } = new JSDOM('<body></body>', { url: 'https://test.invalid/', pretendToBeVisual: true })
const { document, localStorage } = window
Object.assign(globalThis, { window, document, localStorage, IS_REACT_ACT_ENVIRONMENT: true })
window.ResizeObserver = class { observe() {} disconnect() {} }
window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
window.HTMLDialogElement.prototype.close = function () { this.open = false }
const { createRoot } = await import('react-dom/client')

function mountClient(t, initialState) {
  document.body.innerHTML = '<div id="root"></div>'
  const root = createRoot(document.querySelector('#root'))
  const slots = new Map()
  const composerRegs = new Map()
  const labels = {}
  const effects = []
  const actions = []
  const panels = []
  const openedSessions = []
  let seq = 0
  let events
  let currentState = initialState
  const details = {}

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.pathname.endsWith('/state')) return Response.json(currentState)
    if (url.pathname.endsWith('/conversation')) {
      const id = url.searchParams.get('id')
      const conv = details[id] ?? currentState.conversations.find(c => c.id === id)
      return Response.json({ revision: conv.revision, conversation: { configOptions: [], pendingPermissionRequests: [], ...conv } })
    }
    if (url.pathname.endsWith('/action')) {
      const body = JSON.parse(init.body)
      actions.push(body)
      if (body.action === 'create') {
        const createdId = 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        const conv = {
          id: createdId,
          title: body.initialPrompt,
          profileId: body.profileId,
          profileLabel: 'Codex',
          cwd: body.cwd,
          status: 'running',
          live: true,
          hasSession: true,
          pendingPermission: false,
          cancelling: false,
          updatedAt: Date.now(),
          revision: 1,
          createdAt: Date.now(),
          configOptions: [],
          pendingPermissionRequests: [],
        }
        details[createdId] = conv
        currentState = { ...currentState, revision: currentState.revision + 1, conversations: [conv, ...currentState.conversations] }
        return Response.json({ ok: true, id: createdId })
      }
      if (body.action === 'release') {
        currentState = {
          ...currentState,
          revision: currentState.revision + 1,
          conversations: currentState.conversations.map(c => c.id === body.id ? { ...c, released: true, status: 'released' } : c),
        }
        return Response.json({ ok: true })
      }
      return Response.json({ ok: true })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })

  globalThis.EventSource = class extends EventTarget {
    constructor() { super(); events = this }
    close() { this.closed = true }
  }

  const bind = ns => (key, args) => (labels[ns]?.[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(args?.[k] ?? ''))
  const scope = {
    locale: {
      bind,
      getLocale: () => ({ active: 'zh', locales: [{ id: 'zh' }] }),
      register(ns, locales) { labels[ns] = locales.zh; return () => {} },
    },
    slots: {
      inject: (_, install) => install(),
      register(meta, component) {
        if (meta.name === 'conversation.composer') {
          const token = ++seq
          composerRegs.set(token, { select: meta.select, component })
          return () => { composerRegs.delete(token) }
        }
        slots.set(meta.name, { meta, component })
        return () => { slots.delete(meta.name) }
      },
    },
    layout: { selectPanel: id => panels.push(id) },
    get(name) {
      if (name === 'uiWorkspace') return { openSession: id => openedSessions.push(id) }
      if (name === 'sessions') return { list: { getSnapshot: () => ({ byId: {} }) }, async refresh() {} }
      return undefined
    },
    effect: install => effects.push(install()),
    inject([name], callback) {
      if (name === 'layout') callback(scope)
    },
  }

  t.after(async () => {
    await act(async () => root.unmount())
    for (const stop of effects.reverse()) stop()
    localStorage.clear()
    delete globalThis.EventSource
  })

  const renderComposer = sessionId => {
    for (const reg of composerRegs.values()) {
      const matched = reg.select({ sessionId })
      if (matched !== null) return h(reg.component, { matched })
    }
    return null
  }

  const renderHeader = sessionId => {
    const entry = slots.get('conversation.session.header.actions')
    return entry ? h(entry.component, { sessionId }) : null
  }

  const renderWake = source => {
    const entry = slots.get('conversation.chat.user.before')
    if (!entry) return null
    const matched = entry.meta.select({ source })
    return matched !== null ? h(entry.component, { matched }) : null
  }

  const renderHeroLauncher = () => {
    const entry = slots.get('conversation.hero.options')
    return entry ? h(entry.component, {}) : null
  }

  const renderHero = () => {
    const entry = slots.get('main')
    return entry ? h(entry.component, { t: bind('acpSessions'), renderFactorySlot: () => null }) : null
  }

  return {
    root,
    scope,
    slots,
    composerRegs,
    actions,
    panels,
    openedSessions,
    details,
    events: () => events,
    setState: next => { currentState = next },
    renderComposer,
    renderHeader,
    renderWake,
    renderHeroLauncher,
    renderHero,
    pushState: next => act(async () => {
      currentState = next
      events.dispatchEvent(new MessageEvent('state', { data: JSON.stringify(next) }))
    }),
  }
}

test('AcpHeroPage creates a native session and immediately opens main.conversation', async t => {
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [],
    processes: [],
  })

  await act(async () => {
    plugin.apply(f.scope)
    f.root.render(f.renderHero())
  })
  const textarea = document.querySelector('textarea')
  assert.ok(textarea)
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(textarea, 'Start native ACP')
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await act(async () => {
    document.querySelector('.acp-send').click()
  })

  assert.equal(f.actions[0].action, 'create')
  assert.equal(f.actions[0].initialPrompt, 'Start native ACP')
  assert.deepEqual(f.openedSessions, ['session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])
  assert.deepEqual(f.panels, [null])
})

test('attachNativeTakeover dynamically mounts composer overlay, plan dock, wake banner, and unregisters on release', async t => {
  const id = 'session-11111111-1111-4111-8111-111111111111'
  const conv = {
    id,
    title: 'Active ACP',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'idle',
    live: true,
    hasSession: true,
    pendingPermission: false,
    cancelling: false,
    updatedAt: 10,
    revision: 1,
  }
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [conv],
    processes: [],
  })
  f.details[id] = {
    ...conv,
    createdAt: 1,
    configOptions: [],
    pendingPermissionRequests: [],
    plan: {
      updatedAt: 5,
      entries: [{ content: 'Fix date bug', status: 'in_progress' }],
    },
  }

  const rerender = () => f.root.render(h('div', {},
    f.renderHeroLauncher(),
    f.renderHeader(id),
    f.renderWake({ kind: 'user', acpWake: { source: 'ci-bot', summary: 'CI finished' } }),
    f.renderComposer(id),
  ))

  await act(async () => {
    plugin.apply(f.scope)
    rerender()
  })
  await act(async () => {
    f.events().dispatchEvent(new Event('open'))
    rerender()
  })

  assert.ok(document.querySelector('[data-acp-hero-open]'))
  assert.ok(document.querySelector('[data-acp-header-menu]'))
  assert.match(document.querySelector('[data-acp-wake-banner="ci-bot"]').textContent, /CI finished/)
  assert.ok(document.querySelector(`[data-acp-native-composer="${id}"]`))
  assert.ok(document.querySelector('.acp-todo-header'))

  // Clicking release invokes POST /action release and drops the composer overlay.
  await act(async () => {
    document.querySelector('[data-acp-release]').click()
  })
  await act(async () => { rerender() })

  assert.equal(f.actions.at(-1).action, 'release')
  assert.equal(f.composerRegs.size, 0)
  assert.equal(document.querySelector(`[data-acp-native-composer="${id}"]`), null)
  assert.ok(document.querySelector('[data-acp-provenance="codex"]'))
})

test('header menu reports the conversation runtime like the composer dock, not the process row wording', async t => {
  const id = 'session-22222222-2222-4222-8222-222222222222'
  const conv = {
    id,
    title: 'Idle ACP',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'idle',
    live: true,
    hasSession: true,
    pendingPermission: false,
    cancelling: false,
    updatedAt: 10,
    revision: 1,
  }
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [conv],
    processes: [{ id: 'proc-1', conversationId: id, profileId: 'codex', profileLabel: 'Codex', cwd: '/work', startedAt: 1, status: 'idle' }],
  })
  f.details[id] = { ...conv, createdAt: 1, configOptions: [], pendingPermissionRequests: [] }

  const rerender = () => f.root.render(h('div', {}, f.renderHeader(id), f.renderComposer(id)))
  await act(async () => {
    plugin.apply(f.scope)
    rerender()
  })
  await act(async () => {
    f.events().dispatchEvent(new Event('open'))
    rerender()
  })
  await act(async () => { document.querySelector('[data-acp-header-menu]').click() })

  const dock = document.querySelector('[data-acp-runtime]')
  assert.equal(dock.getAttribute('data-acp-runtime'), 'live')
  const runtime = document.querySelector('[data-menu-label]:not([data-menu-label="/work"])')
  assert.equal(runtime.textContent, dock.textContent)
  assert.notEqual(runtime.textContent, '空闲保活')
  assert.ok(document.querySelector('[data-menu-item="disconnect"]'), 'the live process still offers disconnect')
})
