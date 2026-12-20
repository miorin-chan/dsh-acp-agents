import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { createFakeAcp, type FakeAgentOptions } from '../fixtures/fake-agent.mts'
import { AcpError } from '../lib/acp-core.js'
import { AcpSessionProcess, extractToolFields } from '../lib/acp-session.js'
import { normalizeConfig, type ProfileConfig } from '../lib/config.js'
import { AcpSessionManager } from '../lib/session-manager.js'
import type { AcpConversationView, AcpEntry } from '../lib/session-protocol.js'
import { registerSessionRoutes, SESSION_API_PREFIX } from '../lib/session-routes.js'

function createMemoryStorage(ctx: Context) {
  const domains = new Map<string, { tables: Record<string, Record<string, unknown>>; global: unknown }>()
  const kv = {
    async open(descriptor: { name?: string }) {
      const name = descriptor?.name ?? 'default'
      let bucket = domains.get(name)
      if (bucket === undefined) {
        bucket = { tables: {}, global: null }
        domains.set(name, bucket)
      }
      return {
        async loadAll() {
          return structuredClone(bucket)
        },
        async putRecord(table: string, key: string, value: unknown) {
          bucket.tables[table] ??= {}
          bucket.tables[table][key] = structuredClone(value)
        },
        async deleteRecord(table: string, key: string) {
          if (bucket.tables[table] !== undefined) delete bucket.tables[table][key]
        },
        async close() {},
      }
    },
  }
  ctx.provide('storage', { backend: { get: () => ({ kv }) } })
  const facility = new DomainFacility(ctx, { backend: 'memory' })
  ctx.provide('storageDomain', facility)
  return { domains, facility }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function makeHarness(
  t: TestContext,
  fakeOptions: FakeAgentOptions | ((count: number) => FakeAgentOptions) = {},
  profileOverrides: Partial<ProfileConfig> = {},
  topOverrides: { readonly sessionTimeoutMs?: number; readonly sessionIdleTimeoutMs?: number } = {},
  existingStorage?: ReturnType<typeof createMemoryStorage>['domains'],
) {
  const ctx = new Context()
  const routes = new Map<string, ConnectionFetchRoute>()
  ctx.provide('connection', {
    fetch: {
      register(route: ConnectionFetchRoute) {
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
    },
  })
  ctx.provide('workingDirectory', { defaultDirectory: process.cwd() })
  const store = createMemoryStorage(ctx)
  if (existingStorage !== undefined) {
    for (const [key, val] of existingStorage) store.domains.set(key, structuredClone(val))
  }

  let spawns = 0
  const acps: ReturnType<typeof createFakeAcp>[] = []
  const spawn = (spec: Parameters<ReturnType<typeof createFakeAcp>['spawn']>[0]) => {
    const opts = typeof fakeOptions === 'function' ? fakeOptions(spawns) : fakeOptions
    spawns += 1
    const fake = createFakeAcp(opts)
    acps.push(fake)
    return fake.spawn(spec)
  }

  const config = normalizeConfig({
    profiles: [{
      id: 'codex',
      label: 'Codex',
      command: 'fake-codex',
      args: ['acp'],
      ...profileOverrides,
    }],
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    ...topOverrides.sessionTimeoutMs === undefined ? {} : { sessionTimeoutMs: topOverrides.sessionTimeoutMs },
    ...topOverrides.sessionIdleTimeoutMs === undefined ? {} : { sessionIdleTimeoutMs: topOverrides.sessionIdleTimeoutMs },
  })

  const manager = new AcpSessionManager(ctx, config, spawn)
  const ready = manager.open()
  registerSessionRoutes(ctx, manager, ready)

  t.after(async () => {
    await manager.dispose()
    await ctx.fiber.dispose()
  })

  return { ctx, manager, ready, routes, acps, domains: store.domains }
}

test('extractToolFields parses diffs, terminal command/output/exitCode, locations, and rawInput', () => {
  const fields = extractToolFields({
    title: 'Edit & test',
    kind: 'execute',
    rawInput: { argv: ['npm', 'test'], cwd: '/repo' },
    rawOutput: { stdout: 'all pass', stderr: 'warning', exitCode: 0 },
    content: [
      { type: 'diff', path: 'src/a.ts', oldText: 'old', newText: 'new' },
      { type: 'terminal', output: 'extra line', exitCode: 2 },
    ],
    locations: [{ path: 'src/a.ts', line: 42 }, { path: '' }],
  })

  assert.equal(fields.title, 'Edit & test')
  assert.equal(fields.toolKind, 'execute')
  assert.equal(fields.command, 'npm test')
  assert.deepEqual(fields.diffs, [{ path: 'src/a.ts', oldText: 'old', newText: 'new' }])
  assert.deepEqual(fields.locations, [{ path: 'src/a.ts', line: 42 }])
  assert.deepEqual(fields.rawInput, { argv: ['npm', 'test'], cwd: '/repo' })
  assert.match(fields.output ?? '', /extra line/)
  assert.match(fields.output ?? '', /all pass/)
  assert.match(fields.output ?? '', /warning/)
  assert.equal(fields.exitCode, 2)
  assert.equal(fields.truncated, undefined)
  assert.equal(extractToolFields({ rawInput: { preview: 'literal' } }).truncated, undefined)
  assert.equal(extractToolFields({ rawInput: { data: 'x'.repeat(16_000) } }).truncated, true)
  assert.equal(extractToolFields({ rawOutput: 'x'.repeat(16_000) }).truncated, undefined)
  assert.equal(extractToolFields({ rawOutput: 'x'.repeat(16_001) }).truncated, true)

  // Oversized diffs and excess diff count are bounded without splitting surrogate pairs
  const emojiBoundary = `${'x'.repeat(63_999)}🐳tail`
  const manyDiffs = Array.from({ length: 25 }, (_, i) => ({
    type: 'diff',
    path: `src/file-${String(i)}.ts`,
    oldText: i === 0 ? emojiBoundary : 'o'.repeat(20_000),
    newText: i === 0 ? 'n'.repeat(100_000) : 'n'.repeat(20_000),
  }))
  const bounded = extractToolFields({ title: 'Huge edit', kind: 'edit', content: manyDiffs })
  assert.equal(bounded.truncated, true)
  assert.equal(extractToolFields({ content: manyDiffs.map(d => ({ ...d, oldText: '', newText: 'x' })) }).truncated, true)
  assert.ok(bounded.diffs !== undefined && bounded.diffs.length > 0 && bounded.diffs.length <= 20)
  assert.ok(bounded.diffs[0]!.oldText!.endsWith('\n…'))
  assert.equal(/\p{Cs}/u.test(bounded.diffs[0]!.oldText!), false)
  assert.ok(bounded.diffs[0]!.newText.length <= 64_002)
  assert.ok(bounded.diffs[0]!.newText.endsWith('\n…'))
  const totalDiffChars = bounded.diffs.reduce((sum, d) => sum + (d.oldText?.length ?? 0) + d.newText.length, 0)
  assert.ok(totalDiffChars <= 210_000)
})

test('manages multi-turn conversation, initialPrompt, rename, persistence restore, and delete', async t => {
  const { manager, ready, domains } = makeHarness(t, {
    async onPrompt(params, api) {
      const promptBlocks = params.prompt as { text?: string }[]
      const userText = promptBlocks?.[0]?.text ?? ''
      api.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking... ' } })
      api.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Run tests',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'npm test' },
      })
      api.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'completed',
        content: [
          { type: 'terminal', output: 'ok', exitCode: 0 },
          { type: 'diff', path: 'src/app.ts', oldText: 'a', newText: 'b' },
        ],
        locations: [{ path: 'src/app.ts', line: 10 }],
      })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Reply to: ${userText}` } })
      api.update({ sessionUpdate: 'usage_update', used: 1200, size: 8000, cost: { amount: 0.0125, currency: 'USD' } })
      return 'end_turn'
    },
  })
  await ready

  const id = (await manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'Hello turn 1',
  }))!
  await waitUntil(() => manager.conversation(id)?.status === 'idle')

  await manager.act({ action: 'rename', id, title: 'Custom Pinned Title' })
  await manager.act({ action: 'prompt', id, text: 'Second turn question' })
  await waitUntil(() => manager.conversation(id)?.status === 'idle' && (manager.conversation(id)?.entries.filter(e => e.kind === 'user').length ?? 0) === 2)

  const view = manager.conversation(id)!
  assert.equal(view.title, 'Custom Pinned Title')
  assert.equal(view.live, true)
  assert.deepEqual(view.usage, { used: 1200, size: 8000, cost: { amount: 0.0125, currency: 'USD' } })
  const tool = view.entries.find(e => e.kind === 'tool')
  assert.equal(tool?.kind, 'tool')
  if (tool?.kind === 'tool') {
    assert.equal(tool.status, 'completed')
    assert.equal(tool.command, 'npm test')
    assert.equal(tool.exitCode, 0)
    assert.equal(tool.diffs?.[0]?.path, 'src/app.ts')
    assert.deepEqual(tool.locations, [{ path: 'src/app.ts', line: 10 }])
  }
  const assistants = view.entries.filter(e => e.kind === 'assistant')
  assert.equal(assistants.length, 2)
  assert.equal(assistants[0]?.text, 'Reply to: Hello turn 1')
  assert.equal(assistants[1]?.text, 'Reply to: Second turn question')
  const users = view.entries.filter(e => e.kind === 'user')
  assert.equal(users.length, 2)
  for (const userEntry of users) {
    assert.ok(userEntry.endedAt !== undefined && userEntry.endedAt >= userEntry.at)
    assert.deepEqual(userEntry.turnUsage, { used: 1200, size: 8000, cost: { amount: 0.0125, currency: 'USD' } })
  }

  const updatedAtBeforeDisconnect = manager.conversation(id)!.updatedAt
  const entryCountBeforeDisconnect = manager.conversation(id)!.entries.length
  await manager.act({ action: 'disconnect', id })
  assert.equal(manager.conversation(id)?.live, false)
  assert.equal(manager.conversation(id)?.status, 'idle')
  assert.equal(manager.conversation(id)?.updatedAt, updatedAtBeforeDisconnect)
  assert.equal(manager.conversation(id)?.entries.length, entryCountBeforeDisconnect)

  // Simulate process restart against persisted storage (including interrupted turn conversion).
  const snapshot = structuredClone(domains)
  const convMap = snapshot.get('acp_session')?.tables.conversations as Record<string, { status: string }>
  convMap['interrupted-conv'] = {
    ...(structuredClone(convMap[id]) as Record<string, unknown>),
    id: 'interrupted-conv',
    status: 'running',
  } as unknown as { status: string }
  const restored = makeHarness(t, {}, {}, {}, snapshot)
  await restored.ready
  assert.equal(restored.manager.conversation(id)?.status, 'idle')
  assert.equal(restored.manager.conversation(id)?.live, false)
  const interrupted = restored.manager.conversation('interrupted-conv')!
  assert.equal(interrupted.status, 'error')
  assert.equal(interrupted.entries.at(-1)?.kind, 'error')
  if (interrupted.entries.at(-1)?.kind === 'error') {
    assert.equal(interrupted.entries.at(-1)?.code, 'interrupted')
  }

  await restored.manager.act({ action: 'delete', id })
  assert.equal(restored.manager.conversation(id), undefined)
  assert.equal(restored.manager.state().conversations.some(c => c.id === id), false)
})

// Two test-only readings of the same snapshot. Keep excerpts separate from tool evidence.
function handoffSample(view: AcpConversationView, detail: 'brief' | 'detailed') {
  const boundary = view.entries.findLastIndex(e => e.kind === 'notice' && e.code === 'restarted_new')
  const context = view.entries.slice(boundary + 1)
  const latestPlan = context.findLast(e => e.kind === 'plan')
  const turns: { anchor: Extract<AcpEntry, { kind: 'user' | 'wake' }>; body: AcpEntry[] }[] = []
  for (const entry of context) {
    if (entry.kind === 'wake' || (entry.kind === 'user' && !entry.steered)) {
      turns.push({ anchor: entry, body: [] })
    } else {
      turns.at(-1)?.body.push(entry)
    }
  }
  return turns.map(({ anchor, body }) => {
    const last = body.findLast(e => e.kind !== 'notice' && e.kind !== 'plan')
    const reply = anchor.endedAt !== undefined && anchor.stopReason === 'end_turn'
      && last?.kind === 'assistant' && !last.streaming && !last.truncated && last.text.trim() !== ''
      ? last.text : undefined
    const facts: string[] = []
    for (const entry of body) {
      if (entry.kind === 'user') facts.push(`steer ${entry.text}`)
      if (entry.kind === 'assistant' && detail === 'detailed' && (entry !== last || !reply)) {
        facts.push(`fragment ${entry.text}`)
      }
      if (entry.kind === 'tool' && (detail === 'detailed' || entry.status !== 'completed' || entry.exitCode)) {
        facts.push(`${entry.toolKind ?? 'tool'} ${entry.status} exit=${entry.exitCode ?? '?'}`)
        if (detail === 'detailed') {
          if (entry.truncated) facts.push('preview truncated')
          for (const loc of entry.locations ?? []) facts.push(`location ${loc.path}`)
          for (const diff of entry.diffs ?? []) facts.push(`diff ${diff.path}`)
        }
      }
      if (entry === latestPlan) {
        for (const item of entry.entries) if (item.status !== 'completed') facts.push(`todo ${item.content}`)
      }
      if (entry.kind === 'error') facts.push(`error ${entry.message}`)
      if (entry.kind === 'permission') {
        const choice = entry.options.find(o => o.optionId === entry.selectedOptionId)
        facts.push(`historical request ${choice?.kind ?? entry.status}`)
      }
    }
    return {
      input: anchor.kind === 'wake' ? `wake ${anchor.source} ${anchor.summary}` : anchor.text,
      reason: anchor.stopReason ?? 'unknown', facts, reply,
    }
  })
}

test('handoff samples preserve steering, reused tool ids and unfinished work across load and reset', async t => {
  const proceed = Promise.withResolvers<void>()
  let round = 0
  const h = makeHarness(t, {
    loadSession: true, steering: true,
    onSteer: () => ({ outcome: 'injected' }),
    async onPrompt(_params, api) {
      const say = (text: string) => api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
      const plan = (content: string) => api.update({ sessionUpdate: 'plan', entries: [{ content, status: 'pending' }] })
      switch (++round) {
        case 1:
          say('Inspecting dates')
          await proceed.promise
          api.update({ sessionUpdate: 'tool_call', toolCallId: '1', kind: 'read', status: 'completed', locations: [{ path: 'api.ts' }] })
          api.update({ sessionUpdate: 'tool_call', toolCallId: '2', kind: 'edit', status: 'completed',
            content: [{ type: 'diff', path: 'parser.ts', oldText: 'date', newText: 'date ?? null' }] })
          plan('Run tests')
          say('Handled empty dates')
          return 'end_turn'
        case 2:
          plan('Retry')
          api.update({ sessionUpdate: 'tool_call_update', toolCallId: '1', kind: 'execute', status: 'in_progress',
            rawOutput: { stdout: 'LOG'.repeat(10_000) } })
          api.update({ sessionUpdate: 'tool_call_update', toolCallId: '1', status: 'failed', rawOutput: { exitCode: 1 } })
          plan('Check timezone case')
          say('Retrying')
          await api.cancelled
          return 'cancelled'
        case 3:
          say('Running checks')
          api.update({ sessionUpdate: 'tool_call', toolCallId: '1', status: 'failed', kind: 'execute' })
          return 'end_turn'
        default:
          return 'end_turn'
      }
    },
  })
  await h.ready
  const id = (await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Fix export' }))!
  const idle = () => waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  await waitUntil(() => h.manager.conversation(id)?.entries.at(-1)?.kind === 'assistant')
  await h.manager.act({ action: 'steer', id, text: 'Keep API' })
  proceed.resolve()
  await idle()
  await h.manager.act({ action: 'disconnect', id })
  const service = h.manager.createCompanionService()
  await service.triggerWakePrompt(id, 'PRIVATE background prompt', { source: 'ci', summary: 'Check export' })
  await waitUntil(() => h.manager.conversation(id)?.entries.some(e => e.kind === 'assistant' && e.text === 'Retrying'))
  await h.manager.act({ action: 'cancel', id })
  await idle()
  await h.manager.act({ action: 'prompt', id, text: 'Recheck' })
  await idle()
  await h.manager.act({ action: 'disconnect', id })
  const restored = makeHarness(t, {}, {}, {}, h.domains)
  await restored.ready
  const view = restored.manager.createCompanionService().getConversation(id)!
  assert.equal(view.entries.find(e => e.kind === 'user' && e.steered)?.stopReason, undefined)
  assert.equal(h.acps[1]?.recorded.some(r => r.method === 'session/load'), true)
  assert.deepEqual(view.entries.filter(e => e.kind === 'plan').map(e => e.entries[0]?.content), ['Run tests', 'Check timezone case'])
  assert.deepEqual(view.entries.filter(e => e.kind === 'tool').map(e => [e.toolKind, e.status]), [
    ['read', 'completed'], ['edit', 'completed'], ['execute', 'failed'], ['execute', 'failed'],
  ])
  assert.ok(!JSON.stringify(view).includes('PRIVATE'))
  const brief = handoffSample(view, 'brief')
  assert.deepEqual(brief, [
    { input: 'Fix export', reason: 'end_turn', facts: ['steer Keep API'], reply: 'Handled empty dates' },
    { input: 'wake ci Check export', reason: 'cancelled', facts: ['execute failed exit=1', 'todo Check timezone case'], reply: undefined },
    { input: 'Recheck', reason: 'end_turn', facts: ['execute failed exit=?'], reply: undefined },
  ])
  const detailed = handoffSample(view, 'detailed')
  assert.deepEqual(detailed[0]?.facts, ['fragment Inspecting dates', 'steer Keep API', 'read completed exit=?',
    'location api.ts', 'edit completed exit=?', 'diff parser.ts'])
  assert.deepEqual(detailed[1]?.facts, ['execute failed exit=1', 'preview truncated', 'todo Check timezone case', 'fragment Retrying'])
  assert.deepEqual(detailed[2]?.facts, ['fragment Running checks', 'execute failed exit=?'])
  assert.doesNotMatch(JSON.stringify([brief, detailed]), /LOG/)
  await h.manager.act({ action: 'restart', id, fresh: true })
  await h.manager.act({ action: 'prompt', id, text: 'New task' })
  await idle()
  const fresh = service.getConversation(id)!
  assert.equal(fresh.entries[0]?.id, view.entries[0]?.id)
  assert.deepEqual(handoffSample(fresh, 'brief'), [{ input: 'New task', reason: 'end_turn', facts: [], reply: undefined }])
})

test('handoff keeps failed, interrupted and unknown turns distinct after reopening and continuing', async t => {
  let first = true
  const h = makeHarness(t, {
    loadSession: true,
    async onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial answer' } })
      if (first) {
        first = false
        throw new Error('prompt failed')
      }
      await api.requestPermission({ sessionId: 'sess-test', toolCall: { title: 'Write', kind: 'edit' },
        options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }] })
      return 'end_turn'
    },
  })
  await h.ready
  const id = (await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Start' }))!
  await waitUntil(() => h.manager.conversation(id)?.status === 'error')
  await h.manager.act({ action: 'prompt', id, text: 'Retry' })
  await waitUntil(() => h.manager.conversation(id)?.pendingPermission === true)
  // Reopen the last persisted running snapshot, with no clean shutdown of the first manager.
  const recovered = makeHarness(t, { loadSession: true }, {}, {}, h.domains)
  await recovered.ready
  const manager = recovered.manager
  const service = manager.createCompanionService()
  assert.equal(service.getConversation(id)?.pendingPermission, false)
  await manager.act({ action: 'prompt', id, text: 'Continue' })
  await waitUntil(() => manager.conversation(id)?.status === 'idle')
  const wake = service.beginAutonomousTurn(id, { source: 'review', summary: 'Check' })
  service.pushAutonomousUpdate(id, wake, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Unconfirmed' } })
  await service.finishAutonomousTurn(id, wake)
  const again = makeHarness(t, {}, {}, {}, recovered.domains)
  await again.ready
  const view = again.manager.createCompanionService().getConversation(id)!
  const brief = handoffSample(view, 'brief')
  assert.deepEqual(brief.map(turn => turn.reason), ['error', 'interrupted', 'end_turn', 'unknown'])
  assert.ok(brief.every(turn => turn.reply === undefined))
  assert.match(brief[0]!.facts[0]!, /prompt failed/)
  assert.deepEqual(brief[1]?.facts, ['historical request cancelled', 'error DSH closed while this turn was running'])
  assert.equal(view.entries.filter(e => e.kind === 'error' && e.code === 'interrupted').length, 1)
  assert.equal(view.stopReason, 'end_turn') // The session-level queue fallback is not evidence about a turn.
})

test('handoff distinguishes exact-length replies, clipping, token limits and a failed edit on disconnect', async t => {
  const h = makeHarness(t, {
    onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Not done' } })
      return 'max_tokens'
    },
  })
  await h.ready
  const id = (await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Check' }))!
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  await h.manager.act({ action: 'disconnect', id })
  const service = h.manager.createCompanionService()
  for (const parts of [['x'.repeat(400_001)], ['x'.repeat(400_000), 'more'], ['x'.repeat(400_000)]]) {
    const turn = service.beginAutonomousTurn(id, { source: 'ci', summary: 'Report' })
    for (const text of parts) service.pushAutonomousUpdate(id, turn, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    await service.finishAutonomousTurn(id, turn, { stopReason: 'end_turn' })
  }
  const pending = service.beginAutonomousTurn(id, { source: 'ci', summary: 'Attempt' })
  service.pushAutonomousUpdate(id, pending, { sessionUpdate: 'tool_call', toolCallId: '1', kind: 'edit',
    status: 'failed', locations: [{ path: 'unconfirmed.ts' }] })
  await h.manager.act({ action: 'disconnect', id })
  const restored = makeHarness(t, {}, {}, {}, h.domains)
  await restored.ready
  const view = restored.manager.createCompanionService().getConversation(id)!
  assert.deepEqual(view.entries.filter(e => e.kind === 'assistant').map(e => e.truncated), [undefined, true, true, undefined])
  const brief = handoffSample(view, 'brief')
  assert.deepEqual(brief.map(e => e.reason), ['max_tokens', 'end_turn', 'end_turn', 'end_turn', 'cancelled'])
  assert.deepEqual(brief.map(e => e.reply?.length), [undefined, undefined, undefined, 400_000, undefined])
  assert.deepEqual(handoffSample(view, 'detailed').at(-1)?.facts, ['edit failed exit=?', 'location unconfirmed.ts'])
})

test('handles strict session/load resume, lazy wake on prompt, error without silent fallback, and explicit fresh restart', async t => {
  const { manager, ready, acps } = makeHarness(t, spawnIndex => {
    if (spawnIndex === 0) {
      return {
        loadSession: true,
        sessionId: 'acp-original-1',
        async onPrompt(_p, api) {
          api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first run reply' } })
          return 'end_turn'
        },
      }
    }
    if (spawnIndex === 1) {
      return {
        loadSession: true,
        loadSessionReplayUpdates: [
          { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed duplicate text' } },
        ],
        async onPrompt(params, api) {
          api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `resumed got ${params.sessionId}` } })
          return 'end_turn'
        },
      }
    }
    if (spawnIndex === 2) {
      return {
        loadSession: true,
        sessionId: 'acp-never-used-3',
        loadSessionError: { code: -32603, message: 'session expired' },
      }
    }
    return {
      loadSession: true,
      sessionId: 'acp-fresh-4',
    }
  })
  await ready

  const id = (await manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'hi' }))!
  // create returns immediately with initial user entry and title already present.
  assert.equal(manager.conversation(id)?.title, 'hi')
  assert.equal(manager.conversation(id)?.entries[0]?.kind, 'user')
  await waitUntil(() => manager.conversation(id)?.status === 'idle')
  assert.equal(manager.conversation(id)?.canLoadSession, true)
  const beforeEntries = manager.conversation(id)!.entries.length

  // Disconnecting does not add notices; next prompt lazily wakes via session/load and suppresses replayed history.
  await manager.act({ action: 'disconnect', id })
  assert.equal(manager.conversation(id)?.live, false)
  assert.equal(manager.conversation(id)?.entries.length, beforeEntries)

  await manager.act({ action: 'prompt', id, text: 'after lazy wake' })
  await waitUntil(() => manager.conversation(id)?.status === 'idle')
  const afterResume = manager.conversation(id)!
  assert.equal(afterResume.live, true)
  assert.equal(afterResume.entries.some(e => 'text' in e && typeof e.text === 'string' && e.text.includes('replayed duplicate text')), false)
  assert.equal(afterResume.entries.some(e => e.kind === 'notice'), false)
  assert.equal(acps[1]?.recorded.some(r => r.method === 'session/load'), true)
  assert.equal(acps[1]?.recorded.some(r => r.method === 'session/new'), false)
  assert.match(afterResume.entries.at(-1)?.kind === 'assistant' ? (afterResume.entries.at(-1) as { text: string }).text : '', /resumed got acp-original-1/)

  // Spawn 2: session/load throws AcpRpcError -> fails honestly WITHOUT silent fallback to session/new or orphaned user entry!
  await manager.act({ action: 'disconnect', id })
  const countBeforeFailedWake = manager.conversation(id)!.entries.length
  await assert.rejects(
    () => manager.act({ action: 'prompt', id, text: 'should stay in draft' }),
    /session\/load failed.*session expired/i,
  )
  assert.equal(acps[2]?.recorded.some(r => r.method === 'session/load'), true)
  assert.equal(acps[2]?.recorded.some(r => r.method === 'session/new'), false)
  assert.equal(manager.conversation(id)?.live, false)
  assert.equal(manager.conversation(id)?.status, 'error')
  assert.equal(manager.conversation(id)?.entries.length, countBeforeFailedWake)

  // Spawn 3: explicit fresh restart skips session/load and announces the fresh context boundary.
  await manager.act({ action: 'restart', id, fresh: true })
  assert.equal(acps[3]?.recorded.some(r => r.method === 'session/load'), false)
  assert.equal(acps[3]?.recorded.some(r => r.method === 'session/new'), true)
  const freshNotice = manager.conversation(id)?.entries.at(-1)
  assert.equal(freshNotice?.kind, 'notice')
  if (freshNotice?.kind === 'notice') assert.equal(freshNotice.code, 'restarted_new')
})

test('handles permission policies (ask, allow, reject), duplicate resolution, and cancellation', async t => {
  const outcomes: unknown[] = []
  let releaseTurn: (() => void) | undefined
  const askHarness = makeHarness(t, {
    async onPrompt(_p, api) {
      outcomes.push(await api.requestPermission({
        sessionId: 'sess-test',
        toolCall: {
          title: 'Write config',
          kind: 'edit',
          content: [{ type: 'diff', path: 'x.ts', oldText: '1', newText: '2' }],
        },
        options: [
          { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
        ],
      }))
      await new Promise<void>(resolve => { releaseTurn = resolve })
      return 'end_turn'
    },
  }, { sessionPermission: 'ask' })
  await askHarness.ready

  const id = (await askHarness.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'edit' }))!
  await waitUntil(() => askHarness.manager.state().conversations[0]?.pendingPermission === true)

  const conv = askHarness.manager.conversation(id)!
  const perm = conv.entries.find(e => e.kind === 'permission')
  assert.equal(perm?.kind, 'permission')
  if (perm?.kind === 'permission') {
    assert.equal(perm.diffs?.[0]?.path, 'x.ts')
    await askHarness.manager.act({ action: 'permission', id, requestId: perm.requestId, optionId: 'allow-1' })
    await assert.rejects(
      () => askHarness.manager.act({ action: 'permission', id, requestId: perm.requestId, optionId: 'allow-1' }),
      /no longer pending/,
    )
  }
  releaseTurn?.()
  await waitUntil(() => askHarness.manager.conversation(id)?.status === 'idle')
  assert.deepEqual(outcomes[0], { outcome: { outcome: 'selected', optionId: 'allow-1' } })

  // Policy = allow auto-answers allow_once; policy = reject auto-answers reject_once; pending on cancel -> cancelled
  const autoOutcomes: unknown[] = []
  const allowHarness = makeHarness(t, {
    async onPrompt(_p, api) {
      autoOutcomes.push(await api.requestPermission({
        sessionId: 'sess-test',
        toolCall: { title: 'Run shell', kind: 'execute', rawInput: { command: 'echo hi' } },
        options: [
          { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
        ],
      }))
      return 'end_turn'
    },
  }, { sessionPermission: 'allow' })
  await allowHarness.ready
  const id2 = (await allowHarness.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'go' }))!
  await waitUntil(() => allowHarness.manager.conversation(id2)?.status === 'idle')
  assert.deepEqual(autoOutcomes[0], { outcome: { outcome: 'selected', optionId: 'allow-1' } })

  const rejectOutcomes: unknown[] = []
  const rejectHarness = makeHarness(t, {
    async onPrompt(_p, api) {
      rejectOutcomes.push(await api.requestPermission({
        sessionId: 'sess-test',
        toolCall: { title: 'Write secret', kind: 'edit' },
        options: [
          { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
        ],
      }))
      return 'end_turn'
    },
  }, { sessionPermission: 'reject' })
  await rejectHarness.ready
  const idReject = (await rejectHarness.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'no' }))!
  await waitUntil(() => rejectHarness.manager.conversation(idReject)?.status === 'idle')
  assert.deepEqual(rejectOutcomes[0], { outcome: { outcome: 'selected', optionId: 'reject-1' } })
  assert.deepEqual(handoffSample(rejectHarness.manager.conversation(idReject)!, 'brief')[0]?.facts, ['historical request reject_once'])

  const cancelOutcomes: unknown[] = []
  const cancelHarness = makeHarness(t, {
    async onPrompt(_p, api) {
      const result = await api.requestPermission({
        sessionId: 'sess-test',
        toolCall: { title: 'Pending approval' },
        options: [{ optionId: 'allow-1', name: 'Allow', kind: 'allow_once' }],
      })
      cancelOutcomes.push(result)
      await api.cancelled
      return 'cancelled'
    },
  }, { sessionPermission: 'ask' })
  await cancelHarness.ready
  const id3 = (await cancelHarness.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'wait' }))!
  await waitUntil(() => cancelHarness.manager.state().conversations[0]?.pendingPermission === true)
  await cancelHarness.manager.act({ action: 'cancel', id: id3 })
  await waitUntil(() => cancelHarness.manager.conversation(id3)?.status === 'idle')
  assert.deepEqual(cancelOutcomes[0], { outcome: { outcome: 'cancelled' } })
  const cancelledPerm = cancelHarness.manager.conversation(id3)?.entries.find(e => e.kind === 'permission')
  assert.equal(cancelledPerm?.kind === 'permission' ? cancelledPerm.status : undefined, 'cancelled')
})

test('preserves grouped configOptions, distinguishes boolean vs string true/false selects, and validates values', async t => {
  const { manager, ready } = makeHarness(t, {
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'm-fast',
        options: [
          { group: 'fast', name: 'Fast', options: [{ value: 'm-fast', name: 'Fast Model' }] },
          { group: 'deep', name: 'Deep', options: [{ value: 'm-deep', name: 'Deep Model' }] },
        ],
      },
      {
        id: 'strict_select',
        name: 'Strict Select',
        type: 'select',
        currentValue: 'false',
        options: [{ value: 'true', name: 'True' }, { value: 'false', name: 'False' }],
      },
      {
        id: 'verbose',
        name: 'Verbose',
        type: 'boolean',
        currentValue: false,
      },
    ],
  })
  await ready

  const id = (await manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'open session' }))!
  await waitUntil(() => manager.conversation(id)?.status === 'idle')
  const conv = manager.conversation(id)!
  assert.equal(conv.configOptions[0]?.groups?.length, 2)

  await manager.act({ action: 'config', id, optionId: 'model', value: 'm-deep' })
  await manager.act({ action: 'config', id, optionId: 'strict_select', value: 'true' })
  await manager.act({ action: 'config', id, optionId: 'verbose', value: true })
  const updated = manager.conversation(id)!
  assert.equal(updated.configOptions[0]?.currentValue, 'm-deep')
  assert.equal(updated.configOptions[1]?.currentValue, 'true')
  assert.equal(updated.configOptions[2]?.currentValue, true)

  await assert.rejects(() => manager.act({ action: 'config', id, optionId: 'model', value: 'nonexistent' }))
  await assert.rejects(() => manager.act({ action: 'config', id, optionId: 'verbose', value: 'true' }))

  // Shared startup negotiation verifies final option state (rejects reverted effort/model)
  const reverted = createFakeAcp({
    configOptions: [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'm-fast', options: [{ value: 'm-fast', name: 'Fast' }, { value: 'm-deep', name: 'Deep' }] },
      { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'ask', options: [{ value: 'ask', name: 'Ask' }, { value: 'auto', name: 'Auto' }] },
    ],
    onSetConfig(params, applied) {
      if (params.configId === 'mode') {
        return applied.map(opt => (opt as { id?: string }).id === 'effort' ? { ...(opt as object), currentValue: 'low' } : opt)
      }
      return applied
    },
  })
  await assert.rejects(
    () => AcpSessionProcess.start({
      command: 'fake',
      args: [],
      env: {},
      cwd: process.cwd(),
      disposeEofGraceMs: 40,
      disposeGraceMs: 25,
      spawn: reverted.spawn,
      model: 'm-deep',
      effort: 'high',
      sessionOptions: { mode: 'auto' },
    }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal),
    (err: unknown) => err instanceof AcpError
      && err.stage === 'configuration'
      && /"effort".*"high".*final state: "low"/.test(err.message),
  )
})

test('enforces TEXT_LIMIT across chunks, protocolVersion v1, auth hint, prompt timeout disposal, and EOF teardown', async t => {
  // 1. protocolVersion !== 1
  const badProto = createFakeAcp({ protocolVersion: 2 })
  await assert.rejects(
    () => AcpSessionProcess.start({
      command: 'fake',
      args: [],
      env: {},
      cwd: process.cwd(),
      disposeEofGraceMs: 40,
      disposeGraceMs: 25,
      spawn: badProto.spawn,
    }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal),
    (err: unknown) => err instanceof AcpError && err.stage === 'initialize' && /protocol version 1/i.test(err.message),
  )

  // 2. Auth hint (-32000) with authMethods
  const authFail = createFakeAcp({
    authMethods: [{ id: 'login', name: 'Run `codex login` first' }],
    sessionNewError: { code: -32000, message: 'unauthorized' },
  })
  await assert.rejects(
    () => AcpSessionProcess.start({
      command: 'fake',
      args: [],
      env: {},
      cwd: process.cwd(),
      disposeEofGraceMs: 40,
      disposeGraceMs: 25,
      spawn: authFail.spawn,
    }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal),
    (err: unknown) => err instanceof AcpError && /Run `codex login` first/.test(err.message),
  )

  // 3. TEXT_LIMIT enforced across multiple streamed chunks (limit is 400_000)
  const chunkHarness = makeHarness(t, {
    async onPrompt(_p, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a'.repeat(300_000) } })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'b'.repeat(200_000) } })
      return 'end_turn'
    },
  })
  await chunkHarness.ready
  const boundedId = (await chunkHarness.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'big' }))!
  await waitUntil(() => chunkHarness.manager.conversation(boundedId)?.status === 'idle')
  const assistant = chunkHarness.manager.conversation(boundedId)?.entries.find(e => e.kind === 'assistant')
  assert.equal(assistant?.kind, 'assistant')
  if (assistant?.kind === 'assistant') {
    assert.ok(assistant.text.length <= 400_005)
    assert.ok(assistant.text.endsWith('\n…'))
    assert.equal(assistant.truncated, true)
    assert.equal(handoffSample(chunkHarness.manager.conversation(boundedId)!, 'brief')[0]?.reply, undefined)
  }

  // 4. EOF-first cooperative dispose
  const coop = createFakeAcp({ exitsOnEof: true })
  const proc = await AcpSessionProcess.start({
    command: 'fake',
    args: [],
    env: {},
    cwd: process.cwd(),
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    spawn: coop.spawn,
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  await proc.dispose()
  assert.deepEqual(coop.events, ['eof'])

  // 5. Prompt timeout triggers cancel, disposes hung child, and clears live state (no zombie live:true)
  const timeoutHarness = makeHarness(t, spawnIndex => (
    spawnIndex === 0
      ? {
          async onPrompt() {
            await new Promise(() => {})
            return 'end_turn'
          },
        }
      : {
          async onPrompt(_p, api) {
            api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'restarted ok' } })
            return 'end_turn'
          },
        }
  ), {}, { sessionTimeoutMs: 40 })
  await timeoutHarness.ready
  const timedId = (await timeoutHarness.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'hang' }))!
  await waitUntil(() => timeoutHarness.manager.conversation(timedId)?.status === 'error')
  assert.match(timeoutHarness.manager.conversation(timedId)?.lastError ?? '', /timed out/i)
  assert.equal(timeoutHarness.manager.conversation(timedId)?.live, false)
  await assert.rejects(
    () => timeoutHarness.manager.act({ action: 'prompt', id: timedId, text: 'after hang' }),
    /does not support session\/load/i,
  )
  await timeoutHarness.manager.act({ action: 'restart', id: timedId, fresh: true })
  assert.equal(timeoutHarness.manager.conversation(timedId)?.live, true)
  await timeoutHarness.manager.act({ action: 'prompt', id: timedId, text: 'recovered' })
  await waitUntil(() => timeoutHarness.manager.conversation(timedId)?.status === 'idle')
  assert.equal(
    timeoutHarness.manager.conversation(timedId)?.entries.filter(e => e.kind === 'assistant').at(-1)?.text,
    'restarted ok',
  )

  // 6. Cooperative agent that settles on cancel after timeout stays live for subsequent prompts
  let cooperativeTurn = 0
  const coopTimeoutHarness = makeHarness(t, {
    async onPrompt(_p, api) {
      cooperativeTurn += 1
      if (cooperativeTurn === 1) {
        await api.cancelled
        return 'cancelled'
      }
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still alive' } })
      return 'end_turn'
    },
  }, {}, { sessionTimeoutMs: 40 })
  await coopTimeoutHarness.ready
  const coopId = (await coopTimeoutHarness.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'slow' }))!
  await waitUntil(() => coopTimeoutHarness.manager.conversation(coopId)?.status === 'error')
  assert.match(coopTimeoutHarness.manager.conversation(coopId)?.lastError ?? '', /timed out/i)
  assert.equal(coopTimeoutHarness.manager.conversation(coopId)?.live, true)
  await coopTimeoutHarness.manager.act({ action: 'prompt', id: coopId, text: 'next turn' })
  await waitUntil(() => coopTimeoutHarness.manager.conversation(coopId)?.status === 'idle')
  assert.equal(
    coopTimeoutHarness.manager.conversation(coopId)?.entries.filter(e => e.kind === 'assistant').at(-1)?.text,
    'still alive',
  )
})

test('startup and setConfigOption timeouts report timeout stage instead of cancellation', async () => {
  // Startup timeout vs caller cancellation
  const silentInit = createFakeAcp({ silentInitialize: true })
  await assert.rejects(
    () => AcpSessionProcess.start({
      command: 'fake',
      args: [],
      env: {},
      cwd: process.cwd(),
      disposeEofGraceMs: 40,
      disposeGraceMs: 25,
      startupTimeoutMs: 30,
      spawn: silentInit.spawn,
    }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal),
    (err: unknown) => err instanceof AcpError
      && err.stage === 'initialize'
      && /ACP initialize timed out after 30ms/.test(err.message)
      && !/cancelled/i.test(err.message),
  )

  const silentInitCancel = createFakeAcp({ silentInitialize: true })
  const cancelCtrl = new AbortController()
  setTimeout(() => cancelCtrl.abort(), 15)
  await assert.rejects(
    () => AcpSessionProcess.start({
      command: 'fake',
      args: [],
      env: {},
      cwd: process.cwd(),
      disposeEofGraceMs: 40,
      disposeGraceMs: 25,
      startupTimeoutMs: 2_000,
      spawn: silentInitCancel.spawn,
    }, { onUpdate() {}, onPermission: () => false, onExit() {} }, cancelCtrl.signal),
    (err: unknown) => err instanceof AcpError && /cancelled/i.test(err.message),
  )

  // Runtime setConfigOption timeout reports configuration timeout (not startup cancellation)
  const silentConfig = createFakeAcp({
    silentSetConfig: true,
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'm1',
        options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }],
      },
    ],
  })
  const proc = await AcpSessionProcess.start({
    command: 'fake',
    args: [],
    env: {},
    cwd: process.cwd(),
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    startupTimeoutMs: 30,
    spawn: silentConfig.spawn,
  }, { onUpdate() {}, onPermission: () => false, onExit() {} }, new AbortController().signal)
  try {
    await assert.rejects(
      () => proc.setConfigOption('model', 'm2'),
      (err: unknown) => err instanceof AcpError
        && err.stage === 'configuration'
        && /ACP configuration timed out after 30ms/.test(err.message)
        && !/cancelled/i.test(err.message),
    )
  } finally {
    await proc.dispose()
  }
})

test('closes streaming entries when switching entry kinds while keeping interleaved tool updates intact', async t => {
  let step: ((name: string) => void) | undefined
  let nextGate: Promise<string> | undefined
  const waitForGate = () => {
    nextGate = new Promise<string>(resolve => { step = resolve })
    return nextGate
  }

  const { manager, ready } = makeHarness(t, {
    async onPrompt(_p, api) {
      api.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'plan step' } })
      await waitForGate()

      api.update({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read file', status: 'in_progress' })
      await waitForGate()

      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part 1 ' } })
      await waitForGate()

      // Interleaved update for existing tool must NOT seal the streaming assistant reply.
      api.update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'part 2' } })
      await waitForGate()

      await api.requestPermission({
        sessionId: 'sess-test',
        toolCall: { title: 'Confirm write' },
        options: [{ optionId: 'a1', name: 'Allow', kind: 'allow_once' }],
      })
      return 'end_turn'
    },
  }, { sessionPermission: 'ask' })
  await ready

  const id = (await manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'stream' }))!

  await waitUntil(() => manager.conversation(id)?.entries.some(e => e.kind === 'thought') === true)
  const thought1 = manager.conversation(id)!.entries.find(e => e.kind === 'thought')
  assert.equal(thought1?.kind === 'thought' ? thought1.streaming : undefined, true)
  step?.('tool')

  await waitUntil(() => manager.conversation(id)?.entries.some(e => e.kind === 'tool') === true)
  const thoughtAfterTool = manager.conversation(id)!.entries.find(e => e.kind === 'thought')
  assert.equal(thoughtAfterTool?.kind === 'thought' ? thoughtAfterTool.streaming : undefined, false)
  step?.('msg1')

  await waitUntil(() => manager.conversation(id)?.entries.some(e => e.kind === 'assistant') === true)
  const assistant1 = manager.conversation(id)!.entries.find(e => e.kind === 'assistant')
  assert.equal(assistant1?.kind === 'assistant' ? assistant1.streaming : undefined, true)
  step?.('toolUpdateAndMsg2')

  await waitUntil(() => {
    const a = manager.conversation(id)?.entries.find(e => e.kind === 'assistant')
    return a?.kind === 'assistant' && a.text === 'part 1 part 2'
  })
  const assistants = manager.conversation(id)!.entries.filter(e => e.kind === 'assistant')
  assert.equal(assistants.length, 1)
  assert.equal(assistants[0]?.streaming, true)
  step?.('perm')

  await waitUntil(() => manager.conversation(id)?.pendingPermission === true)
  const assistantOnPerm = manager.conversation(id)!.entries.find(e => e.kind === 'assistant')
  assert.equal(assistantOnPerm?.kind === 'assistant' ? assistantOnPerm.streaming : undefined, false)

  const perm = manager.conversation(id)!.entries.find(e => e.kind === 'permission')!
  assert.equal(perm.kind, 'permission')
  if (perm.kind === 'permission') {
    await manager.act({ action: 'permission', id, requestId: perm.requestId, optionId: 'a1' })
  }
  await waitUntil(() => manager.conversation(id)?.status === 'idle')
})

test('attaches late-mounted storageDomain and reads dynamic workingDirectory', async t => {
  const ctx = new Context()
  const fake = createFakeAcp()
  const config = normalizeConfig({
    profiles: [{ id: 'codex', label: 'Codex', command: 'fake-codex', args: ['acp'] }],
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
  })
  const manager = new AcpSessionManager(ctx, config, fake.spawn)
  t.after(async () => {
    await manager.dispose()
    await ctx.fiber.dispose()
  })

  // Open before storageDomain or workingDirectory exist
  await manager.open()
  assert.equal(manager.defaultDirectory, process.cwd())

  ctx.provide('workingDirectory', { defaultDirectory: '/dynamic/workspace' })
  assert.equal(manager.defaultDirectory, '/dynamic/workspace')
  assert.equal(manager.state().defaultCwd, '/dynamic/workspace')

  const inMemoryId = (await manager.act({ action: 'create', profileId: 'codex', cwd: '/dynamic/workspace', initialPrompt: 'hello dynamic' }))!

  // Now mount storageDomain containing a previously persisted conversation
  const store = createMemoryStorage(ctx)
  store.domains.set('acp_session', {
    global: null,
    tables: {
      conversations: {
        'persisted-1': {
          id: 'persisted-1',
          profileId: 'codex',
          profileLabel: 'Codex',
          title: 'Restored Late',
          cwd: '/dynamic/workspace',
          createdAt: 100,
          updatedAt: 200,
          revision: 1,
          status: 'closed',
          entries: [],
          configOptions: [],
        },
      },
    },
  })

  await waitUntil(() => manager.conversation('persisted-1') !== undefined)
  assert.equal(manager.conversation('persisted-1')?.title, 'Restored Late')
  // Wait for pre-existing in-memory conversation to flush to the late-attached storage
  await waitUntil(() => {
    const convs = store.domains.get('acp_session')?.tables.conversations as Record<string, unknown> | undefined
    return convs?.[inMemoryId] !== undefined
  })
})

test('HTTP and SSE routes serve initial events, coalesce streams, return 204 for current revisions, and handle aborts', async t => {
  let resumePrompt: (() => void) | undefined
  const { manager, routes, acps, ready } = makeHarness(t, {
    async onPrompt(params, api) {
      const userText = (params.prompt as { text?: string }[] | undefined)?.[0]?.text ?? ''
      if (userText !== 'stream test') return 'end_turn'
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk-1 ' } })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk-2' } })
      await new Promise<void>(resolve => { resumePrompt = resolve })
      return 'end_turn'
    },
  })
  await ready

  const post = routes.get(`${SESSION_API_PREFIX}/action`)!
  const getState = routes.get(`${SESSION_API_PREFIX}/state`)!
  const getConv = routes.get(`${SESSION_API_PREFIX}/conversation`)!
  const getEvents = routes.get(`${SESSION_API_PREFIX}/events`)!

  // Bad JSON -> 400
  const badJson = await post.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/action`, { method: 'POST', body: '{bad' }))
  assert.equal(badJson.status, 400)

  // Blank or missing initialPrompt on create -> 400 without creating a record or spawning an ACP client
  const missingPromptRes = await post.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    body: JSON.stringify({ action: 'create', profileId: 'codex', cwd: process.cwd() }),
  }))
  assert.equal(missingPromptRes.status, 400)
  assert.equal(((await missingPromptRes.json()) as { error: { code: string } }).error.code, 'invalid-action')

  const blankPromptRes = await post.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    body: JSON.stringify({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: '   \n\t  ' }),
  }))
  assert.equal(blankPromptRes.status, 400)
  assert.equal(((await blankPromptRes.json()) as { error: { code: string } }).error.code, 'prompt')

  await assert.rejects(
    () => manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: '   ' }),
    (err: unknown) => err instanceof AcpError && err.stage === 'prompt' && /empty/.test(err.message),
  )
  assert.equal(manager.state().conversations.length, 0)
  assert.equal(acps.length, 0)

  const createdRes = await post.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    body: JSON.stringify({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'init' }),
  }))
  assert.equal(createdRes.status, 200)
  const { id } = await createdRes.json() as { id: string }
  await waitUntil(() => manager.conversation(id)?.status === 'idle')

  const stateRes = await getState.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/state`))
  assert.equal(stateRes.status, 200)
  const stateJson = await stateRes.json() as { revision: number }
  const notModified = await getState.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/state?sinceRevision=${stateJson.revision}`))
  assert.equal(notModified.status, 204)

  const convRes = await getConv.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/conversation?id=${id}`))
  const convJson = await convRes.json() as { revision: number }
  const conv204 = await getConv.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/conversation?id=${id}&sinceRevision=${convJson.revision}`))
  assert.equal(conv204.status, 204)

  // SSE stream test
  const sseAbort = new AbortController()
  const sseRes = await getEvents.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/events?id=${id}`, { signal: sseAbort.signal }))
  assert.equal(sseRes.headers.get('Content-Type'), 'text/event-stream; charset=utf-8')
  const reader = sseRes.body!.getReader()
  const decoder = new TextDecoder()
  let collected = ''
  const pump = (async () => {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      collected += decoder.decode(value, { stream: true })
    }
  })()

  await waitUntil(() => collected.includes('event: state') && collected.includes('event: conversation'))

  await post.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    body: JSON.stringify({ action: 'prompt', id, text: 'stream test' }),
  }))
  await waitUntil(() => collected.includes('chunk-1 chunk-2'))
  resumePrompt?.()

  await waitUntil(() => collected.includes('"status":"idle"') && collected.includes('chunk-1 chunk-2'))

  await post.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    body: JSON.stringify({ action: 'delete', id }),
  }))
  await waitUntil(() => collected.includes('event: deleted'))

  sseAbort.abort()
  await pump
})

test('SSE reports only pending permission summaries for an unselected conversation and withdraws each one', { timeout: 5_000 }, async t => {
  const { manager, routes, ready } = makeHarness(t, {
    async onPrompt(params, api) {
      if ((params.prompt as { text: string }[])[0]?.text !== 'background') return 'end_turn'
      const options = [{ optionId: 'reject', name: 'Private option', kind: 'reject_once' }]
      await Promise.all([
        api.requestPermission({ options, toolCall: {
          title: 'Edit file\nPrivate explanation', kind: 'edit',
          content: [{ type: 'diff', path: 'private.ts', oldText: 'old', newText: 'new' }],
        } }),
        api.requestPermission({ options, toolCall: {
          title: 'Run echo private', kind: 'execute', rawInput: { command: 'echo private' },
        } }),
      ])
      await api.cancelled
      return 'cancelled'
    },
  }, { sessionPermission: 'ask' })
  await ready
  const create = (initialPrompt: string) => manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt })
  const selected = (await create('selected'))!
  await waitUntil(() => manager.conversation(selected)?.status === 'idle')
  const abort = new AbortController()
  t.after(() => abort.abort())
  const path = `${SESSION_API_PREFIX}/events`
  const response = await routes.get(path)!.fetch(new Request(`http://localhost${path}?id=${selected}`, { signal: abort.signal }))
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  const nextSummary = async (id: string, count: number) => {
    while (true) {
      const { done, value } = await reader.read()
      assert.ok(!done)
      if (!value.startsWith('event: state\n')) continue
      const state = JSON.parse(value.slice(value.indexOf('data: ') + 6)) as ReturnType<typeof manager.state>
      const summary = state.conversations.find(row => row.id === id)
      if (summary && (summary.pendingPermissions?.length ?? 0) === count) return summary
    }
  }
  assert.equal('pendingPermissions' in await nextSummary(selected, 0), false)
  const id = (await create('background'))!
  const both = await nextSummary(id, 2)
  const [first, second] = manager.conversation(id)!.entries.filter(entry => entry.kind === 'permission')
  assert.ok(first && second)
  assert.equal(first.diffs?.[0]?.path, 'private.ts')
  assert.equal(second.command, 'echo private')
  assert.equal(both.pendingPermission, true)
  assert.deepEqual(both.pendingPermissions, [
    { requestId: first.requestId, at: first.at, title: 'Edit file' },
    { requestId: second.requestId, at: second.at, title: '' },
  ])
  await manager.act({ action: 'permission', id, requestId: first.requestId, optionId: 'reject' })
  const one = await nextSummary(id, 1)
  assert.equal(one.pendingPermission, true)
  assert.deepEqual(one.pendingPermissions, both.pendingPermissions.slice(1))
  await manager.act({ action: 'cancel', id })
  const none = await nextSummary(id, 0)
  assert.equal(none.pendingPermission, false)
  assert.equal('pendingPermissions' in none, false)
})

