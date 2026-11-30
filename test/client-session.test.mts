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

interface TestWorkspaceItem {
  readonly workspaceId: string
  readonly title: string
  readonly path: string
}

interface RegisteredSlot {
  readonly meta: Record<string, unknown>
  readonly component: ComponentType<Record<string, unknown>>
}

const COMMON_EN: Labels = {
  cancel: 'Cancel',
  close: 'Close',
  copy: 'Copy',
  copied: 'Copied',
  'codeBlock.title': 'Code',
  'codeBlock.wrap': 'Wrap',
  'codeBlock.unwrap': 'Unwrap',
  'copy.failed': 'Copy failed',
  'copy.value': 'Copy value',
  'copy.json': 'Copy JSON',
  'copy.path': 'Copy path',
  'copy.prettyJson': 'Copy pretty JSON',
  'copy.compactJson': 'Copy compact JSON',
  'copy.optionsHint': 'Copy ({action})',
  retry: 'Retry',
  collapse: 'Collapse',
  expand: 'Expand',
  more: 'More',
  'workspace.defaultName': 'Default workspace',
  'markdown.footnotes': 'Footnotes',
}

const CONVERSATION_EN: Labels = {
  'hero.headline': 'Into the Unknown',
  'hero.preview': 'Preview',
  'hero.chooseWorkspace': 'Choose workspace',
  'todo.title': 'To-dos',
  'todo.completed': '{done}/{total} completed',
  'row.running': 'Running',
  'row.failed': 'Failed',
  'row.commandArguments': 'Command arguments',
  'diff.collapseAria': 'Collapse diff',
  'diff.expandAria': 'Show {count} more diff lines',
  'diff.expandRest': '… {count} more lines',
  'read.window': 'Showing {shown} of {total} lines',
  'read.collapseAria': 'Collapse content',
  'read.expandAria': 'Show {count} more lines',
  'read.expandRest': '… {count} more lines',
  'terminal.commandLine': 'Command line {n}',
  'terminal.signal': 'signal {signal}',
  'terminal.exitCode': 'exit code {code}',
  'terminal.noExitCode': 'no exit code',
  'terminal.running': 'Running',
  'terminal.failed': 'Failed',
  'terminal.done': 'Done',
  'terminal.noOutput': 'No output',
  'terminal.collapseAria': 'Collapse output',
  'terminal.expandAria': 'Show {n} more lines of output',
  'terminal.expandRest': '… {n} more lines',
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

function createTranslator(labels: Labels, fallback: Labels = {}) {
  return (key: string, args: Record<string, unknown> = {}) =>
    (labels[key] ?? fallback[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(args[name] ?? ''))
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
  readonly stateStatus?: number
  readonly conversations?: Record<string, AcpConversationView>
  readonly workspaces?: readonly TestWorkspaceItem[]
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
  const workspaceSnapshot = { phase: 'ready' as const, items: options.workspaces ?? [] }

  let stateFetchCount = 0
  let convFetchCount = 0
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://host.invalid/harness/')
    if (url.pathname.endsWith('/api/acp-agents/sessions/state')) {
      stateFetchCount += 1
      if (options.stateStatus !== undefined && options.stateStatus !== 200) {
        return new Response(null, { status: options.stateStatus })
      }
      return Response.json(state)
    }
    if (url.pathname.endsWith('/api/acp-agents/sessions/conversation')) {
      convFetchCount += 1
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

  const translationsByNs: Record<string, Record<string, Labels>> = {
    common: { en: COMMON_EN },
    conversation: { en: CONVERSATION_EN },
  }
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
        return createTranslator(translationsByNs[ns]?.en ?? {}, translationsByNs.common?.en ?? {})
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
  const tSession = createTranslator(labels, COMMON_EN)
  const useWorkspaces = <S,>(selector: (snap: typeof workspaceSnapshot) => S) => selector(workspaceSnapshot)
  const renderFactorySlot = (name: string, props: Record<string, unknown>) => {
    if (name !== 'workspace.picker') return null
    return createElement('div', {
      'data-factory': 'workspace.picker',
      'data-open': Boolean(props.open),
      'data-selected-id': typeof props.selectedId === 'string' ? props.selectedId : '',
      onPick: props.onPick,
      onClose: props.onClose,
    })
  }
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
          const el = createElement(found.component, {
            t: tSession,
            useWorkspaces,
            renderFactorySlot,
            ...props,
          })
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
    get stateFetchCount() {
      return stateFetchCount
    },
    get convFetchCount() {
      return convFetchCount
    },
    get eventSources() {
      return MockEventSource.instances
    },
    doc,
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

  await act(async () => { rowBtn.props.onClick() })
  assert.deepEqual(h.selectedPanels, ['acp-sessions'])
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), 'conv-1')
  activePanelId = 'acp-sessions'
  await sidebar.render({ wide: true, usePanelInfo })
  const activeRow = sidebar.tree.root.findByProps({ className: 'acp-sidebar-row' })
  assert.equal(activeRow.props['data-active'], 'true')
  assert.equal(activeRow.props['aria-current'], 'page')

  activePanelId = null
  await sidebar.render({ wide: true, usePanelInfo })
  assert.equal(sidebar.tree.root.findByProps({ className: 'acp-sidebar-row' }).props['data-active'], undefined)

  await act(async () => { headingBtn.props.onClick() })
  assert.equal(sidebar.tree.root.findByProps({ className: 'acp-sidebar-heading' }).props['aria-expanded'], false)
  assert.equal(sidebar.mockOf('acp-sidebar-pane')?.inert, true)
  await act(async () => { sidebar.tree.root.findByProps({ className: 'acp-sidebar-heading' }).props.onClick() })
  assert.equal(sidebar.tree.root.findByProps({ className: 'acp-sidebar-heading' }).props['aria-expanded'], true)
  assert.equal(sidebar.mockOf('acp-sidebar-pane')?.inert, false)

  const newBtn = sidebar.tree.root.find(node => node.type === 'button' && node.props.className === 'acp-sidebar-action')
  await act(async () => { newBtn.props.onClick() })
  assert.deepEqual(h.selectedPanels, ['acp-sessions', 'acp-sessions'])
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), null)
})

