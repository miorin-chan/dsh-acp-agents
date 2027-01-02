import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { AcpError, readTokenUsage, readUsage } from '../lib/acp-client.js'
import { splitTurnUsageForContext } from '../lib/dsh/token-usage.js'
import { NativeSessionBridge } from '../lib/dsh/bridge/index.js'
import {
  assertDeepSeekMessagesInvariants,
  assertV4ToolInvariants,
  createMemoryNativeSessions,
} from '../fixtures/session-harness.mts'

test('NativeSessionBridge creates a V4-valid live session, streams deltas, and settles tools', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const bridge = new NativeSessionBridge(ctx)

  const sessionId = 'session-11111111-1111-4111-8111-111111111111'
  const cwd = process.cwd()
  const created = await bridge.createSession({
    sessionId,
    cwd,
    workspaceId: 'ws-default',
    title: 'Bridge test',
    prompt: 'Inspect and fix sample.ts',
    profileId: 'codex',
  })
  assert.equal(created, true)
  assert.deepEqual(native.attached.get('ws-default'), [sessionId])

  bridge.pushThoughtDelta(sessionId, 'Checking parseDate ')
  bridge.pushMessageDelta(sessionId, 'Reading sample.ts', 'm1')

  bridge.upsertTool(sessionId, 't-read', {
    title: 'Read sample.ts',
    toolKind: 'read',
    locations: [{ path: `${cwd}/sample.ts`, line: 1 }],
  }, 'in_progress')
  bridge.upsertTool(sessionId, 't-read', {
    detail: 'export const parseDate = (s: string) => s.trim()',
  }, 'completed')

  // Edit starts with unknown diffs -> omits old_string/new_string until tool/result meta.diffs.
  bridge.upsertTool(sessionId, 't-edit', {
    title: 'Edit sample.ts',
    toolKind: 'edit',
    locations: [{ path: `${cwd}/sample.ts` }],
  }, 'in_progress')
  bridge.upsertTool(sessionId, 't-edit', {
    diffs: [{ path: `${cwd}/sample.ts`, oldText: 's.trim()', newText: 's.trim() || null' }],
  }, 'completed')

  // Bash non-zero exit keeps isError: false with trailing [exit code: N].
  bridge.upsertTool(sessionId, 't-bash', {
    title: 'Run tests',
    toolKind: 'execute',
    command: 'npm test',
  }, 'in_progress')
  bridge.upsertTool(sessionId, 't-bash', {
    output: 'FAIL: empty input',
    exitCode: 1,
  }, 'failed')

  bridge.writeTodos(sessionId, [
    { content: 'Read file', status: 'done' },
    { content: 'Fix bug', status: 'active' },
    { content: 'Verify', status: 'cancelled' },
  ])
  bridge.appendSteer(sessionId, 'Keep signature unchanged')
  bridge.pushMessageDelta(sessionId, 'Done.', 'm2')
  await bridge.settleTurn(sessionId, { kind: 'completed' })

  const session = native.stored.get(sessionId)!
  assertV4ToolInvariants(session.events)
  assertDeepSeekMessagesInvariants(session.events)

  const editCall = session.events.find(ev => ev.type === 'tool/call' && ev.data.name === 'edit')
  assert.ok(editCall)
  assert.deepEqual(JSON.parse(editCall.data.arguments as string), { file_path: `${cwd}/sample.ts` })

  const editResult = session.events.find(ev => ev.type === 'tool/result' && (ev.data.meta as { diffs?: unknown })?.diffs !== undefined)
  assert.ok(editResult)
  assert.equal((editResult.data.message as { isError: boolean }).isError, false)

  const bashResult = session.events.find(ev => ev.type === 'tool/result' && (ev.data.meta as { cwd?: string })?.cwd === cwd)
  assert.ok(bashResult)
  assert.equal((bashResult.data.message as { isError: boolean }).isError, false)
  const bashText = ((bashResult.data.message as { content: { text: string }[] }).content[0]!).text
  assert.ok(bashText.endsWith('[exit code: 1]'))

  const todoEvent = session.events.find(ev => ev.type === 'todo/write')
  assert.deepEqual(todoEvent?.data.todos, [
    { content: 'Read file', status: 'completed' },
    { content: 'Fix bug', status: 'in_progress' },
    { content: 'Verify', status: 'pending' },
  ])

  const steerEvent = session.events.find(ev => ev.type === 'user/message' && (ev.data.source as { acpSteer?: boolean })?.acpSteer === true)
  assert.ok(steerEvent)

  const streamTypes = native.streams.filter(s => s.sessionId === sessionId).map(s => s.frame.type)
  assert.equal(streamTypes[0], 'start')
  assert.ok(streamTypes.includes('chunk'))
  assert.equal(streamTypes.at(-1), 'end')
})

test('a model conflict during native admission leaves the draft outside the session log', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const bridge = new NativeSessionBridge(ctx)
  const sessionId = 'session-55555555-5555-4555-8555-555555555555'
  const request = { sessionId, cwd: process.cwd(), title: 'Guard', prompt: 'Preserve me', profileId: 'codex' }
  const beforeTurn = () => { throw new AcpError('configuration', 'model changed during admission') }
  await assert.rejects(bridge.createSession({ ...request, beforeTurn }), /model changed during admission/)
  assert.ok(!native.stored.has(sessionId))
  await bridge.createSession(request)
  await bridge.settleTurn(sessionId, { kind: 'completed' })
  const session = native.stored.get(sessionId)!
  const size = session.events.length
  await assert.rejects(bridge.openTurn({ ...request, beforeTurn }), /model changed during admission/)
  assert.equal(session.events.length, size)
  assert.equal(bridge.hasOpenTurn(sessionId), false)
  await bridge.openTurn(request)
  assert.equal(session.events.filter(event => event.type === 'turn/start').length, 2)
  await bridge.settleTurn(sessionId, { kind: 'completed' })
  await bridge.hibernate(sessionId)
})

test('NativeSessionBridge repairs unsettled tools on cancel and buffers synchronous autonomous updates during openTurn', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const bridge = new NativeSessionBridge(ctx)

  const sessionId = 'session-22222222-2222-4222-8222-222222222222'
  const cwd = process.cwd()
  await bridge.createSession({
    sessionId,
    cwd,
    title: 'Buffer test',
    prompt: 'Start',
    profileId: 'codex',
  })
  bridge.upsertTool(sessionId, 'open-write', {
    title: 'Write note',
    toolKind: 'edit',
    diffs: [{ path: `${cwd}/note.md`, oldText: null, newText: 'hello' }],
  }, 'in_progress')
  await bridge.settleTurn(sessionId, { kind: 'cancelled' })

  // Hibernate releases handle in strict flush -> close -> detach order.
  native.callLog.length = 0
  await bridge.hibernate(sessionId)
  assert.deepEqual(native.callLog, [
    `sessions.flush:${sessionId}`,
    `data.close:${sessionId}`,
    `detach:${sessionId}`,
  ])

  // Immediately push autonomous updates before openTurn's async reopen settles.
  const opening = bridge.openTurn({
    sessionId,
    cwd,
    profileId: 'codex',
    wake: { source: 'ci', summary: 'CI finished' },
  })
  bridge.pushMessageDelta(sessionId, 'Wake reply buffered')
  bridge.upsertTool(sessionId, 'wake-read', {
    title: 'Read log',
    toolKind: 'read',
    locations: [{ path: `${cwd}/ci.log` }],
  }, 'completed')
  await opening
  await bridge.settleTurn(sessionId, { kind: 'completed' })

  const session = native.stored.get(sessionId)!
  assertV4ToolInvariants(session.events)
  assertDeepSeekMessagesInvariants(session.events)
  const wakeAssistant = session.events.find(ev =>
    ev.type === 'assistant/message'
    && ((ev.data.message as { content: { type: string; text?: string }[] }).content.some(b => b.text === 'Wake reply buffered')),
  )
  assert.ok(wakeAssistant)
})

test('NativeSessionBridge borrows promoted live sessions and releases ownership in place', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const bridge = new NativeSessionBridge(ctx)

  const sessionId = 'session-33333333-3333-4333-8333-333333333333'
  const cwd = process.cwd()
  await bridge.createSession({
    sessionId,
    cwd,
    title: 'Borrow test',
    prompt: 'Turn 1',
    profileId: 'codex',
  })
  await bridge.settleTurn(sessionId, { kind: 'completed' })
  await bridge.hibernate(sessionId)

  // Simulate WebController.follow promoting an Agent owning the live session.
  const session = native.stored.get(sessionId)!
  native.live.set(sessionId, session)

  await bridge.openTurn({ sessionId, cwd, profileId: 'codex', prompt: 'Turn 2 while promoted' })
  await bridge.settleTurn(sessionId, { kind: 'completed' })

  const closeBefore = session.closedCount
  const detachBefore = session.detachedCount
  await bridge.releaseToDsh(sessionId)

  // Borrowed handle must never be closed or detached by ACP.
  assert.equal(session.closedCount, closeBefore)
  assert.equal(session.detachedCount, detachBefore)
  assert.deepEqual(native.resolvedAgents, [sessionId])
  assertV4ToolInvariants(session.events)
  assertDeepSeekMessagesInvariants(session.events)
})