test('SSE separates catalogRevision from streaming deltas and emits incremental entries frames', async t => {
  let step: (() => void) | undefined
  const gate = () => new Promise<void>(resolve => { step = resolve })

  const { manager, routes, ready } = makeHarness(t, {
    async onPrompt(params, api) {
      const userText = (params.prompt as { text?: string }[] | undefined)?.[0]?.text ?? ''
      if (userText !== 'start streaming') return 'end_turn'
      await gate()
      api.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } })
      await gate()
      api.update({ sessionUpdate: 'tool_call', toolCallId: 'tc-delta', title: 'List files', status: 'in_progress' })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'delta' } })
      await gate()
      return 'end_turn'
    },
  })
  await ready

  const getEvents = routes.get(`${SESSION_API_PREFIX}/events`)!
  const id = (await manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'open session' }))!
  await waitUntil(() => manager.conversation(id)?.status === 'idle')

  const watchAbort = new AbortController()
  const sidebarAbort = new AbortController()
  const watchRes = await getEvents.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/events?id=${id}`, { signal: watchAbort.signal }))
  const sidebarRes = await getEvents.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/events`, { signal: sidebarAbort.signal }))

  const watchFrames: { event: string; data: string }[] = []
  const sidebarFrames: { event: string; data: string }[] = []
  const pumpStream = async (res: Response, out: { event: string; data: string }[]) => {
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      for (let idx = buffer.indexOf('\n\n'); idx !== -1; idx = buffer.indexOf('\n\n')) {
        const block = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        const eventLine = block.split('\n').find(line => line.startsWith('event: '))
        const dataLine = block.split('\n').find(line => line.startsWith('data: '))
        if (eventLine && dataLine) {
          out.push({ event: eventLine.slice(7), data: dataLine.slice(6) })
        }
      }
    }
  }
  const watchPump = pumpStream(watchRes, watchFrames)
  const sidebarPump = pumpStream(sidebarRes, sidebarFrames)

  await waitUntil(() => watchFrames.some(f => f.event === 'conversation') && sidebarFrames.some(f => f.event === 'state'))

  await manager.act({ action: 'prompt', id, text: 'start streaming' })
  await waitUntil(() => watchFrames.filter(f => f.event === 'conversation').length >= 2)
  await waitUntil(() => sidebarFrames.length >= 2)

  const catalogRevBeforeStream = manager.state().revision
  const sidebarCountBeforeStream = sidebarFrames.length
  const fullConvCountBeforeStream = watchFrames.filter(f => f.event === 'conversation').length

  // Emit thought chunk -> incremental `entries` frame, NO catalog revision bump, NO sidebar push.
  step?.()
  await waitUntil(() => watchFrames.some(f => f.event === 'entries' && f.data.includes('thinking')))
  assert.equal(manager.state().revision, catalogRevBeforeStream)
  assert.equal(sidebarFrames.length, sidebarCountBeforeStream)
  assert.equal(watchFrames.filter(f => f.event === 'conversation').length, fullConvCountBeforeStream)

  // Emit tool_call + coalesced assistant chunks -> incremental `entries` frames only (including sealed thought).
  step?.()
  await waitUntil(() => watchFrames.some(f => f.event === 'entries' && f.data.includes('hello delta')))
  assert.equal(manager.state().revision, catalogRevBeforeStream)
  assert.equal(sidebarFrames.length, sidebarCountBeforeStream)
  assert.equal(watchFrames.filter(f => f.event === 'conversation').length, fullConvCountBeforeStream)
  const toolDelta = watchFrames.find(f => f.event === 'entries' && f.data.includes('List files'))
  assert.ok(toolDelta !== undefined)
  const parsedToolDelta = JSON.parse(toolDelta.data) as { entries: { kind: string; streaming?: boolean }[] }
  assert.equal(parsedToolDelta.entries.find(e => e.kind === 'thought')?.streaming, false)

  // Finishing the turn bumps catalogRevision and emits full conversation + state.
  step?.()
  await waitUntil(() => watchFrames.filter(f => f.event === 'conversation').length > fullConvCountBeforeStream)
  await waitUntil(() => sidebarFrames.length > sidebarCountBeforeStream)
  assert.ok(manager.state().revision > catalogRevBeforeStream)

  watchAbort.abort()
  sidebarAbort.abort()
  await Promise.all([watchPump, sidebarPump])
})

