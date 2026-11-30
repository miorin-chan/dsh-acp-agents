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
  topOverrides: { readonly sessionTimeoutMs?: number } = {},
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

  // Oversized diffs and excess diff count are bounded without splitting surrogate pairs
  const emojiBoundary = `${'x'.repeat(63_999)}🐳tail`
  const manyDiffs = Array.from({ length: 25 }, (_, i) => ({
    type: 'diff',
    path: `src/file-${String(i)}.ts`,
    oldText: i === 0 ? emojiBoundary : 'o'.repeat(20_000),
    newText: i === 0 ? 'n'.repeat(100_000) : 'n'.repeat(20_000),
  }))
  const bounded = extractToolFields({ title: 'Huge edit', kind: 'edit', content: manyDiffs })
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

  await manager.act({ action: 'close', id })
  assert.equal(manager.conversation(id)?.live, false)
  assert.equal(manager.conversation(id)?.status, 'closed')
  assert.equal(manager.conversation(id)?.entries.at(-1)?.kind, 'notice')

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
  assert.equal(restored.manager.conversation(id)?.status, 'closed')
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

test('handles session/load resume, replay suppression, error fallback, and fresh restart', async t => {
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
        sessionId: 'acp-fallback-3',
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
  await waitUntil(() => manager.conversation(id)?.status === 'idle')
  const beforeEntries = manager.conversation(id)!.entries.length

  await manager.act({ action: 'close', id })
  await manager.act({ action: 'restart', id, fresh: false })
  const afterResume = manager.conversation(id)!
  assert.equal(afterResume.live, true)
  assert.equal(afterResume.entries.some(e => 'text' in e && typeof e.text === 'string' && e.text.includes('replayed duplicate text')), false)
  const resumeNotice = afterResume.entries.at(-1)
  assert.equal(resumeNotice?.kind, 'notice')
  if (resumeNotice?.kind === 'notice') assert.equal(resumeNotice.code, 'restarted_resumed')
  assert.equal(acps[1]?.recorded.some(r => r.method === 'session/load'), true)
  assert.equal(acps[1]?.recorded.some(r => r.method === 'session/new'), false)

  await manager.act({ action: 'prompt', id, text: 'after resume' })
  await waitUntil(() => manager.conversation(id)?.status === 'idle')
  assert.match(manager.conversation(id)?.entries.at(-1)?.kind === 'assistant' ? (manager.conversation(id)!.entries.at(-1) as { text: string }).text : '', /resumed got acp-original-1/)
  assert.ok(beforeEntries >= 2)

  // Spawn 2: session/load throws AcpRpcError -> falls back cleanly to session/new
  await manager.act({ action: 'close', id })
  await manager.act({ action: 'restart', id, fresh: false })
  assert.equal(acps[2]?.recorded.some(r => r.method === 'session/load'), true)
  assert.equal(acps[2]?.recorded.some(r => r.method === 'session/new'), true)
  const fallbackNotice = manager.conversation(id)?.entries.at(-1)
  assert.equal(fallbackNotice?.kind, 'notice')
  if (fallbackNotice?.kind === 'notice') assert.equal(fallbackNotice.code, 'restarted_new')

  // Spawn 3: fresh restart skips session/load even when agent advertises loadSession: true
  await manager.act({ action: 'close', id })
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

  const id = (await manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd() }))!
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
    /not running; restart it first/i,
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

  const inMemoryId = (await manager.act({ action: 'create', profileId: 'codex', cwd: '/dynamic/workspace' }))!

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
  const { routes, ready } = makeHarness(t, {
    async onPrompt(_p, api) {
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

  const createdRes = await post.fetch(new Request(`http://localhost${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    body: JSON.stringify({ action: 'create', profileId: 'codex', cwd: process.cwd() }),
  }))
  assert.equal(createdRes.status, 200)
  const { id } = await createdRes.json() as { id: string }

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

test('SSE separates catalogRevision from streaming deltas and emits incremental entries frames', async t => {
  let step: (() => void) | undefined
  const gate = () => new Promise<void>(resolve => { step = resolve })

  const { manager, routes, ready } = makeHarness(t, {
    async onPrompt(_p, api) {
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
  const id = (await manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd() }))!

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
