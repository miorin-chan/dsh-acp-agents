import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { createTestContext, installDomEnvironment } from '@miorin/dsh-plugin-test-kit'
import { act, createElement as h } from 'react'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'
import type * as SessionStore from '../src/client/session-store.ts'
import { createMockSseStream, toUrl } from './sse-mock.mts'

const { plugin } = await loadClientBundle(new URL('../client.js', import.meta.url).href, createRequire(import.meta.url))
const dom = installDomEnvironment({ fromUrl: import.meta.url, html: '<body></body>', url: 'https://test.invalid/' })
const { window, document, localStorage } = dom
window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
window.HTMLDialogElement.prototype.close = function () { this.open = false }
globalThis.FileReader = window.FileReader
const { createRoot } = await import('react-dom/client')

const HERO_BLANK_ID = 'session-00000000-0000-4000-8000-000000000000'
const CREATED_ID = 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function deferred<T = any>() {
  let resolve!: (value?: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res as (value?: T | PromiseLike<T>) => void
    reject = rej
  })
  return { promise, resolve, reject }
}

function q<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T {
  const el = root.querySelector<T>(selector)
  assert.ok(el, `missing element: ${selector}`)
  return el
}

function qa<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T[] {
  return [...root.querySelectorAll<T>(selector)]
}

function setFieldValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof window.HTMLTextAreaElement
    ? window.HTMLTextAreaElement.prototype
    : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  assert.ok(setter, 'missing value setter')
  setter.call(el, value)
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
}

function findByAttr(attr: string, value: string): HTMLElement {
  const el = qa(`[${attr}]`).find(node => node.getAttribute(attr) === value)
  assert.ok(el, `missing element with ${attr}=${value}`)
  return el
}

function qClosest<T extends HTMLElement = HTMLElement>(selector: string, tag: string): T {
  const el = q(selector).closest<T>(tag)
  assert.ok(el, `missing ${tag} ancestor for ${selector}`)
  return el
}

function textOf(selector: string, root: ParentNode = document): string {
  return q(selector, root).textContent ?? ''
}

function requireAttr(el: Element, name: string): string {
  const val = el.getAttribute(name)
  assert.notEqual(val, null, `missing attribute ${name}`)
  return val!
}

interface MountClientOpts {
  byId?: Record<string, any>
  workspaces?: any[]
  listPhase?: string
  sessionProjections?: Map<string, any>
  onRefresh?: (ctx: { setById: (next: Record<string, any>) => void }) => Promise<void> | void
  onAction?: (body: any) => Promise<Response | undefined> | Response | undefined
  createResponseId?: string
  locale?: string
  remote?: any
  conversation?: Record<string, any>
  hub?: any
  useSessionRetainInfo?: any
  renderFactorySlot?: any
}

function mountClient(t: TestContext, initialState: any, opts: MountClientOpts = {}) {
  document.body.innerHTML = '<div id="root"></div>'
  const root = createRoot(document.querySelector('#root')!)
  const contextMenuRegs = new Map<string, any>()
  const openedMenus: any[] = []
  const actions: any[] = []
  const panels: any[] = []
  const openedSessions: any[] = []
  const startedSessions: any[] = []
  const statusCalls: any[] = []
  const sessionListListeners = new Set<() => void>()
  const publishedInteractions = new Map<string, any>()
  const sessionInputs = new Map<string, any>()
  const nativeDraftWrites: any[] = []
  const blockMap = new Map<string, any>()
  let failNextAction: string | undefined = undefined
  let failNextMessage: string | undefined = undefined
  let sessionById: Record<string, any> = { ...(opts.byId ?? {}) }
  let workspaceItems: any[] = opts.workspaces ?? [{ workspaceId: 'ws-1', path: '/work', sessionIds: [HERO_BLANK_ID] }]
  let sessionListPhase: string | undefined = opts.listPhase
  let nativeRefreshCalls = 0
  let events: ReturnType<typeof createMockSseStream> | undefined
  let currentState: any = initialState
  const details: Record<string, any> = {}

  const emitSessionsList = () => {
    for (const listener of [...sessionListListeners]) listener()
  }
  const sessionsService = {
    list: {
      getSnapshot: () => ({ ...sessionListPhase === undefined ? {} : { phase: sessionListPhase }, byId: sessionById }),
      subscribe(listener: () => void) {
        sessionListListeners.add(listener)
        return () => { sessionListListeners.delete(listener) }
      },
    },
    handleSessionStatus(sessionId: string, running: boolean) {
      statusCalls.push({ sessionId, running })
      const row = sessionById[sessionId]
      if (!row || row.running === running) return
      sessionById = { ...sessionById, [sessionId]: { ...row, running } }
      emitSessionsList()
    },
    scope(sessionId: string) {
      return sessionInputs.has(sessionId) ? { sessionId } : undefined
    },
    scopeOf: (ctx: any) => ctx.sessionId,
    binding(sessionId: string) {
      if (!sessionInputs.has(sessionId)) return undefined
      const projections = opts.sessionProjections?.get(sessionId)
      return projections === undefined ? { ctx: { sessionId } } : { ctx: { sessionId }, session: { projections } }
    },
    async refresh() {
      nativeRefreshCalls += 1
      if (opts.onRefresh) {
        await opts.onRefresh({
          setById: next => {
            sessionById = { ...next }
            emitSessionsList()
          },
        })
      }
    },
  }
  let attachments: any[] = []
  const ensureSessionInput = (sessionId: string, initialDraft = '') => {
    let record: any = sessionInputs.get(sessionId)
    if (record) return record
    let draft = initialDraft
    let phase = 'plain'
    const listeners = new Set<() => void>()
    const notify = () => { for (const listener of [...listeners]) listener() }
    record = {
      getDraft: () => draft,
      setDraft(next: string) {
        nativeDraftWrites.push({ sessionId, text: next })
        if (draft === next) return
        draft = next
        notify()
      },
      setPhase(next: string) {
        if (phase === next) return
        phase = next
        notify()
      },
      clear() {
        nativeDraftWrites.push({ sessionId, text: '' })
        if (draft === '') return
        draft = ''
        notify()
      },
      removeAttachment(id: string) {
        attachments = attachments.filter(item => item.id !== id)
        notify()
      },
      notify(kind: string, text: string) {
        record.lastNotice = { kind, text }
      },
      useInput(selector: (s: any) => any) {
        return selector({ draft, attachmentIds: attachments.map(({ id }) => id), phase })
      },
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      state: {
        getSnapshot: () => ({ draft, attachmentIds: attachments.map(({ id }) => id), phase }),
        subscribe(listener: () => void) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
    }
    sessionInputs.set(sessionId, record)
    return record
  }

  t.mock.method(globalThis, 'fetch', async (rawInput: any, init?: RequestInit) => {
    const url = toUrl(rawInput)
    if (url.pathname.endsWith('/events')) {
      events = createMockSseStream(init)
      return events.response
    }
    if (url.pathname.endsWith('/state')) return Response.json(currentState)
    if (url.pathname.endsWith('/conversation')) {
      const id = url.searchParams.get('id')!
      const conv = details[id] ?? currentState.conversations.find((c: any) => c.id === id)
      return Response.json({ revision: conv.revision, conversation: { configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [], ...conv } })
    }
    if (url.pathname.endsWith('/action')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      actions.push(body)
      if (opts.onAction) {
        const res = await opts.onAction(body)
        if (res !== undefined) return res
      }
      if (failNextAction !== undefined && body.action === failNextAction) {
        const message = failNextMessage
        failNextAction = undefined
        failNextMessage = undefined
        return Response.json(
          message === undefined ? { ok: false, error: 'send failed' } : { ok: false, error: { code: 'session', message } },
          { status: message === undefined ? 500 : 409 },
        )
      }
      if (body.action === 'create') {
        const createdId = opts.createResponseId ?? CREATED_ID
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
          pendingQuestion: false,
          cancelling: false,
          updatedAt: Date.now(),
          revision: 1,
          createdAt: Date.now(),
          configOptions: [],
          pendingPermissionRequests: [],
          pendingQuestionRequests: [],
        }
        details[createdId] = conv
        currentState = { ...currentState, revision: currentState.revision + 1, conversations: [conv, ...currentState.conversations] }
        return Response.json({ ok: true, id: createdId })
      }
      if (body.action === 'enqueue' || body.action === 'queue_remove' || body.action === 'queue_edit') {
        const previous = currentState.conversations.find((c: any) => c.id === body.id)
        const existing: any[] = details[body.id]?.queuedPrompts ?? []
        const queuedPrompts = body.action === 'enqueue'
          ? [...existing, { id: body.itemId, version: 0, text: body.text, attachmentNames: body.attachments?.map((a: any) => a.name) ?? [], state: 'pending' }]
          : body.action === 'queue_edit'
            ? existing.map((row: any) => row.id === body.itemId ? { ...row, text: body.text, version: row.version + 1 } : row)
            : existing.filter((row: any) => row.id !== body.itemId)
        const queue = queuedPrompts.length ? { count: queuedPrompts.length, revision: crypto.randomUUID() } : undefined
        const summary = { ...previous, revision: previous.revision + 1, queue }
        const conversation = { configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [], ...details[body.id], ...summary, queuedPrompts }
        details[body.id] = conversation
        currentState = {
          ...currentState, revision: currentState.revision + 1,
          conversations: currentState.conversations.map((c: any) => c.id === body.id ? summary : c),
        }
        events?.emit('state', currentState)
        events?.emit('conversation', { revision: conversation.revision, conversation })
        return Response.json({ ok: true })
      }
      if (body.action === 'release') {
        currentState = {
          ...currentState,
          revision: currentState.revision + 1,
          conversations: currentState.conversations.map((c: any) => c.id === body.id ? { ...c, released: true, status: 'released' } : c),
        }
        return Response.json({ ok: true })
      }
      return Response.json({ ok: true })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })

  const contextMenusService = {
    register(contribution: any) {
      const key = `${contribution.target}/${contribution.id}`
      assert.equal(contextMenuRegs.has(key), false, `duplicate menu contribution ${key}`)
      contextMenuRegs.set(key, contribution)
      return () => { contextMenuRegs.delete(key) }
    },
    open(target: any, point: any) {
      openedMenus.push({ target, point })
    },
    close() {},
  }

  const localeId = opts.locale ?? 'zh'
  const remoteService = opts.remote ?? {
    agentPresets: {
      list: async () => ({ ok: true, value: { presets: [{ id: 'standard', isDefault: true }, { id: 'chat' }] } }),
      composed: async () => ({ ok: true, value: 'standard' }),
      select: async (_id: any, presetId: any) => ({ ok: true, value: presetId }),
    },
  }
  const scope = createTestContext({
    activeLocale: localeId,
    services: {
      layout: { selectPanel: (id: any) => panels.push(id) },
      contextMenus: contextMenusService,
      workspaces: { list: { getSnapshot: () => ({ items: workspaceItems }) } },
      uiWorkspace: {
        openSession: (id: any) => openedSessions.push(id),
        startSession: (wsId: any) => startedSessions.push(wsId),
      },
      sessions: sessionsService,
      conversation: {
        ...opts.conversation,
        input: {
          for(actx: any) {
            return sessionInputs.get(actx.sessionId)
          },
          requestDraftInitialization(binding: any, options: any) {
            assert.equal(options.whenDraftExists, 'append')
            const shell = sessionInputs.get(binding.ctx.sessionId)
            shell.setDraft([shell.getDraft(), options.prompt].filter(Boolean).join('\n'))
            return 'applied'
          },
        },
        resolveDraftAttachments: (ids: string[]) => attachments.filter(({ id }) => ids.includes(id)),
        blocks: {
          storeFor: (id: string) => ({ getSnapshot: () => blockMap.get(id) }),
          set: (id: string, value: any) => {
            if (value === undefined) blockMap.delete(id)
            else blockMap.set(id, value)
          },
        },
      },
      uiSession: {
        registerPendingInteraction() {
          return (interaction: any) => {
            assert.equal(publishedInteractions.has(interaction.key), false, `duplicate key ${interaction.key}`)
            publishedInteractions.set(interaction.key, interaction)
            return () => { publishedInteractions.delete(interaction.key) }
          }
        },
      },
      ...(opts.hub ? { sidebarActivityHub: opts.hub } : {}),
      ...(remoteService !== null ? { remote: remoteService, 'remote:agentPresets': true } : {}),
    },
  })
  const { slots } = scope
  const bind = (ns: string) => scope.locale.bind(ns)
  const disposeEffects = () => scope.disposeSync()

  t.after(async () => {
    await act(async () => root.unmount())
    disposeEffects()
    localStorage.clear()
  })

  const useSessions = (selector: (s: any) => any) => selector({ byId: sessionById })
  const useWorkspaces = (selector: (s: any) => any) => selector({ items: workspaceItems })

  const renderInputBar = (sessionId: string) => {
    const Frame: any = slots.get('conversation.hero.frame')?.component
    const Left: any = slots.get('conversation.input.left')?.component
    const Right: any = slots.get('conversation.input.right')?.component
    const InputDock: any = slots.get('conversation.input.dock')?.component
    const ComposerDock: any = slots.get('conversation.composer.dock')?.component
    const input = sessionInputs.get(sessionId)
    const shared = {
      sessionId,
      useSessions,
      useWorkspaces,
      ...opts.useSessionRetainInfo ? { useSessionRetainInfo: opts.useSessionRetainInfo } : {},
      useInput: input?.useInput,
      renderFactorySlot: opts.renderFactorySlot,
    }
    const bar = h('div', { 'data-composer-card': '' },
      h('div', { 'data-composer-input': '', contentEditable: true, suppressContentEditableWarning: true }, input?.getDraft() ?? ''),
      h('div', { 'data-slot': 'conversation.input.left' }, Left ? h(Left, shared) : null),
      h('div', { className: 'trailing' },
        h('div', { className: 'trailing-wrap' },
          h('div', { 'data-slot': 'conversation.input.right' }, Right ? h(Right, shared) : null),
        ),
      ),
    )
    const inner = h('div', {},
      ComposerDock ? h(ComposerDock, shared) : null,
      InputDock ? h(InputDock, shared) : null,
      renderInteractionComposer(sessionId),
      bar,
    )
    return Frame ? h(Frame, {}, inner) : inner
  }

  const renderInteractionComposer = (sessionId: string) => {
    for (const reg of slots.entriesOfSlot('conversation.composer')) {
      const matched = (reg.options as any).select({ sessionId })
      if (matched !== null) {
        const fallback = (_name: any, _input: any, o: any) => o?.fallback ?? null
        return h(reg.component as any, { matched, renderFactorySlot: opts.renderFactorySlot ?? fallback })
      }
    }
    return null
  }

  const renderHeader = (sessionId: string) => {
    const entry = slots.get('conversation.session.header.actions')
    return entry
      ? h('div', { 'data-slot': 'conversation.session.header.actions' }, h(entry.component as any, { sessionId }))
      : null
  }

  const renderWake = (source: any) => {
    const entry = slots.get('conversation.chat.user.before')
    if (!entry) return null
    const matched = (entry.options as any).select({ source })
    return matched !== null ? h(entry.component as any, { matched }) : null
  }

  const renderHero = (sessionId = HERO_BLANK_ID) => {
    const Seat: any = slots.get('conversation.hero.agentPreset')?.component
    const Options: any = slots.get('conversation.hero.options')?.component
    const input = sessionInputs.get(sessionId)
    const shared = {
      sessionId,
      useSessions,
      useWorkspaces,
      ...opts.useSessionRetainInfo ? { useSessionRetainInfo: opts.useSessionRetainInfo } : {},
      useInput: input?.useInput,
    }
    return h('div', { className: 'hero-shell' },
      Seat ? h(Seat, shared) : null,
      Options ? h(Options, shared) : null,
      renderInputBar(sessionId),
    )
  }

  const renderOverlay = () => {
    const entry = slots.get('shell.overlay')
    return entry ? h(entry.component as any, { t: bind('acpSessions') }) : null
  }

  const resolveMenu = (target: string, value: any) => {
    const signal = new AbortController().signal
    return [...contextMenuRegs.values()]
      .filter(entry => entry.target === target)
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .flatMap(entry => entry.resolve(value, signal))
  }

  const runMenuAction = async (target: string, value: any, actionId: string) => {
    const action = resolveMenu(target, value).find((item: any) => item.id === actionId)
    assert.ok(action, `expected menu action "${actionId}" on target "${target}"`)
    assert.notEqual(action.disabled, true, `expected menu action "${actionId}" to be enabled`)
    await act(async () => { await action.run?.() })
  }

  return {
    root,
    scope,
    slots,
    iconKeys: () => slots.entriesOfSlot('contextMenu.icon').map(entry => entry.options.key),
    composerCount: () => slots.entriesOfSlot('conversation.composer').length,
    contextMenuRegs,
    openedMenus,
    actions,
    panels,
    openedSessions,
    startedSessions,
    statusCalls,
    publishedInteractions,
    nativeDraftWrites,
    blockMap,
    ensureSessionInput,
    failNextAction: (action: string, message?: string) => { failNextAction = action; failNextMessage = message },
    setAttachments: (next: any[]) => { attachments = next },
    nativeRefreshCalls: () => nativeRefreshCalls,
    getSessionRow: (id: string) => sessionById[id],
    setSessionListPhase: (next: string | undefined) => act(async () => {
      sessionListPhase = next
      emitSessionsList()
    }),
    setSessionById: (next: Record<string, any>) => act(async () => {
      sessionById = { ...next }
      emitSessionsList()
    }),
    disposeEffects,
    details,
    events: () => ({
      dispatchEvent: async (ev: any) => {
        if (ev?.type === 'open') {
          await new Promise(resolve => setTimeout(resolve, 0))
          return
        }
        events?.emit(ev.type, ev.data)
        await new Promise(resolve => setTimeout(resolve, 0))
      },
    }),
    setState: (next: any) => { currentState = next },
    renderInputBar,
    renderInteractionComposer,
    renderHeader,
    renderWake,
    renderHero,
    renderOverlay,
    resolveMenu,
    runMenuAction,
    pushState: (next: any) => act(async () => {
      currentState = next
      events?.emit('state', next)
      await new Promise(resolve => setTimeout(resolve, 0))
    }),
  }
}

test('unified Hero creates a session via native InputBar and immediately opens main.conversation', async t => {
  const initialState = {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [],
    processes: [],
  }
  const f = mountClient(t, initialState, {
    byId: {
      [HERO_BLANK_ID]: { blank: true, cwd: '/work' },
      [CREATED_ID]: { running: false },
    },
  })
  const input = f.ensureSessionInput(HERO_BLANK_ID, '')

  await act(async () => { plugin.apply(f.scope) })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })
  await f.pushState(initialState)
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_ID)) })
  await act(async () => { q('[data-acp-hero-seat]').click() })
  await act(async () => { qa('[data-acp-hero-menu] [role="tab"]')[1]!.click() })
  await act(async () => { q('[data-acp-hero-seat]').click() })

  assert.ok(document.querySelector('[data-acp-hero-seat="acp"]'))
  assert.ok(document.querySelector('[data-acp-composer="hero"]'))
  assert.equal(f.slots.has('main'), false)
  assert.equal(f.slots.has('sidebar.panellist'), false)

  await act(async () => { input.setDraft('Start native ACP') })
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_ID)) })
  const sendBtn = q<HTMLButtonElement>('[data-acp-primary]')
  await act(async () => { sendBtn.click() })
  await act(async () => { await Promise.resolve(); await Promise.resolve() })

  assert.equal(f.actions[0].action, 'create')
  assert.equal(f.actions[0].sessionId, HERO_BLANK_ID)
  assert.equal(f.actions[0].initialPrompt, 'Start native ACP')
  assert.equal(f.nativeRefreshCalls(), 1)
  assert.equal(f.getSessionRow(CREATED_ID).running, true)
  assert.deepEqual(f.openedSessions, [CREATED_ID])
  assert.deepEqual(f.panels, [null])
  assert.equal(input.getDraft(), '')
})

