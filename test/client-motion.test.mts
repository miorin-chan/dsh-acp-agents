import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement as h } from 'react'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'

const { plugin } = await loadClientBundle(new URL('../client.js', import.meta.url).href, createRequire(import.meta.url))
const { window } = new JSDOM('<body></body>', { url: 'https://test.invalid/', pretendToBeVisual: true })
const { document, localStorage } = window
Object.assign(globalThis, {
  window, document, localStorage,
  Element: window.Element, HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
})
window.ResizeObserver = class { observe() {} disconnect() {} }
const { createRoot } = await import('react-dom/client')

const SERVICE = 'firstMessageMotion'
const BLANK = 'session-00000000-0000-4000-8000-000000000000'
const CREATED = 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PROMPT = 'Start native ACP'

/** The native Hero + InputBar slots wired to an optional `firstMessageMotion` service. */
async function mountHome(t, {
  motion,
  failCreate = false,
  workspace = true,
  createdId = CREATED,
  openResult = true,
  openThrows = false,
} = {}) {
  document.body.innerHTML = '<div id="root"></div>'
  localStorage.clear()
  localStorage.setItem('dsh-acp-agents.hero.mode', 'acp')
  localStorage.setItem('dsh-acp-agents.session.last-profile', 'codex')
  const root = createRoot(document.querySelector('#root'))
  const slots = new Map()
  const effects = []
  const log = []
  let draft = ''
  const draftListeners = new Set()
  let service = motion
  let motionScope
  let state = {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [],
    processes: [],
  }

  const inputShell = {
    state: {
      getSnapshot: () => ({ draft, attachmentIds: [], phase: 'plain' }),
      subscribe(listener) { draftListeners.add(listener); return () => { draftListeners.delete(listener) } },
    },
    setDraft(next) {
      draft = next
      for (const listener of [...draftListeners]) listener()
    },
    clear() {
      draft = ''
      for (const listener of [...draftListeners]) listener()
    },
    notify(kind, message) {
      log.push(`notify:${kind}:${message}`)
    },
  }
  const useInput = selector => selector(inputShell.state.getSnapshot())
  const useSessions = selector => selector({ byId: { [BLANK]: { id: BLANK, blank: true, cwd: '/work' } } })
  const useWorkspaces = selector => selector({ items: [{ workspaceId: 'ws-1', path: '/work', sessionIds: [BLANK] }] })

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.pathname.endsWith('/state')) return Response.json(state)
    const body = JSON.parse(init.body)
    log.push(`host:${body.action}`)
    if (body.action !== 'create') return Response.json({ ok: true })
    if (failCreate) return Response.json({ ok: false, error: 'create failed' }, { status: 500 })
    state = { ...state, revision: state.revision + 1 }
    return Response.json({ ok: true, id: createdId })
  })
  globalThis.EventSource = class extends EventTarget {
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new MessageEvent('state', { data: JSON.stringify(state) }))) }
    close() {}
  }

  const services = {
    sessions: {
      list: { getSnapshot: () => ({ byId: { [BLANK]: { blank: true, cwd: '/work' }, [createdId]: {} } }), subscribe: () => () => {} },
      scope: id => (id === BLANK ? { sessionId: BLANK } : undefined),
      binding: id => (id === BLANK ? { ctx: { sessionId: BLANK } } : undefined),
      async refresh() {},
    },
    conversation: {
      input: { for: ctx => (ctx?.sessionId === BLANK ? inputShell : undefined) },
    },
    ...workspace
      ? {
          uiWorkspace: {
            openSession: id => {
              log.push(`open:${id}`)
              if (openThrows) throw new Error('open failed')
              return openResult
            },
          },
        }
      : {},
  }
  const scope = {
    locale: {
      bind: () => key => key,
      getLocale: () => ({ active: 'en', locales: [{ id: 'en' }] }),
      register: () => () => {},
    },
    slots: {
      inject: (_name, install) => install(),
      register(meta, component) {
        slots.set(meta.name, component)
        return () => { slots.delete(meta.name) }
      },
    },
    layout: { selectPanel: id => log.push(`panel:${id}`) },
    serial: async () => undefined,
    get: name => name === SERVICE ? service : services[name],
    effect: install => { effects.push(install()) },
    inject([name], callback) {
      if (name === 'layout') callback(scope)
      if (name === SERVICE) motionScope = callback
    },
  }
  const motionEffects = []
  const enableMotion = next => {
    service = next
    motionScope({ ...scope, effect: install => { motionEffects.push(install()) } })
  }
  const disableMotion = () => {
    service = undefined
    for (const stop of motionEffects.splice(0)) stop()
  }

  await act(async () => { plugin.apply(scope) })
  assert.equal(typeof motionScope, 'function', 'the service is requested as optional')
  if (motion !== undefined) enableMotion(motion)

  const render = () => act(async () => {
    const Frame = slots.get('conversation.hero.frame')
    const Seat = slots.get('conversation.hero.agentPreset')
    const Left = slots.get('conversation.input.left')
    const Right = slots.get('conversation.input.right')
    const sharedProps = { sessionId: BLANK, useSessions, useWorkspaces, useInput }
    root.render(
      h(Frame, {},
        h('div', { className: 'hero-shell' },
          Seat ? h(Seat, sharedProps) : null,
          h('div', { 'data-composer-card': '' },
            h('div', { 'data-composer-input': '', contentEditable: true, suppressContentEditableWarning: true }, draft),
            h('div', { 'data-slot': 'conversation.input.left' }, Left ? h(Left, sharedProps) : null),
            h('div', { className: 'trailing' },
              h('div', { className: 'trailing-wrap' },
                h('div', { 'data-slot': 'conversation.input.right' }, Right ? h(Right, sharedProps) : null),
              ),
            ),
          ),
        ),
      ),
    )
  })
  await render()
  // Allow EventSource microtask to deliver initial state and portal mount to settle.
  await act(async () => { await Promise.resolve() })
  await render()

  t.after(async () => {
    await act(async () => { root.unmount() })
    disableMotion()
    for (const stop of effects.reverse()) stop()
    localStorage.clear()
    delete globalThis.EventSource
  })
  const field = () => document.querySelector('[data-composer-input][contenteditable="true"]')
  return {
    log,
    field,
    draft: () => draft,
    enableMotion,
    disableMotion,
    async send(text = PROMPT) {
      log.length = 0
      await act(async () => { inputShell.setDraft(text) })
      await render()
      const btn = document.querySelector('[data-acp-primary]')
      assert.ok(btn, 'expected portaled [data-acp-primary] send button')
      await act(async () => { btn.click() })
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
    },
  }
}