test('assertDeepSeekMessagesInvariants rejects pre-fix interleaved tool calls and results', () => {
  const interleaved = [
    {
      seq: 0,
      type: 'user/message',
      surfaceOp: 'append',
      data: { role: 'user', content: [{ type: 'text', text: 'Run tools' }] },
    },
    {
      seq: 1,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'A', name: 'bash', arguments: '{}' }] } },
    },
    {
      seq: 2,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'B', name: 'bash', arguments: '{}' }] } },
    },
    {
      seq: 3,
      type: 'tool/result',
      surfaceOp: 'append',
      data: { message: { role: 'tool', toolCallId: 'A', content: [{ type: 'text', text: 'ok' }] } },
    },
    {
      seq: 4,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'C', name: 'read', arguments: '{}' }] } },
    },
    {
      seq: 5,
      type: 'tool/result',
      surfaceOp: 'append',
      data: { message: { role: 'tool', toolCallId: 'C', content: [{ type: 'text', text: 'ok' }] } },
    },
    {
      seq: 6,
      type: 'tool/result',
      surfaceOp: 'append',
      data: { message: { role: 'tool', toolCallId: 'B', content: [{ type: 'text', text: 'ok' }] } },
    },
  ]
  assert.throws(
    () => assertDeepSeekMessagesInvariants(interleaved),
    /DeepSeek Messages tool calls need immediate results/,
  )
})

test('NativeSessionBridge batches overlapping parallel and nested tools until all open calls drain', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const bridge = new NativeSessionBridge(ctx)

  const sessionId = 'session-44444444-4444-4444-8444-444444444444'
  const cwd = process.cwd()
  await bridge.createSession({
    sessionId,
    cwd,
    title: 'Parallel tools',
    prompt: 'Inspect codebase with subagent',
    profileId: 'claude',
  })

  bridge.upsertTool(sessionId, 'task-1', { title: 'Run subagent', toolKind: 'other' }, 'in_progress')
  bridge.upsertTool(sessionId, 'child-1', {
    title: 'Read a.ts',
    toolKind: 'read',
    locations: [{ path: `${cwd}/a.ts` }],
  }, 'in_progress')
  // child-1 finishes while parent task-1 is still running: tool/result must wait for the batch barrier.
  bridge.upsertTool(sessionId, 'child-1', { detail: 'export const a = 1' }, 'completed')
  // Out-of-order stale in_progress must not revert a completed tool.
  bridge.upsertTool(sessionId, 'child-1', {}, 'in_progress')

  const session = native.stored.get(sessionId)!
  assert.equal(session.events.filter(ev => ev.type === 'tool/call').length, 2)
  assert.equal(session.events.filter(ev => ev.type === 'tool/result').length, 0)

  // Mid-batch thoughts and text stay on the assistant side of the barrier.
  bridge.pushThoughtDelta(sessionId, 'Reviewing child-1 output ')
  bridge.pushMessageDelta(sessionId, 'Checking b.ts next. ', 'm1')

  bridge.upsertTool(sessionId, 'child-2', {
    title: 'Read b.ts',
    toolKind: 'read',
    locations: [{ path: `${cwd}/b.ts` }],
  }, 'in_progress')
  bridge.upsertTool(sessionId, 'child-2', { detail: 'export const b = 2' }, 'completed')
  assert.equal(session.events.filter(ev => ev.type === 'tool/result').length, 0)

  bridge.upsertTool(sessionId, 'task-1', { output: 'subagent done' }, 'completed')
  const flushedResults = session.events.filter(ev => ev.type === 'tool/result')
  assert.equal(flushedResults.length, 3)

  // All 3 flushed tool/results must be contiguous with no interleaved assistant/message.
  const firstResultIdx = session.events.indexOf(flushedResults[0]!)
  const lastResultIdx = session.events.indexOf(flushedResults[2]!)
  const between = session.events.slice(firstResultIdx, lastResultIdx + 1)
  assert.deepEqual(between.map(ev => ev.type), ['tool/result', 'tool/result', 'tool/result'])
  assert.equal((flushedResults[0]!.data.message as { isError: boolean }).isError, false)

  // Post-tool reply must advance into a new step so it does not overwrite the tool batch's step.
  const batchStep = flushedResults[0]!.data.step as number
  bridge.pushMessageDelta(sessionId, 'All checks finished.', 'm2')
  await bridge.settleTurn(sessionId, { kind: 'completed' })

  assertV4ToolInvariants(session.events)
  assertDeepSeekMessagesInvariants(session.events)

  const closingAssistant = session.events.find(ev =>
    ev.type === 'assistant/message'
    && ((ev.data.message as { content: { type: string; text?: string }[] }).content.some(b => b.text === 'All checks finished.')),
  )
  assert.ok(closingAssistant)
  assert.ok((closingAssistant.data.step as number) > batchStep)

  const streamStartSteps = native.streams
    .filter(s => s.sessionId === sessionId && s.frame.type === 'start')
    .map(s => s.frame.step)
  assert.deepEqual(streamStartSteps, [batchStep, closingAssistant.data.step])
})

test('NativeSessionBridge defers mid-batch steers and settles cancelled partial batches cleanly', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const bridge = new NativeSessionBridge(ctx)

  const sessionId = 'session-55555555-5555-4555-8555-555555555555'
  const cwd = process.cwd()
  await bridge.createSession({
    sessionId,
    cwd,
    title: 'Steer and cancel barrier',
    prompt: 'Turn 1',
    profileId: 'claude',
  })

  // Turn 1: steer arrives while tools are open and flushes in the next step after all tool/results.
  bridge.upsertTool(sessionId, 'tool-a', { title: 'Tool A', toolKind: 'other' }, 'in_progress')
  bridge.appendSteer(sessionId, 'focus on toolview')
  const session = native.stored.get(sessionId)!
  assert.equal(
    session.events.some(ev => ev.type === 'user/message' && (ev.data.source as { acpSteer?: boolean })?.acpSteer === true),
    false,
  )

  bridge.upsertTool(sessionId, 'tool-b', { title: 'Tool B', toolKind: 'other' }, 'in_progress')
  bridge.upsertTool(sessionId, 'tool-a', { output: 'A ok' }, 'completed')
  bridge.upsertTool(sessionId, 'tool-b', { output: 'B ok' }, 'completed')

  const turn1Results = session.events.filter(ev => ev.type === 'tool/result')
  const turn1Steer = session.events.find(ev =>
    ev.type === 'user/message' && (ev.data.source as { acpSteer?: boolean })?.acpSteer === true,
  )
  assert.equal(turn1Results.length, 2)
  assert.ok(turn1Steer)
  assert.ok(turn1Steer.seq > turn1Results[1]!.seq)
  const turn1SteerStepStart = session.events
    .slice(turn1Results[1]!.seq, turn1Steer.seq)
    .find(ev => ev.type === 'step/start')
  assert.ok(turn1SteerStepStart)

  bridge.pushMessageDelta(sessionId, 'Turn 1 done.', 'm1')
  await bridge.settleTurn(sessionId, { kind: 'completed' })

  // Turn 2: cancelled mid-batch with one ready result, one open tool, buffered thought, and queued steer.
  await bridge.openTurn({ sessionId, cwd, profileId: 'claude', prompt: 'Turn 2' })
  const turn2StartIdx = session.events.length
  bridge.upsertTool(sessionId, 'tool-c', { title: 'Tool C', toolKind: 'other' }, 'in_progress')
  bridge.upsertTool(sessionId, 'tool-d', { title: 'Tool D', toolKind: 'other' }, 'in_progress')
  bridge.upsertTool(sessionId, 'tool-c', { output: 'C completed before cancel' }, 'completed')
  bridge.pushThoughtDelta(sessionId, 'still running tool-d')
  bridge.appendSteer(sessionId, 'abort now')
  await bridge.settleTurn(sessionId, { kind: 'cancelled' })

  assertV4ToolInvariants(session.events)
  assertDeepSeekMessagesInvariants(session.events)

  const turn2Events = session.events.slice(turn2StartIdx)
  const thoughtEvent = turn2Events.find(ev =>
    ev.type === 'assistant/message'
    && ((ev.data.message as { content: { type: string; text?: string }[] }).content.some(b => b.text === 'still running tool-d')),
  )
  const turn2Results = turn2Events.filter(ev => ev.type === 'tool/result')
  const turn2Steer = turn2Events.find(ev =>
    ev.type === 'user/message' && (ev.data.source as { acpSteer?: boolean })?.acpSteer === true,
  )
  assert.ok(thoughtEvent)
  assert.equal(turn2Results.length, 2)
  assert.ok(turn2Steer)
  assert.ok(thoughtEvent.seq < turn2Results[0]!.seq)
  assert.ok(turn2Results[1]!.seq < turn2Steer.seq)

  const resultC = turn2Results[0]!.data.message as { isError: boolean; content: { text: string }[] }
  assert.equal(resultC.isError, false)
  assert.equal(resultC.content[0]!.text, 'C completed before cancel')

  const resultDError = turn2Results[1]!.data.error as { name: string }
  const resultDMsg = turn2Results[1]!.data.message as { isError: boolean }
  assert.equal(resultDError.name, 'AcpToolInterrupted')
  assert.equal(resultDMsg.isError, true)
})

