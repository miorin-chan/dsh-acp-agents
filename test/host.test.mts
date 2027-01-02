import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import { acpSettingsDomain } from '../lib/dsh/sessions/runtime-settings.js'
import { conversationDomain } from '../lib/dsh/sessions/schema.js'
import { createFakeAcp } from '../fixtures/fake-agent.mts'

function fakeContext(spawn?: (spec: unknown) => unknown) {
  const providers = new Map<string, { name: string, capabilities: Record<string, boolean>, start: (req: unknown) => Promise<{ id: string, result: Promise<unknown>, dispose: () => Promise<void> }> }>()
  const tools: { get(name: string, scope?: unknown): unknown; getAll(scope?: unknown): readonly unknown[] }[] = []
  const warnings: string[] = []
  const activationRequests: Record<string, unknown>[] = []
  const ctx = {
    inject() {}, // These tests exercise delegation with the optional Web services absent.
    logger: { warn: (message: string) => { warnings.push(message) } },
    subagents: {
      registerProvider(provider: { name: string, capabilities: Record<string, boolean>, start: (req: unknown) => Promise<{ id: string, result: Promise<unknown>, dispose: () => Promise<void> }> }) {
        providers.set(provider.name, provider)
        return () => {}
      },
      async startActivation(request: Record<string, unknown>) {
        activationRequests.push(request)
        const provider = providers.get(String(request.provider))
        assert.ok(provider !== undefined, `missing provider ${String(request.provider)}`)
        assert.equal('agentOptions' in request, false, 'external ACP provider must not receive host agentOptions')
        const run = await provider.start({
          cwd: '/tmp/acp-workspace',
          prompt: request.prompt,
          parent: request.parent,
          signal: request.signal,
        })
        return {
          childId: run.id,
          name: 'agent-1',
          result: run.result,
          dispose: () => run.dispose(),
        }
      },
    },
    tools: {
      include(registry: { get(name: string, scope?: unknown): unknown; getAll(scope?: unknown): readonly unknown[] }) {
        tools.push(registry)
        return () => {}
      },
    },
    subprocess: {
      spawn: spawn ?? (() => {
        throw new Error('not used in registration test')
      }),
    },
  }
  return { ctx, providers: () => [...providers.values()], tools, warnings, activationRequests }
}