test('attachNativeTakeover mounts docks, header badge, wake banner, inline release, and removes composer overrides on release', async t => {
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
    pendingQuestionRequests: [],
  }
  f.ensureSessionInput(id, '')

  const rerender = () => f.root.render(h('div', {},
    f.renderHeader(id),
    f.renderWake({ kind: 'user', acpWake: { source: 'ci-bot', summary: 'CI finished' } }),
    f.renderInputBar(id),
    f.renderOverlay(),
  ))

  await act(async () => { plugin.apply(f.scope); rerender() })
  await act(async () => { f.events().dispatchEvent(new Event('open')); rerender() })

  const headerBadge = q('[data-acp-header-badge="codex"]')
  assert.equal(headerBadge.textContent, 'ACP · Codex')
  assert.ok(headerBadge.querySelector('[data-primitive="IconAgentPresetOutlineRegular"]'))
  assert.ok(!headerBadge.querySelector('[data-primitive="StateDot"]'), 'header badge omits status dot')
  assert.match(textOf('[data-acp-wake-banner="ci-bot"]'), /CI finished/)
  assert.ok(document.querySelector('[data-acp-composer="active"]'))
  const flaggedHosts = () => ['[data-composer-card][data-acp-owned]', '[data-slot$="header.actions"][data-acp-live]']
    .filter(selector => document.querySelector(selector) !== null).length
  assert.equal(flaggedHosts(), 2, 'the native card and header hide their own controls')
  assert.equal(f.composerCount(), 0, 'no temporary conversation.composer registered when nothing is pending')

  const hasComposerRelease = () => document.querySelector('[data-acp-release="composer"]') !== null
  assert.equal(hasComposerRelease(), true)
  for (const blocked of [
    { ...conv, hasSession: false, revision: 2 },
    { ...conv, pendingPermission: true, revision: 3 },
  ]) {
    await f.pushState({
      revision: blocked.revision, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [blocked], processes: [],
    })
    await act(async () => { rerender() })
    assert.equal(hasComposerRelease(), false)
  }
  await f.pushState({
    revision: 4, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...conv, revision: 4 }], processes: [],
  })
  await act(async () => { rerender() })
  const restoredRelease = q<HTMLButtonElement>('[data-acp-release="composer"]')

  assert.deepEqual(
    f.resolveMenu('sessionHeader', { sessionId: id }).map(item => item.id),
    ['release', 'disconnect', 'rename'],
  )
  assert.deepEqual(
    f.resolveMenu('session', { sessionId: id, displayTitle: 'Active ACP' }).map(item => item.id),
    ['release', 'disconnect'],
  )
  assert.equal(restoredRelease.getAttribute('aria-label'), '由 DSH 接管')
  assert.equal(restoredRelease.title, '由 DSH 接管')
  await act(async () => { restoredRelease.click() })
  assert.ok(document.querySelector('[data-primitive="Modal"]'))
  assert.ok(!document.querySelector('[data-modal-description]'))
  assert.ok(document.querySelector('[data-acp-release-confirm]'))
  assert.ok(!document.querySelector('[data-acp-release-force]'))
  await act(async () => { q('[data-acp-release-confirm]').click() })
  await act(async () => { rerender() })

  assert.deepEqual(f.actions.at(-1), { action: 'release', id, confirmedDeleteId: null })
  assert.equal(f.composerCount(), 0)
  assert.ok(!document.querySelector('[data-acp-composer="active"]'))
  assert.equal(flaggedHosts(), 0, 'the native controls return after release')
  assert.ok(document.querySelector('[data-acp-provenance="codex"]'))
  assert.deepEqual(f.resolveMenu('sessionHeader', { sessionId: id }), [])
  assert.deepEqual(f.resolveMenu('session', { sessionId: id, displayTitle: 'Active ACP' }), [])
})

test('release confirmation only warns when the remote session is eligible for deletion', async t => {
  const id = 'session-65656565-6565-4565-8565-656565656565'
  const conv = {
    id, title: 'Remote ACP', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'idle', live: false, hasSession: true, acpSessionId: 'remote', canDeleteSession: true,
    pendingPermission: false, pendingQuestion: false, cancelling: false, updatedAt: 10, revision: 1,
  }
  const state = {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [conv], processes: [],
  }
  const f = mountClient(t, state)
  await act(async () => { plugin.apply(f.scope); f.root.render(f.renderOverlay()) })
  await f.pushState(state)
  await f.runMenuAction('sessionHeader', { sessionId: id }, 'release')

  const warning = () => document.querySelector('.acp-release-delete')
  assert.ok(warning()?.querySelector('[data-primitive="IconTrashOutlineRegular"]'))
  assert.equal(warning()?.textContent, '接管成功后将尝试删除远端会话。')
  await act(async () => { q('.acp-modal-footer button').click() })
  assert.ok(!document.querySelector('.acp-release-dialog'))
  assert.deepEqual(f.actions, [])

  await f.runMenuAction('sessionHeader', { sessionId: id }, 'release')
  assert.match(textOf('.acp-release-dialog'), /保留.*历史.*无法切回 ACP/)
  for (const change of [
    { revision: 2, canDeleteSession: false },
    { revision: 3, canDeleteSession: undefined },
    { revision: 4, hasSession: false, acpSessionId: undefined },
  ]) {
    await f.pushState({ ...state, revision: change.revision, conversations: [{ ...conv, ...change }] })
    assert.ok(!warning())
  }
  await f.pushState({ ...state, revision: 5, conversations: [{ ...conv, revision: 5, acpSessionId: 'restored' }] })
  assert.ok(warning())
  assert.deepEqual(f.actions, [])
  await act(async () => { q('[data-acp-release-confirm]').click() })
  assert.deepEqual(f.actions, [{ action: 'release', id, confirmedDeleteId: 'restored' }])
})

test('release confirmation reports blockers and requires an explicit force while work is pending', async t => {
  const id = 'session-66666666-6666-4666-8666-666666666666'
  const conv = {
    id,
    title: 'Running ACP',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'running',
    live: true,
    hasSession: true,
    acpSessionId: 'remote',
    canDeleteSession: true,
    pendingPermission: false,
    pendingPermissions: [],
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
  f.details[id] = { ...conv, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  const input = f.ensureSessionInput(id, '')
  const rerender = () => f.root.render(h('div', {}, f.renderHeader(id), f.renderInputBar(id), f.renderOverlay()))
  await act(async () => { plugin.apply(f.scope); rerender() })
  await act(async () => { f.events().dispatchEvent(new Event('open')); rerender() })

  assert.ok(
    !document.querySelector('[data-acp-header-badge="codex"] [data-primitive="StateDot"]'),
    'running header badge omits status dot',
  )
  assert.ok(!document.querySelector('[data-acp-release="composer"]'))
  assert.ok(q('[data-acp-primary]').hasAttribute('data-acp-primary-stop'))

  await act(async () => { input.setDraft('Queued follow-up') })
  await act(async () => { rerender() })
  assert.ok(document.querySelector('[data-acp-primary-stop]') == null)
  assert.equal(document.querySelectorAll('[data-acp-primary]').length, 1)
  await act(async () => { q('[data-acp-primary][data-submit-mode="queue"]').click() })
  await act(async () => { rerender() })

  await f.runMenuAction('sessionHeader', { sessionId: id }, 'release')

  const blockers = q('.acp-release-blockers')
  assert.ok(document.querySelector('.acp-release-delete'))
  assert.match(blockers.textContent ?? '', /当前回合尚未结束/)
  assert.match(blockers.textContent ?? '', /仍有待发送的追问/)
  assert.match(blockers.textContent ?? '', /待审批请求、待回答的问题和排队追问/)
  assert.ok(!document.querySelector('[data-acp-release-confirm]'))
  await act(async () => { q('.acp-modal-footer button').click() })
  assert.ok(!document.querySelector('.acp-release-dialog'))
  assert.deepEqual(f.actions.map(a => a.action), ['enqueue'])
  const confirmedQueue = f.details[id].queue.revision
  assert.equal(document.querySelector('.acp-queue-preview')?.textContent, 'Queued follow-up')
  await f.runMenuAction('sessionHeader', { sessionId: id }, 'release')
  const force = q<HTMLButtonElement>('[data-acp-release-force]')

  await act(async () => { force.click() })
  assert.deepEqual(f.actions.slice(1), [{ action: 'release', id, confirmedDeleteId: 'remote', force: true, confirmedQueue }])
})

test('header badge tooltip matches runtime summary while native contextMenus offers disconnect', async t => {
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
  f.details[id] = { ...conv, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  f.ensureSessionInput(id, '')

  const rerender = () => f.root.render(h('div', {}, f.renderHeader(id), f.renderInputBar(id), f.renderOverlay()))
  await act(async () => { plugin.apply(f.scope); rerender() })
  await act(async () => { f.events().dispatchEvent(new Event('open')); rerender() })

  const badge = document.querySelector('[data-acp-header-badge="codex"]')
  const tooltip = badge?.closest('[data-primitive="Tooltip"]')
  assert.equal(badge?.getAttribute('data-acp-runtime-summary'), '进程运行中')
  assert.equal(tooltip?.getAttribute('data-tooltip-label'), '/work · 进程运行中')
  assert.notEqual(badge?.getAttribute('data-acp-runtime-summary'), '空闲保活')
  assert.ok(f.resolveMenu('sessionHeader', { sessionId: id }).some(item => item.id === 'disconnect'))
  assert.deepEqual(f.resolveMenu('acpProcess', { processId: 'proc-1' }).map(item => item.id), ['release', 'disconnect', 'rename'])
})

test('embedded input-left mode chip localizes known ACP mode values and keeps agent names otherwise', async t => {
  const id = 'session-33333333-3333-4333-8333-333333333333'
  const conv = {
    id,
    title: 'Mode ACP',
    profileId: 'antigravity',
    profileLabel: 'Antigravity',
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
    profiles: [{ id: 'antigravity', label: 'Antigravity' }],
    conversations: [conv],
    processes: [],
  })
  const mode = {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: 'auto',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'accept-edits', name: 'Accept edits' },
      { value: 'bypassPermissions', name: 'Bypass Permissions' },
      { value: 'agent-full-access', name: 'Agent (full access)' },
      { value: 'auto', name: 'Auto' },
      { value: 'vendor-review', name: 'Vendor review' },
    ],
  }
  const sandbox = {
    id: 'sandbox',
    name: 'Sandbox',
    type: 'select',
    currentValue: 'default',
    options: [{ value: 'default', name: 'Vendor default' }],
  }
  f.details[id] = { ...conv, createdAt: 1, configOptions: [mode, sandbox], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  f.ensureSessionInput(id, '')

  const rerender = () => f.root.render(h('div', {}, f.renderInputBar(id)))
  await act(async () => { plugin.apply(f.scope); rerender() })
  await act(async () => { f.events().dispatchEvent(new Event('open')); rerender() })

  const trigger = q<HTMLButtonElement>('button.acp-chip-btn[aria-haspopup="menu"]')
  assert.equal(q('.acp-chip-label', trigger).textContent, '自动')
  assert.equal(trigger.getAttribute('aria-label'), '模式: 自动')

  await act(async () => { trigger.click() })
  const item = (value: string) => findByAttr('data-menu-item', `mode\u0000${value}`).textContent
  assert.equal(item('default'), '默认')
  assert.equal(item('accept-edits'), '自动接受编辑')
  assert.equal(item('bypassPermissions'), '跳过权限确认')
  assert.equal(item('agent-full-access'), '智能体（完全权限）')
  assert.equal(item('vendor-review'), 'Vendor review')

  await act(async () => { findByAttr('data-menu-item', 'mode\u0000vendor-review').click() })
  assert.deepEqual(f.actions.at(-1), { action: 'config', id, optionId: 'mode', value: 'vendor-review' })

  await act(async () => { q('[aria-label="配置"]').click() })
  const extra = findByAttr('data-submenu', 'sandbox\u0000current')
  assert.ok([...extra.children].some(child => child.textContent === 'Sandbox: Vendor default'))
  assert.equal(findByAttr('data-menu-item', 'sandbox\u0000default').textContent, 'Vendor default')
})

test('active input announces the selected fallback and clears it when the user changes modes', async t => {
  const id = 'session-33333333-3333-4333-8333-333333333333'
  const conv = {
    id, title: 'Mode', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'idle', live: true, hasSession: true, pendingPermission: false, cancelling: false, updatedAt: 1, revision: 1,
  }
  const f = mountClient(t, {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }], conversations: [conv], processes: [],
  })
  const mode = {
    id: 'mode', name: 'Mode', type: 'select', currentValue: 'workspace-write',
    options: [{ value: 'workspace-write', name: 'Workspace' }, { value: 'read-only', name: 'Read' }],
  }
  f.details[id] = {
    ...conv, createdAt: 1, configOptions: [mode], pendingPermissionRequests: [], pendingQuestionRequests: [],
    modeFallback: { preferred: 'agent', selected: 'workspace-write' },
  }
  f.ensureSessionInput(id, '')
  await act(async () => { plugin.apply(f.scope); f.root.render(f.renderInputBar(id)) })
  await act(async () => { await f.events().dispatchEvent(new Event('open')) })
  const trigger = q<HTMLButtonElement>('button.acp-chip-btn[aria-haspopup="menu"]')
  const toast = q('[data-primitive="Toast"]')
  assert.match(toast.textContent ?? '', /「智能体」不可用.*「工作区内修改」.*切换/u)
  assert.equal(trigger.getAttribute('title'), toast.textContent)
  await act(async () => { trigger.click() })
  await act(async () => {
    const opt = qa('[data-menu-item]').find(el => el.textContent === '仅可查看')
    assert.ok(opt)
    opt.click()
  })
  assert.deepEqual(f.actions.at(-1), { action: 'config', id, optionId: 'mode', value: 'read-only' })
  const conversation = { ...f.details[id], revision: 2, modeFallback: undefined, configOptions: [{ ...mode, currentValue: 'read-only' }] }
  await act(async () => { await f.events().dispatchEvent({ type: 'conversation', data: { revision: 2, conversation } }) })
  assert.ok(!document.querySelector('[data-primitive="Toast"]'))
  assert.equal(trigger.getAttribute('title'), '模式: 仅可查看')
})

test('reconciles active ACP running status across sessions.list refreshes and clears it on idle, release, or dispose', async t => {
  const acpId = 'session-44444444-4444-4444-8444-444444444444'
  const otherId = 'session-55555555-5555-4555-8555-555555555555'
  const baseConv = {
    id: acpId,
    title: 'Running ACP',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'starting',
    live: false,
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
    conversations: [baseConv],
    processes: [],
  }, {
    byId: { [acpId]: { running: false }, [otherId]: { running: true } },
  })

  await act(async () => { plugin.apply(f.scope) })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })
  assert.equal(f.getSessionRow(acpId).running, true)
  assert.equal(f.getSessionRow(otherId).running, true)

  await f.setSessionById({ [acpId]: { running: false }, [otherId]: { running: true } })
  assert.equal(f.getSessionRow(acpId).running, true)
  assert.equal(f.getSessionRow(otherId).running, true)

  await f.pushState({
    revision: 2, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, status: 'running', live: true, revision: 2 }], processes: [],
  })
  assert.equal(f.getSessionRow(acpId).running, true)

  await f.pushState({
    revision: 3, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, status: 'idle', live: true, revision: 3 }], processes: [],
  })
  assert.equal(f.getSessionRow(acpId).running, false)
  assert.equal(f.getSessionRow(otherId).running, true)

  await f.pushState({
    revision: 4, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, status: 'running', live: true, revision: 4 }], processes: [],
  })
  assert.equal(f.getSessionRow(acpId).running, true)
  await f.pushState({
    revision: 5, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, status: 'released', released: true, live: false, revision: 5 }], processes: [],
  })
  assert.equal(f.getSessionRow(acpId).running, false)

  const f2 = mountClient(t, {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, status: 'running', live: true, revision: 1 }], processes: [],
  }, {
    byId: { [acpId]: { running: false }, [otherId]: { running: true } },
  })
  await act(async () => { plugin.apply(f2.scope) })
  await act(async () => { f2.events().dispatchEvent(new Event('open')) })
  assert.equal(f2.getSessionRow(acpId).running, true)
  f2.disposeEffects()
  assert.equal(f2.getSessionRow(acpId).running, false)
  assert.equal(f2.getSessionRow(otherId).running, true)
})