test('NativeSessionBridge republishes cold api-session/added after detach on dispose and skips borrowed handles', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const added: Record<string, unknown>[] = []
  ctx.on('api-session/added' as never, ((summary: Record<string, unknown>) => {
    added.push(summary)
    native.callLog.push(`added:${String(summary.sessionId)}`)
  }) as never)
  ctx.provide('sessionQuery', {
    getListMetadata: () => ({ blank: false, lastPromptAt: 5000 }),
  })
  ctx.provide('sessionProjections', {
    summaryKeys: () => new Set(['title', 'sessionListMetadata']),
    getProjections: () => ({
      asOfSeq: 7,
      values: { title: 'Reload test', sessionListMetadata: { blank: false, lastPromptAt: 5000 } },
    }),
  })
  const bridge = new NativeSessionBridge(ctx)
  const cwd = process.cwd()

  // dispose() detaches the live handle and republishes a cold summary right after detach.
  const idA = 'session-66666666-6666-4666-8666-666666666666'
  await bridge.createSession({ sessionId: idA, cwd, title: 'Reload test', prompt: 'Hello', profileId: 'codex' })
  Object.assign(native.stored.get(idA)!, { header: { createdAt: 1000, cwd, origin: 'user' } })
  await bridge.settleTurn(idA, { kind: 'completed' })

  native.callLog.length = 0
  await bridge.dispose()
  assert.deepEqual(native.callLog, [
    `sessions.flush:${idA}`,
    `data.close:${idA}`,
    `detach:${idA}`,
    `added:${idA}`,
  ])
  assert.deepEqual(added, [{
    sessionId: idA,
    updatedAt: 5000,
    agentAvailable: false,
    formatStatus: 'current',
    running: false,
    blank: false,
    origin: 'user',
    cwd,
    projections: {
      kind: 'cached',
      asOfSeq: 7,
      values: { title: 'Reload test', sessionListMetadata: { blank: false, lastPromptAt: 5000 } },
    },
  }])

  // Borrowed (Agent-owned) handle is never detached or republished on dispose().
  added.length = 0
  native.live.set(idA, native.stored.get(idA)!)
  await bridge.openTurn({ sessionId: idA, cwd, profileId: 'codex', prompt: 'Borrowed turn' })
  await bridge.settleTurn(idA, { kind: 'completed' })
  await bridge.dispose()
  assert.equal(added.length, 0)

  // Failing query / projection services degrade gracefully without aborting dispose().
  const ctxDegraded = new Context()
  createMemoryNativeSessions(ctxDegraded)
  const degradedAdded: Record<string, unknown>[] = []
  ctxDegraded.on('api-session/added' as never, ((summary: Record<string, unknown>) => {
    degradedAdded.push(summary)
  }) as never)
  ctxDegraded.provide('sessionQuery', {
    getListMetadata: () => { throw new Error('query unavailable') },
  })
  ctxDegraded.provide('sessionProjections', {
    summaryKeys: () => new Set(['title']),
    getProjections: () => ({ error: new Error('fold failed') }),
  })
  const degradedBridge = new NativeSessionBridge(ctxDegraded)
  const idC = 'session-88888888-8888-4888-8888-888888888888'
  await degradedBridge.createSession({ sessionId: idC, cwd, title: 'Degraded', prompt: 'Hi', profileId: 'codex' })
  await degradedBridge.dispose()
  assert.deepEqual(degradedAdded, [{
    sessionId: idC,
    updatedAt: 0,
    agentAvailable: false,
    formatStatus: 'current',
    running: false,
    blank: false,
    cwd,
  }])
})

test('readTokenUsage validates ACP/DSH token accounting and rejects malformed or contradictory counts', () => {
  // Uncached input + cache buckets + output === total (Anthropic/DSH convention).
  assert.deepEqual(
    readTokenUsage({
      inputTokens: 700,
      outputTokens: 200,
      cachedReadTokens: 250,
      cachedWriteTokens: 50,
      thoughtTokens: 40,
      totalTokens: 1200,
    }),
    {
      inputTokens: 700,
      outputTokens: 200,
      totalTokens: 1200,
      cacheReadTokens: 250,
      cacheWriteTokens: 50,
      reasoningTokens: 40,
    },
  )

  // Total-prompt-inclusive inputTokens (OpenAI/ACP convention) normalizes to uncached inputTokens.
  assert.deepEqual(
    readTokenUsage({
      inputTokens: 1000,
      outputTokens: 200,
      cachedReadTokens: 300,
      totalTokens: 1200,
    }),
    {
      inputTokens: 700,
      outputTokens: 200,
      totalTokens: 1200,
      cacheReadTokens: 300,
    },
  )

  // Omitted totalTokens is accepted only when both cache buckets are present.
  assert.deepEqual(
    readTokenUsage({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
    }),
    {
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 180,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
    },
  )

  // Rejected counterparts: partial, negative, float, contradictory, or thought > output.
  for (const invalid of [
    null,
    undefined,
    'usage',
    { inputTokens: 100, outputTokens: 50 },
    { inputTokens: 100, outputTokens: 50, cachedReadTokens: 10 },
    { inputTokens: -1, outputTokens: 10, totalTokens: 9 },
    { inputTokens: 10.5, outputTokens: 10, totalTokens: 20.5 },
    { inputTokens: 100, outputTokens: 50, totalTokens: 120 },
    { inputTokens: 100, outputTokens: 50, cachedReadTokens: 10, cachedWriteTokens: 10, totalTokens: 200 },
    { inputTokens: 100, outputTokens: 50, totalTokens: 150, thoughtTokens: 51 },
    { inputTokens: 100, outputTokens: 50, totalTokens: 150, cachedReadTokens: 10, cacheReadTokens: 20 },
  ]) {
    assert.equal(readTokenUsage(invalid), undefined, `expected invalid usage to be rejected: ${JSON.stringify(invalid)}`)
  }
})

test('NativeSessionBridge records real negotiated model id, deduplicated request/context, and assistant usage', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const bridge = new NativeSessionBridge(ctx)

  const sessionId = 'session-99999999-9999-4999-8999-999999999999'
  const cwd = process.cwd()
  await bridge.createSession({
    sessionId,
    cwd,
    title: 'Usage bridge',
    prompt: 'Analyze',
    profileId: 'codex',
  })

  // Negotiated model updates before assistant commit; invalid contextWindow values are ignored.
  bridge.setTurnModel(sessionId, 'gpt-5.4')
  bridge.recordContext(sessionId, { model: 'gpt-5.4', contextWindow: 0 })
  bridge.recordContext(sessionId, { model: 'gpt-5.4', contextWindow: -10 })
  bridge.recordContext(sessionId, { model: 'gpt-5.4', contextWindow: 128000.5 })
  bridge.recordContext(sessionId, { model: 'gpt-5.4', contextWindow: 200000 })
  bridge.recordContext(sessionId, { model: 'gpt-5.4', contextWindow: 200000 })
  bridge.pushMessageDelta(sessionId, 'Analysis complete.', 'm1')
  const usage = readTokenUsage({
    inputTokens: 1000,
    outputTokens: 250,
    cachedReadTokens: 400,
    thoughtTokens: 50,
    totalTokens: 1250,
  })
  assert.ok(usage)
  await bridge.settleTurn(sessionId, { kind: 'completed' }, false, usage)

  const session = native.stored.get(sessionId)!
  assertV4ToolInvariants(session.events)
  assertDeepSeekMessagesInvariants(session.events)

  const contextEvents = session.events.filter(ev => ev.type === 'request/context')
  assert.deepEqual(contextEvents.map(ev => ev.data), [
    { provider: 'acp', model: 'gpt-5.4', contextWindow: 200000 },
  ])
  assert.equal(contextEvents[0]!.surfaceOp, undefined)

  const assistant = session.events.find(ev => ev.type === 'assistant/message')
  assert.ok(assistant)
  assert.deepEqual((assistant.data.message as { source: unknown }).source, {
    kind: 'model',
    provider: 'acp',
    model: 'gpt-5.4',
  })
  assert.deepEqual(assistant.data.usage, {
    inputTokens: 600,
    outputTokens: 250,
    totalTokens: 1250,
    cacheReadTokens: 400,
    reasoningTokens: 50,
  })
})