test('hibernates idle loadSession conversations silently while keeping non-resumable sessions alive', async t => {
  const resumable = makeHarness(t, {
    loadSession: true,
    sessionId: 'acp-hibernate-1',
    configOptions: [
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'ask', options: [{ value: 'ask', name: 'Ask' }, { value: 'auto', name: 'Auto' }] },
    ],
    async onPrompt(_p, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'woken ok' } })
      return 'end_turn'
    },
  }, {}, { sessionIdleTimeoutMs: 40 })
  await resumable.ready

  const id = (await resumable.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'hi' }))!
  await waitUntil(() => resumable.manager.conversation(id)?.status === 'idle')
  const updatedAtBeforeSleep = resumable.manager.conversation(id)!.updatedAt
  const entriesBeforeSleep = resumable.manager.conversation(id)!.entries.length

  // Idle timer hibernates the child process without touching updatedAt or adding transcript notices.
  await waitUntil(() => resumable.manager.conversation(id)?.live === false, 1_500)
  assert.equal(resumable.manager.conversation(id)?.status, 'idle')
  assert.equal(resumable.manager.conversation(id)?.updatedAt, updatedAtBeforeSleep)
  assert.equal(resumable.manager.conversation(id)?.entries.length, entriesBeforeSleep)

  // setConfig wakes the hibernated session lazily via session/load and applies the real option.
  await resumable.manager.act({ action: 'config', id, optionId: 'mode', value: 'auto' })
  assert.equal(resumable.manager.conversation(id)?.live, true)
  assert.equal(resumable.manager.conversation(id)?.configOptions[0]?.currentValue, 'auto')
  assert.equal(resumable.acps[1]?.recorded.some(r => r.method === 'session/load'), true)

  // Counterpart: agent without loadSession MUST NOT be auto-hibernated (would destroy in-memory context).
  const memoryOnly = makeHarness(t, {
    loadSession: false,
    sessionId: 'acp-mem-only-1',
  }, {}, { sessionIdleTimeoutMs: 30 })
  await memoryOnly.ready

  const memId = (await memoryOnly.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'stay in memory' }))!
  await waitUntil(() => memoryOnly.manager.conversation(memId)?.status === 'idle')
  assert.equal(memoryOnly.manager.conversation(memId)?.canLoadSession, false)
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(memoryOnly.manager.conversation(memId)?.live, true)
})

