import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import test, { type TestContext } from 'node:test'
import type { CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { FakeAgentOptions } from '../fixtures/fake-agent.mts'
import { makeHarness, waitUntil } from '../fixtures/session-harness.mts'
import { branchPoints, buildHandoff } from '../src/lib/session-handoff.ts'
import type { AcpConversationView, AcpEntry } from '../src/lib/session-protocol.ts'
import { SESSION_API_PREFIX } from '../lib/session-routes.js'
import zh from '../locale/zh.json' with { type: 'json' }

const cwd = realpathSync(process.cwd())
const workspaceId = 'home'
const create = { action: 'create', cwd, profileId: 'codex', workspaceId, initialPrompt: 'Check the timer' } as const
const tSession = (key: keyof typeof zh.session, args?: Record<string, number>) =>
  zh.session[key].replace(/\{(\w+)\}/g, (_, k) => String(args?.[k]))
const wake = { source: 'test', summary: 'wake request' }

function confirmation(view: AcpConversationView) {
  const { turns, notice } = buildHandoff(view, 'summary', tSession)
  return { mode: 'takeover', id: view.id, revision: view.revision, level: 'summary', locale: 'zh', turns, notice,
    workspaceId, workspacePath: cwd, confirmed: true } as const
}

function nativeStore() {
  const logs = new Map<string, { header: { id: string; cwd: string; isSeeded: boolean }; events: SessionEvent[] }>()
  const attached: string[] = []
  const operations: string[] = []
  return { logs, attached, operations, failCreate: false, failAttach: false, locked: false,
    beforeCreate: undefined as (() => Promise<void>) | undefined }
}

async function setup(t: TestContext, native = nativeStore(), storage?: ReturnType<typeof makeHarness>['domains'],
  options: FakeAgentOptions = { loadSession: true }) {
  const h = makeHarness(t, options, {}, {}, storage)
  const workspace = { id: workspaceId, path: cwd, sessionIds: native.attached, async attachSession(id: string) {
    assert.ok(native.logs.has(id))
    if (native.failAttach) throw Error('attach failed')
    native.attached.push(id)
  } }
  h.ctx.provide('workspaceRegistry', { get: (id: string) => id === workspaceId ? workspace : undefined })
  h.ctx.provide('sessionPersistence', {
    async stat(id: string) {
      if (native.locked) throw Error('storage unavailable')
      const log = native.logs.get(id)
      return log && { header: log.header }
    },
    async open(id: string, mode: string) {
      assert.equal(mode, 'read')
      const log = native.logs.get(id)!
      return { header: log.header, async read(offset: number, length: number) {
        return { events: structuredClone(log.events.slice(offset, offset + length)) }
      }, async close() {} }
    },
  })
  h.ctx.provide('agents', { async create({ sessionId, meta, seed }: CreateAgentOptions) {
    const saved = Object.values(h.domains.get('acp_session')!.tables.conversations) as AcpConversationView[]
    const source = saved.find(record => record.takeover?.targetId === sessionId)
    assert.equal(source?.takeover?.phase, 'pending', 'record the operation before any native write')
    assert.equal(h.manager.state().processes.length, 0, 'stop ACP before publishing a native agent')
    assert.equal(meta?.cwd, cwd)
    assert.ok(seed && seed.length && sessionId)
    assert.ok(!native.logs.has(sessionId))
    native.operations.push(sessionId)
    await native.beforeCreate?.()
    if (native.failCreate) throw Error('simulated offline storage')
    native.logs.set(sessionId, { header: { id: sessionId, cwd, isSeeded: false },
      events: JSON.parse(JSON.stringify([...seed, { type: 'session/end-seed', seq: seed.length, time: Date.now(), data: {} }])) })
    return { async dispose() {} }
  } })
  await h.ready
  async function post(body: unknown, path: 'transfer' | 'action' = 'transfer', signal?: AbortSignal) {
    const route = h.routes.get(`${SESSION_API_PREFIX}/${path}`)!
    const result = await route.fetch(new Request(`http://localhost${route.path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
    }))
    return result.json()
  }
  async function start() {
    const id = (await h.manager.act(create))!
    await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
    return h.manager.conversation(id)!
  }
  return { ...h, native, start, post }
}

test('takeover is single-owner across clients, process restarts and missing acknowledgements', async t => {
  const h = await setup(t)
  const before = await h.start()
  const { id, entries } = before
  const input = confirmation(before)
  const target = `session-${id}`
  assert.equal(before.workspaceId, workspaceId)
  assert.deepEqual(h.native.operations, [])
  assert.equal((await h.post({ ...input, confirmed: false })).error.code, 'invalid-body')
  assert.equal((await h.post({ ...input, notice: 'fake' })).error.code, 'stale-preview')
  assert.equal((await h.post({ ...input, workspaceId: 'another' })).error.code, 'invalid-workspace')
  assert.equal(h.manager.conversation(id)?.live, true)
  const paused = Promise.withResolvers<void>()
  const creating = Promise.withResolvers<void>()
  h.native.beforeCreate = async () => { creating.resolve(); await paused.promise }
  const abort = new AbortController()
  const first = h.post(input, 'transfer', abort.signal)
  await Promise.race([creating.promise, first.then(result => assert.fail(JSON.stringify(result)))])
  try {
    abort.abort()
    assert.equal((await h.post(input)).error.code, 'takeover-busy')
    const companion = h.manager.createCompanionService()
    assert.throws(() => companion.beginAutonomousTurn(id, wake), /read-only/)
    await assert.rejects(companion.triggerWakePrompt(id, 'background', wake), /read-only/)
    for (const action of [{ action: 'prompt', text: 'late' }, { action: 'steer', text: 'late' },
      { action: 'config', optionId: 'mode', value: 'auto' }, { action: 'permission', requestId: 'old' },
      { action: 'cancel' }, { action: 'rename', title: 'late' }, { action: 'disconnect' },
      { action: 'restart', fresh: true }, { action: 'delete' }]) {
      assert.match((await h.post({ ...action, id }, 'action')).error.message, /read-only/)
    }
  } finally { paused.resolve() }
  const receipt = { ok: true, id: target, attached: true }
  assert.deepEqual(await first, receipt)
  assert.deepEqual(await h.post(input), receipt)
  assert.equal((await h.post({ ...input, mode: 'copy' })).error.code, 'takeover-pending')
  await h.manager.dispose()
  const restored = await setup(t, h.native, h.domains)
  assert.equal(restored.manager.state().conversations[0]?.takeover?.phase, 'complete')
  assert.deepEqual(restored.manager.conversation(id)?.entries, entries)
  assert.equal(restored.manager.conversation(id)?.updatedAt, before.updatedAt)
  assert.deepEqual(await restored.post(input), receipt)
  assert.deepEqual(h.native.attached, [target])
  assert.deepEqual(h.native.operations, [target])
  await assert.rejects(restored.manager.act({ action: 'prompt', id, text: 'do not redirect' }), /read-only/)
  assert.equal(restored.acps.length, 0)
})

test('failure to persist the intent prevents every native write, while an absent target permits explicit cancellation', async t => {
  const h = await setup(t)
  const view = await h.start()
  const { id } = view
  h.faults.refusePhase = 'pending'
  assert.equal((await h.post(confirmation(view))).error.code, 'handoff-unavailable')
  assert.deepEqual(h.native.operations, [])
  assert.equal(h.manager.conversation(id)?.takeover, undefined)
  h.faults.refusePhase = ''
  h.native.failCreate = true
  assert.equal((await h.post(confirmation(h.manager.conversation(id)!))).error.code, 'takeover-pending')
  const { operationId } = h.manager.conversation(id)!.takeover!
  const cancel = { mode: 'cancel', id, operationId, confirmed: true }
  assert.equal((await h.post({ ...cancel, confirmed: false })).error.code, 'invalid-body')
  h.native.locked = true
  assert.equal((await h.post(cancel)).error.code, 'takeover-conflict')
  h.native.locked = false
  assert.deepEqual(await h.post(cancel), { ok: true })
  assert.equal((await h.post({ ...cancel, mode: 'retry' })).error.code, 'stale-preview')
  assert.equal(h.manager.conversation(id)?.takeover, undefined)
  assert.equal(h.manager.conversation(id)?.ownerToken, operationId)
  assert.equal((await h.post({ action: 'prompt', id, text: 'stale queue' }, 'action')).error.code, 'takeover-conflict')
  assert.equal((await h.post({ action: 'prompt', id, ownerToken: operationId, text: 'continue' }, 'action')).ok, true)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.equal(h.manager.conversation(id)?.entries.filter(e => e.kind === 'user').length, 2)
  assert.equal(h.native.logs.size, 0)
})

test('retry verifies the complete seed and only fills the missing workspace and ownership receipts', async t => {
  const h = await setup(t)
  const first = await h.start()
  const { id } = first
  h.native.failAttach = true
  assert.equal((await h.post(confirmation(first))).error.code, 'takeover-pending')
  const { operationId, targetId } = h.manager.conversation(id)!.takeover!
  const retry = { mode: 'retry', id, operationId, confirmed: true }
  await h.manager.dispose()
  const restored = await setup(t, h.native, h.domains)
  assert.equal(restored.manager.state().conversations[0]?.takeover?.phase, 'pending')
  assert.equal((await restored.post({ ...retry, mode: 'cancel' })).error.code, 'takeover-conflict')
  const log = h.native.logs.get(targetId)!
  const marker = log.events.pop()!
  h.native.failAttach = false
  assert.equal((await restored.post(retry)).error.code, 'takeover-conflict')
  assert.deepEqual(h.native.attached, [])
  log.events.push(marker)
  restored.faults.refusePhase = 'complete'
  assert.equal((await restored.post(retry)).error.code, 'takeover-pending')
  assert.equal(restored.manager.conversation(id)?.takeover?.phase, 'pending')
  assert.deepEqual(h.native.attached, [targetId])
  restored.faults.refusePhase = ''
  assert.deepEqual(await restored.post(retry), { ok: true, id: targetId, attached: true })
  assert.deepEqual(h.native.attached, [targetId])
  assert.deepEqual(h.native.operations, [targetId])
  assert.equal(restored.acps.length, 0)
})

test('deleting a verified but unattached log cannot roll ownership back or recreate it after restart', async t => {
  const h = await setup(t)
  const first = await h.start()
  h.native.failAttach = true
  assert.equal((await h.post(confirmation(first))).error.code, 'takeover-pending')
  const { operationId, targetId } = h.manager.conversation(first.id)!.takeover!
  await h.manager.dispose()
  assert.ok(h.native.logs.delete(targetId))
  const restored = await setup(t, h.native, h.domains)
  for (const mode of ['cancel', 'retry']) {
    const result = await restored.post({ mode, id: first.id, operationId, confirmed: true })
    assert.equal(result.error.code, 'takeover-conflict')
  }
  assert.deepEqual(h.native.operations, [targetId])
  assert.equal(restored.manager.conversation(first.id)?.takeover?.phase, 'pending')
})

test('unverified descendant exit blocks both the initial takeover and a retry after the child disappears', async t => {
  const h = await setup(t, undefined, undefined, { waitForExitError: Error('cannot observe range') })
  const view = await h.start()
  assert.equal((await h.post(confirmation(view))).error.code, 'takeover-busy')
  assert.equal(h.manager.state().processes.length, 0)
  const { operationId } = h.manager.conversation(view.id)!.takeover!
  assert.equal((await h.post({ mode: 'retry', id: view.id, operationId, confirmed: true })).error.code, 'takeover-busy')
  assert.deepEqual(h.native.operations, [])
})

test('takeover and a wake crossing the same await cannot both accept work', async t => {
  const h = await setup(t)
  const before = await h.start()
  const sending = h.manager.triggerWakePrompt(before.id, 'background', wake)
  const receipt = h.manager.takeover(confirmation(before), new AbortController().signal)
  await assert.rejects(sending, /read-only/)
  assert.equal((await receipt).ok, true)
  assert.equal(h.manager.conversation(before.id)?.entries.some(e => e.kind === 'wake'), false)
  assert.equal(h.acps[0]!.recorded.filter(r => r.method === 'session/prompt').length, 1)
})

test('a crash during a long open turn preserves the most recent streamed checkpoint as interrupted', async t => {
  const release = Promise.withResolvers<string>()
  const h = await setup(t, undefined, undefined, { onPrompt(_, api) {
    api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still typing' } })
    return release.promise
  } })
  try {
    const id = (await h.manager.act(create))!
    await waitUntil(() => {
      const stored = h.domains.get('acp_session')?.tables.conversations?.[id] as AcpConversationView | undefined
      return !!stored?.entries.some(e => e.kind === 'assistant' && e.streaming && e.text === 'still typing')
    }, 3_000)
    const restored = await setup(t, h.native, h.domains)
    const view = restored.manager.conversation(id)!
    assert.equal(view.status, 'error')
    assert.ok(view.entries.some(e => e.kind === 'assistant' && !e.streaming && e.text === 'still typing'))
    assert.ok(view.entries.some(e => e.kind === 'user' && e.stopReason === 'interrupted'))
    assert.deepEqual(h.native.operations, [])
  } finally { release.resolve('end_turn') }
})

test('catalog subscribers see a remote stop before the child exits without publishing other vendor reasons', async t => {
  const h = await setup(t, undefined, undefined, { loadSession: true, onPrompt(params, api) {
    return (params.prompt as { text: string }[])[0]?.text === 'hold' ? api.cancelled.then(() => 'end_turn') : 'private-vendor-reason'
  } })
  const { id } = await h.start()
  assert.equal(h.manager.state().conversations[0]?.stopReason, undefined)
  await h.manager.act({ action: 'prompt', id, text: 'hold' })
  const reasons: (string | undefined)[] = []
  const stop = h.manager.subscribe(() => {
    const summary = h.manager.state().conversations[0]!
    if (summary.status === 'idle') reasons.push(summary.stopReason)
  })
  await h.manager.act({ action: 'stop_process', id: h.manager.state().processes[0]!.id })
  stop()
  assert.ok(reasons.length > 0 && reasons.every(reason => reason === 'cancelled'))
})

test('process rows track actual children and stale stop requests cannot stop a replacement', async t => {
  const h = await setup(t)
  await assert.rejects(h.manager.act({ ...create, workspaceId: 'wrong' }), /workspace/)
  const stagedId = (await h.manager.act({ action: 'stage', cwd, profileId: 'codex' }))!
  assert.equal(h.manager.state().conversations.length, 0)
  assert.equal(h.manager.state().processes[0]?.id, stagedId)
  const id = (await h.manager.act({ ...create, stagedId }))!
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.deepEqual(h.manager.state().processes.map(p => [p.id, p.conversationId]), [[stagedId, id]])
  assert.equal((await h.post({ action: 'stop_process', id: stagedId }, 'action')).ok, true)
  assert.equal(h.manager.state().processes.length, 0)
  const turn = h.manager.beginAutonomousTurn(id, wake)
  assert.equal(h.manager.state().processes.length, 0)
  assert.equal((await h.post(confirmation(h.manager.conversation(id)!))).error.code, 'takeover-busy')
  await h.manager.finishAutonomousTurn(id, turn, { stopReason: 'end_turn' })
  await h.manager.act({ action: 'restart', id })
  await assert.rejects(h.manager.act({ action: 'stop_process', id: stagedId }), /no longer active/)
  assert.equal(h.manager.conversation(id)?.live, true)
  assert.equal(h.manager.state().processes.length, 1)
  assert.deepEqual(h.native.operations, [])
})

test('branch selection excludes other contexts, open turns and all later evidence before applying budgets', () => {
  const entries: AcpEntry[] = [
    { id: 'before', kind: 'user', text: 'old', at: 0, endedAt: 1 },
    { id: 'reset', kind: 'notice', code: 'restarted_new', at: 1, message: 'restart' },
    { id: 'user', kind: 'user', text: 'task', at: 2, endedAt: 5, stopReason: 'end_turn' },
    { id: 'steer', kind: 'user', text: 'constraint', at: 3, steered: true },
    { id: 'plan', kind: 'plan', entries: [{ status: 'pending', content: 'original' }], at: 4 },
    { id: 'wake', kind: 'wake', source: 'timer', summary: 'check', at: 6, endedAt: 7 },
    { id: 'last', kind: 'user', text: 'late'.repeat(10_000), at: 8 },
    { id: 'new', kind: 'plan', entries: [{ status: 'pending', content: 'late' }], at: 9 },
  ]
  const live = { entries, status: 'running' } as const
  assert.deepEqual(branchPoints(live), [{ id: 'user', ordinal: 1 }, { id: 'wake', ordinal: 2 }])
  for (const level of ['brief', 'summary', 'detailed'] as const) {
    const first = buildHandoff(live, level, tSession, 'user')
    assert.deepEqual(first, buildHandoff({ status: 'idle', entries: entries.slice(0, 5) }, level, tSession))
    assert.match(first.text, /constraint.*original/s)
    assert.doesNotMatch(first.text, /old|late|check/)
    for (const cut of ['before', 'steer', 'last', 'unknown']) assert.deepEqual(buildHandoff(live, level, tSession, cut).turns, [])
  }
})
