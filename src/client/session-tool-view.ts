/**
 * Pure presentation helpers for native ACP transcript cards, Hero workspace
 * labels, and structured file-read extraction.
 *
 * Kept free of React and DOM globals so both client components and Node unit
 * tests can exercise parsing rules directly.
 *
 * @module @miorin/dsh-acp-agents/client/session-tool-view
 */

import type { ReadBlockLine } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AcpToolEntry } from '../lib/session-protocol.js'

export interface ParsedReadView {
  readonly label: string | undefined
  readonly lines: readonly ReadBlockLine[]
  readonly totalLines: number
}

export interface ClassifiedToolView {
  readonly hasDiffs: boolean
  readonly isTerminal: boolean
  readonly readView: ParsedReadView | undefined
  readonly fallbackCode: string | undefined
  readonly showRawInput: boolean
}

const NUMBERED_LINE_RE = /^\s*(\d+)(?:\t|\s*[|:→]\s?)(.*)$/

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

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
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
 * text is never duplicated between `ReadBlock` and fallback `CodeBlock`.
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
        fallbackCode: undefined,
        showRawInput: hasRawInput,
      }
    }
  }

  return {
    hasDiffs,
    isTerminal,
    readView: undefined,
    fallbackCode: detailText,
    showRawInput: hasRawInput && !isTerminal && !hasDiffs,
  }
}
