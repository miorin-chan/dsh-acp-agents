import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import { acpSettingsDomain } from '../lib/runtime-settings.js'
import { conversationDomain } from '../lib/session-schema.js'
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

test('registers one provider per profile with agentOptions:false and the ask_acp tool', () => {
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
    outputSchema: false,
    depthLimit: false,
  })
  assert.equal(tools.length, 1)
  const [registry] = tools
  assert.equal((registry?.get('ask_acp') as { name: string } | undefined)?.name, 'ask_acp')
  assert.equal((registry?.get('ask_acp', { session: { header: {} } }) as { name: string } | undefined)?.name, 'ask_acp')
  assert.equal(registry?.get('ask_acp', { session: { header: { delegationDepth: 1 } } }), undefined)
  assert.deepEqual(registry?.getAll({ presetId: 'default' }), [])
})

test('stays inert with no profiles and logs the configured toolName', () => {
  const { ctx, providers, tools, warnings } = fakeContext()
  apply(ctx as never, { profiles: [], toolName: 'ask_vendor' })
  assert.equal(providers().length, 0)
  assert.equal(tools.length, 0)
  assert.match(warnings[0] ?? '', /no profiles configured; the ask_vendor tool is not registered/u)
})

test('skips the tool when maxDepth is 0 and logs the configured toolName', () => {
  const { ctx, providers, tools, warnings } = fakeContext()
  apply(ctx as never, {
    maxDepth: 0,
    toolName: 'ask_vendor',
    profiles: [{ id: 'opencode', command: 'opencode', args: ['acp'] }],
  })
  assert.equal(providers().length, 1)
  assert.equal(tools.length, 0)
  assert.match(warnings[0] ?? '', /maxDepth is 0; the ask_vendor tool is not registered/u)
})

test('registers the depth-gated tool when subagents may delegate', () => {
  const { ctx, tools } = fakeContext()
  apply(ctx as never, {
    maxDepth: 2,
    profiles: [{ id: 'opencode', command: 'opencode', args: ['acp'] }],
  })
  assert.equal(tools.length, 1)
  const [registry] = tools
  assert.equal((registry?.get('ask_acp', { session: { header: { delegationDepth: 1 } } }) as { name: string } | undefined)?.name, 'ask_acp')
  assert.equal(registry?.get('ask_acp', { session: { header: { delegationDepth: 2 } } }), undefined)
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
  assert.equal(conversationDomain.version, 1)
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
    entries: [],
    configOptions: [],
  }).success, true)

  assert.equal(acpSettingsDomain.name, 'acp_settings')
  assert.equal(acpSettingsDomain.version, 1)
  assert.equal(acpSettingsDomain.layout, 'single')
  const settingsSchema = acpSettingsDomain.tables.settings.valueSchema
  assert.equal(typeof settingsSchema.safeParse, 'function')
  assert.equal(settingsSchema.safeParse({ sessions: false, collapsedNewButton: false, sessionIdleTimeoutMs: 60_000 }).success, true)
  assert.equal(settingsSchema.safeParse({ sessionIdleTimeoutMs: -1 }).success, false)
})
