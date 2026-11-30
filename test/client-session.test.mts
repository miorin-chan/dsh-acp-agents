import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { createElement, type ComponentType } from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'
import type { AcpConversationView, AcpStateView } from '../src/lib/session-protocol.ts'

const appRequire = createRequire(import.meta.url)
const globals = globalThis as Record<string, unknown>
const { plugin, primitives } = await loadClientBundle(new URL('../client.js', import.meta.url).href, appRequire)

type Labels = Record<string, string>

interface RegisteredSlot {
  readonly meta: Record<string, unknown>
  readonly component: ComponentType<Record<string, unknown>>
}

class MockEventSource extends EventTarget {
  static instances: MockEventSource[] = []
  readonly url: string
  closed = false

  constructor(url: string) {
    super()
    this.url = url
    MockEventSource.instances.push(this)
  }

  emit(type: string, data: unknown): void {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }))
  }

  close(): void {
    this.closed = true
  }
}

function createTranslator(labels: Labels) {
  return (key: string, args: Record<string, unknown> = {}) =>
    (labels[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(args[name] ?? ''))
}

function textContent(node: ReactTestInstance): string {
  return node.children
    .map(child => (typeof child === 'string' ? child : child.type === 'style' ? '' : textContent(child)))
    .join(' ')
}

function createStorageStub() {
  const data = new Map<string, string>()
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, String(value)) },
    removeItem: (key: string) => { data.delete(key) },
    clear: () => { data.clear() },
  }
}

