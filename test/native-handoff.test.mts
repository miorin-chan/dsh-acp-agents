import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { AcpConversationView, AcpEntry, AcpTakeover } from '../src/lib/session-protocol.ts'
import { branchPoints, buildHandoff, type HandoffLevel } from '../lib/session-handoff.js'
import { canCancelTakeover, commitTakeover, nativeCandidate, prepareTakeover } from '../lib/native-handoff.js'
import { registerSessionRoutes, SESSION_API_PREFIX } from '../lib/session-routes.js'
import en from '../locale/en.json' with { type: 'json' }
import zh from '../locale/zh.json' with { type: 'json' }

function harness(t: TestContext, entries?: AcpEntry[], state: Partial<AcpConversationView> = {}) {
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
    ...state,
    entries: entries ?? [
      { kind: 'user', at: 1, text: 'Request ```\n![image](https://invalid.example/)\n```', endedAt: 4, stopReason: 'end_turn' },
      { kind: 'thought', text: 'SECRET' },
      { kind: 'permission', status: 'selected', selectedOptionId: 'yes', options: [{ optionId: 'yes', kind: 'allow_once' }] },
      { kind: 'tool', toolKind: 'execute', command: 'SECRET', rawInput: { args: 'SECRET' }, status: 'failed',
        exitCode: 3, locations: [{ path: 'api.ts' }] },
      { kind: 'assistant', text: 'Answer', streaming: false },
    ].map((entry, i) => ({ id: `entry-${i}`, at: i + 1, ...entry })),
  }
  const original = structuredClone(view)
  const environment = { enabled: true, removed: false, failAttach: false, failCreate: false, failDispose: false,
    failStat: false, failRead: false, loseReceipt: false, skipAttach: false }
  const writes: CreateAgentOptions[] = []
  const attached: string[] = []
  const stored = new Map<string, { header: Partial<SessionHeader>; events: SessionEvent[] }>()
  let readers = 0
  let disposals = 0
  const workspace = { id: 'target', path: base, sessionIds: attached, async attachSession(id: string) {
    assert.equal(disposals, writes.length)
    assert.equal(readers, 0)
    if (environment.failAttach) throw Error('removed')
    if (!environment.skipAttach) attached.push(id)
  } }
  function mount() {
    ctx.provide('workspaceRegistry', { get: (id: string) => id === workspace.id && !environment.removed ? workspace : undefined })
    ctx.provide('sessionPersistence', {
      async stat(id: string) {
        if (environment.failStat) throw Error('storage unavailable')
        const log = stored.get(id)
        return log && { header: log.header }
      },
      async open(id: string, mode: string) {
        assert.equal(mode, 'read')
        const log = stored.get(id)!
        readers++
        return { header: log.header, async close() { readers-- }, async read(offset: number, length: number) {
          if (environment.failRead) throw Error('unreadable')
          return { events: log.events.slice(offset, offset + length) }
        } }
      },
    })
    ctx.provide('agents', { async create(options: CreateAgentOptions) {
      if (environment.failCreate) throw Error('unavailable')
      writes.push(options)
      const { sessionId, seed = [], meta } = options
      assert.equal(stored.has(sessionId), false)
      stored.set(sessionId, { header: { id: sessionId, ...meta, isSeeded: false },
        events: JSON.parse(JSON.stringify([...seed, { type: 'session/end-seed', seq: seed.length, time: 100, data: {} }])) })
      if (environment.loseReceipt) {
        disposals++
        throw Error('setup failed after flush')
      }
      return { async dispose() {
        disposals++
        if (environment.failDispose) throw Error('dispose')
      } }
    } })
  }
  registerSessionRoutes(ctx, { conversation: (id: string) => id === view.id ? view : undefined }, Promise.resolve(), {
    sessionsEnabled: () => environment.enabled, subscribe: () => () => {},
  })
  assert.equal(routes.has(`${SESSION_API_PREFIX}/handoff`), false)
  const route = routes.get(`${SESSION_API_PREFIX}/transfer`)!
  const post = async (body: unknown, type = 'application/json') => {
    const response = await route.fetch(new Request(`http://localhost${route.path}`, {
      method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body),
    }))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return { status: response.status, ...await response.json() }
  }
  function request(level: HandoffLevel = 'summary', dict = en.session, cutId?: string, locale = 'en') {
    const { turns, notice } = buildHandoff(view, level, (key, params) =>
      dict[key].replace(/\{(\w+)\}/g, (_, k) => String(params?.[k])), cutId)
    return { confirmed: true, id: view.id, revision: view.revision, level, locale, turns, notice, workspaceId: workspace.id,
      workspacePath: base, ...(cutId ? { mode: 'branch', cutId } : { mode: 'copy' }) }
  }
  t.after(async () => {
    await ctx.fiber.dispose()
    assert.equal(routes.size, 0)
    assert.equal(readers, 0)
    assert.deepEqual(view, original)
  })
  return { ctx, mount, environment, request, post, writes, attached, stored, workspace, view }
}