test('cancels in-flight startup immediately and supports two-stage force stop on hung agents', async t => {
  // 1. Cancel during hung initialize aborts startup immediately and settles cleanly.
  const hangStart = makeHarness(t, { silentInitialize: true })
  await hangStart.ready

  const startId = (await hangStart.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'boot me' }))!
  assert.equal(hangStart.manager.conversation(startId)?.status, 'starting')
  assert.equal(hangStart.manager.conversation(startId)?.title, 'boot me')
  await hangStart.manager.act({ action: 'cancel', id: startId })
  await waitUntil(() => hangStart.manager.conversation(startId)?.status === 'idle')
  assert.equal(hangStart.manager.conversation(startId)?.stopReason, 'cancelled')
  assert.equal(handoffSample(hangStart.manager.conversation(startId)!, 'brief')[0]?.reason, 'cancelled')
  assert.equal(hangStart.manager.conversation(startId)?.hasSession, false)

  // 2. Two-stage cancel: first cancel sends session/cancel without polluting transcript; second/force stops hung process.
  let cancelNotified = false
  const hungTurn = makeHarness(t, {
    loadSession: true,
    async onPrompt(_p, api) {
      void api.cancelled.then(() => { cancelNotified = true })
      await new Promise(() => {})
      return 'end_turn'
    },
  })
  await hungTurn.ready

  const turnId = (await hungTurn.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'stuck turn' }))!
  await waitUntil(() => hungTurn.manager.conversation(turnId)?.status === 'running')

  const entriesBeforeCancel = hungTurn.manager.conversation(turnId)!.entries.length
  await hungTurn.manager.act({ action: 'cancel', id: turnId })
  await waitUntil(() => cancelNotified)
  assert.equal(hungTurn.manager.conversation(turnId)?.cancelling, true)
  assert.equal(hungTurn.manager.conversation(turnId)?.status, 'running')
  assert.equal(hungTurn.manager.conversation(turnId)?.entries.length, entriesBeforeCancel)

  await hungTurn.manager.act({ action: 'cancel', id: turnId, force: true })
  assert.equal(hungTurn.manager.conversation(turnId)?.status, 'idle')
  assert.equal(hungTurn.manager.conversation(turnId)?.stopReason, 'cancelled')
  assert.equal(handoffSample(hungTurn.manager.conversation(turnId)!, 'brief')[0]?.reason, 'cancelled')
  assert.equal(hungTurn.manager.conversation(turnId)?.live, false)
})