function harness(t: TestContext, options: {
  readonly initialState?: AcpStateView
  readonly conversations?: Record<string, AcpConversationView>
  readonly onAction?: (body: Record<string, unknown>) => Response | Promise<Response>
} = {}) {
  MockEventSource.instances = []
  const styles: { dataset: Record<string, string>; textContent: string; remove(): void; removed: boolean }[] = []
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    baseURI: 'https://host.invalid/harness/',
    head: {
      appendChild(el: { dataset: Record<string, string>; textContent: string; remove(): void; removed: boolean }) {
        styles.push(el)
      },
    },
    createElement(tag: string) {
      assert.equal(tag, 'style')
      const entry = {
        dataset: {} as Record<string, string>,
        textContent: '',
        removed: false,
        remove() {
          entry.removed = true
        },
      }
      return entry
    },
  })

  const prevDoc = globals.document
  const prevStorage = globals.localStorage
  const prevEventSource = globals.EventSource
  const storage = createStorageStub()
  globals.document = doc
  globals.localStorage = storage
  globals.EventSource = MockEventSource

  const state: AcpStateView = options.initialState ?? {
    revision: 1,
    defaultCwd: '/repo',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [],
  }
  const conversations = { ...options.conversations }
  const actionCalls: Record<string, unknown>[] = []

  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://host.invalid/harness/')
    if (url.pathname.endsWith('/api/acp-agents/sessions/state')) {
      return Response.json(state)
    }
    if (url.pathname.endsWith('/api/acp-agents/sessions/conversation')) {
      const id = url.searchParams.get('id') ?? ''
      const conv = conversations[id]
      if (conv === undefined) return new Response(null, { status: 404 })
      return Response.json({ revision: conv.revision, conversation: conv })
    }
    if (url.pathname.endsWith('/api/acp-agents/sessions/action')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      actionCalls.push(body)
      if (options.onAction !== undefined) return options.onAction(body)
      return Response.json({ ok: true })
    }
    return new Response(null, { status: 404 })
  })

  const translationsByNs: Record<string, Record<string, Labels>> = {}
  const slots: RegisteredSlot[] = []
  const disposers: (() => void)[] = []
  const selectedPanels: string[] = []

  const runEffect = (install: () => unknown): (() => void) => {
    const clean = install()
    const fn = typeof clean === 'function' ? (clean as () => void) : () => {}
    disposers.push(fn)
    return fn
  }

  const slotRegistry = {
    inject(_name: string, install: () => () => void) {
      return install()
    },
    register(meta: Record<string, unknown>, component: ComponentType<Record<string, unknown>>) {
      const entry = { meta, component }
      slots.push(entry)
      return () => {
        const index = slots.indexOf(entry)
        if (index >= 0) slots.splice(index, 1)
      }
    },
  }

  const ctx = {
    effect: runEffect,
    locale: {
      register(ns: string, bundle: Record<string, Labels>) {
        translationsByNs[ns] = bundle
        return () => { delete translationsByNs[ns] }
      },
      bind(ns: string) {
        return createTranslator(translationsByNs[ns]?.en ?? {})
      },
    },
    slots: slotRegistry,
    inject(deps: readonly string[], cb: (scope: unknown) => void) {
      assert.deepEqual(deps, ['layout'])
      cb({
        effect: runEffect,
        slots: slotRegistry,
        layout: {
          selectPanel(id: string) {
            selectedPanels.push(id)
          },
        },
      })
    },
  }

  plugin.apply(ctx)
  const labels = translationsByNs.acpSessions!.en
  const tSession = createTranslator(labels)
  const mounted: ReactTestRenderer[] = []

  t.after(async () => {
    await act(async () => {
      for (const tree of mounted) tree.unmount()
    })
    for (const dispose of disposers) dispose()
    storage.clear()
    globals.document = prevDoc
    globals.localStorage = prevStorage
    globals.EventSource = prevEventSource
  })

  function mount(slotName: string, extraProps: Record<string, unknown> = {}) {
    const found = slots.find(s => s.meta.name === slotName)
    assert.ok(found, `expected slot ${slotName} to be registered`)
    let tree!: ReactTestRenderer
    const mocksByClass = new Map<string, { inert: boolean }>()
    return {
      async render(props: Record<string, unknown> = extraProps) {
        await act(async () => {
          const el = createElement(found.component, { t: tSession, ...props })
          if (tree === undefined) {
            tree = create(el, {
              createNodeMock(element) {
                const className = typeof (element.props as { className?: unknown })?.className === 'string'
                  ? (element.props as { className: string }).className
                  : ''
                const node = {
                  inert: false,
                  style: {},
                  scrollHeight: 0,
                  scrollTop: 0,
                  clientHeight: 0,
                  closest: () => null,
                  querySelector: () => null,
                }
                if (className !== '') mocksByClass.set(className, node)
                return node
              },
            })
            mounted.push(tree)
          } else {
            tree.update(el)
          }
        })
      },
      get tree() {
        return tree
      },
      mockOf(className: string) {
        return mocksByClass.get(className)
      },
    }
  }

  return {
    slots,
    styles,
    disposers,
    selectedPanels,
    actionCalls,
    storage,
    labels,
    tSession,
    mount,
    emitSse(event: string, data: unknown) {
      MockEventSource.instances.at(-1)?.emit(event, data)
    },
  }
}

test('registers Scheme B slots without sidebar.right.pane.tab and disposes cleanly', t => {
  const h = harness(t)
  const names = h.slots.map(s => String(s.meta.name))
  assert.equal(names.includes('conversation.session.header.actions.subagent.footer'), true)
  assert.equal(names.includes('main'), true)
  assert.equal(names.includes('sidebar.panellist'), true)
  assert.equal(names.includes('sidebar.footer.action'), true)
  assert.equal(names.includes('sidebar.right.pane.tab'), false)
  assert.equal(names.includes('sidebar.right.pane.tab.title'), false)

  const mainSlot = h.slots.find(s => s.meta.name === 'main')!
  const navSlot = h.slots.find(s => s.meta.name === 'sidebar.panellist')!
  const footerSlot = h.slots.find(s => s.meta.name === 'sidebar.footer.action')!
  assert.equal(mainSlot.meta.key, 'acp-sessions')
  assert.equal(navSlot.meta.id, 'acp-sessions')
  assert.equal(footerSlot.meta.id, 'acp-sessions-sidebar')

  assert.equal(h.styles.length, 1)
  assert.equal(h.styles[0]?.removed, false)

  for (const dispose of h.disposers) dispose()
  assert.equal(h.slots.length, 0)
  assert.equal(h.styles[0]?.removed, true)
})

