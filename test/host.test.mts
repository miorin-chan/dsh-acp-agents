import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../index.js'
import { createFakeAcp } from '../fixtures/fake-agent.mts'

function fakeContext(spawn?: (spec: unknown) => unknown) {
  const providers = new Map<string, { name: string, capabilities: Record<string, boolean>, start: (req: unknown) => Promise<{ id: string, result: Promise<unknown>, dispose: () => Promise<void> }> }>()
  const tools: { definition: unknown, options: unknown }[] = []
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
      register(definition: unknown, options: unknown) {
        tools.push({ definition, options })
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
  assert.equal((tools[0]?.definition as { name: string }).name, 'ask_acp')
  assert.equal(typeof (tools[0]?.options as { when?: unknown }).when, 'function')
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
  assert.equal(typeof (tools[0]?.options as { when?: unknown }).when, 'function')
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
  const definition = tools[0]?.definition as { execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }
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
