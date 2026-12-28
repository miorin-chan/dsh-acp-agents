import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import {
  DSH_LOCALES,
  assertEightLocaleParity,
  createTestContext,
  createTestSlotRegistry,
} from '@miorin/dsh-plugin-test-kit'
import { CommandRuntime } from '@deepseek-ai/dsh-commands'
import { createCommandTest } from '@miorin/dsh-plugin-test-kit/command-test'
import { toUrl } from './sse-mock.mts'
import { createFakeAcp } from '../fixtures/fake-agent.mts'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'
import { AcpError } from '../lib/acp.js'
import * as bundle from '../index.js'
import { apply, inject } from '../index.js'
import {
  COMMAND_PREFIX,
  commandMessages,
  commandTaskTitle,
  formatTemplate,
  profileCommandName,
  registerProfileCommands,
} from '../lib/command.js'
import type { CommandDefinition, CommandResult } from '@deepseek-ai/dsh-commands'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'

interface FakeContextOptions {
  readonly webAgent?: ReturnType<typeof makeInvocation>['agent'] & { id: string }
  readonly conflicts?: string[]
  readonly hasCommands?: boolean
  readonly localePreference?: unknown
  readonly failRegisterNames?: ReadonlySet<string>
  readonly startError?: Error
  readonly spawn?: (spec: unknown) => unknown
  readonly agentName?: string
  readonly manualResult?: boolean
}

function fakeHostContext(options: FakeContextOptions = {}) {
  const providers = new Map<string, {
    name: string
    start: (req: unknown) => Promise<{ id: string, result: Promise<unknown>, dispose: () => Promise<void> }>
  }>()
  const tools: { definition: unknown, options: unknown }[] = []
  const commands = new Map<string, CommandDefinition>()
  const registeredOrder: string[] = []
  const disposedCommands: string[] = []
  const warnings: string[] = []
  const activationRequests: Record<string, unknown>[] = []
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const cleanups: (() => void)[] = []
  const routes = new Map<string, ConnectionFetchRoute>()
  let localePreference = options.localePreference
  let pendingResult: { resolve: (value: unknown) => void } | undefined

  const settingsService = {
    describe() {
      return localePreference === undefined
        ? []
        : [{ ns: 'locale', value: { preference: localePreference } }]
    },
  }

  const commandsService = {
    find(_agent: unknown, name: string) { return options.conflicts?.includes(name) ? { name } : commands.get(name) },
    register(definition: CommandDefinition) {
      if (options.failRegisterNames?.has(definition.name)) {
        throw new Error(`duplicate command /${definition.name}`)
      }
      if (commands.has(definition.name)) {
        throw new Error(`command /${definition.name} is already registered`)
      }
      commands.set(definition.name, definition)
      registeredOrder.push(definition.name)
      let active = true
      return () => {
        if (!active) return
        active = false
        disposedCommands.push(definition.name)
        if (commands.get(definition.name) === definition) {
          commands.delete(definition.name)
        }
      }
    },
  }

  const connectionService = {
    fetch: {
      register(route: ConnectionFetchRoute) {
        routes.set(route.path, route)
        return () => {
          if (routes.get(route.path) === route) routes.delete(route.path)
        }
      },
    },
  }

  const ctx = {
    logger: { warn: (message: string) => { warnings.push(message) } },
    get(service: string) {
      if (service === 'commands' && options.hasCommands !== false) return commandsService
      if (service === 'settings') return localePreference === undefined ? undefined : settingsService
      return undefined
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      let bucket = listeners.get(event)
      if (bucket === undefined) {
        bucket = new Set()
        listeners.set(event, bucket)
      }
      bucket.add(listener)
      return () => { bucket.delete(listener) }
    },
    effect(callback: () => (() => void) | void) {
      const cleanup = callback()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => {
        if (typeof cleanup === 'function') cleanup()
      }
    },
    inject(deps: readonly string[], callback: (scope: typeof ctx) => void) {
      if (deps.includes('webApp')) {
        if (options.webAgent) callback(ctx)
        return
      }
      if (deps.includes('commands') && options.hasCommands !== false) {
        callback(ctx)
      } else if (deps.includes('connection')) {
        callback(ctx)
      }
    },
    commands: commandsService,
    agents: { get: (id: string) => options.webAgent?.id === id ? options.webAgent : undefined },
    sessionController: { resolveAgent: async () => ({ agent: options.webAgent }) },
    connection: connectionService,
    subagents: {
      registerProvider(provider: {
        name: string
        start: (req: unknown) => Promise<{ id: string, result: Promise<unknown>, dispose: () => Promise<void> }>
      }) {
        providers.set(provider.name, provider)
        return () => { providers.delete(provider.name) }
      },
      async startActivation(request: Record<string, unknown>) {
        activationRequests.push(request)
        if (options.startError !== undefined) throw options.startError
        const provider = providers.get(String(request.provider))
        assert.ok(provider !== undefined, `missing provider ${String(request.provider)}`)
        if (options.spawn !== undefined) {
          const run = await provider.start({
            cwd: '/tmp/acp-workspace',
            prompt: request.prompt,
            parent: request.parent,
            signal: request.signal,
          })
          return {
            childId: run.id,
            name: options.agentName ?? 'agent-1',
            result: run.result,
            dispose: () => run.dispose(),
          }
        }
        let resultPromise: Promise<unknown>
        if (options.manualResult === true) {
          resultPromise = new Promise((resolve) => { pendingResult = { resolve } })
        } else {
          resultPromise = Promise.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' })
        }
        return {
          childId: 'child-1',
          name: options.agentName ?? 'agent-1',
          result: resultPromise,
          dispose: async () => {},
        }
      },
    },
    tools: {
      include(registry: { getAll(): readonly unknown[] }) {
        tools.push({ definition: registry.getAll()[0], options: {} })
        return () => {}
      },
    },
    subprocess: {
      spawn: options.spawn ?? (() => {
        throw new Error('subprocess.spawn not configured in this test')
      }),
    },
  }

  return {
    ctx,
    providers,
    tools,
    commands,
    routes,
    registeredOrder,
    disposedCommands,
    warnings,
    activationRequests,
    setLocale(next: unknown) {
      localePreference = next
      for (const listener of listeners.get('settings/document-updated') ?? []) {
        listener('locale', 1)
      }
    },
    emitSettingsUpdate(ns: string) {
      for (const listener of listeners.get('settings/document-updated') ?? []) {
        listener(ns, 1)
      }
    },
    disposeEffects() {
      for (const cleanup of cleanups.splice(0)) cleanup()
    },
    resolveResult(result: unknown = { output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }) {
      pendingResult?.resolve(result)
    },
    async activityRows(sessionId = 'sess-parent') {
      const activityRoute = routes.get('/api/acp-agents/activity')
      assert.ok(activityRoute !== undefined, 'activity route should be registered')
      const response = await activityRoute.fetch(new Request(`http://localhost${activityRoute.path}?sessionId=${sessionId}`))
      assert.equal(response.status, 200)
      return ((await response.json()) as { rows: Record<string, unknown>[] }).rows
    },
  }
}