test('AcpPanelIcon renders the icon primitive directly without a wrapper span', t => {
  const h = harness(t)
  const navSlot = h.slots.find(s => s.meta.name === 'sidebar.panellist')!
  let tree!: ReactTestRenderer
  act(() => {
    tree = create(createElement(navSlot.component, { size: 18, active: false }))
  })
  t.after(() => act(() => { tree.unmount() }))

  assert.equal(tree.root.children.length, 1)
  const firstChild = tree.root.children[0] as ReactTestInstance
  assert.equal(firstChild.type, primitives.IconNewChatOutlineRegular)
  const json = tree.toJSON() as { type: string; props: Record<string, unknown> }
  assert.equal(json.props['data-primitive'], 'IconNewChatOutlineRegular')
})

test('AcpSidebarSection aligns with native sidebar sections, panel selection, collapse, and creation', async t => {
  const summary = {
    id: 'conv-1',
    title: 'Fix CSS tokens',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    status: 'running' as const,
    live: true,
    pendingPermission: false,
    cancelling: false,
    updatedAt: Date.now(),
    revision: 3,
  }
  const initialState: AcpStateView = {
    revision: 2,
    defaultCwd: '/repo',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [summary],
  }
  const h = harness(t, {
    initialState,
    conversations: {
      'conv-1': {
        ...summary,
        createdAt: summary.updatedAt,
        entries: [],
        configOptions: [],
      },
    },
  })
  let activePanelId: string | null = null
  const usePanelInfo = <T,>(selector: (info: { activePanelId: string | null }) => T) => selector({ activePanelId })

  const sidebar = h.mount('sidebar.footer.action', { wide: false, usePanelInfo })
  await sidebar.render({ wide: false, usePanelInfo })
  assert.equal(sidebar.tree.toJSON(), null)

  await sidebar.render({ wide: true, usePanelInfo })

  // Header structure: <h2> -> disclosure button with label + active count BEFORE arrow + trailing `+` button
  const h2 = sidebar.tree.root.findByType('h2')
  const headingBtn = h2.findByProps({ className: 'acp-sidebar-heading' })
  assert.equal(headingBtn.props['aria-expanded'], true)
  const labelGroup = headingBtn.findByProps({ className: 'acp-sidebar-label-group' })
  const countNode = labelGroup.findByProps({ className: 'acp-sidebar-count' })
  assert.equal(textContent(countNode).trim(), '1')
  assert.equal(countNode.props['data-active'], '')
  assert.ok(headingBtn.findByProps({ className: 'acp-sidebar-arrow' }).findByType(primitives.IconTriangleRightFillRegular as ComponentType))

  const rowBtn = sidebar.tree.root.findByProps({ className: 'acp-sidebar-row' })
  assert.ok(rowBtn.findByProps({ className: 'acp-sidebar-slot' }))
  assert.match(textContent(rowBtn.findByProps({ className: 'acp-sidebar-row-title' })), /Fix CSS tokens/)
  assert.match(textContent(rowBtn.findByProps({ className: 'acp-sidebar-row-badge' })), /Codex/)
  assert.equal(rowBtn.props['data-active'], undefined)
  assert.equal(rowBtn.props['aria-current'], undefined)

  // Clicking a row selects the conversation & opens the panel; highlighting activates only while panel is open
  await act(async () => { rowBtn.props.onClick() })
  assert.deepEqual(h.selectedPanels, ['acp-sessions'])
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), 'conv-1')
  activePanelId = 'acp-sessions'
  await sidebar.render({ wide: true, usePanelInfo })
  const activeRow = sidebar.tree.root.findByProps({ className: 'acp-sidebar-row' })
  assert.equal(activeRow.props['data-active'], 'true')
  assert.equal(activeRow.props['aria-current'], 'page')

  // Switching back to a normal chat (activePanelId = null) clears row selection in sidebar
  activePanelId = null
  await sidebar.render({ wide: true, usePanelInfo })
  assert.equal(sidebar.tree.root.findByProps({ className: 'acp-sidebar-row' }).props['data-active'], undefined)

  // Clicking heading disclosure collapses pane and marks it inert
  await act(async () => { headingBtn.props.onClick() })
  assert.equal(sidebar.tree.root.findByProps({ className: 'acp-sidebar-heading' }).props['aria-expanded'], false)
  assert.equal(sidebar.mockOf('acp-sidebar-pane')?.inert, true)
  await act(async () => { sidebar.tree.root.findByProps({ className: 'acp-sidebar-heading' }).props.onClick() })
  assert.equal(sidebar.tree.root.findByProps({ className: 'acp-sidebar-heading' }).props['aria-expanded'], true)
  assert.equal(sidebar.mockOf('acp-sidebar-pane')?.inert, false)

  // Clicking '+' opens panel cleanly at Hero view (clears active conversation id).
  const newBtn = sidebar.tree.root.find(node => node.type === 'button' && node.props.className === 'acp-sidebar-action')
  await act(async () => { newBtn.props.onClick() })
  assert.deepEqual(h.selectedPanels, ['acp-sessions', 'acp-sessions'])
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), null)
})