test('NativeSessionBridge splits cumulative turn usage across assistant/attempt and assistant/message', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const bridge = new NativeSessionBridge(ctx)

  const sessionId = 'session-99999999-9999-4999-8999-999999999998'
  await bridge.createSession({
    sessionId,
    cwd: process.cwd(),
    title: 'Multi-step usage split',
    prompt: 'Refactor',
    profileId: 'codex',
  })

  bridge.recordContext(sessionId, { model: 'gpt-5.4', contextWindow: 1_000_000 })
  bridge.pushMessageDelta(sessionId, 'Done.', 'm1')
  const turnUsage = readTokenUsage({
    inputTokens: 228_000,
    outputTokens: 25_000,
    cachedReadTokens: 3_572_000,
    totalTokens: 3_825_000,
  })
  assert.ok(turnUsage)
  await bridge.settleTurn(sessionId, { kind: 'completed' }, false, turnUsage, 358_000)

  const session = native.stored.get(sessionId)!
  assertV4ToolInvariants(session.events)
  assertDeepSeekMessagesInvariants(session.events)

  const attempts = session.events.filter(ev => ev.type === 'assistant/attempt')
  assert.equal(attempts.length, 1)
  const stream = attempts[0]!.data.stream as readonly { type: string; chunk: Record<string, unknown> }[]
  assert.equal(stream.length, 2)
  assert.equal(stream[0]!.chunk.type, 'usage')
  assert.deepEqual(stream[1]!.chunk, { type: 'finish', finishReason: 'tool-calls' })
  const priorUsage = stream[0]!.chunk.usage as {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    totalTokens: number
  }
  assert.equal(priorUsage.outputTokens, 0)
  assert.equal(priorUsage.inputTokens + priorUsage.cacheReadTokens, 3_442_000)

  const assistant = session.events.find(ev => ev.type === 'assistant/message')
  assert.ok(assistant)
  const finalUsage = assistant.data.usage as {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    totalTokens: number
  }
  assert.equal(finalUsage.inputTokens + finalUsage.cacheReadTokens, 358_000)
  assert.equal(finalUsage.outputTokens, 25_000)
  assert.equal(finalUsage.totalTokens, 383_000)

  // Exact bucket conservation across attempt + message.
  assert.equal(priorUsage.inputTokens + finalUsage.inputTokens, turnUsage.inputTokens)
  assert.equal(priorUsage.cacheReadTokens + finalUsage.cacheReadTokens, turnUsage.cacheReadTokens)
  assert.equal(priorUsage.outputTokens + finalUsage.outputTokens, turnUsage.outputTokens)
  assert.equal(priorUsage.totalTokens + finalUsage.totalTokens, turnUsage.totalTokens)

  // Tool-only turn with empty final content emits usage on assistant/attempt records.
  const toolOnlyId = 'session-99999999-9999-4999-8999-999999999997'
  await bridge.createSession({
    sessionId: toolOnlyId,
    cwd: process.cwd(),
    title: 'Tool-only usage',
    prompt: 'Check',
    profileId: 'codex',
  })
  bridge.upsertTool(toolOnlyId, 'tc-1', { title: 'Run check', toolKind: 'execute', command: 'echo ok' }, 'in_progress')
  bridge.upsertTool(toolOnlyId, 'tc-1', { title: 'Run check', toolKind: 'execute', command: 'echo ok', output: 'ok', exitCode: 0 }, 'completed')
  await bridge.settleTurn(toolOnlyId, { kind: 'completed' }, false, turnUsage, 358_000)
  const toolOnlySession = native.stored.get(toolOnlyId)!
  assertV4ToolInvariants(toolOnlySession.events)
  const toolOnlyAttempts = toolOnlySession.events.filter(ev => ev.type === 'assistant/attempt')
  assert.equal(toolOnlyAttempts.length, 2)
  const lastAttemptStream = toolOnlyAttempts[1]!.data.stream as readonly { chunk: { usage?: { inputTokens: number; cacheReadTokens: number } } }[]
  assert.equal(lastAttemptStream[0]!.chunk.usage!.inputTokens + lastAttemptStream[0]!.chunk.usage!.cacheReadTokens, 358_000)
  assert.equal(toolOnlyAttempts[0]!.data.step, 2)
  assert.equal(toolOnlyAttempts[1]!.data.step, 2)

  // Reject malformed usage_update values and bypass split when contextUsedTokens is invalid or >= prompt.
  assert.equal(readUsage({ size: 0 }), undefined)
  assert.equal(readUsage({ used: -1 }), undefined)
  assert.equal(readUsage({ used: Number.NaN, size: Number.POSITIVE_INFINITY }), undefined)
  assert.equal(readUsage({ cost: { amount: Number.NaN, currency: 'USD' } }), undefined)
  assert.deepEqual(readUsage({ used: 1234.6, size: 1000000.2 }), { used: 1235, size: 1000000 })
  assert.deepEqual(splitTurnUsageForContext(turnUsage, 4_000_000), { finalUsage: turnUsage })
  assert.deepEqual(splitTurnUsageForContext(turnUsage, -5), { finalUsage: turnUsage })
  assert.deepEqual(splitTurnUsageForContext(turnUsage, undefined), { finalUsage: turnUsage })
})

test('NativeSessionBridge preflightRelease requires a session controller and validates default preset health', async () => {
  const unavailable = new NativeSessionBridge(new Context())
  await assert.rejects(unavailable.preflightRelease(), /session controller/i)
  await assert.rejects(unavailable.releaseToDsh('missing'), /session controller/i)

  // Missing agentPresets service is ignored.
  const ctxMissing = new Context()
  createMemoryNativeSessions(ctxMissing)
  await new NativeSessionBridge(ctxMissing).preflightRelease()

  // Healthy preset succeeds.
  const ctxHealthy = new Context()
  createMemoryNativeSessions(ctxHealthy, {
    agentPresets: { resolve: async () => ({ id: 'default' }) },
  })
  await new NativeSessionBridge(ctxHealthy).preflightRelease()

  // Broken preset rejects with AcpError naming the preset and reason.
  const ctxBroken = new Context()
  createMemoryNativeSessions(ctxBroken, {
    agentPresets: { resolve: async () => ({ id: 'coder', broken: 'missing tool' }) },
  })
  await assert.rejects(
    new NativeSessionBridge(ctxBroken).preflightRelease(),
    /Agent preset "coder" failed to load: missing tool/,
  )

  // Thrown resolve error rejects with AcpError carrying the message.
  const ctxThrow = new Context()
  createMemoryNativeSessions(ctxThrow, {
    agentPresets: { resolve: async () => { throw new Error('preset registry offline') } },
  })
  await assert.rejects(
    new NativeSessionBridge(ctxThrow).preflightRelease(),
    /preset registry offline/,
  )
})

test('NativeSessionBridge releaseToDsh records composed preset once and rejects resolveAgent errors', async () => {
  const recorded: string[] = []
  let existingPreset: string | null = null
  let composedPreset: string | undefined = 'coder'
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx, {
    agentPresets: {
      presetForSession: () => existingPreset,
      composedPreset: agentCtx => {
        assert.ok(agentCtx instanceof Context)
        return composedPreset
      },
      select: async (agent, agentPreset) => {
        recorded.push(`${agent.id}:${agentPreset}`)
        agent.session.append([['agent-preset/selected', { agentPreset }]])
        return agentPreset
      },
    },
  })
  const bridge = new NativeSessionBridge(ctx)
  const cwd = process.cwd()

  // Unrecorded session receives agent-preset/selected for composedPreset.
  const idA = 'session-aaaaaaaa-1111-4111-8111-111111111111'
  await bridge.createSession({ sessionId: idA, cwd, title: 'Preset A', prompt: 'Hi', profileId: 'codex' })
  await bridge.settleTurn(idA, { kind: 'completed' })
  await bridge.releaseToDsh(idA)
  assert.deepEqual(recorded, [`${idA}:coder`])
  assert.ok(native.stored.get(idA)!.events.some(
    ev => ev.type === 'agent-preset/selected' && ev.data.agentPreset === 'coder',
  ))

  // Already-recorded session skips select.
  existingPreset = 'existing'
  const idB = 'session-bbbbbbbb-2222-4222-8222-222222222222'
  await bridge.createSession({ sessionId: idB, cwd, title: 'Preset B', prompt: 'Hi', profileId: 'codex' })
  await bridge.settleTurn(idB, { kind: 'completed' })
  await bridge.releaseToDsh(idB)
  assert.deepEqual(recorded, [`${idA}:coder`])

  // Blank/undefined composedPreset skips select.
  existingPreset = null
  composedPreset = '   '
  const idC = 'session-cccccccc-3333-4333-8333-333333333333'
  await bridge.createSession({ sessionId: idC, cwd, title: 'Preset C', prompt: 'Hi', profileId: 'codex' })
  await bridge.settleTurn(idC, { kind: 'completed' })
  await bridge.releaseToDsh(idC)
  assert.deepEqual(recorded, [`${idA}:coder`])

  // resolveAgent error object throws AcpError and does not invoke select.
  composedPreset = 'coder'
  native.hooks.resolveAgent = async () => ({ error: { message: 'boom activating agent' } })
  const idD = 'session-dddddddd-4444-4444-8444-444444444444'
  await bridge.createSession({ sessionId: idD, cwd, title: 'Preset D', prompt: 'Hi', profileId: 'codex' })
  await bridge.settleTurn(idD, { kind: 'completed' })
  await assert.rejects(bridge.releaseToDsh(idD), /boom activating agent/)
  assert.deepEqual(recorded, [`${idA}:coder`])

  // resolveAgent error without message falls back to default message.
  native.hooks.resolveAgent = async () => ({ error: {} })
  await assert.rejects(bridge.releaseToDsh(idD), /Could not activate native DSH agent/)
})

test('NativeSessionBridge releaseToDsh wraps presets.select errors as session AcpError', async () => {
  const ctx = new Context()
  createMemoryNativeSessions(ctx, {
    agentPresets: {
      presetForSession: () => null,
      composedPreset: () => 'coder',
      select: async () => { throw new Error('preset disappeared') },
    },
  })
  const bridge = new NativeSessionBridge(ctx)
  const id = 'session-eeeeeeee-5555-4555-8555-555555555555'
  await bridge.createSession({ sessionId: id, cwd: process.cwd(), title: 'Select error', prompt: 'Hi', profileId: 'codex' })
  await bridge.settleTurn(id, { kind: 'completed' })

  await assert.rejects(
    bridge.releaseToDsh(id),
    (error: unknown) => error instanceof AcpError
      && error.stage === 'session'
      && /preset disappeared/.test(error.message),
  )
})

