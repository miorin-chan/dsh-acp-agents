import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createTestContext, installDomEnvironment } from '@miorin/dsh-plugin-test-kit'
import { act, createElement as h, type ComponentType, type ReactNode } from 'react'
import { createMockSseStream, toUrl } from './sse-mock.mts'

const require = createRequire(import.meta.url)
const { build } = require('esbuild') as typeof import('esbuild')
const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..')

const dom = installDomEnvironment({ fromUrl: import.meta.url, html: '<body></body>', url: 'https://test.invalid/' })
const { window, document, localStorage } = dom
const { createRoot } = await import('react-dom/client')

function createDetailedPrimitivesStub(): Record<string, unknown> {
  const Button: ComponentType<Record<string, unknown>> = props => h(
    'button',
    {
      type: 'button',
      'data-primitive': 'Button',
      className: props.className,
      'data-acp-release-force': props['data-acp-release-force'],
      'data-acp-release-confirm': props['data-acp-release-confirm'],
      disabled: Boolean(props.disabled),
      title: props.title,
      'aria-label': props['aria-label'],
      'aria-expanded': props['aria-expanded'],
      'aria-haspopup': props['aria-haspopup'],
      onClick: props.onClick,
      onPointerDown: props.onPointerDown,
    },
    props.icon as ReactNode,
    props.children as ReactNode,
  )
  const Input: ComponentType<Record<string, unknown>> = props => h('input', {
    id: props.id,
    ref: props.ref,
    className: props.className,
    value: props.value ?? '',
    disabled: Boolean(props.disabled),
    placeholder: props.placeholder,
    maxLength: props.maxLength,
    inputMode: props.inputMode,
    'aria-label': props['aria-label'],
    'aria-invalid': props['aria-invalid'],
    'aria-describedby': props['aria-describedby'],
    onChange: props.onChange,
    onBlur: props.onBlur,
    onKeyDown: props.onKeyDown,
  })
  const Modal: ComponentType<Record<string, unknown>> = props => props.open
    ? h(
        'div',
        { role: 'dialog', 'data-primitive': 'Modal', 'data-tone': props.tone, 'aria-label': props.title },
        props.children as ReactNode,
        props.footer as ReactNode,
      )
    : null
  const SegmentedControl: ComponentType<Record<string, unknown>> = props => h(
    'div',
    { 'data-primitive': 'SegmentedControl', id: props.id, role: 'tablist', 'aria-label': props.label },
    ...((props.options as readonly { value: string; label: string }[] | undefined) ?? []).map(opt => h(
      'button',
      {
        key: opt.value,
        type: 'button',
        role: 'tab',
        'data-segment': opt.value,
        'aria-selected': props.value === opt.value,
        disabled: Boolean(props.disabled),
        onClick: () => {
          if (typeof props.onChange === 'function') (props.onChange as (v: string) => void)(opt.value)
        },
      },
      opt.label,
    )),
  )
  const Switch: ComponentType<Record<string, unknown>> = props => h('button', {
    type: 'button',
    role: 'switch',
    'aria-checked': Boolean(props.checked),
    'aria-label': props.label,
    disabled: Boolean(props.disabled),
    onClick: () => {
      if (typeof props.onChange === 'function') (props.onChange as (v: boolean) => void)(!props.checked)
    },
  })
  const passthrough = (tag: string): ComponentType<Record<string, unknown>> =>
    props => h(tag, { className: props.className, 'aria-label': props.label }, props.children as ReactNode)
  const Icon: ComponentType<Record<string, unknown>> = () => h('svg', { 'aria-hidden': 'true' })
  return new Proxy({
    Button,
    Input,
    Modal,
    SegmentedControl,
    Switch,
    Menu: (props: Record<string, unknown>) => h('div', { 'data-primitive': 'Menu' }, props.anchor as ReactNode, props.open ? props.children as ReactNode : null),
    MenuItemButton: (props: Record<string, unknown>) => h('button', { type: 'button', role: 'menuitem', onClick: props.onSelect as (() => void) | undefined }, props.children as ReactNode),
    MenuSurface: (props: Record<string, unknown>) => h('div', { 'data-primitive': 'MenuSurface', className: props.className, 'data-model-menu': props['data-model-menu'] }, props.children as ReactNode),
    SegmentedTabs: (props: Record<string, unknown>) => h('div', { 'data-primitive': 'SegmentedTabs' }, props.children as ReactNode),
    Tooltip: (props: Record<string, unknown>) => props.children as ReactNode,
    Toast: () => null,
    Tag: passthrough('span'),
    StateDot: (props: Record<string, unknown>) => h('span', { 'data-primitive': 'StateDot', 'data-state': props.state }),
    CommandText: (props: Record<string, unknown>) => h('code', {}, props.text as ReactNode),
    useDismissOnOutsidePointer: () => {},
    writeClipboard: async () => true,
  }, {
    get(target, prop) {
      if (prop in target) return target[prop as keyof typeof target]
      if (typeof prop === 'string' && (prop.startsWith('Icon') || prop.startsWith('PermissionIcon'))) return Icon
      return undefined
    },
  })
}