test('publishes pending ACP approvals to uiSession and registers temporary composer at priority 1 only while pending', async t => {
  const id = 'session-66666666-6666-4666-8666-666666666666'
  const baseConv = {
    id,
    title: 'Approval ACP',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'running',
    live: true,
    hasSession: true,
    pendingPermission: true,
    pendingPermissions: [
      { requestId: 'req-1', title: 'Run shell', at: 1 },
      { requestId: 'req-2', title: 'Write file', at: 2 },
    ],
    cancelling: false,
    updatedAt: 10,
    revision: 1,
  }
  const f = mountClient(t, {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [baseConv], processes: [],
  })

  await act(async () => { plugin.apply(f.scope) })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })
  assert.equal(f.slots.get('conversation.chat.user.before')?.options.priority, -10)

  // Pending permission registers priority-1 temporary composer (matching native approval).
  const firstKey = `acp-permission:${id}:req-1`
  assert.deepEqual([...f.publishedInteractions.keys()], [firstKey])
  const published = f.publishedInteractions.get(firstKey)
  assert.equal(published.kind, 'approval')
  assert.equal(published.sessionId, id)
  assert.equal('answerable' in published, false)
  assert.equal(Object.getPrototypeOf(published), Object.prototype)

  await f.pushState({
    revision: 2, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, pendingPermissions: [{ requestId: 'req-2', title: 'Write file', at: 2 }], revision: 2 }],
    processes: [],
  })
  assert.deepEqual([...f.publishedInteractions.keys()], [`acp-permission:${id}:req-2`])

  await f.pushState({
    revision: 3, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, cancelling: true, revision: 3 }], processes: [],
  })
  assert.equal(f.publishedInteractions.size, 0)
  assert.equal(f.composerCount(), 0)

  await f.pushState({
    revision: 4, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, cancelling: false, revision: 4 }], processes: [],
  })
  assert.equal(f.publishedInteractions.size, 1)
  await f.pushState({
    revision: 5, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, released: true, status: 'released', live: false, revision: 5 }], processes: [],
  })
  assert.equal(f.publishedInteractions.size, 0)

  await f.pushState({
    revision: 6, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, pendingPermission: false, pendingPermissions: [], revision: 6 }], processes: [],
  })
  assert.equal(f.publishedInteractions.size, 0)
  await f.pushState({
    revision: 7, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, revision: 7 }], processes: [],
  })
  assert.equal(f.publishedInteractions.size, 1)
  await f.pushState({
    revision: 8, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [], processes: [],
  })
  assert.equal(f.publishedInteractions.size, 0)
  await f.pushState({
    revision: 9, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, revision: 9 }], processes: [],
  })
  assert.equal(f.publishedInteractions.size, 1)
  f.disposeEffects()
  assert.equal(f.publishedInteractions.size, 0)
})

test('preserves native SessionInput draft across send failure and release, and clears it on success or enqueue', async t => {
  const id = 'session-77777777-7777-4777-8777-777777777777'
  const conv = {
    id, title: 'Draft ACP', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'idle', live: true, hasSession: true, pendingPermission: false, cancelling: false, updatedAt: 10, revision: 1,
  }
  const f = mountClient(t, {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [conv], processes: [],
  })
  f.details[id] = { ...conv, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  const input = f.ensureSessionInput(id, 'Restored draft')
  const rerender = () => f.root.render(h('div', {}, f.renderHeader(id), f.renderInputBar(id), f.renderOverlay()))

  await act(async () => { plugin.apply(f.scope); rerender() })
  await act(async () => { f.events().dispatchEvent(new Event('open')); rerender() })
  assert.equal(input.getDraft(), 'Restored draft')

  // Failed send keeps native SessionInput draft intact.
  f.failNextAction('prompt')
  await act(async () => { q('[data-acp-primary]').click() })
  await act(async () => { await Promise.resolve(); rerender() })
  assert.equal(input.getDraft(), 'Restored draft')

  // Successful send clears native SessionInput.
  await act(async () => { q('[data-acp-primary]').click() })
  await act(async () => { await Promise.resolve(); rerender() })
  assert.equal(input.getDraft(), '')

  // Running turn enqueue clears native SessionInput and blocks inline release until removed.
  await f.pushState({
    revision: 2, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...conv, status: 'running', revision: 2 }], processes: [],
  })
  await act(async () => { input.setDraft('Follow-up queued'); rerender() })
  f.failNextAction('enqueue')
  await act(async () => { q('[data-acp-primary][data-submit-mode="queue"]').click() })
  assert.equal(input.getDraft(), 'Follow-up queued')
  assert.equal(document.querySelectorAll('.acp-queue-row').length, 0)
  await act(async () => { q('[data-acp-primary][data-submit-mode="queue"]').click() })
  await act(async () => { rerender() })
  assert.equal(document.querySelectorAll('.acp-queue-row').length, 1)
  assert.equal(input.getDraft(), '')

  await f.pushState({
    revision: 4, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...conv, status: 'idle', queue: f.details[id].queue, revision: 4 }], processes: [],
  })
  await act(async () => { rerender() })
  assert.ok(!document.querySelector('[data-acp-release="composer"]'))
  await act(async () => { qClosest<HTMLButtonElement>('.acp-queue-row [data-primitive="IconTrashOutlineRegular"]', 'button').click() })
  await act(async () => { rerender() })
  assert.equal(document.querySelectorAll('.acp-queue-row').length, 0)
  assert.ok(document.querySelector('[data-acp-release="composer"]'))

  await act(async () => { input.setDraft('Carry to DSH'); rerender() })
  await f.runMenuAction('sessionHeader', { sessionId: id }, 'release')
  await act(async () => { q('[data-acp-release-confirm]').click() })
  await act(async () => { rerender() })
  assert.equal(input.getDraft(), 'Carry to DSH')
  assert.ok(!document.querySelector('[data-acp-composer="active"]'))
})

async function withQueue(t: TestContext, rows: any[], opts: MountClientOpts & { summary?: Record<string, any>; draft?: string } = {}) {
  const id = CREATED_ID
  const conv = {
    id, title: 'Follow-ups', profileId: 'codex', profileLabel: 'Codex', cwd: '/work', acpSessionId: 'original',
    status: 'idle', live: true, hasSession: true, pendingPermission: false, cancelling: false, updatedAt: 10, revision: 1,
    ...rows.length ? { queue: { count: rows.length, revision: crypto.randomUUID() } } : {}, ...opts.summary,
  }
  const state = { revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }], conversations: [conv], processes: [] }
  const f = mountClient(t, state, opts)
  f.details[id] = { ...conv, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [], queuedPrompts: rows }
  const input = f.ensureSessionInput(id, opts.draft ?? '')
  const render = () => f.root.render(h('div', {}, f.renderHeader(id), f.renderInputBar(id), f.renderOverlay()))
  await act(async () => { plugin.apply(f.scope); render() })
  await act(async () => { await f.events().dispatchEvent(new Event('open')); render() })
  return { ...f, id, conv, state, input, render }
}

const row = { id: crypto.randomUUID(), version: 1, state: 'pending', text: 'Earlier', attachmentNames: [] }

const modelField = { id: 'vendor_model', name: 'Model', type: 'select', currentValue: 'one',
  options: [{ value: 'one', name: 'One' }, { value: 'two', name: 'Two' }] }
const effortField = { id: 'vendor_effort', name: 'Effort', type: 'select', currentValue: '',
  options: [{ value: '', name: 'Auto' }, { value: 'low', name: 'Low' }] }

function presetService() {
  const api: {
    source?: any
    target?: any
    registerAcp(source: any): () => void
    Menu(props: any): ReturnType<typeof h>
    Pane(props: any): ReturnType<typeof h>
  } = {
    registerAcp(source: any) {
      api.source = source
      return () => { delete api.source }
    },
    Menu(props: any) {
      api.target = props
      return h('button', { 'data-test-preset': '', role: 'menuitem', onClick: props.openPane }, 'Slider')
    },
    Pane(props: any) {
      api.target = props
      return h('button', { 'data-test-pane': '', onClick: props.back }, 'Back')
    },
  }
  return api
}

const clickModel = (selector: string) => act(async () => { q(selector).click() })