test('persists canLoadSession: false when a legacy record discovers the agent lacks loadSession', async t => {
  const { manager, ready, domains } = makeHarness(t, { loadSession: false })
  await ready

  // Inject a legacy persisted record (has acpSessionId, but canLoadSession is undefined).
  const snapshot = structuredClone(domains)
  snapshot.set('acp_session', {
    global: null,
    tables: {
      conversations: {
        'legacy-1': {
          id: 'legacy-1',
          profileId: 'codex',
          profileLabel: 'Codex',
          title: 'Legacy',
          cwd: process.cwd(),
          createdAt: 100,
          updatedAt: 200,
          revision: 2,
          status: 'idle',
          acpSessionId: 'old-acp-id',
          entries: [{ id: 'u1', at: 150, kind: 'user', text: 'before' }],
          configOptions: [],
        },
      },
    },
  })
  const restored = makeHarness(t, { loadSession: false }, {}, {}, snapshot)
  await restored.ready
  assert.equal(restored.manager.conversation('legacy-1')?.canLoadSession, undefined)
  assert.equal(restored.manager.conversation('legacy-1')?.hasSession, true)

  await assert.rejects(
    () => restored.manager.act({ action: 'prompt', id: 'legacy-1', text: 'try wake' }),
    /does not support session\/load/i,
  )
  assert.equal(restored.manager.conversation('legacy-1')?.canLoadSession, false)
  assert.equal(restored.manager.conversation('legacy-1')?.entries.length, 1)
  assert.equal(restored.acps[0]?.recorded.some(r => r.method === 'session/new'), false)
  void manager
})