async function bundleClientModule(
  entry: string,
  options?: {
    readonly loadSettingsImpl?: string
    readonly primitivesStub?: Record<string, unknown>
  },
): Promise<Record<string, any>> {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'es2022',
    loader: { '.css': 'text' },
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/dsh-client-ui-primitives'],
    define: options?.loadSettingsImpl !== undefined
      ? {
          __DSH_LOAD_SETTINGS__: options.loadSettingsImpl,
          __DSH_LOAD_INTERACTIONS__: 'globalThis.__TEST_LOAD_NOOP__',
          __DSH_LOAD_TOOL_ROW__: 'globalThis.__TEST_LOAD_NOOP__',
        }
      : {},
  })
  const primitives = options?.primitivesStub ?? createDetailedPrimitivesStub()
  const customRequire = (id: string) => {
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    return require(id)
  }
  const mod = { exports: {} as Record<string, any> }
  new Function('module', 'exports', 'require', result.outputFiles![0]!.text)(mod, mod.exports, customRequire)
  return mod.exports
}

const sessionStoreMod = await bundleClientModule('src/client/session-store.ts')
const sessionApiMod = await bundleClientModule('src/client/session-api.ts')
const activityFeedMod = await bundleClientModule('src/client/activity-feed.ts')
const activityViewMod = await bundleClientModule('src/client/activity-view.tsx')
const releaseDialogMod = await bundleClientModule('src/client/release-dialog.tsx')
const agentEditorMod = await bundleClientModule('src/client/agent-editor.tsx')
const settingsMod = await bundleClientModule('src/client/settings.tsx')
const settingsLocalesMod = await bundleClientModule('src/client/settings-locales.ts')
const sessionActionsMod = await bundleClientModule('src/client/session-actions.tsx')
const sessionDialogsMod = await bundleClientModule('src/client/session-dialogs.tsx')
const sessionComposerMod = await bundleClientModule('src/client/session-composer.tsx')
const heroSeatMod = await bundleClientModule('src/client/hero-seat.tsx')
const inputIntegrationMod = await bundleClientModule('src/client/input-integration.tsx')

function mountRoot(t: TestContext) {
  document.body.innerHTML = '<div id="root"></div>'
  localStorage.clear()
  const root = createRoot(document.querySelector('#root')!)
  t.after(async () => {
    await act(async () => { root.unmount() })
    document.body.innerHTML = ''
    localStorage.clear()
  })
  return root
}