test('optional model presets follow the live custom fields, reject busy writes and detach on an open pane', async t => {
  const receipt = deferred()
  const lastUsed = { model: 'two', effort: 'high' }
  const f = await withQueue(t, [], {
    draft: 'Keep', summary: { lastUsed },
    onAction: body => body.action === 'config_model' ? receipt.promise : undefined,
  })
  const configOptions = [modelField, effortField]
  const profile = { id: 'codex', label: 'Codex', modelConfigId: modelField.id, effortConfigId: effortField.id }
  const state = { ...f.state, revision: 2, profiles: [profile], observedCatalogs: { codex: {
    models: [], effortsByModel: { one: [], two: [{ id: 'high', name: 'High' }] },
  } } }
  await f.pushState(state)
  const conversation = { ...f.details[f.id], revision: 2, configOptions }
  await act(async () => { await f.events().dispatchEvent({ type: 'conversation', data: { revision: 2, conversation } }) })
  const api = presetService()
  await act(async () => { f.scope.provide('modelPresets', api) })
  const snapshot = api.source.getSnapshot()
  assert.deepEqual(snapshot.profiles, [{ id: 'codex', label: 'Codex' }])
  assert.deepEqual(snapshot.conversations, [{ id: f.id, profileId: 'codex', updatedAt: 10, lastUsed }])
  await clickModel('[data-acp-model-trigger]')
  const menu = q('[data-model-menu]')
  assert.deepEqual(api.target.current, { model: 'one', effort: '' })
  assert.deepEqual(api.target.lastUsed, lastUsed)
  assert.deepEqual(api.target.catalog.effortsByModel.one.map((e: any) => e.id), ['', 'low'])
  assert.deepEqual(api.target.catalog.effortsByModel.two, state.observedCatalogs.codex.effortsByModel.two)
  await clickModel('[data-test-preset]')
  assert.ok(menu.contains(document.querySelector('[data-test-pane]')))
  let pending: Promise<unknown> | undefined
  await act(async () => { pending = api.target.apply(lastUsed) })
  assert.equal(api.target.pending, true)
  assert.equal(api.target.locked, true)
  assert.ok(api.source.getSnapshot() === snapshot)
  await assert.rejects(api.target.apply(lastUsed), /模型配置正在更新/)
  assert.deepEqual(f.actions, [{ action: 'config_model', id: f.id, ...lastUsed }])
  await act(async () => {
    receipt.resolve(Response.json({ ok: false, error: { code: 'configuration', message: 'high unavailable' } }, { status: 400 }))
    await assert.rejects(pending!, /high unavailable/)
  })
  assert.equal(api.target.pending, false)
  await act(async () => { f.scope.removeService('modelPresets') })
  assert.ok(!api.source)
  assert.ok(!document.querySelector('[data-test-pane]'))
  await clickModel('[data-acp-model-drill="effort"]')
  assert.ok(document.querySelector('.acp-model-option'))
  await act(async () => { menu.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  assert.equal(menu.dataset.acpModelPane, 'root')
})

test('staged presets preserve an explicit empty effort and keep conflicting Hero submissions editable', async t => {
  const state = { revision: 1, defaultCwd: '/work', conversations: [], processes: [],
    profiles: [{ id: 'codex', label: 'Codex', modelConfigId: modelField.id }] }
  const f = mountClient(t, state, {
    byId: { [HERO_BLANK_ID]: { blank: true, cwd: '/work' } },
    conversation: { ctx: { sessionId: HERO_BLANK_ID }, sendSession: async () => ({ kind: 'native' }),
      send: async () => assert.fail('bypassed staged model conflict') },
  })
  const input = f.ensureSessionInput(HERO_BLANK_ID, 'Opening')
  const api = presetService()
  f.scope.provide('modelPresets', api)
  await act(async () => { plugin.apply(f.scope) })
  await act(async () => { f.root.render(f.renderHero()) })
  await clickModel('[data-acp-hero-seat]')
  await act(async () => { qa('[data-acp-hero-menu] [role="tab"]')[1]!.click() })
  await clickModel('[data-acp-hero-seat]')
  const staged = { id: 'staged', profileId: 'codex', profileLabel: 'Codex', cwd: '/work', status: 'ready',
    configOptions: [modelField] }
  await f.pushState({ ...state, staged, revision: 2 })
  await clickModel('[data-acp-model-trigger]')
  await act(async () => { await api.target.apply({ model: 'two', effort: '' }) })
  assert.deepEqual(f.actions, [{ action: 'stage_config_model', id: staged.id, model: 'two', effort: '' }])
  await f.pushState({ ...state, revision: 3, staged: { ...staged, modelConfigConflict: 'invalid level' } })
  const conversation = f.scope.get('conversation') as { send(text: string): Promise<unknown>; sendSession(...args: any[]): Promise<any> }
  await assert.rejects(conversation.send('Try native'), /invalid level/)
  assert.match((await conversation.sendSession({ sessionId: HERO_BLANK_ID }, 'Try native', [], 'queue')).text, /invalid level/)
  assert.equal((await conversation.sendSession({ sessionId: CREATED_ID }, 'Other', [], 'queue')).kind, 'native')
  await clickModel('[data-acp-primary]')
  assert.match(input.lastNotice.text, /模型.*invalid level/)
  assert.equal(input.getDraft(), 'Opening')
  assert.equal(f.actions.length, 1)
  await clickModel('[data-acp-model-drill]')
  await clickModel('.acp-model-option[aria-checked="true"]')
  assert.deepEqual(f.actions.at(-1), { action: 'stage_config', id: staged.id, optionId: modelField.id, value: 'one' })
  await f.pushState({ ...state, revision: 4, staged })
  f.failNextAction('create', 'settings changed again')
  await clickModel('[data-acp-primary]')
  assert.equal((f.actions.at(-1) as any)?.stagedId, staged.id)
  assert.equal(input.getDraft(), 'Opening')
  assert.match(input.lastNotice.text, /settings changed again/)
  assert.equal(f.openedSessions.length, 0)
})

test('a wake conflict keeps the draft, attachments and queue until explicit repair even without advertised options', async t => {
  const f = await withQueue(t, [row], {
    draft: 'Keep draft', summary: { live: false, canLoadSession: true },
    conversation: {
      sendSession: () => assert.fail('native send'),
      releaseDraftAttachments: () => assert.fail('released rejected attachment'),
      fileUploads: { getSnapshot: () => ({ a: { status: 'ready', file: { uri: 'file:///draft.txt' } } }) },
    },
    onAction: (body: any) => body.action === 'prompt' ? Response.json({ ok: false, error: { code: 'model-conflict',
      message: 'unknown model' } }, { status: 409 }) : undefined,
  })
  f.setAttachments([{ kind: 'file', id: 'a', file: { name: 'draft.txt', type: 'text/plain' } }])
  await clickModel('[data-acp-primary]')
  assert.match(textOf('[data-primitive="Toast"]'), /模型.*unknown model/)
  await f.pushState({ ...f.state, revision: 2, conversations: [{ ...f.conv, revision: 2, live: true, modelConfigConflict: 'unknown model' }] })
  await clickModel('[data-acp-primary]')
  await act(async () => {
    const result = await (f.scope.get('conversation') as { sendSession(...args: any[]): Promise<any> }).sendSession({ sessionId: f.id }, 'Note', ['a'], 'queue')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /unknown model/)
  })
  assert.equal(f.input.getDraft(), 'Keep draft')
  assert.deepEqual(f.input.state.getSnapshot().attachmentIds, ['a'])
  assert.equal(textOf('.acp-queue-preview'), row.text)
  await clickModel('[data-acp-model-conflict]')
  await clickModel('.acp-model-cell')
  assert.deepEqual(f.actions.map(a => a.action), ['prompt', 'config_confirm'])
})

test('a changed queue of the same size needs fresh force confirmation before discarding it', async t => {
  const f = await withQueue(t, [row])
  await f.runMenuAction('sessionHeader', { sessionId: f.id }, 'release')
  const confirmedQueue = crypto.randomUUID()
  const edited = { ...f.conv, revision: 2, queue: { count: 1, revision: confirmedQueue } }
  await f.pushState({ ...f.state, revision: 2, conversations: [edited] })
  const confirm = () => act(async () => { q('[data-acp-release-force]').click() })
  await confirm()
  assert.deepEqual(f.actions, [])
  assert.match(textOf('.acp-release-error'), /队列已变化/)
  await confirm()
  assert.deepEqual(f.actions, [{ action: 'release', id: f.id, confirmedDeleteId: null, force: true, confirmedQueue }])
})

test('the queue distinguishes uncertain delivery, attachment-only rows, and in-flight actions', async t => {
  const f = await withQueue(t, [
    { ...row, text: '', attachmentNames: ['scan.png'], state: 'review' },
    { ...row, id: crypto.randomUUID(), state: 'sending' },
  ])
  assert.equal(textOf('[data-state="review"] .acp-queue-file-name'), 'scan.png')
  assert.match(textOf('.acp-queue-status'), /核对对话历史/)
  assert.ok(!document.querySelector('[data-acp-resume-queue]'))
  assert.equal(q<HTMLButtonElement>('.acp-queue-header').disabled, true)
  for (const b of qa<HTMLButtonElement>('[data-state="sending"] button')) assert.ok(b.disabled)
  await act(async () => { q('[data-state="review"] button[aria-label*="重新发送"]').click() })
  assert.deepEqual(f.actions, [{ action: 'queue_send', id: f.id, itemId: row.id, version: 1, mode: 'prompt' }])
})

test('queued edits survive blur, a failed save and lagging SSE details, then return to the bound composer on removal', async t => {
  const f = await withQueue(t, [row], { draft: 'New work' })
  await act(async () => { qClosest<HTMLButtonElement>('.acp-queue-row [data-primitive="IconEditOutlineRegular"]', 'button').click() })
  const field = () => q<HTMLTextAreaElement>('.acp-queue-editor textarea')
  const type = (text: string) => act(async () => {
    const el = field()
    el.focus()
    setFieldValue(el, text)
  })
  await type('')
  await act(async () => { field().blur() })
  assert.deepEqual(f.actions, [])
  assert.equal(q<HTMLButtonElement>('[data-acp-save-edit]').disabled, true)
  await type('Revised')
  f.failNextAction('queue_edit')
  await act(async () => { q('[data-acp-save-edit]').click() })
  assert.equal(field().value, 'Revised')
  const editor = field()
  const updated = { ...f.conv, revision: 2, queue: { count: 2, revision: crypto.randomUUID() } }
  await f.pushState({ ...f.state, revision: 2, conversations: [updated] })
  assert.ok(field() === editor, 'keep the mounted editor while waiting for the queue detail')
  assert.equal(q<HTMLButtonElement>('[data-acp-save-edit]').disabled, true)
  assert.equal(f.input.getDraft(), 'New work')
  const conversation = { ...f.details[f.id], ...updated, queuedPrompts: [row, { ...row, id: crypto.randomUUID() }] }
  await act(async () => { await f.events().dispatchEvent({ type: 'conversation', data: { revision: 2, conversation } }) })
  assert.equal(field().value, 'Revised')
  await f.pushState({ ...f.state, revision: 3, conversations: [{ ...f.conv, revision: 3, queue: undefined }] })
  assert.equal(f.input.getDraft(), 'New work\nRevised')
  assert.deepEqual(f.actions, [{ action: 'queue_edit', id: f.id, itemId: row.id, version: 1, text: 'Revised' }])
})

test('failed native draft recovery keeps a copyable edit after another window removes the row', async t => {
  const f = await withQueue(t, [row])
  ;(f.scope.get('conversation') as any).input.requestDraftInitialization = () => { throw Error('composer unavailable') }
  await act(async () => { qClosest<HTMLButtonElement>('.acp-queue-row [data-primitive="IconEditOutlineRegular"]', 'button').click() })
  const field = q<HTMLTextAreaElement>('.acp-queue-editor textarea')
  await act(async () => { setFieldValue(field, 'Unsaved') })
  await f.pushState({ ...f.state, revision: 2, conversations: [{ ...f.conv, revision: 2, queue: undefined }] })
  assert.equal(document.querySelector<HTMLTextAreaElement>('.acp-queue-row textarea[readonly]')?.value, 'Unsaved')
  assert.deepEqual(f.actions, [])
})

test('a pending question in a newer summary disables steering before the form details arrive', async t => {
  const f = await withQueue(t, [row], { summary: { status: 'running', canSteer: true } })
  assert.ok(document.querySelector('[data-acp-queue-steer]'))
  await f.pushState({ ...f.state, revision: 2, conversations: [{ ...f.conv, revision: 2, pendingQuestion: true }] })
  assert.ok(!document.querySelector('[data-acp-queue-steer]'))
})

test('a delayed enqueue receipt preserves a newer composer draft and only releases submitted attachments', async t => {
  const receipt = deferred()
  const released: string[] = []
  const f = await withQueue(t, [], {
    draft: 'Submit', summary: { status: 'running' },
    onAction: async () => { await receipt.promise; return undefined },
    conversation: {
      releaseDraftAttachments: (values: any[]) => { released.push(...values.map((a: any) => a.id)) },
      fileUploads: { getSnapshot: () => ({ original: { status: 'ready', file: { uri: 'file:///original.txt' } } }) },
    },
  })
  const original = { kind: 'file', id: 'original', file: { name: 'original.txt', type: 'text/plain' } }
  f.setAttachments([original])
  const button = () => q<HTMLButtonElement>('[data-acp-primary][data-submit-mode="queue"]')
  await act(async () => { button().click() })
  assert.equal(f.actions[0].attachments[0].uri, 'file:///original.txt')
  assert.equal(button().disabled, true)
  assert.equal(f.input.getDraft(), 'Submit')
  assert.deepEqual(released, [])
  await act(async () => {
    f.input.setDraft('New work')
    f.setAttachments([original, { ...original, id: 'added' }])
    receipt.resolve()
  })
  assert.equal(f.input.getDraft(), 'New work')
  assert.deepEqual(f.input.state.getSnapshot().attachmentIds, ['added'])
  assert.deepEqual(released, ['original'])
  assert.deepEqual(f.actions.map(a => a.action), ['enqueue'])
})

test('a late conversation controller rejects card sends until ownership is known, then routes by session', async t => {
  const id = CREATED_ID
  const conv = { id, profileId: 'codex', acpSessionId: 'original', status: 'idle', live: true, revision: 1 }
  const { scope, actions } = mountClient(t, { revision: 1, profiles: [{ id: 'codex' }], conversations: [conv], processes: [] })
  const native = t.mock.fn((_ctx: { sessionId: string }, _text: string, _ids: string[], _mode: string) => ({ kind: 'success' }))
  const service = { sendSession: native }
  const send = (sessionId: string) => (scope.get('conversation') as { sendSession(...args: any[]): Promise<any> }).sendSession({ sessionId }, 'Note', [], 'queue')
  scope.removeService('conversation')
  plugin.apply(scope)
  scope.setService('conversation', service)
  assert.equal((await send(id)).kind, 'error') // The first catalog request is still pending.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await send(id)).kind, 'success')
  assert.deepEqual(actions, [{ action: 'prompt', id, text: 'Note' }])
  await send(HERO_BLANK_ID)
  assert.deepEqual(native.mock.calls.map(call => call.arguments[0].sessionId), [HERO_BLANK_ID])
  scope.removeService('conversation')
  assert.equal(service.sendSession, native)
})

test('programmatic follow-ups require all attachments, a live request, and a saved receipt before acceptance', async t => {
  let accepted = 0
  const receipt = deferred()
  const f = await withQueue(t, [], {
    summary: { status: 'running' }, conversation: { sendSession: () => assert.fail('native send') },
    onAction: async () => { await receipt.promise; return undefined },
  })
  const send = (ids: string[], signal?: AbortSignal) =>
    (f.scope.get('conversation') as { sendSession(...args: any[]): Promise<any> })
      .sendSession({ sessionId: f.id }, 'Note', ids, 'queue', signal, () => { accepted++ })
  assert.match((await send(['missing'])).text, /附件/)
  const abort = new AbortController()
  const cancelled = send([], abort.signal)
  abort.abort()
  assert.equal((await cancelled).kind, 'error')
  assert.deepEqual(f.actions, [])
  f.failNextAction('enqueue')
  let result: Promise<any> | undefined
  await act(async () => { result = send([]) })
  assert.equal(accepted, 0)
  await act(async () => { receipt.resolve(); assert.equal((await result!).kind, 'error') })
  assert.equal(accepted, 0)
  await act(async () => { assert.equal((await send([])).kind, 'success') })
  assert.equal(accepted, 1)
  assert.deepEqual((f.actions as any[]).map(a => a.action), ['enqueue', 'enqueue'])
})

test('a native writer awaiting a saved handoff locks both send routes and exposes a localized retry', async t => {
  const id = 'session-37373737-3737-4737-8737-373737373737'
  const conv = {
    id, title: 'Handoff', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'idle', live: true, handoffPending: true, hasSession: true, acpSessionId: 'original',
    pendingPermission: false, cancelling: false, updatedAt: 10, revision: 1,
  }
  const f = mountClient(t, {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }], conversations: [conv], processes: [],
  }, {
    conversation: { sendSession: async () => assert.fail('sent via DSH') },
    onAction: () => Response.json({ ok: false, error: { code: 'handoff-storage', message: 'Storage full' } }, { status: 409 }),
  })
  const input = f.ensureSessionInput(id, 'Keep my draft')
  await act(async () => { plugin.apply(f.scope); f.root.render(h('div', {}, f.renderHeader(id), f.renderInputBar(id), f.renderOverlay())) })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })
  const reason = '接管状态未保存。请检查存储后重试接管。'
  assert.equal(f.blockMap.get(id)?.reason, reason)
  assert.equal(document.querySelector<HTMLButtonElement>('[data-acp-primary]')?.disabled, true)
  assert.deepEqual(await (f.scope.get('conversation') as any).sendSession({ sessionId: id }, 'Hello', [], 'queue'), { kind: 'error', text: reason })
  assert.ok(!f.resolveMenu('sessionHeader', { sessionId: id }).some(item => item.id === 'wake' || item.id === 'disconnect'))
  await act(async () => { q('.acp-readonly-banner [data-acp-release]').click() })
  await act(async () => { q('[data-acp-release-confirm]').click() })
  assert.equal(document.querySelector('.acp-release-error')?.textContent, reason)
  assert.deepEqual(f.actions, [{ action: 'release', id, confirmedDeleteId: null }])
  assert.equal(input.getDraft(), 'Keep my draft')
})

test('a failed resume locks sending while keeping an explicit wake available for retry', async t => {
  const id = 'session-42424242-4242-4242-8242-424242424242'
  const conv = {
    id, title: 'Failed wake', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'error', live: false, hasSession: true, acpSessionId: 'original', canLoadSession: true,
    pendingPermission: false, cancelling: false, updatedAt: 10, revision: 1,
  }
  const f = mountClient(t, {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }], conversations: [conv], processes: [],
  }, { conversation: { ctx: { sessionId: id }, sendSession: async () => assert.fail('sent via DSH') } })
  f.details[id] = { ...conv, lastError: 'session/resume failed', createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  const input = f.ensureSessionInput(id, 'Keep my draft')
  await act(async () => { plugin.apply(f.scope); f.root.render(h('div', {}, f.renderHeader(id), f.renderInputBar(id))) })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })
  assert.equal(document.querySelector('[data-acp-header-badge]')?.getAttribute('data-acp-runtime-summary'), '恢复原 ACP 会话失败')
  assert.equal(document.querySelector<HTMLButtonElement>('[data-acp-primary]')?.disabled, true)
  const response = await (f.scope.get('conversation') as any).sendSession({ sessionId: id }, 'Follow-up', [], 'queue')
  assert.deepEqual(response, { kind: 'error', text: 'session/resume failed' })
  assert.equal(input.getDraft(), 'Keep my draft')
  await f.runMenuAction('sessionHeader', { sessionId: id }, 'wake')
  assert.deepEqual(f.actions, [{ action: 'restart', id }])
})

test('missing remote session keeps history read-only and blocks native and ACP sends until takeover', async t => {
  const id = 'session-88888888-8888-4888-8888-888888888888'
  const conv = {
    id, title: 'Archived ACP', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'starting', live: false, hasSession: false,
    pendingPermission: false, pendingQuestion: false, cancelling: false, updatedAt: 10, revision: 1,
  }
  const native: string[] = []
  const state = {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [conv], processes: [],
  }
  const f = mountClient(t, state, {
    conversation: {
      ctx: { sessionId: id },
      send: async (text: string) => { native.push(text) },
      sendSession: async (_: unknown, text: string) => { native.push(text); return { kind: 'success' } },
    },
  })
  const input = f.ensureSessionInput(id, 'Keep my draft')
  const rerender = () => f.root.render(h('div', {}, f.renderHeader(id), f.renderInputBar(id), f.renderOverlay()))
  await act(async () => { plugin.apply(f.scope); rerender() })
  await act(async () => { await f.events().dispatchEvent(new Event('open')); rerender() })

  const conversation = f.scope.get('conversation') as { send(text: string): Promise<unknown>; sendSession(...args: any[]): Promise<any> }
  assert.equal(f.blockMap.has(id), false)
  await act(async () => {
    const queued = await conversation.sendSession({ sessionId: id }, 'While starting', [], 'queue')
    assert.deepEqual(queued, { kind: 'success' })
  })
  await f.pushState({ ...state, revision: 3, conversations: [{ ...conv, status: 'idle', canLoadSession: false, queue: f.details[id].queue, revision: 3 }] })
  const reason = '无法恢复原远端会话。对话历史已保留，可由 DSH 接管。'
  assert.equal(f.blockMap.get(id)?.reason, reason)
  assert.equal(document.querySelector('.acp-readonly-banner .acp-readonly-lead')?.textContent, reason)
  assert.equal(document.querySelector('[data-acp-header-badge]')?.getAttribute('data-acp-runtime-summary'), '无法恢复原远端会话')
  assert.equal(document.querySelector<HTMLButtonElement>('[data-acp-primary]')?.disabled, true)
  assert.deepEqual(f.resolveMenu('sessionHeader', { sessionId: id }).map(action => action.id), ['release', 'rename'])
  const editor = q('[data-composer-input]')
  editor.focus()
  const enter = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  await act(async () => { editor.dispatchEvent(enter) })
  assert.ok(enter.defaultPrevented)

  for (const mode of ['queue', 'steer']) {
    const result = await conversation.sendSession({ sessionId: id }, 'Follow-up', [], mode, undefined, () => assert.fail('accepted'))
    assert.deepEqual(result, { kind: 'error', text: reason })
  }
  await assert.rejects(conversation.send('Follow-up'), { message: reason })
  assert.deepEqual(native, [])
  assert.deepEqual(f.actions.map(a => a.action), ['enqueue'])
  assert.equal(input.getDraft(), 'Keep my draft')

  assert.equal(document.querySelector('.acp-queue-preview')?.textContent, 'While starting')
  assert.ok(!document.querySelector('.acp-queue-row [data-primitive="IconSendOutlineRegular"]'))
  await act(async () => { qClosest<HTMLButtonElement>('.acp-queue-row [data-primitive="IconTrashOutlineRegular"]', 'button').click() })
  await act(async () => { q('.acp-readonly-banner [data-acp-release]').click() })
  assert.ok(!document.querySelector('.acp-release-delete'))
  await act(async () => { q('[data-acp-release-confirm]').click() })
  assert.deepEqual(f.actions.slice(1), [
    { action: 'queue_remove', id, itemId: f.actions[0].itemId, version: 0 },
    { action: 'release', id, confirmedDeleteId: null },
  ])
  assert.equal(f.blockMap.has(id), false)
  assert.equal(input.getDraft(), 'Keep my draft')
  await conversation.send('Continue with DSH')
  assert.deepEqual(native, ['Continue with DSH'])
})

test('refuses an oversized image before reading it, keeps the draft, and sends one that fits', async t => {
  const id = 'session-99999999-9999-4999-8999-999999999999'
  const conv = {
    id, title: 'Images', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'idle', live: true, hasSession: true, pendingPermission: false, cancelling: false, updatedAt: 10, revision: 1,
  }
  const f = mountClient(t, {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [conv], processes: [],
  })
  f.details[id] = { ...conv, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  const input = f.ensureSessionInput(id, 'See the poster')
  const rerender = () => f.root.render(h('div', {}, f.renderHeader(id), f.renderInputBar(id)))
  const send = async () => {
    await act(async () => { q('[data-acp-primary]').click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); rerender() })
  }
  await act(async () => { plugin.apply(f.scope); rerender() })
  await act(async () => { f.events().dispatchEvent(new Event('open')); rerender() })

  // Not a real Blob, so reading it would fail with another message.
  f.setAttachments([{ id: 'poster', kind: 'image', file: { type: 'image/png', name: 'poster.png', size: 22_500_001 } }])
  await send()
  assert.deepEqual(input.lastNotice, { kind: 'error', text: '单张图片不能超过 22 MB，请缩小后重新发送。' })
  assert.equal(input.getDraft(), 'See the poster')
  assert.deepEqual(f.actions, [])

  f.setAttachments([{ id: 'poster', kind: 'image', file: new window.File(['png'], 'poster.png', { type: 'image/png' }) }])
  await send()
  assert.deepEqual(f.actions, [{
    action: 'prompt', id, text: 'See the poster',
    attachments: [{ type: 'image', mediaType: 'image/png', data: 'cG5n', name: 'poster.png' }],
  }])
  assert.equal(input.getDraft(), '')
})

test('Hero resolves the workspace, global and first enabled ACP agent only on first entry', async t => {
  const profiles = ['first', 'global', 'project'].map(id => ({ id, label: id }))
  const state = { revision: 1, defaultCwd: '/work', profiles, defaultProfileId: 'global', conversations: [], processes: [] }
  const blankIds = [
    'session-00000000-0000-4000-8000-000000000011',
    'session-00000000-0000-4000-8000-000000000012',
    'session-00000000-0000-4000-8000-000000000013',
    'session-00000000-0000-4000-8000-000000000014',
  ]
  const f = mountClient(t, state, {
    byId: Object.fromEntries(blankIds.map(id => [id, { blank: true, cwd: '/work/tree' }])),
    workspaces: [{ workspaceId: 'other', path: '/work/tree' }, { workspaceId: 'project', path: '/work', sessionIds: blankIds }],
  })
  for (const id of blankIds) f.ensureSessionInput(id, '')
  await act(async () => { plugin.apply(f.scope) })
  await f.pushState(state)
  const companion = f.scope.get('acpActiveSession') as { getHeroTarget(): unknown; getAgentRoster(): unknown }
  const open = async (expected: string, blankId: string) => {
    await act(async () => { f.root.render(f.renderHero(blankId)) })
    assert.deepEqual(companion.getHeroTarget(), { kind: 'native' })
    await act(async () => { q('[data-acp-hero-seat]').click() })
    await act(async () => { qa('[data-acp-hero-menu] [role="tab"]')[1]!.click() })
    assert.deepEqual(companion.getHeroTarget(), { kind: 'acp', profileId: expected })
    assert.equal(textOf('[data-acp-hero-menu] [data-current="true"]'), expected)
    await act(async () => { f.root.render(null) })
  }
  await open('global', blankIds[0]!)
  assert.deepEqual(companion.getAgentRoster(), { profiles, defaultProfileId: 'global' })
  let override = 'project'
  f.scope.provide('workspacePresetDefaults', { getAcpProfileId: async (id: string) => id === 'project' ? override : null })
  await open('project', blankIds[1]!)
  override = 'missing'
  await open('global', blankIds[2]!)
  await f.pushState({ ...state, revision: 2, profiles: profiles.slice(0, 1) })
  await open('first', blankIds[3]!)
  assert.deepEqual(f.actions, [])
})

