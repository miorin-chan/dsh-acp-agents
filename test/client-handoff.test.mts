import assert from 'node:assert/strict'
import test from 'node:test'
import { branchPoints, buildHandoff, handoffLimits, type HandoffLevel } from '../src/lib/session-handoff.ts'
import type { AcpEntry } from '../src/lib/session-protocol.ts'
import type { SessionT } from '../src/client/locale.ts'
import zh from '../locale/zh.json' with { type: 'json' }

const levels = Object.keys(handoffLimits) as HandoffLevel[]
function translator(dict: typeof zh.session): SessionT {
  return (key, params) => dict[key].replace(/\{(\w+)\}/g, (_, name) => String(params?.[name]))
}
const t = translator(zh.session)
const user = { kind: 'user', id: 'u', at: 1, text: 'Request', endedAt: 2, stopReason: 'end_turn' } as const
const assistant = { kind: 'assistant', id: 'a', at: 1, text: 'Reply', streaming: false } as const
const tool = { kind: 'tool', id: 't', at: 1, toolCallId: 't', title: 'PRIVATE', toolKind: 'execute',
  status: 'completed', exitCode: 0, command: 'PRIVATE', rawInput: { token: 'PRIVATE' }, detail: 'PRIVATE',
  output: 'PRIVATE'.repeat(5000), locations: [{ path: 'test.ts', line: 8 }] } as const

test('handoff keeps the last contiguous reply, latest plan and per-turn tool evidence separate', () => {
  const entries: AcpEntry[] = [user,
    { kind: 'plan', id: 'old', at: 1, entries: [{ status: 'pending', content: 'Stale' }] },
    { kind: 'thought', id: 'hidden', at: 1, text: 'PRIVATE', streaming: false },
    { ...assistant, id: 'progress', text: 'Still working' }, tool, { ...tool, id: 't2', toolCallId: 't2' },
    { ...tool, id: 't3', toolCallId: 't3', exitCode: 7 },
    { ...assistant, id: 'a1', text: 'First reply' }, { ...assistant, text: 'Second reply' },
    { kind: 'plan', id: 'last', at: 2, entries: [{ status: 'completed', content: 'Done' }] },
    { kind: 'notice', id: 'n', at: 3, code: 'restarted_resumed', message: 'PRIVATE' },
  ]
  const view = { status: 'idle' as const, entries }
  const before = structuredClone(view)
  for (const level of levels) {
    const { text } = buildHandoff(view, level, t)
    assert.doesNotMatch(text, /PRIVATE|Done|Stale|无可确认/)
    assert.match(text, /助手答复  First reply\n助手答复  Second reply/)
    assert.match(text, /completed · 退出码 7/)
    if (level === 'brief') assert.doesNotMatch(text, /test.ts|退出码 0/)
    if (level === 'summary') assert.match(text, /工具 ×2 execute · completed · 退出码 0  位置 test.ts:8\n工具 ×1 execute · completed · 退出码 7/)
    if (level === 'detailed') assert.match(text, /助手片段  Still working.*退出码 0.*退出码 0.*退出码 7.*First reply/s)
    else assert.doesNotMatch(text, /Still working/)
  }
  assert.deepEqual(view, before)
})

test('structured preview only exposes the selected excerpts and counts represented calls, not groups', () => {
  const entries: AcpEntry[] = [user, tool, { kind: 'notice', code: 'restarted_new', at: 2, id: 'reset', message: '' },
    { ...user, text: 'Line 1\n#9 · fake header', endedAt: undefined, stopReason: undefined },
    { ...user, steered: true, text: 'Keep API' }, { ...tool, status: 'failed' }, { ...tool, status: 'failed' },
    { kind: 'wake', source: 'ci', summary: 'Retry', trigger: 'PRIVATE', id: 'ci', at: 8, endedAt: 10, stopReason: 'cancelled' },
    tool, { kind: 'thought', text: 'PRIVATE', at: 9, id: 'hidden', streaming: false },
  ]
  const view = { status: 'idle' as const, entries }
  const summary = buildHandoff(view, 'summary', t)
  assert.equal(summary.tools, 3)
  assert.equal(summary.problems, 2)
  assert.equal(summary.turns.length, 2)
  assert.match(summary.turns[0]!.heading, /未知/)
  assert.equal(summary.turns[0]!.endedAt, undefined)
  assert.deepEqual(summary.turns[0]!.rows.map(item => item.role), ['user', 'steer', 'problem'])
  assert.equal(summary.turns[1]!.rows[0]!.role, 'wake')
  assert.equal(summary.turns[1]!.endedAt, 10)
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE|Request/)
  const brief = buildHandoff(view, 'brief', t)
  assert.equal(brief.tools, 2)
  assert.doesNotMatch(JSON.stringify(brief), /test.ts/)
})