function makeInvocation(
  overrides: Partial<{
    commandId: string
    rawInput: string
    attachments: readonly unknown[]
    signal: AbortSignal
    depth: number
    runtimeDepth: number
    sessionId: string
  }> = {},
  injected: unknown[] = [],
) {
  return {
    commandId: overrides.commandId ?? 'cmd-1',
    agent: {
      session: {
        id: overrides.sessionId ?? 'sess-parent',
        header: overrides.depth === undefined ? {} : { delegationDepth: overrides.depth },
      },
      options: overrides.runtimeDepth === undefined ? {} : { subagentDepth: overrides.runtimeDepth },
      inject(message: unknown) { injected.push(message) },
    },
    rawInput: overrides.rawInput ?? 'Check module concurrency',
    attachments: overrides.attachments ?? [],
    signal: overrides.signal ?? new AbortController().signal,
  }
}

test('does not require commands in static inject so headless hosts keep ask_acp working', () => {
  assert.equal(inject.includes('commands'), false)
  const host = fakeHostContext({ hasCommands: false })
  apply(host.ctx as never, {
    profiles: [
      { id: 'codex', label: 'Codex', command: 'codex' },
      { id: 'claude', label: 'Claude Code', command: 'claude' },
    ],
  })
  assert.equal(host.providers.size, 2)
  assert.equal(host.tools.length, 1)
  assert.equal(host.commands.size, 0)
})

test('registers one acp-prefixed command per configured profile with matching names and input hint', () => {
  assert.equal(COMMAND_PREFIX, 'acp-')
  assert.equal(profileCommandName('codex'), 'acp-codex')
  const host = fakeHostContext()
  apply(host.ctx as never, {
    profiles: [
      { id: 'codex', label: 'Codex', command: 'codex' },
      { id: 'claude', label: 'Claude Code', command: 'claude' },
    ],
  })
  assert.equal(host.warnings.length, 0)
  assert.deepEqual([...host.commands.keys()], ['acp-codex', 'acp-claude'])
  const codex = host.commands.get('acp-codex')
  const claude = host.commands.get('acp-claude')
  assert.ok(codex && claude)
  assert.equal(codex.input?.hint, '<task>')
  assert.equal(codex.input?.attachments, undefined)
  assert.equal(codex.recordInput, false)
  assert.match(codex.description, /Codex/u)
  assert.match(claude.description, /Claude Code/u)
})

test('registers profiles whose ids match built-in DSH command names under the acp- prefix without warnings', () => {
  const builtinNames = ['goal', 'plan', 'feedback', 'compact', 'permission', 'export', 'model', 'file']
  const host = fakeHostContext()
  apply(host.ctx as never, {
    profiles: [
      ...builtinNames.map((id) => ({ id, command: `cmd-${id}` })),
      { id: 'codex', label: 'Codex', command: 'codex' },
    ],
  })
  assert.equal(host.providers.size, builtinNames.length + 1)
  assert.deepEqual(
    [...host.commands.keys()],
    [...builtinNames.map((id) => `acp-${id}`), 'acp-codex'],
  )
  assert.equal(host.warnings.length, 0)
})

test('does not register commands when profiles are empty or maxDepth is 0', () => {
  const emptyHost = fakeHostContext()
  apply(emptyHost.ctx as never, { profiles: [] })
  assert.equal(emptyHost.commands.size, 0)
  assert.equal(emptyHost.warnings.length, 1)

  const zeroDepthHost = fakeHostContext()
  apply(zeroDepthHost.ctx as never, {
    maxDepth: 0,
    profiles: [{ id: 'codex', command: 'codex' }],
  })
  assert.equal(zeroDepthHost.commands.size, 0)
  assert.equal(zeroDepthHost.tools.length, 0)
  assert.equal(zeroDepthHost.providers.size, 1)
  assert.equal(zeroDepthHost.warnings.length, 1)
})

test('catches per-command registration errors without affecting other commands, tool, or providers', () => {
  const host = fakeHostContext({ failRegisterNames: new Set(['acp-codex']) })
  apply(host.ctx as never, {
    profiles: [
      { id: 'codex', label: 'Codex', command: 'codex' },
      { id: 'claude', label: 'Claude Code', command: 'claude' },
    ],
  })
  assert.equal(host.providers.size, 2)
  assert.equal(host.tools.length, 1)
  assert.deepEqual([...host.commands.keys()], ['acp-claude'])
  assert.equal(host.warnings.length, 1)
  assert.match(host.warnings[0] ?? '', /\/acp-codex.*duplicate command/u)
})