test('Hero displays the preset roster offered by DSH with localized agent mode and custom copy', async t => {
  const state = { revision: 1, defaultCwd: '/work', profiles: [{ id: 'a', label: 'A' }], conversations: [], processes: [] }
  const presets = [{ id: 'ptc', isDefault: true }, { id: 'cordis', description: 'Custom' }]
  const f = mountClient(t, state, {
    byId: { [HERO_BLANK_ID]: { blank: true, cwd: '/work' } },
    remote: { agentPresets: { list: async () => ({ ok: true, value: { presets } }) } },
  })
  f.ensureSessionInput(HERO_BLANK_ID, '')
  f.scope.provide('configForms', { developerTools: { enabled: { getSnapshot: () => false, subscribe: () => () => {} } } })
  f.scope.effect(() => f.scope.locale.register('settings.agentPreset', {
    zh: { presetAgentName: '智能体模式', presetAgentDescription: '使用工具' },
  }))
  await act(async () => { plugin.apply(f.scope) })
  await f.pushState(state)
  await act(async () => { f.root.render(f.renderHero()) })
  const seat = q('[data-acp-hero-seat]')
  assert.match(seat.textContent ?? '', /智能体模式/)
  await act(async () => { seat.click() })
  const rows = qa('[data-acp-hero-menu] [role="menuitem"]')
  assert.deepEqual(rows.map(row => row.textContent), ['智能体模式使用工具', 'cordisCustom'])
})

test('Hero keeps both choices within one blank session and starts the next with defaults', async t => {
  const HERO_BLANK_2 = 'session-00000000-0000-4000-8000-000000000002'
  const failedId = 'session-abababab-abab-4bab-8bab-abababababab'
  const stoppedId = 'session-cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd'
  const state = {
    revision: 1,
    defaultCwd: '/work',
    profiles: [
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude Code' },
    ],
    conversations: [
      {
        id: failedId, title: 'Failed resume', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
        status: 'error', live: false, hasSession: true, canLoadSession: true, lastError: 'session/load failed',
        pendingPermission: false, cancelling: false, updatedAt: 20, revision: 1,
      },
      {
        id: stoppedId, title: 'Stopped no-load', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
        status: 'idle', live: false, hasSession: true, canLoadSession: false,
        pendingPermission: false, cancelling: false, updatedAt: 10, revision: 1,
      },
    ],
    processes: [],
  }

  const f1 = mountClient(t, state, {
    byId: {
      [HERO_BLANK_ID]: { blank: true, cwd: '/work' },
      [HERO_BLANK_2]: { blank: true, cwd: '/work' },
    },
  })
  f1.ensureSessionInput(HERO_BLANK_ID, '')
  f1.ensureSessionInput(HERO_BLANK_2, '')
  f1.ensureSessionInput(failedId, '')
  f1.ensureSessionInput(stoppedId, '')
  await act(async () => { plugin.apply(f1.scope) })
  await act(async () => { f1.events().dispatchEvent(new Event('open')) })
  await f1.pushState(state)
  await act(async () => { f1.root.render(f1.renderHero(HERO_BLANK_ID)) })

  // Default mode is native.
  const seat = () => q('[data-acp-hero-seat]')
  assert.equal(seat().getAttribute('data-acp-hero-seat'), 'native')

  const tabs = () => qa('[data-acp-hero-menu] [role="tab"]')
  const items = () => qa('[data-acp-hero-menu] [role="menuitem"]')
  const click = async (el: HTMLElement) => act(async () => { el.click() })
  await act(async () => { seat().click() })
  assert.equal(tabs().length, 2)
  assert.equal(tabs()[0]!.getAttribute('aria-selected'), 'true')
  assert.equal(items().length, 2)
  assert.ok(items().every(item => !/Claude Code|Codex/.test(item.textContent ?? '')))
  await click(items()[1]!) // Chat
  await click(seat())
  await click(tabs()[1]!)
  assert.deepEqual(items().map(item => item.textContent), ['Codex', 'Claude Code'])
  assert.match(seat().textContent ?? '', /Codex/)
  await click(items()[1]!)
  assert.equal(seat().getAttribute('aria-expanded'), 'false')
  await click(seat())
  await click(tabs()[0]!)
  assert.equal(items()[1]!.getAttribute('data-current'), 'true')
  await click(tabs()[1]!)
  assert.match(seat().textContent ?? '', /Claude Code/)
  await click(seat())

  // Stage button sits inside conversation.input.left before preload.
  const stageChip = q('[data-slot="conversation.input.left"] [data-acp-hero-stage="idle"]')
  await act(async () => { stageChip.click() })
  assert.equal(f1.actions.at(-1)?.action, 'stage')

  // Once staged ready, reload button moves to conversation.hero.options and model selector renders in input.right.
  await f1.pushState({
    ...state,
    revision: 2,
    staged: {
      id: 'staged-1',
      profileId: 'claude',
      profileLabel: 'Claude Code',
      cwd: '/work',
      status: 'ready',
      modeFallback: { preferred: 'auto', selected: 'default' },
      configOptions: [
        { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
        { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'claude-4', options: [{ value: 'claude-4', name: 'Claude 4' }] },
      ],
    },
  })
  await act(async () => { f1.root.render(f1.renderHero(HERO_BLANK_ID)) })
  assert.ok(!document.querySelector('[data-slot="conversation.input.left"] [data-acp-hero-stage]'))
  assert.ok(document.querySelector('[data-acp-hero-stage="loaded"]'))
  assert.ok(document.querySelector('[data-slot="conversation.input.right"] [data-acp-model-trigger]'))
  assert.match(document.querySelector('[data-primitive="Toast"]')?.textContent ?? '', /「自动」不可用.*「默认」.*切换/u)
  await click(seat())
  assert.equal(tabs()[1]!.getAttribute('aria-selected'), 'true')
  assert.equal(items()[1]!.getAttribute('data-current'), 'true')
  await click(tabs()[0]!)
  assert.ok(!f1.actions.some(a => a.action === 'unstage'), 'switching to DSH presets keeps the warm staged client alive')
  ;(f1.scope.get('remote') as any).agentPresets.select = async () => ({ ok: false, error: { message: 'preset locked' } })
  await click(items()[0]!)
  assert.match(textOf('[data-primitive="Toast"]'), /preset locked/)
  await click(seat())
  assert.equal(items()[1]!.getAttribute('data-current'), 'true')
  await click(tabs()[1]!)

  // Recovery strips render in conversation.input.dock and conversation.blocks syncs read-only locks.
  await act(async () => {
    f1.root.render(h('div', {}, f1.renderInputBar(failedId), f1.renderInputBar(stoppedId), f1.renderOverlay()))
  })
  assert.ok(!document.querySelector('[data-acp-release="composer"]'))
  const stripButtons = qa<HTMLButtonElement>('.acp-readonly-actions button')
  assert.equal(stripButtons.length, 2)
  assert.ok(stripButtons.every(btn => btn.hasAttribute('data-acp-release')))
  assert.ok(f1.blockMap.has(failedId))
  assert.ok(f1.blockMap.has(stoppedId))
  await act(async () => { stripButtons[0]!.click() })
  assert.ok(document.querySelector('[data-acp-release-confirm]'))

  // Returning to the same blank session retains its ACP selection.
  await act(async () => { f1.root.render(f1.renderHero(HERO_BLANK_ID)) })
  assert.equal(seat().dataset.acpHeroSeat, 'acp')
  assert.match(seat().textContent ?? '', /Claude Code/)

  // Opening a brand-new blank session starts fresh with defaults.
  await act(async () => { f1.root.render(f1.renderHero(HERO_BLANK_2)) })
  assert.equal(seat().dataset.acpHeroSeat, 'native')
  await click(seat())
  assert.equal(items()[0]!.getAttribute('data-current'), 'true')
  await click(tabs()[1]!)
  assert.match(seat().textContent ?? '', /Codex/)

  // If all profiles disappear, unified Hero seat unregisters cleanly so native AgentPresetSeat takes over.
  await f1.pushState({ ...state, revision: 4, profiles: [] })
  assert.equal(f1.slots.has('conversation.hero.agentPreset'), false)
  assert.equal(f1.slots.has('conversation.hero.options'), false)
})

test('Hero autoLoad stages once per concrete selection without retry loops after cancel, close, failure, or exit', async t => {
  const HERO_BLANK_2 = 'session-00000000-0000-4000-8000-000000000002'
  const profiles = [
    { id: 'codex', label: 'Codex', autoLoad: true },
    { id: 'claude', label: 'Claude Code' },
    { id: 'opencode', label: 'OpenCode', autoLoad: true },
  ]
  let rev = 1
  const makeState = (extra = {}) => ({
    revision: rev,
    defaultCwd: '/work',
    profiles,
    conversations: [],
    processes: [],
    ...extra,
  })

  let isMain = true
  let failStage = false
  let pendingStage: ReturnType<typeof deferred> | undefined = undefined
  let pendingCreate: ReturnType<typeof deferred> | undefined = undefined
  let stageCounter = 0

  const f = mountClient(t, makeState(), {
    byId: {
      [HERO_BLANK_ID]: { blank: true, cwd: '/work' },
      [HERO_BLANK_2]: { blank: true, cwd: '/work' },
    },
    workspaces: [
      { workspaceId: 'ws-1', path: '/work', sessionIds: [HERO_BLANK_ID, HERO_BLANK_2] },
      { workspaceId: 'ws-2', path: '/work-2', sessionIds: [] },
    ],
    useSessionRetainInfo: (selector: (s: { retainedBy: { mainView: number } }) => unknown) => selector({ retainedBy: { mainView: isMain ? 1 : 0 } }),
    onAction: async body => {
      if (body.action === 'stage') {
        if (pendingStage !== undefined) {
          const activeStage = pendingStage
          pendingStage = undefined
          await activeStage.promise
        }
        if (failStage) {
          return Response.json({ ok: false, error: { code: 'launch', message: 'CLI not signed in' } }, { status: 400 })
        }
        stageCounter += 1
        return Response.json({ ok: true, id: `staged-${stageCounter}` })
      }
      if (body.action === 'create' && pendingCreate !== undefined) {
        const activeCreate = pendingCreate
        pendingCreate = undefined
        await activeCreate.promise
      }
      return undefined
    },
  })
  const input1 = f.ensureSessionInput(HERO_BLANK_ID, '')
  f.ensureSessionInput(HERO_BLANK_2, '')

  await act(async () => { plugin.apply(f.scope) })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })
  await f.pushState(makeState())
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_ID)) })

  const stageActions = () => f.actions.filter(a => a.action === 'stage')
  const seat = () => q('[data-acp-hero-seat]')
  const tabs = () => qa('[data-acp-hero-menu] [role="tab"]')
  const items = () => qa('[data-acp-hero-menu] [role="menuitem"]')
  const click = async (el: HTMLElement) => act(async () => { el.click(); await Promise.resolve() })

  // Native default does not auto-stage.
  assert.equal(stageActions().length, 0)

  // 1. Switching to ACP tab selects codex (autoLoad: true) -> auto-stages once.
  await click(seat())
  await click(tabs()[1]!)
  await click(seat())
  assert.deepEqual(stageActions(), [{ action: 'stage', profileId: 'codex', cwd: '/work' }])

  // Simulate ready staged client arriving via SSE -> no duplicate stage.
  rev += 1
  const stagedCodex = {
    id: 'staged-1', profileId: 'codex', profileLabel: 'Codex', cwd: '/work', status: 'ready', configOptions: [],
  }
  await f.pushState(makeState({ staged: stagedCodex }))
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_ID)) })
  assert.equal(stageActions().length, 1)

  // 2. Clicking "Close current client" must NOT immediately re-stage.
  const closeBtn = q('[data-acp-hero-stage="loaded"]')
  await click(closeBtn)
  assert.equal(f.actions.at(-1)?.action, 'unstage')
  rev += 1
  await f.pushState(makeState({ staged: undefined }))
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_ID)) })
  assert.equal(stageActions().length, 1)

  // Manual "Load ACP client" retry remains available after closing.
  const manualLoadBtn = q('[data-acp-hero-stage="idle"]')
  await click(manualLoadBtn)
  assert.equal(stageActions().length, 2)

  // 3. Selecting claude (autoLoad omitted / false) does NOT auto-stage.
  await click(seat())
  await click(items()[1]!) // Claude Code
  assert.equal(stageActions().length, 2)

  // 4. Selecting opencode (autoLoad: true) auto-stages once.
  await click(seat())
  await click(items()[2]!) // OpenCode
  assert.equal(stageActions().length, 3)
  assert.deepEqual(stageActions().at(-1), { action: 'stage', profileId: 'opencode', cwd: '/work' })

  // 5. Staged client crashing / hibernating (SSE clears staged) must NOT retry in a loop.
  rev += 1
  await f.pushState(makeState({
    staged: { id: 'staged-3', profileId: 'opencode', profileLabel: 'OpenCode', cwd: '/work', status: 'ready', configOptions: [] },
  }))
  rev += 1
  await f.pushState(makeState({ staged: undefined }))
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_ID)) })
  assert.equal(stageActions().length, 3)

  // 6. Auto-load failure (CLI missing/unauthenticated) must NOT loop.
  failStage = true
  await click(seat())
  await click(items()[0]!) // Codex
  assert.equal(stageActions().length, 4)
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_ID)) })
  assert.equal(stageActions().length, 4)
  failStage = false

  // 7. Switching back to DSH presets and returning to ACP treats it as a fresh selection -> auto-stages.
  const stageDeferred = deferred()
  pendingStage = stageDeferred
  await click(seat())
  await click(tabs()[0]!)
  await click(tabs()[1]!)
  await click(seat())
  assert.equal(stageActions().length, 5)
  // User manually clicks "Cancel loading ACP client" while staging is in flight -> must NOT immediately re-stage.
  const cancelLoadBtn = q('[data-acp-hero-stage="loading"]')
  await click(cancelLoadBtn)
  assert.equal(f.actions.at(-1)?.action, 'unstage')
  await act(async () => { stageDeferred.resolve(); await Promise.resolve(); await Promise.resolve() })
  rev += 1
  await f.pushState(makeState({ staged: undefined }))
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_ID)) })
  assert.equal(stageActions().length, 5)

  // 8. Changing cwd on the same Hero (workspace/worktree switch) auto-stages for the new cwd.
  await f.setSessionById({
    [HERO_BLANK_ID]: { blank: true, cwd: '/work-2' },
    [HERO_BLANK_2]: { blank: true, cwd: '/work' },
  })
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_ID)) })
  assert.equal(stageActions().length, 6)
  assert.deepEqual(stageActions().at(-1), { action: 'stage', profileId: 'codex', cwd: '/work-2' })

  // 9a. Entering a new blank session without a matching staged client triggers auto-load cleanly.
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_2)) })
  await click(seat())
  await click(tabs()[1]!)
  await click(seat())
  assert.equal(stageActions().length, 7)
  assert.deepEqual(stageActions().at(-1), { action: 'stage', profileId: 'codex', cwd: '/work' })

  // 9b. Entering a new blank session when a matching (profileId, cwd) staged client already exists skips auto-stage,
  // and closing that staged client must NOT immediately re-stage.
  const HERO_BLANK_3 = 'session-00000000-0000-4000-8000-000000000003'
  f.ensureSessionInput(HERO_BLANK_3, '')
  await f.setSessionById({
    [HERO_BLANK_ID]: { blank: true, cwd: '/work-2' },
    [HERO_BLANK_2]: { blank: true, cwd: '/work' },
    [HERO_BLANK_3]: { blank: true, cwd: '/work' },
  })
  rev += 1
  await f.pushState(makeState({
    staged: { id: 'staged-pre', profileId: 'codex', profileLabel: 'Codex', cwd: '/work', status: 'ready', configOptions: [] },
  }))
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_3)) })
  await click(seat())
  await click(tabs()[1]!)
  await click(seat())
  assert.equal(stageActions().length, 7, 'skips auto-stage when matching (profileId, cwd) staged client already exists')
  await click(q('[data-acp-hero-stage="loaded"]'))
  rev += 1
  await f.pushState(makeState({ staged: undefined }))
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_3)) })
  assert.equal(stageActions().length, 7)

  // 10. Non-main view (!isMain) must NOT trigger auto-stage even when Hero target is ACP with a new cwd;
  // returning to main view then triggers it.
  isMain = false
  await f.setSessionById({
    [HERO_BLANK_ID]: { blank: true, cwd: '/work' },
    [HERO_BLANK_2]: { blank: true, cwd: '/work' },
    [HERO_BLANK_3]: { blank: true, cwd: '/work-nonmain' },
  })
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_3)) })
  assert.equal(stageActions().length, 7)
  isMain = true
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_3)) })
  assert.equal(stageActions().length, 8)
  assert.deepEqual(stageActions().at(-1), { action: 'stage', profileId: 'codex', cwd: '/work-nonmain' })

  // 11. Submitting opening prompt (heroBusy: true) must NOT trigger auto-stage.
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_ID)) })
  await click(seat())
  await click(tabs()[1]!)
  await click(seat())
  const countBeforeCreate = stageActions().length
  const createDeferred = deferred()
  pendingCreate = createDeferred
  await act(async () => { input1.setDraft('Launch now'); f.root.render(f.renderHero(HERO_BLANK_ID)) })
  const sendBtn = q('[data-acp-primary]')
  await act(async () => { sendBtn.click(); await Promise.resolve() })
  // Even if cwd shifts while heroBusy is true, auto-stage must stay suppressed.
  await f.setSessionById({
    [HERO_BLANK_ID]: { blank: true, cwd: '/work-during-create' },
    [HERO_BLANK_2]: { blank: true, cwd: '/work' },
    [HERO_BLANK_3]: { blank: true, cwd: '/work-nonmain' },
  })
  await act(async () => { f.root.render(f.renderHero(HERO_BLANK_ID)) })
  assert.equal(stageActions().length, countBeforeCreate)
  await act(async () => { createDeferred.resolve(); await Promise.resolve(); await Promise.resolve() })

  // 12. Empty cwd must NOT trigger auto-stage.
  const fEmptyCwd = mountClient(t, {
    revision: 1, defaultCwd: '', profiles, conversations: [], processes: [],
  }, {
    byId: { [HERO_BLANK_ID]: { blank: true, cwd: '' } },
    workspaces: [],
  })
  fEmptyCwd.ensureSessionInput(HERO_BLANK_ID, '')
  await act(async () => { plugin.apply(fEmptyCwd.scope) })
  await act(async () => { fEmptyCwd.events().dispatchEvent(new Event('open')) })
  await fEmptyCwd.pushState({ revision: 1, defaultCwd: '', profiles, conversations: [], processes: [] })
  await act(async () => { fEmptyCwd.root.render(fEmptyCwd.renderHero(HERO_BLANK_ID)) })
  await click(q('[data-acp-hero-seat]'))
  await click(qa('[data-acp-hero-menu] [role="tab"]')[1]!)
  assert.equal(fEmptyCwd.actions.filter(a => a.action === 'stage').length, 0)
})

