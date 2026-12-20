import assert from 'node:assert/strict'
import test from 'node:test'
import type { ChatT, ConversationT } from '../src/client/locale.ts'
import {
  createPresentationRuntime,
  createSubmissionRuntime,
  defaultTranscriptViewMode,
  normalizeBusyEnterBehavior,
  normalizeCollapseTiming,
  normalizeFoldedReplies,
  normalizeTranscriptViewMode,
  resolveBusySubmitMode,
  resolveChatPresentationPolicy,
} from '../src/client/presentation-policy.ts'
import {
  formatCompactTokens,
  formatExactTokens,
  formatMessageClock,
  formatProcessGroupTitle,
  formatRunDuration,
  groupConversationTurns,
  summarizeProcessGroup,
} from '../src/client/session-tool-view.ts'
import type { AcpConversationView } from '../src/lib/session-protocol.ts'

function makeTranslator(dict: Record<string, string>) {
  return ((key: string, args: Record<string, unknown> = {}) =>
    (dict[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(args[name] ?? ''))) as never
}

const chatEn: ChatT = makeTranslator({
  'message.stepProcess.thinking': 'Analyzing the request',
  'message.stepProcess.read': 'Reading files',
  'message.stepProcess.edit': 'Editing files',
  'message.stepProcess.commands': 'Running commands',
  'message.stepProcess.done.thinking': 'Analysis completed',
  'message.stepProcess.done.read': 'Read files',
  'message.stepProcess.done.edit': 'Edited files',
  'message.stepProcess.done.commands': 'Ran commands',
  'message.stepProcess.done.search': 'Searched code',
  'message.stepProcess.joinTwo': '{first} and {second}',
  'message.stepProcess.comma': ', ',
  'message.stepProcess.sharedPrefix': '',
  'message.stepProcess.more': '{title}, etc.',
  'message.turnProcess.separator': ' · ',
  'duration.secondUnit': 's',
  'duration.minuteUnit': 'm ',
  'duration.hourUnit': 'h ',
  'clock.md': '{m}/{d}',
  'clock.ymd': '{y}-{m}-{d}',
})

const chatZh: ChatT = makeTranslator({
  'message.stepProcess.done.read': '已读取文件',
  'message.stepProcess.done.search': '已搜索代码',
  'message.stepProcess.done.edit': '修改了文件',
  'message.stepProcess.done.commands': '执行了命令',
  'message.stepProcess.joinTwo': '{first}并{second}',
  'message.stepProcess.comma': '，',
  'message.stepProcess.sharedPrefix': '已',
  'message.stepProcess.more': '{title}等',
})

const convEn: ConversationT = makeTranslator({
  'number.thousand': '{value}K',
  'number.million': '{value}M',
})

function baseConversation(overrides: Partial<AcpConversationView> = {}): AcpConversationView {
  return {
    id: 'c1',
    title: 'Test',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/repo',
    status: 'idle',
    live: true,
    pendingPermission: false,
    cancelling: false,
    createdAt: 1_000,
    updatedAt: 20_000,
    revision: 1,
    configOptions: [],
    entries: [],
    ...overrides,
  }
}

test('groupConversationTurns separates preface, settled turns with folded process, closing replies, and active turns', () => {
  const conv = baseConversation({
    status: 'running',
    usage: { used: 900, size: 10000 },
    entries: [
      { id: 'n0', at: 1000, kind: 'notice', code: 'restarted_resumed', message: 'resumed' },
      // Turn 1 (settled): thought + tool -> intermediate assistant -> tool -> closing assistant
      { id: 'u1', at: 2000, kind: 'user', text: 'First ask', endedAt: 14500, turnUsage: { used: 420 } },
      { id: 'th1', at: 2500, kind: 'thought', text: 'Thinking first', streaming: false },
      { id: 't1', at: 3000, kind: 'tool', toolCallId: 'tc1', title: 'Read a.ts', toolKind: 'read', status: 'completed' },
      { id: 'a1-mid', at: 4000, kind: 'assistant', text: 'Let me patch that', streaming: false },
      { id: 't2', at: 5000, kind: 'tool', toolCallId: 'tc2', title: 'Edit a.ts', toolKind: 'edit', status: 'completed' },
      { id: 'a1-final', at: 12000, kind: 'assistant', text: 'Patched successfully.', streaming: false },
      // Turn 2 (active): running tool + pending permission (filtered out of transcript)
      { id: 'u2', at: 15000, kind: 'user', text: 'Second ask' },
      { id: 't3', at: 16000, kind: 'tool', toolCallId: 'tc3', title: 'Run tests', toolKind: 'execute', command: 'npm test', status: 'in_progress' },
      { id: 'p1', at: 16500, kind: 'permission', requestId: 'req1', title: 'Allow', options: [], status: 'pending' },
    ],
  })

  const grouped = groupConversationTurns(conv)
  assert.equal(grouped.preface.length, 1)
  assert.equal(grouped.preface[0]?.id, 'n0')
  assert.equal(grouped.turns.length, 2)

  const turn1 = grouped.turns[0]!
  assert.equal(turn1.isActive, false)
  assert.equal(turn1.outcome, 'completed')
  assert.equal(turn1.elapsedMs, 12500)
  assert.deepEqual(turn1.usage, { used: 420 })
  assert.equal(turn1.closingAssistants.length, 1)
  assert.equal(turn1.closingText, 'Patched successfully.')
  assert.equal(turn1.processSegments.length, 3) // [group(th1,t1), entry(a1-mid), group(t2)]
  assert.equal(turn1.hasProcessContent, true)
  assert.equal(turn1.hasNonReplyProcess, true)
  assert.equal(turn1.processSegments[0]?.kind, 'process-group')
  assert.equal(turn1.processSegments[1]?.kind, 'entry')
  assert.equal(turn1.processSegments[2]?.kind, 'process-group')

  const turn2 = grouped.turns[1]!
  assert.equal(turn2.isActive, true)
  assert.equal(turn2.outcome, 'running')
  assert.equal(turn2.processSegments.length, 1)
  const seg = turn2.processSegments[0]!
  assert.equal(seg.kind, 'process-group')
  assert.equal(seg.entries.length, 1) // pending permission excluded
  assert.equal(seg.summary.active, true)
  assert.equal(seg.summary.runningActivity, 'commands')
  assert.equal(seg.summary.runningDetail, 'npm test')
})

test('a trailing plan update leaves the final reply visible and copyable, followed by the plan and notices', () => {
  const [turn] = groupConversationTurns(baseConversation({ entries: [
    { id: 'u', at: 1, kind: 'user', text: 'Check', endedAt: 4, stopReason: 'end_turn' },
    { id: 'a', at: 2, kind: 'assistant', text: 'One case failed', streaming: false },
    { id: 'p', at: 3, kind: 'plan', entries: [{ content: 'Retry', status: 'pending' }] },
    { id: 'n', at: 5, kind: 'notice', code: 'restarted_new', message: 'New context' },
  ] })).turns
  assert.equal(turn?.closingText, 'One case failed')
  assert.deepEqual(turn?.closingAssistants.map(e => e.id), ['a'])
  assert.deepEqual(turn?.tailEntries.map(e => e.id), ['p', 'n'])
})

test('groupConversationTurns classifies stopped/error turns and falls back to conversation usage for legacy records', () => {
  const history = groupConversationTurns(baseConversation({
    stopReason: 'end_turn',
    entries: [
      { id: 'u', at: 1, kind: 'user', text: 'Stop', endedAt: 2, stopReason: 'cancelled' },
      { id: 'w', at: 3, kind: 'wake', source: 'ci', summary: 'Check', endedAt: 4, stopReason: 'interrupted' },
      { id: 'v', at: 5, kind: 'user', text: 'Retry', endedAt: 7, stopReason: 'end_turn' },
      { id: 'a', at: 6, kind: 'assistant', text: 'Done', streaming: false },
    ],
  }))
  assert.deepEqual(history.turns.map(t => t.outcome), ['stopped', 'error', 'completed'])

  const stopped = groupConversationTurns(baseConversation({
    status: 'idle',
    stopReason: 'cancelled',
    usage: { used: 1200 },
    entries: [
      { id: 'u1', at: 1000, kind: 'user', text: 'Do work' },
      { id: 't1', at: 2000, kind: 'tool', toolCallId: 'tc1', title: 'Read', toolKind: 'read', status: 'completed' },
      { id: 'n1', at: 3500, kind: 'notice', code: 'cancelling', message: 'cancelled' },
    ],
  }))
  assert.equal(stopped.turns[0]?.outcome, 'stopped')
  assert.equal(stopped.turns[0]?.tailEntries.length, 1)
  assert.deepEqual(stopped.turns[0]?.usage, { used: 1200 })

  const errored = groupConversationTurns(baseConversation({
    status: 'error',
    entries: [
      { id: 'u1', at: 1000, kind: 'user', text: 'Break' },
      { id: 'e1', at: 4000, kind: 'error', message: 'boom' },
    ],
  }))
  assert.equal(errored.turns[0]?.outcome, 'error')
  assert.equal(errored.turns[0]?.tailEntries[0]?.id, 'e1')
  assert.equal(errored.turns[0]?.elapsedMs, 3000)
})

test('formatProcessGroupTitle mirrors native step-process composition including sharedPrefix and overflow', () => {
  const activeSummary = summarizeProcessGroup([
    { id: 't1', at: 1, kind: 'tool', toolCallId: 'c1', title: 'Read', toolKind: 'read', locations: [{ path: 'src/a.ts' }], status: 'in_progress' },
  ])
  assert.equal(formatProcessGroupTitle(activeSummary, chatEn, true), 'Reading files · src/a.ts')
  assert.equal(formatProcessGroupTitle(activeSummary, chatEn, false), 'Reading files')

  const twoKinds = summarizeProcessGroup([
    { id: 't1', at: 1, kind: 'tool', toolCallId: 'c1', title: 'Read', toolKind: 'read', status: 'completed' },
    { id: 't2', at: 2, kind: 'tool', toolCallId: 'c2', title: 'Search', toolKind: 'search', status: 'completed' },
  ])
  assert.equal(formatProcessGroupTitle(twoKinds, chatEn), 'Read files and searched code')
  assert.equal(formatProcessGroupTitle(twoKinds, chatZh), '已读取文件并搜索代码')

  const fourKinds = summarizeProcessGroup([
    { id: 't1', at: 1, kind: 'tool', toolCallId: 'c1', title: 'Read', toolKind: 'read', status: 'completed' },
    { id: 't2', at: 2, kind: 'tool', toolCallId: 'c2', title: 'Edit', toolKind: 'edit', status: 'completed' },
    { id: 't3', at: 3, kind: 'tool', toolCallId: 'c3', title: 'Run', toolKind: 'execute', status: 'completed' },
    { id: 't4', at: 4, kind: 'tool', toolCallId: 'c4', title: 'Search', toolKind: 'search', status: 'completed' },
  ])
  assert.equal(formatProcessGroupTitle(fourKinds, chatEn), 'Read files, edited files, ran commands, etc.')
  assert.equal(formatProcessGroupTitle(fourKinds, chatZh), '已读取文件，修改了文件，执行了命令等')
})

test('formatRunDuration, formatMessageClock, and token formatters match native rules', () => {
  assert.equal(formatRunDuration(12_400, chatEn).map(p => p.text).join(''), '12s')
  assert.equal(formatRunDuration(75_000, chatEn).map(p => p.text).join(''), '1m 15s')
  assert.equal(formatRunDuration(3_665_000, chatEn).map(p => p.text).join(''), '1h 1m 5s')
  assert.equal(formatRunDuration(-500, chatEn).map(p => p.text).join(''), '0s')

  const now = new Date(2026, 10, 30, 14, 30).getTime()
  const sameDay = new Date(2026, 10, 30, 9, 5).getTime()
  const sameYear = new Date(2026, 4, 2, 8, 15).getTime()
  const prevYear = new Date(2025, 11, 31, 23, 59).getTime()
  assert.equal(formatMessageClock(sameDay, chatEn, now), '09:05')
  assert.equal(formatMessageClock(sameYear, chatEn, now), '5/2 08:15')
  assert.equal(formatMessageClock(prevYear, chatEn, now), '2025-12-31 23:59')

  assert.equal(formatCompactTokens(517, convEn), '517')
  assert.equal(formatCompactTokens(12_400, convEn), '12.4K')
  assert.equal(formatCompactTokens(517_200, convEn), '517K')
  assert.equal(formatCompactTokens(1_240_000, convEn), '1.2M')
  assert.equal(formatExactTokens(12_450), '12,450')
})

test('resolveChatPresentationPolicy and createPresentationRuntime match native ui-chat normalization and reactivity', () => {
  assert.equal(defaultTranscriptViewMode(false), 'detailed')
  assert.equal(defaultTranscriptViewMode(true), 'standard')

  // Valid modes, legacy saved values, and rejected/missing values.
  assert.equal(normalizeTranscriptViewMode('compact', 'standard'), 'compact')
  assert.equal(normalizeTranscriptViewMode('standard', 'detailed'), 'standard')
  assert.equal(normalizeTranscriptViewMode('detailed', 'standard'), 'detailed')
  assert.equal(normalizeTranscriptViewMode('verbose', 'standard'), 'verbose')
  assert.equal(normalizeTranscriptViewMode('normal', 'standard'), 'detailed')
  assert.equal(normalizeTranscriptViewMode('expanded', 'standard'), 'detailed')
  assert.equal(normalizeTranscriptViewMode(null, 'standard'), 'standard')
  assert.equal(normalizeTranscriptViewMode(undefined, 'detailed'), 'detailed')
  assert.equal(normalizeTranscriptViewMode('unknown-mode', 'standard'), 'standard')

  assert.equal(normalizeCollapseTiming('next-input'), 'next-input')
  assert.equal(normalizeCollapseTiming('completion'), 'completion')
  assert.equal(normalizeCollapseTiming('invalid'), 'completion')

  assert.equal(normalizeFoldedReplies('final'), 'final')
  assert.equal(normalizeFoldedReplies('all'), 'all')
  assert.equal(normalizeFoldedReplies('invalid'), 'all')

  assert.deepEqual(resolveChatPresentationPolicy({ transcriptView: 'compact' }, 'detailed'), {
    mode: 'compact',
    collapseTiming: 'completion',
    foldedReplies: 'all',
    foldCompletedTurns: true,
    stepGrouping: 'collapsed',
    liveProcessDetail: false,
    settledReasoningPreview: false,
    programCallsOpen: false,
  })
  assert.deepEqual(resolveChatPresentationPolicy({
    transcriptView: 'verbose',
    collapseTiming: 'next-input',
    foldedReplies: 'final',
  }, 'standard'), {
    mode: 'verbose',
    collapseTiming: 'next-input',
    foldedReplies: 'final',
    foldCompletedTurns: false,
    stepGrouping: 'none',
    liveProcessDetail: false,
    settledReasoningPreview: true,
    programCallsOpen: true,
  })

  // Referential stability for identical settings.
  const p1 = resolveChatPresentationPolicy({ transcriptView: 'normal' }, 'standard')
  const p2 = resolveChatPresentationPolicy({ transcriptView: 'detailed' }, 'standard')
  assert.equal(p1, p2)

  // Reactive runtime ignores unrelated field updates and resets on detach.
  let snapshotValue: Record<string, unknown> | undefined = { transcriptView: 'compact', linkOpening: 'sidebar' }
  const formListeners = new Set<() => void>()
  const form = {
    getSnapshot: () => ({ value: snapshotValue }),
    subscribe: (fn: () => void) => {
      formListeners.add(fn)
      return () => { formListeners.delete(fn) }
    },
  }
  const runtime = createPresentationRuntime(() => 'standard')
  let notifications = 0
  const unsub = runtime.subscribe(() => { notifications += 1 })

  assert.equal(runtime.getSnapshot().mode, 'standard')
  runtime.attach(form)
  assert.equal(runtime.getSnapshot().mode, 'compact')
  assert.equal(notifications, 1)

  // Unrelated field change does not notify subscribers.
  snapshotValue = { transcriptView: 'compact', linkOpening: 'new-tab', performanceUsage: 'compact' }
  for (const fn of formListeners) fn()
  assert.equal(notifications, 1)

  // Changing collapseTiming or foldedReplies notifies and updates policy.
  snapshotValue = { transcriptView: 'compact', collapseTiming: 'next-input', foldedReplies: 'final' }
  for (const fn of formListeners) fn()
  assert.equal(notifications, 2)
  assert.equal(runtime.getSnapshot().collapseTiming, 'next-input')
  assert.equal(runtime.getSnapshot().foldedReplies, 'final')

  runtime.detach(form)
  assert.equal(formListeners.size, 0)
  assert.equal(runtime.getSnapshot().mode, 'standard')
  assert.equal(runtime.getSnapshot().collapseTiming, 'completion')
  assert.equal(runtime.getSnapshot().foldedReplies, 'all')
  assert.equal(notifications, 3)
  unsub()
})

test('groupConversationTurns marks reply-only turns as hasNonReplyProcess=false', () => {
  const replyOnly = groupConversationTurns(baseConversation({
    status: 'idle',
    entries: [
      { id: 'u1', at: 1000, kind: 'user', text: 'Hi' },
      { id: 'a1', at: 2000, kind: 'assistant', text: 'Hello!', streaming: false },
    ],
  }))
  assert.equal(replyOnly.turns[0]?.hasProcessContent, false)
  assert.equal(replyOnly.turns[0]?.hasNonReplyProcess, false)
})

test('groupConversationTurns anchors autonomous wake entries as independent turns alongside user turns', () => {
  const conv = baseConversation({
    status: 'idle',
    entries: [
      { id: 'u1', at: 1_000, kind: 'user', text: 'Monitor repo health', endedAt: 3_000, turnUsage: { used: 120 } },
      { id: 'a1', at: 2_500, kind: 'assistant', text: 'Monitoring enabled.', streaming: false },
      {
        id: 'w1',
        at: 10_000,
        kind: 'wake',
        source: 'companion:scheduler',
        trigger: 'cron/nightly',
        summary: 'Nightly build check',
        endedAt: 16_500,
        turnUsage: { used: 310, size: 10_000 },
      },
      { id: 'th1', at: 10_500, kind: 'thought', text: 'Checking test logs', streaming: false },
      { id: 't1', at: 11_000, kind: 'tool', toolCallId: 'tc-wake', title: 'Run check', toolKind: 'execute', status: 'completed' },
      { id: 'a2', at: 16_000, kind: 'assistant', text: 'All nightly checks passed.', streaming: false },
      { id: 'u2', at: 20_000, kind: 'user', text: 'Thanks!', endedAt: 21_000 },
      { id: 'a3', at: 20_800, kind: 'assistant', text: 'You are welcome.', streaming: false },
    ],
  })

  const grouped = groupConversationTurns(conv)
  assert.equal(grouped.preface.length, 0)
  assert.equal(grouped.turns.length, 3)

  assert.equal(grouped.turns[0]?.user.kind, 'user')
  assert.equal(grouped.turns[0]?.closingText, 'Monitoring enabled.')

  const wakeTurn = grouped.turns[1]!
  assert.equal(wakeTurn.user.kind, 'wake')
  if (wakeTurn.user.kind === 'wake') {
    assert.equal(wakeTurn.user.source, 'companion:scheduler')
    assert.equal(wakeTurn.user.trigger, 'cron/nightly')
    assert.equal(wakeTurn.user.summary, 'Nightly build check')
  }
  assert.equal(wakeTurn.elapsedMs, 6_500)
  assert.equal(wakeTurn.outcome, 'completed')
  assert.deepEqual(wakeTurn.usage, { used: 310, size: 10_000 })
  assert.equal(wakeTurn.hasNonReplyProcess, true)
  assert.equal(wakeTurn.processSegments.length, 1)
  assert.equal(wakeTurn.closingText, 'All nightly checks passed.')

  assert.equal(grouped.turns[2]?.user.kind, 'user')
  assert.equal(grouped.turns[2]?.closingText, 'You are welcome.')
})

test('normalizeBusyEnterBehavior, resolveBusySubmitMode, and createSubmissionRuntime mirror native ui-conversation behavior', () => {
  assert.equal(normalizeBusyEnterBehavior(undefined), 'queue')
  assert.equal(normalizeBusyEnterBehavior('queue'), 'queue')
  assert.equal(normalizeBusyEnterBehavior('steer'), 'steer')
  assert.equal(normalizeBusyEnterBehavior('invalid'), 'queue')

  // Outside steering-capable running state, every gesture resolves to queue.
  assert.equal(resolveBusySubmitMode('steer', false, false, true), 'queue')
  assert.equal(resolveBusySubmitMode('steer', true, false, false), 'queue')
  assert.equal(resolveBusySubmitMode('queue', true, true, false), 'queue')

  // While running and steeringAvailable, plain Enter uses preferred and Cmd/Ctrl+Enter uses the opposite.
  assert.equal(resolveBusySubmitMode('queue', true, false, true), 'queue')
  assert.equal(resolveBusySubmitMode('queue', true, true, true), 'steer')
  assert.equal(resolveBusySubmitMode('steer', true, false, true), 'steer')
  assert.equal(resolveBusySubmitMode('steer', true, true, true), 'queue')

  const runtime = createSubmissionRuntime()
  assert.equal(runtime.getSnapshot(), 'queue')

  let notifications = 0
  const unsub = runtime.subscribe(() => { notifications += 1 })
  let formValue: unknown = { busyEnter: 'steer' }
  const formListeners = new Set<() => void>()
  const form = {
    getSnapshot: () => ({ value: formValue }),
    subscribe(listener: () => void) {
      formListeners.add(listener)
      return () => { formListeners.delete(listener) }
    },
  }

  runtime.attach(form)
  assert.equal(runtime.getSnapshot(), 'steer')
  assert.equal(notifications, 1)

  // Identical value must not emit redundant notifications.
  formValue = { busyEnter: 'steer' }
  for (const listener of formListeners) listener()
  assert.equal(notifications, 1)

  formValue = { busyEnter: 'queue' }
  for (const listener of formListeners) listener()
  assert.equal(runtime.getSnapshot(), 'queue')
  assert.equal(notifications, 2)

  formValue = { busyEnter: 'steer' }
  for (const listener of formListeners) listener()
  assert.equal(runtime.getSnapshot(), 'steer')
  assert.equal(notifications, 3)

  runtime.detach(form)
  assert.equal(formListeners.size, 0)
  assert.equal(runtime.getSnapshot(), 'queue')
  assert.equal(notifications, 4)
  unsub()
})

test('groupConversationTurns keeps steered user messages inside their owning turn and sets hasInterleavedInput', () => {
  const conv = baseConversation({
    status: 'idle',
    entries: [
      { id: 'u1', at: 1_000, kind: 'user', text: 'Build feature', endedAt: 12_000, turnUsage: { used: 600 } },
      { id: 't1', at: 2_000, kind: 'tool', toolCallId: 'tc1', title: 'Read src/a.ts', toolKind: 'read', status: 'completed' },
      { id: 'a1', at: 3_000, kind: 'assistant', text: 'Starting refactor…', streaming: false },
      { id: 'u-steer', at: 5_000, kind: 'user', text: 'Keep API backward compatible', steered: true },
      { id: 't2', at: 6_000, kind: 'tool', toolCallId: 'tc2', title: 'Edit src/a.ts', toolKind: 'edit', status: 'completed' },
      { id: 'a2', at: 11_000, kind: 'assistant', text: 'Done with compatibility preserved.', streaming: false },
    ],
  })

  const grouped = groupConversationTurns(conv)
  assert.equal(grouped.preface.length, 0)
  assert.equal(grouped.turns.length, 1)

  const turn = grouped.turns[0]!
  assert.equal(turn.user.id, 'u1')
  assert.equal(turn.hasInterleavedInput, true)
  assert.equal(turn.elapsedMs, 11_000)
  assert.deepEqual(turn.usage, { used: 600 })
  // Segments: [group(t1), entry(a1), entry(u-steer), group(t2)]
  assert.equal(turn.processSegments.length, 4)
  assert.equal(turn.processSegments[0]?.kind, 'process-group')
  assert.equal(turn.processSegments[1]?.kind, 'entry')
  assert.equal(turn.processSegments[2]?.kind, 'entry')
  if (turn.processSegments[2]?.kind === 'entry') {
    assert.equal(turn.processSegments[2].entry.kind, 'user')
    assert.equal(turn.processSegments[2].entry.id, 'u-steer')
  }
  assert.equal(turn.processSegments[3]?.kind, 'process-group')
  assert.equal(turn.closingAssistants.length, 1)
  assert.equal(turn.closingText, 'Done with compatibility preserved.')
})