test('returns usage, attachment, depth, and startup failure errors cleanly', async () => {
  const host = fakeHostContext({ startError: new Error('command not found') })
  apply(host.ctx as never, {
    maxDepth: 1,
    profiles: [{ id: 'codex', label: 'Codex', command: 'codex' }],
  })
  const codex = host.commands.get('acp-codex')
  assert.ok(codex)

  const emptyResult = await codex.handler(makeInvocation({ rawInput: '   \n\t  ' }) as never)
  assert.equal(emptyResult.kind, 'error')
  assert.match(emptyResult.text, /\/acp-codex/u)
  assert.equal(host.activationRequests.length, 0)

  const attachResult = await codex.handler(makeInvocation({
    rawInput: 'inspect this',
    attachments: [{ type: 'image', mediaType: 'image/png', data: 'abc' }],
  }) as never)
  assert.equal(attachResult.kind, 'error')
  assert.match(attachResult.text, /attachments/iu)
  assert.equal(host.activationRequests.length, 0)

  const depthResult = await codex.handler(makeInvocation({ rawInput: 'review', depth: 1 }) as never)
  assert.equal(depthResult.kind, 'error')
  assert.match(depthResult.text, /depth 1/u)
  assert.ok(depthResult.text.endsWith('\n\n/acp-codex review'))
  assert.equal(host.activationRequests.length, 0)

  const runtimeDepthResult = await codex.handler(makeInvocation({ rawInput: 'review', runtimeDepth: 1 }) as never)
  assert.equal(runtimeDepthResult.kind, 'error')
  assert.match(runtimeDepthResult.text, /depth 1/u)
  assert.equal(host.activationRequests.length, 0)

  const failResult = await codex.handler(makeInvocation({ commandId: 'cmd-fail', rawInput: 'review' }) as never)
  assert.equal(failResult.kind, 'error')
  assert.match(failResult.text, /Codex/u)
  assert.match(failResult.text, /DSH log/u)
  assert.doesNotMatch(failResult.text, /command not found/u)
  assert.match(host.warnings.at(-1) ?? '', /acp-codex.*command not found/u)
  assert.equal(host.activationRequests.length, 1)

  const rows = await host.activityRows()
  assert.equal(rows[0]?.id, 'command:cmd-fail')
  assert.equal(rows[0]?.state, 'error')
})

test('starts a delivery:parent activation with profile defaults, delegation constraints, and command-prefixed activity', async () => {
  const selected: { configId: string, value: string }[] = []
  let receivedPrompt = ''
  const fake = createFakeAcp({
    configOptions: [
      { id: 'model', category: 'model', type: 'select', options: [{ value: 'm-default' }] },
      { id: 'effort', category: 'thought_level', type: 'select', options: [{ value: 'high' }] },
    ],
    onSetConfig(params) {
      selected.push({ configId: String(params.configId), value: String(params.value) })
      return undefined
    },
    onPrompt(params, api) {
      receivedPrompt = (params.prompt as { text?: string }[])[0]?.text ?? ''
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final answer' } })
      return 'end_turn'
    },
  })

  const host = fakeHostContext({ spawn: (spec) => fake.spawn(spec as never), agentName: 'agent-7' })
  apply(host.ctx as never, {
    profiles: [
      { id: 'codex', label: 'Codex', command: 'fake-codex', model: 'm-default', effort: 'high' },
    ],
  })
  const codex = host.commands.get('acp-codex')
  assert.ok(codex)

  const injected: unknown[] = []
  const result: CommandResult = await codex.handler(makeInvocation({
    commandId: 'exec-42',
    rawInput: '  Audit parser frames\nSecond line details  ',
  }, injected) as never)

  assert.equal(result.kind, 'success')
  assert.match(result.text ?? '', /Codex/u)
  assert.match(result.text ?? '', /agent-7/u)
  assert.match(result.text ?? '', /completion notice/iu)

  assert.equal(injected.length, 1)
  const notice = injected[0] as {
    role?: string
    content?: readonly { type: string, text?: string }[]
    source?: Record<string, unknown>
  }
  assert.equal(notice.role, 'user')
  const noticeText = (notice.content ?? []).map(block => block.text ?? '').join('')
  assert.match(noticeText, /Audit parser frames/u)
  assert.match(noticeText, /acp-codex/u)
  assert.match(noticeText, /agent-7/u)
  assert.match(noticeText, /Delegated task:/u)
  assert.equal(notice.source?.kind, 'acp-command')
  assert.equal(notice.source?.form, 'notice')
  assert.equal(notice.source?.command, '/acp-codex')
  assert.equal(notice.source?.profile, 'codex')
  assert.equal(notice.source?.agent, 'agent-7')
  assert.match(String(notice.source?.summary), /agent-7/u)

  assert.equal(host.activationRequests.length, 1)
  const req = host.activationRequests[0]
  assert.equal(req?.provider, 'acp:codex')
  assert.equal(req?.delivery, 'parent')
  assert.equal(req?.label, 'Audit parser frames')
  assert.equal('cwd' in (req ?? {}), false)

  assert.match(receivedPrompt, /^Audit parser frames\nSecond line details/u)
  assert.match(receivedPrompt, /Delegation constraints:/u)
  assert.match(receivedPrompt, /BypassSandbox/u)

  assert.deepEqual(selected, [
    { configId: 'model', value: 'm-default' },
    { configId: 'effort', value: 'high' },
  ])

  await new Promise((resolve) => setTimeout(resolve, 20))
  const rows = await host.activityRows()
  assert.equal(rows[0]?.id, 'command:exec-42')
  assert.equal(rows[0]?.title, 'Audit parser frames')
  assert.equal(rows[0]?.prompt, 'Audit parser frames\nSecond line details')
  assert.equal(rows[0]?.agentName, 'agent-7')
  assert.equal(rows[0]?.state, 'completed')
})