function makeConv(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Conv ${id}`,
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'idle',
    live: true,
    hasSession: true,
    pendingPermission: false,
    pendingQuestion: false,
    cancelling: false,
    updatedAt: 10,
    revision: 1,
    ...overrides,
  }
}

function makeDetail(id: string, overrides: Record<string, unknown> = {}) {
  return {
    ...makeConv(id, overrides),
    createdAt: 1,
    configOptions: [],
    pendingPermissionRequests: [],
    pendingQuestionRequests: [],
    ...overrides,
  }
}

const enSettingsT = (key: string, vars?: Record<string, string | number>) => {
  const raw = settingsLocalesMod.settingsLabels.en[key] ?? key
  if (!vars) return raw
  return String(raw).replace(/\{([^}]+)\}/gu, (_m: string, name: string) => String(vars[name] ?? ''))
}

test('expanded composer lets plain Enter pass through while Cmd/Ctrl+Enter submits, and blank-Hero submit routes through shell.submit and collapses fallback', async t => {
  const root = mountRoot(t)
  const BLANK = 'session-blank-expanded'
  const CREATED = 'session-created-expanded'
  const events: string[] = []
  let draft = 'hello'
  let phase = 'plain'
  const draftListeners = new Set<() => void>()
  let state = {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [] as Record<string, unknown>[],
    processes: [],
  }
  const emitDraft = () => { for (const fn of [...draftListeners]) fn() }
  let failCreate = false
  let acceptedCount = 0

  const inputShell: Record<string, unknown> = {
    state: {
      getSnapshot: () => ({ draft, attachmentIds: [], phase }),
      subscribe: (fn: () => void) => { draftListeners.add(fn); return () => { draftListeners.delete(fn) } },
    },
    setDraft(next: string) { draft = next; emitDraft() },
    removeAttachment() {},
    notify(kind: string, message: string) { events.push(`notify:${kind}:${message}`) },
    submit(mode: string, source: string) {
      events.push(`shell.submit:${mode}:${source}`)
      phase = 'sending'
      emitDraft()
      const sendSession = conversation.sendSession as (this: unknown, ...args: unknown[]) => Promise<unknown>
      void sendSession.call(
        conversation,
        { sessionId: BLANK },
        draft,
        [],
        mode,
        new AbortController().signal,
        () => {
          acceptedCount += 1
          events.push(`accept:${draft}`)
          draft = ''
          emitDraft()
        },
      ).finally(() => {
        phase = 'plain'
        emitDraft()
      })
    },
  }
  const conversation: Record<string, unknown> = {
    input: { for: (ctx: { sessionId?: string }) => (ctx?.sessionId === BLANK ? inputShell : undefined) },
    sendSession: async () => ({ kind: 'success' }),
    send: async () => {},
    cancel: async () => {},
  }
  t.mock.method(globalThis, 'fetch', async (rawInput: string | URL | Request, init?: RequestInit) => {
    const url = toUrl(rawInput)
    if (url.pathname.endsWith('/events')) {
      const s = createMockSseStream(init)
      queueMicrotask(() => s.emit('state', state))
      return s.response
    }
    if (url.pathname.endsWith('/state')) return Response.json(state)
    const body = JSON.parse(String(init?.body ?? '{}'))
    events.push(`action:${body.action}`)
    if (body.action === 'create') {
      if (failCreate) return Response.json({ ok: false, error: { code: 'create', message: 'boom' } }, { status: 500 })
      state = { ...state, revision: state.revision + 1 }
      return Response.json({ ok: true, id: CREATED })
    }
    return Response.json({ ok: true })
  })

  const scope = createTestContext({
    activeLocale: 'en',
    services: {
      sessions: {
        list: { getSnapshot: () => ({ byId: { [BLANK]: { id: BLANK, blank: true, cwd: '/work' } } }), subscribe: () => () => {} },
        binding: (id: string) => (id === BLANK ? { ctx: { sessionId: BLANK } } : undefined),
        scopeOf: (ctx: { sessionId?: string }) => ctx?.sessionId,
        async refresh() {},
      },
      conversation,
      layout: { selectPanel() {} },
    },
  })
  const store = new sessionStoreMod.AcpSessionStore()
  const detach = inputIntegrationMod.attachNativeInputIntegration(scope, store, {
    t: (k: string) => k,
    tConv: (k: string) => k,
    openDialog() {},
    getFirstMessageMotion: () => ({
      version: 1,
      fly: () => {
        events.push(`motion:fly:${draft}`)
        return () => { events.push('motion:cancel') }
      },
    }),
    openNativeSession: () => true,
  })
  t.after(() => { detach(); store.dispose(); scope.disposeSync() })

  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  store.setHeroMode({ kind: 'acp', profileId: 'codex' }, { sessionId: BLANK, workspaceId: 'ws-1', userInitiated: true })

  const Frame = scope.slots.get('conversation.hero.frame')!.component as ComponentType<{ children?: ReactNode }>
  const Left = scope.slots.get('conversation.input.left')!.component as ComponentType<Record<string, unknown>>
  const shared = {
    sessionId: BLANK,
    useSessions: (sel: (s: unknown) => unknown) => sel({ byId: { [BLANK]: { id: BLANK, blank: true, cwd: '/work' } } }),
    useWorkspaces: (sel: (s: unknown) => unknown) => sel({ items: [{ workspaceId: 'ws-1', path: '/work', sessionIds: [BLANK] }] }),
    useInput: (sel: (s: unknown) => unknown) => sel((inputShell.state as { getSnapshot(): unknown }).getSnapshot()),
  }
  await act(async () => {
    root.render(h(Frame, {},
      h('div', { 'data-composer-card': '', 'data-composer-expanded': '' },
        h('div', { 'data-composer-input': '', contentEditable: true, suppressContentEditableWarning: true }, draft),
        h('button', {
          type: 'button',
          'aria-controls': 'editor-box',
          'aria-expanded': 'true',
          onClick: () => { events.push('collapse:click') },
        }),
        h('div', { 'data-slot': 'conversation.input.left' }, h(Left, shared)),
      ),
    ))
  })
  const editor = document.querySelector<HTMLElement>('[data-composer-input]')!
  editor.focus()

  // Plain Enter in expanded mode must NOT be intercepted (even when empty).
  draft = ''
  const plainEnter = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  await act(async () => { editor.dispatchEvent(plainEnter) })
  assert.equal(plainEnter.defaultPrevented, false)
  assert.equal(events.length, 0)

  // Failed blank-Hero create via Cmd+Enter must NOT accept or fly.
  draft = 'Turn 1'
  failCreate = true
  const accelFail = new window.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })
  await act(async () => { editor.dispatchEvent(accelFail) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.equal(accelFail.defaultPrevented, true)
  assert.equal(acceptedCount, 0)
  assert.ok(!events.some(e => e.startsWith('motion:fly')))
  assert.equal(draft, 'Turn 1')

  // Successful blank-Hero create via Cmd+Enter flies before accept()!
  events.length = 0
  failCreate = false
  const accelOk = new window.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })
  await act(async () => { editor.dispatchEvent(accelOk) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.deepEqual(events, [
    'shell.submit:queue:enter',
    'action:create',
    'motion:fly:Turn 1',
    'accept:Turn 1',
  ])
  assert.equal(acceptedCount, 1)
  assert.equal(draft, '')

  // Fallback path without shell.submit clicks collapse toggle in expanded mode only when draft unchanged.
  delete inputShell.submit
  await act(async () => {
    store.setHeroMode({ kind: 'acp', profileId: 'codex' }, { sessionId: BLANK, workspaceId: 'ws-1', userInitiated: true })
    await Promise.resolve()
  })
  draft = 'Fallback send'
  events.length = 0
  const accelFallback = new window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })
  await act(async () => { editor.dispatchEvent(accelFallback) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.ok(events.includes('collapse:click'), `expected collapse:click in ${JSON.stringify(events)}`)
  assert.equal(draft, '')

  // Also verify plain Enter in read-only active expanded mode is NOT intercepted.
  const activeId = 'conv-expanded-ro'
  state = {
    ...state,
    revision: state.revision + 1,
    conversations: [makeConv(activeId, { hasSession: false, live: false })],
  }
  await act(async () => { await store.refresh() })
  const roShared = {
    sessionId: activeId,
    useSessions: (sel: (s: unknown) => unknown) => sel({ byId: { [activeId]: { id: activeId, blank: false, cwd: '/work' } } }),
    useWorkspaces: (sel: (s: unknown) => unknown) => sel({ items: [{ workspaceId: 'ws-1', path: '/work', sessionIds: [activeId] }] }),
    useInput: (sel: (s: unknown) => unknown) => sel({ draft: 'x', attachmentIds: [], phase: 'plain' }),
  }
  await act(async () => {
    root.render(h(Frame, {},
      h('div', { 'data-composer-card': '', 'data-composer-expanded': '' },
        h('div', { 'data-composer-input': '', contentEditable: true, suppressContentEditableWarning: true }, 'x'),
        h('div', { 'data-slot': 'conversation.input.left' }, h(Left, roShared)),
      ),
    ))
  })
  const roEditor = document.querySelector<HTMLElement>('[data-composer-input]')!
  roEditor.focus()
  const roPlainEnter = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  await act(async () => { roEditor.dispatchEvent(roPlainEnter) })
  assert.equal(roPlainEnter.defaultPrevented, false)
})

test('agent-editor validates identity before Form->JSON, round-trips blank drafts, rejects duplicate keys/bad quotes/non-decimal timeout, and focuses invalid id/command', async t => {
  const root = mountRoot(t)
  const existingIds = new Set(['codex'])

  // parseJsonDefinition rejects blank by default, allows blank only when allowBlankRequired is set.
  const blankJson = JSON.stringify({ id: '', label: '', command: '', args: [], permission: 'reject' })
  assert.equal(agentEditorMod.parseJsonDefinition(blankJson, existingIds, 'add', undefined, undefined, enSettingsT).ok, false)
  assert.equal(agentEditorMod.parseJsonDefinition(blankJson, existingIds, 'add', undefined, undefined, enSettingsT, { allowBlankRequired: true }).ok, true)
  const badNonEmptyId = JSON.stringify({ id: 'BAD!', label: '', command: '', args: [], permission: 'reject' })
  assert.equal(agentEditorMod.parseJsonDefinition(badNonEmptyId, existingIds, 'add', undefined, undefined, enSettingsT, { allowBlankRequired: true }).ok, false)

  await act(async () => {
    root.render(h(agentEditorMod.AcpAgentEditorModal, {
      open: true,
      mode: 'add',
      existingIds,
      presets: [],
      saving: false,
      t: enSettingsT,
      onClose() {},
      onSave: async () => true,
    }))
  })

  const findInput = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
  const findTextarea = (label: string) => document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!
  const setVal = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new window.Event('input', { bubbles: true }))
    el.dispatchEvent(new window.Event('change', { bubbles: true }))
  }
  const clickTab = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button[role="tab"]')]
    .find(b => b.textContent === label)!
  const clickSave = () => [...document.querySelectorAll<HTMLButtonElement>('button')]
    .find(b => b.textContent === enSettingsT('createAgent'))!

  // Untouched blank draft round-trips Form -> JSON -> Form without trapping user.
  await act(async () => { clickTab(enSettingsT('editorMethodJson')).click() })
  assert.ok(document.querySelector(`textarea[aria-label="${enSettingsT('jsonEditorLabel')}"]`))
  await act(async () => { clickTab(enSettingsT('editorMethodForm')).click() })
  assert.ok(!document.querySelector(`textarea[aria-label="${enSettingsT('jsonEditorLabel')}"]`))

  // Non-empty invalid id blocks Form -> JSON, sets aria-invalid, and focuses id input.
  await act(async () => { setVal(findInput(enSettingsT('fieldId')), 'INVALID!') })
  await act(async () => { clickTab(enSettingsT('editorMethodJson')).click() })
  assert.ok(!document.querySelector(`textarea[aria-label="${enSettingsT('jsonEditorLabel')}"]`))
  assert.equal(findInput(enSettingsT('fieldId')).getAttribute('aria-invalid'), 'true')
  assert.ok(document.activeElement === findInput(enSettingsT('fieldId')))

  // Duplicate id blocks Form -> JSON.
  await act(async () => { setVal(findInput(enSettingsT('fieldId')), 'codex') })
  await act(async () => { clickTab(enSettingsT('editorMethodJson')).click() })
  assert.ok(!document.querySelector(`textarea[aria-label="${enSettingsT('jsonEditorLabel')}"]`))
  assert.equal(findInput(enSettingsT('fieldId')).getAttribute('aria-invalid'), 'true')

  // Valid id with empty command focuses command and sets aria-invalid on Save.
  await act(async () => { setVal(findInput(enSettingsT('fieldId')), 'my-agent') })
  await act(async () => { clickSave().click() })
  assert.equal(findInput(enSettingsT('fieldCommand')).getAttribute('aria-invalid'), 'true')
  assert.ok(document.activeElement === findInput(enSettingsT('fieldCommand')))

  // Open Advanced and verify duplicate env key, malformed quoted sessionOption, and non-decimal/overflow timeout.
  await act(async () => { setVal(findInput(enSettingsT('fieldCommand')), 'npx') })
  await act(async () => { document.querySelector<HTMLButtonElement>('.acp-editor-advanced-toggle')!.click() })

  await act(async () => { setVal(findTextarea(enSettingsT('fieldEnv')), 'FOO=1\nFOO=2') })
  await act(async () => { clickSave().click() })
  assert.match(document.body.textContent ?? '', /duplicate key: FOO/u)

  await act(async () => { setVal(findTextarea(enSettingsT('fieldEnv')), 'FOO=1') })
  await act(async () => { setVal(findTextarea(enSettingsT('fieldSessionOptions')), 'mode="bad"quote"') })
  await act(async () => { clickSave().click() })
  assert.match(document.body.textContent ?? '', /mode:/u)

  await act(async () => { setVal(findTextarea(enSettingsT('fieldSessionOptions')), '') })
  for (const badTimeout of ['1e3', '0x10', '2147483648']) {
    await act(async () => { setVal(findInput(enSettingsT('fieldTimeoutMs')), badTimeout) })
    await act(async () => { clickSave().click() })
    assert.ok(document.body.textContent?.includes(enSettingsT('errTimeoutInvalid')), `expected rejection for ${badTimeout}`)
  }

  await act(async () => { setVal(findInput(enSettingsT('fieldTimeoutMs')), '2147483647') })
  await act(async () => { clickSave().click() })
  assert.ok(!document.querySelector('[role="alert"]'))
})

test('session-store keeps ref-counted split-pane watches isolated and resyncs with console.warn on malformed SSE frames', async t => {
  const convA = 'conv-split-a'
  const convB = 'conv-split-b'
  let resolveFetchA!: (r: Response) => void
  let stateFetches = 0
  let streamRef: ReturnType<typeof createMockSseStream> | undefined
  const warns: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => { warns.push(args) })
  const aborts: string[] = []

  t.mock.method(globalThis, 'fetch', async (rawInput: string | URL | Request, init?: RequestInit) => {
    const url = toUrl(rawInput)
    if (url.pathname.endsWith('/events')) {
      const s = createMockSseStream(init)
      streamRef = s
      queueMicrotask(() => s.emit('state', {
        revision: 1,
        defaultCwd: '/work',
        profiles: [{ id: 'codex', label: 'Codex' }],
        conversations: [makeConv(convA), makeConv(convB)],
        processes: [],
      }))
      return s.response
    }
    if (url.pathname.endsWith('/state')) {
      stateFetches += 1
      return Response.json({
        revision: stateFetches,
        defaultCwd: '/work',
        profiles: [{ id: 'codex', label: 'Codex' }],
        conversations: [makeConv(convA, { revision: stateFetches }), makeConv(convB, { revision: stateFetches })],
        processes: [],
      })
    }
    if (url.pathname.endsWith('/conversation')) {
      const id = url.searchParams.get('id')
      init?.signal?.addEventListener('abort', () => aborts.push(id ?? '?'))
      if (id === convA) {
        return new Promise<Response>(resolve => { resolveFetchA = resolve })
      }
      return Response.json({ conversation: makeDetail(convB, { modelConfigConflict: 'b-detail' }) })
    }
    return Response.json({ ok: true })
  })

  const store = new sessionStoreMod.AcpSessionStore()
  const stopA1 = store.watchConversation(convA)
  const stopB = store.watchConversation(convB)
  const stopA2 = store.watchConversation(convA)
  await new Promise(resolve => setTimeout(resolve, 15))

  assert.ok(!aborts.includes(convA), 'watching B must not abort A request')
  resolveFetchA(Response.json({ conversation: makeDetail(convA, { modelConfigConflict: 'a-detail' }) }))
  await new Promise(resolve => setTimeout(resolve, 15))

  assert.equal(store.getSnapshot().activeById[convA]?.modelConfigConflict, 'a-detail')
  assert.equal(store.getSnapshot().activeById[convB]?.modelConfigConflict, 'b-detail')

  // Unmounting B keeps A intact; unmounting one ref of A keeps A watched.
  stopB()
  assert.ok(!store.getSnapshot().activeById[convB])
  assert.equal(store.getSnapshot().activeById[convA]?.modelConfigConflict, 'a-detail')
  stopA1()
  assert.equal(store.getSnapshot().activeById[convA]?.modelConfigConflict, 'a-detail')

  // Malformed SSE frame triggers warn + refreshState(true).
  const beforeFetches = stateFetches
  streamRef!.emit('state', '{bad json')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(warns.length >= 1)
  assert.ok(stateFetches > beforeFetches)

  stopA2()
  assert.ok(!store.getSnapshot().activeById[convA])
  store.dispose()
})

test('activity-feed and session-api report explicit errors on malformed 200 OK JSON payloads', async t => {
  const warns: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => { warns.push(args) })
  let replyMode: 'bad-json' | 'missing-rows' = 'bad-json'

  t.mock.method(globalThis, 'fetch', async (rawInput: string | URL | Request) => {
    const url = toUrl(rawInput)
    if (url.pathname.endsWith('/activity')) {
      return replyMode === 'bad-json'
        ? new Response('{not json', { status: 200, headers: { 'Content-Type': 'application/json' } })
        : Response.json({ notRows: [] })
    }
    return new Response('{broken', { status: 200, headers: { 'Content-Type': 'application/json' } })
  })

  await assert.rejects(sessionApiMod.loadState(new AbortController().signal), /Invalid JSON.*state/u)
  await assert.rejects(sessionApiMod.loadConversation('c1', new AbortController().signal), /Invalid JSON.*conversation/u)
  await assert.rejects(sessionApiMod.runAction({ action: 'cancel', id: 'c1', force: false }, new AbortController().signal), /Invalid JSON.*action/u)

  const feed = activityFeedMod.createActivityFeed()
  const unsub1 = feed.subscribe('s1', () => {})
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(warns.some(w => String(w[1] ?? '').includes('invalid JSON')))
  unsub1()

  warns.length = 0
  replyMode = 'missing-rows'
  const unsub2 = feed.subscribe('s2', () => {})
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(warns.some(w => String(w[1] ?? '').includes('rows array')))
  unsub2()
})

test('SessionRenameModal stays open with inline error on failure and closes on success', async t => {
  const root = mountRoot(t)
  const id = 'conv-rename'
  let shouldFail = true
  t.mock.method(globalThis, 'fetch', async (rawInput: string | URL | Request) => {
    const url = toUrl(rawInput)
    if (url.pathname.endsWith('/state')) {
      return Response.json({
        revision: 1,
        defaultCwd: '/work',
        profiles: [{ id: 'codex', label: 'Codex' }],
        conversations: [makeConv(id, { title: 'Old title' })],
        processes: [],
      })
    }
    if (shouldFail) {
      return Response.json({ ok: false, error: { code: 'rename', message: 'Host refused rename' } }, { status: 500 })
    }
    return Response.json({ ok: true })
  })

  const store = new sessionStoreMod.AcpSessionStore()
  await store.refresh()
  const dialogs = sessionActionsMod.createSessionDialogController()
  dialogs.open({ kind: 'rename', sessionId: id })
  t.after(() => store.dispose())

  await act(async () => {
    root.render(h(sessionDialogsMod.AcpSessionDialogs, {
      store,
      dialogs,
      t: (k: string) => k,
      tConv: (k: string) => k,
    }))
  })
  const input = document.querySelector<HTMLInputElement>('input[aria-label="rename"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'New title')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
    input.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  const saveBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'save')!
  await act(async () => { saveBtn.click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })

  assert.ok(document.querySelector('[role="dialog"]'), 'modal must remain open after rename failure')
  assert.match(document.querySelector('[role="alert"]')?.textContent ?? '', /Host refused rename/u)

  shouldFail = false
  await act(async () => { saveBtn.click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.ok(!document.querySelector('[role="dialog"]'), 'modal must close after rename success')
})

test('settings preserves dirty profileIdleDrafts across other-profile refreshes, guards Reset onPointerDown, and checks IME keyCode 229', async t => {
  const root = mountRoot(t)
  let currentSettings = {
    delegation: false,
    defaultDelegation: false,
    sessions: true,
    defaultSessions: true,
    defaultMode: 'native',
    defaultDefaultMode: 'native',
    sessionIdleTimeoutMs: 900_000,
    defaultSessionIdleTimeoutMs: 900_000,
    mcpServers: [],
    defaultMcpServers: [],
    hasOverrides: true,
    profiles: [
      {
        id: 'codex', label: 'Codex', source: 'baseline', enabled: true, defaultEnabled: true, edited: false,
        permission: 'reject', defaultPermission: 'reject', sessionPermission: 'ask', defaultSessionPermission: 'ask',
        idleTimeoutMs: 600_000, defaultIdleTimeoutMs: null, autoLoad: false, defaultAutoLoad: false,
        commandSummary: 'npx codex', definition: { id: 'codex', label: 'Codex', command: 'npx', args: [], env: {}, sessionOptions: {}, permission: 'reject' },
      },
      {
        id: 'claude', label: 'Claude', source: 'baseline', enabled: true, defaultEnabled: true, edited: false,
        permission: 'reject', defaultPermission: 'reject', sessionPermission: 'ask', defaultSessionPermission: 'ask',
        idleTimeoutMs: null, defaultIdleTimeoutMs: null, autoLoad: false, defaultAutoLoad: false,
        commandSummary: 'npx claude', definition: { id: 'claude', label: 'Claude', command: 'npx', args: [], env: {}, sessionOptions: {}, permission: 'reject' },
      },
    ],
    presets: [],
  }
  const patches: Record<string, unknown>[] = []
  const api = {
    fetchSettings: async () => ({ ok: true, settings: currentSettings }),
    saveSettings: async (patch: Record<string, unknown>) => {
      patches.push(patch)
      if (patch.profiles && typeof patch.profiles === 'object') {
        const pMap = patch.profiles as Record<string, Record<string, unknown>>
        currentSettings = {
          ...currentSettings,
          profiles: currentSettings.profiles.map(p => {
            const pPatch = pMap[p.id]
            if (!pPatch) return p
            return {
              ...p,
              ...('autoLoad' in pPatch ? { autoLoad: Boolean(pPatch.autoLoad) } : {}),
              ...('idleTimeoutMs' in pPatch ? { idleTimeoutMs: pPatch.idleTimeoutMs as number | null } : {}),
            }
          }),
        }
      }
      return { ok: true, settings: currentSettings }
    },
  }

  await act(async () => {
    root.render(h(settingsMod.AcpSettingsPanel, { view: 'page', t: enSettingsT, api }))
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })

  const codexInput = document.querySelector<HTMLInputElement>(`input[aria-label="Codex — ${enSettingsT('profileIdleLabel')}"]`)!
  const setIdle = (val: string) => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(codexInput, val)
    codexInput.dispatchEvent(new window.Event('input', { bubbles: true }))
    codexInput.dispatchEvent(new window.Event('change', { bubbles: true }))
  }
  await act(async () => { setIdle('45') })

  // IME keyCode 229 Enter must NOT commit.
  const imeEnter = new window.KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true })
  await act(async () => { codexInput.dispatchEvent(imeEnter) })
  assert.equal(patches.length, 0)

  // Updating another profile preserves Codex's dirty draft.
  const claudeAutoLoad = document.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="Claude — ${enSettingsT('profileAutoLoadLabel')}"]`)!
  await act(async () => { claudeAutoLoad.click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.equal(codexInput.value, '45')

  // Reset button calls preventDefault() on pointerdown so onBlur cannot race.
  const resetBtn = document.querySelector<HTMLButtonElement>(`button[aria-label="${enSettingsT('idleTimeoutReset')} · Codex — ${enSettingsT('profileIdleLabel')}"]`)!
  const pd = new window.Event('pointerdown', { bubbles: true, cancelable: true })
  await act(async () => { resetBtn.dispatchEvent(pd) })
  assert.equal(pd.defaultPrevented, true)
})