test('a branch selects only a settled prefix of the latest context and budgets it independently', () => {
  const prefix: AcpEntry[] = [
    { ...user, id: 'old', text: 'PREVIOUS' }, { kind: 'notice', code: 'restarted_new', id: 'reset', at: 1, message: '' },
    user, { ...user, steered: true, id: 'steer', text: 'Correction' }, tool, assistant,
    { kind: 'wake', source: 'ci', summary: 'Recheck', trigger: 'PRIVATE', id: 'wake', at: 3, endedAt: 8, stopReason: 'cancelled' },
    { kind: 'plan', id: 'plan', at: 4, entries: [{ status: 'pending', content: 'Open item' }] },
  ]
  const view = { status: 'running' as const, entries: [...prefix,
    { ...user, id: 'live', text: 'LATER'.repeat(20_000), endedAt: undefined, stopReason: undefined },
    { ...tool, id: 'later-tool', status: 'failed' as const, exitCode: 11 },
    { ...assistant, id: 'stream', streaming: true, text: 'LATER' },
  ] }
  assert.deepEqual(branchPoints(view), [{ id: 'u', ordinal: 1 }, { id: 'wake', ordinal: 2 }])
  for (const level of levels) {
    const branch = buildHandoff(view, level, t, 'wake')
    assert.deepEqual(branch, buildHandoff({ entries: prefix, status: 'idle' }, level, t))
    assert.match(branch.text, /Correction.*Reply.*Recheck.*Open item/s)
    assert.doesNotMatch(JSON.stringify(branch), /PRIVATE|PREVIOUS|LATER/)
    assert.deepEqual(buildHandoff(view, level, t, 'u').turns.map(turn => turn.anchorId), ['u'])
    for (const invalid of ['old', 'reset', 'steer', 'a', 't', 'live', 'stream', 'missing']) {
      assert.equal(buildHandoff(view, level, t, invalid).text, '')
    }
    for (const invalid of [
      [...prefix, { ...user }],
      [user, { ...assistant, streaming: true }],
      [user, { kind: 'permission', requestId: 'req', id: 'p', at: 1, status: 'pending', title: 'Review', options: [] }],
    ] as AcpEntry[][]) {
      assert.equal(buildHandoff({ entries: invalid, status: 'idle' }, level, t, 'u').text, '')
    }
  }
})

test('handoff never promotes incomplete, unknown, quiet or still-running messages to final answers', () => {
  for (const change of [{ stopReason: undefined }, { stopReason: 'quiet' }, { stopReason: 'cancelled' },
    { stopReason: 'max_tokens' }, { endedAt: undefined }]) {
    const view = { status: 'idle' as const, entries: [{ ...user, ...change }, assistant] }
    const { text } = buildHandoff(view, 'detailed', t)
    assert.match(text, /无可确认的最终答复.*助手片段  Reply/s)
    assert.doesNotMatch(buildHandoff(view, 'summary', t).text, /Reply/)
  }
  for (const change of [{ truncated: true }, { streaming: true }, { text: '  ' }]) {
    const entries = [user, assistant, { ...assistant, ...change, id: 'partial' }]
    assert.doesNotMatch(buildHandoff({ status: 'idle', entries }, 'detailed', t).text, /助手答复/)
  }
  assert.match(buildHandoff({ status: 'running', entries: [{ ...user, endedAt: undefined }, assistant] }, 'brief', t).text,
    /进行中 · 无可确认的最终答复/)
  const reset = { kind: 'notice', code: 'restarted_new', id: 'reset', at: 3, message: '' } as const
  for (const entries of [[], [user, assistant, reset], [user, reset, user, reset, assistant]]) {
    assert.equal(buildHandoff({ status: 'idle', entries }, 'summary', t).text, '')
  }
})

