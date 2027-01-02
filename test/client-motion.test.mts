import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { createTestContext, installDomEnvironment } from '@miorin/dsh-plugin-test-kit'
import { act, createElement as h, type ComponentType } from 'react'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'
import { createMockSseStream, toUrl } from './sse-mock.mts'

const { plugin } = await loadClientBundle(new URL('../client.js', import.meta.url).href, createRequire(import.meta.url))
const dom = installDomEnvironment({ fromUrl: import.meta.url, html: '<body></body>', url: 'https://test.invalid/' })
const { document, localStorage } = dom
const { createRoot } = await import('react-dom/client')

const SERVICE = 'firstMessageMotion'
const BLANK = 'session-00000000-0000-4000-8000-000000000000'
const CREATED = 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PROMPT = 'Start native ACP'

interface MotionCall {
  readonly sessionId: string
  readonly card: HTMLElement
  readonly field: HTMLElement
  readonly draftAtFlight: string
}

interface MotionService {
  readonly version: number
  readonly calls?: MotionCall[]
  readonly fly?: (request: Omit<MotionCall, 'draftAtFlight'>) => (() => void) | undefined
}

interface MountHomeOptions {
  readonly motion?: MotionService | null
  readonly failCreate?: boolean
  readonly workspace?: boolean
  readonly createdId?: string
  readonly openResult?: boolean
  readonly openThrows?: boolean
}

interface MountedHome {
  readonly log: string[]
  readonly field: () => HTMLElement | null
  readonly selectAcp: () => Promise<void>
  readonly draft: () => string
  readonly enableMotion: (next: MotionService | null) => void
  readonly disableMotion: () => void
  readonly send: (text?: string) => Promise<void>
}

/** The native Hero + InputBar slots wired to an optional `firstMessageMotion` service. */
async function mountHome(t: TestContext, {
  motion,
  failCreate = false,
  workspace = true,
  createdId = CREATED,
  openResult = true,
  openThrows = false,
}: MountHomeOptions = {}): Promise<MountedHome> {
  document.body.innerHTML = '<div id="root"></div>'
  localStorage.clear()
  const root = createRoot(document.querySelector('#root')!)
  const log: string[] = []
  let draft = ''
  const draftListeners = new Set<() => void>()
  let state = {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [],
    processes: [],
  }

  const inputShell = {
    state: {
      getSnapshot: () => ({ draft, attachmentIds: [] as string[], phase: 'plain' as const }),
      subscribe(listener: () => void) { draftListeners.add(listener); return () => { draftListeners.delete(listener) } },
    },
    setDraft(next: string) {
      draft = next
      for (const listener of [...draftListeners]) listener()
    },
    clear() {
      draft = ''
      for (const listener of [...draftListeners]) listener()
    },
    notify(kind: string, message: string) {
      log.push(`notify:${kind}:${message}`)
    },
  }
  const useInput = (selector: (s: ReturnType<typeof inputShell.state.getSnapshot>) => unknown) => selector(inputShell.state.getSnapshot())
  const useSessions = (selector: (s: { byId: Record<string, { id: string; blank: boolean; cwd: string }> }) => unknown) =>
    selector({ byId: { [BLANK]: { id: BLANK, blank: true, cwd: '/work' } } })
  const useWorkspaces = (selector: (s: { items: { workspaceId: string; path: string; sessionIds: string[] }[] }) => unknown) =>
    selector({ items: [{ workspaceId: 'ws-1', path: '/work', sessionIds: [BLANK] }] })

  t.mock.method(globalThis, 'fetch', async (rawInput: string | URL | Request, init?: RequestInit) => {
    const url = toUrl(rawInput)
    if (url.pathname.endsWith('/events')) {
      const s = createMockSseStream(init)
      queueMicrotask(() => s.emit('state', state))
      return s.response
    }
    if (url.pathname.endsWith('/state')) return Response.json(state)
    const body = JSON.parse(String(init?.body ?? '{}')) as { action: string }
    log.push(`host:${body.action}`)
    if (body.action !== 'create') return Response.json({ ok: true })
    if (failCreate) return Response.json({ ok: false, error: 'create failed' }, { status: 500 })
    state = { ...state, revision: state.revision + 1 }
    return Response.json({ ok: true, id: createdId })
  })

  const services: Record<string, unknown> = {
    sessions: {
      list: { getSnapshot: () => ({ byId: { [BLANK]: { blank: true, cwd: '/work' }, [createdId]: {} } }), subscribe: () => () => {} },
      scope: (id: string) => (id === BLANK ? { sessionId: BLANK } : undefined),
      binding: (id: string) => (id === BLANK ? { ctx: { sessionId: BLANK } } : undefined),
      async refresh() {},
    },
    conversation: {
      input: { for: (ctx?: { sessionId?: string }) => (ctx?.sessionId === BLANK ? inputShell : undefined) },
    },
    ...workspace
      ? {
          uiWorkspace: {
            openSession: (id: string) => {
              log.push(`open:${id}`)
              if (openThrows) throw new Error('open failed')
              return openResult
            },
          },
        }
      : {},
  }
  const scope = createTestContext({
    activeLocale: 'en',
    services: {
      ...services,
      layout: { selectPanel: (id: unknown) => log.push(`panel:${String(id)}`) },
      serial: async () => undefined,
    },
  })
  let requestedMotion = false
  const origInject = scope.inject
  scope.inject = ((deps, callback) => origInject(deps, child => {
    const origChildInject = child.inject
    child.inject = ((childDeps: unknown, childCallback: unknown) => {
      if (Array.isArray(childDeps) && childDeps.includes(SERVICE)) requestedMotion = true
      return origChildInject(childDeps as never, childCallback as never)
    }) as typeof child.inject
    return callback(child)
  })) as typeof scope.inject
  const enableMotion = (next: MotionService | null) => {
    scope.setService(SERVICE, next)
  }
  const disableMotion = () => {
    scope.removeService(SERVICE)
  }

  await act(async () => { plugin.apply(scope) })
  assert.equal(requestedMotion, true, 'the service is requested as optional')
  if (motion !== undefined) enableMotion(motion)

  const render = () => act(async () => {
    const Frame = scope.slots.get('conversation.hero.frame')!.component as ComponentType<Record<string, unknown>>
    const Seat = scope.slots.get('conversation.hero.agentPreset')?.component as ComponentType<Record<string, unknown>> | undefined
    const Left = scope.slots.get('conversation.input.left')?.component as ComponentType<Record<string, unknown>> | undefined
    const Right = scope.slots.get('conversation.input.right')?.component as ComponentType<Record<string, unknown>> | undefined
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
  // Allow SSE microtask to deliver initial state and portal mount to settle.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  await render()
  const selectAcp = async () => {
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-acp-hero-seat]')!.click() })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-acp-hero-menu] [role="menuitem"]')!.click() })
  }
  await selectAcp()

  t.after(async () => {
    await act(async () => { root.unmount() })
    scope.disposeSync()
    localStorage.clear()
  })
  const field = () => document.querySelector<HTMLElement>('[data-composer-input][contenteditable="true"]')
  return {
    log,
    field,
    selectAcp,
    draft: () => draft,
    enableMotion,
    disableMotion,
    async send(text = PROMPT) {
      log.length = 0
      await act(async () => { inputShell.setDraft(text) })
      await render()
      const btn = document.querySelector<HTMLButtonElement>('[data-acp-primary]')
      assert.ok(btn, 'expected portaled [data-acp-primary] send button')
      await act(async () => { btn.click() })
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
    },
  }
}