test('session-composer and hero-seat ignore IME keyCode 229 navigation keys', async t => {
  const root = mountRoot(t)
  const modelOpt = { id: 'model', name: 'Model', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }] }
  await act(async () => {
    root.render(h(sessionComposerMod.AcpModelEffortSelector, {
      modelOption: modelOpt,
      disabled: false,
      onSelectValue() {},
      t: (k: string) => k,
    }))
  })
  const trigger = document.querySelector<HTMLButtonElement>('[data-acp-model-trigger]')!
  await act(async () => { trigger.click() })
  const escIme = new window.KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true })
  await act(async () => { trigger.dispatchEvent(escIme) })
  assert.ok(document.querySelector('[data-model-menu]'), 'Escape during IME composition must not close menu')

  const store = new sessionStoreMod.AcpSessionStore()
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [],
    processes: [],
  }))
  await store.refresh()
  const presetsSnapshot = { ok: true, value: { presets: [{ id: 'default', name: 'Default' }] } }
  const presets = {
    getSnapshot: () => presetsSnapshot,
    subscribe: () => () => {},
  }
  t.after(() => store.dispose())
  await act(async () => {
    root.render(h(heroSeatMod.AcpUnifiedHeroAgentSeat, {
      scope: { get: () => undefined, locale: undefined },
      store,
      agentPresetsSource: presets,
      t: (k: string) => k,
    }))
  })
  const seat = document.querySelector<HTMLButtonElement>('[data-acp-hero-seat]')
  assert.ok(seat, 'seat renders when profiles exist')
  await act(async () => { seat.click() })
  const menu = document.querySelector<HTMLElement>('[data-acp-hero-menu]')
  assert.ok(menu)
  // Add a selected tab so navigatePicker would handle ArrowDown unless IME is composing.
  const tab = document.createElement('button')
  tab.setAttribute('role', 'tab')
  tab.setAttribute('aria-selected', 'true')
  const item = document.createElement('button')
  item.setAttribute('role', 'menuitem')
  menu.append(tab, item)
  const imeArrow = new window.KeyboardEvent('keydown', { key: 'ArrowDown', keyCode: 229, bubbles: true, cancelable: true })
  await act(async () => { tab.dispatchEvent(imeArrow) })
  assert.equal(imeArrow.defaultPrevented, false, 'IME keyCode 229 must skip navigatePicker')
  const plainArrow = new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
  await act(async () => { tab.dispatchEvent(plainArrow) })
  assert.equal(plainArrow.defaultPrevented, true, 'plain ArrowDown must invoke navigatePicker')
})

