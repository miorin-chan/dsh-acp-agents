import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import { createElement, type ComponentType } from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'
import type { AcpConversationView, AcpProcessView, AcpStateView } from '../src/lib/session-protocol.ts'
import { ACP_ACTIVE_SESSION_SERVICE, type AcpActiveSessionService, type AcpActiveSessionSnapshot } from '../src/lib/companion.ts'

const appRequire = createRequire(import.meta.url)
const nativeId = `session-${crypto.randomUUID()}`
const storedId = `session-${crypto.randomUUID()}`
const globals = globalThis as Record<string, unknown>
const { plugin, primitives } = await loadClientBundle(new URL('../client.js', import.meta.url).href, appRequire)

function processOf(conversation: Pick<AcpConversationView, 'id' | 'profileId' | 'profileLabel' | 'cwd' | 'status'>): AcpProcessView {
  const { id, profileId, profileLabel, cwd, status } = conversation
  return { id: `child-${id}`, conversationId: id, profileId, profileLabel, cwd, startedAt: 1,
    status: status === 'running' || status === 'starting' ? status : 'idle' }
}

function navigationHub() {
  let source
  const context = { wide: true, closePopover() {}, focusHeading() {} }
  return {
    version: 1,
    registerSource(feed) { source = feed; return () => { source = undefined } },
    get source() { return source },
    rows: () => source.items.getSnapshot(),
    open: (id: string) => act(async () => { source.onActivate(`child-${id}`, context) }),
    context,
  }
}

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
  'number.thousand': '{value}K',
  'number.million': '{value}M',
}