test('NativeSessionBridge bridges raw ask_question tool calls and sequential elicitations into V4 ask_user_question events', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const bridge = new NativeSessionBridge(ctx)

  const sessionId = 'session-f1f1f1f1-1111-4111-8111-111111111111'
  await bridge.createSession({
    sessionId,
    cwd: process.cwd(),
    title: 'Question bridge',
    prompt: 'Ask me two questions',
    profileId: 'antigravity',
  })

  // Raw ask_question tool_call followed by two sequential elicitations sharing its toolCallId.
  bridge.upsertTool(sessionId, 'q-call-1', {
    title: 'Run ask_question',
    toolKind: 'other',
    rawInput: {
      questions: [
        { question: 'Layout?', is_multi_select: false, options: ['(Recommended) Flat', 'Nested'] },
        { question: 'Scope?', is_multi_select: true, options: ['Docs', 'Tests'] },
      ],
    },
  }, 'in_progress')

  bridge.openQuestionElicitation(sessionId, 'req-1', 'q-call-1', [
    { id: 'layout', question: 'Layout?', options: [{ label: 'Flat (Recommended)' }, { label: 'Nested' }] },
  ])
  bridge.settleQuestionElicitation(sessionId, 'req-1', {
    kind: 'accepted',
    questions: [{ id: 'layout', question: 'Layout?', options: [{ label: 'Flat (Recommended)' }, { label: 'Nested' }] }],
    answers: [{ id: 'layout', selected: ['Flat (Recommended)'] }],
  })

  bridge.openQuestionElicitation(sessionId, 'req-2', 'q-call-1', [
    { id: 'scope', question: 'Scope?', options: [{ label: 'Docs' }, { label: 'Tests' }], multi_select: true },
  ])
  bridge.settleQuestionElicitation(sessionId, 'req-2', {
    kind: 'accepted',
    questions: [{ id: 'scope', question: 'Scope?', options: [{ label: 'Docs' }, { label: 'Tests' }], multi_select: true }],
    answers: [{ id: 'scope', selected: ['Docs', 'Tests'] }],
  })
  bridge.upsertTool(sessionId, 'q-call-1', { output: 'Run ask_question completed' }, 'completed')

  // Declined and cancelled standalone elicitations synthesize ask_user_question with ASK_CANCELLED / ASK_ABORTED.
  bridge.openQuestionElicitation(sessionId, 'req-decline', undefined, [
    { id: 'confirm', question: 'Proceed?' },
  ])
  bridge.settleQuestionElicitation(sessionId, 'req-decline', {
    kind: 'declined',
    questions: [{ id: 'confirm', question: 'Proceed?' }],
  })

  bridge.openQuestionElicitation(sessionId, 'req-cancel', undefined, [
    { id: 'pick', question: 'Pick one?' },
  ])
  bridge.settleQuestionElicitation(sessionId, 'req-cancel', {
    kind: 'cancelled',
    questions: [{ id: 'pick', question: 'Pick one?' }],
  })

  // Deferred elicitation while an outer tool batch is open keeps strict V4 call/result pairing.
  bridge.upsertTool(sessionId, 'outer-1', { title: 'Run wrapper', toolKind: 'other' }, 'in_progress')
  bridge.openQuestionElicitation(sessionId, 'req-deferred', undefined, [
    { id: 'nested', question: 'Continue nested step?' },
  ])
  bridge.settleQuestionElicitation(sessionId, 'req-deferred', {
    kind: 'accepted',
    questions: [{ id: 'nested', question: 'Continue nested step?' }],
    answers: [{ id: 'nested', selected: ['Yes'] }],
  })
  bridge.upsertTool(sessionId, 'outer-1', { output: 'wrapped done' }, 'completed')

  await bridge.settleTurn(sessionId, { kind: 'completed' })

  const session = native.stored.get(sessionId)!
  assertV4ToolInvariants(session.events)
  assertDeepSeekMessagesInvariants(session.events)

  const calls = session.events.filter(ev => ev.type === 'tool/call' && ev.data.name === 'ask_user_question')
  assert.equal(calls.length, 4)

  const callIdOf = (ev: { data: Record<string, unknown> }) => String(ev.data.callId)
  const firstArgs = JSON.parse(calls[0]!.data.arguments as string) as { questions: { id: string }[] }
  const firstResult = session.events.find(ev => ev.type === 'tool/result' && (ev.data.message as { toolCallId: string }).toolCallId === callIdOf(calls[0]!))!
  const firstPayload = JSON.parse((firstResult.data.message as { content: { text: string }[] }).content[0]!.text) as { answers: { id: string; selected: string[] }[] }
  assert.equal(firstArgs.questions.length, 2)
  assert.deepEqual(firstPayload.answers.map(a => a.id), firstArgs.questions.map(q => q.id))
  assert.deepEqual(firstPayload.answers.map(a => a.selected), [['Flat (Recommended)'], ['Docs', 'Tests']])

  const declineResult = session.events.find(ev => ev.type === 'tool/result' && (ev.data.message as { toolCallId: string }).toolCallId === callIdOf(calls[1]!))!
  assert.equal((declineResult.data.message as { isError: boolean }).isError, true)
  assert.equal(((declineResult.data.error as { code?: string })?.code), 'ASK_CANCELLED')

  const cancelResult = session.events.find(ev => ev.type === 'tool/result' && (ev.data.message as { toolCallId: string }).toolCallId === callIdOf(calls[2]!))!
  assert.equal((cancelResult.data.message as { isError: boolean }).isError, true)
  assert.equal(((cancelResult.data.error as { code?: string })?.code), 'ASK_ABORTED')

  const deferredResult = session.events.find(ev => ev.type === 'tool/result' && (ev.data.message as { toolCallId: string }).toolCallId === callIdOf(calls[3]!))!
  assert.equal((deferredResult.data.message as { isError: boolean }).isError, false)
  assert.match((deferredResult.data.message as { content: { text: string }[] }).content[0]!.text, /Yes/)
})

