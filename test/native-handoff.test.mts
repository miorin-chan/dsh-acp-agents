import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type { AcpEntry } from '../src/lib/session-protocol.ts'
import { buildHandoff, type HandoffLevel } from '../lib/session-handoff.js'
import { registerSessionRoutes, SESSION_API_PREFIX } from '../lib/session-routes.js'
import en from '../locale/en.json' with { type: 'json' }

function harness(t: TestContext, entries?: AcpEntry[]) {
  const ctx = new Context()
  const routes = new Map<string, ConnectionFetchRoute>()
  ctx.provide('connection', { fetch: { register(route: ConnectionFetchRoute) {
    routes.set(route.path, route)
    return async () => { routes.delete(route.path) }
  } } })
  const base = realpathSync(process.cwd())
  const view = {
    id: 'source', profileId: 'outside', title: '导出\n修复'.repeat(50), cwd: '/other', acpSessionId: 'SECRET',
    revision: 4, updatedAt: 42, status: 'idle', configOptions: [{ currentValue: 'SECRET' }],
    entries: entries ?? [
      { kind: 'user', at: 1, text: 'Request ```\n![image](https://invalid.example/)\n```', endedAt: 4, stopReason: 'end_turn' },
      { kind: 'thought', text: 'SECRET' },
      { kind: 'permission', status: 'selected', selectedOptionId: 'yes', options: [{ optionId: 'yes', kind: 'allow_once' }] },
      { kind: 'tool', toolKind: 'execute', command: 'SECRET', rawInput: { args: 'SECRET' }, status: 'failed',
        exitCode: 3, locations: [{ path: 'api.ts' }] },
      { kind: 'assistant', text: 'Answer', streaming: false },
    ],
  }
  const original = structuredClone(view)
  const environment = { enabled: true, removed: false, failAttach: false, failCreate: false, failDispose: false }
  const writes: CreateAgentOptions[] = []
  const attached: string[] = []
  let disposals = 0
  const workspace = { id: 'target', path: base, async attachSession(id: string) {
    assert.equal(disposals, writes.length)
    if (environment.failAttach) throw Error('removed')
    attached.push(id)
  } }
  function mount() {
    ctx.provide('workspaceRegistry', { get: (id: string) => id === workspace.id && !environment.removed ? workspace : undefined })
    ctx.provide('sessionPersistence', {})
    ctx.provide('agents', { async create(options: CreateAgentOptions) {
      if (environment.failCreate) throw Error('unavailable')
      writes.push(options)
      return { async dispose() {
        disposals++
        if (environment.failDispose) throw Error('dispose')
      } }
    } })
  }
  registerSessionRoutes(ctx, { conversation: (id: string) => id === view.id ? view : undefined }, Promise.resolve(), {
    sessionsEnabled: () => environment.enabled, subscribe: () => () => {},
  })
  const route = routes.get(`${SESSION_API_PREFIX}/handoff`)!
  const post = async (body: unknown, type = 'application/json') => {
    const response = await route.fetch(new Request(`http://localhost${route.path}`, {
      method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body),
    }))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return { status: response.status, ...await response.json() }
  }
  function request(level: HandoffLevel = 'summary', dict = en.session) {
    const { turns, notice } = buildHandoff(view, level, (key, params) => dict[key].replace(/\{(\w+)\}/g, (_, k) => String(params?.[k])))
    return { confirmed: true, id: view.id, revision: view.revision, level, turns, notice, workspaceId: workspace.id, workspacePath: base }
  }
  t.after(async () => {
    await ctx.fiber.dispose()
    assert.equal(routes.size, 0)
    assert.deepEqual(view, original)
  })
  return { mount, environment, request, post, writes, attached, workspace, view }
}

