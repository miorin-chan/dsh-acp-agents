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
if (!window.PointerEvent) {
  window.PointerEvent = window.MouseEvent as unknown as typeof window.PointerEvent
}
Object.defineProperties(document.documentElement, { clientWidth: { value: 900 }, clientHeight: { value: 700 } })
const { createRoot } = await import('react-dom/client')
const el = (selector: string) => document.querySelector(selector) as HTMLElement | null
const click = (node: Element) => act(async () => { (node as HTMLElement).click() })
const realPointerClick = (node: Element) => act(async () => {
  node.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
})
const escape = () => act(async () => {
  document.activeElement?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
})
const setValue = (input: HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const pressEnter = (input: HTMLTextAreaElement, shiftKey = false) => act(async () => {
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true }))
})

function questionRequest(requestId: string, at: number, questions: readonly Record<string, unknown>[], title = `Question ${requestId}`) {
  return {
    requestId,
    at,
    title,
    questionCount: questions.length,
    message: title,
    questions,
  }
}

const sampleQuestions = [
  {
    kind: 'select',
    id: 'layout',
    header: 'Layout',
    question: 'Choose folder layout',
    options: [
      { value: 'flat', label: 'Flat', recommended: true, description: 'One level' },
      { value: 'nested', label: 'Nested' },
    ],
    multiSelect: false,
    allowCustom: true,
    required: true,
  },
  {
    kind: 'number',
    id: 'port',
    header: 'Port',
    question: 'Enter server port',
    integer: true,
    required: true,
  },
  {
    kind: 'boolean',
    id: 'confirm',
    header: 'Cache',
    question: 'Enable cache?',
    required: false,
  },
]

function makeConv(
  id: string,
  qReqs: readonly Record<string, unknown>[],
  pReqs: readonly string[] = [],
) {
  return {
    id,
    title: `Title ${id}`,
    profileId: 'antigravity',
    profileLabel: 'Antigravity',
    cwd: '/work',
    live: true,
    status: 'running',
    createdAt: 10,
    updatedAt: 15,
    revision: 1,
    cancelling: false,
    hasSession: true,
    pendingPermission: pReqs.length > 0,
    pendingPermissions: pReqs.map((requestId, n) => ({ requestId, at: 20 + n, title: `Perm ${requestId}` })),
    pendingQuestion: qReqs.length > 0,
    pendingQuestions: qReqs.map(q => ({
      requestId: q.requestId,
      at: q.at,
      title: q.title,
      questionCount: (q.questions as readonly unknown[]).length,
    })),
  }
}

function makeChild(conv: { id: string; profileId: string; profileLabel: string; cwd: string }) {
  return {
    id: `child-${conv.id}`,
    conversationId: conv.id,
    profileId: conv.profileId,
    profileLabel: conv.profileLabel,
    cwd: conv.cwd,
    status: 'running',
    startedAt: 8,
  }
}

