import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import ts from 'typescript'
import { createFakeAcp, type FakeAgentApi, type FakeAgentOptions } from '../fixtures/fake-agent.mts'
import * as hostPlugin from '../index.js'
import {
  ACP_SESSIONS_SERVICE,
  type AcpExtensionEvent,
  type AcpSessionChangeEvent,
  type AcpSessionsService,
} from '../lib/companion.js'
import { normalizeConfig, type ProfileConfig } from '../lib/config.js'
import { AcpError } from '../lib/acp-core.js'
import { AcpRuntimeSettingsStore } from '../lib/runtime-settings.js'
import { AcpSessionManager, type AcpSessionManagerOptions } from '../lib/session-manager.js'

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
        async writeSingle(snapshot: { tables?: Record<string, Record<string, unknown>>; global?: unknown }) {
          bucket.tables = structuredClone(snapshot.tables ?? {})
          bucket.global = structuredClone(snapshot.global ?? null)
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

function makeManagerHarness(
  t: TestContext,
  options: {
    readonly fakeOptions?: FakeAgentOptions | ((index: number) => FakeAgentOptions)
    readonly profiles?: readonly Partial<ProfileConfig>[]
    readonly sessionIdleTimeoutMs?: number
    readonly existingStorage?: ReturnType<typeof createMemoryStorage>['domains']
    readonly managerOptions?: AcpSessionManagerOptions
  } = {},
) {
  const ctx = new Context()
  ctx.provide('workingDirectory', { defaultDirectory: process.cwd() })
  const storage = createMemoryStorage(ctx)
  if (options.existingStorage !== undefined) {
    for (const [key, val] of options.existingStorage) storage.domains.set(key, structuredClone(val))
  }

  const fakes: ReturnType<typeof createFakeAcp>[] = []
  const spawn = (spec: Parameters<ReturnType<typeof createFakeAcp>['spawn']>[0]) => {
    const fakeCfg = typeof options.fakeOptions === 'function'
      ? options.fakeOptions(fakes.length)
      : (options.fakeOptions ?? {})
    const fake = createFakeAcp(fakeCfg)
    fakes.push(fake)
    return fake.spawn(spec)
  }

  const config = normalizeConfig({
    profiles: options.profiles ?? [
      { id: 'daemon', label: 'Daemon', command: 'fake-daemon', teardownMode: 'detach', idleTimeoutMs: 0 },
      { id: 'standard', label: 'Standard', command: 'fake-standard' },
    ],
    disposeEofGraceMs: 30,
    disposeGraceMs: 25,
    ...options.sessionIdleTimeoutMs === undefined ? {} : { sessionIdleTimeoutMs: options.sessionIdleTimeoutMs },
  })
  const settingsStore = new AcpRuntimeSettingsStore(ctx, config)
  const manager = new AcpSessionManager(ctx, config, spawn, settingsStore, options.managerOptions)
  const ready = Promise.all([manager.open(), settingsStore.open()]).then(() => undefined)
  const service = manager.createCompanionService(ready)

  t.after(async () => {
    await manager.dispose()
    await settingsStore.dispose()
    await ctx.fiber.dispose()
  })

  return { ctx, config, settingsStore, manager, ready, service, fakes, storage }
}

test('teardownMode detach closes stdin without terminating on disconnect, idle hibernation, and dispose, while force-stop terminates', async t => {
  // 1. Disconnect + idle hibernation + dispose on a detach profile with surviving external daemon process group.
  const h = makeManagerHarness(t, {
    sessionIdleTimeoutMs: 45,
    profiles: [
      { id: 'detach-sleep', label: 'Detach Sleep', command: 'fake-bridge', teardownMode: 'detach' },
      { id: 'detach-stay', label: 'Detach Stay', command: 'fake-bridge', teardownMode: 'detach', idleTimeoutMs: 0 },
    ],
    fakeOptions: {
      loadSession: true,
      exitsOnEof: false,
      survivingDescendantOnEof: true,
      neverQuiesces: true,
      onPrompt(params, api) {
        const text = (params.prompt as { text?: string }[])[0]?.text ?? ''
        if (text === 'hang') {
          return new Promise(() => {
            void api.cancelled
          })
        }
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply:${text}` } })
        return 'end_turn'
      },
    },
  })
  await h.ready

  // Case A: explicit disconnect on detach profile -> only 'eof', never 'terminate'.
  const discId = await h.manager.act({
    action: 'create',
    profileId: 'detach-stay',
    cwd: process.cwd(),
    initialPrompt: 'first',
  })
  assert.ok(discId)
  await waitUntil(() => h.manager.conversation(discId)?.status === 'idle')
  const discFake = h.fakes[0]!
  await h.manager.act({ action: 'disconnect', id: discId })
  assert.equal(h.manager.conversation(discId)?.live, false)
  assert.deepEqual(discFake.events, ['eof'])

  // Case B: idle hibernation on detach profile -> only 'eof', never 'terminate'.
  const sleepId = await h.manager.act({
    action: 'create',
    profileId: 'detach-sleep',
    cwd: process.cwd(),
    initialPrompt: 'nap',
  })
  assert.ok(sleepId)
  await waitUntil(() => h.manager.conversation(sleepId)?.status === 'idle')
  const sleepFake = h.fakes[1]!
  await waitUntil(() => h.manager.conversation(sleepId)?.live === false)
  assert.deepEqual(sleepFake.events, ['eof'])

  // Case C: manager.dispose() while a detach bridge is idle -> only 'eof', never 'terminate', no AcpCleanupError.
  const stayId = await h.manager.act({
    action: 'create',
    profileId: 'detach-stay',
    cwd: process.cwd(),
    initialPrompt: 'alive',
  })
  assert.ok(stayId)
  await waitUntil(() => h.manager.conversation(stayId)?.status === 'idle')
  const stayFake = h.fakes[2]!

  // Case D: forced stop cancel(id, true) on a hung detach bridge -> MUST escalate and call terminate().
  const hangId = await h.manager.act({
    action: 'create',
    profileId: 'detach-stay',
    cwd: process.cwd(),
    initialPrompt: 'hang',
  })
  assert.ok(hangId)
  await waitUntil(() => h.manager.conversation(hangId)?.status === 'running')
  const hangFake = h.fakes[3]!
  await h.manager.act({ action: 'cancel', id: hangId, force: true })
  await waitUntil(() => hangFake.events.includes('terminate'))
  assert.equal(h.manager.conversation(hangId)?.live, false)
  assert.ok(hangFake.events.includes('terminate'), `expected terminate on force cancel, got ${JSON.stringify(hangFake.events)}`)

  // Now dispose the manager and confirm stayFake detached cleanly without terminate.
  await h.manager.dispose()
  assert.deepEqual(stayFake.events, ['eof'])
})

test('acpSessions.triggerWakePrompt wakes a hibernated resumable session, obeys permission policy, persists wake entry, and rejects concurrent runs', async t => {
  let releaseSecondPrompt!: () => void
  const h = makeManagerHarness(t, {
    sessionIdleTimeoutMs: 40,
    profiles: [
      { id: 'resumable', label: 'Resumable', command: 'fake-resumable', sessionPermission: 'ask' },
    ],
    fakeOptions: {
      loadSession: true,
      sessionId: 'acp-sess-wake-1',
      async onPrompt(params, api) {
        const text = (params.prompt as { text?: string }[])[0]?.text ?? ''
        if (text === 'initial') {
          api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ready' } })
          return 'end_turn'
        }
        if (text === 'hold') {
          await new Promise<void>(resolve => { releaseSecondPrompt = resolve })
          api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'released' } })
          return 'end_turn'
        }
        const decision = await api.requestPermission({
          sessionId: 'acp-sess-wake-1',
          toolCall: { title: 'Inspect workspace', kind: 'read' },
          options: [
            { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        })
        const chosen = (decision as { outcome?: { optionId?: string } }).outcome?.optionId ?? 'none'
        api.update({ sessionUpdate: 'usage_update', used: 250, size: 10_000 })
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `wake-done:${chosen}` } })
        return 'end_turn'
      },
    },
  })
  await h.ready

  const id = await h.manager.act({
    action: 'create',
    profileId: 'resumable',
    cwd: process.cwd(),
    initialPrompt: 'initial',
  })
  assert.ok(id)
  // Wait for the initial turn to finish, then wait for idle hibernation.
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  await waitUntil(() => h.manager.conversation(id)?.live === false)
  assert.equal(h.service.listSummaries()[0]?.acpSessionId, 'acp-sess-wake-1')

  // Trigger a wake prompt while sleeping -> automatically calls session/load and creates a `kind: 'wake'` entry.
  await h.service.triggerWakePrompt(id, 'check status', {
    source: 'companion:monitor',
    trigger: 'timer/5m',
    summary: 'Periodic health check',
  })
  await waitUntil(() => h.manager.conversation(id)?.pendingPermission === true)

  // Concurrent wake prompt while running must reject with AcpError.
  await assert.rejects(
    () => h.service.triggerWakePrompt(id, 'overlap', { source: 'companion:monitor', summary: 'overlap' }),
    err => err instanceof AcpError && /running or starting/u.test(err.message),
  )
  assert.throws(
    () => h.service.beginAutonomousTurn(id, { source: 'companion:monitor', summary: 'overlap-stream' }),
    err => err instanceof AcpError && /running or starting/u.test(err.message),
  )

  // Approve the permission request and verify wake entry settles with endedAt and turnUsage.
  const convDuring = h.manager.conversation(id)!
  const perm = convDuring.entries.find(entry => entry.kind === 'permission' && entry.status === 'pending')
  assert.ok(perm !== undefined && perm.kind === 'permission')
  await h.manager.act({ action: 'permission', id, requestId: perm.requestId, optionId: 'allow-once' })

  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  const settled = h.service.getConversation(id)!
  const wakeEntries = settled.entries.filter(entry => entry.kind === 'wake')
  const userEntries = settled.entries.filter(entry => entry.kind === 'user')
  assert.equal(userEntries.length, 1)
  assert.equal(wakeEntries.length, 1)
  const wake = wakeEntries[0]!
  assert.equal(wake.source, 'companion:monitor')
  assert.equal(wake.trigger, 'timer/5m')
  assert.equal(wake.summary, 'Periodic health check')
  assert.equal(typeof wake.endedAt, 'number')
  assert.deepEqual(wake.turnUsage, { used: 250, size: 10_000 })
  assert.ok(settled.entries.some(entry => entry.kind === 'assistant' && entry.text === 'wake-done:allow-once'))

  // Persist & reopen against acp_session version: 1 to confirm backward-compatible round-trip.
  const persisted = structuredClone(h.storage.domains)
  const reopened = makeManagerHarness(t, {
    existingStorage: persisted,
    profiles: [{ id: 'resumable', label: 'Resumable', command: 'fake-resumable', sessionPermission: 'ask' }],
  })
  await reopened.ready
  const reloadedConv = reopened.service.getConversation(id)
  assert.ok(reloadedConv !== undefined)
  const reloadedWake = reloadedConv.entries.find(entry => entry.kind === 'wake')
  assert.ok(reloadedWake !== undefined && reloadedWake.kind === 'wake')
  assert.equal(reloadedWake.source, 'companion:monitor')
  assert.equal(reloadedWake.trigger, 'timer/5m')
  assert.equal(reloadedWake.summary, 'Periodic health check')
  assert.deepEqual(reloadedWake.turnUsage, { used: 250, size: 10_000 })

  // Also test rejecting empty wake prompt / missing summary / unknown conversation.
  await assert.rejects(
    () => h.service.triggerWakePrompt(id, '   ', { source: 'companion:monitor', summary: 'empty' }),
    err => err instanceof AcpError && err.stage === 'prompt',
  )
  await assert.rejects(
    () => h.service.triggerWakePrompt('missing-conv', 'hi', { source: 'companion:monitor', summary: 'x' }),
    err => err instanceof AcpError && err.stage === 'session',
  )

  // Verify rejection when a regular user prompt is in flight.
  await h.manager.act({ action: 'prompt', id, text: 'hold' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'running')
  await assert.rejects(
    () => h.service.triggerWakePrompt(id, 'blocked', { source: 'companion:monitor', summary: 'blocked' }),
    err => err instanceof AcpError && /running or starting/u.test(err.message),
  )
  releaseSecondPrompt()
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
})

test('companion autonomous turn API streams updates, validates turnId ownership, handles errors, and supports user cancel', async t => {
  const h = makeManagerHarness(t, {
    profiles: [{ id: 'daemon', label: 'Daemon', command: 'fake-daemon', idleTimeoutMs: 0 }],
    fakeOptions: {
      loadSession: true,
      onPrompt(_params, api) {
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'seeded' } })
        return 'end_turn'
      },
    },
  })
  await h.ready

  const id = await h.manager.act({
    action: 'create',
    profileId: 'daemon',
    cwd: process.cwd(),
    initialPrompt: 'seed',
  })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')

  const changes: AcpSessionChangeEvent[] = []
  const offChanges = h.service.subscribe(change => { changes.push(change) })
  t.after(offChanges)

  // 1. Happy-path streamed autonomous turn.
  const turnId = h.service.beginAutonomousTurn(id, {
    source: 'companion:stream',
    trigger: 'webhook/ci',
    summary: 'CI alert triage',
  })
  assert.equal(h.service.getConversation(id)?.status, 'running')

  // Reject concurrent begin or wrong turnId.
  assert.throws(
    () => h.service.beginAutonomousTurn(id, { source: 'companion:stream', summary: 'second' }),
    err => err instanceof AcpError && /running or starting/u.test(err.message),
  )
  assert.throws(
    () => h.service.pushAutonomousUpdate(id, 'wrong-turn-id', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'nope' },
    }),
    err => err instanceof AcpError && /turn/u.test(err.message),
  )
  await assert.rejects(
    () => h.service.finishAutonomousTurn(id, 'wrong-turn-id'),
    err => err instanceof AcpError && /turn/u.test(err.message),
  )

  h.service.pushAutonomousUpdate(id, turnId, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Inspecting CI failure' },
  })
  h.service.pushAutonomousUpdate(id, turnId, {
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-ci-1',
    title: 'Fetch build log',
    kind: 'fetch',
    status: 'in_progress',
  })
  h.service.pushAutonomousUpdate(id, turnId, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-ci-1',
    status: 'completed',
  })
  h.service.pushAutonomousUpdate(id, turnId, {
    sessionUpdate: 'usage_update',
    used: 410,
    size: 8_000,
  })
  h.service.pushAutonomousUpdate(id, turnId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Build failed due to lint warning.' },
  })

  await h.service.finishAutonomousTurn(id, turnId, { stopReason: 'end_turn' })
  const afterStream = h.service.getConversation(id)!
  assert.equal(afterStream.status, 'idle')
  assert.equal(afterStream.stopReason, 'end_turn')
  const wake1 = afterStream.entries.find(e => e.kind === 'wake')
  assert.ok(wake1 !== undefined && wake1.kind === 'wake')
  assert.equal(wake1.summary, 'CI alert triage')
  assert.equal(typeof wake1.endedAt, 'number')
  assert.deepEqual(wake1.turnUsage, { used: 410, size: 8_000 })
  assert.ok(afterStream.entries.some(e => e.kind === 'assistant' && e.text === 'Build failed due to lint warning.'))
  assert.ok(changes.some(c => c.kind === 'entries' && c.id === id))

  // Stale turnId after finish must be rejected.
  assert.throws(
    () => h.service.pushAutonomousUpdate(id, turnId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'late' },
    }),
    err => err instanceof AcpError && /turn/u.test(err.message),
  )

  // 2. User clicking Stop (`cancel`) invokes onCancel first (graceful cancel), then settles on second click.
  let cancelledByUser = 0
  const turn2 = h.service.beginAutonomousTurn(id, {
    source: 'companion:stream',
    summary: 'Long background scan',
    onCancel() { cancelledByUser += 1 },
  })
  h.service.pushAutonomousUpdate(id, turn2, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Scanning…' },
  })
  await h.manager.act({ action: 'cancel', id })
  assert.equal(cancelledByUser, 1)
  assert.equal(h.service.getConversation(id)?.cancelling, true)
  // Second stop settles immediately as cancelled.
  await h.manager.act({ action: 'cancel', id })
  assert.equal(h.service.getConversation(id)?.status, 'idle')
  assert.equal(h.service.getConversation(id)?.stopReason, 'cancelled')

  // 3. Error outcome marks conversation status as 'error' and records error entry.
  const turn3 = h.service.beginAutonomousTurn(id, {
    source: 'companion:stream',
    summary: 'Failing sync',
  })
  await h.service.finishAutonomousTurn(id, turn3, { error: 'upstream 503', errorCode: 'upstream_failed' })
  const errored = h.service.getConversation(id)!
  assert.equal(errored.status, 'error')
  assert.ok(errored.entries.some(e => e.kind === 'error' && e.message === 'upstream 503'))
  assert.deepEqual(errored.entries.filter(e => e.kind === 'wake').map(e => e.stopReason), ['end_turn', 'cancelled', 'error'])
})

test('unsolicited live ACP child push while idle auto-creates an acp:autonomous wake turn, handles permissions, cancel, and quiet convergence', async t => {
  let agentApi: FakeAgentApi | undefined
  const h = makeManagerHarness(t, {
    profiles: [
      { id: 'daemon', label: 'Daemon', command: 'fake-daemon', idleTimeoutMs: 0, sessionPermission: 'ask' },
    ],
    managerOptions: { autonomousQuietMs: 60 },
    fakeOptions: {
      loadSession: true,
      sessionId: 'acp-push-1',
      onSessionReady(api) {
        agentApi = api
      },
      onPrompt(_params, api) {
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'user reply' } })
        return 'end_turn'
      },
    },
  })
  await h.ready

  const id = await h.manager.act({
    action: 'create',
    profileId: 'daemon',
    cwd: process.cwd(),
    initialPrompt: 'connect',
  })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.ok(agentApi !== undefined)

  // 1. Child pushes unsolicited content + permission while idle -> auto-creates a separate `acp:autonomous` wake turn.
  agentApi.update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Proactive check started. ' },
  })
  await waitUntil(() => h.manager.conversation(id)?.status === 'running')

  // Permission request during autonomous push pauses quiet convergence until user answers.
  const permPromise = agentApi.requestPermission({
    sessionId: 'acp-push-1',
    toolCall: { title: 'Run diagnostic', kind: 'execute' },
    options: [
      { optionId: 'allow-diag', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject-diag', name: 'Reject', kind: 'reject_once' },
    ],
  })
  await waitUntil(() => h.manager.conversation(id)?.pendingPermission === true)
  // Wait longer than autonomousQuietMs to confirm pending permission keeps the turn open.
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(h.manager.conversation(id)?.status, 'running')

  const pendingPerm = h.manager.conversation(id)!.entries.find(e => e.kind === 'permission' && e.status === 'pending')
  assert.ok(pendingPerm !== undefined && pendingPerm.kind === 'permission')
  await h.manager.act({ action: 'permission', id, requestId: pendingPerm.requestId, optionId: 'allow-diag' })
  const permOutcome = await permPromise
  assert.equal((permOutcome as { outcome?: { optionId?: string } }).outcome?.optionId, 'allow-diag')

  agentApi.update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'All systems nominal.' },
  })
  // Quiet convergence settles back to idle automatically after autonomousQuietMs.
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  const afterQuiet = h.manager.conversation(id)!
  const wakes = afterQuiet.entries.filter(e => e.kind === 'wake')
  assert.equal(wakes.length, 1)
  assert.equal(wakes[0]?.source, 'acp:autonomous')
  assert.equal(wakes[0]?.stopReason, 'quiet')
  assert.equal(typeof wakes[0]?.endedAt, 'number')
  // Confirm proactive text sits after the `wake` anchor and did NOT get appended onto the preceding user turn's reply.
  const wakeIndex = afterQuiet.entries.findIndex(e => e.kind === 'wake')
  assert.ok(wakeIndex > 0)
  const beforeWakeAssistants = afterQuiet.entries.slice(0, wakeIndex).filter(e => e.kind === 'assistant')
  const afterWakeAssistants = afterQuiet.entries.slice(wakeIndex + 1).filter(e => e.kind === 'assistant')
  assert.deepEqual(beforeWakeAssistants.map(e => e.text), ['user reply'])
  assert.equal(afterWakeAssistants.map(e => e.text).join(''), 'Proactive check started. All systems nominal.')

  // 2. Explicit start/end notifications settle immediately without waiting for quiet timer.
  agentApi.update({
    sessionUpdate: 'autonomous_turn_start',
    source: 'acp:watchdog',
    trigger: 'fs/change',
    summary: 'File changed on disk',
  })
  await waitUntil(() => h.manager.conversation(id)?.status === 'running')
  agentApi.update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Re-indexed workspace.' },
  })
  agentApi.update({
    sessionUpdate: 'autonomous_turn_end',
    stopReason: 'end_turn',
  })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  const wakesAfterExplicit = h.manager.conversation(id)!.entries.filter(e => e.kind === 'wake')
  assert.equal(wakesAfterExplicit.length, 2)
  assert.equal(wakesAfterExplicit[1]?.source, 'acp:watchdog')
  assert.equal(wakesAfterExplicit[1]?.stopReason, 'end_turn')
  assert.equal(wakesAfterExplicit[1]?.trigger, 'fs/change')
  assert.equal(wakesAfterExplicit[1]?.summary, 'File changed on disk')

  // 3. User cancelling an active unsolicited push sends `session/cancel` to child and settles as cancelled.
  agentApi.update({
    sessionUpdate: 'autonomous_turn_start',
    summary: 'Interruptible run',
  })
  await waitUntil(() => h.manager.conversation(id)?.status === 'running')
  await h.manager.act({ action: 'cancel', id })
  await agentApi.cancelled
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.equal(h.manager.conversation(id)?.status, 'idle')
  assert.equal(h.manager.conversation(id)?.stopReason, 'cancelled')
  assert.ok(h.fakes[0]!.recorded.some(req => req.method === 'session/cancel'))
})

test('extension notifications and unhandled/_meta session updates route per-profile in memory without persisting or breaking on throwing observers', async t => {
  const apis = new Map<string, FakeAgentApi>()
  const h = makeManagerHarness(t, {
    profiles: [
      { id: 'alpha', label: 'Alpha', command: 'fake-alpha', idleTimeoutMs: 0 },
      { id: 'beta', label: 'Beta', command: 'fake-beta', idleTimeoutMs: 0 },
    ],
    fakeOptions: index => ({
      loadSession: true,
      sessionId: index === 0 ? 'acp-alpha' : 'acp-beta',
      onSessionReady(api, sid) {
        apis.set(sid, api)
      },
      onPrompt(_params, api) {
        api.update({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'normal reply' },
          _meta: { traceId: 'tr-1' },
        })
        return 'end_turn'
      },
    }),
  })
  await h.ready

  const alphaEvents: AcpExtensionEvent[] = []
  const betaEvents: AcpExtensionEvent[] = []
  const offThrowingSync = h.service.onExtension('alpha', () => {
    throw new Error('sync observer boom')
  })
  const offThrowingAsync = h.service.onExtension('alpha', () => {
    return Promise.reject(new Error('async observer boom')) as unknown as void
  })
  const offAlpha = h.service.onExtension('alpha', event => { alphaEvents.push(event) })
  const offBeta = h.service.onExtension('beta', event => { betaEvents.push(event) })
  t.after(() => {
    offThrowingSync()
    offThrowingAsync()
    offAlpha()
    offBeta()
  })

  const alphaId = await h.manager.act({
    action: 'create',
    profileId: 'alpha',
    cwd: process.cwd(),
    initialPrompt: 'hello alpha',
  })
  const betaId = await h.manager.act({
    action: 'create',
    profileId: 'beta',
    cwd: process.cwd(),
    initialPrompt: 'hello beta',
  })
  assert.ok(alphaId && betaId)
  await waitUntil(() => h.manager.conversation(alphaId)?.status === 'idle' && h.manager.conversation(betaId)?.status === 'idle')

  const alphaApi = apis.get('acp-alpha')!
  const betaApi = apis.get('acp-beta')!

  // Emit non-session/update notification + unhandled sessionUpdate on alpha, and another notification on beta.
  alphaApi.notify('x-ext/heartbeat', { seq: 42 })
  alphaApi.update({ sessionUpdate: 'x-ext/state', phase: 'watching', _meta: { rev: 2 } })
  betaApi.notify('x-ext/ping', { ok: true })

  await waitUntil(() => alphaEvents.length >= 3 && betaEvents.length >= 2)

  // Alpha got: standard update with `_meta`, `x-ext/heartbeat` notification, and unhandled `x-ext/state` update.
  assert.equal(alphaEvents.every(e => e.profileId === 'alpha' && e.conversationId === alphaId), true)
  const metaEvent = alphaEvents.find(e => e.kind === 'session_update' && e.sessionUpdate === 'agent_message_chunk')
  assert.ok(metaEvent !== undefined && metaEvent.kind === 'session_update')
  assert.equal(metaEvent.unhandled, false)
  assert.deepEqual(metaEvent.meta, { traceId: 'tr-1' })

  const customNotif = alphaEvents.find(e => e.kind === 'notification' && e.method === 'x-ext/heartbeat')
  assert.ok(customNotif !== undefined && customNotif.kind === 'notification')
  assert.deepEqual(customNotif.params, { seq: 42 })

  const unhandledUpdate = alphaEvents.find(e => e.kind === 'session_update' && e.sessionUpdate === 'x-ext/state')
  assert.ok(unhandledUpdate !== undefined && unhandledUpdate.kind === 'session_update')
  assert.equal(unhandledUpdate.unhandled, true)
  assert.equal(unhandledUpdate.update.phase, 'watching')
  assert.deepEqual(unhandledUpdate.meta, { rev: 2 })

  // Beta only received beta events (isolated from alpha).
  assert.equal(betaEvents.every(e => e.profileId === 'beta' && e.conversationId === betaId), true)
  assert.ok(betaEvents.some(e => e.kind === 'notification' && e.method === 'x-ext/ping'))
  assert.equal(betaEvents.some(e => e.kind === 'notification' && e.method === 'x-ext/heartbeat'), false)

  // Extension frames MUST NOT pollute persisted transcript entries (only user + assistant).
  const alphaEntries = h.service.getConversation(alphaId)!.entries
  assert.deepEqual(alphaEntries.map(e => e.kind), ['user', 'assistant'])
})

test('Host apply() provides acpSessions via Cordis when connection exists and tears it down on fiber disposal', async t => {
  const root = new Context()
  const routes = new Map<string, ConnectionFetchRoute>()
  root.provide('connection', {
    fetch: {
      register(route: ConnectionFetchRoute) {
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
    },
  })
  root.provide('workingDirectory', { defaultDirectory: process.cwd() })
  createMemoryStorage(root)
  root.provide('logger', { warn() {}, info() {}, debug() {}, error() {} })
  root.provide('subagents', { registerProvider: () => () => {} })
  root.provide('tools', { include: () => () => {} })
  const fake = createFakeAcp({
    loadSession: true,
    onPrompt(_params, api) {
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'from host' } })
      return 'end_turn'
    },
  })
  root.provide('subprocess', { spawn: (spec: Parameters<typeof fake.spawn>[0]) => fake.spawn(spec) })

  let observedService: AcpSessionsService | undefined
  let companionDisposed = 0
  root.plugin({
    name: 'companion-consumer',
    inject: [ACP_SESSIONS_SERVICE],
    apply(ctx) {
      observedService = ctx.acpSessions
      ctx.effect(() => () => {
        observedService = undefined
        companionDisposed += 1
      })
    },
  })

  const acpFiber = root.plugin(hostPlugin as Parameters<Context['plugin']>[0], {
    profiles: [{ id: 'daemon', command: 'fake-daemon', idleTimeoutMs: 0, teardownMode: 'detach' }],
  })
  await acpFiber

  t.after(async () => {
    await root.fiber.dispose()
  })

  assert.ok(observedService !== undefined, 'companion plugin should receive acpSessions service')
  assert.deepEqual(observedService.listSummaries(), [])

  // Create a conversation through the HTTP action route and verify acpSessions reflects it.
  const actionRoute = routes.get('/api/acp-agents/sessions/action')
  assert.ok(actionRoute !== undefined)
  const createRes = await actionRoute.fetch(new Request('http://dsh.local/api/acp-agents/sessions/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'create', profileId: 'daemon', cwd: process.cwd(), initialPrompt: 'hello' }),
  }))
  assert.equal(createRes.status, 200)
  const { id } = (await createRes.json()) as { id: string }
  await waitUntil(() => observedService?.getConversation(id)?.status === 'idle')
  assert.equal(observedService.listSummaries().length, 1)
  assert.equal(observedService.getConversation(id)?.profileId, 'daemon')

  // Disposing the acp-agents fiber must unregister acpSessions and tear down dependent companion scope.
  await acpFiber.dispose()
  assert.equal(observedService, undefined)
  assert.equal(companionDisposed, 1)
})

test('all 8 locale JSON files stay in exact key parity including session.autonomousWake', () => {
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const locales = ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'] as const
  const readLocale = (code: string) =>
    JSON.parse(readFileSync(join(pkgRoot, 'locale', `${code}.json`), 'utf8')) as Record<string, Record<string, string>>

  const baseline = readLocale('en')
  assert.equal(typeof baseline.session?.autonomousWake, 'string')
  assert.ok(baseline.session!.autonomousWake!.trim().length > 0)

  const uiSections = ['activity', 'command', 'session'] as const
  for (const code of locales) {
    const data = readLocale(code)
    assert.equal(typeof data.meta?.title, 'string', `locale/${code}.json meta.title missing`)
    assert.equal(typeof data.meta?.description, 'string', `locale/${code}.json meta.description missing`)
    for (const section of uiSections) {
      const expectedKeys = Object.keys(baseline[section]!).sort()
      assert.deepEqual(
        Object.keys(data[section] ?? {}).sort(),
        expectedKeys,
        `locale/${code}.json section "${section}" key mismatch`,
      )
      for (const key of expectedKeys) {
        assert.equal(typeof data[section]![key], 'string', `locale/${code}.json ${section}.${key} must be a string`)
        assert.ok(data[section]![key]!.trim().length > 0, `locale/${code}.json ${section}.${key} must be non-empty`)
      }
    }
  }
})

test('toggling sessions:false mid-turn blocks new companion wakes while letting the active turn settle and hibernate', async t => {
  let releaseHeldPrompt: (() => void) | undefined
  const h = makeManagerHarness(t, {
    profiles: [
      { id: 'daemon', label: 'Daemon', command: 'fake-daemon', teardownMode: 'detach', idleTimeoutMs: 0 },
    ],
    fakeOptions: {
      loadSession: true,
      sessionId: 'acp-sess-mid-disable',
      async onPrompt(params, api) {
        const text = (params.prompt as { text?: string }[])[0]?.text ?? ''
        if (text === 'hold') {
          await new Promise<void>(resolve => { releaseHeldPrompt = resolve })
          api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'held done' } })
          return 'end_turn'
        }
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ack:${text}` } })
        return 'end_turn'
      },
    },
  })
  await h.ready

  const id = await h.manager.act({
    action: 'create',
    profileId: 'daemon',
    cwd: process.cwd(),
    initialPrompt: 'boot',
  })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.equal(h.manager.conversation(id)?.live, true)

  // 1. Companion-driven autonomous turn active while sessions is toggled off mid-turn.
  const turnId = h.service.beginAutonomousTurn(id, {
    source: 'scheduler',
    trigger: 'tick',
    summary: 'Mid-turn toggle check',
  })
  assert.equal(h.manager.conversation(id)?.status, 'running')

  await h.settingsStore.applyPatch({ sessions: false })

  // Starting any new companion turn must reject while sessions are disabled.
  await assert.rejects(
    () => h.service.triggerWakePrompt(id, 'blocked', { source: 'scheduler', summary: 'Should block' }),
    (err: unknown) => err instanceof AcpError && /disabled/i.test(err.message),
  )
  assert.throws(
    () => h.service.beginAutonomousTurn(id, { source: 'scheduler', summary: 'Should block' }),
    (err: unknown) => err instanceof AcpError && /disabled/i.test(err.message),
  )

  // The already-running turn MUST still accept updates and settle cleanly back to idle.
  h.service.pushAutonomousUpdate(id, turnId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'settled after sessions disabled' },
  })
  await h.service.finishAutonomousTurn(id, turnId, { stopReason: 'end_turn' })

  const afterCompanion = h.manager.conversation(id)!
  assert.equal(afterCompanion.status, 'idle')
  assert.ok(afterCompanion.entries.some(e => e.kind === 'assistant' && e.text.includes('settled after sessions disabled')))
  // Because sessions are disabled and the runtime is resumable, it hibernates once settled.
  await waitUntil(() => h.manager.conversation(id)?.live === false)

  // 2. Re-enable sessions, start an in-flight regular ACP prompt, toggle sessions:false mid-turn, and verify post-turn hibernation.
  await h.settingsStore.applyPatch({ sessions: true })
  await h.manager.act({ action: 'prompt', id, text: 'hold' })
  await waitUntil(() => releaseHeldPrompt !== undefined && h.manager.conversation(id)?.status === 'running')
  await h.settingsStore.applyPatch({ sessions: false })
  assert.equal(h.manager.conversation(id)?.live, true)
  releaseHeldPrompt!()
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  await waitUntil(() => h.manager.conversation(id)?.live === false)
})