test('slash delegation wakes an idle parent for review and unloading cancels its pending choice', async () => {
  const outcome = Promise.withResolvers<unknown>()
  const fake = createFakeAcp({
    async onPrompt(_params, api) {
      outcome.resolve(await api.requestPermission({ options: [{ kind: 'allow_once', optionId: 'once' }] }))
      return 'end_turn'
    },
  })
  const host = fakeHostContext({ spawn: spec => fake.spawn(spec as never) })
  apply(host.ctx as never, { profiles: [{ id: 'probe', command: 'fake', permission: 'ask' }] })
  const invocation = makeInvocation()
  const notices: unknown[] = []
  let registered = false
  Object.assign(invocation.agent, {
    ctx: { tools: { register() { registered = true; return () => { registered = false } } } },
    status: 'idle', steer(message: unknown) { notices.push(message) },
  })
  const result = await host.commands.get('acp-probe')!.handler(invocation as never)
  assert.equal(result.kind, 'success')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(registered, true)
  assert.match(JSON.stringify(notices), /Check module concurrency/)
  host.disposeEffects()
  assert.equal(registered, false)
  assert.deepEqual(await outcome.promise, { outcome: { outcome: 'cancelled' } })
})

test('derives single-line task titles capped at 80 code points and falls back to ACP <label>', () => {
  assert.equal(commandTaskTitle('First line\nSecond line', 'Codex'), 'First line')
  assert.equal(commandTaskTitle('\u001b[31m\u202e\nSecond line', 'Codex'), 'ACP Codex')
  assert.equal(commandTaskTitle('💡'.repeat(90), 'Codex'), '💡'.repeat(80))
})

test('uses localized copy from locale/*.json and re-registers on locale change without leaking disposers', async () => {
  const host = fakeHostContext({ localePreference: 'zh-CN', agentName: 'agent-3' })
  apply(host.ctx as never, {
    profiles: [{ id: 'codex', label: 'Codex', command: 'codex' }],
  })
  const zhCodex = host.commands.get('acp-codex')
  assert.ok(zhCodex)
  assert.match(zhCodex.description, /委派/u)
  assert.equal(zhCodex.input?.hint, '<任务>')

  const zhInjected: unknown[] = []
  const zhStarted = await zhCodex.handler(makeInvocation({ commandId: 'zh-1', rawInput: '检查边界' }, zhInjected) as never)
  assert.equal(zhStarted.kind, 'success')
  assert.match(zhStarted.text ?? '', /Codex/u)
  assert.match(zhStarted.text ?? '', /agent-3/u)
  assert.match(zhStarted.text ?? '', /通知/u)
  const zhNotice = zhInjected[0] as {
    content?: readonly { type: string, text?: string }[]
    source?: Record<string, unknown>
  }
  const zhNoticeText = (zhNotice.content ?? []).map(block => block.text ?? '').join('')
  assert.match(zhNoticeText, /委派的任务/u)
  assert.match(zhNoticeText, /检查边界/u)
  assert.match(String(zhNotice.source?.summary), /已启动/u)

  const zhEmpty = await zhCodex.handler(makeInvocation({ rawInput: '   ' }) as never)
  assert.equal(zhEmpty.kind, 'error')
  assert.match(zhEmpty.text, /用法：\/acp-codex <任务>/u)

  // Unrelated settings updates do not re-register.
  host.emitSettingsUpdate('other-ns')
  await Promise.resolve()
  assert.equal(host.disposedCommands.length, 0)

  // Switching locale disposes previous registration and registers new copy in a microtask.
  host.setLocale('ja')
  assert.equal(host.disposedCommands.length, 0)
  await Promise.resolve()
  assert.deepEqual(host.disposedCommands, ['acp-codex'])
  const jaCodex = host.commands.get('acp-codex')
  assert.ok(jaCodex)
  assert.equal(jaCodex.input?.hint, '<タスク>')
  assert.match(jaCodex.description, /バックグラウンドタスク/u)

  // Disposing the effect cleans up active commands and ignores later locale updates.
  host.disposeEffects()
  assert.deepEqual(host.disposedCommands, ['acp-codex', 'acp-codex'])
  assert.equal(host.commands.size, 0)
  host.setLocale('fr')
  await Promise.resolve()
  assert.equal(host.commands.size, 0)
})

test('keeps the command successful when the start notice cannot be injected', async () => {
  const host = fakeHostContext({ agentName: 'agent-2' })
  apply(host.ctx as never, {
    profiles: [{ id: 'codex', label: 'Codex', command: 'codex' }],
  })
  const codex = host.commands.get('acp-codex')
  assert.ok(codex)

  const invocation = makeInvocation({ commandId: 'inject-fail', rawInput: 'review' })
  invocation.agent.inject = () => { throw new Error('inbox closed') }
  const result = await codex.handler(invocation as never)
  assert.equal(result.kind, 'success')
  assert.match(result.text ?? '', /agent-2/u)
  assert.match(host.warnings.at(-1) ?? '', /start notice.*inbox closed/u)
})

const locales = DSH_LOCALES
const profiles = [
  { id: 'codex', label: 'Codex', command: 'codex' },
  { id: 'claude', label: 'Claude Code', command: 'claude' },
  { id: 'antigravity', label: 'Antigravity', command: 'agy' },
]

const { plugin, primitives } = await loadClientBundle(new URL('../client.js', import.meta.url).href, createRequire(import.meta.url))