test('Hero keeps native headline/preview copy and reuses workspace.picker path only', async t => {
  const h = harness(t, {
    initialState: {
      revision: 1,
      defaultCwd: '/repo/main-project',
      profiles: [
        { id: 'codex', label: 'Codex' },
        { id: 'claude', label: 'Claude Code' },
      ],
      conversations: [],
    },
    workspaces: [
      { workspaceId: 'ws-default', title: 'default-workspace', path: '/repo/main-project' },
      { workspaceId: 'ws-custom', title: 'Custom App', path: '/custom/work' },
    ],
    onAction(body) {
      if (body.action === 'create') return Response.json({ ok: true, id: 'conv-created' })
      return Response.json({ ok: true })
    },
  })

  const page = h.mount('main')
  await page.render()

  // Single-column stage with native Hero headline + badge and no inner drawer.
  assert.equal(page.tree.root.findAllByProps({ className: 'acp-drawer' }).length, 0)
  assert.ok(page.tree.root.findByProps({ className: 'acp-main-header acp-main-header-blank' }))
  const headline = page.tree.root.findByProps({ className: 'acp-hero-headline' })
  assert.match(textContent(headline), /Into the Unknown/)
  assert.match(textContent(headline), /Preview/)

  // Default workspace renders localized default workspace title and opens workspace.picker.
  const wsButton = page.tree.root.findByProps({ 'aria-label': CONVERSATION_EN['hero.chooseWorkspace'] })
  assert.match(textContent(wsButton), /Default workspace/)
  await act(async () => { wsButton.props.onClick() })

  const picker = page.tree.root.findByProps({ 'data-factory': 'workspace.picker' })
  assert.equal(picker.props['data-open'], true)
  assert.equal(picker.props['data-selected-id'], 'ws-default')

  await act(async () => { picker.props.onPick('ws-custom') })
  assert.equal(page.tree.root.findByProps({ 'data-factory': 'workspace.picker' }).props['data-open'], false)
  assert.match(textContent(page.tree.root.findByProps({ 'aria-label': CONVERSATION_EN['hero.chooseWorkspace'] })), /Custom App/)

  // Pick second profile 'claude' via native Menu chip.
  const profileButton = page.tree.root.findByProps({ 'aria-label': h.labels.profile })
  await act(async () => { profileButton.props.onClick() })
  const claudeItem = page.tree.root.findByProps({ 'data-menu-item': 'claude' })
  await act(async () => { claudeItem.props.onClick() })

  // Launch session with initial prompt via Enter; only `workspace.path` is sent.
  const heroTextarea = page.tree.root.findByType('textarea')
  await act(async () => { heroTextarea.props.onChange({ target: { value: 'Audit build scripts' } }) })
  await act(async () => {
    heroTextarea.props.onKeyDown({
      key: 'Enter',
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault() {},
    })
  })

  const createCall = h.actionCalls.find(call => call.action === 'create')
  assert.deepEqual(createCall, {
    action: 'create',
    profileId: 'claude',
    cwd: '/custom/work',
    initialPrompt: 'Audit build scripts',
  })
})