test('handoff spends spare space on excerpts and counts Unicode code points including line breaks', () => {
  const request = '🧭'.repeat(1200)
  for (const level of levels) {
    const result = buildHandoff({ status: 'idle', entries: [{ ...user, text: request }, assistant] }, level, t)
    assert.ok(result.text.includes(request))
    assert.match(result.text, /省略轮次 0，省略条目 0，缩短文本 0/)
    assert.equal(Array.from(result.text).length, result.count)
    const long = buildHandoff({ status: 'idle', entries: [{ ...user, text: 'Start' + '🧭\r\n'.repeat(50_000) + 'Keep API' }, assistant] }, level, t)
    assert.match(long.text, /缩短文本 1.*Start.* … .*Keep API.*Reply/s)
    assert.ok(long.count <= long.limit && long.count >= long.limit - 10)
    assert.ok(long.text.isWellFormed())
  }
})

test('handoff preserves distant constraints, recent failures and the next step under pressure in all locales', async () => {
  const entries: AcpEntry[] = []
  for (let i = 0; i < 100; i++) {
    entries.push({ ...user, id: `u${i}`, text: `Goal ${i} — ${'📂'.repeat(500)}` })
    if (i === 4) entries.push({ kind: 'user', id: 'steer', at: 1, text: 'Keep API', steered: true })
    if (i === 7) entries.push({ kind: 'plan', at: 1, id: 'next', entries: [{ status: 'pending', content: 'Check timezone' }] })
    if (i === 12) entries.push({ ...tool, toolKind: 'edit', diffs: [{ path: 'parser.ts', oldText: null, newText: 'PRIVATE' }] })
    entries.push({ ...assistant, id: `a${i}`, text: `Reply ${i} — ${'🧭'.repeat(2000)}` })
  }
  entries.push({ kind: 'wake', id: 'ci', at: 3, source: 'ci', summary: 'Retest', trigger: 'PRIVATE', stopReason: 'cancelled', endedAt: 4 },
    { ...tool, status: 'failed', exitCode: 17 })
  for (const lang of ['zh', 'en', 'de', 'es', 'fr', 'ja', 'pt', 'ru']) {
    const dict = (await import(`../locale/${lang}.json`, { with: { type: 'json' } })).default.session
    for (const level of levels) {
      const result = buildHandoff({ status: 'idle', entries }, level, translator(dict))
      assert.ok(result.text.isWellFormed())
      assert.equal(result.count, Array.from(result.text).length)
      assert.ok(result.count <= handoffLimits[level])
      assert.match(result.text, /Goal 0 —.*Keep API.*Check timezone.*Goal 99 —.*Reply 99 —.*cancelled.*\[ci\] Retest.*failed.*17/s)
      if (level !== 'brief') assert.match(result.text, /parser.ts/)
      assert.doesNotMatch(result.text, /PRIVATE|Goal 50 —|undefined|\{\w+\}/)
      assert.doesNotMatch(JSON.stringify(result.turns), /PRIVATE|Goal 50 —/)
      assert.equal(result.turns.length, result.text.match(/^#\d+ · /gm)?.length)
      for (const turn of result.turns) {
        assert.ok(result.text.includes(turn.heading))
        for (const row of turn.rows) assert.ok(result.text.includes(row.label) && result.text.includes(row.text))
      }
      if (lang === 'zh') assert.match(result.text, /省略轮次 [1-9]\d*，省略条目 [1-9]\d*，缩短文本 [1-9]/)
    }
  }
})