test('NativeSessionBridge defers empty pending tool_call until classified, binds pending question without duplicates, classifies ToolCall.name, and flushes orphaned pending tool on settle', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const bridge = new NativeSessionBridge(ctx)

  const sessionId = 'session-f2f2f2f2-2222-4222-8222-222222222222'
  const cwd = process.cwd()
  await bridge.createSession({
    sessionId,
    cwd,
    title: 'Deferred classification',
    prompt: 'Test pending deferral',
    profileId: 'codex',
  })
  const session = native.stored.get(sessionId)!

  // Empty pending tool_call must NOT advertise acp_tool prematurely; update with edit/diffs advertises native edit.
  bridge.upsertTool(sessionId, 'p-edit', { title: 'Update file', rawInput: {} }, 'pending')
  assert.equal(session.events.filter(ev => ev.type === 'tool/call').length, 0)
  bridge.upsertTool(sessionId, 'p-edit', {
    toolKind: 'edit',
    diffs: [{ path: `${cwd}/app.ts`, oldText: 'const a = 1', newText: 'const a = 2' }],
  }, 'completed')
  assert.equal(session.events.filter(ev => ev.type === 'tool/call').length, 1)
  assert.equal(session.events.find(ev => ev.type === 'tool/call')?.data.name, 'edit')

  // Empty pending tool_call followed by read update advertises native read.
  bridge.upsertTool(sessionId, 'p-read', { title: 'Inspect file' }, 'pending')
  assert.equal(session.events.filter(ev => ev.type === 'tool/call').length, 1)
  bridge.upsertTool(sessionId, 'p-read', {
    toolKind: 'read',
    locations: [{ path: `${cwd}/README.md`, line: 1 }],
    detail: '# Title',
  }, 'completed')
  const readCall = session.events.filter(ev => ev.type === 'tool/call').at(-1)
  assert.equal(readCall?.data.name, 'read')

  // Pending fetch without url remains deferred until url arrives.
  bridge.upsertTool(sessionId, 'p-fetch', { title: 'Fetch doc', toolKind: 'fetch', rawInput: {} }, 'pending')
  assert.equal(session.events.filter(ev => ev.type === 'tool/call').length, 2)
  bridge.upsertTool(sessionId, 'p-fetch', { rawInput: { url: 'https://example.com' } }, 'completed')
  assert.equal(session.events.filter(ev => ev.type === 'tool/call').at(-1)?.data.name, 'web_fetch')

  // ToolCall.name classifies SDK 1.4.0 tool names even when toolKind is omitted.
  bridge.upsertTool(sessionId, 'n-read', { toolName: 'read_file', rawInput: { file_path: `${cwd}/a.ts` } }, 'completed')
  bridge.upsertTool(sessionId, 'n-edit', { toolName: 'edit_file', rawInput: { file_path: `${cwd}/b.ts` } }, 'completed')
  bridge.upsertTool(sessionId, 'n-write', { toolName: 'write_file', rawInput: { file_path: `${cwd}/c.ts`, content: 'hi' } }, 'completed')
  bridge.upsertTool(sessionId, 'n-bash', { toolName: 'run_command', title: 'echo ok', rawInput: { command: 'echo ok' } }, 'completed')
  bridge.upsertTool(sessionId, 'n-grep', { toolName: 'grep', rawInput: { pattern: 'TODO' } }, 'completed')
  bridge.upsertTool(sessionId, 'n-fetch', { toolName: 'web_fetch', rawInput: { url: 'https://example.org' } }, 'completed')
  assert.deepEqual(
    session.events.filter(ev => ev.type === 'tool/call').slice(-6).map(ev => ev.data.name),
    ['read', 'edit', 'write', 'bash', 'grep', 'web_fetch'],
  )

  // Pending empty tool_call bound by openQuestionElicitation advertises one ask_user_question on the real toolCallId.
  bridge.upsertTool(sessionId, 'p-question', { title: 'Clarify', rawInput: {} }, 'pending')
  const callsBeforeQuestion = session.events.filter(ev => ev.type === 'tool/call').length
  bridge.openQuestionElicitation(sessionId, 'req-bound', 'p-question', [
    { id: 'mode', question: 'Mode?', options: [{ label: 'Fast' }, { label: 'Thorough' }] },
  ])
  bridge.settleQuestionElicitation(sessionId, 'req-bound', {
    kind: 'accepted',
    questions: [{ id: 'mode', question: 'Mode?', options: [{ label: 'Fast' }, { label: 'Thorough' }] }],
    answers: [{ id: 'mode', selected: ['Fast'] }],
  })
  bridge.upsertTool(sessionId, 'p-question', { output: 'done' }, 'completed')
  const questionCalls = session.events.filter(ev => ev.type === 'tool/call' && ev.data.name === 'ask_user_question')
  assert.equal(questionCalls.length, 1)
  assert.equal(session.events.filter(ev => ev.type === 'tool/call').length, callsBeforeQuestion + 1)

  // Pending empty tool_call settled without any update flushes as acp_tool before its interrupted tool/result.
  bridge.upsertTool(sessionId, 'p-orphan', { title: 'Never updated', rawInput: {} }, 'pending')
  await bridge.settleTurn(sessionId, { kind: 'cancelled' })

  assertV4ToolInvariants(session.events)
  assertDeepSeekMessagesInvariants(session.events)
  const lastCall = session.events.filter(ev => ev.type === 'tool/call').at(-1)!
  assert.equal(lastCall.data.name, 'acp_tool')
  const orphanResult = session.events.find(
    ev => ev.type === 'tool/result' && (ev.data.message as { toolCallId: string }).toolCallId === lastCall.data.callId,
  )
  assert.ok(orphanResult)
  assert.equal((orphanResult.data.message as { isError: boolean }).isError, true)
})

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('NativeSessionBridge adopts agentless blank sessions in place, refuses live Agent-owned blank sessions, and resolves workingDirectory cwd and workspaceId', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const checkoutCwd = `${process.cwd()}/.worktrees/feat-x`
  const blankId = 'session-12121212-1212-4121-8121-121212121212'
  const agentBlankId = 'session-13131313-1313-4131-8131-131313131313'
  const makeBlank = (id: string, cwd: string, events: { seq: number; type: string; data: Record<string, unknown>; surfaceOp?: unknown }[]) => ({
    id,
    cwd,
    events,
    flushedCount: 0,
    closedCount: 0,
    detachedCount: 0,
    append(batch: readonly unknown[]) {
      const added = []
      for (const item of batch) {
        const tuple = item as [string, Record<string, unknown>, { surfaceOp?: unknown }?]
        const ev = {
          seq: events.length,
          type: tuple[0],
          data: structuredClone(tuple[1]),
          ...tuple[2]?.surfaceOp === undefined ? {} : { surfaceOp: tuple[2].surfaceOp },
        }
        events.push(ev)
        added.push(ev)
      }
      return added
    },
  })

  const blankEvents = [
    {
      seq: 0,
      type: 'system/message',
      surfaceOp: 'append',
      data: { message: { id: 'sys-0', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
    },
  ]
  const blankSession = makeBlank(blankId, checkoutCwd, blankEvents)
  const agentBlankEvents: { seq: number; type: string; data: Record<string, unknown>; surfaceOp?: unknown }[] = []
  const agentBlankSession = makeBlank(agentBlankId, process.cwd(), agentBlankEvents)
  const liveAgentCtx = new Context()
  const liveAgent = { id: agentBlankId, ctx: liveAgentCtx, session: agentBlankSession }

  Object.assign(ctx.get('agents') as unknown as Record<string, unknown>, {
    get: (id: string) => (id === agentBlankId ? liveAgent : undefined),
    turnBoundaryOf(session: { events: { type: string; data: Record<string, unknown> }[] }) {
      let lastTurn = 0
      for (const ev of session.events) {
        if ((ev.type === 'turn/start' || ev.type === 'turn/end') && typeof ev.data.turn === 'number') {
          if (ev.data.turn > lastTurn) lastTurn = ev.data.turn
        }
      }
      return { lastTurn }
    },
  })
  ctx.provide('workingDirectory', {
    get: (target: unknown) => {
      if (target === liveAgentCtx) return checkoutCwd
      return undefined
    },
  })

  native.stored.set(blankId, blankSession)
  native.live.set(blankId, blankSession)
  native.stored.set(agentBlankId, agentBlankSession)
  native.live.set(agentBlankId, agentBlankSession)
  Object.assign(native.workspace, { sessionIds: [blankId, agentBlankId] })

  const bridge = new NativeSessionBridge(ctx)

  // Agentless blank session is adoptable in place.
  assert.deepEqual(bridge.peekBlankSession(blankId), {
    adoptable: true,
    cwd: checkoutCwd,
    workspaceId: 'ws-default',
  })
  const adopted = await bridge.createSession({
    sessionId: blankId,
    cwd: process.cwd(),
    workspaceId: 'ws-default',
    title: 'Adopted blank',
    prompt: 'Turn 1 on blank',
    profileId: 'codex',
  })
  assert.equal(adopted, true)
  assert.equal(blankSession.events.filter(ev => ev.type === 'system/message').length, 1)
  assert.equal(native.attached.get('ws-default'), undefined)
  assert.equal(bridge.peekBlankSession(blankId), undefined)

  await bridge.settleTurn(blankId, { kind: 'completed' })
  await bridge.hibernate(blankId)
  assert.equal(blankSession.closedCount, 0)
  assert.equal(blankSession.detachedCount, 0)
  assertV4ToolInvariants(blankSession.events)

  // Live Agent-owned blank session reports adoptable: false while exposing workingDirectory cwd and workspaceId.
  assert.deepEqual(bridge.peekBlankSession(agentBlankId), {
    adoptable: false,
    cwd: checkoutCwd,
    workspaceId: 'ws-default',
  })
  // Even calling createSession directly refuses to borrow a live Agent-owned blank session.
  native.callLog.length = 0
  await bridge.createSession({
    sessionId: agentBlankId,
    cwd: process.cwd(),
    title: 'Owned create',
    prompt: 'Must not mutate live agent blank',
    profileId: 'codex',
  })
  assert.ok(native.callLog.includes(`create:${agentBlankId}`))
  assert.equal(agentBlankEvents.length, 0)
})

test('NativeSessionBridge admits image attachments with canonical base64, falls back cleanly without service, exposes dshCallId, and preserves deferred steer attachments', async () => {
  const admittedCalls: unknown[] = []
  const ctxWithAttachments = new Context()
  const nativeWithAttachments = createMemoryNativeSessions(ctxWithAttachments)
  ctxWithAttachments.provide('attachments', {
    async admitPromptContent(content: readonly Record<string, unknown>[]) {
      admittedCalls.push(content)
      return content.map((part, idx) =>
        part.type === 'image'
          ? { type: 'image', attachment: { attachmentId: `att-${String(idx)}`, mediaType: part.mediaType, name: part.name } }
          : part,
      )
    },
  })
  const bridge = new NativeSessionBridge(ctxWithAttachments)
  const sessionId = 'session-34343434-3434-4343-8343-343434343434'
  await bridge.createSession({
    sessionId,
    cwd: process.cwd(),
    title: 'Images',
    prompt: 'Inspect screenshot',
    attachments: [
      { type: 'image', mediaType: 'image/png', data: TINY_PNG_BASE64, name: 'shot.png' },
      { type: 'file', name: 'notes.md', path: '/tmp/notes.md' },
    ],
    profileId: 'codex',
  })

  // Must pass canonical base64 string (not Buffer) into ctx.attachments.admitPromptContent.
  assert.equal(admittedCalls.length, 1)
  const firstCall = admittedCalls[0] as readonly Record<string, unknown>[]
  assert.equal(typeof firstCall[0]!.data, 'string')
  assert.equal(firstCall[0]!.data, TINY_PNG_BASE64)

  const session = nativeWithAttachments.stored.get(sessionId)!
  const firstUser = session.events.find(ev => ev.type === 'user/message')!
  const firstContent = firstUser.data.content as readonly Record<string, unknown>[]
  assert.equal(firstContent[0]!.type, 'image')
  assert.deepEqual(firstContent[0]!.attachment, { attachmentId: 'att-0', mediaType: 'image/png', name: 'shot.png' })
  assert.equal(firstContent[1]!.type, 'text')
  assert.equal(firstContent[1]!.text, '[File: notes.md] (/tmp/notes.md)')
  assert.equal(firstContent[2]!.text, 'Inspect screenshot')

  // dshCallIdForTool exposes callId only while active tool is advertised in an open turn.
  assert.equal(bridge.dshCallIdForTool(sessionId, 'acp-exec-1'), undefined)
  bridge.upsertTool(sessionId, 'acp-exec-1', { title: 'Echo', toolKind: 'execute', command: 'echo ok' }, 'in_progress')
  const callId = bridge.dshCallIdForTool(sessionId, 'acp-exec-1')
  const loggedCall = session.events.find(ev => ev.type === 'tool/call')!
  assert.equal(callId, loggedCall.data.callId)

  // Deferred steer preserves admitted image blocks after open tool settles.
  const steerContent = await bridge.admitUserContent('Check this too', [
    { type: 'image', mediaType: 'image/png', data: TINY_PNG_BASE64, name: 'second.png' },
  ])
  bridge.appendSteer(sessionId, 'Check this too', steerContent)
  bridge.upsertTool(sessionId, 'acp-exec-1', { output: 'ok', exitCode: 0 }, 'completed')
  await bridge.settleTurn(sessionId, { kind: 'completed' })
  assert.equal(bridge.dshCallIdForTool(sessionId, 'acp-exec-1'), undefined)

  const steerMsg = session.events.find(ev => ev.type === 'user/message' && (ev.data.source as { acpSteer?: boolean })?.acpSteer === true)!
  assert.equal(((steerMsg.data.content as readonly Record<string, unknown>[])[0]!).type, 'image')
  assertV4ToolInvariants(session.events)

  // Rejected attachment admission leaves a blank session completely untouched.
  const failingCtx = new Context()
  const failingNative = createMemoryNativeSessions(failingCtx)
  const blankId = 'session-56565656-5656-4565-8565-565656565656'
  const blankEvents: { seq: number; type: string; data: Record<string, unknown> }[] = []
  const blank = {
    id: blankId,
    cwd: process.cwd(),
    events: blankEvents,
    flushedCount: 0,
    closedCount: 0,
    detachedCount: 0,
    append(batch: readonly unknown[]) {
      const added = []
      for (const item of batch) {
        const tuple = item as [string, Record<string, unknown>]
        const ev = { seq: blankEvents.length, type: tuple[0], data: structuredClone(tuple[1]) }
        blankEvents.push(ev)
        added.push(ev)
      }
      return added
    },
  }
  failingNative.stored.set(blankId, blank)
  failingNative.live.set(blankId, blank)
  failingCtx.provide('attachments', {
    async admitPromptContent() { throw new Error('IMAGE_TOO_LARGE') },
  })
  const failingBridge = new NativeSessionBridge(failingCtx)
  await assert.rejects(
    failingBridge.createSession({
      sessionId: blankId,
      cwd: process.cwd(),
      title: 'Rejected image',
      prompt: '',
      attachments: [{ type: 'image', mediaType: 'image/png', data: TINY_PNG_BASE64 }],
      profileId: 'codex',
    }),
    /IMAGE_TOO_LARGE/,
  )
  assert.equal(blankEvents.length, 0)
  assert.equal(failingBridge.hasOpenTurn(blankId), false)

  // Without ctx.attachments, image attachments degrade gracefully to text summaries.
  const minimalCtx = new Context()
  const minimalNative = createMemoryNativeSessions(minimalCtx)
  const minimalBridge = new NativeSessionBridge(minimalCtx)
  const fallbackId = 'session-78787878-7878-4787-8787-787878787878'
  await minimalBridge.createSession({
    sessionId: fallbackId,
    cwd: process.cwd(),
    title: 'Fallback',
    prompt: '',
    attachments: [{ type: 'image', mediaType: 'image/webp', data: TINY_PNG_BASE64, name: 'preview.webp' }],
    profileId: 'codex',
  })
  const fallbackUser = minimalNative.stored.get(fallbackId)!.events.find(ev => ev.type === 'user/message')!
  assert.deepEqual(fallbackUser.data.content, [{ type: 'text', text: '[Image: preview.webp (image/webp)]' }])
})

test('NativeSessionBridge mounts owned AgentHandles via agents.create/resume to avoid session/writer-held and refreshes lastTurn on releaseToDsh', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const added: Record<string, unknown>[] = []
  ctx.on('api-session/added' as never, ((summary: Record<string, unknown>) => {
    added.push(summary)
  }) as never)

  const sessionData = ctx.get('sessionData') as {
    open(id: string, options: { mode: 'write' }): Promise<unknown>
  }
  const resolveAgent = (ctx.get('sessionController') as {
    resolveAgent(sessionId: string): Promise<{ agent: unknown } | { error: { code: string; message: string } }>
  }).resolveAgent

  const childCtx = ctx.extend({})
  const bridge = new NativeSessionBridge(childCtx)
  const cwd = process.cwd()

  // Turn 1 mounted through agents.create holds the exclusive writer and avoids session/writer-held.
  const idA = 'session-91919191-1111-4111-8111-111111111111'
  await bridge.createSession({ sessionId: idA, cwd, title: 'Owned agent A', prompt: 'Hello', profileId: 'codex' })
  assert.deepEqual(native.createCalls, [idA])
  assert.ok(native.openWriters.has(idA))
  await assert.rejects(
    sessionData.open(idA, { mode: 'write' }),
    (error: unknown) => error instanceof Error && error.name === 'SessionAlreadyOwnedError',
  )
  const acpAgent = native.liveAgents.get(idA)
  assert.ok(acpAgent)
  assert.equal(acpAgent.cachedLastTurn, 0)

  const duringActive = await resolveAgent(idA)
  assert.ok('agent' in duringActive)
  assert.equal(duringActive.agent, acpAgent)

  // Negative check: holding the writer without a live Agent in ctx.agents triggers session/writer-held.
  native.liveAgents.delete(idA)
  const withoutAgent = await resolveAgent(idA)
  assert.ok('error' in withoutAgent)
  assert.equal(withoutAgent.error.code, 'session/writer-held')
  native.liveAgents.set(idA, acpAgent)

  await bridge.settleTurn(idA, { kind: 'completed' })
  const duringIdle = await resolveAgent(idA)
  assert.ok('agent' in duringIdle)
  assert.equal(duringIdle.agent, acpAgent)

  // releaseToDsh disposes the stale cachedLastTurn=0 AgentHandle before resolving a fresh Agent at lastTurn=1.
  await bridge.releaseToDsh(idA)
  assert.equal(native.disposedAgents.count, 1)
  const postRelease = native.liveAgents.get(idA)
  assert.ok(postRelease)
  assert.notEqual(postRelease, acpAgent)
  assert.equal(postRelease.cachedLastTurn, 1)

  // bridge.dispose() settles an open turn while writer is still held, disposes AgentHandle, and republishes cold row.
  const idB = 'session-92929292-2222-4222-8222-222222222222'
  added.length = 0
  await bridge.createSession({ sessionId: idB, cwd, title: 'Owned agent B', prompt: 'Start turn', profileId: 'codex' })
  bridge.pushMessageDelta(idB, 'Partial reply')
  await bridge.dispose()
  assert.equal(native.openWriters.has(idB), false)
  assert.equal(native.liveAgents.get(idB), undefined)
  assert.ok(native.stored.get(idB)!.events.some(ev => ev.type === 'turn/end'))
  assert.equal(added.length, 1)
  assert.equal(added[0]!.sessionId, idB)

  // Cold openTurn resumes through agents.resume so resolveAgent succeeds without session/writer-held.
  await bridge.openTurn({ sessionId: idB, cwd, profileId: 'codex', prompt: 'Follow-up after reload' })
  assert.deepEqual(native.resumeCalls.slice(-1), [idB])
  const resumed = await resolveAgent(idB)
  assert.ok('agent' in resumed)
  assert.equal((resumed.agent as { cachedLastTurn: number }).cachedLastTurn, 1)
  await bridge.settleTurn(idB, { kind: 'completed' })

  // Archival disposes AgentHandle and frees writer without emitting api-session/added.
  added.length = 0
  await bridge.hibernate(idB, false)
  assert.equal(native.openWriters.has(idB), false)
  assert.equal(native.liveAgents.get(idB), undefined)
  assert.equal(added.length, 0)

  // Unloading during Undo must also release the writer still being opened.
  await Promise.all([bridge.ensureSession(idB, cwd), bridge.dispose()])
  assert.equal(native.openWriters.has(idB), false)

  // Without agents.create/resume, bridge reports unavailable even when sessions and sessionData exist.
  const minimalNoLifecycleCtx = new Context()
  minimalNoLifecycleCtx.provide('sessions', { get: () => undefined, flush: async () => {} })
  minimalNoLifecycleCtx.provide('sessionData', { create: async () => ({}), open: async () => ({}) })
  minimalNoLifecycleCtx.provide('agents', { get: () => undefined })
  assert.equal(new NativeSessionBridge(minimalNoLifecycleCtx).available, false)
})