test('native contextMenus registers icons, header/sidebar/process actions, and shared rename dialog', async t => {
  const id = 'session-99999999-9999-4999-8999-999999999999'
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{
      id, title: 'Header menu ACP', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
      status: 'idle', live: false, hasSession: true, canLoadSession: true,
      pendingPermission: false, cancelling: false, updatedAt: 10, revision: 1,
    }],
    processes: [{
      id: 'staged-proc', profileId: 'codex', profileLabel: 'Codex', cwd: '/work', startedAt: 1, status: 'idle',
    }],
  })

  await act(async () => {
    plugin.apply(f.scope)
    f.root.render(h('div', {}, f.renderHeader(id), f.renderOverlay()))
  })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })

  const badge = document.querySelector('[data-acp-header-badge="codex"]')
  assert.ok(badge)
  assert.ok(badge.querySelector('[data-primitive="IconAgentPresetOutlineRegular"]'))
  assert.ok(!document.querySelector('[data-acp-header-menu]'))
  const styleText = document.querySelector('style[data-dsh-acp-agents-sessions="true"]')?.textContent ?? ''
  assert.doesNotMatch(styleText, /\.acp-header-menu/u)
  assert.match(styleText, /\.acp-header-badge\s*\{[^}]*height:\s*22px;[^}]*--dsw-alias-fill-tsp-secondary/u)
  assert.match(styleText, /@container\s*\(max-width:\s*540px\)\s*\{\s*\.acp-header-badge\s*\{\s*display:\s*none;?\s*\}\s*\}/u)

  assert.deepEqual(
    f.iconKeys().sort(),
    ['acp.disconnect', 'acp.open', 'acp.release', 'acp.rename', 'acp.wake'],
  )

  const headerActions = f.resolveMenu('sessionHeader', { sessionId: id })
  assert.deepEqual(headerActions.map(item => item.id), ['release', 'wake', 'rename'])
  assert.equal(headerActions[0].separatorBefore, true)
  assert.equal(headerActions[2].separatorBefore, true)
  assert.deepEqual(f.resolveMenu('session', { sessionId: id, displayTitle: 'Header menu ACP' }).map(item => item.id), ['release', 'wake'])
  assert.deepEqual(f.resolveMenu('sessionHeader', { sessionId: 'session-non-acp' }), [])
  await f.runMenuAction('sessionHeader', { sessionId: id }, 'wake')
  assert.deepEqual(f.actions.at(-1), { action: 'restart', id })

  const stagedActions = f.resolveMenu('acpProcess', { processId: 'staged-proc' })
  assert.deepEqual(stagedActions.map(item => item.id), ['disconnect'])
  await f.runMenuAction('acpProcess', { processId: 'staged-proc' }, 'disconnect')
  assert.deepEqual(f.actions.at(-1), { action: 'stop_process', id: 'staged-proc' })

  await f.runMenuAction('sessionHeader', { sessionId: id }, 'rename')
  const input = q<HTMLInputElement>('[data-primitive="Modal"] input')
  assert.equal(input.value, 'Header menu ACP')
  const saveBtn = qa<HTMLButtonElement>('[data-primitive="Modal"] .acp-modal-footer button')[1]!
  await act(async () => { setFieldValue(input, '   ') })
  assert.equal(saveBtn.disabled, true)
  await act(async () => { setFieldValue(input, '  Renamed natively  ') })
  assert.equal(saveBtn.disabled, false)
  await act(async () => { saveBtn.click() })
  assert.deepEqual(f.actions.at(-1), { action: 'rename', id, title: 'Renamed natively' })
  assert.ok(!document.querySelector('[data-primitive="Modal"]'))
})

test('reconciles missing non-released ACP sessions once sessions.list is ready without looping', async t => {
  const activeId = 'session-71717171-7171-4171-8171-717171717171'
  const releasedId = 'session-72727272-7272-4272-8272-727272727272'
  const secondId = 'session-73737373-7373-4373-8373-737373737373'
  const makeConv = (id: string, extra: Record<string, unknown> = {}) => ({
    id, title: id, profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'error', live: false, hasSession: true, pendingPermission: false, cancelling: false,
    updatedAt: 10, revision: 1, ...extra,
  })
  const baseState = {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [makeConv(activeId), makeConv(releasedId, { status: 'released', released: true })], processes: [],
  }

  let restoreOnRefresh = true
  const f = mountClient(t, baseState, {
    listPhase: 'pending', byId: {},
    onRefresh: ({ setById }) => {
      if (restoreOnRefresh) setById({ [activeId]: { running: false } })
    },
  })
  await act(async () => { plugin.apply(f.scope) })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })
  assert.equal(f.nativeRefreshCalls(), 0)

  await f.setSessionListPhase('ready')
  assert.equal(f.nativeRefreshCalls(), 1)
  assert.ok(f.getSessionRow(activeId))

  restoreOnRefresh = false
  await f.setSessionById({})
  assert.equal(f.nativeRefreshCalls(), 2)
  assert.equal(f.getSessionRow(activeId), undefined)

  await f.pushState({ ...baseState, revision: 2 })
  await f.setSessionById({})
  assert.equal(f.nativeRefreshCalls(), 2)

  const fReleased = mountClient(t, {
    ...baseState, conversations: [makeConv(releasedId, { status: 'released', released: true })],
  }, { listPhase: 'ready', byId: {} })
  await act(async () => { plugin.apply(fReleased.scope) })
  await act(async () => { fReleased.events().dispatchEvent(new Event('open')) })
  assert.equal(fReleased.nativeRefreshCalls(), 0)

  let resolveFirst: (() => void) | undefined
  let calls = 0
  const fInFlight = mountClient(t, { ...baseState, conversations: [makeConv(activeId)] }, {
    listPhase: 'ready', byId: {},
    onRefresh: async ({ setById }) => {
      calls += 1
      if (calls === 1) {
        await new Promise<void>(resolve => { resolveFirst = resolve })
        setById({ [activeId]: { running: false } })
      } else {
        setById({ [activeId]: { running: false }, [secondId]: { running: false } })
      }
    },
  })
  await act(async () => { plugin.apply(fInFlight.scope) })
  await act(async () => { fInFlight.events().dispatchEvent(new Event('open')) })
  assert.equal(fInFlight.nativeRefreshCalls(), 1)

  await fInFlight.pushState({ ...baseState, revision: 2, conversations: [makeConv(activeId), makeConv(secondId)] })
  assert.equal(fInFlight.nativeRefreshCalls(), 1)

  await act(async () => { resolveFirst?.(); await Promise.resolve() })
  assert.equal(fInFlight.nativeRefreshCalls(), 2)
  assert.ok(fInFlight.getSessionRow(secondId))
})

test('AcpSessionDialogs keeps release modal open with inline error on failure without firing a toast, closes on retry, and header keeps tooltip after release', async t => {
  const id = 'session-74747474-7474-4474-8474-747474747474'
  const conv = {
    id, title: 'Takeover error check', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'idle', live: true, hasSession: true, pendingPermission: false, cancelling: false, updatedAt: 10, revision: 1,
  }
  const f = mountClient(t, {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [conv], processes: [],
  })
  f.details[id] = { ...conv, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  f.ensureSessionInput(id, '')

  const rerender = () => f.root.render(h('div', {}, f.renderHeader(id), f.renderInputBar(id), f.renderOverlay()))
  await act(async () => { plugin.apply(f.scope); rerender() })
  await act(async () => { f.events().dispatchEvent(new Event('open')); rerender() })

  await f.runMenuAction('sessionHeader', { sessionId: id }, 'release')
  assert.ok(document.querySelector('[data-primitive="Modal"]'))

  f.failNextAction('release', 'Agent preset "broken" failed to load')
  await act(async () => { q('[data-acp-release-confirm]').click() })
  await act(async () => { rerender() })
  assert.ok(document.querySelector('[data-primitive="Modal"]'))
  const errBanner = q('[role="alert"].acp-release-error')
  assert.match(errBanner.textContent ?? '', /Agent preset "broken" failed to load/)
  assert.ok(!document.querySelector('[data-primitive="Toast"]'))

  await act(async () => {
    q('[data-primitive="Modal"] [aria-label="取消"], [data-primitive="Modal"] button').click()
  })
  await f.runMenuAction('sessionHeader', { sessionId: id }, 'release')
  assert.ok(!document.querySelector('[role="alert"].acp-release-error'))

  await act(async () => { q('[data-acp-release-confirm]').click() })
  await act(async () => { rerender() })
  assert.ok(!document.querySelector('[data-primitive="Modal"]'))
  const provenance = document.querySelector('[data-acp-provenance="codex"]')
  assert.ok(provenance)
  assert.equal(provenance.getAttribute('data-acp-runtime-summary'), null)
  assert.equal(provenance.getAttribute('title'), '已由 DSH 接管')
  const tooltip = provenance.closest('[data-primitive="Tooltip"]')
  assert.equal(tooltip?.getAttribute('data-tooltip-label'), '/work · 已由 DSH 接管')
})

test('ReleaseDialog stays safe while submitting and ignores stale settlements after switching dialogs', async t => {
  const idA = 'session-75757575-7575-4575-8575-757575757575'
  const idB = 'session-76767676-7676-4676-8676-767676767676'
  const makeConv = (id: string, title: string) => ({
    id, title, profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'idle', live: true, hasSession: true, pendingPermission: false,
    cancelling: false, updatedAt: 10, revision: 1,
  })
  const convA = makeConv(idA, 'Session A')
  const convB = makeConv(idB, 'Session B')
  const pendingReleases = new Map<string, ReturnType<typeof deferred<Response>>>()
  let stateRef: Record<string, unknown>
  const f = mountClient(t, {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [convA, convB], processes: [],
  }, {
    onAction: body => {
      if (body.action !== 'release') return undefined
      const relDeferred = deferred<Response>()
      pendingReleases.set(body.id, relDeferred)
      return relDeferred.promise
    },
  })
  f.details[idA] = { ...convA, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  f.details[idB] = { ...convB, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  stateRef = {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [convA, convB], processes: [],
  }
  f.ensureSessionInput(idA, '')

  const rerender = () => f.root.render(h('div', {}, f.renderHeader(idA), f.renderInputBar(idA), f.renderOverlay()))
  await act(async () => { plugin.apply(f.scope); rerender() })
  await act(async () => { f.events().dispatchEvent(new Event('open')); rerender() })

  await f.runMenuAction('sessionHeader', { sessionId: idA }, 'release')
  await act(async () => { q('[data-acp-release-confirm]').click() })
  await act(async () => { rerender() })
  const confirmA = q<HTMLButtonElement>('[data-acp-release-confirm]')
  assert.equal(confirmA.disabled, true)
  assert.equal(confirmA.textContent, '正在处理…')
  const cancel = q<HTMLButtonElement>('[data-primitive="Modal"] .acp-modal-footer button')
  assert.equal(cancel.disabled, true)
  await act(async () => {
    cancel.click()
    confirmA.click()
    confirmA.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  assert.ok(document.querySelector('.acp-release-dialog'))
  assert.equal(f.actions.length, 1)
  assert.ok(!document.querySelector('.acp-release-blockers'))
  assert.ok(!document.querySelector('[data-acp-release-force]'))

  await f.runMenuAction('session', { sessionId: idB }, 'release')
  assert.equal(document.querySelector('[data-modal-description]')?.textContent, 'Session B')
  await act(async () => {
    pendingReleases.get(idA)?.resolve(Response.json(
      { ok: false, error: { code: 'session', message: 'stale error from A' } },
      { status: 409 },
    ))
  })
  await act(async () => { rerender() })
  assert.ok(document.querySelector('[data-primitive="Modal"]'))
  assert.ok(!document.querySelector('.acp-release-error'))
  assert.ok(!document.querySelector('[data-primitive="Toast"]'))
  const confirmB = q<HTMLButtonElement>('[data-acp-release-confirm]')
  assert.equal(confirmB.disabled, false)

  await act(async () => { confirmB.click() })
  await f.runMenuAction('sessionHeader', { sessionId: idA }, 'rename')
  assert.equal(document.querySelector<HTMLInputElement>('[data-primitive="Modal"] input')?.value, 'Session A')
  stateRef = {
    ...stateRef,
    revision: 2,
    conversations: [convA, { ...convB, released: true, status: 'released', revision: 2 }],
  }
  f.setState(stateRef)
  await act(async () => { pendingReleases.get(idB)?.resolve(Response.json({ ok: true })) })
  await act(async () => { rerender() })
  assert.equal(document.querySelector<HTMLInputElement>('[data-primitive="Modal"] input')?.value, 'Session A')
})

test('bridges live ACP usage_update into native contextPressure projection and restores it on release and dispose', async t => {
  const id = 'session-77777777-7777-4777-8777-777777777777'
  let nativePressure = { pressureTokens: 3_800_000, projectedTokens: 3_800_000, contextWindow: 1_000_000 }
  const nativeListeners = new Set<() => void>()
  const changedKeys: string[] = []
  const face = {
    getSnapshot: () => nativePressure,
    subscribe(listener: () => void) {
      nativeListeners.add(listener)
      return () => { nativeListeners.delete(listener) }
    },
  }
  const origGetSnapshot = face.getSnapshot
  const projections = {
    faceOf: (key: string) => (key === 'contextPressure' ? face : undefined),
    changed: (key: string) => {
      changedKeys.push(key)
      for (const listener of [...nativeListeners]) listener()
    },
  }
  const sessionProjections = new Map([[id, projections]])
  const conv = {
    id,
    title: 'Usage Session',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'running',
    live: true,
    hasSession: true,
    pendingPermission: false,
    pendingQuestion: false,
    cancelling: false,
    usage: { used: 358_000, size: 1_000_000 },
    updatedAt: 10,
    revision: 1,
  }
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [conv],
    processes: [],
  }, { sessionProjections })
  f.details[id] = {
    ...conv,
    createdAt: 1,
    configOptions: [],
    pendingPermissionRequests: [],
    pendingQuestionRequests: [],
  }
  f.ensureSessionInput(id, '')

  let observed = 0
  const unsub = face.subscribe(() => { observed += 1 })
  const rerender = () => f.root.render(h('div', {}, f.renderInputBar(id)))
  await act(async () => { plugin.apply(f.scope); rerender() })

  assert.ok(!document.querySelector('[data-acp-context-meter]'), 'custom AcpContextMeter is retired')
  assert.deepEqual(face.getSnapshot(), {
    pressureTokens: 358_000,
    projectedTokens: 358_000,
    contextWindow: 1_000_000,
  })
  assert.equal(face.getSnapshot(), face.getSnapshot(), 'snapshot reference stays stable across repeated reads')
  assert.ok(observed >= 1)
  assert.ok(changedKeys.includes('contextPressure'))

  // Mid-turn usage_update refreshes the native projection immediately.
  const observedBeforeUpdate = observed
  await f.pushState({
    revision: 2,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...conv, usage: { used: 412_000, size: 1_000_000 }, revision: 2 }],
    processes: [],
  })
  await act(async () => { rerender() })
  assert.deepEqual(face.getSnapshot(), {
    pressureTokens: 412_000,
    projectedTokens: 412_000,
    contextWindow: 1_000_000,
  })
  assert.ok(observed > observedBeforeUpdate)

  // Releasing ownership ("由 DSH 接管") preserves single-window occupancy (even for legacy
  // released records without releasedPressureTokens) until the first native turn settles.
  await f.pushState({
    revision: 3,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{
      ...conv,
      released: true,
      status: 'released',
      usage: { used: 412_000, size: 1_000_000 },
      releasedPressureTokens: 3_800_000,
      revision: 3,
    }],
    processes: [],
  })
  await act(async () => { rerender() })
  assert.deepEqual(face.getSnapshot(), {
    pressureTokens: 412_000,
    projectedTokens: 412_000,
    contextWindow: 1_000_000,
  })

  // Legacy released summary without releasedPressureTokens also guards against >window pressure.
  await f.pushState({
    revision: 4,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{
      ...conv,
      released: true,
      status: 'released',
      usage: { used: 412_000, size: 1_000_000 },
      revision: 4,
    }],
    processes: [],
  })
  await act(async () => { rerender() })
  assert.deepEqual(face.getSnapshot(), {
    pressureTokens: 412_000,
    projectedTokens: 412_000,
    contextWindow: 1_000_000,
  })

  // Streaming native turn preserves ACP baseline + surface delta under the native model window.
  await f.pushState({
    revision: 5,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{
      ...conv,
      released: true,
      status: 'released',
      usage: { used: 412_000, size: 1_000_000 },
      releasedPressureTokens: 3_800_000,
      revision: 5,
    }],
    processes: [],
  })
  nativePressure = { pressureTokens: 3_800_000, projectedTokens: 3_800_050, contextWindow: 128_000 }
  projections.changed('contextPressure')
  await act(async () => { rerender() })
  assert.deepEqual(face.getSnapshot(), {
    pressureTokens: 412_000,
    projectedTokens: 412_050,
    contextWindow: 128_000,
  })

  // Once the first native DSH turn settles its own single-step usage, delegate directly to host.
  nativePressure = { pressureTokens: 90_000, projectedTokens: 90_000, contextWindow: 128_000 }
  projections.changed('contextPressure')
  await act(async () => { rerender() })
  assert.equal(face.getSnapshot(), nativePressure)
  unsub()
  assert.notEqual(face.getSnapshot, undefined)
  assert.ok(typeof origGetSnapshot === 'function')
})