const CONVERSATION_EN: Labels = {
  'hero.headline': 'Into the Unknown',
  'hero.preview': 'Preview',
  'hero.chooseWorkspace': 'Choose workspace',
  'header.more': 'More actions',
  'session.hierarchy': 'Session hierarchy',
  'context.aria': '{percent} of context used',
  'context.used': 'Context used',
  'input.send': 'Send message',
  'input.stop': 'Stop generating',
  'input.sending': 'Sending message',
  'input.send.queue': 'Queue message',
  'input.send.steer': 'Steer message',
  'placeholder.steerQueue': 'Cmd/Ctrl+Enter to steer all queued messages',
  'queue.count': '{n} queued messages',
  'queue.edit': 'Edit queued message',
  'queue.remove': 'Remove queued message',
  'queue.steer': 'Steer',
  'todo.title': 'To-dos',
  'todo.rowTitle': 'Update to-do list',
  'todo.completed': '{done}/{total} completed',
  'todo.progress.done': '{done} completed',
  'todo.progress.active': '{active} in progress',
  'todo.progress.pending': '{pending} pending',
  'todo.status.completed': 'Completed',
  'todo.status.inProgress': 'In progress',
  'todo.status.pending': 'Pending',
  'tool.title.read': 'Read',
  'tool.title.write': 'Write',
  'tool.title.edit': 'Edit',
  'tool.title.bash': 'Bash',
  'tool.title.search': 'Search',
  'tool.title.webFetch': 'Fetch',
  'tool.title.generic': 'Tool call',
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

const CHAT_EN: Labels = {
  'message.think': 'Think',
  'message.stopped': 'Stopped',
  'message.turnProcess.worked': 'Completed',
  'message.turnProcess.took': 'Completed in ',
  'message.turnProcess.failed': 'Failed',
  'message.turnProcess.separator': ' · ',
  'message.stepProcess.thinking': 'Analyzing the request',
  'message.stepProcess.read': 'Reading files',
  'message.stepProcess.write': 'Writing files',
  'message.stepProcess.edit': 'Editing files',
  'message.stepProcess.search': 'Searching code',
  'message.stepProcess.commands': 'Running commands',
  'message.stepProcess.webFetch': 'Visiting web pages',
  'message.stepProcess.plan': 'Updating the plan',
  'message.stepProcess.tools': 'Calling tools',
  'message.stepProcess.done.thinking': 'Analysis completed',
  'message.stepProcess.done.read': 'Read files',
  'message.stepProcess.done.write': 'Wrote files',
  'message.stepProcess.done.edit': 'Edited files',
  'message.stepProcess.done.search': 'Searched code',
  'message.stepProcess.done.commands': 'Ran commands',
  'message.stepProcess.done.webFetch': 'Visited web pages',
  'message.stepProcess.done.plan': 'Updated the plan',
  'message.stepProcess.done.tools': 'Called tools',
  'message.stepProcess.joinTwo': '{first} and {second}',
  'message.stepProcess.comma': ', ',
  'message.stepProcess.sharedPrefix': '',
  'message.stepProcess.more': '{title}, etc.',
  'message.turnUsage.title': 'Turn usage',
  'message.turnUsage.consumed': 'Usage {total}',
  'message.turnUsage.model': 'Provider / model',
  'message.turnUsage.count': '{count} tok',
  'chat.toBottom': 'Back to bottom',
  'chat.deepDiving': 'Deep diving',
  'chat.deepDivingFor': 'Deep diving for {duration} ···',
  'duration.secondUnit': 's',
  'duration.minuteUnit': 'm ',
  'duration.hourUnit': 'h ',
  'clock.md': '{m}/{d}',
  'clock.ymd': '{y}-{m}-{d}',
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
  readonly storage?: ReturnType<typeof createStorageStub>
  readonly initialStorage?: Readonly<Record<string, string>>
  readonly chatSettings?: Readonly<Record<string, unknown>>
  readonly conversationSettings?: Readonly<Record<string, unknown>>
  readonly withConfigForms?: boolean
  readonly onAction?: (body: Record<string, unknown>) => Response | Promise<Response>
  readonly onHandoff?: () => Response | Promise<Response>
  readonly onOpenSession?: (id: string) => void
  readonly nativeSessions?: { list: { getSnapshot(): { byId: Record<string, unknown> } }; refresh(): Promise<void> }
  readonly onRefine?: (request: RequestInit) => Response | Promise<Response>
  readonly speechRemote?: unknown
  readonly onOpenBundle?: (packageName: string) => void
  readonly onCloseContextMenus?: () => void
  readonly activityHub?: unknown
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
  const storage = options.storage ?? createStorageStub()
  if (options.initialStorage !== undefined) {
    for (const [key, value] of Object.entries(options.initialStorage)) {
      storage.setItem(key, value)
    }
  }
  globals.document = doc
  globals.localStorage = storage
  globals.EventSource = MockEventSource

  const state: AcpStateView = options.initialState ?? {
    revision: 1,
    defaultCwd: '/repo',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [],
    processes: [],
  }
  const conversations = { ...options.conversations }
  const actionCalls: Record<string, unknown>[] = []
  const handoffCalls: Record<string, unknown>[] = []
  const workspaceSnapshot = { phase: 'ready' as const, items: options.workspaces ?? [] }
  let chatSettingsValue: Readonly<Record<string, unknown>> | undefined = options.chatSettings
  const chatSettingsListeners = new Set<() => void>()
  const chatSettingsForm = {
    getSnapshot() {
      return { value: chatSettingsValue }
    },
    subscribe(listener: () => void) {
      chatSettingsListeners.add(listener)
      return () => { chatSettingsListeners.delete(listener) }
    },
  }
  let convSettingsValue: Readonly<Record<string, unknown>> | undefined = options.conversationSettings
  const convSettingsListeners = new Set<() => void>()
  const convSettingsForm = {
    getSnapshot() {
      return { value: convSettingsValue }
    },
    subscribe(listener: () => void) {
      convSettingsListeners.add(listener)
      return () => { convSettingsListeners.delete(listener) }
    },
  }

  let stateFetchCount = 0
  let convFetchCount = 0
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://host.invalid/harness/')
    if (url.pathname.endsWith('/api/dictation-refine/retry') && options.onRefine) return options.onRefine(init!)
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
    if (url.href === 'https://host.invalid/harness/api/acp-agents/sessions/transfer') {
      assert.equal(init?.method, 'POST')
      assert.equal(init?.credentials, 'same-origin')
      assert.equal(new Headers(init?.headers).get('content-type'), 'application/json')
      handoffCalls.push(JSON.parse(String(init?.body)))
      return options.onHandoff?.() ?? Response.json({ ok: true, id: nativeId, attached: true })
    }
    return new Response(null, { status: 404 })
  })

  const translationsByNs: Record<string, Record<string, Labels>> = {
    common: { en: COMMON_EN },
    conversation: { en: CONVERSATION_EN },
    chat: { en: CHAT_EN },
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
      getLocale: () => ({ active: 'en' }),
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
      if (deps.length === 1 && deps[0] === 'layout') {
        cb({
          effect: runEffect,
          slots: slotRegistry,
          get(name: string) {
            if (name === 'sessions') return options.nativeSessions
            if (name === 'uiWorkspace' && options.onOpenSession) return { openSession: options.onOpenSession }
          },
          layout: {
            selectPanel(id: string) {
              selectedPanels.push(id)
            },
          },
          inject(childDeps: readonly string[], childCb: (childScope: unknown) => void) {
            const committed = new Set(['locale', 'slots', 'layout', ...childDeps])
            const makeGuardedChildScope = (services: Readonly<Record<string, unknown>>) => new Proxy({
              effect: runEffect,
              get(name: string) {
                return services[name]
              },
            }, {
              get(target, prop, receiver) {
                if (typeof prop === 'symbol' || prop in target) return Reflect.get(target, prop, receiver)
                if (committed.has(prop)) return services[prop]
                throw new Error(`cannot get property "${prop}" without inject`)
              },
            })
            if (childDeps.length === 1 && childDeps[0] === 'sidebarActivityHub') {
              if (options.activityHub) childCb(makeGuardedChildScope({ sidebarActivityHub: options.activityHub }))
              return
            }
            if (childDeps.length === 1 && childDeps[0] === 'configForms') {
              if (options.withConfigForms ?? (options.chatSettings !== undefined || options.conversationSettings !== undefined)) {
                childCb(makeGuardedChildScope({
                  configForms: {
                    get(namespace: string) {
                      if (namespace === 'ui-chat') return chatSettingsForm
                      if (namespace === 'ui-conversation') return convSettingsForm
                      return undefined
                    },
                  },
                }))
              }
              return
            }
            if (childDeps.length === 1 && childDeps[0] === 'remote.speech') {
              if (options.speechRemote !== undefined) {
                childCb(makeGuardedChildScope({
                  'remote.speech': options.speechRemote,
                  remote: { speech: options.speechRemote },
                }))
              }
              return
            }
            if (childDeps.length === 1 && childDeps[0] === 'pluginNavigation') {
              if (options.onOpenBundle !== undefined) {
                const nav = { openBundle: options.onOpenBundle }
                childCb(makeGuardedChildScope({ pluginNavigation: nav }))
              }
              return
            }
            if (childDeps.length === 1 && childDeps[0] === 'contextMenus') {
              if (options.onCloseContextMenus !== undefined) {
                const menus = { close: options.onCloseContextMenus }
                childCb(makeGuardedChildScope({ contextMenus: menus }))
              }
              return
            }
            assert.fail(`unexpected child inject deps: ${childDeps.join(',')}`)
          },
        })
        return
      }
      if (deps[0] === 'sessionPanelActivities' || deps[0] === 'inputTriggers') return
      assert.fail(`unexpected inject deps: ${deps.join(',')}`)
    },
  }

  plugin.apply(ctx)
  const labels = translationsByNs.acpSessions!.en
  const tSession = createTranslator(labels, COMMON_EN)
  const useWorkspaces = <S,>(selector: (snap: typeof workspaceSnapshot) => S) => selector(workspaceSnapshot)
  const renderFactorySlot = (name: string, props: Record<string, unknown>) => {
    if (name === 'workspace.picker') {
      return createElement('div', {
        'data-factory': 'workspace.picker',
        'data-open': Boolean(props.open),
        'data-selected-id': typeof props.selectedId === 'string' ? props.selectedId : '',
        onPick: props.onPick,
        onClose: props.onClose,
      })
    }
    if (name === 'conversation.chat.reasoning.content') {
      return createElement(
        'div',
        {
          'data-factory': 'conversation.chat.reasoning.content',
          'data-running': Boolean(props.running),
        },
        typeof props.text === 'string' ? props.text : '',
      )
    }
    return null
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

  function mount(
    slotName: string,
    extraProps: Record<string, unknown> = {},
    mountOptions: { readonly createNodeMock?: (element: { readonly type: unknown; readonly props: Record<string, unknown> }) => unknown } = {},
  ) {
    const found = slots.find(s => s.meta.name === slotName)
    assert.ok(found, `expected slot ${slotName} to be registered`)
    const translate = typeof found.meta.locale === 'string' ? ctx.locale.bind(found.meta.locale) : tSession
    let tree!: ReactTestRenderer
    const mocksByClass = new Map<string, { inert: boolean }>()
    return {
      async render(props: Record<string, unknown> = extraProps) {
        await act(async () => {
          const el = createElement(found.component, {
            t: translate,
            useWorkspaces,
            renderFactorySlot,
            ...props,
          })
          if (tree === undefined) {
            tree = create(el, {
              createNodeMock(element) {
                if (mountOptions.createNodeMock !== undefined) {
                  const custom = mountOptions.createNodeMock(
                    element as unknown as { readonly type: unknown; readonly props: Record<string, unknown> },
                  )
                  if (custom !== undefined) return custom
                }
                const className = typeof (element.props as { className?: unknown })?.className === 'string'
                  ? (element.props as { className: string }).className
                  : ''
                const node = {
                  inert: false,
                  focus() {},
                  style: {},
                  scrollHeight: 0,
                  scrollTop: 0,
                  clientHeight: 0,
                  toggleAttribute() {},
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
    handoffCalls,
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
    setChatSettings(next: Readonly<Record<string, unknown>> | undefined) {
      chatSettingsValue = next
      for (const listener of chatSettingsListeners) listener()
    },
    get chatSettingsListenerCount() {
      return chatSettingsListeners.size
    },
    setConversationSettings(next: Readonly<Record<string, unknown>> | undefined) {
      convSettingsValue = next
      for (const listener of convSettingsListeners) listener()
    },
    get conversationSettingsListenerCount() {
      return convSettingsListeners.size
    },
  }
}

test('standalone mode registers launch shortcuts without a dedicated session list and disposes cleanly', t => {
  const h = harness(t)
  const names = h.slots.map(s => String(s.meta.name))
  assert.equal(names.includes('conversation.session.panel.activity.item.content'), true)
  assert.equal(names.includes('conversation.session.panel.section'), false)
  assert.equal(names.includes('conversation.session.panel.activity.icon'), true)
  assert.equal(names.includes('conversation.session.header.actions.subagent.footer'), false)
  assert.equal(names.includes('main'), true)
  assert.equal(names.includes('sidebar.panellist'), true)
  assert.equal(names.includes('sidebar.footer.action'), false)
  assert.equal(names.includes('shell.overlay'), true)
  assert.equal(names.includes('sidebar.right.pane.tab'), false)
  assert.equal(names.includes('sidebar.right.pane.tab.title'), false)

  const mainSlot = h.slots.find(s => s.meta.name === 'main')!
  const navSlot = h.slots.find(s => s.meta.name === 'sidebar.panellist')!
  const overlaySlot = h.slots.find(s => s.meta.name === 'shell.overlay')!
  assert.equal(mainSlot.meta.key, 'acp-sessions')
  assert.equal(navSlot.meta.id, 'acp-sessions')
  assert.equal(overlaySlot.meta.id, 'acp-sessions-collapsed-new')

  assert.equal(h.styles.length, 1)
  assert.equal(h.styles[0]?.removed, false)

  for (const dispose of h.disposers) dispose()
  assert.equal(h.slots.length, 0)
  assert.equal(h.styles[0]?.removed, true)
})

test('failed activity registration releases the feed and retains the standalone permission dock', async t => {
  const conv = {
    id: 'standalone', title: 'Test', profileId: 'codex', profileLabel: 'Codex', cwd: '/work', live: true,
    hasSession: true, status: 'running' as const, pendingPermission: true, cancelling: false, updatedAt: 1, revision: 1,
  }
  let registered = false
  const h = harness(t, {
    activityHub: { version: 1, registerSource() { registered = true; throw new Error('registration failed') } },
    initialStorage: { 'dsh-acp-agents.session.active': conv.id },
    initialState: { revision: 1, defaultCwd: '/work', profiles: [], conversations: [conv], processes: [processOf(conv)] },
    conversations: { [conv.id]: { ...conv, createdAt: 1, configOptions: [], entries: [
      { kind: 'permission', id: 'test', requestId: 'test', title: 'Review', at: 1, status: 'pending', options: [] },
    ] } },
  })
  assert.ok(registered)
  assert.ok(h.slots.some(entry => entry.meta.name === 'sidebar.panellist'))
  assert.ok(!h.slots.some(entry => entry.meta.name === 'sidebar.footer.action'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.eventSources.length, 0)
  const page = h.mount('main')
  await page.render()
  assert.ok(page.tree.root.findByProps({ className: 'acp-approval-card' }))
  assert.deepEqual(h.actionCalls, [])
})

test('standalone launcher renders the icon primitive directly without a wrapper span', t => {
  const h = harness(t)
  const navSlot = h.slots.find(s => s.meta.name === 'sidebar.panellist')!
  let tree!: ReactTestRenderer
  act(() => {
    tree = create(createElement(navSlot.component, { size: 18, active: false }))
  })
  t.after(() => act(() => { tree.unmount() }))

  assert.equal(tree.root.children.length, 1)
  const firstChild = tree.root.children[0] as ReactTestInstance
  assert.equal(firstChild.type, primitives.IconAgentPresetOutlineRegular)
  const json = tree.toJSON() as { type: string; props: Record<string, unknown> }
  assert.equal(json.props['data-primitive'], 'IconAgentPresetOutlineRegular')
})

test('hub navigation coexists with the global launchers and tracks the mounted page', async t => {
  const summary = {
    id: 'conv-1',
    title: 'Fix CSS tokens',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    status: 'running' as const,
    live: true,
    hasSession: true,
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
    processes: [processOf(summary)],
  }
  const hub = navigationHub()
  const h = harness(t, {
    activityHub: hub,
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
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.slots.some(({ meta }) => meta.name === 'sidebar.footer.action'), false)
  for (const name of ['sidebar.panellist', 'shell.overlay']) assert.equal(h.slots.filter(s => s.meta.name === name).length, 1)
  assert.equal(hub.rows().length, 1)
  assert.equal('renderHeaderAction' in hub.source, false)
  assert.equal(hub.rows()[0].subtitle, 'Codex')
  assert.equal(hub.rows()[0].current, false)
  await hub.open('conv-1')
  assert.equal(h.selectedPanels.at(-1), 'acp-sessions')
  const page = h.mount('main')
  await page.render()
  assert.equal(hub.rows()[0].current, true)
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), 'conv-1')
  await act(async () => { page.tree.unmount() })
  assert.equal(hub.rows()[0].current, false)
})

test('hub follows a spawned child through preload, promotion and exit independently of session activity', async t => {
  const hub = navigationHub()
  const profile = { profileId: 'codex', profileLabel: 'Codex', cwd: '/repo' }
  const conversation = { ...profile, id: 'new', title: 'New task', status: 'starting' as const, live: false,
    hasSession: false, createdAt: 2, updatedAt: 2, revision: 1, pendingPermission: false, cancelling: false,
    entries: [], configOptions: [] }
  const child = { ...profile, id: 'staged-88', status: 'starting' as const, startedAt: 15 }
  const state = { revision: 1, defaultCwd: '/repo', profiles: [{ id: 'codex', label: 'Codex' }],
    staged: { ...profile, id: child.id, status: 'starting' as const, configOptions: [] },
    conversations: [{ ...conversation, id: 'companion', status: 'running' as const, live: true },
      { ...conversation, id: 'requested' }], processes: [] }
  const h = harness(t, { activityHub: hub, initialState: state, conversations: { new: conversation } })
  const page = h.mount('main')
  await page.render()
  assert.deepEqual(hub.rows(), [])
  const update = (patch: Partial<AcpStateView>) => act(async () => {
    h.emitSse('state', { ...state, ...patch, revision: ++state.revision })
  })
  await update({ processes: [child] })
  assert.deepEqual(hub.rows().map(r => [r.id, r.title, r.meta]), [[child.id, h.labels.processPreload, h.labels.creating]])
  await update({ staged: { ...state.staged, status: 'ready' }, processes: [{ ...child, status: 'idle' }] })
  await act(async () => hub.source.onActivate(child.id, hub.context))
  assert.equal(h.selectedPanels.at(-1), 'acp-sessions')
  assert.equal(hub.rows()[0].current, true)
  assert.equal(h.convFetchCount, 0)
  const promoted = { ...child, conversationId: conversation.id, status: 'running' as const }
  const history = { staged: undefined, conversations: [...state.conversations, conversation] }
  await update({ ...history, processes: [promoted] })
  assert.deepEqual(hub.rows().map(r => [r.id, r.title, r.meta, r.timestamp]),
    [[child.id, conversation.title, h.labels.working, child.startedAt]])
  await act(async () => hub.source.onActivate(child.id, hub.context))
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), 'new')
  assert.equal(hub.rows()[0].current, true)
  await update({ ...history, processes: [{ ...promoted, status: 'stopping' }] })
  assert.deepEqual(hub.rows().map(r => [r.id, r.urgency, r.meta]), [[child.id, 'warning', h.labels.processStopping]])
  await update({ ...history, processes: [] })
  assert.deepEqual(hub.rows(), [])
  assert.equal(tabTitle(page.tree.root.findByProps({ role: 'tab', 'aria-selected': true })), conversation.title)
  const before = h.selectedPanels.length
  await act(async () => hub.source.onActivate(child.id, hub.context))
  assert.equal(h.selectedPanels.length, before)
  assert.deepEqual(h.actionCalls, [])
})

function tabTitle(tab: ReactTestInstance) {
  return textContent(tab.findByProps({ className: 'acp-main-title-text' }))
}

function tabFixture(t, initialStorage = {}, onAction?) {
  const hub = navigationHub()
  const conversations = ['a', 'b', 'c'].map(id => ({ id, title: `Tab ${id}`, cwd: '/repo',
    profileId: 'codex', profileLabel: 'Codex', status: 'idle' as const, live: true, hasSession: true, createdAt: 1, updatedAt: 2,
    revision: 1, pendingPermission: false, cancelling: false, entries: [], configOptions: [] }))
  const state = { revision: 1, profiles: [{ id: 'codex', label: 'Codex' }], defaultCwd: '/repo', conversations,
    processes: conversations.map(processOf) }
  const h = harness(t, { initialStorage, activityHub: hub, initialState: state, onAction,
    conversations: Object.fromEntries(conversations.map(c => [c.id, c])) })
  const page = h.mount('main')
  const tabs = () => page.tree.root.findAllByProps({ role: 'tab' })
  const selected = () => page.tree.root.findByProps({ role: 'tab', 'aria-selected': true })
  const press = (key, repeat = false) => act(async () => selected().props.onKeyDown({
    key, repeat, nativeEvent: {}, preventDefault() {}, stopPropagation() {},
  }))
  const click = className => act(async () => page.tree.root.findByProps({ className }).props.onClick())
  return { h, page, hub, state, tabs, selected, press, click }
}

test('hub and tabs share a stable order, preserve drafts and close right then left without host actions', async t => {
  const { h, page, hub, state, tabs, selected, press } = tabFixture(t)
  await page.render()
  assert.equal(tabs().length, 0)
  await hub.open('a')
  const scroll = page.mockOf('acp-scroll-body')
  Object.assign(scroll, { scrollHeight: 900, scrollTop: 125, clientHeight: 250 })
  await act(async () => page.tree.root.findByProps({ className: 'acp-scroll-body' }).props.onScroll())
  await act(async () => page.tree.root.findByType('textarea').props.onChange({ target: { value: 'draft A' } }))
  await hub.open('b')
  await hub.open('c')
  await hub.open('b')
  await act(async () => h.emitSse('state', { ...state, revision: 2, conversations: state.conversations.toReversed() }))
  assert.deepEqual(tabs().map(tabTitle), ['Tab a', 'Tab b', 'Tab c'])
  assert.equal(tabTitle(selected()), 'Tab b')
  await press('Delete', true)
  assert.equal(tabs().length, 3)
  await press('Delete')
  assert.equal(tabTitle(selected()), 'Tab c')
  await press('Delete')
  assert.equal(tabTitle(selected()), 'Tab a')
  assert.equal(scroll.scrollTop, 125)
  assert.equal(page.tree.root.findByType('textarea').props.value, 'draft A')
  await press('Delete')
  assert.equal(tabs().length, 0)
  assert.equal(hub.rows().length, 3)
  await hub.open('a')
  assert.equal(page.tree.root.findByType('textarea').props.value, 'draft A')
  assert.deepEqual(h.actionCalls, [])
})

test('tab restore removes unknown and duplicate IDs and tracks catalog deletion without reordering', async t => {
  const { h, page, tabs, state, press, selected } = tabFixture(t, {
    'dsh-acp-agents.session.tabs': '["c", "a", "missing", "b", "a", 4]',
    'dsh-acp-agents.session.active': 'a',
  })
  await page.render()
  assert.deepEqual(tabs().map(tabTitle), ['Tab c', 'Tab a', 'Tab b'])
  assert.equal(tabTitle(selected()), 'Tab a')
  await press('Home')
  assert.equal(tabTitle(selected()), 'Tab c')
  await press('ArrowLeft')
  assert.equal(tabTitle(selected()), 'Tab b')
  await press('ArrowRight')
  assert.equal(tabTitle(selected()), 'Tab c')
  await press('End')
  assert.equal(tabTitle(selected()), 'Tab b')
  await act(async () => h.emitSse('state', { ...state, revision: 2, conversations: state.conversations.slice(0, 1),
    processes: state.processes.slice(0, 1) }))
  assert.deepEqual(tabs().map(tabTitle), ['Tab a'])
  assert.equal(h.storage.getItem('dsh-acp-agents.session.tabs'), '["a"]')
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), 'a')
})

test('repeated plus reuses a temporary tab, closing it returns to the prior tab and keeps the draft', async t => {
  const { h, page, hub, tabs, selected, click, press } = tabFixture(t)
  await page.render()
  await hub.open('a')
  await hub.open('b')
  await hub.open('a')
  await click('acp-tab-add')
  await act(async () => page.tree.root.findByType('textarea').props.onChange({ target: { value: 'next' } }))
  await click('acp-tab-add')
  assert.deepEqual(tabs().map(tabTitle), ['Tab a', 'Tab b', h.labels.newConversation])
  await press('Delete')
  assert.equal(tabTitle(selected()), 'Tab a')
  await click('acp-tab-add')
  assert.equal(page.tree.root.findByType('textarea').props.value, 'next')
  await act(async () => page.tree.root.findAllByProps({ className: 'acp-tab-close' })[0].props.onClick())
  await press('Delete')
  assert.equal(tabTitle(selected()), 'Tab b')
  assert.deepEqual(h.actionCalls, [])
})

test('live handoff copies exactly the selected view and remembers the level without disturbing drafts', async t => {
  const { h, page, hub, state } = tabFixture(t)
  const writes: string[] = []
  t.mock.method(primitives, 'writeClipboard', async (text: string) => {
    writes.push(text)
    return writes.length > 1
  })
  const entries = [
    { id: 'u', kind: 'user', at: 1, text: 'original request', endedAt: 4, stopReason: 'end_turn' },
    { id: 'a', kind: 'assistant', at: 2, text: 'progress update', streaming: false },
    { id: 't', kind: 'tool', at: 3, title: 'Read', toolKind: 'read', toolCallId: 't', status: 'completed',
      locations: [{ path: 'proof.ts' }] },
    { id: 'r', kind: 'assistant', at: 4, text: 'final answer', streaming: false },
  ]
  const open = async () => {
    await act(async () => page.tree.root.findByProps({ 'aria-label': 'More actions' }).props.onClick())
    await act(async () => page.tree.root.findByProps({ 'data-menu-item': 'handoff' }).props.onClick())
  }
  const dialog = () => page.tree.root.findByProps({ 'data-primitive': 'Modal', 'aria-label': h.labels.handoffTitle })
  const preview = () => dialog().findByType('textarea').props.value
  const toggle = () => act(async () => dialog().findByProps({ className: 'acp-handoff-toggle' }).props.onClick())
  const footer = () => dialog().findByProps({ className: 'acp-modal-footer acp-handoff-footer' })
    .findAllByProps({ 'data-primitive': 'Button' })
  const choose = (level: string) => act(async () => dialog().findByProps({ 'data-segment': level }).props.onClick())
  await page.render()
  await hub.open('a')
  await act(async () => page.tree.root.findByType('textarea').props.onChange({ target: { value: 'private draft' } }))
  await act(async () => h.emitSse('conversation', { revision: 2, conversation: { ...state.conversations[0], revision: 2, entries } }))
  await open()
  const structure = () => dialog().findByProps({ className: 'acp-handoff-structure' })
  assert.equal(structure().findAllByType('section').length, 1)
  assert.equal(structure().findByType('time').props.dateTime, new Date(1).toISOString())
  assert.match(textContent(structure()), /original request.*proof.ts.*final answer/s)
  assert.doesNotMatch(textContent(structure()), /private draft|progress update/)
  await toggle()
  assert.equal(dialog().findByType('textarea').props.readOnly, true)
  assert.equal(dialog().findByProps({ 'data-segment': 'summary' }).props['data-selected'], true)
  assert.match(preview(), /original request.*proof.ts/s)
  assert.doesNotMatch(preview(), /private draft|progress update/)
  await act(async () => h.emitSse('entries', { id: 'a', baseRevision: 2, revision: 3,
    entries: [{ ...entries[3], text: 'updated final answer' }] }))
  assert.match(preview(), /updated final answer/)
  assert.equal(footer()[2].props.disabled, false)
  assert.ok(textContent(dialog()).includes(h.labels['takeover.updated']))
  await choose('brief')
  assert.match(preview(), /final answer/)
  assert.doesNotMatch(preview(), /proof.ts/)
  await choose('detailed')
  assert.match(preview(), /progress update.*proof.ts.*final answer/s)
  const exact = preview()
  await toggle()
  assert.match(textContent(structure()), /progress update.*proof.ts.*final answer/s)
  assert.deepEqual(writes, [])
  await act(async () => footer()[1].props.onClick())
  assert.equal(preview(), exact)
  assert.equal(textContent(dialog().findByProps({ role: 'alert' })), h.labels.handoffCopyFailed)
  await act(async () => footer()[1].props.onClick())
  assert.equal(textContent(footer()[1]), 'Copied')
  assert.deepEqual(writes, [exact, exact])
  await choose('brief')
  assert.equal(textContent(footer()[1]), h.labels.handoffCopy)
  await act(async () => footer()[0].props.onClick())
  assert.equal(page.tree.root.findByType('textarea').props.value, 'private draft')
  await open()
  assert.equal(dialog().findByProps({ 'data-segment': 'brief' }).props['data-selected'], true)
  await act(async () => h.emitSse('conversation', { revision: 4, conversation: { ...state.conversations[0], revision: 4, entries: [] } }))
  assert.equal(footer()[1].props.disabled, true)
  assert.equal(footer()[2].props.disabled, true)
  assert.ok(textContent(dialog()).includes(h.labels.handoffEmpty))
  await hub.open('b')
  assert.equal(page.tree.root.findAllByProps({ 'data-primitive': 'Modal' }).length, 0)
  assert.deepEqual(h.actionCalls, [])
  assert.deepEqual(h.handoffCalls, [])
  assert.equal(writes.length, 2)
})

async function nativeHandoffFixture(t: TestContext, options: Pick<NonNullable<Parameters<typeof harness>[1]>,
  'onHandoff' | 'onOpenSession' | 'nativeSessions'> & { sameWorkspace?: boolean } = {}) {
  const hub = navigationHub()
  const conversations = ['a', 'b'].map(id => ({ id, title: `Source ${id}`,
    workspaceId: options.sameWorkspace ? 'ws' : undefined,
    cwd: options.sameWorkspace ? '/registered/target' : '/unregistered',
    profileId: 'codex', profileLabel: 'Codex', status: 'idle' as const, live: true, hasSession: true,
    createdAt: 1, updatedAt: 2, revision: 7, pendingPermission: false, cancelling: false, configOptions: [],
    entries: [{ id: 'u', kind: 'user' as const, at: 1, text: `Request ${id}`, endedAt: 3, stopReason: 'end_turn' },
      { id: 'a', kind: 'assistant' as const, at: 2, text: 'Saved answer', streaming: false }] }))
  const workspaces = [{ workspaceId: 'ws', title: 'Target', path: '/registered/target' }]
  const byId: Record<string, unknown> = {}
  const nativeSessions = options.nativeSessions ?? {
    list: { getSnapshot: () => ({ byId }) },
    async refresh() { byId[nativeId] = {}; byId[storedId] = {} },
  }
  const h = harness(t, { ...options, nativeSessions, activityHub: hub, workspaces,
    initialState: { revision: 10, profiles: [{ id: 'codex', label: 'Codex' }], defaultCwd: '/repo', conversations,
      processes: conversations.map(processOf) },
    conversations: Object.fromEntries(conversations.map(c => [c.id, c])) })
  const page = h.mount('main')
  const dialog = () => page.tree.root.findByProps({ 'data-primitive': 'Modal', 'aria-label': h.labels.handoffTitle })
  const button = (label: string) => {
    const control = dialog().findAllByProps({ 'data-primitive': 'Button' }).find(item => textContent(item) === label)
    assert.ok(control, label)
    return control
  }
  const click = (label: string) => act(async () => button(label).props.onClick())
  const open = async () => {
    await act(async () => page.tree.root.findByProps({ 'aria-label': 'More actions' }).props.onClick())
    await act(async () => page.tree.root.findByProps({ 'data-menu-item': 'handoff' }).props.onClick())
  }
  const choose = (mode: string) => act(async () => dialog().findByProps({ 'data-segment': mode }).props.onClick())
  const pick = async (id = 'ws', mode = 'copy') => {
    if (!dialog().findByProps({ 'data-segment': mode }).props['data-selected']) await choose(mode)
    await act(async () => dialog().findByProps({ 'aria-label': 'Choose workspace' }).props.onClick())
    const picker = dialog().findByProps({ 'data-factory': 'workspace.picker' })
    assert.equal(picker.props['data-open'], true)
    await act(async () => picker.props.onPick(id))
  }
  await page.render()
  await hub.open('a')
  await act(async () => page.tree.root.findByType('textarea').props.onChange({ target: { value: 'private draft' } }))
  await open()
  await act(async () => button(h.labels.handoffCreate).props.onClick({ detail: 1, clientX: 11, clientY: 23, timeStamp: 1000 }))
  return { h, page, hub, conversations, workspaces, dialog, button, click, open, pick, choose }
}

test('native handoff needs an explicit registered target and confirmation and sends the exact preview once', async t => {
  const opened: string[] = []
  const { h, dialog, button, click, page, pick, open, workspaces, choose } = await nativeHandoffFixture(t, {
    onOpenSession: id => { opened.push(id) },
  })
  const confirm = () => button(h.labels.handoffConfirm)
  assert.ok(textContent(dialog()).includes(h.labels.handoffSafety))
  assert.match(textContent(dialog()), /ACP.*Source a.*codex.*·\s+a\b/)
  assert.equal(button(h.labels['takeover.confirm']).props.disabled, true)
  assert.ok(textContent(dialog()).includes(h.labels['takeover.workspace']))
  await choose('copy')
  assert.equal(confirm().props.disabled, true)
  await pick('unknown')
  assert.equal(confirm().props.disabled, true)
  await pick()
  assert.equal(confirm().props.disabled, false)
  assert.ok(textContent(dialog()).includes('/registered/target'))
  workspaces[0].path = '/moved'
  await page.render()
  assert.equal(confirm().props.disabled, true)
  assert.ok(textContent(dialog()).includes(h.labels.handoffWorkspaceInvalid))
  await click('Close')
  assert.equal(page.tree.root.findByType('textarea').props.value, 'private draft')
  await open()
  await click(h.labels.handoffCreate)
  await pick()
  await act(async () => dialog().findByProps({ 'data-segment': 'detailed' }).props.onClick())
  await click(h.labels.handoffPlain)
  const text = dialog().findByType('textarea').props.value
  assert.match(text, /Request a.*Saved answer/s)
  await click(h.labels.handoffStructure)
  assert.ok(textContent(dialog()).includes('/moved'))
  assert.equal(confirm().props.disabled, false)
  assert.deepEqual(h.handoffCalls, [])
  const submit = confirm().props.onClick
  await act(async () => { submit(); submit() })
  const { turns, notice } = h.handoffCalls[0]!
  assert.ok(Array.isArray(turns) && turns.length === 1)
  assert.deepEqual(turns[0].rows.map(row => row.text), ['Request a', 'Saved answer'])
  assert.ok(typeof notice === 'string' && text.startsWith(notice))
  assert.deepEqual(h.handoffCalls, [{ mode: 'copy', id: 'a', revision: 7, level: 'detailed', locale: 'en', turns, notice,
    workspaceId: 'ws', workspacePath: '/moved', confirmed: true }])
  assert.deepEqual(h.actionCalls, [])
  assert.deepEqual(opened, [])
  assert.ok(textContent(dialog()).includes(h.labels.handoffSaved))
  await click(h.labels.handoffOpen)
  assert.deepEqual(opened, [nativeId])
  assert.equal(page.tree.root.findByType('textarea').props.value, 'private draft')
  assert.equal(h.storage.getItem('dsh-acp-agents.session.last-workspace'), null)
})

test('opening a handoff awaits a known native identity even when the initial catalog pull predates creation', async t => {
  const pending = Promise.withResolvers<void>()
  const byId: Record<string, unknown> = {}
  const opened: string[] = []
  let pulls = 0
  const { h, button, click, pick, page } = await nativeHandoffFixture(t, {
    nativeSessions: {
      list: { getSnapshot: () => ({ byId }) },
      refresh() {
        if (pulls++ < 2) return pending.promise
        byId[nativeId] = {}
        return Promise.resolve()
      },
    },
    onOpenSession(id) { opened.push(id) },
  })
  await pick()
  await click(h.labels.handoffConfirm)
  assert.equal(pulls, 1)
  await act(async () => { void button(h.labels.handoffOpen).props.onClick() })
  assert.equal(button(h.labels.handoffOpen).props.disabled, true)
  assert.deepEqual(opened, [])
  await act(async () => pending.resolve())
  assert.deepEqual(opened, [nativeId])
  assert.equal(h.handoffCalls.length, 1)
  assert.equal(page.tree.root.findByType('textarea').props.value, 'private draft')
})

test('closing a handoff while catalog refresh is pending cancels navigation but leaves the import intact', async t => {
  const pending = Promise.withResolvers<void>()
  const byId: Record<string, unknown> = {}
  const opened: string[] = []
  const { h, button, click, pick, page } = await nativeHandoffFixture(t, {
    nativeSessions: { list: { getSnapshot: () => ({ byId }) }, refresh: () => pending.promise },
    onOpenSession(id) { opened.push(id) },
  })
  await pick()
  await click(h.labels.handoffConfirm)
  await act(async () => { void button(h.labels.handoffOpen).props.onClick() })
  await click('Close')
  byId[nativeId] = {}
  await act(async () => pending.resolve())
  assert.deepEqual(opened, [])
  assert.equal(h.handoffCalls.length, 1)
  assert.equal(page.tree.root.findByType('textarea').props.value, 'private draft')
})

test('catalog failure keeps the saved receipt and prevents navigation to an unknown session', async t => {
  const byId: Record<string, unknown> = {}
  const opened: string[] = []
  const { h, click, pick, dialog } = await nativeHandoffFixture(t, {
    nativeSessions: { list: { getSnapshot: () => ({ byId }) }, async refresh() { throw new Error('offline') } },
    onOpenSession(id) { opened.push(id) },
  })
  await pick()
  await click(h.labels.handoffConfirm)
  await click(h.labels.handoffOpen)
  assert.ok(textContent(dialog()).includes(h.labels.handoffOpenFailed))
  assert.equal(dialog().findByType('code').children[0], nativeId)
  assert.deepEqual(opened, [])
  byId[nativeId] = {}
  await click(h.labels.handoffOpen)
  assert.deepEqual(opened, [nativeId])
  assert.equal(h.handoffCalls.length, 1)
})

test('a late handoff receipt stays with its source and retries opening without a second import', async t => {
  const pending = Promise.withResolvers<Response>()
  const opened: string[] = []
  const { h, dialog, click, hub, open, pick } = await nativeHandoffFixture(t, {
    onHandoff: () => pending.promise,
    onOpenSession(id) {
      opened.push(id)
      if (opened.length === 1) throw new Error('navigation failed')
    },
  })
  await pick()
  await click(h.labels.handoffConfirm)
  assert.ok(textContent(dialog()).includes(h.labels.handoffSaving))
  await click('Close')
  await open()
  assert.ok(textContent(dialog()).includes(h.labels.handoffSaving))
  await hub.open('b')
  await open()
  await act(async () => pending.resolve(Response.json({ ok: true, id: storedId, attached: false })))
  assert.match(textContent(dialog().findByType('section')), /Request b/)
  assert.deepEqual(opened, [])
  await hub.open('a')
  await open()
  assert.ok(textContent(dialog()).includes(h.labels.handoffDetached))
  await click(h.labels.handoffOpen)
  assert.ok(textContent(dialog()).includes(h.labels.handoffOpenFailed))
  assert.equal(dialog().findByType('code').children[0], storedId)
  await click(h.labels.handoffOpen)
  assert.deepEqual(opened, [storedId, storedId])
  assert.equal(h.handoffCalls.length, 1)
  assert.deepEqual(h.actionCalls, [])
})

test('handoff receipt loss still warns to check for a saved session when the preview becomes stale', async t => {
  const pending = Promise.withResolvers<Response>()
  const { h, conversations, dialog, button, click, pick } = await nativeHandoffFixture(t, { onHandoff: () => pending.promise })
  await pick()
  await click(h.labels.handoffConfirm)
  await act(async () => h.emitSse('conversation', { revision: 8, conversation: { ...conversations[0], revision: 8 } }))
  await act(async () => pending.reject(new Error('connection lost')))
  const feedback = textContent(dialog().findByProps({ role: 'alert' }))
  assert.ok(feedback.startsWith(h.labels.handoffFailed))
  assert.ok(feedback.includes(h.labels.handoffStale))
  assert.equal(button(h.labels.handoffConfirm).props.disabled, true)
  assert.equal(h.handoffCalls.length, 1)
})

test('handoff failures keep the preview and draft and explain how to recover', async t => {
  const reject = (code: string) => Response.json({ ok: false, error: { code, message: 'raw host error' } }, { status: 409 })
  const responses = [reject('invalid-workspace'), reject('internal'), Response.json({ ok: true, id: '', attached: true }),
    Response.json({ ok: true, id: nativeId }), Response.json({ ok: true, id: nativeId, attached: 'true' }),
    reject('handoff-unavailable'), reject('stale-preview')]
  const { h, page, dialog, button, click, open, pick } = await nativeHandoffFixture(t, { onHandoff: () => responses.shift()! })
  await click(h.labels.handoffPlain)
  const text = dialog().findByType('textarea').props.value
  const failure = async (message: string, disabled: boolean) => {
    await click(h.labels.handoffConfirm)
    assert.equal(textContent(dialog().findByProps({ role: 'alert' })), message)
    assert.equal(dialog().findByType('textarea').props.value, text)
    assert.equal(button(h.labels.handoffConfirm).props.disabled, disabled)
  }
  await pick()
  await failure(h.labels.handoffWorkspaceInvalid, true)
  await pick()
  for (let i = 0; i < 4; i++) await failure(h.labels.handoffFailed, false)
  await failure(h.labels.handoffUnavailable, true)
  await click('Close')
  await open()
  await click(h.labels.handoffPlain)
  await click(h.labels.handoffCreate)
  await pick()
  await failure(h.labels.handoffStale, true)
  await click('Close')
  assert.equal(page.tree.root.findByType('textarea').props.value, 'private draft')
  assert.deepEqual(h.actionCalls, [])
  assert.equal(h.handoffCalls.length, 7)
})

test('matching a path alone never enables takeover, even if only one workspace uses it', async t => {
  const { h, page, dialog, workspaces, button } = await nativeHandoffFixture(t)
  workspaces[0].path = '/unregistered'
  await page.render()
  assert.equal(button(h.labels['takeover.confirm']).props.disabled, true)
  assert.ok(textContent(dialog()).includes(h.labels['takeover.workspace']))
  assert.deepEqual(h.handoffCalls, [])
})

test('takeover refuses malformed or detached receipts and offers copy if the original workspace disappears', async t => {
  const responses = [Response.json({ ok: true, id: 'bad', attached: true }),
    Response.json({ ok: true, id: nativeId, attached: false }),
    Response.json({ ok: false, error: { code: 'invalid-workspace' } }, { status: 409 })]
  const opened: string[] = []
  const { h, page, dialog, click, choose } = await nativeHandoffFixture(t, { sameWorkspace: true,
    onOpenSession(id) { opened.push(id) }, onHandoff: () => responses.shift()! })
  for (const error of ['handoffFailed', 'handoffFailed', 'takeover.workspace']) {
    await click(h.labels['takeover.confirm'])
    const strip = page.tree.root.findByProps({ className: 'acp-resume-error-strip' })
    assert.equal(textContent(strip.findByProps({ role: 'alert' })), h.labels[error])
    assert.deepEqual(opened, [])
    await act(async () => strip.findAllByProps({ 'data-primitive': 'Button' }).find(b => textContent(b) === h.labels.handoffTitle)!.props.onClick())
    await click(h.labels.handoffCreate)
  }
  await choose('copy')
  assert.ok(dialog().findByProps({ 'aria-label': 'Choose workspace' }))
})

test('takeover requires a fresh confirmation, locks the original and opens its single destination', async t => {
  const opened: string[] = []
  const { h, page, dialog, button, conversations, click } = await nativeHandoffFixture(t, {
    sameWorkspace: true, onOpenSession(id) { opened.push(id) },
    onHandoff: () => Response.json({ ok: true, id: nativeId, attached: true }),
  })
  const confirm = () => button(h.labels['takeover.confirm'])
  assert.equal(confirm().props.disabled, false)
  assert.equal(dialog().findAllByProps({ 'data-factory': 'workspace.picker' }).length, 0)
  const stale = confirm().props.onClick
  let prevented = false
  await act(async () => {
    confirm().parent!.props.onKeyDown({ key: 'Enter', repeat: true, preventDefault() { prevented = true } })
    stale({ detail: 2 })
    stale({ detail: 1, timeStamp: 1100, clientX: 11, clientY: 23 })
  })
  assert.equal(prevented, true)
  assert.deepEqual(h.handoffCalls, [])
  const next = { ...conversations[0], revision: 8, entries: [...conversations[0].entries,
    { id: 'next', kind: 'user', at: 4, text: 'Changed input', endedAt: 5, stopReason: 'cancelled' },
    { id: 'plan', kind: 'plan', at: 5, entries: [{ status: 'pending', content: 'Unfinished' }] }] }
  await act(async () => h.emitSse('conversation', { revision: 8, conversation: next }))
  assert.match(textContent(dialog()), /Changed input.*Unfinished/s)
  assert.match(textContent(dialog().findByProps({ className: 'acp-handoff-range' })).replace(/\s+/g, ' '),
    /Last included turn · #2.*cancelled.*No confirmed final reply.*Open items from the latest plan · 1/s)
  assert.equal(confirm().props.disabled, true)
  assert.ok(textContent(dialog()).includes(h.labels.handoffStale))
  await click(h.labels['takeover.reviewAgain'])
  const submit = confirm().props.onClick
  await act(async () => { submit(); submit() })
  assert.equal(h.handoffCalls.length, 1)
  const request = h.handoffCalls[0]!
  assert.equal(request.mode, 'takeover')
  assert.equal(request.revision, 8)
  assert.equal(request.workspaceId, 'ws')
  assert.equal(request.workspacePath, conversations[0].cwd)
  assert.equal(request.turns.at(-1).anchorId, 'next')
  assert.doesNotMatch(JSON.stringify(request), /private draft/)
  assert.deepEqual(opened, [nativeId])
  assert.equal(page.tree.root.findAllByType('textarea').length, 0)
  assert.equal(page.tree.root.findAllByProps({ 'aria-label': 'More actions' }).length, 0)
  assert.ok(textContent(page.tree.root).includes(h.labels['takeover.readOnly']))
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-unsent' })), /private draft/)
  await act(async () => page.tree.root.findByProps({ role: 'tab', 'aria-selected': true }).props.onClick())
  assert.deepEqual(opened, [nativeId, nativeId])
  assert.deepEqual(h.actionCalls, [])
})

test('takeover never steals a different tab and arrow navigation can still reach the original', async t => {
  const pending = Promise.withResolvers<Response>()
  const opened: string[] = []
  const { h, page, hub, click } = await nativeHandoffFixture(t, {
    sameWorkspace: true, onOpenSession(id) { opened.push(id) }, onHandoff: () => pending.promise,
  })
  await click(h.labels['takeover.confirm'])
  assert.equal(page.tree.root.findAllByType('textarea').length, 0)
  assert.ok(textContent(page.tree.root).includes(h.labels['takeover.pending']))
  await hub.open('b')
  await act(async () => pending.resolve(Response.json({ ok: true, id: nativeId, attached: true })))
  const selected = () => page.tree.root.findByProps({ role: 'tab', 'aria-selected': true })
  assert.equal(tabTitle(selected()), 'Source b')
  await act(async () => selected().props.onKeyDown({ key: 'ArrowLeft', nativeEvent: {}, preventDefault() {}, stopPropagation() {} }))
  assert.equal(tabTitle(selected()), 'Source a')
  assert.ok(textContent(page.tree.root).includes(h.labels['takeover.readOnly']))
  assert.deepEqual(opened, [])
  await act(async () => selected().props.onClick())
  assert.deepEqual(opened, [nativeId])
  assert.equal(h.handoffCalls.length, 1)
})

test('a branch can copy a completed prefix while its source is running and awaiting approval', async t => {
  const { h, page, conversations, dialog, button, click, pick } = await nativeHandoffFixture(t, { sameWorkspace: true })
  await click('Close')
  const running = { ...conversations[0], revision: 8, status: 'running', pendingPermission: true,
    entries: [...conversations[0].entries, { id: 'later', kind: 'user', text: 'Later work', at: 4 },
      { id: 'p', kind: 'permission', requestId: 'p', status: 'pending', options: [], at: 5, title: 'Later approval' }] }
  await act(async () => h.emitSse('conversation', { revision: 8, conversation: running }))
  const branches = page.tree.root.findAllByProps({ 'aria-label': h.labels['takeover.branchHere'] })
  assert.equal(branches.length, 1)
  await act(async () => branches[0]!.props.onClick())
  assert.match(textContent(dialog()), /Request a.*Saved answer/s)
  assert.doesNotMatch(textContent(dialog()), /Later work|Later approval/)
  await click(h.labels.handoffCreate)
  assert.equal(dialog().findByProps({ 'data-segment': 'branch' }).props['data-selected'], true)
  await act(async () => dialog().findByProps({ 'data-segment': 'takeover' }).props.onClick())
  assert.equal(button(h.labels['takeover.confirm']).props.disabled, true)
  assert.ok(textContent(dialog()).includes(h.labels['takeover.busy']))
  await pick()
  assert.equal(button(h.labels.handoffConfirm).props.disabled, true)
  await pick('ws', 'branch')
  assert.equal(button(h.labels['takeover.confirmBranch']).props.disabled, false)
  await click(h.labels['takeover.confirmBranch'])
  assert.equal(h.handoffCalls.length, 1)
  assert.equal(h.handoffCalls[0]!.mode, 'branch')
  assert.equal(h.handoffCalls[0]!.cutId, 'u')
  assert.doesNotMatch(JSON.stringify(h.handoffCalls), /Later work|Later approval|private draft/)
  assert.deepEqual(h.actionCalls, [])
  await click('Close')
  assert.equal(page.tree.root.findByType('textarea').props.value, 'private draft')
})

for (const saved of [false, true]) {
  test(`pending takeover ${saved ? 'can only retry verified history' : 'can cancel before history is saved'}`, async t => {
    const opened: string[] = []
    const { h, conversations, page } = await nativeHandoffFixture(t, {
      sameWorkspace: true, onOpenSession(id) { opened.push(id) },
      onHandoff() {
        if (saved) return Response.json({ ok: true, id: nativeId, attached: true })
        Object.assign(conversations[0], { revision: 9, ownerToken: 'original-operation' })
        return Response.json({ ok: true })
      },
    })
    const takeover = { phase: 'pending', operationId: 'original-operation', targetId: nativeId, level: 'detailed',
      workspaceId: 'ws', workspacePath: '/registered/target', revision: 7, ...(saved ? { historyVerified: true } : {}) }
    await act(async () => h.emitSse('conversation', { revision: 8, conversation: { ...conversations[0], revision: 8, takeover } }))
    assert.equal(page.tree.root.findAllByType('textarea').length, 0)
    assert.equal(page.tree.root.findAllByProps({ 'data-primitive': 'Modal' }).length, 0)
    const controls = (key: string) => page.tree.root.findAllByProps({ 'data-primitive': 'Button' })
      .filter(node => textContent(node) === h.labels[key])
    assert.equal(controls('takeover.cancel').length, saved ? 0 : 1)
    assert.ok(textContent(page.tree.root).includes(h.labels[saved ? 'takeover.linking' : 'takeover.paused']))
    const action = saved ? 'takeover.retry' : 'takeover.cancel'
    await act(async () => controls(action)[0]!.props.onClick())
    const modal = page.tree.root.findByProps({ 'data-primitive': 'Modal' })
    assert.match(textContent(modal), /Details.*7.*registered\/target/s)
    assert.deepEqual(h.handoffCalls, [])
    await act(async () => controls(action).at(-1)!.props.onClick())
    assert.deepEqual(h.handoffCalls, [{ mode: saved ? 'retry' : 'cancel', id: 'a', operationId: 'original-operation', confirmed: true }])
    assert.deepEqual(opened, saved ? [nativeId] : [])
    if (!saved) assert.equal(page.tree.root.findByType('textarea').props.value, 'private draft')
    assert.deepEqual(h.actionCalls, [])
  })
}

test('takeover recovery keeps the original workspace fixed and gives actionable retry guidance', async t => {
  const errors = ['invalid-workspace', 'handoff-unavailable', 'stale-preview']
  const { h, conversations, page } = await nativeHandoffFixture(t, {
    sameWorkspace: true,
    onHandoff: () => Response.json({ ok: false, error: { code: errors.shift() } }, { status: 409 }),
  })
  const takeover = { phase: 'pending', operationId: 'original-operation', targetId: nativeId, historyVerified: true,
    level: 'brief', workspaceId: 'ws', workspacePath: '/registered/target', revision: 7 }
  await act(async () => h.emitSse('conversation', { revision: 8, conversation: { ...conversations[0], revision: 8, takeover } }))
  const retry = () => act(async () => page.tree.root.findAllByProps({ 'data-primitive': 'Button' })
    .filter(node => textContent(node) === h.labels['takeover.retry']).at(-1)!.props.onClick())
  for (const label of ['takeover.restoreWorkspace', 'takeover.unavailable', 'takeover.conflict']) {
    await retry()
    await retry()
    assert.equal(textContent(page.tree.root.findByProps({ role: 'alert' })), h.labels[label])
    assert.equal(page.tree.root.findAllByProps({ 'data-factory': 'workspace.picker' }).length, 0)
    assert.equal(page.tree.root.findAllByType('textarea').length, 0)
  }
  assert.deepEqual(h.handoffCalls, Array(3).fill({ mode: 'retry', id: 'a', operationId: 'original-operation', confirmed: true }))
})

test('failed deletion leaves the selected tab and its draft intact', async t => {
  const { h, page, hub, selected } = tabFixture(t, {}, () => Response.json({ error: 'Delete failed' }, { status: 409 }))
  await page.render()
  await hub.open('b')
  await act(async () => page.tree.root.findByType('textarea').props.onChange({ target: { value: 'unfinished' } }))
  await act(async () => page.tree.root.findByProps({ 'aria-label': 'More actions' }).props.onClick())
  await act(async () => page.tree.root.findByProps({ 'data-menu-item': 'delete' }).props.onClick())
  await act(async () => page.tree.root.findByProps({ 'data-primitive': 'Modal' })
    .findAllByProps({ 'data-primitive': 'Button' })[1].props.onClick())
  assert.deepEqual(h.actionCalls, [{ action: 'delete', id: 'b' }])
  assert.equal(tabTitle(selected()), 'Tab b')
  assert.equal(page.tree.root.findByType('textarea').props.value, 'unfinished')
})

test('a late first prompt opens its own tab without interrupting another session', async t => {
  let finish
  const { page, hub, tabs, selected, click } = tabFixture(t, {}, () => new Promise(resolve => { finish = resolve }))
  await page.render()
  await hub.open('b')
  await click('acp-tab-add')
  await act(async () => page.tree.root.findByType('textarea').props.onChange({ target: { value: 'new work' } }))
  await click('acp-send')
  await hub.open('b')
  await act(async () => finish(Response.json({ ok: true, id: 'c' })))
  assert.deepEqual(tabs().map(tabTitle), ['Tab b', 'Tab c'])
  assert.equal(tabTitle(selected()), 'Tab b')
})

test('an empty ACP catalog leaves the hub unpinned and its heading untouched', async t => {
  const hub = navigationHub()
  const h = harness(t, { activityHub: hub, initialState: { revision: 1, profiles: [], conversations: [], processes: [] } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(hub.rows(), [])
  assert.equal(hub.source.keepMounted.getSnapshot(), false)
  assert.equal('renderHeaderAction' in hub.source, false)
  assert.deepEqual(h.actionCalls, [])
})

test('Hero keeps native headline and preview and sends the registered workspace identity with its path', async t => {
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
  assert.ok(page.tree.root.findByProps({ className: 'acp-main-header' }))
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

  const workspaceKey = 'dsh-acp-agents.session.last-workspace'
  assert.equal(h.storage.getItem(workspaceKey), null)
  await act(async () => { picker.props.onClose() })
  assert.equal(h.storage.getItem(workspaceKey), null)
  await act(async () => { wsButton.props.onClick() })
  await act(async () => { picker.props.onPick('ws-custom') })
  assert.equal(h.storage.getItem(workspaceKey), 'ws-custom')
  assert.equal(page.tree.root.findByProps({ 'data-factory': 'workspace.picker' }).props['data-open'], false)
  assert.match(textContent(page.tree.root.findByProps({ 'aria-label': CONVERSATION_EN['hero.chooseWorkspace'] })), /Custom App/)

  // Pick second profile 'claude' via native Menu chip.
  const profileButton = page.tree.root.findByProps({ 'aria-label': h.labels.profile })
  await act(async () => { profileButton.props.onClick() })
  const claudeItem = page.tree.root.findByProps({ 'data-menu-item': 'claude' })
  await act(async () => { claudeItem.props.onClick() })

  // Preserve the workspace identity even if a second workspace has the same path.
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
    workspaceId: 'ws-custom',
    cwd: '/custom/work',
    initialPrompt: 'Audit build scripts',
  })
})

test('Hero restores the remembered workspace only from the current registry and falls back after removal', async t => {
  const workspaceKey = 'dsh-acp-agents.session.last-workspace'
  const h = harness(t, {
    initialStorage: { [workspaceKey]: 'ws-last' },
    onAction() {
      // Keep the Hero mounted so the same draft can exercise both paths.
      return Response.json({ ok: false, error: { code: 'session', message: 'test rejection' } }, { status: 409 })
    },
  })
  let workspaceSnapshot: { phase: 'pending' | 'ready'; items: TestWorkspaceItem[] } = { phase: 'pending', items: [] }
  const page = h.mount('main', { useWorkspaces: (selector: (snapshot: typeof workspaceSnapshot) => unknown) => selector(workspaceSnapshot) })
  await page.render()

  const chip = () => page.tree.root.findByProps({ 'aria-label': CONVERSATION_EN['hero.chooseWorkspace'] })
  const picker = () => page.tree.root.findByProps({ 'data-factory': 'workspace.picker' })
  const send = () => page.tree.root.findByProps({ className: 'acp-send' })
  const textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'stay in the chosen directory' } }) })
  assert.equal(send().props.disabled, true)
  await act(async () => {
    textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {} })
  })
  assert.deepEqual(h.actionCalls, [])

  const defaultWorkspace = { workspaceId: 'ws-default', title: 'Default project', path: '/repo' }
  workspaceSnapshot = {
    phase: 'ready',
    items: [defaultWorkspace, { workspaceId: 'ws-last', title: 'Renamed project', path: '/current/project' }],
  }
  await page.render()
  assert.match(textContent(chip()), /Renamed project/)
  assert.equal(picker().props['data-selected-id'], 'ws-last')
  assert.equal(send().props.disabled, false)
  await act(async () => { send().props.onClick() })
  assert.equal(h.actionCalls.at(-1)?.cwd, '/current/project')

  workspaceSnapshot = { phase: 'ready', items: [defaultWorkspace] }
  await page.render()
  assert.match(textContent(chip()), /Default project/)
  assert.equal(picker().props['data-selected-id'], 'ws-default')
  await act(async () => { send().props.onClick() })
  assert.equal(h.actionCalls.at(-1)?.cwd, '/repo')
  assert.equal(h.storage.getItem(workspaceKey), 'ws-last')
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
    initialStorage: { 'dsh-acp-agents.session.active': conv.id },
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
    chatSettings: { transcriptView: 'standard' },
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

  // Docked plan strip defaults to collapsed (like native TodoPanel) with native per-status summary.
  const planHeader = page.tree.root.findByProps({ className: 'acp-todo-header' })
  assert.equal(planHeader.props['aria-expanded'], false)
  assert.match(textContent(planHeader), /To-dos/)
  assert.match(textContent(planHeader), /1 completed/)
  assert.match(textContent(planHeader), /1 in progress/)
  await act(async () => { planHeader.props.onClick() })
  assert.equal(page.tree.root.findByProps({ className: 'acp-todo-header' }).props['aria-expanded'], true)
  await act(async () => { page.tree.root.findByProps({ className: 'acp-todo-header' }).props.onClick() })
  assert.equal(page.tree.root.findByProps({ className: 'acp-todo-header' }).props['aria-expanded'], false)

  // Step process groups render collapsed native headers first; expand them to inspect ReasoningRow & ToolRow.
  const stepToggles = page.tree.root.findAll(node => node.props['data-step-process-toggle'] === 'true')
  assert.ok(stepToggles.length >= 2)
  for (const toggle of stepToggles) {
    await act(async () => { toggle.props.onClick() })
  }

  // ReasoningRow preview displays cleanly before expansion, and expanded body reuses conversation.chat.reasoning.content Factory.
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-reasoning-summary' })), /Inspecting config files first/)

  // Native ToolRow renders verb · summary and inline diffTotals without green "Done" status badges.
  const diffStat = page.tree.root.findByProps({ className: 'acp-tool-diffstat' })
  assert.match(textContent(diffStat), /\+1\s+-1/)

  // Expand DisclosureRows inside transcript to verify reasoning Factory, ReadBlock, DiffBlock, TerminalBlock, CodeBlock, JsonTree, FileTypeIcon.
  const toggles = page.tree.root.findAll(node => node.props['data-disclosure-toggle'] === 'true')
  for (const toggle of toggles) {
    await act(async () => { toggle.props.onClick() })
  }

  const reasoningFactory = page.tree.root.findByProps({ 'data-factory': 'conversation.chat.reasoning.content' })
  assert.equal(reasoningFactory.props['data-running'], true)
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

  // Clear pending permissions via SSE update to observe AcpRunningStatus live timer tail row and test idle prompt send.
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
  assert.equal(runningTail.findByProps({ className: 'acp-running-whale' }).type, 'svg')
  assert.equal(textContent(runningTail.findByProps({ role: 'status' })), 'Deep diving')
  assert.equal(runningTail.findByProps({ className: 'acp-running-content' }).props['aria-hidden'], 'true')
  assert.match(textContent(runningTail.findByType(primitives.TextShimmer as ComponentType)), /Deep diving for/)

  liveConv = { ...convNoPending, revision: 7, status: 'idle' }
  await act(async () => {
    h.emitSse('conversation', { revision: 7, conversation: liveConv })
  })

  // Settled errored turn keeps process open and shows localized permission receipts and notices.
  const pageText = textContent(page.tree.root)
  assert.match(pageText, new RegExp(h.labels.permissionAllowed))
  assert.match(pageText, new RegExp(h.labels.permissionDenied))
  assert.match(pageText, new RegExp(h.labels.permissionCancelled))
  assert.match(pageText, new RegExp(h.labels.noticeRestartedResumed))
  assert.match(pageText, new RegExp(h.labels.noticeRestartedNew))
  assert.match(pageText, new RegExp(h.labels.noticeClosed))
  assert.match(pageText, new RegExp(h.labels.noticeInterrupted))

  // Double-click the selected tab to rename. Escape cancels, Enter saves.
  const titleTab = page.tree.root.findByProps({ role: 'tab', 'aria-selected': true })
  assert.equal(titleTab.type, 'button')
  await act(async () => { titleTab.props.onDoubleClick() })
  let editor = page.tree.root.findByType(primitives.InlineEditor as ComponentType<Record<string, unknown>>)
  await act(async () => { editor.props.onChange('Cancelled Draft') })
  await act(async () => {
    editor.props.onCancel()
    page.tree.root.findByProps({ className: 'acp-title-editor' }).props.onBlur()
  })
  assert.equal(h.actionCalls.some(c => c.action === 'rename'), false)

  await act(async () => { page.tree.root.findByProps({ role: 'tab', 'aria-selected': true }).props.onDoubleClick() })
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
  const hub = navigationHub()
  const disabled = harness(t, { stateStatus: 404, activityHub: hub })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(hub.rows(), [])
  assert.equal(hub.source.keepMounted.getSnapshot(), false)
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
    initialStorage: { 'dsh-acp-agents.session.active': conv.id },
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
  const page = h.mount('main')
  await page.render()

  // Simulate live EventSource connection opening
  const activeStream = h.eventSources.at(-1)!
  await act(async () => { activeStream.dispatchEvent(new Event('open')) })

  // Apply incremental entries delta: updates a-1 and appends a-2
  await act(async () => {
    h.emitSse('entries', {
      id: conv.id,
      baseRevision: 3,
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
      baseRevision: 3,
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

test('folds completed turns behind TurnProcessBar, opens TurnUsagePanel, syncs native width, and supports ExitCodeBadge', async t => {
  const conv: AcpConversationView = {
    id: 'conv-fold',
    title: 'Fold Test',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    createdAt: 1000,
    updatedAt: 25_000,
    revision: 4,
    status: 'idle',
    live: true,
    pendingPermission: false,
    cancelling: false,
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gpt-6.2',
        options: [{ value: 'gpt-6.2', name: 'GPT 6.2' }],
      },
    ],
    usage: { used: 12_400, size: 128_000, cost: { amount: 0.0125, currency: 'USD' } },
    entries: [
      {
        id: 'u-1',
        at: 10_000,
        endedAt: 22_500,
        turnUsage: { used: 12_400, size: 128_000, cost: { amount: 0.0125, currency: 'USD' } },
        kind: 'user',
        text: 'Run failing test and explain',
      },
      { id: 'th-1', at: 11_000, kind: 'thought', text: 'Check why test fails', streaming: false },
      {
        id: 'tc-fail',
        at: 12_000,
        kind: 'tool',
        toolCallId: 'fail-1',
        title: 'Run tests',
        toolKind: 'execute',
        command: 'npm test',
        exitCode: 2,
        output: 'AssertionError',
        status: 'failed',
      },
      { id: 'a-final', at: 20_000, kind: 'assistant', text: 'The test failed with exit code 2.', streaming: false },
    ],
  }

  const h = harness(t, {
    initialState: {
      revision: 4,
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
    initialStorage: {
      'dsh.conversation.contentWidth': '840',
      'dsh-acp-agents.session.active': conv.id,
    },
  })

  const page = h.mount('main')
  await page.render()

  // Native width preference propagates onto .acp-body.
  const body = page.tree.root.findByProps({ className: 'acp-body' })
  assert.match(String(body.props.style?.['--dsh-chat-user-width'] ?? ''), /840px/)

  // Completed turn collapses its process behind TurnProcessBar while keeping the closing answer visible.
  const turnBar = page.tree.root.findByProps({ 'data-acp-turn-process': 'u-1' })
  assert.equal(turnBar.props['aria-expanded'], false)
  assert.match(textContent(turnBar), /Completed in\s+12\s*s/)
  assert.equal(page.tree.root.findAllByProps({ 'data-acp-turn-body': 'u-1' }).length, 0)
  assert.match(textContent(page.tree.root), /The test failed with exit code 2\./)

  // Expanding TurnProcessBar reveals the StepProcessGroup; expanding that reveals ExitCodeBadge.
  await act(async () => { turnBar.props.onClick() })
  assert.equal(page.tree.root.findByProps({ 'data-acp-turn-process': 'u-1' }).props['aria-expanded'], true)
  const stepToggle = page.tree.root.findByProps({ 'data-step-process-toggle': 'true' })
  await act(async () => { stepToggle.props.onClick() })
  const exitBadge = page.tree.root.findByProps({ className: 'acp-exit-badge' })
  assert.match(textContent(exitBadge), /exit code 2/)

  // TurnUsagePanel renders compact token count and opens detailed popover on click.
  const usageTrigger = page.tree.root.findByProps({ className: 'acp-usage-trigger' })
  assert.match(textContent(usageTrigger), /Usage 12\.4K tok/)
  await act(async () => { usageTrigger.props.onClick() })
  const dialog = page.tree.root.findByProps({ role: 'dialog', 'aria-label': 'Turn usage' })
  const dialogText = textContent(dialog)
  assert.match(dialogText, /12,400 tok/)
  assert.match(dialogText, /Codex \/ GPT 6\.2/)
  assert.match(dialogText, /12,400 \/ 128,000 \(10%\)/)
  assert.match(dialogText, /0\.0125 USD/)
})

test('supports busy prompt queuing with edit/remove/auto-flush/cancel-preserve and approval Enter/Escape shortcuts', async t => {
  const runningConv: AcpConversationView = {
    id: 'conv-q',
    title: 'Queue Test',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    createdAt: 1000,
    updatedAt: 2000,
    revision: 2,
    status: 'running',
    live: true,
    pendingPermission: true,
    cancelling: false,
    configOptions: [],
    entries: [
      { id: 'u1', at: 1000, kind: 'user', text: 'First task' },
      {
        id: 'p1',
        at: 1500,
        kind: 'permission',
        requestId: 'req-key',
        title: 'Run shell script',
        options: [
          { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'opt-reject', name: 'Reject', kind: 'reject_once' },
        ],
        status: 'pending',
      },
    ],
  }

  let rejectPrompt = false
  const h = harness(t, {
    initialState: {
      revision: 2,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [{
        id: runningConv.id,
        title: runningConv.title,
        profileId: runningConv.profileId,
        profileLabel: runningConv.profileLabel,
        cwd: runningConv.cwd,
        status: runningConv.status,
        live: runningConv.live,
        pendingPermission: true,
        cancelling: false,
        updatedAt: runningConv.updatedAt,
        revision: runningConv.revision,
      }],
    },
    conversations: { [runningConv.id]: runningConv },
    initialStorage: {
      'dsh-acp-agents.session.active': runningConv.id,
    },
    onAction(body) {
      if (body.action === 'prompt' && rejectPrompt) {
        return Response.json({ ok: false, error: { code: 'prompt', message: 'Queue send failed' } }, { status: 400 })
      }
      return Response.json({ ok: true })
    },
  })

  const { JSDOM } = await import('jsdom')
  const { window } = new JSDOM('<details><summary>Unsent</summary></details>')
  const previousWindow = globals.window
  globals.window = window
  t.after(() => {
    if (previousWindow === undefined) delete globals.window
    else globals.window = previousWindow
    window.close()
  })
  const page = h.mount('main')
  await page.render()

  // Approval card ignores shortcut from editable target or with modifiers, then honors Escape -> reject_once and Enter -> allow_once.
  const approvalCard = page.tree.root.findByProps({ className: 'acp-approval-card' })
  const modal = t.mock.method(primitives, 'isBehindModal', () => true)
  for (const key of ['Enter', 'Escape']) {
    await act(async () => approvalCard.props.onKeyDown({ key, target: null, preventDefault: assert.fail, stopPropagation: assert.fail }))
  }
  modal.mock.restore()
  // Focusing a disclosure (including frozen drafts) must leave Enter to its native toggle.
  const summary = window.document.querySelector('summary')!
  summary.focus()
  const toggle = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  await act(async () => { summary.dispatchEvent(toggle) })
  assert.equal(toggle.defaultPrevented, false)
  assert.deepEqual(h.actionCalls, [])
  await act(async () => {
    approvalCard.props.onKeyDown({
      key: 'Enter',
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      keyCode: 13,
      defaultPrevented: false,
      target: { closest: () => null },
      nativeEvent: { isComposing: false },
      preventDefault() {},
      stopPropagation() {},
    })
  })
  await act(async () => {
    approvalCard.props.onKeyDown({
      key: 'Enter',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      keyCode: 13,
      defaultPrevented: false,
      target: { closest: () => ({ tagName: 'TEXTAREA' }) },
      nativeEvent: { isComposing: false },
      preventDefault() {},
      stopPropagation() {},
    })
  })
  assert.equal(h.actionCalls.some(c => c.action === 'permission'), false)

  const escape = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  await act(async () => { window.document.body.dispatchEvent(escape) })
  assert.equal(escape.defaultPrevented, true)
  assert.deepEqual(h.actionCalls.find(c => c.action === 'permission'), {
    action: 'permission',
    id: 'conv-q',
    requestId: 'req-key',
    optionId: 'opt-reject',
  })

  const runningPerm2: AcpConversationView = {
    ...runningConv,
    revision: 3,
    entries: [
      { id: 'u1', at: 1000, kind: 'user', text: 'First task' },
      {
        id: 'p2',
        at: 1600,
        kind: 'permission',
        requestId: 'req-enter',
        title: 'Run tests',
        options: [
          { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'opt-reject', name: 'Reject', kind: 'reject_once' },
        ],
        status: 'pending',
      },
    ],
  }
  await act(async () => {
    h.emitSse('conversation', { revision: 3, conversation: runningPerm2 })
  })
  const enter = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  await act(async () => { window.document.body.dispatchEvent(enter) })
  assert.equal(enter.defaultPrevented, true)
  assert.deepEqual(
    h.actionCalls.find(c => c.action === 'permission' && c.requestId === 'req-enter'),
    {
      action: 'permission',
      id: 'conv-q',
      requestId: 'req-enter',
      optionId: 'opt-allow',
    },
  )

  // Clear pending permission while staying running, then queue two prompts via Enter and queue button.
  const runningNoPerm: AcpConversationView = {
    ...runningConv,
    revision: 4,
    pendingPermission: false,
    entries: [{ id: 'u1', at: 1000, kind: 'user', text: 'First task' }],
  }
  await act(async () => {
    h.emitSse('conversation', { revision: 4, conversation: runningNoPerm })
  })

  const textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'Queued first' } }) })
  await act(async () => {
    textarea.props.onKeyDown({
      key: 'Enter',
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault() {},
    })
  })
  assert.equal(page.tree.root.findByType('textarea').props.value, '')
  assert.equal(h.actionCalls.some(c => c.action === 'prompt'), false)

  await act(async () => { page.tree.root.findByType('textarea').props.onChange({ target: { value: 'Queued second' } }) })
  const queueSendBtn = page.tree.root.findByProps({ className: 'acp-send acp-queue-send' })
  await act(async () => { queueSendBtn.props.onClick() })

  const queueDock = page.tree.root.findByProps({ className: 'acp-queue-dock' })
  assert.match(textContent(queueDock), /2 queued messages/)
  assert.match(textContent(queueDock), /Queued first/)
  assert.match(textContent(queueDock), /Queued second/)

  // Cancelling an inline queue edit followed by blur leaves the queued prompt unchanged.
  const editBtns = queueDock.findAllByProps({ 'aria-label': 'Edit queued message' })
  await act(async () => { editBtns[0]!.props.onClick() })
  const cancelledEdit = page.tree.root.findByType(primitives.InlineEditor as ComponentType<Record<string, unknown>>)
  await act(async () => { cancelledEdit.props.onChange('Discarded edit') })
  const queueEditorWrap = page.tree.root.findByProps({ className: 'acp-queue-editor' })
  await act(async () => {
    cancelledEdit.props.onCancel()
    queueEditorWrap.props.onBlur()
  })
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-queue-dock' })), /Queued first/)
  assert.doesNotMatch(textContent(page.tree.root.findByProps({ className: 'acp-queue-dock' })), /Discarded edit/)

  // Edit the first queued prompt in place and remove the second.
  const editBtns2 = page.tree.root.findByProps({ className: 'acp-queue-dock' })
    .findAllByProps({ 'aria-label': 'Edit queued message' })
  await act(async () => { editBtns2[0]!.props.onClick() })
  const inlineEdit = page.tree.root.findByType(primitives.InlineEditor as ComponentType<Record<string, unknown>>)
  await act(async () => { inlineEdit.props.onChange('Queued first edited') })
  await act(async () => { inlineEdit.props.onSave() })
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-queue-dock' })), /Queued first edited/)

  const removeBtns = page.tree.root.findByProps({ className: 'acp-queue-dock' })
    .findAllByProps({ 'aria-label': 'Remove queued message' })
  await act(async () => { removeBtns[1]!.props.onClick() })
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-queue-dock' })), /1 queued messages/)

  // Clicking Stop preserves queued items and suppresses auto-flush on transition to idle.
  const stopBtn = page.tree.root.findByProps({ className: 'acp-send acp-stop' })
  await act(async () => { stopBtn.props.onClick() })
  await act(async () => {
    h.emitSse('conversation', {
      revision: 5,
      conversation: { ...runningNoPerm, revision: 5, status: 'idle', stopReason: 'cancelled' },
    })
  })
  assert.equal(h.actionCalls.some(c => c.action === 'prompt'), false)
  assert.equal(page.tree.root.findAllByProps({ className: 'acp-queue-dock' }).length, 1)

  // Manual sendQueuedNow failure restores the queued prompt and raises Toast.
  rejectPrompt = true
  const sendNowBtn = page.tree.root.findByProps({ className: 'acp-queue-dock' })
    .findByProps({ 'aria-label': 'Send message' })
  await act(async () => { sendNowBtn.props.onClick() })
  assert.equal(page.tree.root.findAllByProps({ className: 'acp-queue-dock' }).length, 1)
  assert.equal(page.tree.root.findByType(primitives.Toast as ComponentType<Record<string, unknown>>).props.text, 'Queue send failed')

  // Normal running -> idle completion auto-flushes the queued prompt.
  rejectPrompt = false
  await act(async () => {
    h.emitSse('conversation', {
      revision: 6,
      conversation: { ...runningNoPerm, revision: 6, status: 'running', stopReason: undefined },
    })
  })
  await act(async () => {
    h.emitSse('conversation', {
      revision: 7,
      conversation: { ...runningNoPerm, revision: 7, status: 'idle', stopReason: 'end_turn' },
    })
  })
  assert.equal(
    h.actionCalls.some(c => c.action === 'prompt' && c.text === 'Queued first edited'),
    true,
  )
  assert.equal(page.tree.root.findAllByProps({ className: 'acp-queue-dock' }).length, 0)
})