const OPENED = ['host:create', `open:${CREATED}`, 'panel:null']

function recorder(log: () => string[], getDraft: () => string): MotionService & { calls: MotionCall[] } {
  const calls: MotionCall[] = []
  return {
    version: 1,
    calls,
    fly(request) {
      calls.push({ ...request, draftAtFlight: getDraft() })
      log().push('motion:fly')
      return () => { log().push('motion:cancel') }
    },
  }
}

test('without the motion plugin the native Hero creates and opens the session', async t => {
  const home = await mountHome(t)
  await home.send()
  assert.deepEqual(home.log, OPENED)
  assert.equal(home.draft(), '')
})

test('with the motion plugin the accepted native card flies once before draft clear and openNativeSession', async t => {
  let home!: MountedHome
  const motion = recorder(() => home.log, () => home.draft())
  home = await mountHome(t, { motion })
  await home.send()
  assert.deepEqual(home.log, ['host:create', 'motion:fly', `open:${CREATED}`, 'panel:null'])
  assert.equal(motion.calls.length, 1)
  const [call] = motion.calls
  assert.ok(call)
  assert.equal(call.sessionId, CREATED)
  assert.equal(call.draftAtFlight, PROMPT, 'the draft is still present when flight begins')
  assert.ok(call.field.matches('[data-composer-input][contenteditable="true"]'))
  assert.ok(call.card.matches('[data-composer-card]') && call.card.contains(call.field))
  assert.equal(home.draft(), '')
})

test('a broken or incompatible motion service leaves the native Hero flow unchanged', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const never = (): (() => void) => { throw new Error('must not run') }
  const candidates: { motion: MotionService | null; warnings: number }[] = [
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
  let home!: MountedHome
  const motion = recorder(() => home.log, () => home.draft())
  home = await mountHome(t, { motion, failCreate: true })
  await home.send()
  assert.equal(home.log[0], 'host:create')
  assert.equal(home.log.includes('motion:fly'), false)
  assert.equal(home.log.some(entry => entry.startsWith('notify:error:')), true)
  assert.equal(home.draft(), PROMPT)
})

test('when createdId !== blankSessionId, absent uiWorkspace or open failure cancels the flight', async t => {
  const cases: readonly [string, MountHomeOptions, string[]][] = [
    ['missing uiWorkspace', { workspace: false }, ['host:create', 'motion:fly', 'motion:cancel']],
    ['openSession throws', { openThrows: true }, ['host:create', 'motion:fly', `open:${CREATED}`, 'motion:cancel']],
  ]
  for (const [label, opts, expected] of cases) {
    await t.test(label, async inner => {
      let home!: MountedHome
      const motion = recorder(() => home.log, () => home.draft())
      home = await mountHome(inner, { motion, ...opts })
      await home.send()
      assert.deepEqual(home.log, expected)
      assert.equal(home.draft(), '')
    })
  }
})

test('turning the motion plugin off honors explicit disablement and re-abling resumes flight', async t => {
  let home!: MountedHome
  const motion = recorder(() => home.log, () => home.draft())
  home = await mountHome(t, { motion })
  home.disableMotion()
  await home.send()
  assert.deepEqual(home.log, OPENED)
  assert.equal(motion.calls.length, 0)

  home.enableMotion(motion)
  await home.selectAcp()
  await home.send()
  assert.equal(motion.calls.length, 1)
  assert.deepEqual(home.log, ['host:create', 'motion:fly', `open:${CREATED}`, 'panel:null'])
})