test('AcpMainPage renders docked approvals, docked plan, inline rename, native primitives, and Toast errors', async t => {
  const conv: AcpConversationView = {
    id: 'conv-42',
    title: 'Main Test Session',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo/app',
    createdAt: 1000,
    updatedAt: 2000,
    revision: 5,
    status: 'running',
    live: true,
    pendingPermission: true,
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
      { id: 'e1b', at: 1.5, kind: 'thought', text: '## Inspecting config files first\nThen checking tests', streaming: true },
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
        id: 'e3b',
        at: 3.1,
        kind: 'tool',
        toolCallId: 'tc-read',
        title: 'Read src/app.ts',
        toolKind: 'read',
        status: 'completed',
        locations: [{ path: 'src/app.ts', line: 10 }],
        detail: '10→export const version = 1\n11→export const ok = true\n',
      },
      {
        id: 'e3d',
        at: 3.3,
        kind: 'tool',
        toolCallId: 'tc-other',
        title: 'Inspect cache',
        toolKind: 'other',
        status: 'in_progress',
        locations: [{ path: 'src/cache.json' }],
        rawInput: { cacheKey: 'build' },
        detail: '{"hits":3}',
      },
      {
        id: 'e3p',
        at: 3.4,
        kind: 'plan',
        entries: [
          { content: 'Read files', status: 'completed' },
          { content: 'Patch bug', status: 'in_progress' },
        ],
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
      {
        id: 'e6p1',
        at: 6.1,
        kind: 'permission',
        requestId: 'req-live-1',
        title: 'Run database migration',
        command: 'npm run db:migrate',
        options: [
          { optionId: 'allow-1', name: 'Approve', kind: 'allow_once' },
          { optionId: 'reject-1', name: 'Decline', kind: 'reject_once' },
        ],
        status: 'pending',
      },
      {
        id: 'e6p2',
        at: 6.2,
        kind: 'permission',
        requestId: 'req-live-2',
        title: 'Delete temp file',
        options: [{ optionId: 'allow-2', name: 'Approve', kind: 'allow_once' }],
        status: 'pending',
      },
      { id: 'e7', at: 7, kind: 'notice', code: 'restarted_resumed', message: 'fallback' },
      { id: 'e8', at: 8, kind: 'notice', code: 'restarted_new', message: 'fallback' },
      { id: 'e9', at: 9, kind: 'notice', code: 'closed', message: 'fallback' },
      { id: 'e10', at: 10, kind: 'error', code: 'interrupted', message: 'raw interrupted' },
    ],
  }

  let failNextPrompt = true
  let liveConv: AcpConversationView = conv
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
        pendingPermission: true,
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
      if (body.action === 'rename' && typeof body.title === 'string') {
        liveConv = { ...liveConv, title: body.title, revision: liveConv.revision + 1 }
        return Response.json({ ok: true })
      }
      return Response.json({ ok: true })
    },
  })

  const origFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://host.invalid/harness/')
    if (url.pathname.endsWith('/api/acp-agents/sessions/conversation') && url.searchParams.get('id') === conv.id) {
      return Response.json({ revision: liveConv.revision, conversation: liveConv })
    }
    return origFetch(input, init)
  })

  const sidebar = h.mount('sidebar.footer.action', { wide: true })
  await sidebar.render({ wide: true })
  const sidebarRow = sidebar.tree.root.findByProps({ className: 'acp-sidebar-row' })
  await act(async () => { sidebarRow.props.onClick() })

  const page = h.mount('main')
  await page.render()

  // No inner drawer, pending permissions appear in docked AcpApprovalDock rather than inside AcpTranscript.
  assert.equal(page.tree.root.findAllByProps({ className: 'acp-drawer' }).length, 0)
  const dock = page.tree.root.findByProps({ className: 'acp-approval-dock' })
  assert.match(textContent(dock), /Run database migration/)
  assert.match(textContent(dock), /1 of 2/)
  assert.equal(dock.findByType(primitives.CommandText as ComponentType<Record<string, unknown>>).props.text, 'npm run db:migrate')
  const transcript = page.tree.root.findByProps({ className: 'acp-column' })
  assert.doesNotMatch(textContent(transcript), /Run database migration/)

  assert.equal(page.tree.root.findAllByProps({ className: 'acp-running' }).length, 0)
  const approveBtn = dock.findAllByType(primitives.Button as ComponentType<Record<string, unknown>>)
    .find(btn => textContent(btn).trim() === 'Approve')!
  await act(async () => { approveBtn.props.onClick() })
  assert.deepEqual(h.actionCalls.find(c => c.action === 'permission'), {
    action: 'permission',
    id: 'conv-42',
    requestId: 'req-live-1',
    optionId: 'allow-1',
  })

  // Docked plan strip uses native conversation copy ('To-dos', '1/2 completed') and collapses on click.
  const planHeader = page.tree.root.findByProps({ className: 'acp-todo-header' })
  assert.equal(planHeader.props['aria-expanded'], true)
  assert.match(textContent(planHeader), /To-dos/)
  assert.match(textContent(planHeader), /1\/2 completed/)
  await act(async () => { planHeader.props.onClick() })
  assert.equal(page.tree.root.findByProps({ className: 'acp-todo-header' }).props['aria-expanded'], false)

  // ReasoningRow preview displays cleanly before expansion.
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-reasoning-summary' })), /Inspecting config files first/)

  // Expand DisclosureRows inside transcript to verify ReadBlock, DiffBlock, TerminalBlock, CodeBlock, JsonTree, FileTypeIcon.
  const toggles = page.tree.root.findAll(node => node.props['data-disclosure-toggle'] === 'true')
  for (const toggle of toggles) {
    await act(async () => { toggle.props.onClick() })
  }

  const diffBlock = page.tree.root.findByType(primitives.DiffBlock as ComponentType<Record<string, unknown>>)
  assert.equal((diffBlock.props.diffs as { path: string }[])[0]?.path, 'src/index.ts')
  const terminalBlock = page.tree.root.findByType(primitives.TerminalBlock as ComponentType<Record<string, unknown>>)
  assert.equal(terminalBlock.props.command, 'npx vitest run')
  assert.equal(terminalBlock.props.exitCode, 0)

  const readBlock = page.tree.root.findByType(primitives.ReadBlock as ComponentType<Record<string, unknown>>)
  assert.equal(readBlock.props.lang, 'typescript')
  assert.equal(readBlock.props.totalLines, 11)
  const jsonTree = page.tree.root.findByType(primitives.JsonTree as ComponentType<Record<string, unknown>>)
  assert.deepEqual(jsonTree.props.data, { cacheKey: 'build' })
  const codeBlocks = page.tree.root.findAllByType(primitives.CodeBlock as ComponentType<Record<string, unknown>>)
  assert.ok(codeBlocks.some(cb => cb.props.code === '{"hits":3}'))
  assert.ok(page.tree.root.findAllByType(primitives.FileTypeIcon as ComponentType<Record<string, unknown>>).length >= 2)

  // Clear pending permissions via SSE update to observe TextShimmer RunningStatus tail row and test idle prompt send.
  const convNoPending: AcpConversationView = {
    ...conv,
    revision: 6,
    pendingPermission: false,
    entries: conv.entries.filter(entry => !(entry.kind === 'permission' && entry.status === 'pending')),
  }
  liveConv = convNoPending
  await act(async () => {
    h.emitSse('conversation', { revision: 6, conversation: convNoPending })
  })
  const runningTail = page.tree.root.findByProps({ className: 'acp-running' })
  assert.ok(runningTail.findByType(primitives.FishLogo as ComponentType))
  assert.match(textContent(runningTail.findByType(primitives.TextShimmer as ComponentType)), /Inspect cache/)

  liveConv = { ...convNoPending, revision: 7, status: 'idle' }
  await act(async () => {
    h.emitSse('conversation', { revision: 7, conversation: liveConv })
  })

  const pageText = textContent(page.tree.root)
  assert.match(pageText, new RegExp(h.labels.permissionAllowed))
  assert.match(pageText, new RegExp(h.labels.permissionDenied))
  assert.match(pageText, new RegExp(h.labels.permissionCancelled))
  assert.match(pageText, new RegExp(h.labels.noticeRestartedResumed))
  assert.match(pageText, new RegExp(h.labels.noticeRestartedNew))
  assert.match(pageText, new RegExp(h.labels.noticeClosed))
  assert.match(pageText, new RegExp(h.labels.noticeInterrupted))

  // Inline header title rename via InlineEditor: Escape cancels cleanly, Enter saves.
  const titleBtn = page.tree.root.findByProps({ className: 'acp-crumb acp-crumb-current acp-main-title' })
  await act(async () => { titleBtn.props.onClick() })
  let editor = page.tree.root.findByType(primitives.InlineEditor as ComponentType<Record<string, unknown>>)
  await act(async () => { editor.props.onChange('Cancelled Draft') })
  await act(async () => {
    editor.props.onCancel()
    page.tree.root.findByProps({ className: 'acp-title-editor' }).props.onBlur()
  })
  assert.equal(h.actionCalls.some(c => c.action === 'rename'), false)

  await act(async () => { page.tree.root.findByProps({ className: 'acp-crumb acp-crumb-current acp-main-title' }).props.onClick() })
  editor = page.tree.root.findByType(primitives.InlineEditor as ComponentType<Record<string, unknown>>)
  await act(async () => { editor.props.onChange('Renamed In Header') })
  await act(async () => { editor.props.onSave() })
  assert.deepEqual(h.actionCalls.find(c => c.action === 'rename'), {
    action: 'rename',
    id: 'conv-42',
    title: 'Renamed In Header',
  })

  // Composer draft preservation on failed send surfaces Toast and survives SSE state tick.
  const textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'keep my draft' } }) })
  const sendBtn = page.tree.root.findByProps({ className: 'acp-send' })
  await act(async () => { sendBtn.props.onClick() })
  assert.equal(page.tree.root.findByType('textarea').props.value, 'keep my draft')
  const toast = page.tree.root.findByType(primitives.Toast as ComponentType<Record<string, unknown>>)
  assert.equal(toast.props.text, 'Agent rejected prompt')

  await act(async () => {
    h.emitSse('state', {
      revision: 6,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [{ ...conv, revision: 6 }],
    })
  })
  assert.equal(page.tree.root.findByType(primitives.Toast as ComponentType<Record<string, unknown>>).props.text, 'Agent rejected prompt')

  await act(async () => {
    page.tree.root.findByType(primitives.Toast as ComponentType<Record<string, unknown>>).props.onDone()
  })
  assert.equal(page.tree.root.findAllByType(primitives.Toast as ComponentType<Record<string, unknown>>).length, 0)

  failNextPrompt = false
  await act(async () => { page.tree.root.findByProps({ className: 'acp-send' }).props.onClick() })
  assert.equal(page.tree.root.findByType('textarea').props.value, '')

  // Boolean config toggle sends boolean `true`, while select config with `'true'` sends string `'true'`.
  const toolbar = page.tree.root.findByProps({ className: 'acp-composer-row' })
  const boolChip = toolbar.find(node =>
    node.type === 'button' && node.props.className === 'acp-chip-btn' && node.props['aria-haspopup'] !== 'menu',
  )
  await act(async () => { boolChip.props.onClick() })
  assert.strictEqual(h.actionCalls.find(c => c.action === 'config' && c.optionId === 'model')?.value, true)

  const selectChip = toolbar.find(node =>
    node.type === 'button' && node.props.className === 'acp-chip-btn' && node.props['aria-haspopup'] === 'menu',
  )
  await act(async () => { selectChip.props.onClick() })
  const trueOptionBtn = page.tree.root.find(node => node.props['data-menu-item'] === 'mode\u0000true')
  await act(async () => { trueOptionBtn.props.onClick() })
  assert.strictEqual(h.actionCalls.find(c => c.action === 'config' && c.optionId === 'mode')?.value, 'true')

  // SSE conversation update & deleted event clears active conversation and activeId.
  await act(async () => {
    h.emitSse('conversation', {
      revision: 9,
      conversation: { ...convNoPending, revision: 9, title: 'SSE Updated Title' },
    })
  })
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-main-title-text' })), /SSE Updated Title/)

  await act(async () => {
    h.emitSse('deleted', { id: conv.id })
  })
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), null)
  assert.ok(page.tree.root.findByProps({ className: 'acp-hero' }))

  // Reselect via header switcher menu and verify SSE state omitting activeId also clears stale activeId.
  await act(async () => { page.tree.root.findByProps({ 'aria-label': h.labels.switchSession }).props.onClick() })
  await act(async () => { page.tree.root.findByProps({ 'data-menu-item': conv.id }).props.onClick() })
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), conv.id)
  await act(async () => {
    h.emitSse('state', {
      revision: 10,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [],
    })
  })
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), null)
  assert.ok(page.tree.root.findByProps({ className: 'acp-hero' }))
})

