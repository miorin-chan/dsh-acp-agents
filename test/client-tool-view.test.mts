import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyToolView,
  parseReadLines,
  parseSearchResult,
  parseWebTool,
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

test('parseSearchResult parses grouped grep matches, flat glob paths, and rejects plain prose', () => {
  const matches = parseSearchResult([
    'src/a.ts:10:const x = 1',
    'src/b.ts:4:const y = 2',
    'src/a.ts:22:return x',
  ].join('\n'))
  assert.deepEqual(matches, {
    kind: 'matches',
    total: 3,
    files: [
      { path: 'src/a.ts', matches: [{ lineNumber: 10, line: 'const x = 1' }, { lineNumber: 22, line: 'return x' }] },
      { path: 'src/b.ts', matches: [{ lineNumber: 4, line: 'const y = 2' }] },
    ],
  })

  const paths = parseSearchResult('src/index.ts\nsrc/lib/acp.ts\npackage.json\n')
  assert.deepEqual(paths, {
    kind: 'paths',
    total: 3,
    paths: ['src/index.ts', 'src/lib/acp.ts', 'package.json'],
  })

  assert.equal(parseSearchResult('The search completed successfully.\nFound note: 1:2 something failed.'), undefined)
  assert.equal(parseSearchResult('https://example.com/foo.ts'), undefined)
  assert.equal(parseSearchResult('{"a": 1, "b": "src/a.ts:1:x"}'), undefined)
})

test('parseWebTool requires concrete status/source evidence and rejects prose or missing status', () => {
  const baseTool: AcpToolEntry = {
    id: 't1',
    at: 1,
    kind: 'tool',
    toolCallId: 'tc1',
    title: 'Fetch docs',
    toolKind: 'fetch',
    status: 'completed',
    rawInput: { url: 'https://example.com/docs' },
  }

  assert.equal(parseWebTool(baseTool), undefined)

  const fetchWithHeader = parseWebTool({
    ...baseTool,
    detail: 'HTTP/1.1 200 OK\n\nBody text',
  })
  assert.deepEqual(fetchWithHeader, {
    kind: 'fetch',
    url: 'https://example.com/docs',
    statusCode: 200,
    truncated: false,
  })

  const fetchWithInputStatus = parseWebTool({
    ...baseTool,
    rawInput: { url: 'ftp://example.com/file', statusCode: 200 },
  })
  assert.equal(fetchWithInputStatus, undefined)

  const searchSources = parseWebTool({
    id: 't2',
    at: 2,
    kind: 'tool',
    toolCallId: 'tc2',
    title: 'Web search',
    toolKind: 'search',
    status: 'completed',
    detail: 'Summary of results:\n- [Docs](https://example.com/docs) - Reference guide\n- [Local](file:///etc/passwd)',
  })
  assert.deepEqual(searchSources, {
    kind: 'search',
    answer: 'Summary of results:\n- [Local](file:///etc/passwd)',
    sources: [{ url: 'https://example.com/docs', title: 'Docs', snippet: 'Reference guide' }],
    truncated: false,
  })
})

test('classifyToolView routes read/search/web without duplicating detail into fallbackCode', () => {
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
  assert.equal(searchClassified.searchView?.kind, 'matches')
  assert.equal(searchClassified.fallbackCode, undefined)

  const fallbackEntry: AcpToolEntry = {
    id: 'o1',
    at: 3,
    kind: 'tool',
    toolCallId: 'tc-other',
    title: 'Custom tool',
    toolKind: 'other',
    status: 'completed',
    detail: 'plain log output',
  }
  const fallbackClassified = classifyToolView(fallbackEntry)
  assert.equal(fallbackClassified.readView, undefined)
  assert.equal(fallbackClassified.fallbackCode, 'plain log output')
})