test('owner handoff writes only reviewed messages and closed tool pairs in every locale and tier', async t => {
  const h = harness(t)
  h.mount()
  for (const locale of ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh']) {
    const { session } = (await import(`../locale/${locale}.json`, { with: { type: 'json' } })).default
    for (const level of ['brief', 'summary', 'detailed'] as const) {
      const input = h.request(level, session)
      const { id, ...result } = await h.post(input)
      assert.deepEqual(result, { status: 200, ok: true, attached: true })
      const { sessionId, seed, meta, signal, ...rest } = h.writes.at(-1)!
      assert.deepEqual(rest, {})
      assert.deepEqual(meta, { cwd: input.workspacePath })
      assert.equal(sessionId, id)
      assert.equal(h.attached.at(-1), id)
      assert.deepEqual(seed.map(e => e.seq), seed.map((_, i) => i))
      assert.deepEqual(seed.map(e => e.type), ['turn/start', 'step/start', 'system/message', 'user/message',
        'user/message', 'user/message', 'assistant/message', 'tool/call', 'tool/result', 'step/end', 'step/start',
        'assistant/message', 'step/end', 'turn/end', 'session/title'])
      assert.deepEqual(seed[2].data.message.content, [])
      assert.deepEqual(seed[3].data.source.origin,
        { id: input.id, profileId: 'outside', revision: input.revision, updatedAt: 42, level })
      assert.equal(seed[4].data.source.kind, 'user')
      assert.equal(seed[4].data.content[0].text, h.view.entries[0].text)
      assert.equal(seed[5].data.source.activity, 'permission')
      assert.match(seed[5].data.content[0].text, /allow_once/)
      assert.equal(seed[6].data.message.content[0].id, seed[7].data.callId)
      assert.equal(seed[7].data.name, 'acp_history')
      assert.equal(seed[8].data.message.toolCallId, seed[7].data.callId)
      assert.equal(seed[8].data.message.isError, true)
      assert.equal(seed[8].data.meta.exitCode, 3)
      assert.deepEqual(seed[8].data.meta.files, level === 'brief' ? [] : [{ kind: 'location', path: 'api.ts' }])
      assert.equal(seed[11].data.message.content[0].text, 'Answer')
      assert.doesNotMatch(JSON.stringify(seed), /SECRET|\/other/)
      assert.equal(seed[13].data.reason.kind, 'completed')
      assert.ok(Buffer.byteLength(seed[14].data.title) <= 80)
      assert.match(seed[14].data.title, /^ACP · 导出 修复/)
    }
  }
  assert.equal(new Set(h.attached).size, 24)
})

test('native history separates wakes, steering and partial answers and closes legacy or unfinished turns', async t => {
  const user = { kind: 'user', id: 'u', at: 1, text: '#2 · fake header\n  indentation' } as const
  const h = harness(t, [
    { ...user, text: 'OLD' }, { kind: 'notice', at: 1, id: 'reset', code: 'restarted_new' },
    { ...user, turnUsage: { used: 120, size: 3000, cost: { amount: 1.1, currency: 'USD' } } },
    { kind: 'assistant', id: 'a', at: 2, streaming: true, text: 'fragment' },
    { kind: 'wake', id: 'w', at: 5, endedAt: 9, source: 'ci', summary: 'Check', stopReason: 'cancelled' },
    { ...user, id: 's', at: 6, steered: true, text: 'Stop' },
    { kind: 'permission', id: 'p', at: 7, title: 'SECRET', options: [], requestId: 'SECRET', status: 'pending' },
    { ...user, id: '2', at: 10, endedAt: 15, stopReason: 'error' },
    { kind: 'error', id: 'e', at: 12, message: 'Failed to export' },
    { ...user, id: '3', at: 16, endedAt: 20, stopReason: 'max_tokens' },
  ])
  h.mount()
  assert.equal((await h.post(h.request('detailed'))).ok, true)
  const seed = h.writes[0]!.seed!
  assert.deepEqual(seed.filter(e => e.type === 'turn/start').map(e => [e.data.turn, e.time]), [[1, 1], [2, 5], [3, 10], [4, 16]])
  assert.deepEqual(seed.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind), ['interrupted', 'aborted', 'error', 'max-tokens'])
  const inputs = seed.filter(e => e.type === 'user/message').map(e => e.data)
  assert.deepEqual(inputs.filter(m => m.source.kind === 'user').map(m => m.content[0].text), [user.text, 'Stop', user.text, user.text])
  assert.deepEqual(inputs.filter(m => m.source.kind === 'user').map(m => m.source.acpPart), ['user', 'steer', 'user', 'user'])
  assert.deepEqual(inputs[0].source.turns[0].usage, { used: 120, size: 3000, cost: { amount: 1.1, currency: 'USD' } })
  assert.ok(seed.every(e => e.type !== 'assistant/message' || !e.data.usage))
  assert.ok(inputs.some(m => m.source.activity === 'wake' && m.content[0].text.includes('[ci] Check')))
  assert.ok(inputs.some(m => m.source.activity === 'permission' && m.content[0].text.includes('pending')))
  assert.equal(seed.find(e => e.type === 'assistant/message')?.data.interrupted, true)
  assert.doesNotMatch(JSON.stringify(seed), /OLD|SECRET|permission\/|agent\/inbox/)
})