test('registers one provider per profile with agentOptions:false and omits ask_acp by default', () => {
  const { ctx, providers, tools, warnings } = fakeContext()
  apply(ctx as never, {
    profiles: [
      { id: 'opencode', command: 'opencode', args: ['acp'] },
      { id: 'codex', command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'], permission: 'allow' },
    ],
  })
  assert.equal(warnings.length, 0)
  assert.equal(providers().length, 2)
  assert.deepEqual(providers().map((provider) => provider.name), ['acp:opencode', 'acp:codex'])
  assert.deepEqual(providers()[0]?.capabilities, {
    agentOptions: false,
    agentPreset: false,
    depthLimit: false,
  })
  assert.equal(tools.length, 0)
})

test('registers the ask_acp tool when delegation is enabled', () => {
  const { ctx, providers, tools, warnings } = fakeContext()
  apply(ctx as never, {
    delegation: true,
    profiles: [
      { id: 'opencode', command: 'opencode', args: ['acp'] },
      { id: 'codex', command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'], permission: 'allow' },
    ],
  })
  assert.equal(warnings.length, 0)
  assert.equal(providers().length, 2)
  assert.equal(tools.length, 1)
  const [registry] = tools
  assert.equal((registry?.get('ask_acp') as { name: string } | undefined)?.name, 'ask_acp')
  assert.equal((registry?.get('ask_acp', { session: { header: {} } }) as { name: string } | undefined)?.name, 'ask_acp')
  assert.equal(registry?.get('ask_acp', { session: { header: { delegationDepth: 1 } } }), undefined)
  assert.deepEqual(registry?.getAll({ presetId: 'default' }), [])
})

test('stays inert with no profiles and logs the configured toolName only when delegation is enabled', async () => {
  const quiet = fakeContext()
  apply(quiet.ctx as never, { profiles: [], toolName: 'ask_vendor' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(quiet.providers().length, 0)
  assert.equal(quiet.tools.length, 0)
  assert.equal(quiet.warnings.length, 0)

  const { ctx, providers, tools, warnings } = fakeContext()
  apply(ctx as never, { delegation: true, profiles: [], toolName: 'ask_vendor' })
  assert.equal(warnings.length, 0, 'startup warnings wait for stored settings to hydrate')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(providers().length, 0)
  assert.equal(tools.length, 0)
  assert.match(warnings[0] ?? '', /no profiles configured; the ask_vendor tool is not registered/u)
})

test('skips the tool when maxDepth is 0 and logs the configured toolName only when delegation is enabled', async () => {
  const quiet = fakeContext()
  apply(quiet.ctx as never, {
    maxDepth: 0,
    toolName: 'ask_vendor',
    profiles: [{ id: 'opencode', command: 'opencode', args: ['acp'] }],
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(quiet.providers().length, 1)
  assert.equal(quiet.tools.length, 0)
  assert.equal(quiet.warnings.length, 0)

  const { ctx, providers, tools, warnings } = fakeContext()
  apply(ctx as never, {
    delegation: true,
    maxDepth: 0,
    toolName: 'ask_vendor',
    profiles: [{ id: 'opencode', command: 'opencode', args: ['acp'] }],
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(providers().length, 1)
  assert.equal(tools.length, 0)
  assert.match(warnings[0] ?? '', /maxDepth is 0; the ask_vendor tool is not registered/u)
})

test('startup warnings use hydrated custom profiles from acp_settings', async () => {
  const { ctx, warnings } = fakeContext()
  const storageDomain = {
    async open() {
      return {
        table: () => ({
          get: (key: string) => (key === 'overrides'
            ? { customProfiles: { stored: { id: 'stored', label: 'Stored', command: 'stored', args: [], env: {}, sessionOptions: {}, permission: 'reject' } } }
            : undefined),
          async put() {},
          async delete() {},
        }),
        async close() {},
      }
    },
  }
  apply({ ...ctx, get: (name: string) => (name === 'storageDomain' ? storageDomain : undefined) } as never, { delegation: true, profiles: [] })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(warnings, [])
})

test('registers the depth-gated tool when subagents may delegate', () => {
  const { ctx, tools } = fakeContext()
  apply(ctx as never, {
    delegation: true,
    maxDepth: 2,
    profiles: [{ id: 'opencode', command: 'opencode', args: ['acp'] }],
  })
  assert.equal(tools.length, 1)
  const [registry] = tools
  assert.equal((registry?.get('ask_acp', { session: { header: { delegationDepth: 1 } } }) as { name: string } | undefined)?.name, 'ask_acp')
  assert.equal(registry?.get('ask_acp', { session: { header: { delegationDepth: 2 } } }), undefined)
})

test('reports a preset mode fallback to ask_acp without modifying the child answer', async () => {
  const fake = createFakeAcp({
    configOptions: [{ id: 'mode', type: 'select', currentValue: 'plan', options: [{ value: 'default' }, { value: 'plan' }] }],
    onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } })
      return 'end_turn'
    },
  })
  const { ctx, tools } = fakeContext(spec => fake.spawn(spec as never))
  apply(ctx as never, { delegation: true, profiles: [{ id: 'other', command: 'fake', presetMode: 'auto' }] })
  const tool = tools[0]?.get('ask_acp') as {
    execute(args: unknown, exec: unknown): Promise<Record<string, unknown>>
    output: { render(args: unknown, result: unknown): { text: string }[] }
  }
  const result = await tool.execute({ profile: 'other', prompt: 'test', wait: true }, {
    agent: { session: { header: {} } }, signal: new AbortController().signal,
  })
  assert.equal(result.text, 'reply')
  assert.match(tool.output.render({}, result).map(part => part.text).join(''), /auto.*default.*reply/su)
})

test('passes concurrent per-call model and effort overrides privately without host agentOptions', async () => {
  const selected: { configId: string, value: string }[] = []
  const fake = createFakeAcp({
    configOptions: [
      { id: 'model', category: 'model', type: 'select', options: [{ value: 'm1' }, { value: 'm2' }] },
      { id: 'effort', category: 'thought_level', type: 'select', options: [{ value: 'low' }, { value: 'high' }] },
    ],
    onSetConfig(params) {
      selected.push({ configId: String(params.configId), value: String(params.value) })
      return undefined
    },
    onPrompt(params, api) {
      const prompt = (params.prompt as { text?: string }[])[0]?.text ?? ''
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply:${prompt.split('\n')[0]}` } })
      return 'end_turn'
    },
  })
  const { ctx, tools, activationRequests } = fakeContext((spec) => fake.spawn(spec as never))
  apply(ctx as never, {
    delegation: true,
    profiles: [{ id: 'codex', command: 'fake-codex', model: 'm1', effort: 'low', sessionOptions: { model: 'm1', effort: 'low' } }],
  })
  const definition = tools[0]?.get('ask_acp') as { execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }
  const exec = { agent: { session: { header: {} } }, signal: new AbortController().signal }
  const [first, second] = await Promise.all([
    definition.execute({ profile: 'codex', prompt: 'one', model: 'm2', effort: 'high', wait: true }, exec),
    definition.execute({ profile: 'codex', prompt: 'two', wait: true }, exec),
  ])
  assert.deepEqual([first.model, first.effort, first.text], ['m2', 'high', 'reply:one'])
  assert.deepEqual([second.model, second.effort, second.text], ['m1', 'low', 'reply:two'])
  assert.equal(activationRequests.length, 2)
  assert.equal(selected.length, 4)
  assert.ok(selected.some((item) => item.configId === 'model' && item.value === 'm2'))
  assert.ok(selected.some((item) => item.configId === 'effort' && item.value === 'high'))
  assert.ok(selected.some((item) => item.configId === 'model' && item.value === 'm1'))
  assert.ok(selected.some((item) => item.configId === 'effort' && item.value === 'low'))
})

function stripJsComments(source: string): string {
  let out = ''
  let state: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' = 'code'
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    const next = source[i + 1]
    if (state === 'line') {
      if (ch === '\n') {
        state = 'code'
        out += ch
      }
      continue
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code'
        i++
        out += '  '
      } else if (ch === '\n') {
        out += '\n'
      }
      continue
    }
    if (state === 'single' || state === 'double' || state === 'template') {
      out += ch
      if (ch === '\\' && next !== undefined) {
        out += next
        i++
      } else if (
        (state === 'single' && ch === "'")
        || (state === 'double' && ch === '"')
        || (state === 'template' && ch === '`')
      ) {
        state = 'code'
      }
      continue
    }
    if (ch === '/' && next === '/') {
      state = 'line'
      i++
      continue
    }
    if (ch === '/' && next === '*') {
      state = 'block'
      i++
      continue
    }
    if (ch === "'") state = 'single'
    else if (ch === '"') state = 'double'
    else if (ch === '`') state = 'template'
    out += ch
  }
  return out
}

test('built host and lib artifacts contain no runtime @deepseek-ai/* imports and preserve conversationDomain shape', () => {
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const libDir = join(pkgRoot, 'lib')
  const artifacts = [
    'index.js',
    ...readdirSync(libDir)
      .filter((entry) => entry.endsWith('.js'))
      .sort()
      .map((entry) => `lib/${entry}`),
  ]
  const runtimeImportPattern = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]@deepseek-ai\/[^'"]+['"]/g
  for (const relPath of artifacts) {
    const code = stripJsComments(readFileSync(join(pkgRoot, relPath), 'utf8'))
    const matches = [...code.matchAll(runtimeImportPattern)].map((match) => match[0])
    assert.deepEqual(matches, [], `${relPath} must not contain runtime @deepseek-ai/* imports`)
  }

  assert.equal(conversationDomain.name, 'acp_session')
  assert.equal(conversationDomain.version, 2)
  assert.equal(conversationDomain.layout, 'per-record')
  assert.equal(conversationDomain.invalidRecords, 'backup-and-skip')
  const schema = conversationDomain.tables.conversations.valueSchema
  assert.equal(typeof schema.safeParse, 'function')

  assert.equal(schema.safeParse({}).success, false)
  assert.equal(schema.safeParse({
    id: 'conv-1',
    profileId: 'codex',
    profileLabel: 'Codex',
    title: 'Test conversation',
    cwd: '/tmp/workspace',
    createdAt: 1,
    updatedAt: 1,
    revision: 0,
    status: 'idle',
    configOptions: [],
  }).success, true)

  assert.equal(acpSettingsDomain.name, 'acp_settings')
  assert.equal(acpSettingsDomain.version, 1)
  assert.equal(acpSettingsDomain.layout, 'single')
  const settingsSchema = acpSettingsDomain.tables.settings.valueSchema
  assert.equal(typeof settingsSchema.safeParse, 'function')
  const legacyParsed = settingsSchema.safeParse({ sessions: false, collapsedNewButton: false, sessionIdleTimeoutMs: 60_000 })
  assert.equal(legacyParsed.success, true)
  assert.equal('collapsedNewButton' in legacyParsed.data, false)
  assert.equal(legacyParsed.data.sessions, false)
  assert.equal(legacyParsed.data.sessionIdleTimeoutMs, 60_000)
  assert.equal(settingsSchema.safeParse({ sessionIdleTimeoutMs: -1 }).success, false)
})

test('dynamically syncs providers and the ask_acp tool enum when agents are added, edited, disabled or re-enabled', async () => {
  const providers = new Map<string, { name: string; start: (req: unknown) => Promise<{ id: string; result: Promise<unknown>; dispose: () => Promise<void> }> }>()
  const includedRegistries: { get(name: string, scope?: unknown): unknown; getAll(scope?: unknown): readonly unknown[] }[] = []
  let includeCount = 0
  const routes = new Map<string, { fetch: (req: Request) => Promise<Response> }>()
  const spawnedSpecs: { argv: readonly string[]; cwd?: string }[] = []
  const disposers: (() => void)[] = []

  const fake = createFakeAcp({
    onPrompt: (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok-from-dynamic' } })
      return 'end_turn'
    },
  })

  const ctx: Record<string, unknown> = {
    effect(fn: () => (() => void) | void) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
    },
    inject(deps: readonly string[], fn: (scope: Record<string, unknown>) => void) {
      if (deps.includes('connection')) {
        fn({
          ...ctx,
          connection: {
            fetch: {
              register(route: { path: string; fetch: (req: Request) => Promise<Response> }) {
                routes.set(route.path, route)
                return async () => { routes.delete(route.path) }
              },
            },
          },
        })
      }
    },
    logger: { warn: () => {}, debug: () => {} },
    subagents: {
      registerProvider(provider: { name: string; start: (req: unknown) => Promise<{ id: string; result: Promise<unknown>; dispose: () => Promise<void> }> }) {
        providers.set(provider.name, provider)
        return () => { providers.delete(provider.name) }
      },
      async startActivation(request: Record<string, unknown>) {
        const provider = providers.get(String(request.provider))
        assert.ok(provider !== undefined, `missing provider ${String(request.provider)}`)
        const run = await provider.start({
          cwd: '/tmp/acp-workspace',
          prompt: request.prompt,
          parent: request.parent,
          signal: request.signal,
        })
        return { childId: run.id, name: 'agent-1', result: run.result, dispose: () => run.dispose() }
      },
    },
    tools: {
      include(registry: { get(name: string, scope?: unknown): unknown; getAll(scope?: unknown): readonly unknown[] }) {
        includeCount += 1
        includedRegistries.push(registry)
        return () => {
          const idx = includedRegistries.indexOf(registry)
          if (idx >= 0) includedRegistries.splice(idx, 1)
        }
      },
    },
    subprocess: {
      spawn: (spec: { argv: readonly string[]; cwd?: string }) => {
        spawnedSpecs.push(spec)
        return fake.spawn(spec as never)
      },
    },
  }

  // Start completely empty: no providers or ask_acp tool.
  apply(ctx as never, { profiles: [] })
  assert.equal(providers.size, 0)
  assert.equal(includedRegistries.length, 0)

  const settingsRoute = routes.get('/api/acp-agents/settings')
  assert.ok(settingsRoute !== undefined)

  // Dynamically add an agent via settings API; ask_acp stays unregistered while delegation defaults to false.
  const addRes = await settingsRoute.fetch(new Request('http://dsh.local/api/acp-agents/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      upsertProfile: { id: 'opencode', label: 'OpenCode', command: 'opencode', args: ['acp'] },
    }),
  }))
  assert.equal(addRes.status, 200)
  assert.deepEqual([...providers.keys()], ['acp:opencode'])
  assert.equal(includedRegistries.length, 0)
  assert.equal(includeCount, 0)

  // Enabling delegation exposes ask_acp immediately with the active profile enum.
  const enableDelegationRes = await settingsRoute.fetch(new Request('http://dsh.local/api/acp-agents/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ delegation: true }),
  }))
  assert.equal(enableDelegationRes.status, 200)
  assert.equal(includedRegistries.length, 1)
  assert.equal(includeCount, 1)
  const toolAfterAdd = includedRegistries[0]!.get('ask_acp') as {
    parameters: { properties: { profile: { enum: string[] } } }
    execute: (args: unknown, exec: unknown) => Promise<{ text: string }>
  }
  assert.deepEqual(toolAfterAdd.parameters.properties.profile.enum, ['opencode'])

  // Editing args/label without changing active IDs keeps the exact ToolDefinition identity (no churn).
  const editRes = await settingsRoute.fetch(new Request('http://dsh.local/api/acp-agents/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      upsertProfile: { id: 'opencode', label: 'OpenCode v2', command: 'opencode-v2', args: ['acp', '--fast'] },
    }),
  }))
  assert.equal(editRes.status, 200)
  assert.equal(includeCount, 1, 'non-ID edit must not churn ask_acp tool inclusion')
  assert.equal(includedRegistries[0]!.get('ask_acp'), toolAfterAdd)

  // Executing ask_acp uses the updated command/args live.
  const execResult = await toolAfterAdd.execute(
    { profile: 'opencode', prompt: 'hello', wait: true },
    { agent: { session: { header: {} } }, signal: new AbortController().signal },
  )
  assert.equal(execResult.text, 'ok-from-dynamic')
  assert.deepEqual(spawnedSpecs.at(-1)?.argv, ['opencode-v2', 'acp', '--fast'])

  // Turning delegation off removes ask_acp while keeping the provider registered and rejects stale calls.
  const disableDelegationRes = await settingsRoute.fetch(new Request('http://dsh.local/api/acp-agents/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ delegation: false }),
  }))
  assert.equal(disableDelegationRes.status, 200)
  assert.equal(includedRegistries.length, 0)
  assert.deepEqual([...providers.keys()], ['acp:opencode'])
  await assert.rejects(
    toolAfterAdd.execute(
      { profile: 'opencode', prompt: 'hello', wait: true },
      { agent: { session: { header: {} } }, signal: new AbortController().signal },
    ),
    /ask_acp is disabled/u,
  )

  // Turning delegation back on restores ask_acp cleanly.
  const reenableDelegationRes = await settingsRoute.fetch(new Request('http://dsh.local/api/acp-agents/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ delegation: true }),
  }))
  assert.equal(reenableDelegationRes.status, 200)
  assert.equal(includedRegistries.length, 1)

  // Disabling the only agent unregisters provider and tool cleanly.
  const disableRes = await settingsRoute.fetch(new Request('http://dsh.local/api/acp-agents/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profiles: { opencode: { enabled: false } } }),
  }))
  assert.equal(disableRes.status, 200)
  assert.equal(providers.size, 0)
  assert.equal(includedRegistries.length, 0)

  // Re-enabling restores provider and tool.
  const enableRes = await settingsRoute.fetch(new Request('http://dsh.local/api/acp-agents/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profiles: { opencode: { enabled: true } } }),
  }))
  assert.equal(enableRes.status, 200)
  assert.deepEqual([...providers.keys()], ['acp:opencode'])
  assert.equal(includedRegistries.length, 1)

  for (const dispose of disposers) dispose()
})