const OPENED = ['host:create', `open:${CREATED}`, 'panel:null']

function recorder(log, getDraft) {
  const motion = {
    version: 1,
    calls: [],
    fly(request) {
      motion.calls.push({ ...request, draftAtFlight: getDraft() })
      log().push('motion:fly')
      return () => { log().push('motion:cancel') }
    },
  }
  return motion
}

test('without the motion plugin the native Hero creates and opens the session', async t => {
  const home = await mountHome(t)
  await home.send()
  assert.deepEqual(home.log, OPENED)
  assert.equal(home.draft(), '')
})

test('with the motion plugin the accepted native card flies once before draft clear and openNativeSession', async t => {
  let home
  const motion = recorder(() => home.log, () => home.draft())
  home = await mountHome(t, { motion })
  await home.send()
  assert.deepEqual(home.log, ['host:create', 'motion:fly', `open:${CREATED}`, 'panel:null'])
  assert.equal(motion.calls.length, 1)
  const [call] = motion.calls
  assert.equal(call.sessionId, CREATED)
  assert.equal(call.draftAtFlight, PROMPT, 'the draft is still present when flight begins')
  assert.ok(call.field.matches('[data-composer-input][contenteditable="true"]'))
  assert.ok(call.card.matches('[data-composer-card]') && call.card.contains(call.field))
  assert.equal(home.draft(), '')
})

test('a broken or incompatible motion service leaves the native Hero flow unchanged', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const never = () => { throw new Error('must not run') }
  const candidates = [
    { motion: { version: 2, fly: never }, warnings: 0 },
    { motion: { version: 1 }, warnings: 0 },
    { motion: null, warnings: 0 },
    { motion: { version: 1, fly: () => undefined }, warnings: 0 },
    { motion: { version: 1, fly: never }, warnings: 1 },
  ]
  for (const { motion, warnings } of candidates) {
    warn.mock.resetCalls()
    await t.test(JSON.stringify(motion), async inner => {
      const home = await mountHome(inner, { motion })
      await home.send()
      assert.deepEqual(home.log, OPENED)
      assert.equal(home.draft(), '')
    })
    assert.equal(warn.mock.callCount(), warnings)
  }
})

test('a rejected create keeps the draft, surfaces a Hero error notice, and never flies', async t => {
  let home
  const motion = recorder(() => home.log, () => home.draft())
  home = await mountHome(t, { motion, failCreate: true })
  await home.send()
  assert.equal(home.log[0], 'host:create')
  assert.equal(home.log.includes('motion:fly'), false)
  assert.equal(home.log.some(entry => entry.startsWith('notify:error:')), true)
  assert.equal(home.draft(), PROMPT)
})

test('when createdId !== blankSessionId, absent uiWorkspace or open failure cancels the flight', async t => {
  for (const [label, opts, expected] of [
    ['missing uiWorkspace', { workspace: false }, ['host:create', 'motion:fly', 'motion:cancel']],
    ['openSession throws', { openThrows: true }, ['host:create', 'motion:fly', `open:${CREATED}`, 'motion:cancel']],
  ]) {
    await t.test(label, async inner => {
      let home
      const motion = recorder(() => home.log, () => home.draft())
      home = await mountHome(inner, { motion, ...opts })
      await home.send()
      assert.deepEqual(home.log, expected)
      assert.equal(home.draft(), '')
    })
  }
})

test('turning the motion plugin off honors explicit disablement and re-enabling resumes flight', async t => {
  let home
  const motion = recorder(() => home.log, () => home.draft())
  home = await mountHome(t, { motion })
  home.disableMotion()
  await home.send()
  assert.deepEqual(home.log, OPENED)
  assert.equal(motion.calls.length, 0)

  home.enableMotion(motion)
  await home.send()
  assert.equal(motion.calls.length, 1)
  assert.deepEqual(home.log, ['host:create', 'motion:fly', `open:${CREATED}`, 'panel:null'])
})