test('LazyAcpSettingsPanel surfaces chunk load failure with Retry instead of silent null', async t => {
  const root = mountRoot(t)
  const warnings: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args) })
  let calls = 0
  const indexMod = await bundleClientModule('src/client/index.tsx', {
    loadSettingsImpl: 'globalThis.__TEST_LOAD_SETTINGS__',
  })
  const g = globalThis as Record<string, unknown>
  g.__TEST_LOAD_NOOP__ = Object.assign(() => new Promise(() => {}), { prefetch: () => Promise.resolve() })
  t.after(() => { delete g.__TEST_LOAD_NOOP__ })
  const loader = Object.assign(() => {
    calls += 1
    if (calls === 1) return Promise.reject(new Error('network chunk failed'))
    return Promise.resolve({
      settingsLabels: { en: {} },
      AcpSettingsPanel: () => h('div', { 'data-settings-loaded': '' }, 'Loaded'),
    })
  }, { prefetch: () => Promise.resolve() })
  g.__TEST_LOAD_SETTINGS__ = loader
  t.after(() => { delete g.__TEST_LOAD_SETTINGS__ })

  const ctx = createTestContext({ activeLocale: 'en' })
  indexMod.apply(ctx)
  t.after(() => ctx.disposeSync())

  const Panel = ctx.slots.get('plugins.bundle.config')!.component as ComponentType<Record<string, unknown>>
  await act(async () => {
    root.render(h(Panel, { view: 'page', t: (k: string) => k }))
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) })

  const alertEl = document.querySelector('[role="alert"]')
  assert.ok(alertEl)
  assert.match(alertEl.textContent ?? '', /Failed to load/u)
  assert.ok(warnings.some(args => args.some(arg => String(arg).includes('network chunk failed'))))

  const retryBtn = alertEl.parentElement?.querySelector('button')
  assert.ok(retryBtn)
  await act(async () => { retryBtn.click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) })
  assert.ok(!document.querySelector('[role="alert"]'))
  assert.ok(document.querySelector('[data-settings-loaded]'))
})

