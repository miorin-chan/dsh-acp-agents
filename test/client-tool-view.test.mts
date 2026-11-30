import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyToolView,
  parseReadLines,
  thoughtPreview,
  workspaceLabel,
} from '../src/client/session-tool-view.ts'
import type { AcpToolEntry } from '../src/lib/session-protocol.ts'

test('thoughtPreview strips markdown prefixes and skips blank lines', () => {
  assert.equal(thoughtPreview('\n\n  ## **Inspect** `session-page`   first  \nsecond line'), '**Inspect** session-page first')
  assert.equal(thoughtPreview('> - checking file tree'), 'checking file tree')
  assert.equal(thoughtPreview('   \n  \n  '), undefined)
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
