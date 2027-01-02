import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type { ActivityRow } from '../src/lib/activity.ts'
import { deferred } from '../fixtures/session-harness.mts'
import { startActivity } from '../lib/activity.js'
import { openActivityStore } from '../lib/dsh/delegation/activity.js'
import { apply } from '../index.js'

function row(id: string, state: ActivityRow['state'], startedAt = 1): ActivityRow {
  return { id, title: `Task ${id}`, profile: 'codex', startedAt, state, toolCalls: 0 }
}

function host(options: {
  disk?: Map<string, ActivityRow[]>
  openError?: boolean
  routeError?: boolean
  readError?: boolean
  beforeOpen?: () => Promise<void>
  beforeWrite?: () => Promise<void>
} = {}) {
  const disk = options.disk ?? new Map<string, ActivityRow[]>()
  const warnings: string[] = []
  type Cleanup = () => void | Promise<void>
  const plugins = new Map<string, ((scope: unknown) => void)[]>()
  const cleanup = new Map<string, Cleanup[]>()
  const routes = new Map<string, ConnectionFetchRoute>()
  let writes = 0
  let closed = false
  const ctx = {
    logger: { warn: (message: string) => warnings.push(message) },
    inject(names: string[], register: (scope: unknown) => void) {
      const key = names[0]
      const list = plugins.get(key) ?? []
      list.push(register)
      plugins.set(key, list)
      attachOne(key, register)
    },
    storageDomain: { async open(spec?: { name?: string }) {
      // Only the activity domain is slow or broken here. Runtime settings and session bindings get
      // their own empty domains, so their hydration and close never touch the activity `closed` flag.
      if (spec?.name !== undefined && spec.name !== 'acp_agents_activity') {
        const empty = { get: () => undefined, async put() {}, async delete() {}, entries: () => [] }
        return { table: () => empty, async close() {} }
      }
      await options.beforeOpen?.()
      if (options.openError) throw new Error('cannot open store')
      closed = false
      return {
        table: () => ({
          get(key: string) {
            if (options.readError) throw new Error('domain quarantined')
            return disk.get(key)
          },
          async put(key: string, rows: ActivityRow[]) {
            writes++
            await options.beforeWrite?.()
            assert.equal(closed, false, 'released storage during a pending write')
            disk.set(key, JSON.parse(JSON.stringify(rows)))
          },
        }),
        async close() { closed = true },
      }
    } },
    connection: { fetch: { register(value: ConnectionFetchRoute) {
      if (options.routeError) throw new Error('route unavailable')
      routes.set(value.path, value)
      return async () => {
        if (routes.get(value.path) === value) routes.delete(value.path)
      }
    } } },
  }
  function attachOne(name: string, register: (scope: unknown) => void) {
    const cleanups: Cleanup[] = cleanup.get(name) ?? []
    cleanup.set(name, cleanups)
    register({ ...ctx, effect(registerEffect: () => Cleanup | Promise<Cleanup | undefined>) {
      const setup = Promise.resolve(registerEffect())
      cleanups.push(async () => { const release = await setup; await release?.() })
    } })
  }
  function attach(name: string) {
    for (const register of plugins.get(name) ?? []) attachOne(name, register)
  }
  async function detach(name: string) {
    const releases = cleanup.get(name) ?? []
    cleanup.delete(name)
    for (const release of releases.reverse()) await release()
  }
  async function get(query: string) {
    const route = routes.get('/api/acp-agents/activity')
    assert.ok(route)
    return route.fetch(new Request(`http://localhost${route.path}?${query}`))
  }
  async function rows(sessionId: string): Promise<ActivityRow[]> {
    const response = await get(new URLSearchParams({ sessionId }).toString())
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return (await response.json()).rows
  }
  return {
    start: () => openActivityStore(ctx as never), ctx, warnings, disk, rows, get, attach, detach,
    get route() { return routes.get('/api/acp-agents/activity') }, get closed() { return closed }, get writes() { return writes },
    async dispose() { for (const name of [...cleanup.keys()].reverse()) await detach(name) },
  }
}