test('merges Model + Effort into a single two-level selector, renders native icons across menus/chips/rows, and mounts AcpContextMeter', async t => {
  const conv: AcpConversationView = {
    id: 'conv-parity',
    title: 'Parity Check',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    createdAt: 1000,
    updatedAt: 5000,
    revision: 2,
    status: 'idle',
    live: true,
    pendingPermission: false,
    cancelling: false,
    usage: { used: 32_000, size: 128_000, cost: { amount: 0.045, currency: 'USD' } },
    configOptions: [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'agent',
        options: [
          { value: 'read-only', name: 'Read-only' },
          { value: 'agent', name: 'Agent' },
          { value: 'auto', name: 'Auto' },
          { value: 'full-access', name: 'Full access' },
          { value: 'plan', name: 'Plan' },
        ],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gpt-5.4',
        groups: [
          {
            name: 'OpenAI',
            options: [
              { value: 'gpt-5.4', name: 'GPT-5.4' },
              { value: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
              { value: 'o4-mini', name: 'o4-mini' },
            ],
          },
          {
            name: 'Anthropic',
            options: [
              { value: 'claude-4.5-sonnet', name: 'Claude 4.5 Sonnet' },
              { value: 'claude-4.5-opus', name: 'Claude 4.5 Opus' },
            ],
          },
        ],
      },
      {
        id: 'thought_level',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
    entries: [
      { id: 'n-1', at: 1100, kind: 'notice', code: 'restarted_resumed', message: 'Resumed' },
      { id: 'err-1', at: 1200, kind: 'error', message: 'Rate limit warning' },
    ],
  }

  const h = harness(t, {
    initialState: {
      revision: 2,
      defaultCwd: '/repo',
      profiles: [
        { id: 'codex', label: 'Codex' },
        { id: 'claude', label: 'Claude Code' },
      ],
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
    initialStorage: { 'dsh-acp-agents.session.active': conv.id },
  })

  const observers = installFakeObservers(t)
  let compact = false
  let expandedWidth = 300
  const controls = {
    clientWidth: 428,
    ownerDocument: { defaultView: {
      getComputedStyle: () => ({ paddingLeft: '8px', paddingRight: '8px', columnGap: '12px' }),
    } },
    children: [
      { getBoundingClientRect: () => ({ width: 100 }) },
      { getBoundingClientRect: () => ({ width: compact ? 80 : expandedWidth }) },
    ],
    querySelector: (selector: string) => selector === '[data-acp-model-trigger]',
    removeAttribute() { compact = false },
    toggleAttribute(key: string, enabled: boolean) {
      assert.equal(key, 'data-model-compact')
      compact = enabled
    },
  }
  const page = h.mount('main', {}, {
    createNodeMock: ({ props }) => props.className === 'acp-composer-row' ? controls : undefined,
  })
  await page.render()
  assert.equal(compact, false, 'exact fit keeps model and effort visible')
  expandedWidth++
  observers.notifyMutation(controls, [])
  assert.equal(compact, true, 'a longer model name collapses before wrapping')
  observers.notifyMutation(controls, [])
  assert.equal(compact, true, 'measuring an already compact button does not oscillate')
  controls.clientWidth++
  observers.notifyMutation(controls, [])
  assert.equal(compact, false, 'recover full labels when space returns')

  // Transcript notice and error entries carry leading icons.
  const noticeNode = page.tree.root.findByProps({ 'data-acp-entry': 'n-1' })
  assert.equal(noticeNode.findAllByProps({ 'data-primitive': 'IconInfoOutlineRegular' }).length, 1)
  const errorNode = page.tree.root.findByProps({ 'data-acp-entry': 'err-1' })
  assert.equal(errorNode.findAllByProps({ 'data-primitive': 'IconWarningOutlineRegular' }).length, 1)

  // Both the tab strip and history menu display session status. Creation lives in the strip.
  assert.equal(page.tree.root.findByProps({ role: 'tab' }).findAllByProps({ 'data-primitive': 'StateDot' }).length, 1)
  const switchButton = page.tree.root.findByProps({ 'aria-label': h.labels.switchSession })
  await act(async () => { switchButton.props.onClick() })
  const switcherSessionItem = page.tree.root.findByProps({ 'data-menu-item': conv.id })
  assert.equal(switcherSessionItem.findAllByProps({ 'data-primitive': 'StateDot' }).length, 1)
  assert.equal(page.tree.root.findAllByProps({ 'data-menu-item': '__new__' }).length, 0)
  await act(async () => { switchButton.props.onClick() })

  // Header "..." actions menu renders honest runtime metadata and icons on all live action items.
  const moreBtn = page.tree.root.findByProps({ 'aria-label': 'More actions' })
  await act(async () => { moreBtn.props.onClick() })
  assert.equal(
    page.tree.root.findByProps({ 'data-menu-item': 'rename' }).findAllByProps({ 'data-primitive': 'IconEditOutlineRegular' }).length,
    1,
  )
  assert.equal(
    page.tree.root.findByProps({ 'data-menu-item': 'newSame' }).findAllByProps({ 'data-primitive': 'IconNewChatOutlineRegular' }).length,
    1,
  )
  assert.equal(
    page.tree.root.findByProps({ 'data-menu-item': 'disconnect' }).findAllByProps({ 'data-primitive': 'IconCloseOutlineRegular' }).length,
    1,
  )
  assert.equal(page.tree.root.findAllByProps({ 'data-menu-item': 'wake' }).length, 0)
  assert.equal(
    page.tree.root.findByProps({ 'data-menu-item': 'delete' }).findAllByProps({ 'data-primitive': 'IconTrashOutlineRegular' }).length,
    1,
  )
  await act(async () => { moreBtn.props.onClick() })

  // Mode selector renders PermissionIconWorkspaceWriteRegular on trigger and distinct glyphs per mode row.
  const modeBtn = page.tree.root.find(node =>
    node.type === 'button' && node.props.className === 'acp-chip-btn' && node.props.title === 'Mode: Agent',
  )
  assert.equal(modeBtn.findAllByProps({ 'data-primitive': 'PermissionIconWorkspaceWriteRegular' }).length, 1)
  await act(async () => { modeBtn.props.onClick() })
  assert.equal(
    page.tree.root.findByProps({ 'data-menu-item': 'mode\u0000read-only' })
      .findAllByProps({ 'data-primitive': 'PermissionIconReadOnlyRegular' }).length,
    1,
  )
  assert.equal(
    page.tree.root.findByProps({ 'data-menu-item': 'mode\u0000auto' })
      .findAllByProps({ 'data-primitive': 'PermissionIconAutoReviewRegular' }).length,
    1,
  )
  assert.equal(
    page.tree.root.findByProps({ 'data-menu-item': 'mode\u0000full-access' })
      .findAllByProps({ 'data-primitive': 'PermissionIconFullAccessRegular' }).length,
    1,
  )
  assert.equal(
    page.tree.root.findByProps({ 'data-menu-item': 'mode\u0000plan' })
      .findAllByProps({ 'data-primitive': 'IconPlanOutlineRegular' }).length,
    1,
  )
  await act(async () => { modeBtn.props.onClick() })

  // Combined Model + Effort trigger shows IconDataOutlineRegular + model + caption effort in one button.
  const modelTrigger = page.tree.root.find(node =>
    node.type === 'button' && node.props['data-acp-model-trigger'] === '',
  )
  assert.equal(modelTrigger.findAllByProps({ 'data-primitive': 'IconDataOutlineRegular' }).length, 1)
  assert.match(textContent(modelTrigger), /GPT-5\.4/)
  assert.match(textContent(modelTrigger), /High/)
  const trailing = page.tree.root.findByProps({ className: 'acp-composer-trailing' })
  assert.equal(trailing.findByProps({ 'data-acp-model-trigger': '' }), modelTrigger)
  assert.ok(trailing.findByProps({ className: 'acp-send' }))
  assert.equal(modeBtn.props['aria-label'], modeBtn.props.title)

  // Opening combined trigger starts at two-row root pane, drills into searchable models (> 4 choices), and selects.
  await act(async () => { modelTrigger.props.onClick() })
  assert.ok(page.tree.root.findByProps({ 'data-acp-model-pane': 'root' }))
  const modelDrill = page.tree.root.findByProps({ 'data-acp-model-drill': 'model' })
  await act(async () => { modelDrill.props.onClick() })
  assert.ok(page.tree.root.findByProps({ 'data-acp-model-pane': 'model' }))

  const searchInput = page.tree.root.findByProps({ 'aria-label': 'Search models…' })
  await act(async () => { searchInput.props.onChange({ target: { value: 'nonexistent-xyz' } }) })
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-model-empty' })), /No matching models/)
  const clearSearchBtn = page.tree.root.findByProps({ 'aria-label': 'Clear search' })
  await act(async () => { clearSearchBtn.props.onClick() })
  await act(async () => {
    page.tree.root.findByProps({ 'aria-label': 'Search models…' }).props.onChange({ target: { value: 'opus' } })
  })
  const opusOption = page.tree.root.findByProps({ 'data-menu-item': 'model\u0000claude-4.5-opus' })
  await act(async () => { opusOption.props.onClick() })
  assert.equal(
    h.actionCalls.some(c => c.action === 'config' && c.optionId === 'model' && c.value === 'claude-4.5-opus'),
    true,
  )

  // Reopen, drill into effort, test Escape returning to root pane first, then select Medium effort.
  await act(async () => { modelTrigger.props.onClick() })
  await act(async () => { page.tree.root.findByProps({ 'data-acp-model-drill': 'effort' }).props.onClick() })
  assert.ok(page.tree.root.findByProps({ 'data-acp-model-pane': 'effort' }))
  let prevented = false
  await act(async () => {
    page.tree.root.findByProps({ 'data-acp-model-pane': 'effort' }).props.onKeyDownCapture({
      key: 'Escape',
      preventDefault: () => { prevented = true },
      stopPropagation: () => {},
    })
  })
  assert.equal(prevented, true)
  assert.ok(page.tree.root.findByProps({ 'data-acp-model-pane': 'root' }))
  await act(async () => { page.tree.root.findByProps({ 'data-acp-model-drill': 'effort' }).props.onClick() })
  await act(async () => { page.tree.root.findByProps({ 'data-menu-item': 'thought_level\u0000medium' }).props.onClick() })
  assert.equal(
    h.actionCalls.some(c => c.action === 'config' && c.optionId === 'thought_level' && c.value === 'medium'),
    true,
  )

  // AcpContextMeter renders 25% below the composer card and opens breakdown popover on click.
  const meterTrigger = page.tree.root.findByProps({ className: 'acp-context-trigger' })
  assert.match(textContent(meterTrigger), /25%/)
  await act(async () => { meterTrigger.props.onClick() })
  const meterDialog = page.tree.root.findByProps({ className: 'acp-context-panel' })
  assert.match(textContent(meterDialog), /~32K \/ 128K/)
  assert.match(textContent(meterDialog), /32,000 \/ 128,000/)
  assert.match(textContent(meterDialog), /Codex \/ GPT-5\.4/)
  assert.match(textContent(meterDialog), /0\.0450 USD/)

  // Non-resumable readonly banner and Hero profile menu also render their leading icons.
  await act(async () => {
    h.emitSse('conversation', {
      revision: 3,
      conversation: { ...conv, revision: 3, live: false, hasSession: true, canLoadSession: false, status: 'idle' },
    })
  })
  const readonlyBanner = page.tree.root.findByProps({ className: 'acp-readonly-banner' })
  assert.equal(readonlyBanner.findAllByProps({ 'data-primitive': 'IconInfoOutlineRegular' }).length, 1)
  assert.equal(readonlyBanner.findAllByProps({ 'data-primitive': 'IconNewChatOutlineRegular' }).length, 1)

  await act(async () => { page.tree.root.findByProps({ 'aria-label': 'New ACP session' }).props.onClick() })
  const heroProfileBtn = page.tree.root.findByProps({ 'aria-label': 'Agent' })
  await act(async () => { heroProfileBtn.props.onClick() })
  assert.equal(
    page.tree.root.findByProps({ 'data-menu-item': 'claude' }).findAllByProps({ 'data-primitive': 'IconAgentPresetOutlineRegular' }).length,
    1,
  )
})

test('integrates optional remote.speech voice dictation in Hero and active Composer with conflict review and error recovery', async t => {
  // 1. Without remote.speech mounted, neither Hero nor active Composer renders a mic trigger.
  const silentHarness = harness(t)
  const silentPage = silentHarness.mount('main')
  await silentPage.render()
  assert.equal(silentPage.tree.root.findAllByProps({ 'data-voice-action': 'start' }).length, 0)

  // 2. Install fake browser audio stack to exercise Recording + useVoiceInput end-to-end.
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globals.AudioContext
  const prevOfflineCtx = globals.OfflineAudioContext
  const prevMediaRecorder = globals.MediaRecorder

  let denyMic = false
  let microphonePermission: Promise<void> | undefined
  let getUserMediaCalls = 0
  let stoppedTracks = 0
  let sampleCount = 1600

  class FakeMediaRecorder extends EventTarget {
    state: 'inactive' | 'recording' = 'inactive'
    mimeType = 'audio/webm'
    start(): void {
      this.state = 'recording'
    }
    stop(): void {
      this.state = 'inactive'
      const chunk = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' })
      const dataEvent = Object.assign(new Event('dataavailable'), { data: chunk })
      this.dispatchEvent(dataEvent)
      this.dispatchEvent(new Event('stop'))
    }
  }

  class FakeAudioContext {
    destination = {}
    resume(): Promise<void> { return Promise.resolve() }
    createAnalyser() {
      return {
        fftSize: 2048,
        connect() {},
        disconnect() {},
        getFloatTimeDomainData(buf: Float32Array) { buf.fill(0.1) },
      }
    }
    createMediaStreamSource() { return { connect() {} } }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} } }
    decodeAudioData(): Promise<{ duration: number; length: number }> {
      return Promise.resolve({ duration: sampleCount / 16000, length: sampleCount })
    }
    close(): Promise<void> { return Promise.resolve() }
  }

  class FakeOfflineAudioContext {
    destination = {}
    private readonly frames: number
    constructor(_channels: number, frames: number) {
      this.frames = frames
    }
    createBufferSource() {
      return { buffer: null, connect() {}, start() {} }
    }
    startRendering(): Promise<{ getChannelData: () => Float32Array }> {
      const pcm = new Float32Array(this.frames)
      pcm.fill(0.25)
      return Promise.resolve({ getChannelData: () => pcm })
    }
  }

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia() {
          getUserMediaCalls += 1
          if (microphonePermission) await microphonePermission
          if (denyMic) {
            const err = new Error('Permission denied')
            err.name = 'NotAllowedError'
            throw err
          }
          const track = Object.assign(new EventTarget(), {
            stop() { stoppedTracks += 1 },
          })
          return {
            getTracks: () => [track],
            getAudioTracks: () => [track],
          }
        },
      },
    },
  })
  globals.AudioContext = FakeAudioContext
  globals.OfflineAudioContext = FakeOfflineAudioContext
  globals.MediaRecorder = FakeMediaRecorder

  t.after(() => {
    if (prevNavigator !== undefined) Object.defineProperty(globalThis, 'navigator', prevNavigator)
    else delete globals.navigator
    if (prevAudioCtx === undefined) delete globals.AudioContext
    else globals.AudioContext = prevAudioCtx
    if (prevOfflineCtx === undefined) delete globals.OfflineAudioContext
    else globals.OfflineAudioContext = prevOfflineCtx
    if (prevMediaRecorder === undefined) delete globals.MediaRecorder
    else globals.MediaRecorder = prevMediaRecorder
  })

  let providerPhase = 'unprepared'
  let maxAudioBytes = 4 * 1024 * 1024
  let transcribeCalls = 0
  let pendingTranscribe: ((res: unknown) => void) | undefined
  const plainTranscript = {
    ok: true,
    value: { text: 'check concurrency safety', audioSeconds: 1.2, inferenceSeconds: 0.2 },
  }
  const advisories = [{ before: 'race', after: 'concurrency' }]
  let nextTranscriptResult: unknown = {
    ok: true,
    value: { ...plainTranscript.value, dictationOriginal: 'check race safety', dictationAdvisories: advisories },
  }
  const refinements: RequestInit[] = []
  let finishRefinement!: (result: Response) => void
  const openedBundles: string[] = []

  const speechRemote = {
    async catalog() {
      return {
        ok: true,
        value: {
          providers: [{
            id: 'qwen3-asr',
            name: 'Qwen3 ASR',
            location: 'host-local',
            languages: ['auto'],
            preparation: { phase: providerPhase },
          }],
          selection: { providerId: 'qwen3-asr', language: 'auto' },
          maxAudioBytes,
          maxDurationSeconds: 120,
        },
      }
    },
    transcribe() {
      transcribeCalls += 1
      if (pendingTranscribe !== undefined) {
        return new Promise(resolve => {
          const prev = pendingTranscribe!
          pendingTranscribe = undefined
          prev(resolve)
        })
      }
      return Promise.resolve(nextTranscriptResult)
    },
  }

  const conv: AcpConversationView = {
    id: 'conv-voice',
    title: 'Voice Session',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    createdAt: 1000,
    updatedAt: 2000,
    revision: 1,
    status: 'idle',
    live: true,
    pendingPermission: false,
    cancelling: false,
    usage: { used: 1000, size: 10_000 },
    configOptions: [{
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: 'agent',
      options: [{ value: 'agent', name: 'Agent' }],
    }],
    entries: [],
  }

  const h = harness(t, {
    initialState: {
      revision: 1,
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
    speechRemote,
    onRefine(request) {
      refinements.push(request)
      return new Promise(resolve => { finishRefinement = resolve })
    },
    onAction: () => new Response(null, { status: 409 }),
    onOpenBundle: pkg => { openedBundles.push(pkg) },
  })

  const carets: number[][] = []
  const area = {
    style: {}, scrollHeight: 0, focus() {},
    setSelectionRange(start: number, end: number) { carets.push([start, end]) },
    selectionStart: undefined as number | undefined,
    selectionEnd: undefined as number | undefined,
  }
  const toolbar = { offsetHeight: 44 }
  const page = h.mount('main', {}, { createNodeMock: ({ type, props }) => {
    if (type === 'textarea') return area
    return props.className === 'acp-composer-row' ? toolbar : undefined
  } })
  await page.render()
  const action = (name: string) => page.tree.root.findByProps({ 'data-voice-action': name })
  const click = (name: string) => act(async () => { action(name).props.onClick() })
  const draft = () => page.tree.root.findByType('textarea').props.value
  const edit = (value: string) => act(async () => {
    page.tree.root.findByType('textarea').props.onChange({ target: { value } })
  })
  const noAction = () => assert.deepEqual(page.tree.root.findAll(node => node.type === 'button'
    && node.props['data-voice-action']).map(node => node.props['data-voice-action']), ['start'])

  // Hero stage shows mic button; unprepared provider displays Prepare guidance and opens Voice bundle settings.
  const heroMic = page.tree.root.findByProps({ 'data-voice-action': 'start' })
  await act(async () => { await heroMic.props.onClick() })
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-voice-capture' })), /Voice input is not ready/)
  const prepareBtn = page.tree.root.find(node =>
    node.props['data-primitive'] === 'Button' && textContent(node).trim() === 'Prepare',
  )
  await act(async () => { prepareBtn.props.onClick() })
  assert.deepEqual(openedBundles, ['@deepseek-ai/dsh-experimental-voice-input-bundle'])
  assert.equal(page.tree.root.findAllByProps({ className: 'acp-voice-capture' }).length, 0)

  // Hero dictation when ready inserts into heroDraft cleanly.
  providerPhase = 'ready'
  await act(async () => { await page.tree.root.findByProps({ 'data-voice-action': 'start' }).props.onClick() })
  assert.equal(page.tree.root.findByProps({ className: 'acp-voice-capture' }).props['data-voice-activity'], 'recording')
  await act(async () => { await page.tree.root.findByProps({ 'data-voice-action': 'stop' }).props.onClick() })
  assert.equal(page.tree.root.findByType('textarea').props.value, 'check concurrency safety')
  assert.ok(stoppedTracks >= 1)
  assert.equal(action('undo').props['aria-label'], 'Undo refinement · Check dictation changes')
  assert.equal(action('undo').findAllByType('circle').length, 1)
  await click('undo')
  assert.equal(draft(), 'check race safety')
  assert.deepEqual(carets.at(-1), [17, 17])
  assert.equal(action('redo').findAllByType('circle').length, 0)
  await click('redo')
  assert.equal(draft(), 'check concurrency safety')

  // Only toolbar controls are replaced during dictation. The dock stays mounted and follows session updates.
  nextTranscriptResult = plainTranscript
  await act(async () => { page.tree.root.findByProps({ 'aria-label': 'Switch ACP session' }).props.onClick() })
  await act(async () => { page.tree.root.findByProps({ 'data-menu-item': conv.id }).props.onClick() })
  noAction()
  await act(async () => {
    page.tree.root.findByType('textarea').props.onChange({ target: { value: 'Please' } })
  })
  const dock = page.tree.root.findByProps({ className: 'acp-composer-dock' })
  const assertDock = (runtime: string, usage?: string) => {
    assert.equal(page.tree.root.findByProps({ className: 'acp-composer-dock' }), dock)
    assert.equal(dock.findByProps({ className: 'acp-runtime-status' }).props['data-acp-runtime'], runtime)
    const meters = dock.findAllByProps({ className: 'acp-context-trigger' })
    assert.deepEqual(meters.map(node => textContent(node).trim()), usage ? [usage] : [])
  }
  assertDock('live', '10%')

  await click('start')
  assert.equal(page.tree.root.findByProps({ className: 'acp-voice-capture' }).props['data-voice-activity'], 'recording')
  assertDock('live', '10%')
  assert.equal(page.tree.root.findAll(node => node.props.className === 'acp-chip-btn').length, 0)
  await act(async () => {
    h.emitSse('conversation', {
      revision: 2, conversation: { ...conv, revision: 2, canLoadSession: false, usage: undefined },
    })
  })
  assertDock('memory')
  await act(async () => {
    h.emitSse('conversation', {
      revision: 3, conversation: { ...conv, revision: 3, usage: { used: 2500, size: 10_000 } },
    })
  })
  assertDock('live', '25%')
  await click('stop')
  assert.equal(page.tree.root.findByType('textarea').props.value, 'Please check concurrency safety')
  noAction()
  assertDock('live', '25%')

  await t.test('dictation preserves a wrapped toolbar and Escape dismisses usage before cancelling recording', async () => {
    const { JSDOM } = await import('jsdom')
    const { window } = new JSDOM()
    const previousWindow = globals.window
    const previousDocument = globals.document
    globals.window = window
    globals.document = window.document
    const escape = () => act(async () => {
      window.document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    try {
      toolbar.offsetHeight = 84
      const permission = Promise.withResolvers<void>()
      microphonePermission = permission.promise
      await click('start')
      const row = page.tree.root.findByProps({ className: 'acp-composer-row acp-composer-row-voice' })
      const phase = () => row.findByProps({ className: 'acp-voice-capture' }).props['data-voice-activity']
      assert.equal(phase(), 'requesting')
      assert.equal(row.props.style.minHeight, toolbar.offsetHeight)
      assertDock('live', '25%')
      await act(async () => { permission.resolve() })
      assert.equal(phase(), 'recording')
      const trigger = dock.findByProps({ className: 'acp-context-trigger' })
      await act(async () => { trigger.props.onClick() })
      assert.equal(trigger.props['aria-expanded'], true)
      await escape()
      assert.equal(trigger.props['aria-expanded'], false)
      assert.equal(phase(), 'recording')
      const modal = t.mock.method(primitives, 'isBehindModal', () => true)
      await escape()
      modal.mock.restore()
      assert.equal(phase(), 'recording')
      assert.equal(row.props.style.minHeight, toolbar.offsetHeight)
      await escape()
      noAction()
      assert.equal(row.props.style?.minHeight, undefined)
      assertDock('live', '25%')
    } finally {
      microphonePermission = undefined
      toolbar.offsetHeight = 44
      globals.document = previousDocument
      if (previousWindow === undefined) delete globals.window
      else globals.window = previousWindow
      window.close()
    }
  })

  // Draft modified during transcription enters conflict feedback instead of overwriting; clicking Insert merges it.
  let resolveSlowTx!: (res: unknown) => void
  pendingTranscribe = resolve => { resolveSlowTx = resolve as (res: unknown) => void }
  await act(async () => { await page.tree.root.findByProps({ 'data-voice-action': 'start' }).props.onClick() })
  const stopPromise = act(async () => {
    void page.tree.root.findByProps({ 'data-voice-action': 'stop' }).props.onClick()
  })
  await stopPromise
  assert.equal(page.tree.root.findByProps({ className: 'acp-voice-capture' }).props['data-voice-activity'], 'transcribing')
  assertDock('live', '25%')
  await act(async () => {
    page.tree.root.findByType('textarea').props.onChange({ target: { value: 'Edited manually' } })
  })
  await act(async () => {
    resolveSlowTx({ ok: true, value: { ...plainTranscript.value, text: ' with spoken note ', dictationOriginal: 'raw' } })
  })
  assert.equal(page.tree.root.findByType('textarea').props.value, 'Edited manually')
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-voice-capture' })), /Draft changed while transcribing/)
  assertDock('live', '25%')
  // A failed send of typed text must keep the pending transcript and its undo metadata.
  await act(async () => { page.tree.root.findByProps({ className: 'acp-send' }).props.onClick() })
  assert.equal(h.actionCalls.length, 1)
  assert.equal(draft(), 'Edited manually')
  await edit('Edited manually today')
  area.selectionStart = area.selectionEnd = 'Edited manually'.length
  const insertBtn = page.tree.root.find(node =>
    node.props['data-primitive'] === 'Button' && textContent(node).trim() === 'Insert',
  )
  await act(async () => { insertBtn.props.onClick() })
  area.selectionStart = area.selectionEnd = undefined
  assert.equal(draft(), 'Edited manually with spoken note today')
  await click('undo')
  assert.equal(draft(), 'Edited manually raw today')
  assert.deepEqual(carets.at(-1), [19, 19])
  await click('redo')
  assert.equal(draft(), 'Edited manually with spoken note today')
  await edit('Edited again')
  noAction()

  // Rejection 1: Microphone permission denied surfaces blocked message + retry button.
  denyMic = true
  await act(async () => { await page.tree.root.findByProps({ 'data-voice-action': 'start' }).props.onClick() })
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-voice-capture' })), /Microphone access is blocked/)
  await act(async () => { page.tree.root.findByProps({ 'data-voice-action': 'cancel' }).props.onClick() })
  denyMic = false

  // Rejection 2: Oversized WAV rejects before calling transcribe RPC.
  maxAudioBytes = 64
  const txBeforeOversize = transcribeCalls
  await act(async () => { await page.tree.root.findByProps({ 'data-voice-action': 'start' }).props.onClick() })
  await act(async () => { await page.tree.root.findByProps({ 'data-voice-action': 'stop' }).props.onClick() })
  assert.equal(transcribeCalls, txBeforeOversize)
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-voice-capture' })), /Recording exceeds limit/)
  await act(async () => { page.tree.root.findByProps({ 'data-voice-action': 'cancel' }).props.onClick() })
  maxAudioBytes = 4 * 1024 * 1024

  // Rejection 3: Transient transcribe failure retains recorded audio so Retry re-transcribes without a new getUserMedia call.
  await act(async () => { page.tree.root.findByType('textarea').props.onChange({ target: { value: '' } }) })
  nextTranscriptResult = { ok: false, error: { code: 'speech/internal', message: 'timeout' } }
  await act(async () => { await page.tree.root.findByProps({ 'data-voice-action': 'start' }).props.onClick() })
  await act(async () => { await page.tree.root.findByProps({ 'data-voice-action': 'stop' }).props.onClick() })
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-voice-capture' })), /Transcription failed/)

  await edit('Please')
  await act(async () => { page.tree.root.findByProps({ className: 'acp-send' }).props.onClick() })
  assert.equal(h.actionCalls.length, 2)
  assert.equal(draft(), 'Please')
  await edit('')
  const gumBeforeRetry = getUserMediaCalls
  nextTranscriptResult = { ok: true, value: { text: 'recovered on retry', audioSeconds: 1, inferenceSeconds: 0.1 } }
  await act(async () => { await page.tree.root.findByProps({ 'data-voice-action': 'retry' }).props.onClick() })
  assert.equal(getUserMediaCalls, gumBeforeRetry)
  assert.equal(page.tree.root.findByType('textarea').props.value, 'recovered on retry')

  // Rejection 4: Empty speech recognition surfaces empty feedback instead of mutating draft.
  nextTranscriptResult = { ok: true, value: { text: '   ', audioSeconds: 0.5, inferenceSeconds: 0.1 } }
  await act(async () => { await page.tree.root.findByProps({ 'data-voice-action': 'start' }).props.onClick() })
  await act(async () => { await page.tree.root.findByProps({ 'data-voice-action': 'stop' }).props.onClick() })
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-voice-capture' })), /Nothing was recognized/)
  assert.equal(page.tree.root.findByType('textarea').props.value, 'recovered on retry')
  await click('cancel')

  await t.test('standalone warnings expose each change on tap and expire on the next recording', async () => {
    const changes = [...advisories, { before: '', after: 'safety' }, { before: 'um', after: '' }]
    nextTranscriptResult = { ok: true, value: { ...plainTranscript.value, dictationAdvisories: changes } }
    await click('start')
    await click('stop')
    const hint = 'Check dictation changes\nrace → concurrency\n∅ → safety\num → ∅'
    assert.equal(page.tree.root.findByProps({ label: hint }).props.openOnClick, true)
    assert.equal(action('warning').props['aria-label'],
      'Check dictation changes · Original race · Refined concurrency · Original ∅ · Refined safety · Original um · Refined ∅')
    assert.equal(action('warning').props.disabled, false)
    assert.equal(action('warning').props.onClick, undefined)
    await click('start')
    await click('cancel')
    noAction()
  })

  const ticket = 'b'.repeat(64)
  const startRefinement = async () => {
    nextTranscriptResult = { ok: true, value: { ...plainTranscript.value, text: 'race', dictationRetry: ticket } }
    await edit('Check')
    await click('start')
    await click('stop')
    assert.equal(draft(), 'Check race')
    await click('refine')
    assert.equal(action('busy').props['aria-busy'], true)
    assert.equal(action('busy').props.onClick, undefined)
    assert.deepEqual(JSON.parse(String(refinements.at(-1)?.body)), { text: 'race', ticket })
  }

  await t.test('retry after a failed refinement replaces only the insertion without recording again', async () => {
    await startRefinement()
    const recordings = getUserMediaCalls
    const transcripts = transcribeCalls
    await act(async () => { finishRefinement(new Response(null, { status: 503 })) })
    assert.equal(draft(), 'Check race')
    assert.match(action('failed').props['aria-label'], /Original kept/)
    await click('failed')
    await act(async () => { finishRefinement(Response.json({ text: 'concurrency', dictationAdvisories: advisories })) })
    assert.equal(draft(), 'Check concurrency')
    await click('undo')
    assert.equal(draft(), 'Check race')
    assert.equal(getUserMediaCalls, recordings)
    assert.equal(transcribeCalls, transcripts)
  })

  await t.test('editing, leaving the page or sending cancels a pending refinement even if sending fails', async () => {
    for (const cancel of ['edit', 'hide', 'send']) {
      await startRefinement()
      await act(async () => {
        if (cancel === 'edit') page.tree.root.findByType('textarea').props.onChange({ target: { value: 'Keep this' } })
        else if (cancel === 'hide') {
          h.doc.hidden = true
          h.doc.dispatchEvent(new Event('visibilitychange'))
          h.doc.hidden = false
        } else page.tree.root.findByProps({ className: 'acp-send' }).props.onClick()
      })
      assert.equal(refinements.at(-1)?.signal?.aborted, true, cancel)
      await act(async () => { finishRefinement(Response.json({ text: 'late' })) })
      assert.equal(draft(), cancel === 'edit' ? 'Keep this' : 'Check race')
      noAction()
    }
  })

  await t.test('switching to Hero aborts the old refinement and preserves both drafts', async () => {
    await startRefinement()
    await act(async () => { page.tree.root.findByProps({ className: 'acp-tab-add' }).props.onClick() })
    assert.equal(refinements.at(-1)?.signal?.aborted, true)
    await act(async () => { finishRefinement(Response.json({ text: 'late' })) })
    assert.equal(draft(), 'check concurrency safety')
    noAction()
    await act(async () => { page.tree.root.findByProps({ 'aria-label': 'Switch ACP session' }).props.onClick() })
    await act(async () => { page.tree.root.findByProps({ 'data-menu-item': conv.id }).props.onClick() })
    assert.equal(draft(), 'Check race')
    noAction()
  })
})

test('mounts and withdraws remote.speech and pluginNavigation on a real Cordis Context without uninjected remote reads', async t => {
  MockEventSource.instances = []
  const prevDoc = globals.document
  const prevStorage = globals.localStorage
  const prevEventSource = globals.EventSource
  const storage = createStorageStub()
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    baseURI: 'https://host.invalid/harness/',
    head: { appendChild() {} },
    createElement() {
      return { dataset: {} as Record<string, string>, textContent: '', remove() {} }
    },
  })
  globals.document = doc
  globals.localStorage = storage
  globals.EventSource = MockEventSource

  const state: AcpStateView = {
    revision: 1,
    defaultCwd: '/repo',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [],
  }
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = new URL(String(input), 'https://host.invalid/harness/')
    if (url.pathname.endsWith('/api/acp-agents/sessions/state')) return Response.json(state)
    return new Response(null, { status: 404 })
  })

  const translationsByNs: Record<string, Record<string, Labels>> = {
    common: { en: COMMON_EN },
    conversation: { en: CONVERSATION_EN },
    chat: { en: CHAT_EN },
  }
  const slots: RegisteredSlot[] = []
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

  const root = new Context()
  root.provide('locale', {
    getLocale: () => ({ active: 'en' }),
    register(ns: string, bundle: Record<string, Labels>) {
      translationsByNs[ns] = bundle
      return () => { delete translationsByNs[ns] }
    },
    bind(ns: string) {
      return createTranslator(translationsByNs[ns]?.en ?? {}, translationsByNs.common?.en ?? {})
    },
  })
  root.provide('slots', slotRegistry)
  root.provide('layout', { selectPanel() {} })

  // Assert the Cordis proxy failure invariant that caused the regression:
  // a fiber with `inject: ['locale', 'slots']` -> `['layout']` -> `['remote.speech']`
  // throws if it touches `speechScope.remote`.
  let verifiedProxyThrow = false
  root.plugin({
    name: 'cordis-proxy-guard-check',
    inject: ['locale', 'slots'],
    apply(ctx) {
      ctx.inject(['layout'], scope => {
        scope.inject(['remote.speech'], speechScope => {
          assert.throws(
            () => (speechScope as unknown as { remote?: unknown }).remote,
            /cannot get property "remote" without inject/,
          )
          verifiedProxyThrow = true
        })
      })
    },
  })

  const pluginFiber = root.plugin(plugin as Parameters<Context['plugin']>[0])
  await pluginFiber

  const mainSlot = slots.find(entry => entry.meta.name === 'main')
  assert.ok(mainSlot)
  const tSession = createTranslator(translationsByNs.acpSessions!.en, COMMON_EN)
  const useWorkspaces = <S,>(selector: (snap: { phase: 'ready'; items: readonly TestWorkspaceItem[] }) => S) =>
    selector({ phase: 'ready', items: [] })

  let tree!: ReactTestRenderer
  t.after(async () => {
    await act(async () => { tree?.unmount() })
    await pluginFiber.dispose()
    storage.clear()
    globals.document = prevDoc
    globals.localStorage = prevStorage
    globals.EventSource = prevEventSource
  })

  await act(async () => {
    tree = create(createElement(mainSlot.component, { t: tSession, useWorkspaces }))
  })
  await act(async () => { await Promise.resolve() })
  assert.equal(tree.root.findAllByProps({ 'data-voice-action': 'start' }).length, 0)

  // Mount DSH's exact `ClientRemoteService('remote')` + getter-defined `RemoteNamespaceService('remote.speech')`.
  const openedBundles: string[] = []
  class GatewayRemoteService extends Service {
    constructor(ctx: Context) {
      super(ctx, 'remote')
    }
  }
  class SpeechNamespaceService extends Service {
    constructor(ctx: Context) {
      super(ctx, 'remote.speech')
      Object.defineProperty(this, 'catalog', {
        configurable: true,
        enumerable: true,
        get: () => () => Promise.resolve({
          ok: true,
          value: {
            providers: [{
              id: 'qwen3-asr',
              name: 'Qwen3 ASR',
              location: 'host-local',
              languages: ['auto'],
              preparation: { phase: 'unprepared' },
            }],
            selection: { providerId: 'qwen3-asr', language: 'auto' },
            maxAudioBytes: 4 * 1024 * 1024,
            maxDurationSeconds: 120,
          },
        }),
      })
      Object.defineProperty(this, 'transcribe', {
        configurable: true,
        enumerable: true,
        get: () => () => Promise.resolve({
          ok: true,
          value: { text: 'cordis speech ok', audioSeconds: 1, inferenceSeconds: 0.1 },
        }),
      })
    }
  }

  let gatewayFiber!: ReturnType<Context['plugin']>
  let navFiber!: ReturnType<Context['plugin']>
  await act(async () => {
    gatewayFiber = root.plugin({
      name: 'fake-api-gateway',
      apply(ctx) {
        new GatewayRemoteService(ctx)
        ctx.plugin(SpeechNamespaceService)
      },
    })
    navFiber = root.plugin({
      name: 'fake-plugin-nav',
      apply(ctx) {
        ctx.provide('pluginNavigation', {
          openBundle(pkg: string) { openedBundles.push(pkg) },
        })
      },
    })
    await Promise.all([gatewayFiber, navFiber])
  })

  assert.equal(verifiedProxyThrow, true)
  const mic = tree.root.findByProps({ 'data-voice-action': 'start' })
  await act(async () => { await mic.props.onClick() })
  assert.match(textContent(tree.root.findByProps({ className: 'acp-voice-capture' })), /Voice input is not ready/)
  const prepareBtn = tree.root.find(node =>
    node.props['data-primitive'] === 'Button' && textContent(node).trim() === 'Prepare',
  )
  await act(async () => { prepareBtn.props.onClick() })
  assert.deepEqual(openedBundles, ['@deepseek-ai/dsh-experimental-voice-input-bundle'])

  // Disposing the speech Remote hides the microphone cleanly.
  await act(async () => {
    await Promise.all([gatewayFiber.dispose(), navFiber.dispose()])
  })
  assert.equal(tree.root.findAllByProps({ 'data-voice-action': 'start' }).length, 0)

  // Standalone `remote.speech` without any `remote` service also attaches cleanly.
  let standaloneFiber!: ReturnType<Context['plugin']>
  await act(async () => {
    standaloneFiber = root.plugin(SpeechNamespaceService)
    await standaloneFiber
  })
  assert.equal(tree.root.findAllByProps({ 'data-voice-action': 'start' }).length, 1)
  await act(async () => {
    await standaloneFiber.dispose()
  })
  assert.equal(tree.root.findAllByProps({ 'data-voice-action': 'start' }).length, 0)
})

