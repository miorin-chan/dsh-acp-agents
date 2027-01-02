import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import { build } from 'esbuild'
import { createFakeAcp } from '../fixtures/fake-agent.mts'
import { deferred } from '../fixtures/session-harness.mts'
import * as bundle from '../index.js'
import type { ActivityRow } from '../src/lib/activity.ts'

// DomainFacility validates reopened rows and reserves a name until close() finishes.
function storage(ctx: Context, beforeWrite?: () => Promise<void>) {
  const records = new Map<string, ActivityRow[]>()
  const otherDomains = new Map<string, Map<string, unknown>>()
  const kv = { async open(descriptor: { name?: string }) {
    const domainName = descriptor?.name ?? 'unknown'
    if (domainName !== 'acp_agents_activity') {
      const domainRecords = otherDomains.get(domainName) ?? new Map<string, unknown>()
      otherDomains.set(domainName, domainRecords)
      return {
        async loadAll() { return { tables: {}, global: null } },
        async putRecord(_table: string, key: string, value: unknown) { domainRecords.set(key, value) },
        async close() {},
      }
    }
    return {
      async loadAll() { return { tables: { sessions: Object.fromEntries(records) }, global: null } },
      async putRecord(_table: string, key: string, rows: ActivityRow[]) {
        await beforeWrite?.()
        records.set(key, JSON.parse(JSON.stringify(rows)))
      },
      async close() {},
    }
  } }
  ctx.provide('storage', { backend: { get: () => ({ kv }) } })
  const facility = new DomainFacility(ctx, { backend: 'memory' })
  ctx.provide('storageDomain', facility)
  return { records, facility }
}

// Re-evaluate the whole Host module graph, including its private activity store, as on code reload.
const compiled = await build({
  entryPoints: [fileURLToPath(new URL('../index.js', import.meta.url))], bundle: true,
  platform: 'node', format: 'esm', write: false,
  define: { 'import.meta.url': JSON.stringify(new URL('../lib/acp-client.js', import.meta.url).href) },
})
const freshBundle = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].contents).toString('base64')}`)
const config = { delegation: true, profiles: [{ id: 'probe', command: 'fake-acp' }], timeoutMs: 3_000 }

async function started(t: TestContext, mode: 'online' | 'slow write' | 'offline') {
  const ctx = new Context()
  const owner = ctx.isolate('storage').isolate('storageDomain')
  const foreignMedium = storage(ctx)
  const release = deferred<void>()
  const notice = deferred<UserMessage>()
  const fake = createFakeAcp({ async onPrompt(_params, api) {
    await release.promise
    api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer after reload' } })
    return 'end_turn'
  } })
  const parent = {
    ctx, id: 'parent', status: 'running', session: { id: 'parent', header: {}, append() {} }, steer: notice.resolve,
  }
  ctx.provide('agents', { get: (id: string) => id === parent.id ? parent : undefined })
  ctx.provide('sessionProjections', { register: () => ({ stateOf: () => ({}) }) })
  ctx.provide('workingDirectory', { ensure: async () => process.cwd() })
  ctx.provide('subprocess', { spawn: fake.spawn })
  type Ask = (args: unknown, exec: unknown) => Promise<{ state: string }>
  let ask: Ask | undefined
  ctx.provide('tools', {
    include(registry: { getAll(): readonly { execute: Ask }[] }) {
      ask = registry.getAll()[0]?.execute
      return () => {}
    },
  })
  const routes = new Map<string, ConnectionFetchRoute>()
  ctx.provide('connection', { fetch: { register(value: ConnectionFetchRoute) {
    assert.equal(routes.has(value.path), false, `duplicate route ${value.path}`)
    routes.set(value.path, value)
    return () => { routes.delete(value.path) }
  } } })
  const writing = deferred<void>()
  const commit = deferred<void>()
  const mountStorage = () => storage(owner, mode === 'slow write' ? () => { writing.resolve(); return commit.promise } : undefined)
  const medium = mode === 'offline' ? undefined : mountStorage()
  async function rows(id = parent.id): Promise<ActivityRow[]> {
    const route = routes.get('/api/acp-agents/activity')
    assert.ok(route)
    const response = await route.fetch(new Request(`http://localhost${route.path}?sessionId=${id}`))
    assert.equal(response.status, 200)
    return (await response.json()).rows
  }
  t.after(async () => {
    release.resolve()
    commit.resolve()
    await ctx.fiber.dispose()
  })
  await ctx.plugin(SubagentRuntime)
  // Exercise actual Loader disable/enable in the online case, preserving its entry and service isolation.
  const managed = mode === 'online'
  if (managed) {
    const require = createRequire(import.meta.url)
    const cordisRequire = createRequire(require.resolve('@deepseek-ai/cordis/package.json'))
    await owner.plugin(cordisRequire('@deepseek-ai/cordis-plugin-loader').Loader)
  }
  async function mount(module: typeof bundle) {
    if (!managed) {
      const fiber = owner.plugin(module, config)
      await fiber
      return { dispose: () => fiber.dispose() }
    }
    const loader = owner.get('loader')
    loader.builtins.activity = module
    const id = 'acp-entry'
    if (loader.store[id]) await loader.update(id, { disabled: false })
    else await loader.create({ id, name: 'cordis:activity', config })
    await loader.resolve(id).fiber.settle()
    return { dispose: () => loader.update(id, { disabled: true }) }
  }
  const first = await mount(bundle)
  assert.ok(ask)
  const receipt = await ask({ profile: 'probe', title: 'Reload test', prompt: 'private input', wait: false }, {
    callId: 'call', agent: parent, signal: new AbortController().signal,
  })
  assert.equal(receipt.state, 'started')
  assert.deepEqual((await rows()).map(row => [row.id, row.state]), [['call', 'running']])
  await first.dispose()
  assert.equal(routes.size, 0)
  assert.equal(ctx.subagents.getProvider('acp:probe'), undefined)
  assert.equal(medium?.facility.get('acp_agents_activity'), undefined)
  return {
    ctx, owner, medium, foreignMedium, mount, mountStorage, commit, writing, rows,
    async finish() {
      release.resolve()
      const message = await notice.promise
      assert.equal(message.source?.kind, 'subagent-settled')
      assert.equal(message.source.stopReason, 'completed')
      assert.match(JSON.stringify(message.content), /answer after reload/)
      // SubagentRuntime resolves the activation result after delivering the parent notice.
      await nextTurn()
    },
  }
}

