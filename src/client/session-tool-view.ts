/**
 * Pure presentation helpers for native ACP transcript cards, Hero workspace
 * labels, and structured tool output classification.
 *
 * Kept free of React and DOM globals so both client components and Node unit
 * tests can exercise parsing and classification rules directly.
 *
 * @module @miorin/dsh-acp-agents/client/session-tool-view
 */

import type {
  ReadBlockLine,
  SearchFileGroup,
  WebSourceView,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { AcpToolEntry } from '../lib/session-protocol.js'

export interface ParsedReadView {
  readonly label: string | undefined
  readonly lines: readonly ReadBlockLine[]
  readonly totalLines: number
}

export type ParsedSearchView =
  | { readonly kind: 'matches'; readonly files: SearchFileGroup[]; readonly total: number }
  | { readonly kind: 'paths'; readonly paths: string[]; readonly total: number }

export type ParsedWebView =
  | { readonly kind: 'fetch'; readonly url: string; readonly statusCode: number; readonly truncated: boolean }
  | { readonly kind: 'search'; readonly answer?: string; readonly sources: WebSourceView[]; readonly truncated: boolean }

export interface ClassifiedToolView {
  readonly hasDiffs: boolean
  readonly isTerminal: boolean
  readonly readView: ParsedReadView | undefined
  readonly searchView: ParsedSearchView | undefined
  readonly webView: ParsedWebView | undefined
  readonly fallbackCode: string | undefined
  readonly showRawInput: boolean
}

const NUMBERED_LINE_RE = /^\s*(\d+)(?:\t|\s*[|:→]\s?)(.*)$/
const GREP_MATCH_RE = /^([^\s:][^:\n]*):([1-9]\d*):(.*)$/
const HTTP_STATUS_HEADER_RE = /^(?:HTTP(?:\/[\d.]+)?\s+|(?:status|statusCode)\s*:\s*)([1-5]\d{2})\b/im
const MARKDOWN_LINK_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s*\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)(?:\s*[-—–:]\s*(.+))?$/
const STANDALONE_MARKDOWN_LINK_RE = /^\s*\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)(?:\s*[-—–:]\s*(.+))?$/

/**
 * Extract a concise single-line preview from streaming or collapsed reasoning text.
 * Strips simple leading Markdown prefix punctuation and collapses whitespace.
 */