function webCommands(t: TestContext, config = {}, options: FakeContextOptions = {}, offline = false) {
  const injected: unknown[] = []
  const agent = { ...makeInvocation({}, injected).agent, id: 'sess-parent' }
  const host = fakeHostContext({ webAgent: agent, ...options })
  apply(host.ctx as never, { profiles, sessions: false, ...config })
  t.after(host.disposeEffects)
  assert.equal(host.commands.size, 0)
  const route = host.routes.get('/api/acp-agents/commands')!
  assert.ok(route)
  const app = createCommandTest({
    sessionId: agent.id, locale: 'zh',
    catalog: () => [{ name: 'file', description: 'File' }, ...host.commands.values(),
      ...(options.conflicts ?? []).map(name => ({ name, description: 'Other plugin' }))],
  })
  t.after(app.dispose)
  const globals = globalThis as Record<string, unknown>
  globals.document = { baseURI: 'https://example.invalid/harness/' }
  t.after(() => { delete globals.document })
  const posts: unknown[] = []
  const transport = { offline, loseReceipt: false }
  t.mock.method(globalThis, 'fetch', async (rawInput: string | URL | Request, init: RequestInit) => {
    const url = toUrl(rawInput)
    assert.equal(url.pathname, `/harness${route.path}`)
    assert.equal(init.credentials, 'same-origin')
    if (transport.offline) throw new Error('private network diagnostic')
    const request = new Request(url, init)
    if (init.method === 'POST') posts.push(JSON.parse(String(init.body)))
    const result = await route.fetch(request)
    if (init.method === 'POST' && transport.loseReceipt) throw new Error('response lost')
    return result
  })
  let mountedCtx: ReturnType<typeof createTestContext> | undefined
  const unload = () => {
    mountedCtx?.disposeSync()
    mountedCtx = undefined
  }
  t.after(unload)
  let binding = { sessionId: agent.id, ctx: app.actx }
  const mount = () => {
    mountedCtx = createTestContext({
      includeClientServices: false,
      services: {
        locale: app.locale,
        slots: createTestSlotRegistry(),
        inputTriggers: app.inputTriggers,
        sessions: { binding: () => binding },
      },
    })
    plugin.apply(mountedCtx)
  }
  mount()
  const submit = async (args: string) => {
    await app.edit(`/acp-codex ${args}`)
    const outcome = await app.adjudicate()
    assert.ok(outcome && outcome !== 'handled' && 'claim' in outcome)
    return outcome.claim.submit(args, app.actx, [])
  }
  return { app, host, agent, injected, posts, mount, unload, route, submit, transport,
    replaceSession: () => { binding = { ...binding } } }
}

test('Web shows one native icon, localized action, stable alias and result per profile in all eight languages', async t => {
  const { app, host, posts, mount, unload } = webCommands(t)
  app.commandUi.register({ name: 'note', label: () => '记至边记部', available: () => true,
    ui: { kind: 'action', run: () => assert.fail('unexpected action') } })
  await app.edit('/')
  assert.equal(app.rows().find(row => row.highlighted)?.name, 'file')
  assert.equal(app.menu().groups.find(group => group.source === 'acp-agents')?.showGroupTitle, false)
  assert.equal(app.rows().length, 5)
  const names = profiles.map(p => `acp-${p.id}`).sort()
  await app.edit('/acp')
  for (const locale of locales) {
    await app.setLocale(locale === 'pt' ? 'pt-BR' : locale)
    const { commandMenu, command } = JSON.parse(readFileSync(new URL(`../locale/${locale}.json`, import.meta.url), 'utf8'))
    assert.deepEqual(app.rows().map(row => row.name), names)
    for (const { id, label } of profiles) {
      const row = app.rows().find(item => item.name === `acp-${id}`)!
      assert.equal(row.icon, primitives.IconAgentPresetOutlineRegular)
      assert.equal(row.label, commandMenu.title.replace('{profile}', label))
      assert.equal(row.description, commandMenu.description)
      assert.equal(row.hint, command.hint)
    }
    await app.edit(`/${commandMenu.title.replace('{profile}', 'Codex').replaceAll(' ', '')}`)
    assert.deepEqual(app.rows().map(item => item.name), ['acp-codex'])
    await app.edit('/acp')
  }
  await app.setLocale('zh')
  await app.edit('/委派')
  assert.deepEqual(app.rows().map(row => row.name), names)
  assert.equal(app.rows().at(-1)?.label, '委派给 Codex')
  for (const query of ['codex', 'CODEX', 'acp-codex', '委派给Codex']) {
    await app.edit(`/${query}`)
    assert.deepEqual(app.rows().map(row => row.name), ['acp-codex'])
  }
  for (const query of ['/后台', '正文 /acp', '/delegate']) {
    await app.edit(query)
    assert.deepEqual(app.rows(), [])
  }
  host.setLocale('de')
  await app.edit('/acp')
  unload()
  assert.deepEqual(app.rows(), [])
  mount()
  await app.edit('/委派')
  assert.deepEqual(app.rows().map(row => row.name), names)
  assert.deepEqual(posts, [])
  assert.equal(host.commands.size, 0)
})

