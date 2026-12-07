import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createFakeAcp } from '../fixtures/fake-agent.mts'
import * as bundle from '../index.js'
import { apply, inject } from '../index.js'
import {
  COMMAND_PREFIX,
  commandMessages,
  commandTaskTitle,
  formatTemplate,
  profileCommandName,
} from '../lib/command.js'
import type { CommandDefinition, CommandResult } from '@deepseek-ai/dsh-commands'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'

interface FakeContextOptions {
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
      if (deps.includes('commands') && options.hasCommands !== false) {
        callback(ctx)
      } else if (deps.includes('connection')) {
        callback(ctx)
      }
    },
    commands: commandsService,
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
  assert.equal(codex.recordInput, undefined)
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
  assert.equal(host.activationRequests.length, 0)

  const runtimeDepthResult = await codex.handler(makeInvocation({ rawInput: 'review', runtimeDepth: 1 }) as never)
  assert.equal(runtimeDepthResult.kind, 'error')
  assert.match(runtimeDepthResult.text, /depth 1/u)
  assert.equal(host.activationRequests.length, 0)

  const failResult = await codex.handler(makeInvocation({ commandId: 'cmd-fail', rawInput: 'review' }) as never)
  assert.equal(failResult.kind, 'error')
  assert.match(failResult.text, /Codex/u)
  assert.match(failResult.text, /command not found/u)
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

test('all 8 locales provide complete command templates supporting profile, agent, and command placeholders', () => {
  for (const locale of ['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru']) {
    const messages = commandMessages(locale)
    for (const [key, value] of Object.entries(messages)) {
      assert.equal(typeof value, 'string', `${locale}.${key} should be a string`)
      assert.notEqual(value.trim(), '', `${locale}.${key} should be non-empty`)
    }
    const rendered = formatTemplate(messages.started, {
      profile: 'Codex',
      agent: 'agent-9',
      command: '/acp-codex',
    })
    assert.match(rendered, /Codex/u)
    assert.match(rendered, /agent-9/u)
  }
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