test('handles Host sessions:false (404) without SSE reconnect loop or error Toast, and isolates per-mount stores', async t => {
  const disabled = harness(t, { stateStatus: 404 })
  const sidebar = disabled.mount('sidebar.footer.action', { wide: true })
  await sidebar.render({ wide: true })
  assert.equal(sidebar.tree.toJSON(), null)
  assert.equal(disabled.eventSources.length, 0)

  const page = disabled.mount('main')
  await page.render()
  assert.equal(page.tree.root.findByProps({ className: 'acp-main' }).props['data-phase'], 'unavailable')
  assert.match(textContent(page.tree.root), new RegExp(disabled.labels.sessionsDisabled))
  assert.equal(page.tree.root.findAllByType(primitives.Toast as ComponentType<Record<string, unknown>>).length, 0)
  assert.equal(disabled.eventSources.length, 0)

  const fetchesBeforeVisibility = disabled.stateFetchCount
  disabled.doc.hidden = true
  await act(async () => { disabled.doc.dispatchEvent(new Event('visibilitychange')) })
  disabled.doc.hidden = false
  await act(async () => { disabled.doc.dispatchEvent(new Event('visibilitychange')) })
  assert.equal(disabled.stateFetchCount, fetchesBeforeVisibility)
  assert.equal(disabled.eventSources.length, 0)

  // A fresh plugin mount gets an isolated AcpSessionStore with no leaked drafts or state.
  const first = harness(t)
  const firstPage = first.mount('main', { useWorkspaces: undefined })
  await firstPage.render({ useWorkspaces: undefined })
  assert.equal(first.eventSources.length, 1)
  const firstTextarea = firstPage.tree.root.findByType('textarea')
  await act(async () => { firstTextarea.props.onChange({ target: { value: 'leaked draft' } }) })
  assert.equal(firstPage.tree.root.findByType('textarea').props.value, 'leaked draft')

  const firstStream = first.eventSources[0]!
  for (const dispose of first.disposers) dispose()
  assert.equal(firstStream.closed, true)

  const second = harness(t)
  const secondPage = second.mount('main', { useWorkspaces: undefined })
  await secondPage.render({ useWorkspaces: undefined })
  assert.equal(secondPage.tree.root.findByType('textarea').props.value, '')
})