test('AcpTranscript & AcpComposer render native primitives, preserve failed drafts, and distinguish boolean vs string selects', async t => {
  const conv: AcpConversationView = {
    id: 'conv-42',
    title: 'Main Test Session',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo/app',
    createdAt: 1000,
    updatedAt: 2000,
    revision: 5,
    status: 'idle',
    live: true,
    pendingPermission: false,
    cancelling: false,
    canLoadSession: true,
    configOptions: [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'false',
        options: [{ value: 'true', name: 'True Select' }, { value: 'false', name: 'False Select' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'boolean',
        currentValue: false,
      },
    ],
    entries: [
      { id: 'e1', at: 1, kind: 'user', text: 'Inspect bug' },
      { id: 'e2', at: 2, kind: 'assistant', text: 'Running tools now', streaming: false },
      {
        id: 'e3',
        at: 3,
        kind: 'tool',
        toolCallId: 'tc-1',
        title: 'Run vitest',
        toolKind: 'execute',
        status: 'completed',
        command: 'npx vitest run',
        output: '5 passed',
        exitCode: 0,
        diffs: [{ path: 'src/index.ts', oldText: 'oldLine', newText: 'newLine' }],
      },
      {
        id: 'e4',
        at: 4,
        kind: 'permission',
        requestId: 'req-allow',
        title: 'Allow write',
        options: [{ optionId: 'a1', name: 'Allow once', kind: 'allow_once' }],
        status: 'selected',
        selectedOptionId: 'a1',
      },
      {
        id: 'e5',
        at: 5,
        kind: 'permission',
        requestId: 'req-deny',
        title: 'Deny push',
        options: [{ optionId: 'r1', name: 'Reject', kind: 'reject_once' }],
        status: 'selected',
        selectedOptionId: 'r1',
      },
      {
        id: 'e6',
        at: 6,
        kind: 'permission',
        requestId: 'req-cancel',
        title: 'Cancelled check',
        options: [{ optionId: 'a2', name: 'Allow', kind: 'allow_once' }],
        status: 'cancelled',
      },
      { id: 'e7', at: 7, kind: 'notice', code: 'restarted_resumed', message: 'fallback' },
      { id: 'e8', at: 8, kind: 'notice', code: 'restarted_new', message: 'fallback' },
      { id: 'e9', at: 9, kind: 'notice', code: 'closed', message: 'fallback' },
      { id: 'e10', at: 10, kind: 'error', code: 'interrupted', message: 'raw interrupted' },
    ],
  }

  let failNextPrompt = true
  const h = harness(t, {
    initialState: {
      revision: 5,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [{
        id: conv.id,
        title: conv.title,
        profileId: conv.profileId,
        profileLabel: conv.profileLabel,
        cwd: conv.cwd,
        status: conv.status,
        live: conv.live,
        pendingPermission: false,
        cancelling: false,
        updatedAt: conv.updatedAt,
        revision: conv.revision,
      }],
    },
    conversations: { [conv.id]: conv },
    onAction(body) {
      if (body.action === 'prompt' && failNextPrompt) {
        return Response.json({ ok: false, error: { code: 'prompt', message: 'Agent rejected prompt' } }, { status: 400 })
      }
      return Response.json({ ok: true })
    },
  })
  const page = h.mount('main')
  await page.render()

  // Select the conversation from the collapsible inner drawer.
  const drawerRow = page.tree.root.findByProps({ className: 'acp-drawer-row' })
  await act(async () => { drawerRow.props.onClick() })

  // Expand the tool DisclosureRow to mount DiffBlock + TerminalBlock
  const disclosureToggle = page.tree.root.find(node => node.props['data-disclosure-toggle'] === 'true')
  assert.match(textContent(disclosureToggle), new RegExp(h.labels.toolCompleted))
  await act(async () => { disclosureToggle.props.onClick() })

  const diffBlock = page.tree.root.findByType(primitives.DiffBlock as ComponentType<Record<string, unknown>>)
  assert.equal((diffBlock.props.diffs as { path: string }[])[0]?.path, 'src/index.ts')
  const terminalBlock = page.tree.root.findByType(primitives.TerminalBlock as ComponentType<Record<string, unknown>>)
  assert.equal(terminalBlock.props.command, 'npx vitest run')
  assert.equal(terminalBlock.props.exitCode, 0)

  const pageText = textContent(page.tree.root)
  assert.match(pageText, new RegExp(h.labels.permissionAllowed))
  assert.match(pageText, new RegExp(h.labels.permissionDenied))
  assert.match(pageText, new RegExp(h.labels.permissionCancelled))
  assert.match(pageText, new RegExp(h.labels.noticeRestartedResumed))
  assert.match(pageText, new RegExp(h.labels.noticeRestartedNew))
  assert.match(pageText, new RegExp(h.labels.noticeClosed))
  assert.match(pageText, new RegExp(h.labels.noticeInterrupted))

  // Composer draft preservation on failed send vs clearing on success
  const textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'keep my draft' } }) })
  const sendBtn = page.tree.root.findByProps({ className: 'acp-send' })
  await act(async () => { sendBtn.props.onClick() })
  assert.equal(page.tree.root.findByType('textarea').props.value, 'keep my draft')
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-error-banner' })), /Agent rejected prompt/)

  failNextPrompt = false
  await act(async () => { page.tree.root.findByProps({ className: 'acp-send' }).props.onClick() })
  assert.equal(page.tree.root.findByType('textarea').props.value, '')

  // Boolean config toggle sends boolean `true`, while select config with `'true'` sends string `'true'`
  const toolbar = page.tree.root.findByProps({ className: 'acp-composer-row' })
  const boolChip = toolbar.find(node =>
    node.type === 'button' && node.props.className === 'acp-chip-btn' && node.props['aria-haspopup'] !== 'menu',
  )
  await act(async () => { boolChip.props.onClick() })
  const boolCall = h.actionCalls.find(c => c.action === 'config' && c.optionId === 'model')
  assert.strictEqual(boolCall?.value, true)

  const selectChip = toolbar.find(node =>
    node.type === 'button' && node.props.className === 'acp-chip-btn' && node.props['aria-haspopup'] === 'menu',
  )
  await act(async () => { selectChip.props.onClick() })
  const trueOptionBtn = page.tree.root.find(node => node.props['data-menu-item'] === 'mode\u0000true')
  await act(async () => { trueOptionBtn.props.onClick() })
  const selectCall = h.actionCalls.find(c => c.action === 'config' && c.optionId === 'mode')
  assert.strictEqual(selectCall?.value, 'true')

  // SSE conversation update & deleted event clears active conversation and activeId
  await act(async () => {
    h.emitSse('conversation', {
      revision: 6,
      conversation: { ...conv, revision: 6, title: 'SSE Updated Title' },
    })
  })
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-main-title' })), /SSE Updated Title/)

  await act(async () => {
    h.emitSse('deleted', { id: conv.id })
  })
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), null)
  assert.ok(page.tree.root.findByProps({ className: 'acp-hero' }))

  // Reselect via drawer and verify SSE state omitting activeId also clears stale activeId
  await act(async () => { page.tree.root.findByProps({ className: 'acp-drawer-row' }).props.onClick() })
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), conv.id)
  await act(async () => {
    h.emitSse('state', {
      revision: 7,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [],
    })
  })
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), null)
  assert.ok(page.tree.root.findByProps({ className: 'acp-hero' }))
})