export function thoughtPreview(text: string): string | undefined {
  for (const rawLine of text.split(/\r?\n/)) {
    const stripped = rawLine
      .trim()
      .replace(/^(?:\s*(?:>+|#{1,6}|[-*+]|\d+[.)])\s+)+/, '')
      .replace(/`+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (stripped !== '') return stripped
  }
  return undefined
}

/**
 * Short display label for the Hero WorkspaceChip (final directory segment,
 * falling back to the raw path for filesystem roots).
 */
export function workspaceLabel(cwd: string): string {
  let clean = cwd.trim()
  while (clean.length > 1 && (clean.endsWith('/') || clean.endsWith('\\'))) {
    if (clean.length === 3 && /^[A-Za-z]:\\$/.test(clean)) break
    clean = clean.slice(0, -1)
  }
  if (/^[A-Za-z]:[\\/]?$/.test(clean)) return clean
  const parts = clean.split(/[/\\]/).filter(part => part !== '')
  const last = parts[parts.length - 1]
  return last !== undefined && last !== '' ? last : clean
}

/**
 * Parse file read output into 1-based line records for `ReadBlock`.
 * Preserves explicit line-number prefixes when all non-empty lines share a
 * strictly increasing 1-based prefix; otherwise numbers sequentially from
 * `startLine`.
 */
export function parseReadLines(text: string, startLine = 1): {
  readonly lines: readonly ReadBlockLine[]
  readonly totalLines: number
} {
  const normalized = text.replace(/\r\n/g, '\n')
  const withoutTrailingNewline = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  if (withoutTrailingNewline === '') {
    return { lines: [], totalLines: 0 }
  }

  const rawLines = withoutTrailingNewline.split('\n')
  const matchedPrefixes: ({ readonly number: number; readonly text: string } | null)[] = []
  let prevNumber = 0
  let nonEmptyCount = 0
  let allNonEmptyMatched = true

  for (const raw of rawLines) {
    if (raw === '') {
      matchedPrefixes.push(null)
      continue
    }
    nonEmptyCount += 1
    const match = NUMBERED_LINE_RE.exec(raw)
    if (match === null) {
      allNonEmptyMatched = false
      break
    }
    const lineNum = Number(match[1])
    if (!Number.isInteger(lineNum) || lineNum < 1 || lineNum <= prevNumber) {
      allNonEmptyMatched = false
      break
    }
    prevNumber = lineNum
    matchedPrefixes.push({ number: lineNum, text: match[2]! })
  }

  if (allNonEmptyMatched && nonEmptyCount > 0) {
    const lines: ReadBlockLine[] = []
    let cursor = matchedPrefixes.find((item): item is NonNullable<typeof item> => item !== null)?.number ?? startLine
    for (const entry of matchedPrefixes) {
      if (entry !== null) {
        lines.push({ number: entry.number, text: entry.text })
        cursor = entry.number + 1
      } else {
        lines.push({ number: cursor, text: '' })
        cursor += 1
      }
    }
    const lastNumber = lines[lines.length - 1]?.number ?? 0
    return {
      lines,
      totalLines: Math.max(lines.length, lastNumber),
    }
  }

  const base = Number.isInteger(startLine) && startLine >= 1 ? startLine : 1
  const lines = rawLines.map((line, index) => ({
    number: base + index,
    text: line,
  }))
  const lastNumber = lines[lines.length - 1]?.number ?? 0
  return {
    lines,
    totalLines: Math.max(lines.length, lastNumber),
  }
}

function isPathLikeLine(line: string): boolean {
  if (line === '' || line.includes('\t') || /[?!]$/.test(line)) return false
  if (/^https?:\/\//i.test(line)) return false
  const hasSep = line.includes('/') || line.includes('\\')
  const hasExt = /\.[a-zA-Z0-9]{1,8}$/.test(line)
  if (hasSep) {
    if (!/\s/.test(line)) return !/[,;?!:]$/.test(line)
    return (line.startsWith('/') || hasExt) && !/[.,;?!:]$/.test(line)
  }
  return hasExt && !/\s/.test(line)
}

/**
 * Parse search/grep/glob output into `SearchBlock` props when clearly structured;
 * returns `undefined` for ordinary prose so the caller falls back cleanly.
 */
export function parseSearchResult(text: string): ParsedSearchView | undefined {
  const nonEmpty = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => line.trim() !== '')
  if (nonEmpty.length === 0) return undefined

  const filesByPath = new Map<string, { lineNumber: number; line: string }[]>()
  let matchCount = 0

  for (const raw of nonEmpty) {
    const match = GREP_MATCH_RE.exec(raw)
    if (match === null) continue
    const filePath = match[1]!
    if (filePath.startsWith('{') || filePath.startsWith('[') || filePath.startsWith('"')) continue
    const lineNumber = Number(match[2])
    if (!Number.isInteger(lineNumber) || lineNumber < 1) continue
    matchCount += 1
    let bucket = filesByPath.get(filePath)
    if (bucket === undefined) {
      bucket = []
      filesByPath.set(filePath, bucket)
    }
    bucket.push({ lineNumber, line: match[3]! })
  }

  if (matchCount > 0 && matchCount / nonEmpty.length >= 0.8) {
    const files: SearchFileGroup[] = [...filesByPath.entries()].map(([path, matches]) => ({
      path,
      matches,
    }))
    return { kind: 'matches', files, total: matchCount }
  }

  const trimmedLines = nonEmpty.map(line => line.trim())
  if (trimmedLines.every(isPathLikeLine)) {
    return { kind: 'paths', paths: trimmedLines, total: trimmedLines.length }
  }

  return undefined
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const parsed = new URL(value.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function extractStatusCode(rawInput: unknown, detail: string | undefined): number | undefined {
  const record = recordOf(rawInput)
  if (record !== undefined) {
    for (const key of ['statusCode', 'status']) {
      const candidate = record[key]
      if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
        return candidate
      }
    }
  }
  if (detail !== undefined) {
    const headerMatch = HTTP_STATUS_HEADER_RE.exec(detail)
    if (headerMatch !== null) {
      const parsed = Number(headerMatch[1])
      if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 599) return parsed
    }
  }
  return undefined
}

function parseMarkdownSources(detail: string): {
  readonly sources: WebSourceView[]
  readonly answer: string | undefined
} | undefined {
  const lines = detail.replace(/\r\n/g, '\n').split('\n')
  const sources: WebSourceView[] = []
  const answerLines: string[] = []
  const seenUrls = new Set<string>()
  const allowStandalone = lines.filter(line => line.trim() !== '').every(line =>
    STANDALONE_MARKDOWN_LINK_RE.test(line) || MARKDOWN_LINK_ITEM_RE.test(line),
  )

  for (const line of lines) {
    const listMatch = MARKDOWN_LINK_ITEM_RE.exec(line)
    const linkMatch = listMatch ?? (allowStandalone ? STANDALONE_MARKDOWN_LINK_RE.exec(line) : null)
    if (linkMatch !== null && isHttpUrl(linkMatch[2])) {
      const url = linkMatch[2].trim()
      if (!seenUrls.has(url)) {
        seenUrls.add(url)
        const title = linkMatch[1]!.trim()
        const snippet = linkMatch[3]?.trim()
        sources.push({
          url,
          ...title !== '' ? { title } : {},
          ...snippet !== undefined && snippet !== '' ? { snippet } : {},
        })
      }
    } else {
      answerLines.push(line)
    }
  }

  if (sources.length === 0) return undefined
  const answer = answerLines.join('\n').trim()
  return {
    sources,
    answer: answer !== '' ? answer : undefined,
  }
}

/**
 * Parse a `fetch` or web-search tool payload into `WebBlock` props strictly when
 * concrete evidence (`http(s)` URL + real status code, or structured link list)
 * is present. Never invents status codes.
 */
export function parseWebTool(entry: AcpToolEntry): ParsedWebView | undefined {
  if (entry.toolKind !== 'fetch' && entry.toolKind !== 'search') return undefined
  const inputRecord = recordOf(entry.rawInput)

  if (entry.toolKind === 'fetch') {
    const rawUrl = inputRecord?.url ?? inputRecord?.uri
    const statusCode = extractStatusCode(entry.rawInput, entry.detail)
    if (isHttpUrl(rawUrl) && statusCode !== undefined) {
      return {
        kind: 'fetch',
        url: rawUrl.trim(),
        statusCode,
        truncated: false,
      }
    }
  }

  if (entry.detail !== undefined && entry.detail.trim() !== '') {
    const parsedSearch = parseMarkdownSources(entry.detail)
    if (parsedSearch !== undefined) {
      return {
        kind: 'search',
        ...parsedSearch.answer !== undefined ? { answer: parsedSearch.answer } : {},
        sources: parsedSearch.sources,
        truncated: false,
      }
    }
  }

  return undefined
}

function readLabelFromEntry(entry: AcpToolEntry): string | undefined {
  const locPath = entry.locations?.[0]?.path
  if (locPath !== undefined && locPath !== '') return locPath
  const inputRecord = recordOf(entry.rawInput)
  for (const key of ['path', 'filePath', 'file_path', 'targetFile']) {
    const value = inputRecord?.[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return entry.title.trim() !== '' ? entry.title : undefined
}

function readStartLineFromEntry(entry: AcpToolEntry): number {
  const locLine = entry.locations?.[0]?.line
  if (locLine !== undefined && Number.isInteger(locLine) && locLine >= 1) return locLine
  const inputRecord = recordOf(entry.rawInput)
  for (const key of ['offset', 'startLine', 'start_line', 'line']) {
    const value = inputRecord?.[key]
    if (typeof value === 'number' && Number.isInteger(value) && value >= 1) return value
  }
  return 1
}

/**
 * Decide which native primitive cards render an ACP tool call's body so detail
 * text is never duplicated across specialized cards and fallback code view.
 */
export function classifyToolView(entry: AcpToolEntry): ClassifiedToolView {
  const hasDiffs = entry.diffs !== undefined && entry.diffs.length > 0
  const isTerminal = entry.command !== undefined || entry.toolKind === 'execute'
  const hasRawInput = recordOf(entry.rawInput) !== undefined
  const detailText = entry.detail !== undefined && entry.detail.trim() !== '' ? entry.detail : undefined

  if (entry.toolKind === 'read' && !hasDiffs && !isTerminal && detailText !== undefined) {
    const parsed = parseReadLines(detailText, readStartLineFromEntry(entry))
    if (parsed.lines.length > 0) {
      return {
        hasDiffs,
        isTerminal,
        readView: {
          label: readLabelFromEntry(entry),
          lines: parsed.lines,
          totalLines: parsed.totalLines,
        },
        searchView: undefined,
        webView: undefined,
        fallbackCode: undefined,
        showRawInput: hasRawInput,
      }
    }
  }

  if (entry.toolKind === 'search' && !hasDiffs && !isTerminal && detailText !== undefined) {
    const searchView = parseSearchResult(detailText)
    if (searchView !== undefined) {
      return {
        hasDiffs,
        isTerminal,
        readView: undefined,
        searchView,
        webView: undefined,
        fallbackCode: undefined,
        showRawInput: hasRawInput,
      }
    }
  }

  const webView = !hasDiffs && !isTerminal ? parseWebTool(entry) : undefined
  if (webView !== undefined) {
    const keepDetailForFetch = webView.kind === 'fetch' ? detailText : undefined
    return {
      hasDiffs,
      isTerminal,
      readView: undefined,
      searchView: undefined,
      webView,
      fallbackCode: keepDetailForFetch,
      showRawInput: hasRawInput,
    }
  }

  return {
    hasDiffs,
    isTerminal,
    readView: undefined,
    searchView: undefined,
    webView: undefined,
    fallbackCode: detailText,
    showRawInput: hasRawInput && !isTerminal && !hasDiffs,
  }
}