test('exposes honest ACP runtime states, keeps sleeping resumable sessions editable, and guides non-resumable sessions to Hero', async t => {
  const sleepingConv: AcpConversationView = {
    id: 'conv-sleep',
    title: 'Resumable Sleep',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo/alpha',
    status: 'idle',
    live: false,
    hasSession: true,
    canLoadSession: true,
    acpSessionId: 'acp-sleep-1',
    pendingPermission: false,
    cancelling: false,
    createdAt: 100,
    updatedAt: 200,
    revision: 2,
    entries: [{ id: 'u1', at: 100, kind: 'user', text: 'earlier' }],
    configOptions: [],
  }
  const endedMemoryConv: AcpConversationView = {
    id: 'conv-ended',
    title: 'Memory-only Ended',
    profileId: 'claude',
    profileLabel: 'Claude',
    cwd: '/repo/beta',
    status: 'idle',
    live: false,
    hasSession: true,
    canLoadSession: false,
    acpSessionId: 'acp-mem-1',
    pendingPermission: false,
    cancelling: false,
    createdAt: 100,
    updatedAt: 190,
    revision: 2,
    entries: [{ id: 'u2', at: 100, kind: 'user', text: 'old turn' }],
    configOptions: [],
  }
  const liveIdleConv: AcpConversationView = {
    id: 'conv-live',
    title: 'Live Idle',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo/alpha',
    status: 'idle',
    live: true,
    hasSession: true,
    canLoadSession: false,
    acpSessionId: 'acp-live-1',
    pendingPermission: false,
    cancelling: false,
    createdAt: 100,
    updatedAt: 210,
    revision: 2,
    entries: [],
    configOptions: [],
  }

  let rejectNextPrompt = true
  let releasePendingPrompt: (() => void) | undefined
  const hub = navigationHub()
  const h = harness(t, {
    activityHub: hub,
    workspaces: [
      { workspaceId: 'ws-a', title: 'Alpha', path: '/repo/alpha' },
      { workspaceId: 'ws-b', title: 'Beta', path: '/repo/beta' },
    ],
    initialState: {
      revision: 1,
      defaultCwd: '/repo/alpha',
      profiles: [
        { id: 'codex', label: 'Codex' },
        { id: 'claude', label: 'Claude' },
      ],
      processes: [processOf(liveIdleConv)],
      conversations: [liveIdleConv, sleepingConv, endedMemoryConv].map(c => ({
        id: c.id,
        title: c.title,
        profileId: c.profileId,
        profileLabel: c.profileLabel,
        cwd: c.cwd,
        status: c.status,
        live: c.live,
        hasSession: c.hasSession,
        canLoadSession: c.canLoadSession,
        pendingPermission: false,
        cancelling: false,
        updatedAt: c.updatedAt,
        revision: c.revision,
      })),
    },
    conversations: {
      [sleepingConv.id]: sleepingConv,
      [endedMemoryConv.id]: endedMemoryConv,
      [liveIdleConv.id]: liveIdleConv,
    },
    initialStorage: {
      'dsh-acp-agents.session.active': sleepingConv.id,
      'dsh-acp-agents.session.tabs': JSON.stringify([sleepingConv.id, endedMemoryConv.id]),
      'dsh-acp-agents.session.last-workspace': 'ws-a',
    },
    async onAction(body) {
      if (body.action === 'prompt' && body.id === sleepingConv.id) {
        if (rejectNextPrompt) {
          rejectNextPrompt = false
          return Response.json(
            { ok: false, error: { code: 'session', message: 'ACP session/load failed (code -32603: expired)' } },
            { status: 409 },
          )
        }
        await new Promise<void>(resolve => { releasePendingPrompt = resolve })
        return Response.json({ ok: true })
      }
      return Response.json({ ok: true })
    },
  })

  const page = h.mount('main')
  await page.render()

  const liveRow = hub.rows().find(row => row.title === 'Live Idle')
  assert.equal(liveRow.urgency, 'info')
  assert.equal('navigation' in liveRow, false)
  assert.deepEqual(hub.rows().map(row => [row.id, row.current]), [['child-conv-live', false]])

  // 2. Sleeping resumable session renders the full AcpComposer (NO read-only wall) + honest sleeping runtime badge.
  assert.equal(page.tree.root.findAllByProps({ className: 'acp-readonly-banner' }).length, 0)
  const runtimeBadge = page.tree.root.findByProps({ 'data-acp-runtime': 'sleeping' })
  assert.match(textContent(runtimeBadge), /session\/load/)

  // More menu offers "Wake process" (not "Disconnect process") while sleeping.
  const moreBtn = page.tree.root.findByProps({ 'aria-label': 'More actions' })
  await act(async () => { moreBtn.props.onClick() })
  assert.equal(page.tree.root.findAllByProps({ 'data-menu-item': 'wake' }).length, 1)
  assert.equal(page.tree.root.findAllByProps({ 'data-menu-item': 'disconnect' }).length, 0)
  await act(async () => { moreBtn.props.onClick() })

  // Failed lazy wake preserves draft and surfaces the exact ACP error.
  const textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'keep this draft' } }) })
  const sendBtn = page.tree.root.findByProps({ 'aria-label': 'Send message' })
  await act(async () => { await sendBtn.props.onClick() })
  assert.equal(page.tree.root.findByType('textarea').props.value, 'keep this draft')
  assert.match(textContent(page.tree.root.findByProps({ 'data-primitive': 'Toast' })), /session\/load failed.*expired/)

  // 3. Per-conversation sending isolation: sending on conv-sleep does NOT block conv-live's composer.
  const inFlightSend = act(async () => {
    void page.tree.root.findByProps({ 'aria-label': 'Send message' }).props.onClick()
    await Promise.resolve()
  })
  await inFlightSend
  await hub.open(liveIdleConv.id)
  // Live memory-only conversation shows honest memory-only badge and its composer is NOT locked by conv-sleep!
  assert.ok(page.tree.root.findByProps({ 'data-acp-runtime': 'memory' }))
  const liveTextarea = page.tree.root.findByType('textarea')
  assert.equal(liveTextarea.props.disabled, false)
  await act(async () => { liveTextarea.props.onChange({ target: { value: 'ready on B' } }) })
  assert.equal(page.tree.root.findByProps({ 'aria-label': 'Send message' }).props.disabled, false)
  releasePendingPrompt?.()
  await act(async () => { await Promise.resolve() })

  // 4. Non-resumable ended session renders honest noLoadSessionHint banner + "New session here" pre-filling Hero.
  const endedTab = page.tree.root.findAllByProps({ role: 'tab' }).find(tab => tabTitle(tab) === endedMemoryConv.title)!
  await act(async () => { endedTab.props.onClick() })
  const banner = page.tree.root.findByProps({ className: 'acp-readonly-banner' })
  assert.match(textContent(banner), /does not support session\/load/)
  const newSameBtn = banner.find(node => node.props['data-primitive'] === 'Button' && textContent(node).includes('New session here'))
  await act(async () => { await newSameBtn.props.onClick() })
  assert.equal(h.storage.getItem('dsh-acp-agents.session.last-workspace'), 'ws-a')

  // Hero is now pre-selected with Claude + Beta workspace, AND switching away and back preserves those choices!
  assert.equal(page.tree.root.findByProps({ className: 'acp-main' }).props['data-phase'], 'hero')
  assert.match(textContent(page.tree.root.findByProps({ 'aria-label': 'Agent' })), /Claude/)
  assert.match(textContent(page.tree.root.findByProps({ 'aria-label': 'Choose workspace' })), /Beta/)
  await hub.open(liveIdleConv.id)
  const newBtn = page.tree.root.findByProps({ 'aria-label': 'New ACP session' })
  await act(async () => { await newBtn.props.onClick() })
  assert.match(textContent(page.tree.root.findByProps({ 'aria-label': 'Agent' })), /Claude/)
  assert.match(textContent(page.tree.root.findByProps({ 'aria-label': 'Choose workspace' })), /Beta/)
})