test('Web picks, typed commands and restored drafts use a single text-only background submission', async t => {
  const { app, host, injected, posts, submit, agent, replaceSession } = webCommands(t)
  await app.edit('/委派')
  assert.equal(app.key('enter', true), 'pass')
  assert.equal(app.key('escape'), 'consumed')
  assert.equal(app.input.state.getSnapshot().draft, '/委派')
  for (const key of ['click', 'enter', 'tab', 'space']) {
    await app.edit(key === 'space' ? '/acp-codex' : '/codex')
    if (key === 'click') app.pick('acp-codex')
    else if (key === 'space') assert.equal(app.controller.onSpace(), true)
    else assert.equal(app.key(key), 'pick-highlighted')
    await app.flush()
    assert.equal(app.input.state.getSnapshot().draft, '/acp-codex ')
    assert.equal(app.claim?.hint, '<任务>')
  }
  const restored = await app.controller.resolveClaim('/acp-claude', new AbortController().signal)
  assert.equal(restored?.token, '/acp-claude ')
  for (const line of ['/委派给Codex review', '/acp-codex2 review', '/codex review', 'text /acp-codex review']) {
    await app.edit(line)
    assert.equal(await app.adjudicate(), undefined)
  }
  await app.edit('/acp-codex review', ['file'])
  const draft = app.input.state.getSnapshot()
  await assert.rejects(app.adjudicate(), /不接受附件/u)
  assert.deepEqual(app.input.state.getSnapshot(), draft)
  assert.deepEqual(posts, [])
  assert.match((await submit(''))?.text ?? '', /用法/u)
  const failure = await submit('--model=x inspect')
  assert.equal(failure.kind, 'error')
  assert.match(failure.text!, /不支持 --model/u)
  assert.doesNotMatch(failure.text!, /inspect/u)
  agent.session.header.delegationDepth = 1
  assert.equal((await submit('review')).kind, 'error')
  assert.equal(host.activationRequests.length, 0)
  assert.deepEqual(injected, [])
  agent.session.header.delegationDepth = 0
  const task = 'review\n  keep this indentation'
  const success = await submit(task)
  assert.equal(success.kind, 'success')
  assert.match(success.text!, /已启动 ACP Codex/u)
  assert.deepEqual(posts.at(-1), { id: 'codex', sessionId: agent.id, task, locale: 'zh' })
  assert.equal(host.activationRequests.length, 1)
  assert.equal(host.activationRequests[0]?.provider, 'acp:codex')
  assert.equal(host.activationRequests[0]?.parent, agent)
  assert.equal(injected.length, 1)
  assert.equal((await host.activityRows())[0]?.prompt, task)
  await app.setLocale('fr')
  assert.match((await restored!.submit('review', app.actx, [])).text!, /Claude Code/u)
  assert.equal(host.activationRequests.at(-1)?.provider, 'acp:claude')
  replaceSession()
  assert.equal((await restored!.submit('again', app.actx, [])).kind, 'error')
  assert.equal(host.activationRequests.length, 2)
  assert.deepEqual(app.requests, [])
})

test('Web uses custom labels and reports launch failures without copying the draft or leaking diagnostics', async t => {
  const { app, submit, unload, posts, host } = webCommands(t, {
    profiles: [{ id: 'codex', label: '本地代码助手', command: 'private-path' }],
  }, { startError: new AcpError('spawn', 'private diagnostic') })
  await app.edit('/代码助手')
  assert.deepEqual(app.rows().map(row => row.label), ['委派给 本地代码助手'])
  const result = await submit('private task')
  assert.equal(result.kind, 'error')
  assert.match(result.text!, /本地代码助手/u)
  assert.doesNotMatch(result.text!, /private/u)
  assert.match(host.warnings.at(-1)!, /private diagnostic/u)
  const chip = await app.controller.resolveClaim('/acp-codex', new AbortController().signal)
  assert.equal((await chip!.submit('other', {} as never, [])).kind, 'error')
  unload()
  const stale = await chip!.submit('stale', app.actx, [])
  assert.equal(stale.kind, 'error')
  assert.match(stale.text!, /暂不可用/u)
  assert.equal(posts.length, 1)
})

test('Web hides disabled profiles but refuses their direct and persisted commands without sending chat', async t => {
  const { app, posts, submit } = webCommands(t, { maxDepth: 0 })
  await app.edit('/acp')
  assert.deepEqual(app.rows(), [])
  assert.equal((await submit('task')).kind, 'error')
  for (const token of ['/acp-codex', '/acp-deleted']) {
    const restored = await app.controller.resolveClaim(token, new AbortController().signal)
    assert.equal((await restored!.submit('review', app.actx, [])).kind, 'error')
  }
  assert.deepEqual(posts, [])
})

test('Web catalog errors block exact submissions, and a lost response never retries a launch', async t => {
  const { app, posts, transport, host, submit } = webCommands(t, {}, { hasCommands: false }, true)
  await app.edit('/acp-codex task')
  await assert.rejects(app.adjudicate(), /ACP 命令暂不可用/u)
  assert.equal(app.input.state.getSnapshot().draft, '/acp-codex task')
  assert.deepEqual(posts, [])
  transport.offline = false
  transport.loseReceipt = true
  const failed = await submit('review')
  assert.equal(failed.kind, 'error')
  assert.match(failed.text!, /活动记录/u)
  assert.equal(posts.length, 1)
  assert.equal(host.activationRequests.length, 1)
})

test('Web route exposes only menu metadata and rejects unknown profiles, conflicts and stale sessions', async t => {
  const { app, host, route, agent } = webCommands(t, {}, { conflicts: ['acp-claude'] })
  await app.edit('/acp')
  assert.equal(app.rows().filter(row => row.name === 'acp-claude').length, 1)
  assert.equal(app.rows().find(row => row.name === 'acp-claude')?.description, 'Other plugin')
  const url = `https://example.invalid${route.path}?sessionId=${agent.id}`
  const res = await route.fetch(new Request(url))
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await res.json(), profiles.filter(p => p.id !== 'claude').map(({ id, label }) => ({ id, label, enabled: true })))
  const post = (args = {}) => route.fetch(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: agent.id, id: 'codex', locale: 'zh', task: 'inspect', ...args }) }))
  assert.equal((await post({ command: 'unexpected' })).status, 400)
  assert.equal((await post({ id: 'removed' })).status, 404)
  assert.equal((await post({ sessionId: 'other' })).status, 409)
  assert.equal((await post({ id: 'claude' })).status, 409)
  host.disposeEffects()
  assert.equal(host.routes.has(route.path), false)
  assert.equal((await post()).status, 503)
  assert.equal(host.activationRequests.length, 0)
})

test('all eight dictionaries have the same keys and placeholders before any locale fallback', () => {
  const dicts = Object.fromEntries(locales.map(locale => {
    const path = new URL(`../locale/${locale}.json`, import.meta.url)
    return [locale, JSON.parse(readFileSync(path, 'utf8')).command as Record<string, string>]
  }))
  assertEightLocaleParity(dicts)
  for (const locale of locales) {
    assert.deepEqual(commandMessages(locale), dicts[locale])
  }
})

