import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { createTestContext, installDomEnvironment } from '@miorin/dsh-plugin-test-kit'
import { act } from 'react'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'
import { createMockSseStream, toUrl } from './sse-mock.mts'

const { plugin } = await loadClientBundle(
  new URL('../client.js', import.meta.url).href,
  createRequire(import.meta.url),
)

const dom = installDomEnvironment({ fromUrl: import.meta.url, html: '<body></body>', url: 'https://test.invalid/' })
const { window, document, localStorage } = dom

function mountClient(t: TestContext, {
  locale = 'zh', stateStatus = 200,
  withoutShortcuts = false,
  conversations = [], stopSequenceMs = 500,
}: {
  locale?: string
  stateStatus?: number
  withoutShortcuts?: boolean
  conversations?: Record<string, unknown>[]
  stopSequenceMs?: number
} = {}) {
  document.documentElement.removeAttribute('data-platform')
  document.documentElement.removeAttribute('data-windows-titlebar')
  document.body.innerHTML = '<div id="root"></div>'
  const panels: unknown[] = []
  const actions: Record<string, unknown>[] = []
  const registered: { id: string }[] = []
  const disposed: string[] = []
  let events: ReturnType<typeof createMockSseStream> | undefined
  let currentState = {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations,
    processes: [],
  }

  t.mock.method(globalThis, 'fetch', async (rawInput: string | URL | Request, init?: RequestInit) => {
    const url = toUrl(rawInput)
    if (url.pathname.endsWith('/events')) {
      events = createMockSseStream(init)
      return events.response
    }
    if (url.pathname.endsWith('/state')) {
      return stateStatus !== 200
        ? Response.json({ ok: false, error: 'disabled' }, { status: stateStatus })
        : Response.json(currentState)
    }
    if (url.pathname.endsWith('/action')) {
      actions.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return Response.json({ ok: true })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })

  let currentStopMs = stopSequenceMs
  const shortcuts = withoutShortcuts ? undefined : {
    catalog: {
      getSnapshot: () => [],
      subscribe: () => () => {},
    },
    get stopSequenceMs() { return currentStopMs },
    register(command: { id: string }) {
      registered.push(command)
      return () => { disposed.push(command.id) }
    },
  }

  const scope = createTestContext({
    activeLocale: locale,
    services: {
      layout: { selectPanel: (id: unknown) => panels.push(id) },
      ...(shortcuts !== undefined ? { shortcuts } : {}),
    },
  })

  const disposeAll = () => { scope.disposeSync() }
  t.after(async () => {
    disposeAll()
    localStorage.clear()
    document.documentElement.removeAttribute('data-platform')
    document.documentElement.removeAttribute('data-windows-titlebar')
  })

  return {
    scope, slots: scope.slots, panels, actions, registered, disposed, disposeAll,
    events: () => ({
      dispatchEvent: async (ev: { type: string; data?: unknown }) => {
        if (ev?.type === 'open') {
          await new Promise(resolve => setTimeout(resolve, 0))
          return
        }
        events?.emit(ev.type, ev.data)
        await new Promise(resolve => setTimeout(resolve, 0))
      },
    }),
    setStopSequenceMs: (next: number) => { currentStopMs = next },
    pushState: (next: typeof currentState) => act(async () => {
      currentState = next
      events?.emit('state', next)
      await new Promise(resolve => setTimeout(resolve, 0))
    }),
    hasSlotName: (name: string) => scope.slots.has(name),
    slotIdsFor: (name: string) => scope.slots.entriesOfSlot(name).map(entry => entry.options.id ?? entry.options.key),
  }
}

test('does not register retired acp.session.new shortcut, acp-sessions panel, or collapsed new-session buttons', async t => {
  const f = mountClient(t, { locale: 'zh' })
  await act(async () => { plugin.apply(f.scope) })

  assert.deepEqual(f.registered, [], 'acp.session.new must not be registered')
  assert.equal(f.hasSlotName('main'), false, 'dedicated main launcher panel is retired')
  assert.equal(f.hasSlotName('sidebar.panellist'), false, 'sidebar.panellist entry is retired')
  assert.equal(f.hasSlotName('sidebar.session.action'), false, 'rail new button is retired')
  assert.deepEqual(f.slotIdsFor('shell.overlay'), ['acp-session-dialogs'])
  assert.ok(f.hasSlotName('conversation.input.left'))
  assert.ok(f.hasSlotName('conversation.input.right'))
  assert.ok(f.hasSlotName('conversation.hero.frame'))
  assert.ok(f.hasSlotName('conversation.input.dock'))
  assert.ok(f.hasSlotName('conversation.composer.dock'))
  assert.equal(f.hasSlotName('conversation.composer'), false, 'no permanent conversation.composer replacement')

  f.disposeAll()
  assert.deepEqual(f.disposed, [])
})

test('degrades cleanly without shortcuts service while preserving stop shortcut cleanup and dialog overlay', async t => {
  const noShortcuts = mountClient(t, { withoutShortcuts: true })
  await act(async () => { plugin.apply(noShortcuts.scope) })
  assert.equal(noShortcuts.registered.length, 0)
  assert.deepEqual(noShortcuts.slotIdsFor('shell.overlay'), ['acp-session-dialogs'])
  assert.ok(noShortcuts.hasSlotName('conversation.input.left'))
})

test('Esc Esc intercepts running ACP sessions before window shortcuts, supports force stop, and passes native/idle/modal cases through', async t => {
  const acpId = 'session-11111111-1111-4111-8111-111111111111'
  const nativeId = 'session-22222222-2222-4222-8222-222222222222'
  const baseConv = {
    id: acpId, title: 'Running ACP', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'running', live: true, hasSession: true, pendingPermission: false, cancelling: false, updatedAt: 1, revision: 1,
  }
  const f = mountClient(t, { locale: 'en', conversations: [baseConv], stopSequenceMs: 250 })

  const windowEscapes: { defaultPrevented: boolean }[] = []
  const onWindowKeyDown = (event: KeyboardEvent) => {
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
        <div id="acp-input" data-composer-input="" contenteditable="true"></div>
        <div class="xterm"><div id="acp-term" tabindex="0"></div></div>
      </div>
    </div>
    <div data-conversation-session="${nativeId}" data-conversation-region="chat">
      <div data-conversation-region="composer"><div id="native-input" data-composer-input="" contenteditable="true"></div></div>
    </div>
  `
  const pressEsc = (el: Element, init: KeyboardEventInit = {}) => {
    const ev = new window.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true, ...init })
    el.dispatchEvent(ev)
    return ev
  }

  const acpInput = document.querySelector('#acp-input')!
  const acpChat = document.querySelector('#acp-chat')!
  const acpTerm = document.querySelector('#acp-term')!
  const nativeInput = document.querySelector('#native-input')!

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
