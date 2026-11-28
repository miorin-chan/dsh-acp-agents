import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../index.js'

function fakeContext() {
  const providers: unknown[] = []
  const tools: { definition: unknown, options: unknown }[] = []
  const warnings: string[] = []
  const ctx = {
    logger: { warn: (message: string) => { warnings.push(message) } },
    subagents: {
      registerProvider(provider: unknown) {
        providers.push(provider)
        return () => {}
      },
    },
    tools: {
      register(definition: unknown, options: unknown) {
        tools.push({ definition, options })
        return () => {}
      },
    },
    subprocess: {
      spawn() {
        throw new Error('not used in registration test')
      },
    },
  }
  return { ctx, providers, tools, warnings }
}

test('registers one provider per profile and the ask_acp tool', () => {
  const { ctx, providers, tools, warnings } = fakeContext()
  apply(ctx as never, {
    profiles: [
      { id: 'opencode', command: 'opencode', args: ['acp'] },
      { id: 'codex', command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'], permission: 'allow' },
    ],
  })
  assert.equal(warnings.length, 0)
  assert.equal(providers.length, 2)
  assert.deepEqual((providers as { name: string }[]).map((provider) => provider.name), ['acp:opencode', 'acp:codex'])
  assert.equal((providers[0] as { capabilities: { agentOptions: boolean } }).capabilities.agentOptions, true)
  assert.equal(tools.length, 1)
  assert.equal((tools[0]?.definition as { name: string }).name, 'ask_acp')
  assert.equal(typeof (tools[0]?.options as { when?: unknown }).when, 'function')
})

test('stays inert with no profiles', () => {
  const { ctx, providers, tools, warnings } = fakeContext()
  apply(ctx as never, { profiles: [] })
  assert.equal(providers.length, 0)
  assert.equal(tools.length, 0)
  assert.match(warnings[0] ?? '', /no profiles configured/u)
})

test('skips the tool when maxDepth is 0', () => {
  const { ctx, providers, tools, warnings } = fakeContext()
  apply(ctx as never, {
    maxDepth: 0,
    profiles: [{ id: 'opencode', command: 'opencode', args: ['acp'] }],
  })
  assert.equal(providers.length, 1)
  assert.equal(tools.length, 0)
  assert.match(warnings[0] ?? '', /maxDepth is 0/u)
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