test('forwards merged global+profile mcpServers and workspace additionalDirectories to delegated runs', async () => {
  const routes = new Map<string, { fetch: (req: Request) => Promise<Response> }>()
  const providers = new Map<string, { start: (req: unknown) => Promise<{ id: string; result: Promise<unknown>; dispose: () => Promise<void> }> }>()
  const included: { get(name: string, scope?: unknown): unknown }[] = []
  const disposers: (() => void)[] = []
  const fake = createFakeAcp({
    mcpCapabilities: { http: true },
    sessionCapabilities: { additionalDirectories: true },
    onPrompt: (_params, api) => {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      return 'end_turn'
    },
  })
  const wsRegistry = {
    list: () => [{ id: 'ws-1', defaultEnvironmentId: 'env-1' }],
    environments: {
      mainDirectory: (envId: string) => {
        if (envId !== 'env-1') throw new Error('unknown env')
        return '/tmp/acp-workspace'
      },
      get: (envId: string) => envId === 'env-1'
        ? {
            resources: [
              { kind: 'dir', path: '/tmp/acp-workspace' },
              { kind: 'dir', path: '/tmp/sibling-root' },
            ],
          }
        : undefined,
    },
  }
  const ctx: Record<string, unknown> = {
    effect(fn: () => (() => void) | void) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
    },
    get: (name: string) => (name === 'workspaceRegistry' ? wsRegistry : undefined),
    inject(deps: readonly string[], fn: (scope: Record<string, unknown>) => void) {
      if (deps.includes('connection')) {
        fn({
          ...ctx,
          connection: {
            fetch: {
              register(route: { path: string; fetch: (req: Request) => Promise<Response> }) {
                routes.set(route.path, route)
                return async () => { routes.delete(route.path) }
              },
            },
          },
        })
      }
    },
    logger: { warn: () => {}, debug: () => {} },
    subagents: {
      registerProvider(provider: { name: string; start: (req: unknown) => Promise<{ id: string; result: Promise<unknown>; dispose: () => Promise<void> }> }) {
        providers.set(provider.name, provider)
        return () => { providers.delete(provider.name) }
      },
      async startActivation(request: Record<string, unknown>) {
        const run = await providers.get(String(request.provider))!.start({
          cwd: '/tmp/acp-workspace',
          prompt: request.prompt,
          parent: request.parent,
          signal: request.signal,
        })
        return { childId: run.id, name: 'agent-1', result: run.result, dispose: () => run.dispose() }
      },
    },
    tools: {
      include(registry: { get(name: string, scope?: unknown): unknown }) {
        included.push(registry)
        return () => {}
      },
    },
    subprocess: { spawn: (spec: unknown) => fake.spawn(spec as never) },
  }

  apply(ctx as never, {
    delegation: true,
    mcpServers: [
      { type: 'stdio', name: 'shared', command: 'global-cmd', args: [], env: { G: '1' } },
      { type: 'http', name: 'docs', url: 'https://global.example.com' },
    ],
    profiles: [{
      id: 'codex',
      command: 'fake-codex',
      mcpServers: [
        { type: 'stdio', name: 'shared', command: 'profile-cmd', args: ['--p'], env: { P: '2' } },
      ],
    }],
  })

  // Update global MCP live via settings endpoint and confirm merge order (profile overrides global in place).
  const settingsRoute = routes.get('/api/acp-agents/settings')!
  const patchRes = await settingsRoute.fetch(new Request('http://dsh.local/api/acp-agents/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mcpServers: [
        { type: 'stdio', name: 'shared', command: 'live-global', args: [], env: { L: '1' } },
        { type: 'http', name: 'live-docs', url: 'https://live.example.com' },
      ],
    }),
  }))
  assert.equal(patchRes.status, 200)

  const askAcp = included[0]!.get('ask_acp') as {
    execute: (args: unknown, exec: unknown) => Promise<{ text: string }>
  }
  const exec = { agent: { session: { header: {} } }, signal: new AbortController().signal }
  assert.equal((await askAcp.execute({ profile: 'codex', prompt: 'run', wait: true }, exec)).text, 'ok')
  const params = fake.recorded.find(call => call.method === 'session/new')?.params as Record<string, unknown>
  assert.deepEqual(params.additionalDirectories, ['/tmp/sibling-root'])
  assert.deepEqual(params.mcpServers, [
    { name: 'shared', command: 'profile-cmd', args: ['--p'], env: [{ name: 'P', value: '2' }] },
    { type: 'http', name: 'live-docs', url: 'https://live.example.com', headers: [] },
  ])

  for (const dispose of disposers) dispose()
})