test('supports two-stage force stop while cancelling and auto-flushes background queued prompts across switches', async t => {
  const convA: AcpConversationView = {
    id: 'conv-a',
    title: 'Conv A',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    status: 'running',
    live: true,
    hasSession: true,
    canLoadSession: true,
    pendingPermission: false,
    cancelling: true,
    createdAt: 100,
    updatedAt: 200,
    revision: 2,
    entries: [{ id: 'u-a', at: 100, kind: 'user', text: 'working' }],
    configOptions: [],
  }
  const convB: AcpConversationView = {
    id: 'conv-b',
    title: 'Conv B',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    status: 'idle',
    live: true,
    hasSession: true,
    canLoadSession: true,
    pendingPermission: false,
    cancelling: false,
    createdAt: 100,
    updatedAt: 190,
    revision: 2,
    entries: [],
    configOptions: [],
  }

  const hub = navigationHub()
  const h = harness(t, {
    activityHub: hub,
    initialState: {
      revision: 1,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      processes: [convA, convB].map(processOf),
      conversations: [convA, convB].map(c => ({
        id: c.id,
        title: c.title,
        profileId: c.profileId,
        profileLabel: c.profileLabel,
        cwd: c.cwd,
        status: c.status,
        live: c.live,
        hasSession: c.hasSession,
        canLoadSession: c.canLoadSession,
        pendingPermission: false,
        cancelling: c.cancelling,
        updatedAt: c.updatedAt,
        revision: c.revision,
      })),
    },
    conversations: { [convA.id]: convA, [convB.id]: convB },
    initialStorage: { 'dsh-acp-agents.session.active': convA.id },
  })

  const page = h.mount('main')
  await page.render()

  // 1. While cancelling && running, Stop button remains enabled as two-stage Force Stop sending force: true.
  const forceStopBtn = page.tree.root.findByProps({ 'data-force-stop': '' })
  assert.equal(forceStopBtn.props.disabled, false)
  assert.equal(forceStopBtn.props['aria-label'], 'Force stop process')
  await act(async () => { await forceStopBtn.props.onClick() })
  assert.deepEqual(h.actionCalls.at(-1), { action: 'cancel', id: 'conv-a', force: true })

  // 2. Queue a follow-up on convA while running (fresh non-cancelled run), switch to convB, then emit state idle for convA.
  const sse = MockEventSource.instances.at(-1)!
  await act(async () => {
    sse.emit('conversation', {
      revision: 3,
      conversation: { ...convA, revision: 3, cancelling: false, status: 'running' },
    })
  })
  // Clear cancel suppression by queueing a new prompt after starting another run:
  const textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'bg follow-up' } }) })
  await act(async () => {
    textarea.props.onKeyDown({
      key: 'Enter',
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault() {},
    })
  })
  // Switch to convB before convA finishes.
  await hub.open(convB.id)
  const sseAfterSwitch = MockEventSource.instances.at(-1)!

  // Clear suppressed flag by simulating a normal non-cancelled running -> idle transition on convA via SSE state.
  // First send running state (since convA was suppressed by forceStop above, clear via a fresh prompt or emit twice):
  // Let's test on convB running -> idle while viewing convA so there's no prior cancel suppression on convB!
  await act(async () => {
    sseAfterSwitch.emit('conversation', {
      revision: 3,
      conversation: { ...convB, revision: 3, status: 'running' },
    })
  })
  const textareaB = page.tree.root.findByType('textarea')
  await act(async () => { textareaB.props.onChange({ target: { value: 'queued on B' } }) })
  await act(async () => {
    textareaB.props.onKeyDown({
      key: 'Enter',
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault() {},
    })
  })
  // Switch back to convA while convB is still running with a queued follow-up!
  await hub.open(convA.id)
  const sseOnA = MockEventSource.instances.at(-1)!

  // Now convB finishes running -> idle in the background (only `state` SSE frame arrives).
  await act(async () => {
    sseOnA.emit('state', {
      revision: 5,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      processes: [processOf({ ...convA, status: 'idle' }), processOf(convB)],
      conversations: [
        { ...convA, status: 'idle', cancelling: false, revision: 4 },
        { ...convB, status: 'idle', live: true, revision: 4 },
      ],
    })
    await Promise.resolve()
  })

  // convB's queued prompt auto-flushed even though convA was active!
  assert.ok(
    h.actionCalls.some(call => call.action === 'prompt' && call.id === 'conv-b' && call.text === 'queued on B'),
    'expected background queued prompt on conv-b to auto-flush via state SSE',
  )
})

test('New conversation actions only navigate to Hero without starting an ACP client, and Hero switcher lists only existing conversations', async t => {
  const existing: AcpConversationView = {
    id: 'conv-existing',
    title: 'Existing Task',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    status: 'idle',
    live: false,
    hasSession: true,
    canLoadSession: true,
    pendingPermission: false,
    cancelling: false,
    createdAt: 100,
    updatedAt: 200,
    revision: 1,
    entries: [{ id: 'u-1', at: 100, kind: 'user', text: 'Existing Task', endedAt: 150 }],
    configOptions: [],
  }

  // 1. An empty strip keeps the add button and hides history.
  const emptyHarness = harness(t, {
    initialState: {
      revision: 1,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [],
    },
  })
  const emptyPage = emptyHarness.mount('main')
  await emptyPage.render()
  assert.equal(emptyPage.tree.root.findAllByProps({ 'aria-label': emptyHarness.labels.switchSession }).length, 0)
  assert.ok(emptyPage.tree.root.findByProps({ className: 'acp-tab-add' }))

  const emptyArea = emptyPage.tree.root.findByType('textarea')
  await act(async () => { emptyArea.props.onChange({ target: { value: '   ' } }) })
  await act(async () => {
    emptyArea.props.onKeyDown({
      key: 'Enter',
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault() {},
    })
  })
  assert.deepEqual(emptyHarness.actionCalls, [])

  // 2. Active conversation -> clicking New Conversation only opens Hero (zero Host action calls).
  const h = harness(t, {
    initialState: {
      revision: 1,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [{
        id: existing.id,
        title: existing.title,
        profileId: existing.profileId,
        profileLabel: existing.profileLabel,
        cwd: existing.cwd,
        status: existing.status,
        live: existing.live,
        hasSession: existing.hasSession,
        canLoadSession: existing.canLoadSession,
        pendingPermission: false,
        cancelling: false,
        updatedAt: existing.updatedAt,
        revision: existing.revision,
      }],
    },
    conversations: { [existing.id]: existing },
    initialStorage: { 'dsh-acp-agents.session.active': existing.id },
    onAction(body) {
      if (body.action === 'create') return Response.json({ ok: true, id: 'conv-new' })
      return Response.json({ ok: true })
    },
  })
  const page = h.mount('main')
  await page.render()

  const headerNewBtn = page.tree.root.findByProps({ 'aria-label': h.labels.newConversation })
  await act(async () => { headerNewBtn.props.onClick() })
  assert.ok(page.tree.root.findByProps({ className: 'acp-hero' }))
  assert.deepEqual(h.actionCalls, [])
  assert.ok(page.tree.root.findByProps({ className: 'acp-tab-add' }))

  // Hero top-right switcher lists only existing conversations (no __new__, no __blank__).
  const heroSwitchBtn = page.tree.root.findByProps({ 'aria-label': h.labels.switchSession })
  await act(async () => { heroSwitchBtn.props.onClick() })
  const menuItems = page.tree.root.findAll(node => typeof node.props['data-menu-item'] === 'string')
  assert.deepEqual(menuItems.map(node => node.props['data-menu-item']), ['conv-existing'])

  // Switch back to existing conversation, then reopen the temporary tab -> still zero Host calls.
  await act(async () => { menuItems[0]!.props.onClick() })
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), 'conv-existing')
  await act(async () => { page.tree.root.findByProps({ className: 'acp-tab-add' }).props.onClick() })
  assert.ok(page.tree.root.findByProps({ className: 'acp-hero' }))
  assert.deepEqual(h.actionCalls, [])

  // Only actually sending a message in Hero dispatches `create` to start the ACP client.
  const heroArea = page.tree.root.findByType('textarea')
  await act(async () => { heroArea.props.onChange({ target: { value: 'Start real task' } }) })
  await act(async () => { page.tree.root.findByProps({ className: 'acp-send' }).props.onClick() })
  assert.deepEqual(h.actionCalls, [{
    action: 'create',
    profileId: 'codex',
    cwd: '/repo',
    initialPrompt: 'Start real task',
  }])
})