test('CSS tokens, ReleaseDialog warning/danger state, and ActivityView single stylesheet mount comply', async t => {
  const readCss = (name: string) => readFileSync(resolve(ROOT, `src/client/styles/${name}.css`), 'utf8')
  const activityCss = readCss('activity')
  const css = ['composer', 'hero', 'docks', 'activity', 'approval-dialogs', 'question', 'tool-row', 'settings', 'agent-editor']
    .map(readCss)
    .join('\n')
  assert.doesNotMatch(css, /#fff\b|#d92d20\b|#000\b/iu)
  assert.match(css, /\.acp-question-checkbox-checked\s*\{[^}]*var\(--dsw-alias-label-on-color\)/u)
  assert.match(css, /\.acp-approval-card\s*\{[^}]*box-sizing:\s*border-box/u)
  assert.match(css, /\.acp-question-custom-row\s*\{[^}]*box-sizing:\s*border-box/u)
  assert.match(css, /\.acp-model-menu button:focus-visible\s*\{[^}]*var\(--dsw-focus-ring-width,\s*2px\)/u)
  assert.match(css, /@media\s*\(pointer:\s*coarse\)\s*\{[^}]*\.acp-question-field-input[^}]*font-size:\s*16px/su)
  assert.match(activityCss, /\.acp-activity-details\s*\{/u)

  const root = mountRoot(t)
  await act(async () => {
    root.render(h(releaseDialogMod.ReleaseDialog, {
      conversation: makeConv('c-safe'),
      showTitle: false,
      onClose() {},
      onConfirm() {},
      t: (k: string) => k,
      tConv: (k: string) => k,
    }))
  })
  assert.ok(!document.querySelector('[data-primitive="Modal"]')?.getAttribute('data-tone'))
  assert.ok(!document.querySelector('[data-acp-release-force]'))

  await act(async () => {
    root.render(h(releaseDialogMod.ReleaseDialog, {
      conversation: makeConv('c-busy', { status: 'running' }),
      showTitle: false,
      onClose() {},
      onConfirm() {},
      t: (k: string) => k,
      tConv: (k: string) => k,
    }))
  })
  assert.equal(document.querySelector('[data-primitive="Modal"]')?.getAttribute('data-tone'), 'warning')
  assert.match(document.querySelector('[data-acp-release-force]')?.className ?? '', /\bacp-danger-btn\b/u)

  const cachedRows = [{ id: 'r1', title: 'Task', profile: 'codex', state: 'running', startedAt: Date.now() - 1000, toolCalls: 1 }]
  const feed = {
    get: () => cachedRows,
    subscribe: () => () => {},
  }
  await act(async () => {
    root.render(h(activityViewMod.AcpActivityItemContent, { feed, sessionId: 's1', itemId: 'r1', t: (k: string) => k }))
  })
  assert.ok(document.querySelector('[data-acp-activity-details="r1"]'))
  assert.ok(!document.querySelector('[data-acp-activity-details="r1"] style'))
})