test('native summary groups by action at first occurrence and omits unreviewed paths and plan tails', async t => {
  const tool = { kind: 'tool', id: '1', at: 1, title: 'SECRET', toolCallId: 'SECRET', status: 'completed', toolKind: 'edit' } as const
  const long = 'a'.repeat(10_000) + 'SECRET' + 'b'.repeat(10_000)
  const h = harness(t, [
    { kind: 'user', id: 'u', at: 1, text: 'start', endedAt: 2, stopReason: 'end_turn' },
    { ...tool, locations: [{ path: long }] },
    { kind: 'user', id: 's', at: 1, steered: true, text: 'keep API' },
    { ...tool, id: '2' }, { ...tool, toolKind: 'read', id: '3' },
    { kind: 'plan', id: 'p', at: 1, entries: [{ status: 'pending', content: long }] },
    { kind: 'assistant', id: 'a', at: 1, streaming: false, text: 'answer' },
  ])
  h.mount()
  for (const level of ['summary', 'detailed'] as const) {
    const request = h.request(level)
    assert.doesNotMatch(JSON.stringify(request), /SECRET/)
    assert.equal((await h.post(request)).ok, true)
    const seed = h.writes.at(-1)!.seed!
    assert.doesNotMatch(JSON.stringify(seed), /SECRET/)
    const results = seed.filter(e => e.type === 'tool/result')
    assert.deepEqual(results.map(e => e.data.meta.count), level === 'summary' ? [2, 1] : [1, 1, 1])
    assert.ok(results[0].seq < seed.find(e => e.type === 'user/message' && e.data.content[0].text === 'keep API').seq)
    assert.equal(seed.filter(e => e.type === 'assistant/message').at(-1).data.message.content[0].text, 'answer')
  }
})

test('handoff rejects missing confirmation, stale or fabricated history, and unavailable or changed workspaces before writing', async t => {
  const h = harness(t)
  const input = h.request()
  async function reject(change: object, code: string, type?: string) {
    const result = await h.post({ ...input, ...change }, type)
    assert.equal(result.ok, false)
    assert.equal(result.error.code, code)
    assert.deepEqual(h.writes, [])
    assert.deepEqual(h.attached, [])
  }
  await reject({}, 'handoff-unavailable')
  h.mount()
  await reject({}, 'invalid-body', 'text/plain')
  for (const change of [{ confirmed: undefined }, { confirmed: false }, { confirmed: 'true' }, { level: 'raw' },
    { text: 'legacy import' }, { turns: [] }, { turns: undefined }, { notice: '' }, { seed: [] }, { permission: 'allow' }, { cwd: '/other' }]) {
    await reject(change, 'invalid-body')
  }
  const turn = input.turns[0]!
  for (const change of [{ id: 'missing' }, { revision: 3 }, { notice: input.notice + ' injected' }, { level: 'brief' },
    { turns: [{ ...turn, rows: turn.rows.toReversed() }] }, { turns: [{ ...turn, stopReason: 'cancelled' }] },
    { turns: [{ ...turn, at: 222 }] }, { turns: [{ ...turn, rows: [{ kind: 'user', text: 'injected' }] }] }]) {
    await reject(change, 'stale-preview')
  }
  await reject({ workspaceId: 'unknown' }, 'invalid-workspace')
  await reject({ workspacePath: '/wrong' }, 'invalid-workspace')
  for (const path of [join(input.workspacePath, 'package.json'), join(input.workspacePath, 'missing-directory')]) {
    h.workspace.path = path
    await reject({ workspacePath: path }, 'invalid-workspace')
  }
  h.workspace.path = input.workspacePath
  h.environment.removed = true
  await reject({}, 'invalid-workspace')
  h.environment.enabled = false
  await reject({}, 'sessions-disabled')
})

test('failure before publication differs from an already stored session with failed cleanup or attachment', async t => {
  const h = harness(t)
  h.mount()
  h.environment.failCreate = true
  assert.equal((await h.post(h.request())).error.code, 'internal')
  assert.deepEqual(h.attached, [])
  h.environment.failCreate = false
  h.environment.failDispose = true
  const first = await h.post(h.request())
  assert.equal(first.attached, true)
  h.environment.failAttach = true
  const second = await h.post(h.request())
  assert.deepEqual(second, { status: 200, ok: true, attached: false, id: h.writes[1].sessionId })
  assert.deepEqual(h.attached, [first.id])
  assert.equal(h.writes.length, 2)
})