test('prompt and config reject microtask preemption races on an already-connected keep-alive session', async t => {
  let releasePrompt: (() => void) | undefined
  const h = makeManagerHarness(t, {
    profiles: [
      { id: 'daemon', label: 'Daemon', command: 'fake-daemon', teardownMode: 'detach', idleTimeoutMs: 0 },
    ],
    fakeOptions: {
      loadSession: true,
      sessionId: 'acp-sess-race',
      configOptions: [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'auto',
          options: [
            { value: 'auto', name: 'Auto' },
            { value: 'plan', name: 'Plan' },
          ],
        },
      ],
      async onPrompt(params, api) {
        const text = (params.prompt as { text?: string }[])[0]?.text ?? ''
        if (text === 'first-concurrent') {
          await new Promise<void>(resolve => { releasePrompt = resolve })
        }
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply:${text}` } })
        return 'end_turn'
      },
    },
  })
  await h.ready

  const id = await h.manager.act({
    action: 'create',
    profileId: 'daemon',
    cwd: process.cwd(),
    initialPrompt: 'connect',
  })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.equal(h.manager.conversation(id)?.live, true)

  // Race A: prompt() suspends on ensureLiveRuntime() while beginAutonomousTurn() starts synchronously in the same tick.
  const racedPrompt = h.manager.act({ action: 'prompt', id, text: 'late human message' })
  const turnId = h.service.beginAutonomousTurn(id, {
    source: 'daemon',
    trigger: 'event',
    summary: 'Preempted prompt',
  })
  await assert.rejects(
    racedPrompt,
    (err: unknown) => err instanceof AcpError && /already running/i.test(err.message),
  )
  const duringWake = h.manager.conversation(id)!
  assert.equal(duringWake.status, 'running')
  assert.equal(
    duringWake.entries.some(e => e.kind === 'user' && e.text === 'late human message'),
    false,
    'rejected prompt must not inject a user entry into the active wake turn',
  )
  assert.equal(duringWake.entries.at(-1)?.kind, 'wake')
  await h.service.finishAutonomousTurn(id, turnId, { stopReason: 'end_turn' })
  assert.equal(h.manager.conversation(id)?.status, 'idle')

  // Race B: config() suspends on ensureLiveRuntime() while beginAutonomousTurn() starts synchronously in the same tick.
  const racedConfig = h.manager.act({ action: 'config', id, optionId: 'mode', value: 'plan' })
  const turnId2 = h.service.beginAutonomousTurn(id, {
    source: 'daemon',
    trigger: 'event',
    summary: 'Preempted config',
  })
  await assert.rejects(
    racedConfig,
    (err: unknown) => err instanceof AcpError && /while a turn is running/i.test(err.message),
  )
  assert.equal(h.manager.conversation(id)?.status, 'running')
  assert.equal(h.manager.conversation(id)?.configOptions[0]?.currentValue, 'auto')
  await h.service.finishAutonomousTurn(id, turnId2, { stopReason: 'end_turn' })
  assert.equal(h.manager.conversation(id)?.status, 'idle')

  // Race C: two back-to-back prompt() calls in the same tick on an already-connected idle session.
  const firstCall = h.manager.act({ action: 'prompt', id, text: 'first-concurrent' })
  const secondCall = h.manager.act({ action: 'prompt', id, text: 'second-concurrent' })
  const [firstOutcome, secondOutcome] = await Promise.allSettled([firstCall, secondCall])
  assert.equal(firstOutcome.status, 'fulfilled')
  assert.equal(secondOutcome.status, 'rejected')
  assert.ok(secondOutcome.reason instanceof AcpError && /already running/i.test(secondOutcome.reason.message))
  assert.equal(
    h.manager.conversation(id)?.entries.some(e => e.kind === 'user' && e.text === 'second-concurrent'),
    false,
  )
  await waitUntil(() => releasePrompt !== undefined)
  releasePrompt!()
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
})

test('./companion subpath exports emitted .d.ts declarations that typecheck cleanly for companion consumers', () => {
  const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as {
    readonly exports?: Record<string, unknown>
  }
  assert.deepEqual(pkg.exports?.['./companion'], {
    types: './lib/companion.d.ts',
    default: './lib/companion.js',
  })
  assert.equal(existsSync(join(pkgRoot, 'lib', 'companion.d.ts')), true, 'lib/companion.d.ts must exist')
  assert.equal(existsSync(join(pkgRoot, 'lib', 'session-protocol.d.ts')), true, 'lib/session-protocol.d.ts must exist')

  const virtualConsumerPath = join(pkgRoot, 'test', '__virtual_companion_consumer__.ts')
  const virtualSource = `
import type { Context } from '@deepseek-ai/cordis'
import {
  ACP_ACTIVE_SESSION_SERVICE,
  ACP_SESSIONS_SERVICE,
  type AcpActiveSessionService,
  type AcpExtensionEvent,
  type AcpSessionsService,
} from '@miorin/dsh-acp-agents/companion'

export function checkCompanionContract(ctx: Context): {
  readonly hostKey: 'acpSessions'
  readonly clientKey: 'acpActiveSession'
  readonly host: AcpSessionsService
  readonly client: AcpActiveSessionService
} {
  const host: AcpSessionsService = ctx.acpSessions
  const client: AcpActiveSessionService = ctx.acpActiveSession
  const off = host.onExtension('daemon', (event: AcpExtensionEvent) => {
    void event.conversationId
  })
  off()
  void client.getSnapshot().panelActive
  return {
    hostKey: ACP_SESSIONS_SERVICE,
    clientKey: ACP_ACTIVE_SESSION_SERVICE,
    host,
    client,
  }
}
`

  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    verbatimModuleSyntax: true,
  }
  const baseHost = ts.createCompilerHost(options)
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists: fileName => fileName === virtualConsumerPath || baseHost.fileExists(fileName),
    readFile: fileName => (fileName === virtualConsumerPath ? virtualSource : baseHost.readFile(fileName)),
    getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
      if (fileName === virtualConsumerPath) {
        return ts.createSourceFile(fileName, virtualSource, languageVersion, true)
      }
      return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
    },
  }

  const program = ts.createProgram([virtualConsumerPath], options, host)
  const diagnostics = ts.getPreEmitDiagnostics(program)
  assert.deepEqual(
    diagnostics.map(d => `${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`),
    [],
    'synthetic companion consumer must compile with zero TypeScript diagnostics',
  )
})