test('owner handoff writes only reviewed messages and closed tool pairs in every locale and tier', async t => {
  const h = harness(t)
  h.mount()
  for (const locale of ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh']) {
    const { session } = (await import(`../locale/${locale}.json`, { with: { type: 'json' } })).default
    for (const level of ['brief', 'summary', 'detailed'] as const) {
      const input = h.request(level, session, undefined, locale)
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
        { id: input.id, profileId: 'outside', revision: input.revision, updatedAt: 42, level, mode: 'copy' })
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

test('native history separates wakes, steering and interrupted answers in settled turns', async t => {
  const user = { kind: 'user', id: 'u', at: 1, text: '#2 · fake header\n  indentation' } as const
  const h = harness(t, [
    { ...user, text: 'OLD' }, { kind: 'notice', at: 1, id: 'reset', code: 'restarted_new' },
    { ...user, endedAt: 3, stopReason: 'interrupted', turnUsage: { used: 120, size: 3000, cost: { amount: 1.1, currency: 'USD' } } },
    { kind: 'assistant', id: 'a', at: 2, streaming: false, text: 'fragment' },
    { kind: 'wake', id: 'w', at: 5, endedAt: 9, source: 'ci', summary: 'Check', stopReason: 'cancelled' },
    { ...user, id: 's', at: 6, steered: true, text: 'Stop' },
    { kind: 'permission', id: 'p', at: 7, title: 'SECRET', options: [], requestId: 'SECRET', status: 'cancelled' },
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
  assert.ok(inputs.some(m => m.source.activity === 'permission' && m.content[0].text.includes('cancelled')))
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
  for (const change of [{ mode: undefined }, { mode: 'other' }, { mode: 'branch' }, { mode: 'branch', cutId: '' },
    { locale: undefined }, { locale: '../outside' }, { mode: 'retry' }, { mode: 'cancel', operationId: crypto.randomUUID() },
    { mode: 'copy', cutId: 'u' }, { mode: 'takeover', cutId: 'u' }, { mode: 'takeover', targetId: 'forged' },
    { confirmed: undefined }, { confirmed: false }, { confirmed: 'true' }, { level: 'raw' },
    { text: 'legacy import' }, { turns: [] }, { turns: undefined }, { notice: '' }, { seed: [] }, { permission: 'allow' }, { cwd: '/other' }]) {
    await reject(change, 'invalid-body')
  }
  const turn = input.turns[0]!
  for (const change of [{ id: 'missing' }, { revision: 3 }, { notice: input.notice + ' injected' }, { level: 'brief' }, { locale: 'zh' },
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

test('only an explicit branch can export a settled prefix while a later turn is open', async t => {
  const h = harness(t, [
    { kind: 'user', id: 'old', at: 1, endedAt: 2, text: 'PREVIOUS' },
    { kind: 'notice', id: 'reset', at: 3, code: 'restarted_new', message: '' },
    { kind: 'user', id: 'cut', at: 4, endedAt: 7, text: 'Analyze', stopReason: 'end_turn' },
    { kind: 'user', id: 's', at: 5, text: 'Keep API', steered: true },
    { kind: 'assistant', id: 'a', at: 6, text: 'Done', streaming: false },
    { kind: 'wake', id: 'open', at: 8, source: 'ci', summary: 'LATER' },
    { kind: 'assistant', id: 'partial', at: 9, text: 'LATER', streaming: true },
  ], { status: 'running', pendingPermission: true, title: 'LATER title' })
  h.mount()
  const branch = h.request('detailed', en.session, 'cut')
  const full = h.request('detailed')
  assert.equal((await h.post(full)).error.code, 'takeover-busy')
  for (const cutId of ['old', 'reset', 's', 'a', 'open', 'missing']) {
    assert.equal((await h.post({ ...branch, cutId })).error.code, 'stale-preview')
  }
  assert.equal((await h.post({ ...branch, turns: full.turns })).error.code, 'stale-preview')
  assert.deepEqual(h.writes, [])
  assert.equal((await h.post(branch)).ok, true)
  const { seed } = h.writes[0]!
  assert.deepEqual(seed.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind), ['completed'])
  assert.deepEqual(seed[3].data.source.origin, { mode: 'branch', cutId: 'cut', level: 'detailed', id: h.view.id,
    profileId: h.view.profileId, revision: h.view.revision, updatedAt: h.view.updatedAt })
  assert.equal(seed.at(-1).data.title, 'ACP · Analyze')
  assert.match(JSON.stringify(seed), /Keep API/)
  assert.doesNotMatch(JSON.stringify(seed), /PREVIOUS|LATER/)
})

test('a settled anchor cannot legitimize a streaming or unapproved entry in a branch prefix', async t => {
  for (const entry of [
    { kind: 'user', id: 'missing-end', at: 2, text: 'unfinished', stopReason: 'end_turn' },
    { kind: 'wake', id: 'missing-end', at: 2, source: 'ci', summary: 'unfinished' },
    { kind: 'assistant', id: 'assistant', at: 2, streaming: true, text: 'unfinished' },
    { kind: 'thought', id: 'thought', at: 2, streaming: true, text: 'private' },
    { kind: 'permission', id: 'permission', at: 2, status: 'pending', requestId: 'p', title: 'unanswered', options: [] },
  ] as const) {
    const h = harness(t, [
      { kind: 'user', id: 'u', at: 1, endedAt: 3, text: 'Analyze' }, entry,
      { kind: 'wake', id: 'w', at: 4, endedAt: 5, source: 'CI', summary: 'Review' },
    ])
    h.mount()
    const full = h.request('detailed')
    assert.deepEqual(branchPoints(h.view), entry.id === 'missing-end' ? [{ id: 'u', ordinal: 1 }] : [])
    assert.equal((await h.post(full)).error.code, 'takeover-busy')
    assert.equal((await h.post({ ...full, mode: 'branch', cutId: 'w' })).error.code, 'stale-preview')
    assert.deepEqual(h.writes, [])
  }
})

const signal = new AbortController().signal

async function prepared(t: TestContext) {
  const h = harness(t, undefined, { id: crypto.randomUUID(), title: 'Keep original title',
    workspaceId: 'target', cwd: realpathSync(process.cwd()) })
  h.mount()
  const input = { ...h.request('summary', zh.session, undefined, 'zh'), mode: 'takeover' as const }
  const result = await prepareTakeover(h.ctx, h.view, input, signal)
  assert.equal(result.ok, true)
  assert.match(result.previewDigest, /^[0-9a-f]{64}$/)
  const targetId = await nativeCandidate(h.ctx, input.id)
  assert.equal(targetId, `session-${input.id}`)
  assert.deepEqual(h.writes, [])
  const operation: AcpTakeover = { version: 1, phase: 'pending', targetId, operationId: crypto.randomUUID(),
    workspaceId: input.workspaceId, workspacePath: input.workspacePath, revision: input.revision, createdAt: 1234,
    level: input.level, locale: input.locale, previewDigest: result.previewDigest }
  return { ...h, input, operation, targetId }
}

test('takeover requires a confirmed matching preview and workspace, with no work or approvals in flight', async t => {
  const { ctx, input, view, writes, operation } = await prepared(t)
  const prepare = (source = view, request = input) => prepareTakeover(ctx, source, request, signal)
  for (const change of [{ id: 'other' }, { revision: 3 }, { notice: 'forged' }, { confirmed: false },
    { turns: [{ ...input.turns[0], anchorId: 'forged' }] }]) {
    assert.deepEqual(await prepare(view, { ...input, ...change }), { ok: false, code: 'stale-preview' })
  }
  for (const change of [{ cwd: '/elsewhere' }, { workspaceId: 'other' }, { workspaceId: undefined }]) {
    assert.deepEqual(await prepare({ ...view, ...change }), { ok: false, code: 'invalid-workspace' })
  }
  assert.deepEqual(await prepare({ ...view, takeover: operation }), { ok: false, code: 'takeover-pending' })
  for (const change of [{ status: 'starting' }, { status: 'running' }, { cancelling: true }, { pendingPermission: true },
    { entries: [{ kind: 'user', stopReason: 'end_turn' }] }, { entries: [{ kind: 'permission', status: 'pending' }] },
    { entries: [{ kind: 'assistant', streaming: true }] }]) {
    assert.deepEqual(await prepare({ ...view, ...change }), { ok: false, code: 'takeover-busy' })
  }
  assert.deepEqual(writes, [])
})

test('pending and completed takeover both fence independent imports of the original', async t => {
  const { operation } = await prepared(t)
  for (const phase of ['pending', 'complete'] as const) {
    const h = harness(t, undefined, { takeover: { ...operation, phase } })
    h.mount()
    assert.equal((await h.post(h.request())).error.code, 'takeover-pending')
    assert.equal((await h.post(h.request('brief', en.session, 'entry-0'))).error.code, 'takeover-pending')
    assert.deepEqual(h.writes, [])
  }
})

test('pending operation pins the translation, conversion and source even if the wire revision did not change', async t => {
  const { ctx, view, operation, writes, attached } = await prepared(t)
  for (const change of [{ id: 'other' }, { profileId: 'other' }, { title: 'other' }, { updatedAt: 43 }, { revision: 5 },
    { entries: [{ ...view.entries[0], text: 'changed' }, ...view.entries.slice(1)] }]) {
    assert.deepEqual(await commitTakeover(ctx, { ...view, ...change }, operation, signal), { ok: false, code: 'stale-preview' })
  }
  for (const change of [{ locale: 'en' }, { locale: '../outside' }, { level: 'brief' }, { version: 2 }, { previewDigest: '0'.repeat(64) }]) {
    assert.deepEqual(await commitTakeover(ctx, view, { ...operation, ...change }, signal), { ok: false, code: 'stale-preview' })
  }
  assert.deepEqual(await commitTakeover(ctx, view, { ...operation, workspacePath: '/wrong' }, signal),
    { ok: false, code: 'invalid-workspace' })
  assert.deepEqual(writes, [])
  assert.deepEqual(attached, [])
})

test('candidate selection and cancellation distinguish absence from occupancy, uncertainty and completion', async t => {
  const { ctx, operation, environment, view, targetId, stored, writes, attached } = await prepared(t)
  assert.match(await nativeCandidate(ctx, '../unsafe'), /^session-[0-9a-f-]{36}$/)
  assert.equal(await canCancelTakeover(ctx, operation), true)
  assert.equal(await canCancelTakeover(ctx, { ...operation, phase: 'complete' }), false)
  environment.removed = true
  assert.equal(await canCancelTakeover(ctx, operation), false)
  environment.removed = false
  assert.equal(await canCancelTakeover(ctx, { ...operation, workspacePath: '/wrong' }), false)
  attached.push(targetId)
  assert.equal(await canCancelTakeover(ctx, operation), false)
  attached.pop()
  environment.failStat = true
  await assert.rejects(nativeCandidate(ctx, view.id), /storage unavailable/)
  assert.equal(await canCancelTakeover(ctx, operation), false)
  const commit = (abort = signal) => commitTakeover(ctx, view, operation, abort)
  const pending = { ok: false, code: 'takeover-pending' }
  assert.deepEqual(await commit(), pending)
  environment.failStat = false
  assert.deepEqual(await commit(AbortSignal.abort()), pending)
  environment.failCreate = true
  assert.deepEqual(await commit(), pending)
  assert.equal(await canCancelTakeover(ctx, operation), true)
  environment.failCreate = false
  stored.set(targetId, { header: { id: targetId, cwd: view.cwd, isSeeded: false }, events: [] })
  assert.notEqual(await nativeCandidate(ctx, view.id), targetId)
  assert.equal(await canCancelTakeover(ctx, operation), false)
  assert.deepEqual(await commit(), { ok: false, code: 'takeover-conflict' })
  assert.deepEqual(writes, [])
})

test('lost create receipt, read failure and failed attachment recover one immutable seed and preserve later events', async t => {
  const h = await prepared(t)
  const { ctx, view, operation, environment, targetId, stored } = h
  const commit = () => commitTakeover(ctx, structuredClone(view), structuredClone(operation), signal)
  const pending = { ok: false, code: 'takeover-pending' }
  environment.loseReceipt = true
  environment.failRead = true
  assert.deepEqual(await commit(), pending)
  assert.equal(await canCancelTakeover(ctx, operation), false)
  const log = stored.get(targetId)!
  const origin = log.events[3].data.source.origin
  assert.equal(origin.mode, 'takeover')
  assert.equal(origin.operationId, operation.operationId)
  assert.equal(origin.workspaceId, operation.workspaceId)
  assert.equal(origin.locale, 'zh')
  assert.equal(log.events.at(-2).data.title, view.title)
  environment.failRead = false
  environment.failAttach = true
  assert.deepEqual(await commit(), pending)
  environment.failAttach = false
  environment.skipAttach = true
  assert.deepEqual(await commit(), pending)
  assert.deepEqual(h.attached, [])
  environment.skipAttach = false
  const done = { ok: true, id: targetId, attached: true }
  assert.deepEqual(await commit(), done)
  log.events.push({ type: 'turn/start', seq: log.events.length, time: 5678, data: { turn: 2 } })
  const original = structuredClone(log)
  assert.deepEqual(await commit(), done)
  assert.deepEqual(stored.get(targetId), original)
  assert.deepEqual(h.attached, [targetId])
  assert.equal(h.writes.length, 1)
})

test('existing targets must contain the exact origin, closed history and native seed boundary', async t => {
  const { ctx, view, operation, environment, stored, targetId, writes, attached } = await prepared(t)
  environment.failRead = true
  const commit = () => commitTakeover(ctx, view, operation, signal)
  assert.deepEqual(await commit(), { ok: false, code: 'takeover-pending' })
  environment.failRead = false
  const original = stored.get(targetId)!
  for (const alter of [
    log => { log.header.cwd = '/other' }, log => { log.header.id = 'other' }, log => { log.header.isSeeded = true },
    log => { log.events[3].data.source.origin.operationId = 'other' },
    log => { log.events[3].data.source.origin.workspaceId = 'other' },
    log => { log.events[3].data.source.origin.mode = 'copy' },
    log => { log.events[4].data.content[0].text = 'altered' }, log => { log.events[7].data.callId = 'other' },
    log => { log.events.at(-1).data = { inherited: true } }, log => { log.events.pop() }, log => { log.events.length = 5 },
  ]) {
    const changed = structuredClone(original)
    alter(changed)
    stored.set(targetId, changed)
    const before = structuredClone(changed)
    assert.deepEqual(await commit(), { ok: false, code: 'takeover-conflict' })
    assert.deepEqual(stored.get(targetId), before)
    assert.equal(await canCancelTakeover(ctx, operation), false)
  }
  assert.equal(writes.length, 1)
  assert.deepEqual(attached, [])
})