test('Hero load button stages the ACP client, switches to refresh/close icon, exposes model and permission selectors, and promotes on send', async t => {
  const stagedOptions = [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select' as const,
      currentValue: 'agent',
      options: [
        { value: 'agent', name: 'Agent' },
        { value: 'auto', name: 'Auto' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select' as const,
      currentValue: 'gpt-5',
      options: [
        { value: 'gpt-5', name: 'GPT-5' },
        { value: 'gpt-5-mini', name: 'GPT-5 mini' },
      ],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select' as const,
      currentValue: 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]

  let currentState: AcpStateView = {
    revision: 1,
    defaultCwd: '/repo',
    profiles: [
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude' },
    ],
    conversations: [],
  }

  const h = harness(t, {
    initialState: currentState,
    onAction(body) {
      if (body.action === 'stage') {
        currentState = {
          ...currentState,
          revision: currentState.revision + 1,
          staged: {
            id: 'staged-1',
            profileId: String(body.profileId),
            profileLabel: body.profileId === 'claude' ? 'Claude' : 'Codex',
            cwd: String(body.cwd),
            status: 'ready',
            configOptions: stagedOptions,
          },
        }
        MockEventSource.instances.at(-1)?.emit('state', currentState)
        return Response.json({ ok: true, id: 'staged-1' })
      }
      if (body.action === 'stage_config') {
        const nextOptions = (currentState.staged?.configOptions ?? []).map(opt =>
          opt.id === body.optionId ? { ...opt, currentValue: body.value as string } : opt,
        )
        currentState = {
          ...currentState,
          revision: currentState.revision + 1,
          staged: currentState.staged === undefined
            ? undefined
            : { ...currentState.staged, configOptions: nextOptions },
        }
        MockEventSource.instances.at(-1)?.emit('state', currentState)
        return Response.json({ ok: true })
      }
      if (body.action === 'unstage') {
        const { staged: _removed, ...rest } = currentState
        currentState = { ...rest, revision: currentState.revision + 1 }
        MockEventSource.instances.at(-1)?.emit('state', currentState)
        return Response.json({ ok: true })
      }
      if (body.action === 'create') {
        return Response.json({ ok: true, id: 'conv-promoted' })
      }
      return Response.json({ ok: true })
    },
  })

  const page = h.mount('main')
  await page.render()
  await act(async () => {
    MockEventSource.instances.at(-1)?.dispatchEvent(new Event('open'))
  })

  // Before loading: button is idle with play icon, and no model/permission selectors are shown in Hero.
  const idleBtn = page.tree.root.findByProps({ 'data-acp-hero-stage': 'idle' })
  assert.equal(idleBtn.props['aria-label'], h.labels.loadClient)
  assert.equal(idleBtn.findAllByProps({ 'data-primitive': 'IconPlayOutlineRegular' }).length, 1)
  assert.equal(page.tree.root.findAllByProps({ 'data-acp-model-trigger': '' }).length, 0)

  // Click Load ACP client -> dispatches stage, button switches to refresh icon (closeLoadedClient), selectors appear.
  await act(async () => { idleBtn.props.onClick() })
  assert.deepEqual(h.actionCalls[0], { action: 'stage', profileId: 'codex', cwd: '/repo' })

  const loadedBtn = page.tree.root.findByProps({ 'data-acp-hero-stage': 'loaded' })
  assert.equal(loadedBtn.props['aria-label'], h.labels.closeLoadedClient)
  assert.equal(loadedBtn.findAllByProps({ 'data-primitive': 'IconRefreshOutlineRegular' }).length, 1)

  // Both mode/permission selector and combined model+effort selector are now rendered in Hero.
  const modeBtn = page.tree.root.findByProps({ title: `${h.labels.mode}: Agent` })
  assert.ok(modeBtn)
  const modelTrigger = page.tree.root.findByProps({ 'data-acp-model-trigger': '' })
  assert.match(textContent(modelTrigger), /GPT-5/)
  assert.match(textContent(modelTrigger), /Medium/)
  const trailing = page.tree.root.findByProps({ className: 'acp-composer-trailing' })
  assert.equal(trailing.findByProps({ 'data-acp-model-trigger': '' }), modelTrigger)
  assert.ok(trailing.findByProps({ className: 'acp-send' }))

  // Pick permission mode `auto` -> dispatches stage_config and updates Hero chip.
  await act(async () => { modeBtn.props.onClick() })
  await act(async () => {
    page.tree.root.findByProps({ 'data-menu-item': 'mode\u0000auto' }).props.onClick()
  })
  assert.deepEqual(h.actionCalls[1], {
    action: 'stage_config',
    id: 'staged-1',
    optionId: 'mode',
    value: 'auto',
  })
  assert.ok(page.tree.root.findByProps({ title: `${h.labels.mode}: Auto` }))

  // Drill into model selector and choose `gpt-5-mini` -> dispatches stage_config.
  await act(async () => { modelTrigger.props.onClick() })
  await act(async () => { page.tree.root.findByProps({ 'data-acp-model-drill': 'model' }).props.onClick() })
  await act(async () => {
    page.tree.root.findByProps({ 'data-menu-item': 'model\u0000gpt-5-mini' }).props.onClick()
  })
  assert.deepEqual(h.actionCalls[2], {
    action: 'stage_config',
    id: 'staged-1',
    optionId: 'model',
    value: 'gpt-5-mini',
  })

  // Clicking the refresh/close button closes the current client and hides the selectors.
  await act(async () => { page.tree.root.findByProps({ 'data-acp-hero-stage': 'loaded' }).props.onClick() })
  assert.deepEqual(h.actionCalls[3], { action: 'unstage', id: 'staged-1' })
  assert.ok(page.tree.root.findByProps({ 'data-acp-hero-stage': 'idle' }))
  assert.equal(page.tree.root.findAllByProps({ 'data-acp-model-trigger': '' }).length, 0)

  // Load again, then switch profile -> automatically unstages previous client.
  await act(async () => { page.tree.root.findByProps({ 'data-acp-hero-stage': 'idle' }).props.onClick() })
  assert.ok(page.tree.root.findByProps({ 'data-acp-hero-stage': 'loaded' }))
  await act(async () => { page.tree.root.findByProps({ 'aria-label': h.labels.profile }).props.onClick() })
  await act(async () => { page.tree.root.findByProps({ 'data-menu-item': 'claude' }).props.onClick() })
  assert.deepEqual(h.actionCalls.at(-1), { action: 'unstage', id: 'staged-1' })
  assert.ok(page.tree.root.findByProps({ 'data-acp-hero-stage': 'idle' }))

  // Load for Claude, then send opening prompt -> passes stagedId to promote the loaded client.
  await act(async () => { page.tree.root.findByProps({ 'data-acp-hero-stage': 'idle' }).props.onClick() })
  const heroArea = page.tree.root.findByType('textarea')
  await act(async () => { heroArea.props.onChange({ target: { value: 'Run with loaded client' } }) })
  await act(async () => { page.tree.root.findByProps({ className: 'acp-send' }).props.onClick() })
  assert.deepEqual(h.actionCalls.at(-1), {
    action: 'create',
    profileId: 'claude',
    cwd: '/repo',
    initialPrompt: 'Run with loaded client',
    stagedId: 'staged-1',
  })
})

test('Hero stage button surfaces errors via Toast and unstages when switching workspaces', async t => {
  let failNextStage = true
  let currentState: AcpStateView = {
    revision: 1,
    defaultCwd: '/repo-a',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [],
  }

  const h = harness(t, {
    initialState: currentState,
    workspaces: [
      { workspaceId: 'ws-a', title: 'Repo A', path: '/repo-a' },
      { workspaceId: 'ws-b', title: 'Repo B', path: '/repo-b' },
    ],
    onAction(body) {
      if (body.action === 'stage') {
        if (failNextStage) {
          failNextStage = false
          return Response.json({ ok: false, error: { code: 'spawn', message: 'command not found' } }, { status: 400 })
        }
        currentState = {
          ...currentState,
          revision: currentState.revision + 1,
          staged: {
            id: 'staged-ws',
            profileId: String(body.profileId),
            profileLabel: 'Codex',
            cwd: String(body.cwd),
            status: 'ready',
            configOptions: [],
          },
        }
        MockEventSource.instances.at(-1)?.emit('state', currentState)
        return Response.json({ ok: true, id: 'staged-ws' })
      }
      if (body.action === 'unstage') {
        const { staged: _removed, ...rest } = currentState
        currentState = { ...rest, revision: currentState.revision + 1 }
        MockEventSource.instances.at(-1)?.emit('state', currentState)
        return Response.json({ ok: true })
      }
      return Response.json({ ok: true })
    },
  })

  const page = h.mount('main')
  await page.render()
  await act(async () => {
    MockEventSource.instances.at(-1)?.dispatchEvent(new Event('open'))
  })

  // Failed stage shows Toast and keeps button in idle state.
  await act(async () => { page.tree.root.findByProps({ 'data-acp-hero-stage': 'idle' }).props.onClick() })
  const toast = page.tree.root.findByProps({ 'data-primitive': 'Toast' })
  assert.match(textContent(toast), /command not found/)
  assert.ok(page.tree.root.findByProps({ 'data-acp-hero-stage': 'idle' }))

  // Succeeding stage switches to loaded, then picking a different workspace automatically unstages.
  await act(async () => { page.tree.root.findByProps({ 'data-acp-hero-stage': 'idle' }).props.onClick() })
  assert.ok(page.tree.root.findByProps({ 'data-acp-hero-stage': 'loaded' }))

  await act(async () => { page.tree.root.findByProps({ className: 'acp-hero-workspace' }).props.onClick() })
  await act(async () => { page.tree.root.findByProps({ 'data-factory': 'workspace.picker' }).props.onPick('ws-b') })
  assert.deepEqual(h.actionCalls.at(-1), { action: 'unstage', id: 'staged-ws' })
  assert.ok(page.tree.root.findByProps({ 'data-acp-hero-stage': 'idle' }))
})

test('respects DSH ui-chat transcriptView modes (compact, standard, detailed, verbose) and preserves manual disclosures across mode switches', async t => {
  const conv: AcpConversationView = {
    id: 'conv-modes',
    title: 'Presentation Modes',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    createdAt: 1_000,
    updatedAt: 30_000,
    revision: 2,
    status: 'running',
    live: true,
    hasSession: true,
    canLoadSession: true,
    pendingPermission: false,
    cancelling: false,
    configOptions: [],
    entries: [
      // Settled Turn 1: thought + tool -> intermediate assistant -> tool -> closing assistant
      { id: 'u-1', at: 1_000, endedAt: 11_000, kind: 'user', text: 'First turn' },
      { id: 'th-1', at: 2_000, kind: 'thought', text: 'Settled first thought line\ndetails', streaming: false },
      {
        id: 'tc-1',
        at: 3_000,
        kind: 'tool',
        toolCallId: 'call-1',
        title: 'Read a.ts',
        toolKind: 'read',
        locations: [{ path: 'src/a.ts', line: 1 }],
        detail: '1→const a = 1\n',
        status: 'completed',
      },
      { id: 'a-1-mid', at: 5_000, kind: 'assistant', text: 'Intermediate progress update', streaming: false },
      {
        id: 'tc-1b',
        at: 6_000,
        kind: 'tool',
        toolCallId: 'call-1b',
        title: 'Edit a.ts',
        toolKind: 'edit',
        diffs: [{ path: 'src/a.ts', oldText: 'const a = 1', newText: 'const a = 2' }],
        status: 'completed',
      },
      { id: 'a-1-final', at: 10_000, kind: 'assistant', text: 'Final answer for turn one.', streaming: false },
      // Active Running Turn 2: streaming thought + in-progress read tool
      { id: 'u-2', at: 20_000, kind: 'user', text: 'Second turn' },
      { id: 'th-2', at: 21_000, kind: 'thought', text: 'Streaming live thought\nmore text', streaming: true },
      {
        id: 'tc-2',
        at: 22_000,
        kind: 'tool',
        toolCallId: 'call-2',
        title: 'Read live.ts',
        toolKind: 'read',
        locations: [{ path: 'src/live.ts' }],
        status: 'in_progress',
      },
    ],
  }

  const h = harness(t, {
    withConfigForms: true,
    initialState: {
      revision: 2,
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
    initialStorage: { 'dsh-acp-agents.session.active': conv.id },
  })

  const observers = installFakeObservers(t)
  let focused = 0
  const makeBody = () => ({
    scrollHeight: 600, clientHeight: 200, scrollTop: 0,
    edges: new Set<string>(),
    toggleAttribute(key: string, enabled: boolean) {
      if (enabled) this.edges.add(key)
      else this.edges.delete(key)
    },
  })
  const bodies = new Map<string, ReturnType<typeof makeBody>>()
  const page = h.mount('main', {}, { createNodeMock({ props }) {
    if (props.className === 'acp-step-header') return { focus() { focused++ } }
    if (props.className !== 'acp-step-body') return undefined
    const body = makeBody()
    bodies.set(String(props.id), body)
    return body
  } })
  await page.render()

  // 1. Default non-Desktop Web mode is `detailed`:
  //    - Settled Turn 1 folds its process groups while keeping intermediate + final assistant replies (`foldedReplies: 'all'`).
  //    - Active Turn 2 renders flat (no StepProcessGroup header).
  assert.equal(page.tree.root.findByProps({ className: 'acp-column' }).props['data-transcript-view'], 'detailed')
  const turn1Bar = page.tree.root.findByProps({ 'data-acp-turn-process': 'u-1' })
  assert.equal(turn1Bar.props['aria-expanded'], false)
  assert.equal(page.tree.root.findAllByProps({ 'data-acp-turn-body': 'u-1' }).length, 0)
  assert.match(textContent(page.tree.root), /Intermediate progress update/)
  assert.match(textContent(page.tree.root), /Final answer for turn one\./)
  const turn2Node = page.tree.root.findByProps({ 'data-acp-turn': 2 })
  assert.equal(turn2Node.findAll(n => n.props['data-step-process-toggle'] === 'true').length, 0)
  assert.ok(turn2Node.findByProps({ 'data-acp-entry': 'tc-2' }))

  // 2. Switch live to `compact`:
  //    - Running Turn 2 collapses into a StepProcessGroup WITHOUT live detail (`Reading files`, no `src/live.ts`).
  //    - Expanding Turn 1 and its first group shows `th-1` WITHOUT settled reasoning preview (`data-preview` absent).
  await act(async () => { h.setChatSettings({ transcriptView: 'compact' }) })
  assert.equal(page.tree.root.findByProps({ className: 'acp-column' }).props['data-transcript-view'], 'compact')
  const turn2CompactToggle = page.tree.root
    .findByProps({ 'data-acp-turn': 2 })
    .find(n => n.props['data-step-process-toggle'] === 'true')
  assert.equal(textContent(turn2CompactToggle).trim(), 'Reading files')

  await act(async () => { page.tree.root.findByProps({ 'data-acp-turn-process': 'u-1' }).props.onClick() })
  const turn1GroupToggles = page.tree.root
    .findByProps({ 'data-acp-turn': 1 })
    .findAll(n => n.props['data-step-process-toggle'] === 'true')
  assert.equal(turn1GroupToggles.length, 2)
  await act(async () => { turn1GroupToggles[0]!.props.onClick() })
  const historical = bodies.get(turn1GroupToggles[0]!.props['aria-controls'])!
  assert.equal(historical.scrollTop, 0)
  assert.deepEqual([...historical.edges], ['data-scroll-down'])
  const settledThoughtCompact = page.tree.root.findByProps({ 'data-acp-entry': 'th-1' })
  assert.equal(settledThoughtCompact.props['data-preview'], undefined)
  assert.equal(settledThoughtCompact.findAllByProps({ className: 'acp-reasoning-summary' }).length, 0)

  // Streaming thought in Turn 2 STILL shows its preview even in `compact` mode once its group is opened.
  await act(async () => { turn2CompactToggle.props.onClick() })
  assert.equal(focused, 2)
  const live = bodies.get(turn2CompactToggle.props['aria-controls'])!
  assert.equal(live.scrollTop, 400)
  assert.deepEqual([...live.edges], ['data-scroll-up'])
  const observer = observers.resizeObservers.find(item => item.targets.has(live))!
  live.scrollHeight += 50
  observer.callback()
  assert.equal(live.scrollTop, 450)
  live.scrollTop = 120
  turn2Node.findByProps({ className: 'acp-step-body' }).props.onScroll({ currentTarget: live })
  live.scrollHeight += 50
  observer.callback()
  assert.equal(live.scrollTop, 120)
  assert.deepEqual([...live.edges], ['data-scroll-up', 'data-scroll-down'])
  const streamingThoughtCompact = page.tree.root.findByProps({ 'data-acp-entry': 'th-2' })
  assert.equal(streamingThoughtCompact.props['data-preview'], '')
  assert.match(textContent(streamingThoughtCompact), /Streaming live thought/)

  // Manually open tool `tc-1` inside Turn 1 (`ReadBlock` visible).
  const tc1Toggle = page.tree.root
    .findByProps({ 'data-acp-entry': 'tc-1' })
    .find(n => n.props['data-disclosure-toggle'] === 'true')
  await act(async () => { tc1Toggle.props.onClick() })
  assert.equal(page.tree.root.findAllByType(primitives.ReadBlock as ComponentType<Record<string, unknown>>).length, 1)

  // 3. Switch live to `standard`:
  //    - Preserves Turn 1's manual open state, group open state, and `tc-1`'s expanded `ReadBlock`.
  //    - Settled thought `th-1` now displays its first-line preview (`Settled first thought line`).
  //    - Running Turn 2's StepProcessGroup header appends live detail (`Reading files · src/live.ts`).
  await act(async () => { h.setChatSettings({ transcriptView: 'standard' }) })
  assert.equal(page.tree.root.findByProps({ className: 'acp-column' }).props['data-transcript-view'], 'standard')
  assert.equal(page.tree.root.findAllByType(primitives.ReadBlock as ComponentType<Record<string, unknown>>).length, 1)
  const settledThoughtStandard = page.tree.root.findByProps({ 'data-acp-entry': 'th-1' })
  assert.equal(settledThoughtStandard.props['data-preview'], '')
  assert.match(textContent(settledThoughtStandard), /Settled first thought line/)
  const turn2StandardToggle = page.tree.root
    .findByProps({ 'data-acp-turn': 2 })
    .find(n => n.props['data-step-process-toggle'] === 'true')
  assert.equal(textContent(turn2StandardToggle).trim(), 'Reading files · src/live.ts')

  // 4. Switch live to `verbose`:
  //    - Removes all StepProcessGroup headers on both historical and running turns.
  //    - Completed Turn 1's TurnProcessBar becomes non-collapsible (`disabled: true`, no chevron) and keeps `tc-1` open.
  await act(async () => { h.setChatSettings({ transcriptView: 'verbose' }) })
  assert.equal(observer.disconnected, true)
  assert.equal(page.tree.root.findByProps({ className: 'acp-column' }).props['data-transcript-view'], 'verbose')
  assert.equal(page.tree.root.findAll(n => n.props['data-step-process-toggle'] === 'true').length, 0)
  const turn1VerboseBar = page.tree.root.findByProps({ 'data-acp-turn-process': 'u-1' })
  assert.equal(turn1VerboseBar.props.disabled, true)
  assert.equal(turn1VerboseBar.props['aria-expanded'], true)
  assert.equal(turn1VerboseBar.findAllByProps({ className: 'acp-turn-process-chevron' }).length, 0)
  assert.ok(page.tree.root.findByProps({ 'data-acp-entry': 'tc-1b' }))
  assert.equal(page.tree.root.findAllByType(primitives.ReadBlock as ComponentType<Record<string, unknown>>).length, 1)

  // 5. Switch back to `detailed`: Turn 1 was manually opened so it stays open with its group + `ReadBlock` preserved;
  //    collapsing Turn 1 and re-opening it resets inner group and tool disclosures.
  await act(async () => { h.setChatSettings({ transcriptView: 'detailed' }) })
  assert.equal(page.tree.root.findByProps({ 'data-acp-turn-process': 'u-1' }).props['aria-expanded'], true)
  assert.equal(page.tree.root.findAllByType(primitives.ReadBlock as ComponentType<Record<string, unknown>>).length, 1)

  await act(async () => { page.tree.root.findByProps({ 'data-acp-turn-process': 'u-1' }).props.onClick() })
  assert.equal(page.tree.root.findByProps({ 'data-acp-turn-process': 'u-1' }).props['aria-expanded'], false)
  assert.equal(page.tree.root.findAllByType(primitives.ReadBlock as ComponentType<Record<string, unknown>>).length, 0)

  await act(async () => { page.tree.root.findByProps({ 'data-acp-turn-process': 'u-1' }).props.onClick() })
  assert.equal(page.tree.root.findByProps({ 'data-acp-turn-process': 'u-1' }).props['aria-expanded'], true)
  const reopenedTurn1Groups = page.tree.root
    .findByProps({ 'data-acp-turn': 1 })
    .findAll(n => n.props['data-step-process-toggle'] === 'true')
  assert.equal(reopenedTurn1Groups[0]?.props['aria-expanded'], false)
  assert.equal(page.tree.root.findAllByType(primitives.ReadBlock as ComponentType<Record<string, unknown>>).length, 0)
})

test('respects collapseTiming (next-input), foldedReplies (all vs final), legacy normal/expanded values, and Desktop dshDesktop default', async t => {
  const prevDesktop = globals.dshDesktop
  globals.dshDesktop = {}
  t.after(() => {
    if (prevDesktop === undefined) delete globals.dshDesktop
    else globals.dshDesktop = prevDesktop
  })

  let releasePrompt: (() => void) | undefined
  const settledConv: AcpConversationView = {
    id: 'conv-timing',
    title: 'Timing & Folded Replies',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    createdAt: 1_000,
    updatedAt: 25_000,
    revision: 3,
    status: 'idle',
    live: true,
    hasSession: true,
    canLoadSession: true,
    pendingPermission: false,
    cancelling: false,
    configOptions: [],
    entries: [
      // Historical Turn 1 with intermediate reply
      { id: 'u-1', at: 1_000, endedAt: 8_000, kind: 'user', text: 'Turn 1' },
      { id: 'tc-1', at: 2_000, kind: 'tool', toolCallId: 'c1', title: 'Read x.ts', toolKind: 'read', status: 'completed' },
      { id: 'a-1-mid', at: 4_000, kind: 'assistant', text: 'Turn 1 intermediate note', streaming: false },
      { id: 'tc-1b', at: 5_000, kind: 'tool', toolCallId: 'c1b', title: 'Edit x.ts', toolKind: 'edit', status: 'completed' },
      { id: 'a-1-final', at: 7_500, kind: 'assistant', text: 'Turn 1 final answer', streaming: false },
      // Latest Completed Turn 2
      { id: 'u-2', at: 12_000, endedAt: 20_000, kind: 'user', text: 'Turn 2' },
      { id: 'tc-2', at: 14_000, kind: 'tool', toolCallId: 'c2', title: 'Run check', toolKind: 'execute', command: 'npm test', status: 'completed' },
      { id: 'a-2-final', at: 19_500, kind: 'assistant', text: 'Turn 2 final answer', streaming: false },
    ],
  }

  const h = harness(t, {
    withConfigForms: true,
    initialState: {
      revision: 3,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [{
        id: settledConv.id,
        title: settledConv.title,
        profileId: settledConv.profileId,
        profileLabel: settledConv.profileLabel,
        cwd: settledConv.cwd,
        status: settledConv.status,
        live: settledConv.live,
        pendingPermission: false,
        cancelling: false,
        updatedAt: settledConv.updatedAt,
        revision: settledConv.revision,
      }],
    },
    conversations: { [settledConv.id]: settledConv },
    initialStorage: { 'dsh-acp-agents.session.active': settledConv.id },
    onAction(body) {
      if (body.action === 'prompt') {
        return new Promise<Response>(resolve => {
          releasePrompt = () => resolve(Response.json({ ok: true }))
        })
      }
      return Response.json({ ok: true })
    },
  })

  const page = h.mount('main')
  await page.render()

  // 1. With `dshDesktop` present and unset `transcriptView`, client default is `standard`.
  assert.equal(page.tree.root.findByProps({ className: 'acp-column' }).props['data-transcript-view'], 'standard')

  // 2. Legacy `'normal'` and `'expanded'` values resolve to `'detailed'`.
  await act(async () => { h.setChatSettings({ transcriptView: 'normal' }) })
  assert.equal(page.tree.root.findByProps({ className: 'acp-column' }).props['data-transcript-view'], 'detailed')
  await act(async () => { h.setChatSettings({ transcriptView: 'expanded' }) })
  assert.equal(page.tree.root.findByProps({ className: 'acp-column' }).props['data-transcript-view'], 'detailed')

  // 3. `foldedReplies: 'final'` hides Turn 1's intermediate reply while folded; `'all'` keeps it visible.
  assert.match(textContent(page.tree.root), /Turn 1 intermediate note/)
  await act(async () => {
    h.setChatSettings({ transcriptView: 'detailed', foldedReplies: 'final' })
  })
  assert.doesNotMatch(textContent(page.tree.root), /Turn 1 intermediate note/)
  assert.match(textContent(page.tree.root), /Turn 1 final answer/)

  await act(async () => {
    h.setChatSettings({ transcriptView: 'detailed', foldedReplies: 'all' })
  })
  assert.match(textContent(page.tree.root), /Turn 1 intermediate note/)

  // 4. `collapseTiming: 'next-input'` keeps ONLY the latest settled Turn 2 open (and flat in `detailed` mode),
  //    while historical Turn 1 stays folded.
  await act(async () => {
    h.setChatSettings({ transcriptView: 'detailed', collapseTiming: 'next-input', foldedReplies: 'all' })
  })
  assert.equal(page.tree.root.findByProps({ 'data-acp-turn-process': 'u-1' }).props['aria-expanded'], false)
  const turn2Bar = page.tree.root.findByProps({ 'data-acp-turn-process': 'u-2' })
  assert.equal(turn2Bar.props['aria-expanded'], true)
  assert.equal(page.tree.root.findAllByProps({ 'data-acp-turn-body': 'u-2' }).length, 1)
  // In `detailed` + `next-input`, latest completed Turn 2 stays flat (no StepProcessGroup header).
  const turn2Block = page.tree.root.findByProps({ 'data-acp-turn': 2 })
  assert.equal(turn2Block.findAll(n => n.props['data-step-process-toggle'] === 'true').length, 0)
  assert.ok(turn2Block.findByProps({ 'data-acp-entry': 'tc-2' }))

  // Submitting the next prompt immediately cancels the `next-input` deferral (`sending === true`) and folds Turn 2.
  const textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'Turn 3 question' } }) })
  await act(async () => {
    void page.tree.root.findByProps({ 'aria-label': 'Send message' }).props.onClick()
    await Promise.resolve()
  })
  assert.equal(page.tree.root.findByProps({ 'data-acp-turn-process': 'u-2' }).props['aria-expanded'], false)
  assert.equal(page.tree.root.findAllByProps({ 'data-acp-turn-body': 'u-2' }).length, 0)

  releasePrompt?.()
  await act(async () => { await Promise.resolve() })
})

test('attaches to real Cordis configForms Service via scope.get without uninjected property throws and detaches on dispose', async t => {
  MockEventSource.instances = []
  const prevDoc = globals.document
  const prevStorage = globals.localStorage
  const prevEventSource = globals.EventSource
  const storage = createStorageStub()
  storage.setItem('dsh-acp-agents.session.active', 'conv-cordis')

  globals.document = Object.assign(new EventTarget(), {
    hidden: false,
    baseURI: 'https://host.invalid/harness/',
    head: { appendChild() {} },
    createElement() { return { dataset: {}, textContent: '', remove() {} } },
  })
  globals.localStorage = storage
  globals.EventSource = MockEventSource

  const conv: AcpConversationView = {
    id: 'conv-cordis',
    title: 'Cordis ConfigForms',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    createdAt: 1_000,
    updatedAt: 5_000,
    revision: 1,
    status: 'idle',
    live: true,
    hasSession: true,
    canLoadSession: true,
    pendingPermission: false,
    cancelling: false,
    configOptions: [],
    entries: [
      { id: 'u-1', at: 1_000, endedAt: 4_000, kind: 'user', text: 'Check Cordis' },
      { id: 'tc-1', at: 2_000, kind: 'tool', toolCallId: 'c1', title: 'Read', toolKind: 'read', status: 'completed' },
      { id: 'a-1', at: 3_500, kind: 'assistant', text: 'Done.', streaming: false },
    ],
  }
  const state: AcpStateView = {
    revision: 1,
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
  }

  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = new URL(String(input), 'https://host.invalid/harness/')
    if (url.pathname.endsWith('/api/acp-agents/sessions/state')) return Response.json(state)
    if (url.pathname.endsWith('/api/acp-agents/sessions/conversation')) {
      return Response.json({ revision: conv.revision, conversation: conv })
    }
    return new Response(null, { status: 404 })
  })

  const translationsByNs: Record<string, Record<string, Labels>> = {
    common: { en: COMMON_EN },
    conversation: { en: CONVERSATION_EN },
    chat: { en: CHAT_EN },
  }
  const slots: RegisteredSlot[] = []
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

  const root = new Context()
  root.provide('locale', {
    getLocale: () => ({ active: 'en' }),
    register(ns: string, bundle: Record<string, Labels>) {
      translationsByNs[ns] = bundle
      return () => { delete translationsByNs[ns] }
    },
    bind(ns: string) {
      return createTranslator(translationsByNs[ns]?.en ?? {}, translationsByNs.common?.en ?? {})
    },
  })
  root.provide('slots', slotRegistry)
  root.provide('layout', { selectPanel() {} })

  // Verify Cordis proxy failure invariant for uninjected properties on `layout` scope.
  let verifiedProxyThrow = false
  root.plugin({
    name: 'cordis-configforms-proxy-check',
    inject: ['locale', 'slots'],
    apply(ctx) {
      ctx.inject(['layout'], scope => {
        assert.throws(
          () => (scope as unknown as { configForms?: unknown }).configForms,
          /cannot get property "configForms" without inject/,
        )
        verifiedProxyThrow = true
      })
    },
  })

  const pluginFiber = root.plugin(plugin as Parameters<Context['plugin']>[0])
  await pluginFiber
  assert.equal(verifiedProxyThrow, true)

  const mainSlot = slots.find(entry => entry.meta.name === 'main')
  assert.ok(mainSlot)
  const tSession = createTranslator(translationsByNs.acpSessions!.en, COMMON_EN)
  const useWorkspaces = <S,>(selector: (snap: { phase: 'ready'; items: readonly TestWorkspaceItem[] }) => S) =>
    selector({ phase: 'ready', items: [] })

  let tree!: ReactTestRenderer
  t.after(async () => {
    await act(async () => { tree?.unmount() })
    await pluginFiber.dispose()
    storage.clear()
    globals.document = prevDoc
    globals.localStorage = prevStorage
    globals.EventSource = prevEventSource
  })

  await act(async () => {
    tree = create(createElement(mainSlot.component, { t: tSession, useWorkspaces }))
  })
  await act(async () => { await Promise.resolve() })

  // Without configForms mounted, completed turn folds (`detailed` default).
  assert.equal(tree.root.findByProps({ className: 'acp-column' }).props['data-transcript-view'], 'detailed')
  assert.equal(tree.root.findByProps({ 'data-acp-turn-process': 'u-1' }).props['aria-expanded'], false)

  // Mount a real Cordis `Service('configForms')` serving `ui-chat: { transcriptView: 'verbose' }`.
  let uiChatValue: Record<string, unknown> | undefined = { transcriptView: 'verbose' }
  const listeners = new Set<() => void>()
  const uiChatForm = {
    getSnapshot: () => ({ value: uiChatValue }),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  let uiConvValue: Record<string, unknown> | undefined = { busyEnter: 'steer' }
  const convListeners = new Set<() => void>()
  const uiConvForm = {
    getSnapshot: () => ({ value: uiConvValue }),
    subscribe: (listener: () => void) => {
      convListeners.add(listener)
      return () => { convListeners.delete(listener) }
    },
  }
  class FakeConfigFormsService extends Service {
    constructor(ctx: Context) {
      super(ctx, 'configForms')
    }
    get(namespace: string) {
      if (namespace === 'ui-chat') return uiChatForm
      if (namespace === 'ui-conversation') return uiConvForm
      return undefined
    }
  }

  let settingsFiber!: ReturnType<Context['plugin']>
  await act(async () => {
    settingsFiber = root.plugin(FakeConfigFormsService)
    await settingsFiber
  })

  // `verbose` adopts immediately and unfolds completed Turn 1 without group headers.
  assert.equal(tree.root.findByProps({ className: 'acp-column' }).props['data-transcript-view'], 'verbose')
  assert.equal(tree.root.findByProps({ 'data-acp-turn-process': 'u-1' }).props['aria-expanded'], true)
  assert.ok(tree.root.findByProps({ 'data-acp-entry': 'tc-1' }))
  assert.equal(listeners.size, 1)
  assert.equal(convListeners.size, 1)

  // Live update to `compact` folds completed Turn 1 again.
  await act(async () => {
    uiChatValue = { transcriptView: 'compact' }
    for (const listener of listeners) listener()
  })
  assert.equal(tree.root.findByProps({ className: 'acp-column' }).props['data-transcript-view'], 'compact')
  assert.equal(tree.root.findByProps({ 'data-acp-turn-process': 'u-1' }).props['aria-expanded'], false)

  // Disposing `configForms` releases the subscription and reverts to client default (`detailed`).
  await act(async () => {
    await settingsFiber.dispose()
  })
  assert.equal(listeners.size, 0)
  assert.equal(convListeners.size, 0)
  assert.equal(tree.root.findByProps({ className: 'acp-column' }).props['data-transcript-view'], 'detailed')
})