test('applies SSE entries deltas cleanly and skips redundant HTTP refreshes while SSE is open', async t => {
  const conv: AcpConversationView = {
    id: 'conv-delta',
    title: 'Delta Test',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    createdAt: 1000,
    updatedAt: 2000,
    revision: 3,
    status: 'idle',
    live: true,
    pendingPermission: false,
    cancelling: false,
    configOptions: [],
    entries: [
      { id: 'u-1', at: 1, kind: 'user', text: 'First question' },
      { id: 'a-1', at: 2, kind: 'assistant', text: 'Initial text', streaming: true },
    ],
  }
  const h = harness(t, {
    initialState: {
      revision: 3,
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
  })
  const sidebar = h.mount('sidebar.footer.action', { wide: true })
  await sidebar.render({ wide: true })
  await act(async () => { sidebar.tree.root.findByProps({ className: 'acp-sidebar-row' }).props.onClick() })

  const page = h.mount('main')
  await page.render()

  // Simulate live EventSource connection opening
  const activeStream = h.eventSources.at(-1)!
  await act(async () => { activeStream.dispatchEvent(new Event('open')) })

  // Apply incremental entries delta: updates a-1 and appends a-2
  await act(async () => {
    h.emitSse('entries', {
      id: conv.id,
      revision: 4,
      entries: [
        { id: 'a-1', at: 2, kind: 'assistant', text: 'Initial text + streamed', streaming: false },
        { id: 'a-2', at: 3, kind: 'assistant', text: 'Second paragraph', streaming: true },
      ],
    })
  })
  const transcriptText = textContent(page.tree.root.findByProps({ className: 'acp-column' }))
  assert.match(transcriptText, /First question/)
  assert.match(transcriptText, /Initial text \+ streamed/)
  assert.match(transcriptText, /Second paragraph/)

  // Stale delta (revision <= current) is ignored
  await act(async () => {
    h.emitSse('entries', {
      id: conv.id,
      revision: 4,
      entries: [{ id: 'a-2', at: 3, kind: 'assistant', text: 'STALE OVERWRITE', streaming: false }],
    })
  })
  assert.doesNotMatch(textContent(page.tree.root.findByProps({ className: 'acp-column' })), /STALE OVERWRITE/)

  // With SSE open, send and rename do not trigger redundant GET /state or GET /conversation refreshes
  const stateFetchesBefore = h.stateFetchCount
  const convFetchesBefore = h.convFetchCount

  const textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'Follow up' } }) })
  await act(async () => { page.tree.root.findByProps({ className: 'acp-send' }).props.onClick() })
  assert.equal(h.actionCalls.some(c => c.action === 'prompt' && c.text === 'Follow up'), true)
  assert.equal(h.stateFetchCount, stateFetchesBefore)
  assert.equal(h.convFetchCount, convFetchesBefore)
})