test('publishes all live tasks in their owner session and exposes only display fields via an exact GET route', async () => {
  const fixture = host()
  const { publish } = await fixture.start()
  assert.equal(fixture.route?.path, '/api/acp-agents/activity')
  assert.deepEqual(fixture.route?.methods, ['GET'])
  for (const invalid of ['', 'sessionId=', 'sessionId=a&sessionId=b', 'sessionId=%20abc', 'sessionId=a%00b']) {
    assert.equal((await fixture.get(invalid)).status, 400)
  }
  const observed = { ...row('same', 'running'), currentTool: '读取文档', toolCalls: 3, rawInput: 'private' }
  publish('A', observed)
  observed.currentTool = 'later modification'
  publish('A', row('same', 'starting'))
  publish('A', row('next', 'starting', 2))
  publish('B', { ...row('same', 'running'), model: 'other' })
  const inA = await fixture.rows('A')
  assert.deepEqual(inA.map(item => item.id), ['next', 'same'])
  assert.deepEqual(inA[1], { ...row('same', 'running'), currentTool: '读取文档', toolCalls: 3 })
  assert.deepEqual(await fixture.rows('B'), [{ ...row('same', 'running'), model: 'other' }])
  assert.deepEqual(await fixture.rows('unknown'), [])
  assert.equal(fixture.writes, 0)
  await fixture.dispose()
  assert.equal(fixture.route, undefined)
  assert.equal(fixture.disk.size, 0)
})

test('an early permission request survives agent publication and stays out of history', async t => {
  const fixture = host()
  t.after(() => fixture.dispose())
  const { publish } = fixture.start()
  const activity = startActivity({ id: 'task', title: 'Review', profile: 'codex', prompt: 'Review' },
    (entry: ActivityRow) => publish('A', entry))
  activity.running({ toolCalls: 1, awaitingApproval: true })
  activity.published('agent-1')
  publish('A', row('task', 'starting'))
  const [waiting] = await fixture.rows('A')
  assert.equal(waiting.state, 'awaitingApproval')
  assert.equal(waiting.agentName, 'agent-1')
  assert.equal(fixture.writes, 0)
  activity.running({ toolCalls: 1 })
  assert.equal((await fixture.rows('A'))[0].state, 'running')
  activity.finish('completed')
  await nextTurn()
  assert.deepEqual([...fixture.disk.values()].flat().map(item => item.state), ['completed'])
})

test('keeps every active run plus the 32 most recently finished and never restores active rows', async () => {
  const initial = host()
  const { publish } = await initial.start()
  const session = 'opaque/..:🔬'
  for (let i = 0; i < 40; i++) {
    publish(session, row(`live-${i}`, 'running', i))
    publish(session, { ...row(`done-${i}`, 'completed', i), endedAt: i })
  }
  publish(session, { ...row('early-start', 'timeout', 0), endedAt: 45 })
  publish(session, row('early-start', 'running'))
  publish('other', row('early-start', 'refusal'))
  assert.equal((await initial.rows(session)).length, 72)
  await initial.dispose()
  assert.equal(initial.disk.size, 2)
  const reopened = host({ disk: initial.disk })
  await reopened.start()
  const restored = await reopened.rows(session)
  assert.equal(restored.length, 32)
  assert.equal(restored[0]?.id, 'early-start')
  assert.equal(restored[0]?.state, 'timeout')
  assert.equal(restored.at(-1)?.id, 'done-9')
  assert.ok(restored.every(item => item.state === 'completed' || item.state === 'timeout'))
  assert.deepEqual(await reopened.rows('other'), [row('early-start', 'refusal')])
  await reopened.dispose()
})

test('shows concurrent finishes immediately, flushes the latest snapshot and retries failed durability once at shutdown', async () => {
  const firstWrite = deferred<void>()
  let attempts = 0
  const fixture = host({ beforeWrite: async () => {
    attempts++
    if (attempts === 1) await firstWrite.promise
    if (attempts === 2) throw new Error('temporary IO failure')
  } })
  const { publish } = await fixture.start()
  publish('parent', row('one', 'completed'))
  await nextTurn()
  assert.equal(attempts, 1)
  publish('parent', row('two', 'error', 2))
  const expected = [row('two', 'error', 2), row('one', 'completed')]
  assert.deepEqual(await fixture.rows('parent'), expected)
  assert.equal(fixture.disk.size, 0)
  const closing = fixture.dispose()
  await nextTurn()
  assert.equal(fixture.closed, false)
  firstWrite.resolve()
  await closing
  assert.equal(fixture.closed, true)
  assert.equal(attempts, 3)
  assert.match(fixture.warnings.join('\n'), /temporary IO failure/)
  assert.deepEqual([...fixture.disk.values()], [expected])
  publish('parent', row('late', 'completed'))
  assert.equal(attempts, 3)
})

test('closes storage acquired after the owner unloads during startup', async () => {
  const opened = deferred<void>()
  const fixture = host({ beforeOpen: () => opened.promise })
  const store = fixture.start()
  store.publish('A', row('quick', 'completed'))
  const stopping = fixture.dispose()
  opened.resolve()
  await stopping
  assert.equal(fixture.closed, true)
  assert.deepEqual([...fixture.disk.values()], [[row('quick', 'completed')]])
})