test('hub context menu targets the exact process and preserves session actions without switching the active session', async t => {
  let nativeClosed = 0
  const state: AcpStateView = {
    revision: 1,
    defaultCwd: '/repo',
    profiles: [
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude Code' },
    ],
    processes: [
      { id: 'child-c-live', conversationId: 'c-live', profileId: 'codex', profileLabel: 'Codex', cwd: '/repo/a', startedAt: 4, status: 'idle' },
      { id: 'child-stage', profileId: 'claude', profileLabel: 'Claude Code', cwd: '/repo/b', startedAt: 5, status: 'starting' },
    ],
    conversations: [
      {
        id: 'c-live',
        title: 'Live session',
        profileId: 'codex',
        profileLabel: 'Codex',
        cwd: '/repo/a',
        status: 'idle',
        live: true,
        hasSession: true,
        canLoadSession: true,
        pendingPermission: false,
        cancelling: false,
        updatedAt: 200,
        revision: 1,
      },
      {
        id: 'c-sleep',
        title: 'Sleeping session',
        profileId: 'claude',
        profileLabel: 'Claude Code',
        cwd: '/repo/b',
        status: 'idle',
        live: false,
        hasSession: true,
        canLoadSession: true,
        pendingPermission: false,
        cancelling: false,
        updatedAt: 150,
        revision: 1,
      },
      {
        id: 'c-ended',
        title: 'Ended session',
        profileId: 'codex',
        profileLabel: 'Codex',
        cwd: '/repo/c',
        status: 'idle',
        live: false,
        hasSession: true,
        canLoadSession: false,
        pendingPermission: false,
        cancelling: false,
        updatedAt: 100,
        revision: 1,
      },
    ],
  }
  const hub = navigationHub()
  const h = harness(t, {
    activityHub: hub,
    initialState: state,
    onCloseContextMenus: () => { nativeClosed += 1 },
  })
  await new Promise(resolve => setImmediate(resolve))
  let overlay
  await act(async () => { overlay = create(createElement(hub.source.renderOverlay, hub.context)) })
  t.after(() => act(() => overlay.unmount()))
  let rowFocuses = 0
  const triggerIcon = {}
  const row = { isConnected: true, focus() { rowFocuses++ }, getClientRects: () => [{}],
    contains: (node: unknown) => node === triggerIcon,
    getBoundingClientRect: () => ({ left: 16, bottom: 240 }) }
  const menu = (id: string, x = 120, y = 260) => act(async () => {
    hub.source.onContextMenu(`child-${id}`, { ...hub.context, rowElement: row, event: { clientX: x, clientY: y } })
  })
  assert.deepEqual(hub.rows().map(item => item.id), ['child-c-live', 'child-stage'])
  await menu('c-sleep')
  await menu('c-ended')
  assert.equal(nativeClosed, 0)
  await menu('c-live')
  assert.equal(nativeClosed, 1)

  const ctxMenu = overlay.root.findByProps({ 'data-primitive': 'Menu', 'data-contextual': 'true' })
  assert.equal(ctxMenu.props['data-open'], true)
  assert.equal(ctxMenu.props['data-anchor-x'], '120')
  assert.equal(ctxMenu.props['data-anchor-y'], '260')
  const { isExternalTrigger } = overlay.root.findByType(primitives.Menu as ComponentType).props
  assert.equal(isExternalTrigger(triggerIcon), true)
  assert.equal(isExternalTrigger({}), false)

  assert.ok(ctxMenu.findByProps({ 'data-menu-label': '/repo/a' }))
  assert.ok(ctxMenu.findByProps({ 'data-menu-item': 'rename' }))
  assert.ok(ctxMenu.findByProps({ 'data-menu-item': 'newSame' }))
  assert.ok(ctxMenu.findByProps({ 'data-menu-item': 'disconnect' }))
  assert.ok(ctxMenu.findByProps({ 'data-menu-item': 'delete' }))
  assert.equal(ctxMenu.findAllByProps({ 'data-menu-item': 'wake' }).length, 0)

  // 2. Repeated right-click within 4px on the same row toggles the menu closed (native DSH behavior).
  await menu('c-live', 122, 261)
  assert.equal(overlay.root.findAllByProps({ 'data-primitive': 'Menu', 'data-contextual': 'true' }).length, 0)

  // 3. Keyboard Shift+F10 on the live row opens contextual Menu at row bottom-left with disconnect (no wake).
  await menu('c-live', 0, 0)
  const liveMenu = overlay.root.findByProps({ 'data-primitive': 'Menu', 'data-contextual': 'true' })
  assert.equal(liveMenu.props['data-anchor-x'], '16')
  assert.equal(liveMenu.props['data-anchor-y'], '240')
  assert.ok(liveMenu.findByProps({ 'data-menu-item': 'disconnect' }))
  assert.equal(liveMenu.findAllByProps({ 'data-menu-item': 'wake' }).length, 0)

  // Process control is bound to this child even if the conversation later acquires another one.
  await act(async () => {
    liveMenu.findByProps({ 'data-menu-item': 'disconnect' }).props.onClick()
  })
  assert.deepEqual(h.actionCalls.at(-1), { action: 'stop_process', id: 'child-c-live' })
  assert.equal(h.selectedPanels.length, 0)

  // 4. A preload has no session to rename or delete.
  await menu('stage')
  const stageMenu = overlay.root.findByProps({ 'data-primitive': 'Menu', 'data-contextual': 'true' })
  assert.ok(stageMenu.findByProps({ 'data-menu-label': '/repo/b' }))
  assert.deepEqual(stageMenu.findAllByType('button').map(button => button.props['data-menu-item']), ['disconnect'])

  // Outside contextmenu event on document dismisses the open menu.
  await act(async () => {
    h.doc.dispatchEvent(new Event('contextmenu'))
  })
  assert.equal(overlay.root.findAllByProps({ 'data-primitive': 'Menu', 'data-contextual': 'true' }).length, 0)

  // 5. Stopping a preload does not create or select a conversation.
  await menu('stage')
  await act(async () => {
    overlay.root.findByProps({ 'data-menu-item': 'disconnect' }).props.onClick()
  })
  assert.deepEqual(h.actionCalls.at(-1), { action: 'stop_process', id: 'child-stage' })
  assert.equal(h.selectedPanels.length, 0)

  // 6. Rename opens Modal, rejects blank title, cancels on Escape, and commits valid title via Enter.
  await menu('c-live')
  const beforeRename = rowFocuses
  await act(async () => {
    overlay.root.findByProps({ 'data-menu-item': 'rename' }).props.onClick()
  })
  const renameModal = () => overlay.root.findByProps({ 'data-primitive': 'Modal', 'aria-label': 'Rename' })
  const renameInput = renameModal().findByType(primitives.Input as ComponentType).props
  assert.equal(rowFocuses, beforeRename + 1)
  assert.equal(renameInput['data-modal-autofocus'], '')
  assert.equal(renameInput.autoFocus, undefined)
  assert.equal(renameInput.value, 'Live session')

  // Blank input disables Save and Enter does not send rename.
  const actionCountBeforeBlank = h.actionCalls.length
  await act(async () => {
    renameModal().findByProps({ 'data-primitive': 'Input' }).props.onChange({ target: { value: '   ' } })
  })
  const saveBtn = renameModal().findAllByProps({ 'data-primitive': 'Button' }).at(-1)!
  assert.equal(saveBtn.props.disabled, true)
  await act(async () => {
    renameModal().findByProps({ 'data-primitive': 'Input' }).props.onKeyDown({
      key: 'Enter',
      nativeEvent: { isComposing: false },
      preventDefault() {},
    })
  })
  assert.equal(h.actionCalls.length, actionCountBeforeBlank)

  await act(async () => {
    renameModal().findByProps({ 'data-primitive': 'Input' }).props.onKeyDown({ key: 'Escape', preventDefault() {} })
  })
  assert.equal(overlay.root.findAllByProps({ 'data-primitive': 'Modal' }).length, 0)
  await menu('c-live')
  await act(async () => {
    overlay.root.findByProps({ 'data-menu-item': 'rename' }).props.onClick()
  })
  await act(async () => {
    renameModal().findByProps({ 'data-primitive': 'Input' }).props.onChange({ target: { value: 'Renamed from hub' } })
  })
  await act(async () => {
    renameModal().findByProps({ 'data-primitive': 'Input' }).props.onKeyDown({
      key: 'Enter',
      nativeEvent: { isComposing: false },
      preventDefault() {},
    })
  })
  assert.deepEqual(h.actionCalls.at(-1), { action: 'rename', id: 'c-live', title: 'Renamed from hub' })

  // 7. New session with same config opens ACP panel on Hero with that row's profile and cwd.
  await menu('c-live')
  await act(async () => {
    overlay.root.findByProps({ 'data-menu-item': 'newSame' }).props.onClick()
  })
  assert.equal(h.selectedPanels.at(-1), 'acp-sessions')

  // 8. Delete opens confirmation Modal; Cancel leaves conversation intact, Confirm deletes target id.
  await menu('c-live')
  await act(async () => {
    overlay.root.findByProps({ 'data-menu-item': 'delete' }).props.onClick()
  })
  const deleteModal = () => overlay.root.findByProps({ 'data-primitive': 'Modal', 'aria-label': 'Delete session' })
  const countBeforeCancel = h.actionCalls.length
  await act(async () => {
    deleteModal().findAllByProps({ 'data-primitive': 'Button' })[0]!.props.onClick()
  })
  assert.equal(h.actionCalls.length, countBeforeCancel)
  assert.equal(overlay.root.findAllByProps({ 'data-primitive': 'Modal' }).length, 0)

  await menu('c-live')
  await act(async () => {
    overlay.root.findByProps({ 'data-menu-item': 'delete' }).props.onClick()
  })
  await act(async () => {
    deleteModal().findAllByProps({ 'data-primitive': 'Button' })[1]!.props.onClick()
  })
  assert.deepEqual(h.actionCalls.at(-1), { action: 'delete', id: 'c-live' })

  // Neither an old menu nor a delayed click can stop its replacement, even with the same conversation.
  await menu('c-live', 50, 120)
  const delayedClick = overlay.root.findByProps({ 'data-menu-item': 'disconnect' }).props.onClick
  const beforeReplacement = h.actionCalls.length
  await act(async () => { h.emitSse('state', { ...state, revision: 3,
    processes: [{ ...state.processes[0], id: 'child-replacement' }] }) })
  assert.equal(overlay.root.findAllByProps({ 'data-primitive': 'Menu' }).length, 0)
  await act(async () => delayedClick())
  assert.equal(h.actionCalls.length, beforeReplacement)
  assert.equal(hub.source.keepMounted.getSnapshot(), false)

  // A takeover received between menu selection and confirmation makes all ACP mutations unavailable.
  await menu('replacement')
  await act(async () => overlay.root.findByProps({ 'data-menu-item': 'delete' }).props.onClick())
  const delayedDelete = deleteModal().findAllByProps({ 'data-primitive': 'Button' })[1]!.props.onClick
  for (const [revision, phase] of [[4, 'pending'], [5, 'complete']] as const) {
    await act(async () => { h.emitSse('state', { ...state, revision,
      processes: [{ ...state.processes[0], id: 'child-replacement', status: 'stopping' }],
      conversations: [{ ...state.conversations[0], revision, takeover: { phase } }] }) })
    assert.equal(overlay.root.findAllByProps({ 'data-primitive': 'Modal' }).length, 0)
    await act(async () => delayedDelete())
    assert.equal(h.actionCalls.length, beforeReplacement)
    await menu('replacement')
    const lockedMenu = overlay.root.findByProps({ 'data-primitive': 'Menu', 'data-contextual': 'true' })
    assert.equal(lockedMenu.findAllByType('button').length, 0)
    await act(async () => { h.doc.dispatchEvent(new Event('contextmenu')) })
  }
  assert.equal(getEventListeners(h.doc, 'contextmenu').length, 0)
})

interface FakeRect {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}

interface FakeDomNode {
  readonly tagName: string
  readonly attrs: Map<string, string>
  readonly children: FakeDomNode[]
  readonly styleProps: Map<string, string>
  readonly style: {
    left: string
    getPropertyValue(name: string): string
    setProperty(name: string, value: string): void
    removeProperty(name: string): void
  }
  parentElement: FakeDomNode | null
  ownerDocument: FakeDomDocument
  rect: FakeRect
  rectCalls: number
  readonly isConnected: boolean
  readonly nextElementSibling: FakeDomNode | null
  hasAttribute(name: string): boolean
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  appendChild(child: FakeDomNode): FakeDomNode
  insertBefore(child: FakeDomNode, ref: FakeDomNode | null): FakeDomNode
  remove(): void
  contains(node: unknown): boolean
  closest(selector: string): FakeDomNode | null
  querySelector(selector: string): FakeDomNode | null
  querySelectorAll(selector: string): FakeDomNode[]
  getBoundingClientRect(): FakeRect
}

interface FakeDomDocument {
  readonly documentElement: FakeDomNode
  readonly defaultView: {
    addEventListener(type: string, fn: () => void): void
    removeEventListener(type: string, fn: () => void): void
    requestAnimationFrame(fn: () => void): number
    cancelAnimationFrame(id: number): void
    readonly resizeListeners: Set<() => void>
  }
  createElement(tag: string): FakeDomNode
}

function createFakeCollapsedDom() {
  const resizeListeners = new Set<() => void>()
  let doc!: FakeDomDocument

  const matchesSingleSelector = (el: FakeDomNode, raw: string): boolean => {
    const sel = raw.trim()
    if (sel === '') return false
    if (sel.startsWith(':scope > ')) return matchesSingleSelector(el, sel.slice(':scope > '.length))
    if (sel.startsWith('.')) {
      const classes = (el.attrs.get('class') ?? '').split(/\s+/)
      return classes.includes(sel.slice(1))
    }
    const attrPrefix = /^\[([a-zA-Z0-9_-]+)\^="([^"]+)"\]$/.exec(sel)
    if (attrPrefix !== null) {
      const val = el.attrs.get(attrPrefix[1]!)
      return val !== undefined && val.startsWith(attrPrefix[2]!)
    }
    const tagAttr = /^([a-zA-Z0-9_-]+)\[([a-zA-Z0-9_-]+)\]$/.exec(sel)
    if (tagAttr !== null) {
      return el.tagName.toLowerCase() === tagAttr[1]!.toLowerCase() && el.attrs.has(tagAttr[2]!)
    }
    const attrOnly = /^\[([a-zA-Z0-9_-]+)\]$/.exec(sel)
    if (attrOnly !== null) {
      return el.attrs.has(attrOnly[1]!)
    }
    return el.tagName.toLowerCase() === sel.toLowerCase()
  }

  const matchesSelector = (el: FakeDomNode, selector: string): boolean =>
    selector.split(',').some(part => matchesSingleSelector(el, part))

  const makeNode = (tagName: string, attrs: Record<string, string> = {}, rect?: Partial<FakeRect>): FakeDomNode => {
    const attrMap = new Map<string, string>(Object.entries(attrs))
    const styleProps = new Map<string, string>()
    const children: FakeDomNode[] = []
    const nodeRect: FakeRect = {
      left: rect?.left ?? 0,
      right: rect?.right ?? (rect?.left ?? 0) + (rect?.width ?? 0),
      top: rect?.top ?? 0,
      bottom: rect?.bottom ?? (rect?.top ?? 0) + (rect?.height ?? 0),
      width: rect?.width ?? 0,
      height: rect?.height ?? 0,
    }
    const node: FakeDomNode = {
      tagName,
      attrs: attrMap,
      children,
      styleProps,
      style: {
        left: '',
        getPropertyValue: (name: string) => styleProps.get(name) ?? '',
        setProperty: (name: string, value: string) => { styleProps.set(name, value) },
        removeProperty: (name: string) => { styleProps.delete(name) },
      },
      parentElement: null,
      get ownerDocument() { return doc },
      set ownerDocument(_v: FakeDomDocument) {},
      rect: nodeRect,
      rectCalls: 0,
      get isConnected() {
        let cur: FakeDomNode | null = node
        while (cur !== null) {
          if (cur === doc.documentElement) return true
          cur = cur.parentElement
        }
        return false
      },
      get nextElementSibling() {
        const parent = node.parentElement
        if (parent === null) return null
        const idx = parent.children.indexOf(node)
        return idx >= 0 && idx + 1 < parent.children.length ? parent.children[idx + 1]! : null
      },
      hasAttribute: (name: string) => attrMap.has(name),
      setAttribute: (name: string, value: string) => { attrMap.set(name, value) },
      removeAttribute: (name: string) => { attrMap.delete(name) },
      appendChild(child: FakeDomNode) {
        if (child.parentElement !== null) child.remove()
        child.parentElement = node
        children.push(child)
        return child
      },
      insertBefore(child: FakeDomNode, ref: FakeDomNode | null) {
        if (ref === child) return child
        if (child.parentElement !== null) child.remove()
        child.parentElement = node
        if (ref === null) {
          children.push(child)
          return child
        }
        const idx = children.indexOf(ref)
        if (idx < 0) children.push(child)
        else children.splice(idx, 0, child)
        return child
      },
      remove() {
        const parent = node.parentElement
        if (parent === null) return
        const idx = parent.children.indexOf(node)
        if (idx >= 0) parent.children.splice(idx, 1)
        node.parentElement = null
      },
      contains(target: unknown) {
        if (target === node) return true
        for (const child of children) {
          if (child.contains(target)) return true
        }
        return false
      },
      closest(selector: string) {
        let cur: FakeDomNode | null = node
        while (cur !== null) {
          if (matchesSelector(cur, selector)) return cur
          cur = cur.parentElement
        }
        return null
      },
      querySelector(selector: string) {
        const parts = selector.split(',').map(p => p.trim())
        if (parts.every(p => p.startsWith(':scope > '))) {
          for (const child of children) {
            if (matchesSelector(child, selector)) return child
          }
          return null
        }
        const stack = [...children]
        while (stack.length > 0) {
          const cur = stack.shift()!
          if (matchesSelector(cur, selector)) return cur
          stack.unshift(...cur.children)
        }
        return null
      },
      querySelectorAll(selector: string) {
        const found: FakeDomNode[] = []
        const walk = (parent: FakeDomNode) => {
          for (const child of parent.children) {
            if (matchesSelector(child, selector)) found.push(child)
            walk(child)
          }
        }
        walk(node)
        return found
      },
      getBoundingClientRect() {
        node.rectCalls += 1
        return { ...node.rect }
      },
    }
    return node
  }

  const rootEl = makeNode('html', {}, { left: 0, top: 0, width: 1200, height: 800 })
  doc = {
    documentElement: rootEl,
    defaultView: {
      resizeListeners,
      addEventListener(type: string, fn: () => void) {
        if (type === 'resize') resizeListeners.add(fn)
      },
      removeEventListener(type: string, fn: () => void) {
        if (type === 'resize') resizeListeners.delete(fn)
      },
      requestAnimationFrame(fn: () => void) {
        fn()
        return 1
      },
      cancelAnimationFrame() {},
    },
    createElement(tag: string) {
      return makeNode(tag)
    },
  }

  const frame = makeNode('div', { 'data-sidebar-collapsed': 'true' }, { left: 0, top: 0, width: 1200, height: 800 })
  const overlayLayer = makeNode('div', { 'data-shell-overlay': '' })
  const marker = makeNode('span', { 'data-dsh-acp-collapsed-new-host': '' })
  overlayLayer.appendChild(marker)
  frame.appendChild(overlayLayer)
  rootEl.appendChild(frame)

  return { doc, rootEl, frame, overlayLayer, marker, makeNode }
}

function installFakeObservers(t: TestContext) {
  const prevMut = globals.MutationObserver
  const prevResize = globals.ResizeObserver
  const mutationObservers: Array<{
    target: unknown
    callback: (records: unknown[]) => void
    disconnected: boolean
  }> = []
  const resizeObservers: Array<{
    targets: Set<unknown>
    callback: () => void
    disconnected: boolean
  }> = []

  globals.MutationObserver = class {
    readonly callback: (records: unknown[]) => void
    entry: { target: unknown; callback: (records: unknown[]) => void; disconnected: boolean }
    constructor(callback: (records: unknown[]) => void) {
      this.callback = callback
      this.entry = { target: null, callback, disconnected: false }
      mutationObservers.push(this.entry)
    }
    observe(target: unknown) {
      this.entry.target = target
    }
    disconnect() {
      this.entry.disconnected = true
    }
  }
  globals.ResizeObserver = class {
    readonly entry: { targets: Set<unknown>; callback: () => void; disconnected: boolean }
    constructor(callback: () => void) {
      this.entry = { targets: new Set(), callback, disconnected: false }
      resizeObservers.push(this.entry)
    }
    observe(target: unknown) {
      this.entry.targets.add(target)
    }
    unobserve(target: unknown) {
      this.entry.targets.delete(target)
    }
    disconnect() {
      this.entry.disconnected = true
    }
  }

  t.after(() => {
    globals.MutationObserver = prevMut
    globals.ResizeObserver = prevResize
  })

  return {
    mutationObservers,
    resizeObservers,
    notifyMutation(target: unknown, records: unknown[]) {
      for (const obs of mutationObservers) {
        if (!obs.disconnected && obs.target === target) obs.callback(records)
      }
    },
    notifyResize() {
      for (const obs of resizeObservers) {
        if (!obs.disconnected) obs.callback()
      }
    },
  }
}

test('AcpCollapsedNewButton mounts in header-seat before status pill, updates clearance, opens Hero, and cleans up', async t => {
  const obs = installFakeObservers(t)
  const dom = createFakeCollapsedDom()
  const leadingSeat = dom.makeNode('div', { 'data-shell-leading': '' }, { left: 88, top: 11, width: 100, height: 28 })
  const nativeSlot = dom.makeNode('div', { 'data-slot': 'shell.leading' })
  const statusMount = dom.makeNode('span', { 'data-dsh-collapsed-sidebar-status-mount': '' })
  leadingSeat.appendChild(nativeSlot)
  leadingSeat.appendChild(statusMount)
  dom.frame.appendChild(leadingSeat)

  const convSummary = {
    id: 'conv-1',
    title: 'Active ACP task',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    status: 'idle' as const,
    live: true,
    pendingPermission: false,
    cancelling: false,
    updatedAt: Date.now(),
    revision: 2,
  }
  const h = harness(t, {
    initialStorage: { 'dsh-acp-agents.session.active': 'conv-1' },
    initialState: {
      revision: 2,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [convSummary],
    },
    conversations: {
      'conv-1': {
        ...convSummary,
        createdAt: convSummary.updatedAt,
        entries: [],
        configOptions: [],
      },
    },
  })

  const overlay = h.mount('shell.overlay', {}, {
    createNodeMock: element =>
      element.props['data-dsh-acp-collapsed-new-host'] !== undefined ? dom.marker : undefined,
  })
  await overlay.render()

  // Mounted before sibling collapsed-sidebar-status pill and reserves leading clearance (88 + 100 + 8 = 196px).
  assert.equal(leadingSeat.children.length, 3)
  assert.equal(leadingSeat.children[1]?.hasAttribute('data-dsh-acp-collapsed-new-mount'), true)
  assert.equal(leadingSeat.children[2], statusMount)
  assert.equal(dom.frame.style.getPropertyValue('--dsh-frame-leading-clearance'), '196px')

  // Button renders native NewChat icon (16px) + bottom-right AgentPreset icon (10px) and bottom tooltip.
  const btn = overlay.tree.root.findByProps({ 'data-acp-collapsed-new': '' })
  assert.equal(btn.props['data-layout'], 'header-seat')
  assert.equal(btn.props['aria-label'], 'New ACP session')
  const newChatIcon = btn.findByType(primitives.IconNewChatOutlineRegular as ComponentType)
  const agentBadgeIcon = btn.findByType(primitives.IconAgentPresetOutlineRegular as ComponentType)
  assert.equal(newChatIcon.props.size, 16)
  assert.equal(agentBadgeIcon.props.size, 10)
  const tooltip = overlay.tree.root.findByProps({ 'data-primitive': 'Tooltip' })
  assert.equal(tooltip.props['data-tooltip-label'], 'New ACP session')

  // Clicking clears the active ACP session back to Hero (without posting create) and opens the ACP main panel.
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), 'conv-1')
  const actionsBeforeClick = h.actionCalls.length
  await act(async () => {
    btn.props.onClick()
  })
  assert.equal(h.storage.getItem('dsh-acp-agents.session.active'), null)
  assert.equal(h.selectedPanels.at(-1), 'acp-sessions')
  assert.equal(h.actionCalls.length, actionsBeforeClick)

  // Fullscreen change on documentElement recomputes clearance (12 + 100 + 8 = 120px).
  leadingSeat.rect = { left: 12, right: 112, top: 11, bottom: 39, width: 100, height: 28 }
  dom.rootEl.setAttribute('data-fullscreen', '')
  await act(async () => {
    obs.notifyMutation(dom.rootEl, [{ type: 'attributes', target: dom.rootEl }])
  })
  assert.equal(dom.frame.style.getPropertyValue('--dsh-frame-leading-clearance'), '120px')

  // Streaming chat mutations inside conversation/ACP body are ignored without redundant layout reads.
  const rectReadsBeforeNoise = leadingSeat.rectCalls
  const chatNode = dom.makeNode('div', { 'data-conversation-session': '' })
  const acpBody = dom.makeNode('div', { class: 'acp-body' })
  const chunk = dom.makeNode('span')
  acpBody.appendChild(chunk)
  await act(async () => {
    obs.notifyMutation(dom.frame, [
      { type: 'childList', target: chatNode, addedNodes: [dom.makeNode('p')] },
      { type: 'childList', target: acpBody, addedNodes: [chunk] },
    ])
  })
  assert.equal(leadingSeat.rectCalls, rectReadsBeforeNoise)

  // Making leadingSeat inert (open narrow drawer) unmounts the button and recomputes remaining clearance for status pill.
  leadingSeat.setAttribute('inert', 'inert')
  leadingSeat.rect = { left: 12, right: 80, top: 11, bottom: 39, width: 68, height: 28 }
  await act(async () => {
    obs.notifyMutation(dom.frame, [{ type: 'attributes', target: leadingSeat }])
  })
  assert.equal(overlay.tree.root.findAllByProps({ 'data-acp-collapsed-new': '' }).length, 0)
  assert.equal(leadingSeat.querySelector('[data-dsh-acp-collapsed-new-mount]'), null)
  assert.equal(dom.frame.style.getPropertyValue('--dsh-frame-leading-clearance'), '88px')

  // Removing inert re-mounts; then expanding sidebar (with no sibling status pill) removes the inline CSS var completely.
  leadingSeat.removeAttribute('inert')
  statusMount.remove()
  leadingSeat.rect = { left: 88, right: 188, top: 11, bottom: 39, width: 100, height: 28 }
  await act(async () => {
    obs.notifyMutation(dom.frame, [{ type: 'attributes', target: leadingSeat }])
  })
  assert.equal(overlay.tree.root.findAllByProps({ 'data-acp-collapsed-new': '' }).length, 1)

  dom.frame.removeAttribute('data-sidebar-collapsed')
  await act(async () => {
    obs.notifyMutation(dom.frame, [{ type: 'attributes', target: dom.frame }])
  })
  assert.equal(overlay.tree.root.findAllByProps({ 'data-acp-collapsed-new': '' }).length, 0)
  assert.equal(dom.frame.style.getPropertyValue('--dsh-frame-leading-clearance'), '')
})

test('AcpCollapsedNewButton adapts to Windows caption and Web 56px rail and hides when sessions are disabled', async t => {
  const obs = installFakeObservers(t)

  // 1. Windows custom titlebar mode with sibling status widget coexistence and cleanup.
  const winDom = createFakeCollapsedDom()
  winDom.rootEl.setAttribute('data-windows-titlebar', '')
  const nativeToggle = winDom.makeNode('button', { 'data-sidebar-toggle': '' }, { left: 12, top: 5, width: 28, height: 28 })
  const nativeNew = winDom.makeNode('button', { 'aria-keyshortcuts': 'Control+N' }, { left: 48, top: 5, width: 28, height: 28 })
  const winStatus = winDom.makeNode('span', { 'data-dsh-collapsed-sidebar-status-windows': '' }, { left: 84, top: 5, width: 44, height: 28 })
  winDom.frame.appendChild(nativeToggle)
  winDom.frame.appendChild(nativeNew)
  winDom.frame.appendChild(winStatus)
  const origCreateEl = winDom.doc.createElement.bind(winDom.doc)
  winDom.doc.createElement = (tag: string) => {
    const el = origCreateEl(tag)
    el.rect = { left: 136, right: 164, top: 5, bottom: 33, width: 28, height: 28 }
    return el
  }

  const hWin = harness(t)
  const winOverlay = hWin.mount('shell.overlay', {}, {
    createNodeMock: element =>
      element.props['data-dsh-acp-collapsed-new-host'] !== undefined ? winDom.marker : undefined,
  })
  await winOverlay.render()

  const winMount = winDom.frame.querySelector('[data-dsh-acp-collapsed-new-windows]')
  assert.ok(winMount)
  // Positioned right after winStatus (right=128 -> left=136) and sets --dsh-windows-menu-start (164 + 8 = 172px).
  assert.equal(winMount.style.left, '136px')
  assert.equal(winDom.rootEl.style.getPropertyValue('--dsh-windows-menu-start'), '172px')
  assert.equal(winOverlay.tree.root.findByProps({ 'data-acp-collapsed-new': '' }).props['data-layout'], 'windows-caption')

  // Expanding sidebar cleans up mount and recomputes --dsh-windows-menu-start for remaining winStatus (128 + 8 = 136px).
  winDom.frame.removeAttribute('data-sidebar-collapsed')
  await act(async () => {
    obs.notifyMutation(winDom.frame, [{ type: 'attributes', target: winDom.frame }])
  })
  assert.equal(winDom.frame.querySelector('[data-dsh-acp-collapsed-new-windows]'), null)
  assert.equal(winDom.rootEl.style.getPropertyValue('--dsh-windows-menu-start'), '136px')

  // 2. Web 56px rail mode: waits for [data-sidebar-scrollport] fade to settle, inserts before status rail, uses 18/11 icon sizes.
  const railDom = createFakeCollapsedDom()
  const sidebarRoot = railDom.makeNode('div')
  const logoRow = railDom.makeNode('div')
  const railToggle = railDom.makeNode('button', { 'data-sidebar-toggle': '' })
  logoRow.appendChild(railToggle)
  const newSessionRow = railDom.makeNode('div')
  newSessionRow.appendChild(railDom.makeNode('button'))
  const statusRail = railDom.makeNode('div', { 'data-dsh-collapsed-sidebar-status-rail': '' })
  const scrollRegion = railDom.makeNode('div')
  const scrollPort = railDom.makeNode('div', { 'data-sidebar-scrollport': '' })
  const panelNav = railDom.makeNode('nav')
  scrollPort.appendChild(panelNav)
  scrollRegion.appendChild(scrollPort)
  sidebarRoot.appendChild(logoRow)
  sidebarRoot.appendChild(newSessionRow)
  sidebarRoot.appendChild(statusRail)
  sidebarRoot.appendChild(scrollRegion)
  railDom.frame.appendChild(sidebarRoot)

  const hRail = harness(t)
  const railOverlay = hRail.mount('shell.overlay', {}, {
    createNodeMock: element =>
      element.props['data-dsh-acp-collapsed-new-host'] !== undefined ? railDom.marker : undefined,
  })
  await railOverlay.render()
  // While [data-sidebar-scrollport] is still mounted during the 150ms fade, rail button does not mount.
  assert.equal(railOverlay.tree.root.findAllByProps({ 'data-acp-collapsed-new': '' }).length, 0)

  // Once wide scrollport attribute clears after the 150ms fade, rail button mounts before statusRail with 18px base + 11px badge icon.
  scrollPort.removeAttribute('data-sidebar-scrollport')
  await act(async () => {
    obs.notifyMutation(railDom.frame, [{ type: 'attributes', attributeName: 'data-sidebar-scrollport', target: scrollPort }])
  })
  const railBtn = railOverlay.tree.root.findByProps({ 'data-acp-collapsed-new': '' })
  assert.equal(railBtn.props['data-layout'], 'rail')
  assert.equal(railBtn.findByType(primitives.IconNewChatOutlineRegular as ComponentType).props.size, 18)
  assert.equal(railBtn.findByType(primitives.IconAgentPresetOutlineRegular as ComponentType).props.size, 11)
  const railMount = sidebarRoot.querySelector('[data-dsh-acp-collapsed-new-rail]')
  assert.ok(railMount)
  assert.equal(railMount.nextElementSibling, statusRail)

  // 3. Disabled sessions (HTTP 404 -> snapshot.unavailable === true) unmounts the button and clears CSS vars.
  const disabledDom = createFakeCollapsedDom()
  const disabledSeat = disabledDom.makeNode('div', { 'data-shell-leading': '' }, { left: 88, top: 11, width: 100, height: 28 })
  disabledSeat.appendChild(disabledDom.makeNode('div', { 'data-slot': 'shell.leading' }))
  disabledDom.frame.appendChild(disabledSeat)

  const hDisabled = harness(t, { stateStatus: 404 })
  const disabledOverlay = hDisabled.mount('shell.overlay', {}, {
    createNodeMock: element =>
      element.props['data-dsh-acp-collapsed-new-host'] !== undefined ? disabledDom.marker : undefined,
  })
  await disabledOverlay.render()
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 20))
  })
  assert.equal(disabledOverlay.tree.root.findAllByProps({ 'data-acp-collapsed-new': '' }).length, 0)
  assert.equal(disabledSeat.querySelector('[data-dsh-acp-collapsed-new-mount]'), null)
  assert.equal(disabledDom.frame.style.getPropertyValue('--dsh-frame-leading-clearance'), '')
})