test('standalone host catalog exposes one leading row per profile and refreshes all eight languages', async t => {
  const host = fakeHostContext()
  apply(host.ctx as never, { profiles })
  t.after(host.disposeEffects)
  const app = createCommandTest({
    locale: 'zh',
    catalog: () => [{ name: 'file', description: 'File' }, ...host.commands.values()],
  })
  t.after(app.dispose)
  app.commandUi.register({
    name: 'notes', label: () => '笔记', available: () => true,
    ui: { kind: 'action', run: () => assert.fail('unexpected action') },
  })
  await app.edit('/')
  assert.equal(app.rows().find(row => row.highlighted)?.name, 'file')
  assert.equal(app.rows().find(row => row.name === 'acp-codex')?.hint, '<task>', 'automatic host fallback')
  for (const locale of locales) {
    host.setLocale(locale === 'pt' ? 'pt-BR' : locale)
    await app.setLocale(locale)
    await app.refreshCatalog()
    await app.edit('/acp')
    const messages = commandMessages(locale)
    assert.equal(app.rows().length, profiles.length)
    for (const { id, label } of profiles) {
      const name = `acp-${id}`
      const row = app.rows().find(item => item.name === name)
      assert.ok(row, `${locale} /${name}`)
      const vars = { profile: label, command: `/${name}`, agent: 'agent-1' }
      assert.equal(row.description, formatTemplate(messages.description, vars))
      assert.equal(row.hint, messages.hint)
      const handler = host.commands.get(name)!.handler
      const run = (rawInput: string) => handler(makeInvocation({ commandId: `${locale}-${id}`, rawInput }) as never)
      const before = host.activationRequests.length
      const usage = formatTemplate(messages.usage, { ...vars, hint: messages.hint })
      assert.deepEqual(await run(' '), { kind: 'error', text: formatTemplate(messages.empty, { ...vars, usage }) })
      const guidance = formatTemplate(messages.option, { ...vars, option: '--wait', tool: 'ask_acp' })
      assert.deepEqual(await run('--wait'), { kind: 'error', text: `${guidance}\n\n/${name} --wait` })
      assert.equal(host.activationRequests.length, before)
      assert.deepEqual(await run('review'), { kind: 'success', text: formatTemplate(messages.started, vars) })
      assert.equal(host.activationRequests.length, before + 1)
      assert.equal(host.activationRequests.at(-1)?.provider, `acp:${id}`)
    }
  }
  host.setLocale('zh-CN')
  await app.setLocale('zh')
  await app.refreshCatalog()
  await app.edit('/委派')
  assert.deepEqual(app.rows(), [], 'native search excludes host descriptions')
  await app.edit('/claude')
  assert.deepEqual(app.rows().map(row => row.name), ['acp-claude'])
  await app.edit('正文 /acp')
  assert.deepEqual(app.rows(), [])
  host.setLocale('xx')
  await app.flush() // commands/change follows the deferred settings read.
  await app.refreshCatalog()
  await app.edit('/acp')
  assert.deepEqual(app.rows().map(row => row.hint), profiles.map(() => '<task>'))
  host.disposeEffects()
  await app.refreshCatalog()
  await app.edit('/')
  assert.deepEqual(app.rows().map(row => row.name), ['file', 'notes'])
})

test('standalone host picks, restoration, attachment refusal and direct submission reach only the intended command', async t => {
  const host = fakeHostContext({ localePreference: 'zh' })
  apply(host.ctx as never, { profiles, toolName: 'custom_acp' })
  t.after(host.disposeEffects)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const registry = new CommandRuntime(ctx)
  for (const command of host.commands.values()) registry.register(command)
  const injected: unknown[] = []
  const events: { type: string, data: Record<string, unknown> }[] = []
  const { agent } = makeInvocation({}, injected)
  Object.assign(agent.session, {
    append(type: string, data: Record<string, unknown>) { events.push({ type, data }) },
  })
  const app = createCommandTest({
    locale: 'zh', catalog: () => registry.list(agent as never),
    async execute({ line, attachments }) {
      const execution = await registry.execute(agent as never, line, attachments, new AbortController().signal)
      return execution?.result
    },
  })
  t.after(app.dispose)
  await app.edit('/codex')
  assert.equal(app.key('enter', true), 'pass')
  assert.equal(app.key('escape'), 'consumed')
  assert.equal(app.input.state.getSnapshot().draft, '/codex')
  for (const key of ['tab', 'enter', 'click', 'space']) {
    await app.edit('')
    await app.edit('/acp-codex')
    if (key === 'click') app.pick('acp-codex')
    else if (key === 'space') assert.equal(app.controller.onSpace(), true)
    else assert.equal(app.key(key), 'pick-highlighted')
    await app.flush()
    assert.equal(app.input.state.getSnapshot().draft, '/acp-codex ')
    assert.equal(app.claim?.hint, '<任务>')
  }
  const restored = await app.controller.resolveClaim('/acp-claude', new AbortController().signal)
  assert.equal(restored?.token, '/acp-claude ')
  await app.edit('/acp-codex task', ['image'])
  const draft = app.input.state.getSnapshot()
  await assert.rejects(app.adjudicate(), /不接受附件/u)
  assert.deepEqual(app.input.state.getSnapshot(), draft)
  assert.deepEqual(app.requests, [])
  const submit = async (args: string) => {
    await app.edit(`/acp-codex ${args}`)
    const outcome = await app.adjudicate()
    assert.ok(outcome && outcome !== 'handled' && 'claim' in outcome)
    // DSH acknowledges admission even for a logged handler error without attachments.
    assert.equal((await outcome.claim.submit(args, app.actx, [])).kind, 'success')
    return app.results.at(-1)
  }
  assert.match((await submit(''))?.text ?? '', /用法/u)
  for (const args of ['--model=x task', '--wait', '--effort high', '  --cwd\t. task']) {
    const result = await submit(args)
    assert.equal(result?.kind, 'error')
    assert.match(result?.text ?? '', /不支持 --\w+.*custom_acp/u)
    assert.ok(result?.text?.endsWith(`\n\n/acp-codex ${args.trim()}`))
  }
  assert.equal(host.activationRequests.length, 0)
  assert.deepEqual(injected, [])
  const task = '--modeling\n解释 --wait 和 --cwd 的含义'
  assert.equal((await submit(task))?.kind, 'success')
  assert.equal(host.activationRequests.length, 1)
  assert.equal(host.activationRequests[0]?.provider, 'acp:codex')
  assert.equal(injected.length, 1)
  assert.equal(app.requests.at(-1)?.line, `/acp-codex ${task}`)
  assert.deepEqual(events.map(e => e.type), app.requests.flatMap(() => ['command/run', 'command/done']))
  assert.ok(events.every(e => !('args' in e.data)))
  assert.deepEqual(events.filter(e => e.type === 'command/done').map(e => e.data.text), app.results.map(r => r.text))
})