test('hydrates persisted delegation overrides from acp_settings into tool registration', async () => {
  for (const [baseline, persisted, expected] of [
    [undefined, true, true],
    [true, false, false],
  ] as const) {
    const included: { get(name: string, scope?: unknown): unknown }[] = []
    const disposers: (() => void)[] = []
    const storageDomain = {
      async open() {
        return {
          table: () => ({
            get: (key: string) => (key === 'overrides' ? { delegation: persisted } : undefined),
            async put() {},
            async delete() {},
          }),
          async close() {},
        }
      },
    }
    const ctx: Record<string, unknown> = {
      effect(fn: () => (() => void) | void) {
        const cleanup = fn()
        if (typeof cleanup === 'function') disposers.push(cleanup)
      },
      get: (name: string) => (name === 'storageDomain' ? storageDomain : undefined),
      inject() {},
      logger: { warn: () => {}, debug: () => {} },
      subagents: { registerProvider: () => () => {} },
      tools: {
        include(registry: { get(name: string, scope?: unknown): unknown }) {
          included.push(registry)
          return () => {
            const idx = included.indexOf(registry)
            if (idx >= 0) included.splice(idx, 1)
          }
        },
      },
      subprocess: { spawn: () => { throw new Error('unused') } },
    }
    apply(ctx as never, {
      ...baseline === undefined ? {} : { delegation: baseline },
      profiles: [{ id: 'codex', command: 'fake-codex' }],
    })
    assert.equal(included.length, baseline === true ? 1 : 0)
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(included.length, expected ? 1 : 0)
    for (const dispose of disposers) dispose()
  }
})