test('preserves quick cold-start runs, merges durable history and survives optional service replacement', async () => {
  const seed = host()
  seed.start().publish('A', row('previous', 'completed'))
  await seed.dispose()
  const opened = deferred<void>()
  const fixture = host({ disk: seed.disk, beforeOpen: () => opened.promise })
  const { publish } = fixture.start()
  publish('A', row('quick', 'completed', 2))
  publish('A', row('long', 'running', 3))
  assert.deepEqual((await fixture.rows('A')).map(item => item.id), ['long', 'quick'])
  opened.resolve()
  await nextTurn()
  await fixture.detach('connection')
  await fixture.detach('storageDomain')
  publish('A', row('long', 'timeout', 3))
  fixture.attach('connection')
  assert.deepEqual((await fixture.rows('A')).map(item => item.state), ['timeout'])
  fixture.attach('storageDomain')
  await nextTurn()
  const expected = [row('long', 'timeout', 3), row('quick', 'completed', 2), row('previous', 'completed')]
  assert.deepEqual(await fixture.rows('A'), expected)
  await fixture.dispose()
  assert.deepEqual([...fixture.disk.values()], [expected])
})

test('the registered ask_acp tool can start and finish before storage becomes available', async () => {
  const opened = deferred<void>()
  const fixture = host({ beforeOpen: () => opened.promise })
  const done = deferred<{ stopReason: string, output: never[] }>()
  type Ask = (args: unknown, exec: unknown) => Promise<{ state: string }>
  let ask: Ask | undefined
  apply({ ...fixture.ctx,
    subagents: {
      registerProvider() {},
      async startActivation() { return { childId: 'child', name: 'helper', result: done.promise, dispose: async () => {} } },
    },
    tools: {
      include(registry: { getAll(): readonly { execute: Ask }[] }) {
        ask = registry.getAll()[0]?.execute
        return () => {}
      },
    },
  } as never, { delegation: true, profiles: [{ id: 'probe', command: 'fake-acp' }] })
  assert.ok(ask)
  const call = ask({ profile: 'probe', title: 'Cold run', prompt: 'private text', wait: true }, {
    callId: 'call', agent: { id: 'agent', session: { id: 'parent', header: {} } }, signal: new AbortController().signal,
  })
  await nextTurn()
  assert.equal((await fixture.rows('parent'))[0]?.state, 'running')
  done.resolve({ stopReason: 'completed', output: [] })
  assert.equal((await call).state, 'completed')
  opened.resolve()
  const [terminal] = await fixture.rows('parent')
  assert.equal(terminal?.state, 'completed')
  assert.equal(terminal?.id, 'call')
  assert.equal(terminal?.title, 'Cold run')
  await fixture.dispose()
  assert.deepEqual([...fixture.disk.values()], [[terminal]])
})

test('bounds the offline terminal backlog without evicting active tasks', async () => {
  const fixture = host({ openError: true })
  const { publish } = fixture.start()
  publish('s0', row('live', 'starting'))
  for (let i = 0; i < 260; i++) publish(`s${i}`, row(`terminal-${i}`, 'completed', i))
  assert.deepEqual(await fixture.rows('s0'), [row('live', 'starting')])
  assert.deepEqual(await fixture.rows('s3'), [])
  assert.deepEqual(await fixture.rows('s4'), [row('terminal-4', 'completed', 4)])
  await fixture.dispose()
})

test('isolates open, persistent write and route failures from publishing and disposal', async () => {
  const memoryOnly = host({ openError: true })
  const { publish } = await memoryOnly.start()
  publish('A', row('x', 'completed'))
  assert.deepEqual(await memoryOnly.rows('A'), [row('x', 'completed')])
  assert.match(memoryOnly.warnings.join('\n'), /cannot open store/)
  assert.equal(memoryOnly.writes, 0)
  await memoryOnly.dispose()

  const quarantined = host({ readError: true })
  const local = await quarantined.start()
  local.publish('B', row('y', 'running'))
  local.publish('B', row('y', 'timeout'))
  assert.deepEqual(await quarantined.rows('B'), [row('y', 'timeout')])
  assert.match(quarantined.warnings.join('\n'), /domain quarantined/)
  assert.equal(quarantined.writes, 0)
  await quarantined.dispose()

  const unavailable = host({ routeError: true, beforeWrite: async () => { throw new Error('disk unavailable') } })
  const store = await unavailable.start()
  store.publish('A', row('x', 'cancelled'))
  await unavailable.dispose()
  assert.equal(unavailable.closed, true)
  assert.equal(unavailable.writes, 2)
  assert.match(unavailable.warnings.join('\n'), /route unavailable/)
  assert.match(unavailable.warnings.join('\n'), /disk unavailable/)
})
