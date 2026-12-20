import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { NativeSessionBridge } from '../lib/native-session-bridge.js'
import { assertV4ToolInvariants, createMemoryNativeSessions } from '../fixtures/session-harness.mts'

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
})