test('NativeSessionBridge maps step/todo dialects to todo_write before todo/write and deduplicates identical plan snapshots', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const bridge = new NativeSessionBridge(ctx)

  const sessionId = 'session-71717171-1111-4111-8111-111111111111'
  await bridge.createSession({
    sessionId,
    cwd: process.cwd(),
    title: 'Todo dialects',
    prompt: 'Track steps',
    profileId: 'antigravity',
  })
  const session = native.stored.get(sessionId)!

  // Empty pending update_steps must stay deferred until steps array arrives.
  bridge.upsertTool(sessionId, 'ag-steps', { toolName: 'update_steps', title: 'update_steps', rawInput: {} }, 'pending')
  assert.equal(session.events.filter(ev => ev.type === 'tool/call').length, 0)

  bridge.upsertTool(sessionId, 'ag-steps', {
    rawInput: {
      steps: [
        { title: 'Inspect', status: 'done' },
        { title: 'Inspect', status: 'skipped' },
        { title: 'Edit', status: 'in_progress' },
        { title: 'Verify', status: 'failed' },
      ],
    },
  }, 'completed')

  // Adjacent identical plan snapshot must be deduplicated against the todo/write just emitted.
  bridge.writeTodos(sessionId, [
    { content: 'Inspect', status: 'completed' },
    { content: 'Inspect (2)', status: 'completed' },
    { content: 'Edit', status: 'in_progress' },
    { content: 'Verify', status: 'pending' },
  ])

  // Claude TodoWrite and Codex update_plan map to native todo_write as well.
  bridge.upsertTool(sessionId, 'cc-todo', {
    toolName: 'TodoWrite',
    title: 'TodoWrite',
    rawInput: { todos: [{ content: 'Read', status: 'completed' }, { content: 'Ship', status: 'pending' }] },
  }, 'completed')
  bridge.upsertTool(sessionId, 'cx-plan', {
    toolName: 'update_plan',
    title: 'update_plan',
    rawInput: { plan: [{ step: 'Check tests', status: 'in_progress' }] },
  }, 'completed')

  // Invalid todo payload falls back cleanly to acp_tool.
  bridge.upsertTool(sessionId, 'bad-todo', {
    toolName: 'update_steps',
    title: 'update_steps',
    rawInput: { steps: [{ status: 'done' }] },
  }, 'completed')

  await bridge.settleTurn(sessionId, { kind: 'completed' })
  assertV4ToolInvariants(session.events)
  assertDeepSeekMessagesInvariants(session.events)

  const todoCalls = session.events.filter(ev => ev.type === 'tool/call' && ev.data.name === 'todo_write')
  assert.equal(todoCalls.length, 3)

  const agCallIdx = session.events.indexOf(todoCalls[0]!)
  const firstTodoWrite = session.events.find(ev => ev.type === 'todo/write')!
  assert.ok(agCallIdx < session.events.indexOf(firstTodoWrite))
  assert.deepEqual(firstTodoWrite.data.todos, [
    { content: 'Inspect', status: 'completed' },
    { content: 'Inspect (2)', status: 'completed' },
    { content: 'Edit', status: 'in_progress' },
    { content: 'Verify', status: 'pending' },
  ])
  const agResult = session.events.find(
    ev => ev.type === 'tool/result' && (ev.data.message as { toolCallId: string }).toolCallId === todoCalls[0]!.data.callId,
  )!
  assert.match((agResult.data.message as { content: { text: string }[] }).content[0]!.text, /1 pending, 1 in progress, 2 completed/)

  // Deduplication leaves exactly 3 todo/write events (one per distinct todo_write call).
  assert.equal(session.events.filter(ev => ev.type === 'todo/write').length, 3)

  const badCall = session.events.filter(ev => ev.type === 'tool/call').at(-1)!
  assert.equal(badCall.data.name, 'acp_tool')
})

