import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyToolView,
  parseReadLines,
  presentToolRow,
  thoughtPreview,
  workspaceLabel,
} from '../src/client/session-tool-view.ts'
import type { ConversationT } from '../src/client/locale.ts'
import type { AcpToolEntry } from '../src/lib/session-protocol.ts'

const tConv = ((key: string) => {
  const dict: Record<string, string> = {
    'tool.title.read': 'Read',
    'tool.title.write': 'Write',
    'tool.title.edit': 'Edit',
    'tool.title.bash': 'Bash',
    'tool.title.search': 'Search',
    'tool.title.webFetch': 'Fetch',
    'tool.title.generic': 'Tool call',
  }
  return dict[key] ?? key
}) as ConversationT

test('thoughtPreview strips markdown prefixes, bold markers, and tracks streaming paragraphs', () => {
  assert.equal(thoughtPreview('\n\n  ## **Inspect** `session-page`   first  \nsecond line'), 'Inspect session-page first')
  assert.equal(thoughtPreview('> - checking file tree'), 'checking file tree')
  assert.equal(thoughtPreview('   \n  \n  '), undefined)

  // Streaming picks latest completed paragraph first line, while settled keeps the very first line.
  const multi = 'First paragraph line\nmore first\n\n## Second heading\nmore second\n\nincomplete tail'
  assert.equal(thoughtPreview(multi, true), 'Second heading')
  assert.equal(thoughtPreview(multi, false), 'First paragraph line')
  assert.equal(thoughtPreview('Only streaming line without newline', true), 'Only streaming line without newline')
})

test('workspaceLabel extracts final segment while preserving roots', () => {
  assert.equal(workspaceLabel('/Users/alice/work/repo/'), 'repo')
  assert.equal(workspaceLabel('C:\\Users\\alice\\repo\\'), 'repo')
  assert.equal(workspaceLabel('/'), '/')
  assert.equal(workspaceLabel('C:\\'), 'C:\\')
})

test('parseReadLines preserves strictly increasing numbered prefixes and falls back for unnumbered text', () => {
  const numbered = parseReadLines('  10→const a = 1\n  11→const b = 2\n')
  assert.deepEqual(numbered.lines, [
    { number: 10, text: 'const a = 1' },
    { number: 11, text: 'const b = 2' },
  ])
  assert.equal(numbered.totalLines, 11)

  const raw = parseReadLines('alpha\nbeta\n', 5)
  assert.deepEqual(raw.lines, [
    { number: 5, text: 'alpha' },
    { number: 6, text: 'beta' },
  ])
  assert.equal(raw.totalLines, 6)

  const nonMonotonic = parseReadLines('2: foo\n1: bar\n')
  assert.deepEqual(nonMonotonic.lines, [
    { number: 1, text: '2: foo' },
    { number: 2, text: '1: bar' },
  ])

  assert.deepEqual(parseReadLines(''), { lines: [], totalLines: 0 })
})

test('classifyToolView routes file reads to ReadBlock without duplicating detail into fallbackCode', () => {
  const readEntry: AcpToolEntry = {
    id: 'r1',
    at: 1,
    kind: 'tool',
    toolCallId: 'tc-read',
    title: 'Read file',
    toolKind: 'read',
    status: 'completed',
    locations: [{ path: 'src/index.ts', line: 10 }],
    rawInput: { path: 'src/index.ts', offset: 10 },
    detail: '10\timport { x } from "./x.js"\n11\texport const y = x\n',
  }
  const readClassified = classifyToolView(readEntry)
  assert.ok(readClassified.readView)
  assert.equal(readClassified.readView.label, 'src/index.ts')
  assert.equal(readClassified.fallbackCode, undefined)

  const searchEntry: AcpToolEntry = {
    id: 's1',
    at: 2,
    kind: 'tool',
    toolCallId: 'tc-search',
    title: 'Find matches',
    toolKind: 'search',
    status: 'completed',
    detail: 'src/a.ts:1:match\n',
  }
  const searchClassified = classifyToolView(searchEntry)
  assert.equal(searchClassified.readView, undefined)
  assert.equal(searchClassified.fallbackCode, 'src/a.ts:1:match\n')

  const emptyReadEntry: AcpToolEntry = {
    ...readEntry,
    detail: '   \n',
  }
  const emptyReadClassified = classifyToolView(emptyReadEntry)
  assert.equal(emptyReadClassified.readView, undefined)
  assert.equal(emptyReadClassified.fallbackCode, undefined)
})

test('presentToolRow splits native verb titles and deduplicated summaries across ACP tool kinds', () => {
  assert.deepEqual(presentToolRow({
    id: 't1', at: 1, kind: 'tool', toolCallId: 'c1',
    title: 'Read src/app.ts', toolKind: 'read', status: 'completed',
    locations: [{ path: 'src/app.ts', line: 10 }],
  }, tConv), { title: 'Read', summary: 'src/app.ts:10', activity: 'read' })

  assert.deepEqual(presentToolRow({
    id: 't2', at: 2, kind: 'tool', toolCallId: 'c2',
    title: 'Read', toolKind: 'read', status: 'completed',
  }, tConv), { title: 'Read', summary: undefined, activity: 'read' })

  assert.deepEqual(presentToolRow({
    id: 't3', at: 3, kind: 'tool', toolCallId: 'c3',
    title: 'Run tests', toolKind: 'execute', status: 'completed',
    command: 'npm run   test',
  }, tConv), { title: 'Bash', summary: 'npm run test', activity: 'commands' })

  assert.deepEqual(presentToolRow({
    id: 't4', at: 4, kind: 'tool', toolCallId: 'c4',
    title: 'Apply edit', toolKind: 'edit', status: 'completed',
    diffs: [
      { path: 'src/a.ts', oldText: 'a', newText: 'b' },
      { path: 'src/a.ts', oldText: 'c', newText: 'd' },
      { path: 'src/b.ts', oldText: 'x', newText: 'y' },
    ],
  }, tConv), { title: 'Edit', summary: 'src/a.ts, src/b.ts', activity: 'edit' })

  assert.deepEqual(presentToolRow({
    id: 't5', at: 5, kind: 'tool', toolCallId: 'c5',
    title: 'Grep', toolKind: 'search', status: 'completed',
    rawInput: { pattern: 'TODO' },
  }, tConv), { title: 'Search', summary: 'TODO', activity: 'search' })

  assert.deepEqual(presentToolRow({
    id: 't6', at: 6, kind: 'tool', toolCallId: 'c6',
    title: 'Fetch docs', toolKind: 'fetch', status: 'completed',
    rawInput: { url: 'https://example.invalid/docs' },
  }, tConv), { title: 'Fetch', summary: 'https://example.invalid/docs', activity: 'webFetch' })

  assert.deepEqual(presentToolRow({
    id: 't7', at: 7, kind: 'tool', toolCallId: 'c7',
    title: 'Inspect cache', toolKind: 'other', status: 'in_progress',
    locations: [{ path: 'src/cache.json' }],
  }, tConv), { title: 'Inspect cache', summary: 'src/cache.json', activity: 'tools' })
})
