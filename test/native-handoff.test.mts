import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { buildHandoff, type HandoffLevel } from '../lib/session-handoff.js'
import { registerSessionRoutes, SESSION_API_PREFIX } from '../lib/session-routes.js'
import en from '../locale/en.json' with { type: 'json' }

function harness(t: TestContext) {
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
    entries: [
      { kind: 'user', text: 'Request ```\n![image](https://invalid.example/)\n```', endedAt: 4, stopReason: 'end_turn' },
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
    const { text } = buildHandoff(view, level, (key, params) => dict[key].replace(/\{(\w+)\}/g, (_, k) => String(params?.[k])))
    return { confirmed: true, id: view.id, revision: view.revision, level, text, workspaceId: workspace.id, workspacePath: base }
  }
  t.after(async () => {
    await ctx.fiber.dispose()
    assert.equal(routes.size, 0)
    assert.deepEqual(view, original)
  })
  return { mount, environment, request, post, writes, attached, workspace }
}

test('owner handoff accepts exactly the reviewed tier in every locale and writes only closed text history', async t => {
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
      assert.deepEqual(seed.map(e => e.type), ['turn/start', 'step/start', 'system/message', 'user/message',
        'assistant/message', 'step/end', 'turn/end', 'session/title'])
      assert.deepEqual(seed[2].data.message.content, [])
      assert.deepEqual(JSON.parse(seed[3].data.content[0].text.slice(4)),
        { id: input.id, profileId: 'outside', revision: input.revision, updatedAt: 42, level })
      assert.deepEqual(seed[4].data.message.content, [{ type: 'text', text: '````text\n' + input.text + '\n````' }])
      assert.doesNotMatch(JSON.stringify(seed), /SECRET|\/other/)
      assert.equal(seed[6].data.reason.kind, 'completed')
      assert.ok(Buffer.byteLength(seed[7].data.title) <= 80)
      assert.match(seed[7].data.title, /^ACP · 导出 修复/)
    }
  }
  assert.equal(new Set(h.attached).size, 24)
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
    { text: '' }, { text: 'x'.repeat(32_001) }, { seed: [] }, { permission: 'allow' }, { cwd: '/other' }]) {
    await reject(change, 'invalid-body')
  }
  for (const change of [{ id: 'missing' }, { revision: 3 }, { text: input.text + ' injected' }, { level: 'brief' }]) {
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