test('stages a Hero ACP client on demand, applies model and mode options, promotes into first prompt, and unstages cleanly', async t => {
  const { manager, ready, acps } = makeHarness(t, {
    loadSession: true,
    sessionId: 'acp-staged-1',
    configOptions: [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'agent',
        options: [
          { value: 'agent', name: 'Agent' },
          { value: 'auto', name: 'Auto' },
        ],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gpt-5',
        options: [
          { value: 'gpt-5', name: 'GPT-5' },
          { value: 'gpt-5-mini', name: 'GPT-5 mini' },
        ],
      },
    ],
    async onPrompt(params, api) {
      const prompt = Array.isArray(params.prompt) ? params.prompt : []
      const text = typeof (prompt[0] as { text?: unknown } | undefined)?.text === 'string'
        ? (prompt[0] as { text: string }).text
        : ''
      api.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `echo:${text}` },
      })
      return 'end_turn'
    },
  })
  await ready

  // Initially no staged client and no conversations.
  assert.equal(manager.state().staged, undefined)
  assert.equal(manager.state().conversations.length, 0)

  // Rejects invalid cwd or unknown profile when staging.
  await assert.rejects(
    () => manager.act({ action: 'stage', profileId: 'missing', cwd: process.cwd() }),
    /unknown ACP profile/i,
  )
  await assert.rejects(
    () => manager.act({ action: 'stage', profileId: 'codex', cwd: 'relative/path' }),
    /must be absolute/i,
  )
  assert.equal(manager.state().staged, undefined)

  // Stage a Hero client: spawns one child, does NOT create any conversation record.
  const stagedId = (await manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() }))!
  assert.equal(acps.length, 1)
  assert.equal(manager.state().conversations.length, 0)
  assert.equal(manager.state().staged?.id, stagedId)
  assert.equal(manager.state().staged?.status, 'ready')
  assert.equal(manager.state().staged?.configOptions.length, 2)

  // Configure model and mode directly on the staged client.
  await manager.act({ action: 'stage_config', id: stagedId, optionId: 'model', value: 'gpt-5-mini' })
  await manager.act({ action: 'stage_config', id: stagedId, optionId: 'mode', value: 'auto' })
  assert.equal(manager.state().staged?.configOptions.find(o => o.id === 'model')?.currentValue, 'gpt-5-mini')
  assert.equal(manager.state().staged?.configOptions.find(o => o.id === 'mode')?.currentValue, 'auto')

  // Rejects invalid option id and stale stagedId.
  await assert.rejects(
    () => manager.act({ action: 'stage_config', id: stagedId, optionId: 'unknown', value: 'x' }),
    /unknown configuration option/i,
  )
  await assert.rejects(
    () => manager.act({ action: 'stage_config', id: 'wrong-id', optionId: 'mode', value: 'agent' }),
    /not ready/i,
  )

  // Unstage closes the staged client and clears state.staged.
  await manager.act({ action: 'unstage', id: stagedId })
  assert.equal(manager.state().staged, undefined)
  assert.equal(manager.state().conversations.length, 0)

  // Rejects create referencing an unstaged/stale stagedId without silently spawning a fresh session.
  await assert.rejects(
    () => manager.act({
      action: 'create',
      profileId: 'codex',
      cwd: process.cwd(),
      initialPrompt: 'should fail stale staged',
      stagedId,
    }),
    /no longer available/i,
  )
  assert.equal(manager.state().conversations.length, 0)
  assert.equal(acps.length, 1)

  // Stage again, change model, then send first prompt with stagedId -> promotes exact same process (no 3rd spawn!).
  const stagedId2 = (await manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() }))!
  assert.equal(acps.length, 2)
  await manager.act({ action: 'stage_config', id: stagedId2, optionId: 'model', value: 'gpt-5-mini' })

  const convId = (await manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'hello promoted',
    stagedId: stagedId2,
  }))!
  assert.equal(manager.state().staged, undefined)
  assert.equal(acps.length, 2)
  await waitUntil(() => manager.conversation(convId)?.status === 'idle')
  const conv = manager.conversation(convId)!
  assert.equal(conv.live, true)
  assert.equal(conv.acpSessionId, 'acp-staged-1')
  assert.equal(conv.configOptions.find(o => o.id === 'model')?.currentValue, 'gpt-5-mini')
  assert.ok(conv.entries.some(e => e.kind === 'assistant' && e.text === 'echo:hello promoted'))
})

test('cancels in-flight Hero staging via unstage and auto-closes idle staged clients', async t => {
  // 1. Cancel hung stage startup via unstage -> resolves cleanly and leaves staged undefined.
  const hang = makeHarness(t, { silentInitialize: true })
  await hang.ready

  const pendingStage = hang.manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() })
  await waitUntil(() => hang.manager.state().staged?.status === 'starting')
  const startingId = hang.manager.state().staged!.id
  await hang.manager.act({ action: 'unstage', id: startingId })
  await pendingStage
  assert.equal(hang.manager.state().staged, undefined)

  // 2. Idle timeout disposes an unused staged Hero client automatically.
  const idleStaged = makeHarness(t, { loadSession: true }, {}, { sessionIdleTimeoutMs: 30 })
  await idleStaged.ready

  const stagedId = (await idleStaged.manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() }))!
  assert.equal(idleStaged.manager.state().staged?.id, stagedId)
  await waitUntil(() => idleStaged.manager.state().staged === undefined, 1_500)

  // 3. Sending the first prompt while staging is still `starting` promotes the in-flight startup without spawning twice.
  let releaseInit: (() => void) | undefined
  const delayed = makeHarness(t, {
    loadSession: true,
    sessionId: 'acp-promoted-starting',
    async onInitialize() {
      await new Promise<void>(resolve => { releaseInit = resolve })
    },
    async onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'promoted-reply' } })
      return 'end_turn'
    },
  })
  await delayed.ready

  const pending = delayed.manager.act({ action: 'stage', profileId: 'codex', cwd: process.cwd() })
  await waitUntil(() => delayed.manager.state().staged?.status === 'starting' && releaseInit !== undefined)
  const inFlightStagedId = delayed.manager.state().staged!.id

  const convId = (await delayed.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'send during stage',
    stagedId: inFlightStagedId,
  }))!
  assert.equal(delayed.manager.state().staged, undefined)
  assert.equal(delayed.acps.length, 1)
  assert.equal(delayed.manager.conversation(convId)?.status, 'starting')

  releaseInit!()
  await pending
  await waitUntil(() => delayed.manager.conversation(convId)?.status === 'idle')
  assert.equal(delayed.acps.length, 1)
  assert.equal(delayed.manager.conversation(convId)?.acpSessionId, 'acp-promoted-starting')
  assert.ok(delayed.manager.conversation(convId)?.entries.some(e => e.kind === 'assistant' && e.text === 'promoted-reply'))
})

test('interactive sessions impose no default prompt timeout and let sessionTimeoutMs:0 override profile.timeoutMs', async t => {
  // 1. Default config has no per-turn execution time limit (well past the former 30-minute default).
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const unlimited = makeHarness(t, {
    async onPrompt(_p, api) {
      started.resolve()
      await release.promise
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed after long run' } })
      return 'end_turn'
    },
  })
  await unlimited.ready
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const id = (await unlimited.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'long work' }))!
  await started.promise
  t.mock.timers.tick(2 * 60 * 60 * 1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(unlimited.manager.conversation(id)?.status, 'running')
  assert.equal(unlimited.acps[0]?.recorded.some(call => call.method === 'session/cancel'), false)
  release.resolve()
  for (let i = 0; i < 20 && unlimited.manager.conversation(id)?.status !== 'idle'; i += 1) {
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(unlimited.manager.conversation(id)?.status, 'idle')
  assert.equal(
    unlimited.manager.conversation(id)?.entries.filter(e => e.kind === 'assistant').at(-1)?.text,
    'completed after long run',
  )

  // 2. sessionTimeoutMs: 0 disables a short profile.timeoutMs in interactive sessions.
  const started2 = Promise.withResolvers<void>()
  const release2 = Promise.withResolvers<void>()
  const overridden = makeHarness(t, {
    async onPrompt(_p, api) {
      started2.resolve()
      await release2.promise
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'override ok' } })
      return 'end_turn'
    },
  }, { timeoutMs: 30 }, { sessionTimeoutMs: 0 })
  await overridden.ready
  const id2 = (await overridden.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'long override' }))!
  await started2.promise
  t.mock.timers.tick(5_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(overridden.manager.conversation(id2)?.status, 'running')
  release2.resolve()
  for (let i = 0; i < 20 && overridden.manager.conversation(id2)?.status !== 'idle'; i += 1) {
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(overridden.manager.conversation(id2)?.status, 'idle')
  assert.equal(
    overridden.manager.conversation(id2)?.entries.filter(e => e.kind === 'assistant').at(-1)?.text,
    'override ok',
  )
})