test('startup failures show localized guidance and keep technical diagnostics in the host log', async () => {
  for (const stage of ['spawn', 'configuration', 'session', 'initialize'] as const) {
    const host = fakeHostContext({ localePreference: 'zh', startError: new AcpError(stage, 'internal diagnostic') })
    apply(host.ctx as never, { profiles })
    const injected: unknown[] = []
    const rawInput = 'check {profile}\n  preserve indentation'
    const result = await host.commands.get('acp-claude')!.handler(makeInvocation({ rawInput }, injected) as never)
    const template = commandMessages('zh')[stage === 'initialize' ? 'session' : stage]
    assert.deepEqual(result, { kind: 'error', text: `${template.replace('{profile}', 'Claude Code')}\n\n/acp-claude ${rawInput}` })
    assert.match(host.warnings.at(-1) ?? '', /internal diagnostic/u)
    assert.deepEqual(injected, [])
    host.disposeEffects()
  }
})

test('cancellation and startup timeout retain the launch language and warn on uncertain cleanup', async t => {
  const initializing = Promise.withResolvers<void>()
  const fake = createFakeAcp({
    onInitialize: initializing.resolve, silentSessionNew: true, waitForExitError: new Error('internal diagnostic'),
  })
  const host = fakeHostContext({ localePreference: 'zh', spawn: spec => fake.spawn(spec as never) })
  apply(host.ctx as never, { profiles, timeoutMs: 40 })
  t.after(host.disposeEffects)
  const command = host.commands.get('acp-codex')!
  const cancelled = await command.handler(makeInvocation({ signal: AbortSignal.abort() }) as never)
  assert.deepEqual(cancelled, { kind: 'error', text: '已取消启动 Codex。\n\n/acp-codex Check module concurrency' })
  assert.equal(host.activationRequests.length, 0)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const pending = command.handler(makeInvocation() as never)
  await initializing.promise
  host.setLocale('fr')
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(40)
  const result = await pending
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Codex.*40 毫秒.*进程可能仍在运行/u)
  assert.doesNotMatch(result.text, /internal diagnostic/u)
  assert.equal(host.commands.get('acp-codex')?.input?.hint, '<tâche>')
  assert.equal(host.activationRequests.length, 1)
  assert.equal(fake.recorded.some(call => call.method === 'session/prompt'), false)
})

test('real Cordis switches between the host registry and Web only while all Web dependencies are live', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const host = fakeHostContext()
  ctx.provide('commands', host.ctx.commands)
  ctx.provide('connection', host.ctx.connection)
  ctx.provide('webApp', {})
  ctx.provide('agents', host.ctx.agents)
  const fork = await ctx.plugin(scope => { registerProfileCommands(scope, { profiles, maxDepth: 1 } as never) })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  await flush()
  assert.equal(host.commands.size, 3)
  assert.equal(host.routes.size, 0)
  const drop = ctx.provide('sessionController', host.ctx.sessionController)
  await flush()
  assert.equal(host.commands.size, 0)
  assert.equal(host.routes.size, 1)
  drop()
  await flush()
  assert.equal(host.commands.size, 3)
  assert.equal(host.routes.size, 0)
  ctx.provide('sessionController', host.ctx.sessionController)
  await flush()
  assert.equal(host.commands.size, 0)
  assert.equal(host.routes.size, 1)
  await fork.dispose()
  await flush()
  assert.equal(host.commands.size, 0)
  assert.equal(host.routes.size, 0)
})

test('mounts on real Cordis without commands, activates when commands arrives, and unregisters on dispose', async () => {
  const ctx = new Context()
  const registeredProviders: string[] = []
  const registeredTools: string[] = []
  const activeCommands = new Map<string, CommandDefinition>()
  let unregisteredCount = 0

  ctx.provide('subagents', {
    registerProvider(provider: { name: string }) {
      registeredProviders.push(provider.name)
      return () => {}
    },
  })
  ctx.provide('subprocess', { spawn: () => { throw new Error('unused') } })
  ctx.provide('tools', {
    include(registry: { getAll(): readonly { name: string }[] }) {
      for (const definition of registry.getAll()) registeredTools.push(definition.name)
      return () => {}
    },
  })

  const fork = await ctx.plugin(bundle as never, {
    profiles: [
      { id: 'codex', label: 'Codex', command: 'codex' },
      { id: 'claude', label: 'Claude Code', command: 'claude' },
    ],
  })

  assert.deepEqual(registeredProviders, ['acp:codex', 'acp:claude'])
  assert.deepEqual(registeredTools, ['ask_acp'])
  assert.equal(activeCommands.size, 0)

  ctx.provide('commands', {
    register(definition: CommandDefinition) {
      activeCommands.set(definition.name, definition)
      return () => {
        unregisteredCount += 1
        activeCommands.delete(definition.name)
      }
    },
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual([...activeCommands.keys()], ['acp-codex', 'acp-claude'])

  await fork.dispose()
  assert.equal(activeCommands.size, 0)
  assert.equal(unregisteredCount, 2)
  await ctx.fiber.dispose()
})