test('AcpTranscript renders kind:wake turns with WakeTurnHeader (never UserMessageBubble) and preserves process and usage panels', async t => {
  const conv: AcpConversationView = {
    id: 'conv-wake-ui',
    title: 'Background Watch',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    acpSessionId: 'acp-wake-ui-1',
    createdAt: 1_000,
    updatedAt: 20_000,
    revision: 2,
    status: 'idle',
    live: true,
    canLoadSession: true,
    pendingPermission: false,
    cancelling: false,
    configOptions: [],
    entries: [
      { id: 'u1', at: 1_000, kind: 'user', text: 'Watch CI builds', endedAt: 3_000 },
      { id: 'a1', at: 2_500, kind: 'assistant', text: 'Watching now.', streaming: false },
      {
        id: 'w1',
        at: 10_000,
        kind: 'wake',
        source: 'companion:monitor',
        trigger: 'cron/nightly',
        summary: 'Nightly build finished',
        endedAt: 16_000,
        turnUsage: { used: 520, size: 10_000 },
      },
      { id: 'th1', at: 10_500, kind: 'thought', text: 'Checking test report', streaming: false },
      { id: 't1', at: 11_000, kind: 'tool', toolCallId: 'tc-w1', title: 'Read log', toolKind: 'read', status: 'completed' },
      { id: 'a2', at: 15_500, kind: 'assistant', text: 'All tests passed overnight.', streaming: false },
    ],
  }

  const h = harness(t, {
    initialStorage: { 'dsh-acp-agents.session.active': conv.id },
    initialState: {
      revision: 1,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [{
        id: conv.id,
        title: conv.title,
        profileId: conv.profileId,
        profileLabel: conv.profileLabel,
        cwd: conv.cwd,
        acpSessionId: conv.acpSessionId,
        status: conv.status,
        live: conv.live,
        canLoadSession: conv.canLoadSession,
        pendingPermission: conv.pendingPermission,
        createdAt: conv.createdAt,
        updatedAt: conv.updatedAt,
      }],
    },
    conversations: { [conv.id]: conv },
  })

  const page = h.mount('main')
  await page.render()
  await act(async () => { await Promise.resolve() })

  // UserMessageBubble renders ONLY for the user turn — never for the wake turn.
  const userBubbles = page.tree.root.findAllByProps({ 'data-primitive': 'UserMessageBubble' })
  assert.equal(userBubbles.length, 1)
  assert.match(textContent(userBubbles[0]!), /Watch CI builds/)

  // Wake turn renders compact WakeTurnHeader with localized badge, trigger tag, summary, and clock.
  const wakeRows = page.tree.root.findAllByProps({ 'data-flow-part': 'wake' })
  assert.equal(wakeRows.length, 1)
  const wakeRow = wakeRows[0]!
  assert.equal(wakeRow.props.className, 'acp-wake-row')
  const wakeText = textContent(wakeRow)
  assert.match(wakeText, new RegExp(h.labels.autonomousWake!))
  assert.match(wakeText, /cron\/nightly/)
  assert.match(wakeText, /Nightly build finished/)
  assert.ok(wakeRow.findByProps({ className: 'acp-wake-time' }))

  // Wake turn reuses TurnProcessBar, closing assistant reply, and TurnUsagePanel.
  const bodyText = textContent(page.tree.root)
  assert.match(bodyText, /All tests passed overnight\./)
  assert.ok(page.tree.root.findAllByProps({ className: 'acp-turn-process' }).length >= 1)
  const usageRoots = page.tree.root.findAllByProps({ className: 'acp-usage-root' })
  assert.equal(usageRoots.length, 1)
  assert.match(textContent(usageRoots[0]!), /Usage 520/)
})

test('AcpQueueDock auto-flushes a queued follow-up when an autonomous wake turn settles (including sleeping resumable sessions)', async t => {
  const runningWake: AcpConversationView = {
    id: 'conv-wake-queue',
    title: 'Queued Wake',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    acpSessionId: 'acp-wake-q1',
    createdAt: 1_000,
    updatedAt: 5_000,
    revision: 2,
    status: 'running',
    live: false,
    canLoadSession: true,
    pendingPermission: false,
    cancelling: false,
    configOptions: [],
    entries: [
      { id: 'u1', at: 1_000, kind: 'user', text: 'Initial setup', endedAt: 2_000 },
      { id: 'a1', at: 1_800, kind: 'assistant', text: 'Done.', streaming: false },
      { id: 'w1', at: 4_000, kind: 'wake', source: 'companion:stream', summary: 'Background sync' },
    ],
  }

  const h = harness(t, {
    initialStorage: { 'dsh-acp-agents.session.active': runningWake.id },
    initialState: {
      revision: 1,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [{
        id: runningWake.id,
        title: runningWake.title,
        profileId: runningWake.profileId,
        profileLabel: runningWake.profileLabel,
        cwd: runningWake.cwd,
        acpSessionId: runningWake.acpSessionId,
        status: runningWake.status,
        live: runningWake.live,
        canLoadSession: runningWake.canLoadSession,
        pendingPermission: runningWake.pendingPermission,
        createdAt: runningWake.createdAt,
        updatedAt: runningWake.updatedAt,
      }],
    },
    conversations: { [runningWake.id]: runningWake },
  })

  const page = h.mount('main')
  await page.render()
  await act(async () => { await Promise.resolve() })

  const textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'Follow up after wake' } }) })
  const queueBtn = page.tree.root.findByProps({ className: 'acp-send acp-queue-send' })
  await act(async () => { queueBtn.props.onClick() })
  assert.equal(page.tree.root.findAllByProps({ className: 'acp-queue-dock' }).length, 1)
  assert.equal(h.actionCalls.some(c => c.action === 'prompt'), false)

  // Autonomous wake turn completes back to idle on a sleeping resumable conversation -> auto-flushes queued prompt.
  await act(async () => {
    h.emitSse('conversation', {
      revision: 3,
      conversation: {
        ...runningWake,
        revision: 3,
        status: 'idle',
        stopReason: 'end_turn',
        entries: [
          ...runningWake.entries.slice(0, 2),
          { id: 'w1', at: 4_000, kind: 'wake', source: 'companion:stream', summary: 'Background sync', endedAt: 6_000 },
          { id: 'a2', at: 5_800, kind: 'assistant', text: 'Synced.', streaming: false },
        ],
      },
    })
  })
  assert.equal(
    h.actionCalls.some(c => c.action === 'prompt' && c.id === runningWake.id && c.text === 'Follow up after wake'),
    true,
  )
  assert.equal(page.tree.root.findAllByProps({ className: 'acp-queue-dock' }).length, 0)
})

test('Client provides acpActiveSession via Cordis with synchronous mainRefs, Hero, conversation, and disposal transitions', async t => {
  MockEventSource.instances = []
  const prevDoc = globals.document
  const prevStorage = globals.localStorage
  const prevEventSource = globals.EventSource
  const storage = createStorageStub()
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    baseURI: 'https://host.invalid/harness/',
    head: { appendChild() {} },
    createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
  })
  globals.document = doc
  globals.localStorage = storage
  globals.EventSource = MockEventSource

  const conv1: AcpConversationView = {
    id: 'conv-active-1',
    title: 'Active Task',
    profileId: 'claude',
    profileLabel: 'Claude',
    cwd: '/repo/custom',
    acpSessionId: 'acp-123',
    createdAt: 1_000,
    updatedAt: 2_000,
    revision: 1,
    status: 'running',
    live: true,
    hasSession: true,
    canLoadSession: true,
    pendingPermission: false,
    cancelling: false,
    configOptions: [],
    entries: [{ id: 'u1', at: 1_000, kind: 'user', text: 'Run task' }],
  }
  const state: AcpStateView = {
    revision: 1,
    defaultCwd: '/repo',
    profiles: [
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude' },
    ],
    processes: [processOf(conv1)],
    conversations: [{
      id: conv1.id,
      title: conv1.title,
      profileId: conv1.profileId,
      profileLabel: conv1.profileLabel,
      cwd: conv1.cwd,
      acpSessionId: conv1.acpSessionId,
      status: conv1.status,
      live: conv1.live,
      hasSession: conv1.hasSession,
      canLoadSession: conv1.canLoadSession,
      pendingPermission: conv1.pendingPermission,
      cancelling: conv1.cancelling,
      revision: conv1.revision,
      updatedAt: conv1.updatedAt,
    }],
  }

  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = new URL(String(input), 'https://host.invalid/harness/')
    if (url.pathname.endsWith('/api/acp-agents/sessions/state')) return Response.json(state)
    if (url.pathname.endsWith('/api/acp-agents/sessions/conversation')) {
      return Response.json({ revision: conv1.revision, conversation: conv1 })
    }
    return Response.json({ ok: true })
  })

  const translationsByNs: Record<string, Record<string, Labels>> = {
    common: { en: COMMON_EN },
    conversation: { en: CONVERSATION_EN },
    chat: { en: CHAT_EN },
  }
  const slots: RegisteredSlot[] = []
  const slotRegistry = {
    inject(_name: string, install: () => () => void) { return install() },
    register(meta: Record<string, unknown>, component: ComponentType<Record<string, unknown>>) {
      const entry = { meta, component }
      slots.push(entry)
      return () => {
        const index = slots.indexOf(entry)
        if (index >= 0) slots.splice(index, 1)
      }
    },
  }

  const root = new Context()
  root.provide('locale', {
    getLocale: () => ({ active: 'en' }),
    register(ns: string, bundle: Record<string, Labels>) {
      translationsByNs[ns] = bundle
      return () => { delete translationsByNs[ns] }
    },
    bind(ns: string) {
      return createTranslator(translationsByNs[ns]?.en ?? {}, translationsByNs.common?.en ?? {})
    },
  })
  root.provide('slots', slotRegistry)
  root.provide('layout', { selectPanel() {} })

  let activeService: AcpActiveSessionService | undefined
  let serviceNotifications = 0
  let consumerDisposed = 0
  const snapshots: AcpActiveSessionSnapshot[] = []
  let unsubService: (() => void) | undefined

  root.plugin({
    name: 'client-companion-consumer',
    inject: [ACP_ACTIVE_SESSION_SERVICE],
    apply(ctx) {
      activeService = ctx.acpActiveSession
      unsubService = activeService.subscribe(() => {
        serviceNotifications += 1
        snapshots.push(activeService!.getSnapshot())
      })
      ctx.effect(() => () => {
        unsubService?.()
        unsubService = undefined
        activeService = undefined
        consumerDisposed += 1
      })
    },
  })

  const pluginFiber = root.plugin(plugin as Parameters<Context['plugin']>[0])
  await pluginFiber

  let mainTree: ReactTestRenderer | undefined
  t.after(async () => {
    await act(async () => {
      mainTree?.unmount()
    })
    await root.fiber.dispose()
    storage.clear()
    globals.document = prevDoc
    globals.localStorage = prevStorage
    globals.EventSource = prevEventSource
  })

  assert.ok(activeService !== undefined, 'companion plugin should receive acpActiveSession')
  const initialSnap = activeService.getSnapshot()
  assert.deepEqual(initialSnap, { panelActive: false, view: 'none' })
  // Referential stability when unchanged.
  assert.equal(activeService.getSnapshot(), initialSnap)

  const mainSlot = slots.find(entry => entry.meta.name === 'main')
  assert.ok(mainSlot)
  assert.ok(!slots.some(entry => entry.meta.name === 'sidebar.footer.action'))
  const tSession = createTranslator(translationsByNs.acpSessions!.en, COMMON_EN)
  const workspaces: readonly TestWorkspaceItem[] = [
    { workspaceId: 'ws-default', title: 'Default', path: '/repo' },
    { workspaceId: 'ws-custom', title: 'Custom App', path: '/repo/custom' },
  ]
  const useWorkspaces = <S,>(selector: (snap: { phase: 'ready'; items: readonly TestWorkspaceItem[] }) => S) =>
    selector({ phase: 'ready', items: workspaces })
  const renderFactorySlot = (name: string, props: Record<string, unknown>) =>
    name === 'workspace.picker'
      ? createElement('div', {
          'data-factory': 'workspace.picker',
          'data-open': Boolean(props.open),
          onPick: props.onPick,
          onClose: props.onClose,
        })
      : null

  // Mount AcpMainPage (`mainRefs` 0 -> 1) -> synchronous transition to Hero view.
  await act(async () => {
    mainTree = create(createElement(mainSlot.component, {
      t: tSession,
      useWorkspaces,
      renderFactorySlot,
    }))
  })
  await act(async () => { await Promise.resolve() })
  assert.deepEqual(activeService.getSnapshot(), {
    panelActive: true,
    view: 'hero',
    profileId: 'codex',
    cwd: '/repo',
    live: false,
  })
  assert.ok(snapshots.length >= 1)

  // Switch Hero profile to 'claude' and pick 'ws-custom' -> immediate snapshot updates.
  const profileBtn = mainTree!.root.findByProps({ 'aria-label': translationsByNs.acpSessions!.en.profile })
  await act(async () => { profileBtn.props.onClick() })
  const claudeItem = mainTree!.root.findByProps({ 'data-menu-item': 'claude' })
  await act(async () => { claudeItem.props.onClick() })
  assert.equal(activeService.getSnapshot().profileId, 'claude')

  const wsBtn = mainTree!.root.findByProps({ 'aria-label': CONVERSATION_EN['hero.chooseWorkspace'] })
  await act(async () => { wsBtn.props.onClick() })
  const picker = mainTree!.root.findByProps({ 'data-factory': 'workspace.picker' })
  await act(async () => { picker.props.onPick('ws-custom') })
  assert.equal(activeService.getSnapshot().cwd, '/repo/custom')

  // A late hub leaves the launcher and mounted page in place.
  const hub = navigationHub()
  const hasLauncher = () => slots.some(entry => entry.meta.name === 'sidebar.panellist')
  assert.equal(hasLauncher(), true)
  let release: () => void
  await act(async () => {
    release = root.provide('sidebarActivityHub', hub)
    await new Promise(resolve => setImmediate(resolve))
  })
  assert.equal(hasLauncher(), true)
  await hub.open(conv1.id)
  assert.deepEqual(activeService.getSnapshot(), {
    panelActive: true,
    view: 'conversation',
    conversationId: conv1.id,
    profileId: 'claude',
    cwd: '/repo/custom',
    acpSessionId: 'acp-123',
    status: 'running',
    live: true,
  })

  // Streaming entry deltas that keep snapshot fields identical must NOT emit redundant subscriber notifications.
  const sse = MockEventSource.instances.at(-1)
  assert.ok(sse !== undefined)
  const notificationsBeforeDelta = serviceNotifications
  const snapBeforeDelta = activeService.getSnapshot()
  await act(async () => {
    sse.emit('entries', {
      id: conv1.id,
      baseRevision: 1,
      revision: 2,
      entries: [{ id: 'a1', at: 1_500, kind: 'assistant', text: 'Streaming chunk…', streaming: true }],
    })
  })
  assert.equal(serviceNotifications, notificationsBeforeDelta)
  assert.equal(activeService.getSnapshot(), snapBeforeDelta)

  // Status transition running -> idle immediately notifies subscribers with updated snapshot.
  await act(async () => {
    sse.emit('conversation', {
      revision: 3,
      conversation: { ...conv1, revision: 3, status: 'idle', stopReason: 'end_turn' },
    })
  })
  assert.equal(serviceNotifications, notificationsBeforeDelta + 1)
  assert.equal(activeService.getSnapshot().status, 'idle')

  // Unmount AcpMainPage (`mainRefs` 1 -> 0) -> synchronous transition back to panelActive: false, view: 'none'.
  await act(async () => {
    mainTree!.unmount()
    mainTree = undefined
  })
  assert.deepEqual(activeService.getSnapshot(), { panelActive: false, view: 'none' })
  assert.equal(hub.rows().some(row => row.current), false)
  release!()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(hasLauncher(), true)
  assert.equal(slots.some(entry => entry.meta.name === 'sidebar.footer.action'), false)

  // Disposing the plugin fiber removes acpActiveSession cleanly.
  await pluginFiber.dispose()
  assert.equal(activeService, undefined)
  assert.equal(consumerDisposed, 1)
})

test('aligns busy composer steering with ui-conversation.busyEnter, Cmd/Ctrl+Enter complementary toggle, and safe capability gating', async t => {
  let failNextSteer = false
  const runningConv: AcpConversationView = {
    id: 'conv-steer',
    title: 'Steering test',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    status: 'running',
    live: true,
    hasSession: true,
    canLoadSession: true,
    canSteer: true,
    pendingPermission: false,
    cancelling: false,
    createdAt: 1_000,
    updatedAt: 2_000,
    revision: 1,
    configOptions: [],
    entries: [{ id: 'u1', at: 1_000, kind: 'user', text: 'Initial task' }],
  }
  const h = harness(t, {
    initialStorage: { 'dsh-acp-agents.session.active': 'conv-steer' },
    initialState: {
      revision: 1,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [runningConv],
    },
    conversations: { 'conv-steer': runningConv },
    conversationSettings: { busyEnter: 'queue' },
    onAction(body) {
      if (body.action === 'steer' && failNextSteer) {
        failNextSteer = false
        return Response.json({ ok: false, error: { code: 'session', message: 'cannot steer right now' } }, { status: 409 })
      }
      return Response.json({ ok: true })
    },
  })
  const page = h.mount('main')
  await page.render()
  await act(async () => { await Promise.resolve() })
  assert.equal(h.conversationSettingsListenerCount, 1)

  // Default busyEnter='queue': plain Enter queues, button is Queue message, Cmd/Ctrl+Enter steers.
  let textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'Queued via enter' } }) })
  const queueBtn = page.tree.root.findByProps({ className: 'acp-send acp-queue-send' })
  assert.equal(queueBtn.props['aria-label'], 'Queue message')
  await act(async () => {
    textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, repeat: false, nativeEvent: { isComposing: false }, preventDefault() {} })
  })
  assert.equal(h.actionCalls.length, 0)
  assert.equal(page.tree.root.findAllByProps({ className: 'acp-queue-dock' }).length, 1)

  // Cmd+Enter with non-empty draft triggers steer even when busyEnter='queue'.
  textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'Steer via cmd+enter' } }) })
  await act(async () => {
    textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: true, altKey: false, repeat: false, nativeEvent: { isComposing: false }, preventDefault() {} })
  })
  assert.deepEqual(h.actionCalls.at(-1), { action: 'steer', id: 'conv-steer', text: 'Steer via cmd+enter' })
  assert.equal(page.tree.root.findByType('textarea').props.value, '')

  // Live switch ui-conversation.busyEnter -> 'steer': button flips to Steer, Enter steers, Ctrl+Enter queues.
  await act(async () => { h.setConversationSettings({ busyEnter: 'steer' }) })
  textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'Steer via primary button' } }) })
  const steerBtn = page.tree.root.findByProps({ className: 'acp-send acp-steer-send' })
  assert.equal(steerBtn.props['aria-label'], 'Steer message')
  await act(async () => { steerBtn.props.onClick() })
  assert.deepEqual(h.actionCalls.at(-1), { action: 'steer', id: 'conv-steer', text: 'Steer via primary button' })

  // Failed steer preserves the draft and shows Toast.
  failNextSteer = true
  textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'Keep my draft' } }) })
  await act(async () => {
    textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, repeat: false, nativeEvent: { isComposing: false }, preventDefault() {} })
  })
  assert.equal(page.tree.root.findByType('textarea').props.value, 'Keep my draft')
  const toast = page.tree.root.findByProps({ 'data-primitive': 'Toast' })
  assert.match(textContent(toast), /cannot steer right now/)

  // Complementary Ctrl+Enter while busyEnter='steer' queues instead of steering.
  const callsBeforeCtrl = h.actionCalls.length
  textarea = page.tree.root.findByType('textarea')
  await act(async () => {
    textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, ctrlKey: true, metaKey: false, altKey: false, repeat: false, nativeEvent: { isComposing: false }, preventDefault() {} })
  })
  assert.equal(h.actionCalls.length, callsBeforeCtrl)
  assert.equal(page.tree.root.findByType('textarea').props.value, '')

  // When agent does NOT support steering (canSteer: false), even busyEnter='steer' and Cmd+Enter only queue.
  await act(async () => {
    h.emitSse('conversation', {
      revision: 2,
      conversation: { ...runningConv, revision: 2, canSteer: false },
    })
  })
  textarea = page.tree.root.findByType('textarea')
  await act(async () => { textarea.props.onChange({ target: { value: 'Must queue only' } }) })
  assert.equal(page.tree.root.findAllByProps({ className: 'acp-send acp-steer-send' }).length, 0)
  assert.equal(page.tree.root.findAllByProps({ className: 'acp-send acp-queue-send' }).length, 1)
  const callsBeforeUnsupported = h.actionCalls.length
  await act(async () => {
    textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: true, altKey: false, repeat: false, nativeEvent: { isComposing: false }, preventDefault() {} })
  })
  assert.equal(h.actionCalls.length, callsBeforeUnsupported)
})

test('AcpQueueDock steers individual queued items and empty-draft Cmd/Ctrl+Enter steers queued prompts in FIFO order', async t => {
  let failText: string | undefined
  const runningConv: AcpConversationView = {
    id: 'conv-q-steer',
    title: 'Queue steer',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    status: 'running',
    live: true,
    hasSession: true,
    canLoadSession: true,
    canSteer: true,
    pendingPermission: false,
    cancelling: false,
    createdAt: 1_000,
    updatedAt: 2_000,
    revision: 1,
    configOptions: [],
    entries: [{ id: 'u1', at: 1_000, kind: 'user', text: 'Long work' }],
  }
  const h = harness(t, {
    initialStorage: { 'dsh-acp-agents.session.active': 'conv-q-steer' },
    initialState: {
      revision: 1,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [runningConv],
    },
    conversations: { 'conv-q-steer': runningConv },
    onAction(body) {
      if (body.action === 'steer' && failText !== undefined && body.text === failText) {
        return Response.json({ ok: false, error: { code: 'session', message: 'steer rejected' } }, { status: 409 })
      }
      return Response.json({ ok: true })
    },
  })
  const page = h.mount('main')
  await page.render()
  await act(async () => { await Promise.resolve() })

  // Enqueue 3 messages while running.
  for (const text of ['First follow-up', 'Second follow-up', 'Third follow-up']) {
    const textarea = page.tree.root.findByType('textarea')
    await act(async () => { textarea.props.onChange({ target: { value: text } }) })
    await act(async () => {
      textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, repeat: false, nativeEvent: { isComposing: false }, preventDefault() {} })
    })
  }

  // Empty draft + queued prompts + canSteer -> native steerQueue placeholder is shown.
  const emptyTextarea = page.tree.root.findByType('textarea')
  assert.equal(emptyTextarea.props.placeholder, CONVERSATION_EN['placeholder.steerQueue'])

  // Queue rows expose the running Steer button (`queue.steer`).
  const steerButtons = page.tree.root.findByProps({ className: 'acp-queue-dock' })
    .findAllByProps({ 'aria-label': 'Steer' })
  assert.equal(steerButtons.length, 3)

  // Clicking Steer on the second queued item when it fails restores it in place and shows Toast.
  failText = 'Second follow-up'
  await act(async () => { steerButtons[1]!.props.onClick() })
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-queue-dock' })), /3 queued messages/)
  assert.match(textContent(page.tree.root.findByProps({ 'data-primitive': 'Toast' })), /steer rejected/)

  // Clicking Steer on the first item succeeds and removes only that item.
  failText = undefined
  const steerButtonsAfterFail = page.tree.root.findByProps({ className: 'acp-queue-dock' })
    .findAllByProps({ 'aria-label': 'Steer' })
  await act(async () => { steerButtonsAfterFail[0]!.props.onClick() })
  assert.deepEqual(h.actionCalls.at(-1), { action: 'steer', id: 'conv-q-steer', text: 'First follow-up' })
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-queue-dock' })), /2 queued messages/)

  // Empty-draft Cmd+Enter steers remaining items in FIFO order; if the last fails, earlier succeeds and failed stays.
  failText = 'Third follow-up'
  await act(async () => {
    page.tree.root.findByType('textarea').props.onKeyDown({
      key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: true, altKey: false, repeat: false,
      nativeEvent: { isComposing: false }, preventDefault() {},
    })
  })
  assert.deepEqual(
    h.actionCalls.slice(-2),
    [
      { action: 'steer', id: 'conv-q-steer', text: 'Second follow-up' },
      { action: 'steer', id: 'conv-q-steer', text: 'Third follow-up' },
    ],
  )
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-queue-dock' })), /1 queued messages/)
  assert.match(textContent(page.tree.root.findByProps({ className: 'acp-queue-dock' })), /Third follow-up/)

  // When a permission request becomes pending, steer buttons and steerQueue placeholder are disabled/hidden.
  await act(async () => {
    h.emitSse('conversation', {
      revision: 2,
      conversation: {
        ...runningConv,
        revision: 2,
        pendingPermission: true,
        entries: [
          ...runningConv.entries,
          {
            id: 'perm-1', at: 2_500, kind: 'permission', requestId: 'req-1', title: 'Approve',
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }], status: 'pending',
          },
        ],
      },
    })
  })
  assert.equal(
    page.tree.root.findByProps({ className: 'acp-queue-dock' }).findAllByProps({ 'aria-label': 'Steer' }).length,
    0,
  )
  assert.notEqual(page.tree.root.findByType('textarea').props.placeholder, CONVERSATION_EN['placeholder.steerQueue'])
})

test('AcpTranscript renders steered mid-turn user bubbles inline and keeps interleaved turns unfolded', async t => {
  const steeredConv: AcpConversationView = {
    id: 'conv-steered-view',
    title: 'Steered transcript',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    status: 'idle',
    live: true,
    hasSession: true,
    canLoadSession: true,
    canSteer: true,
    pendingPermission: false,
    cancelling: false,
    createdAt: 1_000,
    updatedAt: 15_000,
    revision: 4,
    configOptions: [],
    entries: [
      { id: 'u1', at: 1_000, kind: 'user', text: 'Inspect code', endedAt: 12_000, turnUsage: { used: 450 } },
      { id: 't1', at: 2_000, kind: 'tool', toolCallId: 'tc1', title: 'Read index.ts', toolKind: 'read', status: 'completed' },
      { id: 'u-steer', at: 5_000, kind: 'user', text: 'Skip formatting changes', steered: true },
      { id: 'a-final', at: 11_000, kind: 'assistant', text: 'Finished without reformatting.', streaming: false },
    ],
  }
  const h = harness(t, {
    initialStorage: { 'dsh-acp-agents.session.active': 'conv-steered-view' },
    initialState: {
      revision: 1,
      defaultCwd: '/repo',
      profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [steeredConv],
    },
    conversations: { 'conv-steered-view': steeredConv },
    chatSettings: { transcriptView: 'compact', collapseTiming: 'completion', foldedReplies: 'final' },
  })
  const page = h.mount('main')
  await page.render()
  await act(async () => { await Promise.resolve() })

  // Even in compact + immediate collapse mode, a turn with interleaved steering stays expanded and uncollapsible.
  const turnBar = page.tree.root.findByProps({ 'data-acp-turn-process': 'u1' })
  assert.equal(turnBar.props.disabled, true)
  assert.equal(turnBar.props['data-open'], true)

  const steeredRow = page.tree.root.findByProps({ 'data-acp-entry': 'u-steer' })
  assert.equal(steeredRow.props['data-acp-steered'], '')
  assert.match(textContent(steeredRow), /Skip formatting changes/)
  assert.match(textContent(page.tree.root), /Finished without reformatting\./)
})