test('restores saved permission mode, model, and effort across hibernation and session/load wakeups', async t => {
  const defaultOptions = (model = 'm-fast', effort = 'low', mode = 'ask') => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: [
        { value: 'm-fast', name: 'Fast' },
        { value: 'm-deep', name: 'Deep' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: model === 'm-deep'
        ? [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }]
        : [{ value: 'low', name: 'Low' }],
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: mode,
      options: [
        { value: 'ask', name: 'Ask' },
        { value: 'plan', name: 'Plan' },
        { value: 'full-access', name: 'Full Access' },
      ],
    },
  ]

  const onSetConfig = (params: Record<string, unknown>, applied: readonly unknown[]) => {
    const map = new Map(
      (applied as { id: string; currentValue: string }[]).map(opt => [opt.id, opt.currentValue]),
    )
    const model = map.get('model') ?? 'm-fast'
    const effort = params.configId === 'model' && model !== 'm-deep'
      ? 'low'
      : (map.get('thought_level') ?? 'low')
    const mode = map.get('mode') ?? 'ask'
    return defaultOptions(model, effort, mode)
  }

  const h = makeHarness(t, spawnIndex => ({
    loadSession: true,
    sessionId: 'acp-persist-perm-1',
    configOptions: defaultOptions('m-fast', 'low', 'ask'),
    loadSessionReplayUpdates: spawnIndex === 1
      ? [{ sessionUpdate: 'current_mode_update', currentModeId: 'plan' }]
      : undefined,
    onSetConfig,
    async onPrompt(_p, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `turn-${String(spawnIndex)}` } })
      return 'end_turn'
    },
  }), {}, { sessionIdleTimeoutMs: 40 })
  await h.ready

  const id = (await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'start' }))!
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')

  // User changes model, effort (only valid on m-deep), and permission mode before hibernation.
  await h.manager.act({ action: 'config', id, optionId: 'model', value: 'm-deep' })
  await h.manager.act({ action: 'config', id, optionId: 'thought_level', value: 'high' })
  await h.manager.act({ action: 'config', id, optionId: 'mode', value: 'full-access' })
  assert.equal(h.manager.conversation(id)?.configOptions.find(o => o.id === 'mode')?.currentValue, 'full-access')

  // Idle hibernation stops the process while preserving saved configOptions in memory/storage.
  await waitUntil(() => h.manager.conversation(id)?.live === false, 1_500)
  assert.equal(h.manager.conversation(id)?.configOptions.find(o => o.id === 'mode')?.currentValue, 'full-access')

  // Spawn 1: waking on prompt must restore model -> effort -> mode BEFORE sending prompt,
  // even though session/load replays stale mode 'plan' and returns factory defaults ('ask', 'm-fast', 'low').
  await h.manager.act({ action: 'prompt', id, text: 'after sleep' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')

  const spawn1 = h.acps[1]!
  const configCalls1 = spawn1.recorded
    .filter(call => call.method === 'session/set_config_option')
    .map(call => call.params as { configId: string; value: unknown })
  assert.deepEqual(configCalls1, [
    { sessionId: 'acp-persist-perm-1', configId: 'model', value: 'm-deep' },
    { sessionId: 'acp-persist-perm-1', configId: 'thought_level', value: 'high' },
    { sessionId: 'acp-persist-perm-1', configId: 'mode', value: 'full-access' },
  ])
  const lastConfigIdx = spawn1.recorded.map(c => c.method).lastIndexOf('session/set_config_option')
  const promptIdx = spawn1.recorded.findIndex(c => c.method === 'session/prompt')
  assert.ok(lastConfigIdx >= 0 && promptIdx > lastConfigIdx)

  const afterWake = h.manager.conversation(id)!
  assert.equal(afterWake.configOptions.find(o => o.id === 'model')?.currentValue, 'm-deep')
  assert.equal(afterWake.configOptions.find(o => o.id === 'thought_level')?.currentValue, 'high')
  assert.equal(afterWake.configOptions.find(o => o.id === 'mode')?.currentValue, 'full-access')

  // Second hibernation: waking via setConfig on a DIFFERENT option (model) must NOT revert mode to default!
  await waitUntil(() => h.manager.conversation(id)?.live === false, 1_500)
  await h.manager.act({ action: 'config', id, optionId: 'model', value: 'm-fast' })
  assert.equal(h.manager.conversation(id)?.live, true)
  assert.equal(h.manager.conversation(id)?.configOptions.find(o => o.id === 'model')?.currentValue, 'm-fast')
  assert.equal(h.manager.conversation(id)?.configOptions.find(o => o.id === 'mode')?.currentValue, 'full-access')

  // Disconnect + explicit wake (restart fresh=false) also preserves mode.
  await h.manager.act({ action: 'disconnect', id })
  await h.manager.act({ action: 'restart', id, fresh: false })
  assert.equal(h.manager.conversation(id)?.live, true)
  assert.equal(h.manager.conversation(id)?.configOptions.find(o => o.id === 'mode')?.currentValue, 'full-access')
})

test('persists live mode updates across restart, handles omitted session/load configOptions, skips stale choices, and rejects reverted mode on wake', async t => {
  // 1. Live current_mode_update persists across restart and survives a session/load that omits configOptions.
  const first = makeHarness(t, {
    loadSession: true,
    sessionId: 'acp-live-mode-1',
    configOptions: [
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'ask', options: [{ value: 'ask', name: 'Ask' }, { value: 'auto', name: 'Auto' }] },
    ],
    async onPrompt(_p, api) {
      api.update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'switched' } })
      return 'end_turn'
    },
  })
  await first.ready

  const id = (await first.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'hi' }))!
  await waitUntil(() => first.manager.conversation(id)?.status === 'idle')
  assert.equal(first.manager.conversation(id)?.configOptions[0]?.currentValue, 'auto')
  await first.manager.dispose()

  const restarted = makeHarness(t, {
    loadSession: true,
    sessionId: 'acp-live-mode-1',
    // Simulate an agent whose session/load returns empty configOptions (`[]`) yet accepts set_config_option.
    configOptions: [],
    setConfigResult: {},
    async onPrompt(_p, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'resumed' } })
      return 'end_turn'
    },
  }, {}, {}, first.domains)
  await restarted.ready

  await restarted.manager.act({ action: 'prompt', id, text: 'after restart' })
  await waitUntil(() => restarted.manager.conversation(id)?.status === 'idle')
  assert.equal(restarted.manager.conversation(id)?.configOptions.find(o => o.id === 'mode')?.currentValue, 'auto')
  assert.ok(
    restarted.acps[0]?.recorded.some(call =>
      call.method === 'session/set_config_option'
      && (call.params as { configId?: string; value?: unknown }).configId === 'mode'
      && (call.params as { configId?: string; value?: unknown }).value === 'auto',
    ),
  )

  // 2. When session/load already matches saved values, zero redundant set_config_option calls are sent;
  //    when a saved model choice was removed after an agent upgrade, it is skipped cleanly while mode still restores.
  const upgraded = makeHarness(t, spawnIndex => {
    if (spawnIndex === 0) {
      return {
        loadSession: true,
        sessionId: 'acp-upgrade-1',
        configOptions: [
          { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'm-old', options: [{ value: 'm-old', name: 'Old' }] },
          { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'ask', options: [{ value: 'ask', name: 'Ask' }, { value: 'auto', name: 'Auto' }] },
        ],
      }
    }
    if (spawnIndex === 1) {
      // Already matches saved values -> zero set_config_option calls.
      return {
        loadSession: true,
        sessionId: 'acp-upgrade-1',
        configOptions: [
          { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'm-old', options: [{ value: 'm-old', name: 'Old' }] },
          { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'auto', options: [{ value: 'ask', name: 'Ask' }, { value: 'auto', name: 'Auto' }] },
        ],
      }
    }
    if (spawnIndex === 2) {
      // Model m-old removed after upgrade; mode defaulted to ask -> stale model skipped, mode still restored!
      return {
        loadSession: true,
        sessionId: 'acp-upgrade-1',
        configOptions: [
          { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'm-new', options: [{ value: 'm-new', name: 'New' }] },
          { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'ask', options: [{ value: 'ask', name: 'Ask' }, { value: 'auto', name: 'Auto' }] },
        ],
      }
    }
    // Spawn 3: rejected counterpart — agent silently reverts restored mode back to 'ask'.
    return {
      loadSession: true,
      sessionId: 'acp-upgrade-1',
      configOptions: [
        { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'ask', options: [{ value: 'ask', name: 'Ask' }, { value: 'auto', name: 'Auto' }] },
      ],
      onSetConfig(_params, applied) {
        return applied.map(opt => (opt as { id: string }).id === 'mode' ? { ...(opt as object), currentValue: 'ask' } : opt)
      },
    }
  })
  await upgraded.ready

  const upId = (await upgraded.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'init' }))!
  await waitUntil(() => upgraded.manager.conversation(upId)?.status === 'idle')
  await upgraded.manager.act({ action: 'config', id: upId, optionId: 'mode', value: 'auto' })

  // Spawn 1: already matching -> zero redundant set_config_option RPCs.
  await upgraded.manager.act({ action: 'disconnect', id: upId })
  await upgraded.manager.act({ action: 'restart', id: upId, fresh: false })
  assert.equal(upgraded.acps[1]?.recorded.filter(c => c.method === 'session/set_config_option').length, 0)

  // Spawn 2: stale model skipped with diagnostic, mode still restored to 'auto'.
  await upgraded.manager.act({ action: 'disconnect', id: upId })
  await upgraded.manager.act({ action: 'restart', id: upId, fresh: false })
  assert.equal(upgraded.manager.conversation(upId)?.configOptions.find(o => o.id === 'model')?.currentValue, 'm-new')
  assert.equal(upgraded.manager.conversation(upId)?.configOptions.find(o => o.id === 'mode')?.currentValue, 'auto')

  // Spawn 3: agent silently ignores restoring mode -> wake fails honestly without orphaned user entry!
  await upgraded.manager.act({ action: 'disconnect', id: upId })
  const entriesBefore = upgraded.manager.conversation(upId)!.entries.length
  await assert.rejects(
    () => upgraded.manager.act({ action: 'prompt', id: upId, text: 'must not run in default mode' }),
    /session option "mode" requested "auto", final state: "ask"/,
  )
  assert.equal(upgraded.manager.conversation(upId)?.live, false)
  assert.equal(upgraded.manager.conversation(upId)?.entries.length, entriesBefore)
})

