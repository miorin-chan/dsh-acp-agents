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
const { createRoot } = await import('react-dom/client')

const SERVICE = 'firstMessageMotion'
const CREATED = 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PROMPT = 'Start native ACP'

/** The ACP home with a Host that accepts messages and an optional motion service that can come and go. */
async function mountHome(t, { motion, failCreate = false, workspace = true } = {}) {
  document.body.innerHTML = '<div id="root"></div>'
  const root = createRoot(document.querySelector('#root'))
  const slots = new Map()
  const effects = []
  const log = []
  let service = motion
  let motionScope
  let state = {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }], conversations: [], processes: [],
  }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.pathname.endsWith('/state')) return Response.json(state)
    const body = JSON.parse(init.body)
    log.push(`host:${body.action}`)
    if (body.action !== 'create') return Response.json({ ok: true })
    if (failCreate) return Response.json({ ok: false, error: 'create failed' }, { status: 500 })
    state = { ...state, revision: state.revision + 1 }
    return Response.json({ ok: true, id: CREATED })
  })
  globalThis.EventSource = class extends EventTarget { close() {} }

  const services = {
    sessions: {
      list: { getSnapshot: () => ({ byId: { [CREATED]: {} } }), subscribe: () => () => {} },
      scope: () => undefined, binding: () => undefined, async refresh() {},
    },
    ...workspace ? { uiWorkspace: { openSession: id => log.push(`open:${id}`) } } : {},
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
  /** Cordis runs an optional-service callback when the service appears and disposes its scope when it leaves. */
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
  const render = () => act(async () => { root.render(h(slots.get('main'), { t: key => key })) })
  await render()
  t.after(async () => {
    await act(async () => { root.unmount() })
    disableMotion()
    for (const stop of effects.reverse()) stop()
    localStorage.clear()
    delete globalThis.EventSource
  })
  const field = () => document.querySelector('textarea')
  return {
    log, field, enableMotion, disableMotion,
    async send(text = PROMPT) {
      log.length = 0
      await act(async () => {
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field(), text)
        field().dispatchEvent(new window.Event('input', { bubbles: true }))
      })
      await act(async () => { document.querySelector('.acp-send').click() })
    },
  }
}

const OPENED = ['host:create', `open:${CREATED}`, 'panel:null']

function recorder(log) {
  const motion = {
    version: 1,
    calls: [],
    fly(request) {
      motion.calls.push({ ...request, text: request.field.value })
      log().push('motion:fly')
      return () => { log().push('motion:cancel') }
    },
  }
  return motion
}

test('without the motion plugin the home creates and opens the session', async t => {
  const home = await mountHome(t)
  await home.send()
  assert.deepEqual(home.log, OPENED)
  assert.equal(home.field().value, '')
})

test('with the motion plugin the accepted card flies once, before the draft clears and the session opens', async t => {
  let home
  const motion = recorder(() => home.log)
  home = await mountHome(t, { motion })
  await home.send()
  assert.deepEqual(home.log, ['host:create', 'motion:fly', `open:${CREATED}`, 'panel:null'])
  assert.equal(motion.calls.length, 1)
  const [call] = motion.calls
  assert.equal(call.sessionId, CREATED)
  assert.equal(call.text, PROMPT, 'the field still holds the message')
  assert.ok(call.card.matches('[data-composer-card]') && call.card.contains(call.field))
  assert.equal(home.field().value, '')
})

test('a motion service that is broken or speaks another version leaves the flow unchanged', async t => {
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
      assert.equal(home.field().value, '')
    })
    assert.equal(warn.mock.callCount(), warnings)
  }
})

test('a rejected message keeps the draft and never flies', async t => {
  let home
  const motion = recorder(() => home.log)
  home = await mountHome(t, { motion, failCreate: true })
  await home.send()
  assert.deepEqual(home.log, ['host:create'])
  assert.equal(home.field().value, PROMPT)
})

test('a session that cannot open cancels the flight', async t => {
  let home
  const motion = recorder(() => home.log)
  home = await mountHome(t, { motion, workspace: false })
  await home.send()
  assert.deepEqual(home.log, ['host:create', 'motion:fly', 'motion:cancel'])
})

test('turning the motion plugin off and on takes effect for the next message', async t => {
  let home
  const motion = recorder(() => home.log)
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