test('Hero workspace chip transfers ACP selection and draft options while startSession uses target workspace defaults', async t => {
  const WS1_BLANK = 'session-00000000-0000-4000-8000-000000000101'
  const WS2_BLANK = 'session-00000000-0000-4000-8000-000000000102'
  const WS3_BLANK = 'session-00000000-0000-4000-8000-000000000103'
  const modeOpt = {
    id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }],
  }
  const modelOpt = {
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gpt-5',
    options: [{ value: 'gpt-5', name: 'GPT-5' }, { value: 'gpt-5-mini', name: 'GPT-5 Mini' }],
  }
  const effortOpt = {
    id: 'reasoning_effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'low',
    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
  }
  const state = {
    revision: 1,
    defaultCwd: '/ws-1',
    defaultMode: 'last',
    defaultProfileId: 'codex',
    profiles: [
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude Code' },
    ],
    observedOptions: {
      claude: [modeOpt, modelOpt, effortOpt],
    },
    observedCatalogs: {
      claude: {
        models: [{ id: 'gpt-5', name: 'GPT-5' }, { id: 'gpt-5-mini', name: 'GPT-5 Mini' }],
        effortsByModel: {
          'gpt-5': [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
          'gpt-5-mini': [{ id: 'low', name: 'Low' }],
        },
      },
    },
    preferences: {
      claude: { model: 'gpt-5', effort: 'high' },
    },
    conversations: [],
    processes: [],
  }
  const wsDefaults = new Map([
    ['ws-1', { defaultMode: null, agentPreset: null, acpProfileId: null }],
    ['ws-2', { defaultMode: 'native', agentPreset: null, acpProfileId: 'codex' }],
    ['ws-3', { defaultMode: 'acp', agentPreset: null, acpProfileId: 'codex' }],
  ])
  const wsListeners = new Set<(ev: unknown) => void>()
  const f = mountClient(t, state, {
    byId: {
      [WS1_BLANK]: { blank: true, cwd: '/ws-1' },
      [WS2_BLANK]: { blank: true, cwd: '/ws-2' },
      [WS3_BLANK]: { blank: true, cwd: '/ws-3' },
    },
    workspaces: [
      { workspaceId: 'ws-1', path: '/ws-1', sessionIds: [WS1_BLANK] },
      { workspaceId: 'ws-2', path: '/ws-2', sessionIds: [WS2_BLANK] },
      { workspaceId: 'ws-3', path: '/ws-3', sessionIds: [WS3_BLANK] },
    ],
  })
  f.scope.provide('workspacePresetDefaults', {
    getAcpProfileId: async (id: string) => wsDefaults.get(id)?.acpProfileId ?? null,
    getDefaults: async (id: string) => wsDefaults.get(id) ?? { defaultMode: null, agentPreset: null, acpProfileId: null },
    subscribe: (listener: (ev: unknown) => void) => {
      wsListeners.add(listener)
      return () => { wsListeners.delete(listener) }
    },
  })
  const uiWorkspace = f.scope.get('uiWorkspace') as {
    openWorkspace(wsId: string, beforeOpen?: (targetBlank: string) => void): Promise<void>
    startSession(wsId: string): void
  }
  uiWorkspace.openWorkspace = (wsId: string, beforeOpen?: (targetBlank: string) => void) => {
    const targetBlank = wsId === 'ws-2' ? WS2_BLANK : wsId === 'ws-3' ? WS3_BLANK : WS1_BLANK
    beforeOpen?.(targetBlank)
    return Promise.resolve()
  }
  uiWorkspace.startSession = (wsId: string) => {
    uiWorkspace.openWorkspace(wsId, () => {})
  }
  f.ensureSessionInput(WS1_BLANK, '')
  f.ensureSessionInput(WS2_BLANK, '')
  f.ensureSessionInput(WS3_BLANK, '')
  await act(async () => { plugin.apply(f.scope) })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })
  await f.pushState(state)
  await act(async () => { f.root.render(f.renderHero(WS1_BLANK)) })

  const seat = () => q('[data-acp-hero-seat]')
  const tabs = () => qa('[data-acp-hero-menu] [role="tab"]')
  const items = () => qa('[data-acp-hero-menu] [role="menuitem"]')
  const click = async (el: HTMLElement) => act(async () => { el.click(); await Promise.resolve() })

  // Switch to ACP -> Claude Code on ws-1.
  await click(seat())
  await click(tabs()[1]!)
  await click(items()[1]!) // Claude Code
  assert.equal(seat().dataset.acpHeroSeat, 'acp')
  assert.match(seat().textContent ?? '', /Claude Code/)
  assert.deepEqual(f.actions.filter(a => a.action === 'hero_select').at(-1), {
    action: 'hero_select',
    target: { kind: 'acp', profileId: 'claude' },
  })

  // Offline controls appear without preloading any subprocess.
  assert.ok(document.querySelector('[data-slot="conversation.input.left"] [data-acp-hero-stage="idle"]'))
  const modelTrigger = () => q('[data-slot="conversation.input.right"] [data-acp-model-trigger]')
  assert.match(requireAttr(modelTrigger(), 'title'), /GPT-5.*High/)

  // Pick offline mode 'plan' (per-blank-session draft) and offline model 'gpt-5-mini' (persisted preference).
  const modeBtn = qa('[data-slot="conversation.input.left"] button.acp-chip-btn')
    .find(el => el.getAttribute('aria-label')?.includes('默认') || el.textContent?.includes('默认'))
  assert.ok(modeBtn)
  await click(modeBtn)
  await click(findByAttr('data-menu-item', 'mode\u0000plan'))
  assert.equal(f.actions.some(a => a.action === 'stage'), false)

  await click(modelTrigger())
  await click(q('[data-acp-model-drill="model"]'))
  await click(findByAttr('data-menu-item', 'model\u0000gpt-5-mini'))
  assert.deepEqual(f.actions.at(-1), {
    action: 'profile_config', profileId: 'claude', optionId: 'model', value: 'gpt-5-mini',
  })

  // Simulate Hero workspace chip switch from ws-1 -> ws-2 (passing moveDraft as beforeOpen).
  let moved = false
  await act(async () => {
    await uiWorkspace.openWorkspace('ws-2', () => { moved = true })
  })
  assert.equal(moved, true)
  await act(async () => { f.root.render(f.renderHero(WS2_BLANK)) })
  assert.equal(seat().dataset.acpHeroSeat, 'acp')
  assert.match(seat().textContent ?? '', /Claude Code/, 'Hero workspace switch keeps ACP Claude Code selected')
  const modeBtnWs2 = qa('[data-slot="conversation.input.left"] button.acp-chip-btn')
    .find(el => el.textContent?.includes('计划'))
  assert.ok(modeBtnWs2, 'Hero workspace switch carries temporary mode selection')

  // Switching ACP -> DSH presets -> ACP on WS2 keeps the temporary mode selection.
  await click(seat())
  await click(tabs()[0]!)
  await click(tabs()[1]!)
  await click(seat())
  assert.ok(qa('[data-slot="conversation.input.left"] button.acp-chip-btn')
    .some(el => el.textContent?.includes('计划')))

  // Sending the opening prompt forwards preferredOptions: { mode: 'plan' }.
  const input2 = f.ensureSessionInput(WS2_BLANK, 'Hello from ws-2')
  input2.setDraft('Hello from ws-2')
  await act(async () => { f.root.render(f.renderHero(WS2_BLANK)) })
  await click(q('[data-acp-primary]'))
  const created = f.actions.find(a => a.action === 'create')
  assert.equal(created?.profileId, 'claude')
  assert.deepEqual(created?.preferredOptions, { mode: 'plan' })
  assert.equal(input2.getDraft(), '')

  // A brand-new blank session in ws-3 uses ws-3's own defaults (acp · codex) and live subscription updates it.
  await act(async () => { uiWorkspace.startSession('ws-3') })
  await act(async () => { f.root.render(f.renderHero(WS3_BLANK)) })
  assert.equal(seat().dataset.acpHeroSeat, 'acp')
  assert.match(seat().textContent ?? '', /Codex/)
  await act(async () => {
    const next = { defaultMode: 'native', agentPreset: null, acpProfileId: 'codex' }
    wsDefaults.set('ws-3', next)
    for (const listener of wsListeners) listener({ workspaceId: 'ws-3', field: 'defaultMode', value: next })
  })
  assert.equal(seat().dataset.acpHeroSeat, 'native')
})

test('SSE automatic reconnect resets first-frame markers so restarted Host state and detail replace stale snapshots', async t => {
  const convId = 'conv-sse-reconnect'
  const makeConv = (live: boolean) => ({
    id: convId,
    title: 'Reconnect check',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'idle',
    live,
    hasSession: true,
    pendingPermission: false,
    pendingQuestion: false,
    cancelling: false,
    updatedAt: 10,
    revision: 3,
  })
  const makeState = (revision: number, live: boolean) => ({
    revision,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [makeConv(live)],
    processes: [],
  })
  let streamRuns = 0
  const streams: ReturnType<typeof createMockSseStream>[] = []
  const restored = deferred<void>()
  t.mock.method(globalThis, 'fetch', async (rawInput: RequestInfo | URL, init?: RequestInit) => {
    const url = toUrl(rawInput)
    if (url.pathname.endsWith('/state')) return Response.json(makeState(20, true))
    if (url.pathname.endsWith('/conversation')) {
      return Response.json({
        revision: 3,
        conversation: { ...makeConv(true), createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] },
      })
    }
    if (url.pathname.endsWith('/events')) {
      const first = ++streamRuns === 1
      const stream = createMockSseStream(init)
      streams.push(stream)
      queueMicrotask(() => {
        stream.emit('state', makeState(first ? 20 : 4, first))
        stream.emit('conversation', {
          revision: 3,
          conversation: { ...makeConv(first), createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] },
        })
        if (first) stream.close()
        else restored.resolve()
      })
      return stream.response
    }
    return Response.json({ ok: true })
  })

  const { AcpSessionStore } = (await import('../lib/client/session-store.js')) as unknown as typeof SessionStore
  const store = new AcpSessionStore()
  const stop = store.watchConversation(convId)
  try {
    await restored.promise
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(streamRuns, 2)
    assert.equal(store.getSnapshot().state?.revision, 4)
    assert.equal(store.getSnapshot().active?.live, false)
  } finally {
    stop()
    store.dispose()
    for (const s of streams) s.close()
  }
})

test('active session Enter and click route through shell.submit, emit one error toast on failure, and Cmd/Ctrl+Click complements only when canSteer is true', async t => {
  const f = await withQueue(t, [], {
    draft: 'Follow up',
    summary: { status: 'running', canSteer: true },
    conversation: { sendSession: () => assert.fail('native send') },
  })
  const submitCalls: { mode: string; source: string }[] = []
  const notices: string[] = []
  let pendingSubmit = Promise.resolve()
  f.input.submit = (mode: string, source: string) => {
    submitCalls.push({ mode, source })
    const text = f.input.getDraft()
    const attachmentIds = f.input.state.getSnapshot().attachmentIds
    f.input.setPhase('sending')
    f.render()
    pendingSubmit = (f.scope.get('conversation') as { sendSession(...args: any[]): Promise<any> }).sendSession(
      { sessionId: f.id },
      text,
      attachmentIds,
      mode,
      undefined,
      () => { f.input.setDraft('') },
    ).then((result: { kind: string; text?: string }) => {
      if (result.kind === 'error' && result.text) {
        notices.push(result.text)
        f.input.notify('error', result.text)
      }
    }).finally(() => {
      f.input.setPhase('plain')
      f.render()
    })
  }

  // Enter routes through shell.submit and clears draft via accept().
  const editor = q('[data-composer-input]')
  editor.focus()
  const enter = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  await act(async () => { editor.dispatchEvent(enter) })
  await act(async () => { await pendingSubmit; f.render() })
  assert.equal(enter.defaultPrevented, true)
  assert.deepEqual(submitCalls.at(-1), { mode: 'queue', source: 'enter' })
  assert.equal(f.actions.at(-1)?.action, 'enqueue')
  assert.equal(f.input.getDraft(), '')

  // Failure emits one notice via shell.submit and clears store.error so AcpComposerDock does not render a duplicate Toast.
  await act(async () => { f.input.setDraft('Will fail'); f.render() })
  f.failNextAction('enqueue', 'boom')
  await act(async () => { q('[data-acp-primary][data-submit-mode="queue"]').click() })
  await act(async () => { await pendingSubmit; f.render() })
  assert.deepEqual(submitCalls.at(-1), { mode: 'queue', source: 'click' })
  assert.deepEqual(notices, ['boom'])
  assert.equal(f.input.getDraft(), 'Will fail')
  assert.ok(document.querySelector('[data-primitive="Toast"]') == null)

  // Cmd/Ctrl+Click switches to steer when canSteer is true.
  await act(async () => {
    q('[data-acp-primary][data-submit-mode="queue"]')
      .dispatchEvent(new window.MouseEvent('click', { metaKey: true, bubbles: true }))
  })
  await act(async () => { await pendingSubmit; f.render() })
  assert.deepEqual(submitCalls.at(-1), { mode: 'steer', source: 'click' })
  assert.equal(f.actions.at(-1)?.action, 'steer')
  assert.equal(f.input.getDraft(), '')

  // Cmd/Ctrl+Click stays queue when canSteer is false.
  await f.pushState({
    ...f.state,
    revision: 3,
    conversations: [{ ...f.conv, revision: 3, canSteer: false }],
  })
  await act(async () => { f.input.setDraft('No steer'); f.render() })
  assert.equal(q('[data-acp-primary][data-submit-mode="queue"]').hasAttribute('aria-busy'), false)
  await act(async () => {
    q('[data-acp-primary][data-submit-mode="queue"]')
      .dispatchEvent(new window.MouseEvent('click', { ctrlKey: true, bubbles: true }))
  })
  await act(async () => { await pendingSubmit; f.render() })
  assert.deepEqual(submitCalls.at(-1), { mode: 'queue', source: 'click' })
  assert.equal(f.actions.at(-1)?.action, 'enqueue')
})

test('primary follow-up button sets aria-busy only for steerable plain drafts and keeps aria-label stable on modifier hold', async t => {
  const f = await withQueue(t, [], {
    draft: 'Follow up',
    summary: { status: 'running', canSteer: true },
  })
  const followUp = () => q<HTMLButtonElement>('[data-acp-primary][data-submit-mode]')
  const initialLabel = followUp().getAttribute('aria-label')
  assert.equal(followUp().getAttribute('aria-busy'), 'false')
  assert.equal(followUp().getAttribute('data-submit-mode'), 'queue')

  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }))
    f.render()
  })
  assert.equal(followUp().getAttribute('aria-label'), initialLabel)
  assert.equal(followUp().getAttribute('data-submit-mode'), 'queue')
  assert.equal(followUp().getAttribute('aria-busy'), 'false')

  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }))
    f.render()
  })
  assert.equal(followUp().getAttribute('aria-label'), initialLabel)
  assert.equal(followUp().getAttribute('data-submit-mode'), 'queue')

  await act(async () => { f.input.setDraft('/help'); f.render() })
  assert.equal(followUp().hasAttribute('aria-busy'), false)
  assert.notEqual(followUp().getAttribute('aria-label'), initialLabel)

  await act(async () => {
    f.input.setDraft('Follow up')
    f.input.setPhase('sending')
    f.render()
  })
  assert.equal(followUp().getAttribute('aria-busy'), 'true')
  assert.equal(followUp().disabled, true)

  await act(async () => { f.input.setPhase('plain'); f.render() })
  await f.pushState({
    ...f.state,
    revision: 2,
    conversations: [{ ...f.conv, revision: 2, canSteer: false }],
  })
  await act(async () => { f.render() })
  assert.equal(followUp().hasAttribute('aria-busy'), false)
})