async function mount(t: test.TestContext, options: { withHub?: boolean } = {}) {
  document.body.innerHTML = '<button id="row">row</button><div id="root"></div>'
  const root = createRoot(el('#root')!)
  const composerRegs = new Map<number, { priority: number; select: (arg: unknown) => unknown; component: (props: unknown) => unknown }>()
  const dockSlots = new Map<string, (props: unknown) => unknown>()
  const labels: Record<string, Record<string, string>> = {}
  const effects: (() => void)[] = []
  const actions: unknown[] = []
  const pendingRegistrations: { sessionId: string; item: Record<string, unknown> }[] = []
  let source: {
    items: { getSnapshot: () => readonly Record<string, unknown>[] }
    onActivate: (id: string, ctx: unknown) => void
    renderOverlay: (ctx: unknown) => unknown
  } | undefined
  let events: EventTarget | undefined
  let disconnect: (() => void) | undefined
  let registered = false
  let seq = 0

  let convs = [
    makeConv('a', [questionRequest('q1', 10, sampleQuestions), questionRequest('q2', 11, [sampleQuestions[2]!])]),
    makeConv('b', [questionRequest('qb1', 12, [sampleQuestions[0]!])], ['pb1']),
  ]
  const detailsById = new Map<string, readonly Record<string, unknown>[]>([
    ['a', [questionRequest('q1', 10, sampleQuestions), questionRequest('q2', 11, [sampleQuestions[2]!])]],
    ['b', [questionRequest('qb1', 12, [sampleQuestions[0]!])]],
  ])
  let state = {
    revision: 1,
    conversations: convs,
    processes: convs.map(makeChild),
    defaultCwd: '/work',
    profiles: [{ id: 'antigravity', label: 'Antigravity' }],
  }

  t.mock.method(globalThis, 'fetch', async (url: URL, init?: RequestInit) => {
    if (url.pathname.endsWith('/state')) return Response.json(state)
    if (url.pathname.endsWith('/conversation')) {
      const id = url.searchParams.get('id')!
      const conv = convs.find(item => item.id === id)!
      return Response.json({
        revision: conv.revision,
        conversation: {
          ...conv,
          configOptions: [],
          pendingPermissionRequests: conv.pendingPermissions.map(p => ({
            ...p,
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          })),
          pendingQuestionRequests: detailsById.get(id) ?? [],
        },
      })
    }
    assert.ok(url.pathname.endsWith('/action'))
    actions.push(JSON.parse(String(init?.body)))
    return Response.json({ ok: true })
  })

  globalThis.EventSource = class extends EventTarget {
    closed = false
    constructor() { super(); events = this }
    close() { this.closed = true }
  } as unknown as typeof EventSource

  const hub = {
    version: 1,
    registerSource(feed: typeof source) {
      source = feed
      registered = true
      return () => { registered = false }
    },
  }
  const uiSession = {
    registerPendingInteraction(_priority: () => number) {
      return (item: Record<string, unknown>) => {
        pendingRegistrations.push({ sessionId: String(item.sessionId), item })
        return () => {
          const idx = pendingRegistrations.findIndex(entry => entry.item === item)
          if (idx >= 0) pendingRegistrations.splice(idx, 1)
        }
      }
    },
  }
  const bind = (ns: string) => (key: string, args?: Record<string, unknown>) =>
    (labels[ns]?.[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(args?.[k] ?? `{${k}}`))
  const scope = {
    locale: {
      bind,
      getLocale: () => ({ active: 'en' }),
      register(ns: string, locales: Record<string, Record<string, string>>) {
        labels[ns] = locales.en ?? {}
        return () => {}
      },
    },
    slots: {
      inject: (_: unknown, install: () => void) => install(),
      register(meta: { name: string; priority?: number; select: (arg: unknown) => unknown }, component: (props: unknown) => unknown) {
        if (meta.name === 'conversation.composer') {
          const token = ++seq
          composerRegs.set(token, { priority: meta.priority ?? 0, select: meta.select, component })
          return () => { composerRegs.delete(token) }
        }
        if (meta.name === 'conversation.composer.dock' || meta.name === 'conversation.input.dock') {
          dockSlots.set(meta.name, component)
          return () => { dockSlots.delete(meta.name) }
        }
        return () => {}
      },
    },
    layout: { selectPanel: () => {} },
    get(name: string) {
      if (name === 'uiSession') return uiSession
      if (name === 'uiWorkspace') return { openSession: () => {} }
      if (name === 'sessions') return { list: { getSnapshot: () => ({ byId: { a: {}, b: {} } }) }, async refresh() {} }
      return undefined
    },
    effect: (install: () => () => void) => effects.push(install()),
    inject([name]: string[], callback: (ctx: unknown) => void) {
      if (name === 'layout') callback(scope)
      if (name === 'sidebarActivityHub' && options.withHub) {
        callback({ get: () => hub, effect: (install: () => () => void) => { disconnect = install() } })
      }
    },
  }
  const context = { rowElement: el('#row'), event: new window.MouseEvent('click'), closePopover() {}, focusHeading() {} }
  const renderComposer = (sessionId: string) => {
    for (const reg of [...composerRegs.values()].sort((x, y) => x.priority - y.priority)) {
      const matched = reg.select({ sessionId })
      if (matched !== null) return h(reg.component as never, { matched } as never)
    }
    return null
  }
  const render = (sessionId = 'a') => {
    const ComposerDock = dockSlots.get('conversation.composer.dock')
    const InputDock = dockSlots.get('conversation.input.dock')
    root.render(h('div', {},
      ComposerDock ? h(ComposerDock as never, { sessionId } as never) : null,
      InputDock ? h(InputDock as never, { sessionId } as never) : null,
      renderComposer(sessionId),
      registered && source ? h(source.renderOverlay as never, context as never) : null,
    ))
  }

  t.after(async () => {
    await act(async () => root.unmount())
    disconnect?.()
    for (const stop of effects.reverse()) stop()
    localStorage.clear()
    delete (globalThis as { EventSource?: unknown }).EventSource
  })

  await act(async () => { plugin.apply(scope as never); render('a') })
  await act(async () => { events!.dispatchEvent(new Event('open')); render('a') })
  await act(async () => { events!.dispatchEvent(new MessageEvent('state', { data: JSON.stringify(state) })); render('a') })

  return {
    source: () => source,
    actions,
    pendingRegistrations,
    labels: labels.acpSessions ?? {},
    render,
    open: (id: string) => act(async () => source!.onActivate(id, context)),
    update: (nextConvs: typeof convs, nextDetails: Map<string, readonly Record<string, unknown>[]>) => act(async () => {
      convs = nextConvs
      detailsById.clear()
      for (const [k, v] of nextDetails) detailsById.set(k, v)
      state = { ...state, revision: state.revision + 1, conversations: convs, processes: convs.map(makeChild) }
      events!.dispatchEvent(new MessageEvent('state', { data: JSON.stringify(state) }))
      render('a')
    }),
  }
}

test('standalone AcpQuestionDock auto-advances single-select, minimizes to input-dock reopen strip, validates integers, and submits answers', async t => {
  const f = await mount(t, { withHub: false })
  const dock = () => el('[data-acp-question-dock="q1"]')
  assert.ok(dock())
  assert.ok(!el('.diu-notice'))

  // Pending interaction publishes plain question token for 'a' and approval wins over question for 'b'.
  const tokenA = f.pendingRegistrations.find(entry => entry.sessionId === 'a')
  const tokenB = f.pendingRegistrations.find(entry => entry.sessionId === 'b')
  assert.equal(tokenA?.item.kind, 'question')
  assert.equal(tokenA?.item.key, 'acp-question:a:q1')
  assert.equal(tokenB?.item.kind, 'approval')

  // Step 1: clicking a single-select option auto-advances to the integer question.
  const firstOpt = dock()!.querySelectorAll('button.acp-question-option')[0]!
  await click(firstOpt)
  assert.match(dock()!.querySelector('.acp-question-prompt')?.textContent ?? '', /Enter server port/)

  // Minimizing unmounts the temporary composer overlay and shows the reopen strip in conversation.input.dock.
  const minBtn = dock()!.querySelector('.acp-question-header-actions button') as HTMLButtonElement
  await click(minBtn)
  await act(async () => { f.render('a') })
  assert.ok(!dock())
  const reopen = el('[data-acp-question-reopen="q1"]')
  assert.ok(reopen)
  const reopenBtn = reopen.querySelector('button') as HTMLButtonElement
  assert.equal(reopenBtn.getAttribute('aria-label'), f.labels.questionReopen)
  await click(reopenBtn)
  await act(async () => { f.render('a') })
  assert.ok(dock())

  // Step 2: invalid integer renders localized error immediately and disables next; valid integer advances on Enter.
  const intInput = dock()!.querySelector('textarea.acp-question-field-input') as HTMLTextAreaElement
  const primary = () => dock()!.querySelector('.acp-question-footer-actions button:last-child') as HTMLButtonElement
  await setValue(intInput, '3.5')
  assert.equal(primary().disabled, true)
  assert.equal(dock()!.querySelector('.acp-question-feedback')?.textContent, f.labels.questionInvalidInteger)
  await setValue(intInput, '8080')
  assert.equal(primary().disabled, false)
  assert.equal(dock()!.querySelector('.acp-question-feedback')?.textContent, '')
  await pressEnter(intInput)
  assert.match(dock()!.querySelector('.acp-question-prompt')?.textContent ?? '', /Enable cache\?/)

  // Step 3: optional boolean field can be skipped/ended and submits the full batch.
  const skipBtn = dock()!.querySelector('.acp-question-footer-actions button:first-child')!
  await click(skipBtn)

  assert.equal(f.actions.length, 1)
  assert.deepEqual(f.actions[0], {
    action: 'question',
    id: 'a',
    requestId: 'q1',
    outcome: 'accept',
    answers: [
      { id: 'layout', selected: ['flat'] },
      { id: 'port', selected: [], custom: '8080' },
      { id: 'confirm', selected: [] },
    ],
  })
})

test('Activity Hub question rows forward label clicks, sync draft summary reactively, prune stale drafts, and confirm decline in two steps', async t => {
  const f = await mount(t, { withHub: true })
  assert.ok(!el('[data-acp-question-dock]'))
  const noticeBtn = () => el('.diu-notice button') as HTMLButtonElement
  assert.ok(noticeBtn())
  assert.equal(noticeBtn().style.color, 'var(--dsw-alias-brand-primary)')

  const items = f.source()!.items.getSnapshot()
  const rowA = items.find(item => item.id === 'child-a')!
  assert.equal(rowA.urgency, 'attention')
  assert.equal(rowA.tone, 'brand')
  assert.equal(rowA.kindLabel, f.labels.questionTag)
  assert.equal(rowA.meta, f.labels.processPendingQuestions!.replace('{count}', '2'))

  // Open anchored review panel and perform a real pointer click on the second option's label text (<bdi>).
  await click(noticeBtn())
  assert.ok(el('dialog'))
  const labelText = document.querySelectorAll('dialog label bdi')[1]!
  await realPointerClick(labelText)
  const radios = [...document.querySelectorAll('dialog input[type="radio"]')] as HTMLInputElement[]
  assert.equal(radios[1]!.checked, true)
  await escape()
  assert.ok(!el('dialog'))

  // QuestionNotice updates reactively with the draft marker after closing.
  assert.ok((noticeBtn().textContent ?? '').includes(f.labels.questionDraft!))

  // Reopening preserves the draft selection.
  await f.open('child-a')
  const reopenedRadios = [...document.querySelectorAll('dialog input[type="radio"]')] as HTMLInputElement[]
  assert.equal(reopenedRadios[1]!.checked, true)

  // Queue switcher moves to q2 without submitting.
  await click(el('dialog footer button:last-child')!)
  assert.equal(f.actions.length, 0)
  assert.match(el('dialog h3')!.textContent ?? '', /Enable cache\?/)

  // Two-step dismiss confirm sends decline only on the second click.
  const dismissBtn = () => el('dialog .acp-question-dismiss') as HTMLButtonElement
  await click(dismissBtn())
  assert.equal(f.actions.length, 0)
  await click(dismissBtn())
  assert.equal(f.actions.length, 1)
  assert.deepEqual(f.actions[0], {
    action: 'question',
    id: 'a',
    requestId: 'q2',
    outcome: 'decline',
  })

  // Dropping q1 from state prunes its stored draft so a fresh q1 starts back at the recommended option.
  await f.update([makeConv('a', []), makeConv('b', [questionRequest('qb1', 12, [sampleQuestions[0]!])], ['pb1'])], new Map())
  const freshQ1 = questionRequest('q1', 30, sampleQuestions)
  await f.update(
    [makeConv('a', [freshQ1]), makeConv('b', [questionRequest('qb1', 12, [sampleQuestions[0]!])], ['pb1'])],
    new Map([['a', [freshQ1]]]),
  )
  assert.ok(!(noticeBtn().textContent ?? '').includes(f.labels.questionDraft!))
})