test('NativeSessionBridge handles multi-dialect file, edit, search, code, skill, subagent, plan, and acp_tool fallback payloads', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const bridge = new NativeSessionBridge(ctx)

  const sessionId = 'session-72727272-2222-4222-8222-222222222222'
  const cwd = process.cwd()
  await bridge.createSession({
    sessionId,
    cwd,
    title: 'Multi-dialect tools',
    prompt: 'Exercise tool coverage',
    profileId: 'antigravity',
  })
  const session = native.stored.get(sessionId)!

  // PascalCase read_file with StartLine/EndLine computes limit and totalLines >= last line number.
  bridge.upsertTool(sessionId, 'r1', {
    toolName: 'read_file',
    rawInput: { Path: `${cwd}/big.ts`, StartLine: 50, EndLine: 52 },
    detail: 'line a\nline b\nline c',
  }, 'completed')

  // write_file preserves leading and trailing whitespace in Content.
  bridge.upsertTool(sessionId, 'w1', {
    toolName: 'write_file',
    rawInput: { Path: `${cwd}/ws.txt`, Content: '\n  hello  \n' },
  }, 'completed')

  // edit_file synthesizes meta.diffs from Target/Replacement and Edits arrays when ACP diffs are absent.
  bridge.upsertTool(sessionId, 'e1', {
    toolName: 'edit_file',
    rawInput: { Path: `${cwd}/one.ts`, Target: 'const x = 1', Replacement: 'const x = 2' },
  }, 'completed')
  bridge.upsertTool(sessionId, 'e2', {
    toolName: 'edit_file',
    rawInput: {
      Path: `${cwd}/two.ts`,
      Edits: [
        { Target: 'a = 1', Replacement: 'a = 2' },
        { old_string: 'b = 1', new_string: 'b = 2' },
      ],
    },
  }, 'completed')

  // Pending empty bash/grep stay deferred until populated.
  bridge.upsertTool(sessionId, 'b-defer', { toolName: 'run_command', title: 'Run', rawInput: {} }, 'pending')
  bridge.upsertTool(sessionId, 'g-defer', { toolKind: 'search', title: 'Search', rawInput: {} }, 'pending')
  assert.equal(session.events.filter(ev => ev.type === 'tool/call').length, 4)
  bridge.upsertTool(sessionId, 'b-defer', { command: 'echo ok', output: 'ok', exitCode: 0 }, 'completed')
  bridge.upsertTool(sessionId, 'g-defer', { rawInput: { Query: 'needle', SearchPath: cwd } }, 'completed')

  bridge.upsertTool(sessionId, 'patch-1', {
    toolName: 'apply_patch',
    rawInput: { input: '*** Begin Patch\n*** End Patch\n' },
  }, 'completed')
  bridge.upsertTool(sessionId, 'code-1', {
    toolName: 'execute_code',
    rawInput: { code: 'console.log(1)', description: 'Quick calc' },
  }, 'completed')
  bridge.upsertTool(sessionId, 'ws-1', {
    toolName: 'search_web',
    rawInput: { query: 'ACP tool spec' },
  }, 'completed')
  bridge.upsertTool(sessionId, 'glob-1', {
    toolName: 'find_by_name',
    rawInput: { Pattern: '*.mts', SearchDirectory: cwd },
  }, 'completed')
  bridge.upsertTool(sessionId, 'skill-1', {
    toolName: 'activate_skill',
    rawInput: { name: 'dsh-plugin-dev' },
  }, 'completed')
  bridge.upsertTool(sessionId, 'sub-1', {
    toolName: 'invoke_subagent',
    rawInput: { Role: 'Code Reviewer', Prompt: 'Check diffs' },
    locations: [{ path: 'src/index.ts', line: 1 }],
    output: 'Looks good.',
  }, 'completed')
  bridge.upsertTool(sessionId, 'plan-full', {
    toolName: 'ExitPlanMode',
    rawInput: { plan: '# Rollout\n\nShip carefully.' },
  }, 'completed')
  bridge.upsertTool(sessionId, 'plan-short', {
    toolName: 'exit_plan_mode',
    title: 'exit_plan_mode',
    rawInput: { plan: 'Proceed without heading' },
  }, 'completed')
  bridge.upsertTool(sessionId, 'focus-1', {
    toolName: 'update_focus',
    title: 'update_focus',
    toolKind: 'other',
    rawInput: { focus: 'Checking tests' },
    output: 'OK',
  }, 'completed')
  bridge.upsertTool(sessionId, 'del-1', {
    toolName: 'delete_file',
    title: 'delete_file',
    locations: [{ path: 'old.ts', line: 3 }],
  }, 'completed')

  await bridge.settleTurn(sessionId, { kind: 'completed' })
  assertV4ToolInvariants(session.events)
  assertDeepSeekMessagesInvariants(session.events)

  const calls = session.events.filter(ev => ev.type === 'tool/call')
  assert.deepEqual(
    calls.map(ev => ev.data.name),
    [
      'read', 'write', 'edit', 'edit', 'bash', 'grep',
      'apply_patch', 'run_code', 'web_search', 'glob', 'skill', 'subagent',
      'exit_plan_mode', 'acp_tool', 'acp_tool', 'acp_tool',
    ],
  )

  const readArgs = JSON.parse(calls[0]!.data.arguments as string) as { offset?: number; limit?: number }
  assert.deepEqual([readArgs.offset, readArgs.limit], [50, 3])
  const readResult = session.events.find(
    ev => ev.type === 'tool/result' && (ev.data.message as { toolCallId: string }).toolCallId === calls[0]!.data.callId,
  )!
  assert.equal((readResult.data.meta as { totalLines: number }).totalLines, 52)

  const writeArgs = JSON.parse(calls[1]!.data.arguments as string) as { content?: string }
  assert.equal(writeArgs.content, '\n  hello  \n')

  const edit1Result = session.events.find(
    ev => ev.type === 'tool/result' && (ev.data.message as { toolCallId: string }).toolCallId === calls[2]!.data.callId,
  )!
  assert.deepEqual((edit1Result.data.meta as { diffs: unknown[] }).diffs, [
    { path: `${cwd}/one.ts`, oldText: 'const x = 1', newText: 'const x = 2' },
  ])
  const edit2Result = session.events.find(
    ev => ev.type === 'tool/result' && (ev.data.message as { toolCallId: string }).toolCallId === calls[3]!.data.callId,
  )!
  assert.equal((edit2Result.data.meta as { diffs: unknown[] }).diffs.length, 2)

  const subResult = session.events.find(
    ev => ev.type === 'tool/result' && (ev.data.message as { toolCallId: string }).toolCallId === calls[11]!.data.callId,
  )!
  assert.equal(subResult.data.meta, undefined)

  const shortPlanArgs = JSON.parse(calls[13]!.data.arguments as string) as { kind?: string; name?: string }
  assert.equal(shortPlanArgs.kind, 'switch_mode')
  assert.equal(shortPlanArgs.name, 'exit_plan_mode')

  const focusArgs = JSON.parse(calls[14]!.data.arguments as string) as { kind?: string }
  assert.equal(focusArgs.kind, 'think')

  const delArgs = JSON.parse(calls[15]!.data.arguments as string) as { kind?: string; locations?: { path: string; line?: number }[] }
  assert.equal(delArgs.kind, 'delete')
  assert.deepEqual(delArgs.locations, [{ path: `${cwd}/old.ts`, line: 3 }])
  const delResult = session.events.find(
    ev => ev.type === 'tool/result' && (ev.data.message as { toolCallId: string }).toolCallId === calls[15]!.data.callId,
  )!
  assert.equal((delResult.data.meta as { syntheticOutput?: boolean }).syntheticOutput, true)
})