test('SSE state frame awaiting queue detail keeps queue dock mounted with locked rows until detail arrives', async t => {
  const f = await withQueue(t, [row], { summary: { status: 'running' } })
  assert.ok(document.querySelector('.acp-queue-dock'))
  assert.equal(document.querySelector('.acp-queue-row .acp-queue-preview')?.textContent, 'Earlier')
  assert.equal(qClosest<HTMLButtonElement>('.acp-queue-row [data-primitive="IconEditOutlineRegular"]', 'button').disabled, false)
  assert.equal(qClosest<HTMLButtonElement>('.acp-queue-row [data-primitive="IconTrashOutlineRegular"]', 'button').disabled, false)
  const steerBtn = qClosest<HTMLButtonElement>('.acp-queue-row [data-primitive="IconSendOutlineRegular"]', 'button')
  assert.equal(steerBtn.disabled, true)
  assert.equal(steerBtn.hasAttribute('data-acp-queue-steer'), false)
  assert.equal(steerBtn.getAttribute('title'), '当前智能体（Codex）未声明运行中插话能力')

  // State frame arrives before conversation detail while editing is undefined.
  const updated = { ...f.conv, revision: 2, queue: { count: 2, revision: crypto.randomUUID() } }
  await f.pushState({ ...f.state, revision: 2, conversations: [updated] })
  assert.ok(document.querySelector('.acp-queue-dock'))
  assert.equal(document.querySelector('.acp-queue-header')?.getAttribute('aria-expanded'), 'false')
  await act(async () => { q('.acp-queue-header').click() })
  assert.equal(document.querySelector('.acp-queue-row .acp-queue-preview')?.textContent, 'Earlier')
  const lockedButtons = qa<HTMLButtonElement>('.acp-queue-row button.acp-queue-action')
  assert.ok(lockedButtons.length > 0)
  assert.ok(lockedButtons.every(btn => btn.disabled))

  const secondRow = { ...row, id: crypto.randomUUID(), text: 'Later' }
  const conversation = { ...f.details[f.id], ...updated, queuedPrompts: [row, secondRow] }
  await act(async () => { await f.events().dispatchEvent({ type: 'conversation', data: { revision: 2, conversation } }) })
  assert.equal(document.querySelectorAll('.acp-queue-row').length, 2)
  assert.equal(qClosest<HTMLButtonElement>('.acp-queue-row [data-primitive="IconEditOutlineRegular"]', 'button').disabled, false)
  assert.equal(qClosest<HTMLButtonElement>('.acp-queue-row [data-primitive="IconTrashOutlineRegular"]', 'button').disabled, false)
  assert.equal(qClosest<HTMLButtonElement>('.acp-queue-row [data-primitive="IconSendOutlineRegular"]', 'button').disabled, true)

  // Clearing queue count unmounts the dock.
  await f.pushState({ ...f.state, revision: 3, conversations: [{ ...f.conv, revision: 3, queue: undefined }] })
  assert.ok(document.querySelector('.acp-queue-dock') == null)
})

test('normal end_turn during attachment encoding falls back to prompt while cancelled rejects with queueChanged', async t => {
  let readerDeferred: ReturnType<typeof deferred<void>> | undefined
  const OrigFileReader = globalThis.FileReader
  globalThis.FileReader = class extends OrigFileReader {
    override readAsDataURL(file: Blob) {
      const start = () => super.readAsDataURL(file)
      if (readerDeferred) readerDeferred.promise.then(start)
      else start()
    }
  }
  t.after(() => { globalThis.FileReader = OrigFileReader })

  const f = await withQueue(t, [], {
    draft: 'After turn',
    summary: { status: 'running' },
    conversation: { sendSession: () => assert.fail('native send') },
  })
  let accepted = 0
  f.setAttachments([{ id: 'img-1', kind: 'image', file: new window.File(['x'], 'a.png', { type: 'image/png' }) }])
  readerDeferred = deferred<void>()
  const okPromise = (f.scope.get('conversation') as { sendSession(...args: any[]): Promise<any> }).sendSession(
    { sessionId: f.id },
    'After turn',
    ['img-1'],
    'queue',
    undefined,
    () => { accepted += 1 },
  )
  await f.pushState({
    ...f.state,
    revision: 2,
    conversations: [{ ...f.conv, revision: 2, status: 'idle', stopReason: 'end_turn', queue: undefined }],
  })
  await act(async () => {
    readerDeferred!.resolve()
    const result = await okPromise
    assert.deepEqual(result, { kind: 'success' })
  })
  assert.equal(accepted, 1)
  assert.equal(f.actions.at(-1)?.action, 'prompt')

  await f.pushState({
    ...f.state,
    revision: 3,
    conversations: [{ ...f.conv, revision: 3, status: 'running', stopReason: undefined }],
  })
  f.setAttachments([{ id: 'img-2', kind: 'image', file: new window.File(['y'], 'b.png', { type: 'image/png' }) }])
  await act(async () => { f.input.setDraft('Keep draft'); f.render() })
  readerDeferred = deferred<void>()
  const cancelPromise = (f.scope.get('conversation') as { sendSession(...args: any[]): Promise<any> }).sendSession(
    { sessionId: f.id },
    'Keep draft',
    ['img-2'],
    'queue',
    undefined,
    () => { accepted += 1 },
  )
  await f.pushState({
    ...f.state,
    revision: 4,
    conversations: [{ ...f.conv, revision: 4, status: 'idle', stopReason: 'cancelled', queue: undefined }],
  })
  await act(async () => {
    readerDeferred!.resolve()
    const result = await cancelPromise
    assert.equal(result.kind, 'error')
    assert.match(result.text ?? '', /队列已变化/)
  })
  assert.equal(accepted, 1)
  assert.equal(f.actions.length, 1)
  assert.equal(f.input.getDraft(), 'Keep draft')
})

test('fallback clearSubmittedDraft retains a suffix typed while the request is in flight', async t => {
  const receipt = deferred()
  const f = await withQueue(t, [], {
    draft: 'Sent',
    onAction: async () => { await receipt.promise; return undefined },
  })
  await act(async () => { q('[data-acp-primary]').click() })
  assert.equal(f.input.getDraft(), 'Sent')
  await act(async () => {
    f.input.setDraft('Sent more text')
    receipt.resolve()
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); f.render() })
  assert.equal(f.input.getDraft(), ' more text')
})

test('AcpSessionStore.enqueue delegates to prompt on normal idle and refuses cancelled idle', async t => {
  const convId = 'conv-enqueue-idle'
  const posted: { action: string }[] = []
  let stopReason = 'end_turn'
  const makeState = (rev: number) => ({
    revision: rev,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{
      id: convId,
      title: 'Idle enqueue',
      profileId: 'codex',
      profileLabel: 'Codex',
      cwd: '/work',
      status: 'idle',
      stopReason,
      live: true,
      hasSession: true,
      pendingPermission: false,
      pendingQuestion: false,
      cancelling: false,
      updatedAt: 10,
      revision: rev,
    }],
    processes: [],
  })
  t.mock.method(globalThis, 'fetch', async (rawInput: RequestInfo | URL, init?: RequestInit) => {
    const url = toUrl(rawInput)
    if (url.pathname.endsWith('/state')) return Response.json(makeState(stopReason === 'end_turn' ? 1 : 2))
    if (url.pathname.endsWith('/conversation')) {
      const s = makeState(stopReason === 'end_turn' ? 1 : 2)
      return Response.json({
        revision: s.revision,
        conversation: { ...s.conversations[0], createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] },
      })
    }
    if (url.pathname.endsWith('/events')) return createMockSseStream(init).response
    if (url.pathname.endsWith('/action')) {
      posted.push(JSON.parse(String(init?.body)))
      return Response.json({ ok: true })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })
  const { AcpSessionStore } = (await import('../lib/client/session-store.js')) as unknown as typeof SessionStore
  const store = new AcpSessionStore()
  const stop = store.watchConversation(convId)
  try {
    await store.refresh()
    assert.equal(await store.enqueue('Follow up', convId), true)
    assert.equal(posted.length, 1)
    assert.equal(posted[0]?.action, 'prompt')

    stopReason = 'cancelled'
    await store.refresh()
    assert.equal(await store.enqueue('Blocked', convId), false)
    assert.equal(posted.length, 1)
  } finally {
    stop()
    store.dispose()
  }
})

test('running primary button keeps single posture, shows stop while sending or cancelling, and renders native spinner and scaled resume icon', async t => {
  const f = await withQueue(t, [row], { summary: { status: 'running', canSteer: true } })
  const stopBtn = () => document.querySelector<HTMLButtonElement>('[data-acp-primary-stop]')
  const followUpBtn = () => document.querySelector<HTMLButtonElement>('[data-acp-primary][data-submit-mode]')

  // Empty running draft shows only Stop.
  assert.ok(stopBtn())
  assert.ok(followUpBtn() == null)

  // Non-empty draft transitions to single Send/Queue button without side-by-side Stop.
  await act(async () => { f.input.setDraft('Follow up'); f.render() })
  assert.ok(stopBtn() == null)
  assert.ok(followUpBtn())

  // Active follow-up submission shows Stop alongside disabled spinning Send button with circular arc SVG.
  await act(async () => { f.input.setPhase('sending'); f.render() })
  assert.ok(stopBtn())
  assert.equal(followUpBtn()?.disabled, true)
  const spinner = followUpBtn()?.querySelector('svg.acp-spin-icon')
  assert.ok(spinner?.querySelector('circle'))
  assert.ok(spinner?.querySelector('path'))

  // Cancelling keeps clickable red force-stop even when a draft is present.
  await act(async () => { f.input.setPhase('plain'); f.render() })
  await f.pushState({ ...f.state, revision: 2, conversations: [{ ...f.conv, revision: 2, cancelling: true }] })
  assert.ok(stopBtn()?.hasAttribute('data-force-stop'))
  assert.equal(stopBtn()?.disabled, false)
  assert.ok(followUpBtn() == null)

  // Idle empty queue resume button scales the play glyph via .acp-continue-icon.
  await act(async () => { f.input.setDraft(''); f.render() })
  await f.pushState({ ...f.state, revision: 3, conversations: [{ ...f.conv, revision: 3, status: 'idle', cancelling: false }] })
  assert.ok(document.querySelector('[data-acp-resume-queue] .acp-continue-icon'))
})

test('queue dock renders 1-item headerless strip, 2-item default-collapsed header with reset, and keeps review rows open during awaitingDetail', async t => {
  const second = { ...row, id: crypto.randomUUID(), text: 'Second' }
  const f = await withQueue(t, [row], { summary: { status: 'running', canSteer: true } })

  // 1-item strip has no header, shows leading queue glyph on the single row, and list is visible.
  assert.ok(document.querySelector('.acp-queue-header') == null)
  assert.equal(q('.acp-queue-list').hidden, false)
  assert.ok(document.querySelector('.acp-queue-row .acp-queue-lead [data-primitive="IconQueueOutlineRegular"]'))

  // 2-item queue shows count header collapsed by default and toggles open on click.
  const twoState = { ...f.conv, revision: 2, queue: { count: 2, revision: crypto.randomUUID() } }
  const twoDetail = { ...f.details[f.id], ...twoState, queuedPrompts: [row, second] }
  await f.pushState({ ...f.state, revision: 2, conversations: [twoState] })
  await act(async () => { await f.events().dispatchEvent({ type: 'conversation', data: { revision: 2, conversation: twoDetail } }) })
  const header = () => document.querySelector<HTMLButtonElement>('.acp-queue-header')
  assert.equal(header()?.getAttribute('aria-expanded'), 'false')
  assert.equal(q('.acp-queue-list').hidden, true)
  await act(async () => { header()?.click() })
  assert.equal(header()?.getAttribute('aria-expanded'), 'true')
  assert.equal(q('.acp-queue-list').hidden, false)

  // Draining to 0 resets collapsed state for the next multi-item queue.
  await f.pushState({ ...f.state, revision: 3, conversations: [{ ...f.conv, revision: 3, queue: undefined }] })
  assert.ok(document.querySelector('.acp-queue-dock') == null)
  const againState = { ...f.conv, revision: 4, queue: { count: 2, revision: crypto.randomUUID() } }
  const againDetail = { ...f.details[f.id], ...againState, queuedPrompts: [row, second] }
  await f.pushState({ ...f.state, revision: 4, conversations: [againState] })
  await act(async () => { await f.events().dispatchEvent({ type: 'conversation', data: { revision: 4, conversation: againDetail } }) })
  assert.equal(header()?.getAttribute('aria-expanded'), 'false')
  assert.equal(q('.acp-queue-list').hidden, true)

  // A review row preserved in visibleItems keeps the dock expanded during awaitingDetail.
  const reviewRow = { ...row, state: 'review' }
  const reviewState = { ...f.conv, revision: 5, queue: { count: 2, revision: crypto.randomUUID() } }
  const reviewDetail = { ...f.details[f.id], ...reviewState, queuedPrompts: [reviewRow, second] }
  await f.pushState({ ...f.state, revision: 5, conversations: [reviewState] })
  await act(async () => { await f.events().dispatchEvent({ type: 'conversation', data: { revision: 5, conversation: reviewDetail } }) })
  assert.equal(header()?.getAttribute('aria-expanded'), 'true')
  assert.equal(header()?.disabled, true)
  const nextCountState = { ...f.conv, revision: 6, queue: { count: 3, revision: crypto.randomUUID() } }
  await f.pushState({ ...f.state, revision: 6, conversations: [nextCountState] })
  assert.equal(header()?.getAttribute('aria-expanded'), 'true')
  assert.equal(header()?.disabled, true)
  assert.equal(q('.acp-queue-list').hidden, false)
})

test('optimistic queue echo renders sending row immediately, shows header status when collapsed, and clears on receipt or error', async t => {
  let echoDeferred = deferred<void>()
  const f = await withQueue(t, [], {
    draft: 'Echoed',
    summary: { status: 'running' },
    onAction: async body => {
      if (body.action === 'enqueue') await echoDeferred.promise
      return undefined
    },
  })

  await act(async () => { q('[data-acp-primary][data-submit-mode="queue"]').click() })
  const echo = q('[data-submission-echo]')
  assert.equal(echo.querySelector('.acp-queue-preview')?.textContent, 'Echoed')
  assert.equal(echo.querySelector('.acp-queue-header-status')?.textContent, 'queue.sending')
  assert.ok(qa<HTMLButtonElement>('button.acp-queue-action', echo).every(btn => btn.disabled))
  assert.ok(document.querySelector('.acp-queue-header') == null)

  // Resolving enqueue replaces the optimistic echo with the server row cleanly.
  await act(async () => { echoDeferred.resolve() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); f.render() })
  assert.ok(document.querySelector('[data-submission-echo]') == null)
  assert.equal(document.querySelectorAll('.acp-queue-row').length, 1)

  // Second in-flight enqueue turns into a 2-item collapsed header showing sending status.
  echoDeferred = deferred<void>()
  await act(async () => { f.input.setDraft('Second echo'); f.render() })
  f.failNextAction('enqueue', 'queue failed')
  await act(async () => { q('[data-acp-primary][data-submit-mode="queue"]').click() })
  assert.equal(document.querySelector('.acp-queue-header')?.getAttribute('aria-expanded'), 'false')
  assert.equal(document.querySelector('.acp-queue-header .acp-queue-header-status')?.textContent, 'queue.sending')

  // Failure removes the optimistic echo and leaves only the first server row.
  await act(async () => { echoDeferred.resolve() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); f.render() })
  assert.ok(document.querySelector('.acp-queue-header') == null)
  assert.ok(document.querySelector('[data-submission-echo]') == null)
  assert.equal(document.querySelectorAll('.acp-queue-row').length, 1)
})

test('queue dock uses [Edit, Remove, Send/Steer] and [Save, Cancel] order, renders user text slot, and shows specific disabled steer reasons', async t => {
  const slotCalls: { name: string; input: any }[] = []
  const f = await withQueue(t, [row], {
    summary: { status: 'running', canSteer: false },
    renderFactorySlot: (name: string, input: any) => {
      slotCalls.push({ name, input })
      return h('span', { 'data-user-text-slot': '' }, `slot:${input.text}`)
    },
  })

  // renderFactorySlot('conversation.user.text', ...) is used for preview text.
  assert.deepEqual(slotCalls[0], {
    name: 'conversation.user.text',
    input: {
      text: 'Earlier',
      facts: { collapseWhitespace: true, trimWhitespace: true },
      interactive: false,
      ellipsis: true,
    },
  })
  assert.equal(document.querySelector('[data-user-text-slot]')?.textContent, 'slot:Earlier')

  // Normal action order is [Edit, Remove, Send/Steer].
  const icons = () => qa('.acp-queue-row .acp-queue-action [data-primitive]')
    .map(el => el.getAttribute('data-primitive'))
  assert.deepEqual(icons(), ['IconEditOutlineRegular', 'IconTrashOutlineRegular', 'IconSendOutlineRegular'])

  // Unsupported agent advertises steerUnsupported title without data-acp-queue-steer.
  const disabledSteer = () => qClosest<HTMLButtonElement>('.acp-queue-row [data-primitive="IconSendOutlineRegular"]', 'button')
  assert.equal(disabledSteer().disabled, true)
  assert.equal(disabledSteer().hasAttribute('data-acp-queue-steer'), false)
  assert.equal(disabledSteer().getAttribute('title'), '当前智能体（Codex）未声明运行中插话能力')

  // Pending interaction overrides title to steerBlockedInteraction even when canSteer is true.
  await f.pushState({
    ...f.state,
    revision: 2,
    conversations: [{ ...f.conv, revision: 2, canSteer: true, pendingPermission: true }],
  })
  assert.equal(disabledSteer().disabled, true)
  assert.equal(disabledSteer().hasAttribute('data-acp-queue-steer'), false)
  assert.equal(disabledSteer().getAttribute('title'), '请先处理待审批请求或待回答问题')

  // Editing action order is [Save, Cancel].
  await act(async () => { qClosest<HTMLButtonElement>('.acp-queue-row [data-primitive="IconEditOutlineRegular"]', 'button').click() })
  assert.deepEqual(icons(), ['IconCheckOutlineRegular', 'IconCloseOutlineRegular'])
})