for (const mode of ['online', 'slow write', 'offline'] as const) {
  test(`whole-bundle reload preserves a background ACP run with ${mode} storage`, { timeout: 5_000 }, async (t) => {
    const h = await started(t, mode)
    if (mode !== 'online') await h.finish()
    if (mode === 'slow write') await h.writing.promise
    // An unrelated entry on this Host has the same config, tool name, session id and a different storage scope.
    const foreign = h.ctx.plugin(bundle, config)
    await foreign
    assert.deepEqual(await h.rows(), [])
    await foreign.dispose()
    const second = await h.mount(freshBundle)
    h.commit.resolve()
    if (mode === 'online') {
      assert.deepEqual((await h.rows()).map(row => [row.id, row.state]), [['call', 'running']])
      await h.finish()
    }
    const terminal = await h.rows()
    assert.deepEqual(terminal.map(row => [row.id, row.state, row.agentName, row.prompt]),
      [['call', 'completed', 'agent-1', 'private input']])
    assert.deepEqual(await h.rows('other'), [])
    const medium = h.medium ?? h.mountStorage()
    await nextTurn()
    assert.deepEqual([...medium.records.values()], [terminal])
    await second.dispose()
    await h.mount(bundle)
    assert.deepEqual(await h.rows(), terminal)
    assert.equal(h.foreignMedium.records.size, 0)
  })
}

test('finishing while disabled closes the transient domain and leaves durable history', { timeout: 5_000 }, async t => {
  const h = await started(t, 'online')
  await h.finish()
  assert.equal(h.medium?.facility.get('acp_agents_activity'), undefined)
  assert.deepEqual([...h.medium!.records.values()].flat().map(row => [row.id, row.state]), [['call', 'completed']])
  assert.equal(h.foreignMedium.records.size, 0)
})

test('an offline handoff expires when the bundle stays disabled', { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = await started(t, 'offline')
  await h.finish()
  t.mock.timers.tick(30_000)
  await h.owner.plugin(freshBundle, config)
  assert.deepEqual(await h.rows(), [])
  assert.equal(h.foreignMedium.records.size, 0)
})