test('mid-turn steering detects top-level _meta.steering.supported, injects via _session/steering, seals prior chunks, and anchors duration/usage to opening user', async t => {
  let releasePrompt!: (reason: string) => void
  const promptReady = new Promise<void>(resolve => {
    setTimeout(() => { resolve() }, 0)
  })
  let promptStarted!: () => void
  const started = new Promise<void>(resolve => { promptStarted = resolve })
  let liveApi!: Parameters<NonNullable<FakeAgentOptions['onPrompt']>>[1]

  const h = makeHarness(t, {
    steering: true,
    async onPrompt(_params, api) {
      liveApi = api
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Before steer ' } })
      promptStarted()
      const reason = await new Promise<string>(resolve => { releasePrompt = resolve })
      return reason
    },
    async onSteer(params, api) {
      assert.equal(params.sessionId, 'sess-test')
      assert.deepEqual(params.prompt, [{ type: 'text', text: 'Focus on tests only' }])
      assert.deepEqual(params._meta, { steering: { idleBehavior: 'promptRequired' } })
      setTimeout(() => {
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'After steer reply.' } })
        api.update({ sessionUpdate: 'usage_update', used: 777, size: 10_000 })
        releasePrompt('end_turn')
      }, 15)
      return { outcome: 'injected' }
    },
  })
  await h.ready
  await promptReady

  const id = (await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Refactor module' }))!
  await started
  await waitUntil(() => h.manager.conversation(id)?.entries.some(e => e.kind === 'assistant' && e.text.includes('Before steer')))

  const beforeView = h.manager.conversation(id)!
  assert.equal(beforeView.canSteer, true)
  assert.equal(h.manager.state().conversations.find(c => c.id === id)?.canSteer, true)

  // Send mid-turn steer via the HTTP action route.
  const actionRoute = h.routes.get(`${SESSION_API_PREFIX}/action`)!
  const res = await actionRoute.fetch(new Request(`http://local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'steer', id, text: '  Focus on tests only  ' }),
  }))
  assert.equal(res.status, 200)

  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.ok(liveApi !== undefined)

  const afterView = h.manager.conversation(id)!
  assert.equal(afterView.stopReason, 'end_turn')
  // Entries order: opening user -> sealed pre-steer assistant -> steered user -> post-steer assistant
  const kinds = afterView.entries.map(entry => (entry.kind === 'user' && entry.steered ? 'user:steered' : entry.kind))
  assert.deepEqual(kinds, ['user', 'assistant', 'user:steered', 'assistant'])
  const [opening, preAssistant, steeredUser, postAssistant] = afterView.entries
  assert.equal(opening?.kind, 'user')
  if (opening?.kind === 'user') {
    assert.equal(opening.steered, undefined)
    assert.equal(typeof opening.endedAt, 'number')
    assert.deepEqual(opening.turnUsage, { used: 777, size: 10_000 })
  }
  assert.equal(preAssistant?.kind, 'assistant')
  if (preAssistant?.kind === 'assistant') {
    assert.equal(preAssistant.text, 'Before steer ')
    assert.equal(preAssistant.streaming, false)
  }
  assert.equal(steeredUser?.kind, 'user')
  if (steeredUser?.kind === 'user') {
    assert.equal(steeredUser.text, 'Focus on tests only')
    assert.equal(steeredUser.steered, true)
    assert.equal(steeredUser.endedAt, undefined)
    assert.equal(steeredUser.turnUsage, undefined)
  }
  assert.equal(postAssistant?.kind, 'assistant')
  if (postAssistant?.kind === 'assistant') {
    assert.equal(postAssistant.text, 'After steer reply.')
    assert.equal(postAssistant.streaming, false)
  }
})

test('steering ignores nested agentCapabilities._meta.steering and rejects unsupported, pending-permission, cancelling, and failed steers', async t => {
  // Nested agentCapabilities._meta.steering must NOT be treated as top-level _meta.steering.supported.
  let releaseUnsupported!: () => void
  let startedUnsupported!: () => void
  const waitUnsupported = new Promise<void>(resolve => { startedUnsupported = resolve })
  const unsupported = makeHarness(t, {
    agentCapabilitiesMeta: { steering: { supported: true } },
    async onPrompt() {
      startedUnsupported()
      await new Promise<void>(resolve => { releaseUnsupported = resolve })
      return 'end_turn'
    },
  })
  await unsupported.ready

  const uId = (await unsupported.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Start' }))!
  await waitUnsupported
  assert.equal(unsupported.manager.conversation(uId)?.canSteer, false)
  const uRoute = unsupported.routes.get(`${SESSION_API_PREFIX}/action`)!
  const uRes = await uRoute.fetch(new Request(`http://local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'steer', id: uId, text: 'Try steering' }),
  }))
  assert.equal(uRes.status, 400)
  const uBody = await uRes.json() as { ok: boolean; error: { code: string; message: string } }
  assert.equal(uBody.ok, false)
  assert.match(uBody.error.message, /does not support mid-turn steering/i)
  releaseUnsupported()
  await waitUntil(() => unsupported.manager.conversation(uId)?.status === 'idle')

  // Reject steer while a permission request is pending, while cancelling, and when adapter returns failed.
  let releaseGated!: (reason: string) => void
  let steerMode: 'failed' | 'rpc-error' = 'failed'
  const gated = makeHarness(t, {
    steering: true,
    async onPrompt(_params, api) {
      void api.requestPermission({
        title: 'Run shell',
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      })
      return await new Promise<string>(resolve => { releaseGated = resolve })
    },
    onSteer() {
      if (steerMode === 'failed') return { outcome: 'failed', reason: 'queue full' }
      throw new Error('backend crashed')
    },
  })
  await gated.ready

  const gId = (await gated.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Work' }))!
  await waitUntil(() => gated.manager.conversation(gId)?.pendingPermission === true)

  const gRoute = gated.routes.get(`${SESSION_API_PREFIX}/action`)!
  const permRes = await gRoute.fetch(new Request(`http://local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'steer', id: gId, text: 'Blocked by approval' }),
  }))
  assert.equal(permRes.status, 409)
  assert.match((await permRes.json() as { error: { message: string } }).error.message, /pending permission/i)

  // Answer the permission, then observe adapter { outcome: 'failed' } rejection without polluting transcript.
  const permEntry = gated.manager.conversation(gId)!.entries.find(e => e.kind === 'permission')!
  assert.equal(permEntry.kind, 'permission')
  await gated.manager.act({ action: 'permission', id: gId, requestId: permEntry.requestId, optionId: 'allow' })
  const countBeforeFail = gated.manager.conversation(gId)!.entries.length
  const failRes = await gRoute.fetch(new Request(`http://local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'steer', id: gId, text: 'Will fail' }),
  }))
  assert.equal(failRes.status, 400)
  assert.match((await failRes.json() as { error: { message: string } }).error.message, /queue full/)
  assert.equal(gated.manager.conversation(gId)!.entries.length, countBeforeFail)

  // Cancelling blocks steering with 409.
  await gated.manager.act({ action: 'cancel', id: gId })
  const cancelRes = await gRoute.fetch(new Request(`http://local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'steer', id: gId, text: 'While cancelling' }),
  }))
  assert.equal(cancelRes.status, 409)
  assert.match((await cancelRes.json() as { error: { message: string } }).error.message, /cancelling/i)

  // Empty steer text is rejected by action validation.
  const emptyRes = await gRoute.fetch(new Request(`http://local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'steer', id: gId, text: '   ' }),
  }))
  assert.equal(emptyRes.status, 400)

  releaseGated('cancelled')
  await waitUntil(() => gated.manager.conversation(gId)?.status === 'idle')
})

test('steering promptRequired falls back to normal session/prompt when the turn settled, and returns 409 when a turn still blocks injection', async t => {
  let promptCount = 0
  let releaseFirst!: (reason: string) => void
  let firstStarted!: () => void
  const waitFirst = new Promise<void>(resolve => { firstStarted = resolve })
  let steerBehavior: 'race-settle' | 'still-blocked' = 'still-blocked'

  const h = makeHarness(t, {
    steering: true,
    async onPrompt(params, api) {
      promptCount += 1
      if (promptCount === 1) {
        firstStarted()
        const reason = await new Promise<string>(resolve => { releaseFirst = resolve })
        return reason
      }
      const blocks = params.prompt as readonly { readonly text?: string }[]
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Fallback reply to: ${blocks[0]?.text ?? ''}` } })
      return 'end_turn'
    },
    onSteer() {
      if (steerBehavior === 'still-blocked') {
        return { outcome: 'promptRequired', reason: 'awaitingPlanApproval' }
      }
      // Simulate the turn finishing in the exact race window as promptRequired arrives.
      releaseFirst('end_turn')
      return { outcome: 'promptRequired', reason: 'noRunningTurn' }
    },
  })
  await h.ready

  const id = (await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Turn 1' }))!
  await waitFirst
  const actionRoute = h.routes.get(`${SESSION_API_PREFIX}/action`)!

  // Case 1: Original prompt is still active and blocked -> 409, no concurrent session/prompt, no orphaned entry.
  const blockedRes = await actionRoute.fetch(new Request(`http://local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'steer', id, text: 'Not accepted yet' }),
  }))
  assert.equal(blockedRes.status, 409)
  assert.match((await blockedRes.json() as { error: { message: string } }).error.message, /awaitingPlanApproval/)
  assert.equal(promptCount, 1)
  assert.equal(h.manager.conversation(id)!.entries.filter(e => e.kind === 'user').length, 1)

  // Case 2: Turn finishes in the race window -> Host owns fallback to a standard session/prompt!
  steerBehavior = 'race-settle'
  const fallbackRes = await actionRoute.fetch(new Request(`http://local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'steer', id, text: 'Steer turned prompt' }),
  }))
  assert.equal(fallbackRes.status, 200)
  await waitUntil(() => promptCount === 2 && h.manager.conversation(id)?.status === 'idle')

  const conv = h.manager.conversation(id)!
  const userEntries = conv.entries.filter(e => e.kind === 'user')
  assert.equal(userEntries.length, 2)
  assert.equal(userEntries[1]?.text, 'Steer turned prompt')
  assert.equal(userEntries[1]?.steered, undefined)
  assert.ok(conv.entries.some(e => e.kind === 'assistant' && e.text === 'Fallback reply to: Steer turned prompt'))

  // Case 3: Steer arriving after the conversation is already idle also falls back cleanly to normal prompt.
  const idleFallbackRes = await actionRoute.fetch(new Request(`http://local${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'steer', id, text: 'Idle race message' }),
  }))
  assert.equal(idleFallbackRes.status, 200)
  await waitUntil(() => promptCount === 3 && h.manager.conversation(id)?.status === 'idle')
  assert.ok(h.manager.conversation(id)!.entries.some(e => e.kind === 'assistant' && e.text === 'Fallback reply to: Idle race message'))
})

test('concurrent steer requests on the same conversation serialize in arrival order', async t => {
  let releasePrompt!: (reason: string) => void
  let promptStarted!: () => void
  const started = new Promise<void>(resolve => { promptStarted = resolve })
  const observedSteers: string[] = []
  let releaseFirstSteer!: () => void
  const firstSteerInFlight = new Promise<void>(resolve => {
    setTimeout(() => { resolve() }, 0)
  })

  const h = makeHarness(t, {
    steering: true,
    async onPrompt() {
      promptStarted()
      return await new Promise<string>(resolve => { releasePrompt = resolve })
    },
    async onSteer(params) {
      const blocks = params.prompt as readonly { readonly text?: string }[]
      const text = blocks[0]?.text ?? ''
      observedSteers.push(text)
      if (observedSteers.length === 1) {
        await new Promise<void>(resolve => { releaseFirstSteer = resolve })
      }
      return { outcome: 'injected' }
    },
  })
  await h.ready
  await firstSteerInFlight

  const id = (await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Long run' }))!
  await started

  const firstPromise = h.manager.act({ action: 'steer', id, text: 'First steer' })
  const secondPromise = h.manager.act({ action: 'steer', id, text: 'Second steer' })
  await waitUntil(() => observedSteers.length === 1)
  // Second steer must wait until the first steer completes.
  assert.deepEqual(observedSteers, ['First steer'])
  releaseFirstSteer()
  await Promise.all([firstPromise, secondPromise])

  assert.deepEqual(observedSteers, ['First steer', 'Second steer'])
  const steeredTexts = h.manager.conversation(id)!.entries
    .filter(entry => entry.kind === 'user' && entry.steered === true)
    .map(entry => entry.text)
  assert.deepEqual(steeredTexts, ['First steer', 'Second steer'])

  releasePrompt('end_turn')
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
})
