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
import type {
  AcpAssistantEntry,
  AcpConversationView,
  AcpEntry,
  AcpErrorEntry,
  AcpNoticeEntry,
  AcpPermissionEntry,
  AcpPlanEntry,
  AcpThoughtEntry,
  AcpToolEntry,
  AcpUsage,
  AcpUserEntry,
  AcpWakeEntry,
} from '../lib/session-protocol.js'
import type { ChatT, ConversationT } from './locale.js'

/** Step-process activity buckets aligned with DSH's native `ChatGroupSeat`. */
export type ProcessActivityKind =
  | 'thinking'
  | 'read'
  | 'write'
  | 'edit'
  | 'search'
  | 'commands'
  | 'webFetch'
  | 'plan'
  | 'tools'

export interface ToolRowPresentation {
  readonly title: string
  readonly summary: string | undefined
  readonly activity: ProcessActivityKind
}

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

function cleanThoughtLine(rawLine: string): string {
  return rawLine
    .trim()
    .replace(/^(?:\s*(?:>+|#{1,6}|[-*+]|\d+[.)])\s+)+/, '')
    .replaceAll('**', '')
    .replace(/`+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Extract a concise single-line preview from streaming or collapsed reasoning text.
 * Matches native `ReasoningRow`: while streaming, advances to the latest
 * completed paragraph's first line (falling back to the first non-empty line);
 * once settled, uses the first non-empty line.
 */
export function thoughtPreview(text: string, streaming = false): string | undefined {
  if (streaming) {
    let summary: string | undefined
    let paragraphStart = 0
    const separator = /\r?\n(?:[\t ]*\r?\n)+/g
    while (true) {
      const nextParagraph = separator.exec(text)
      const paragraphEnd = nextParagraph === null
        ? text.length
        : nextParagraph.index + nextParagraph[0].indexOf('\n')
      const newline = text.indexOf('\n', paragraphStart)
      if (newline !== -1 && newline <= paragraphEnd) {
        const candidate = cleanThoughtLine(text.slice(paragraphStart, newline))
        if (candidate !== '') summary = candidate
      }
      if (nextParagraph === null) break
      paragraphStart = nextParagraph.index + nextParagraph[0].length
    }
    if (summary !== undefined) return summary
  }

  for (const rawLine of text.split(/\r?\n/)) {
    const stripped = cleanThoughtLine(rawLine)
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

/** Classify one ACP tool entry into DSH's native step-process activity bucket. */
export function toolActivityKind(entry: AcpToolEntry): ProcessActivityKind {
  if (entry.diffs !== undefined && entry.diffs.length > 0) return 'edit'
  if (entry.command !== undefined || entry.toolKind === 'execute') return 'commands'
  switch (entry.toolKind) {
    case 'read': return 'read'
    case 'write': return 'write'
    case 'edit':
    case 'delete':
    case 'move': return 'edit'
    case 'search': return 'search'
    case 'fetch': return 'webFetch'
    case 'think': return 'thinking'
    default: return 'tools'
  }
}

function firstStringField(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (record === undefined) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function stripLeadingVerb(rawTitle: string, verb: string): string {
  const cleanTitle = singleLine(rawTitle)
  const cleanVerb = singleLine(verb)
  if (cleanTitle === '' || cleanVerb === '') return cleanTitle
  const lowerTitle = cleanTitle.toLowerCase()
  const lowerVerb = cleanVerb.toLowerCase()
  if (lowerTitle === lowerVerb) return ''
  for (const sep of [' ', ': ', '：', ' · ', ' - ']) {
    if (lowerTitle.startsWith(lowerVerb + sep)) {
      return cleanTitle.slice(cleanVerb.length + sep.length).trim()
    }
  }
  return cleanTitle
}

/**
 * Derive DSH's native `[verb title] · [concise summary]` split for one ACP tool row.
 * Avoids repeating the verb in the summary and prefers structured paths/commands.
 */
export function presentToolRow(entry: AcpToolEntry, tConv: ConversationT): ToolRowPresentation {
  const activity = toolActivityKind(entry)
  const inputRecord = recordOf(entry.rawInput)
  const loc = entry.locations?.[0]
  const locText = loc !== undefined
    ? (loc.line !== undefined ? `${loc.path}:${String(loc.line)}` : loc.path)
    : undefined

  let title: string
  let summary: string | undefined

  switch (activity) {
    case 'commands': {
      title = tConv('tool.title.bash')
      summary = entry.command !== undefined && entry.command.trim() !== ''
        ? singleLine(entry.command)
        : stripLeadingVerb(entry.title, title)
      break
    }
    case 'edit': {
      title = tConv('tool.title.edit')
      if (entry.diffs !== undefined && entry.diffs.length > 0) {
        const uniquePaths = [...new Set(entry.diffs.map(d => d.path).filter(p => p.trim() !== ''))]
        summary = uniquePaths.join(', ')
      }
      summary ||= locText
        ?? firstStringField(inputRecord, ['path', 'filePath', 'file_path', 'targetFile'])
        ?? stripLeadingVerb(entry.title, title)
      break
    }
    case 'write': {
      title = tConv('tool.title.write')
      summary = locText
        ?? firstStringField(inputRecord, ['path', 'filePath', 'file_path', 'targetFile'])
        ?? stripLeadingVerb(entry.title, title)
      break
    }
    case 'read': {
      title = tConv('tool.title.read')
      summary = locText
        ?? firstStringField(inputRecord, ['path', 'filePath', 'file_path', 'targetFile'])
        ?? stripLeadingVerb(entry.title, title)
      break
    }
    case 'search': {
      title = tConv('tool.title.search')
      summary = firstStringField(inputRecord, ['pattern', 'query', 'glob', 'path'])
        ?? locText
        ?? stripLeadingVerb(entry.title, title)
      break
    }
    case 'webFetch': {
      title = tConv('tool.title.webFetch')
      summary = firstStringField(inputRecord, ['url', 'href', 'query'])
        ?? stripLeadingVerb(entry.title, title)
      break
    }
    case 'thinking': {
      const cleanTitle = singleLine(entry.title)
      title = cleanTitle !== '' ? cleanTitle : tConv('tool.title.generic')
      summary = undefined
      break
    }
    default: {
      const cleanTitle = singleLine(entry.title)
      title = cleanTitle !== '' ? cleanTitle : tConv('tool.title.generic')
      const candidate = locText ?? firstStringField(inputRecord, ['path', 'filePath', 'file_path', 'url', 'query'])
      summary = candidate !== undefined && !title.includes(candidate) ? candidate : undefined
      break
    }
  }

  const normalizedSummary = summary !== undefined && singleLine(summary) !== '' ? singleLine(summary) : undefined
  const dedupedSummary = normalizedSummary !== undefined && normalizedSummary.toLowerCase() !== title.toLowerCase()
    ? normalizedSummary
    : undefined

  return { title, summary: dedupedSummary, activity }
}

export type AcpProcessEntry = AcpThoughtEntry | AcpToolEntry | AcpPlanEntry | AcpPermissionEntry

export interface ProcessActivityCount {
  readonly kind: ProcessActivityKind
  readonly count: number
}

export interface ProcessGroupSummary {
  readonly active: boolean
  readonly counts: readonly ProcessActivityCount[]
  readonly runningActivity: ProcessActivityKind
  readonly runningDetail: string | undefined
}

export type TurnSegment =
  | {
      readonly kind: 'process-group'
      readonly id: string
      readonly entries: readonly AcpProcessEntry[]
      readonly summary: ProcessGroupSummary
    }
  | {
      readonly kind: 'entry'
      readonly entry: AcpAssistantEntry | AcpUserEntry | AcpNoticeEntry | AcpErrorEntry
    }

export type TurnOutcome = 'running' | 'completed' | 'stopped' | 'error'

/** Opening anchor entry for one conversation turn (human prompt or autonomous wake). */
export type AcpTurnAnchor = AcpUserEntry | AcpWakeEntry

export interface AcpTurn {
  readonly id: string
  readonly turnNumber: number
  readonly user: AcpTurnAnchor
  readonly isActive: boolean
  readonly outcome: TurnOutcome
  readonly startedAt: number
  readonly endedAt: number | undefined
  readonly elapsedMs: number | undefined
  readonly processSegments: readonly TurnSegment[]
  readonly hasProcessContent: boolean
  readonly hasNonReplyProcess: boolean
  readonly hasInterleavedInput: boolean
  readonly closingAssistants: readonly AcpAssistantEntry[]
  readonly tailEntries: readonly (AcpErrorEntry | AcpNoticeEntry | AcpPlanEntry)[]
  readonly closingText: string
  readonly closingAt: number | undefined
  readonly usage: AcpUsage | undefined
}

export interface GroupedTranscript {
  readonly preface: readonly AcpEntry[]
  readonly turns: readonly AcpTurn[]
}

export interface RunDurationPart {
  readonly text: string
  readonly numeric: boolean
}

function isProcessEntry(entry: AcpEntry): entry is AcpProcessEntry {
  return entry.kind === 'thought'
    || entry.kind === 'tool'
    || entry.kind === 'plan'
    || entry.kind === 'permission'
}

function entryActivityKind(entry: AcpProcessEntry): ProcessActivityKind {
  switch (entry.kind) {
    case 'thought': return 'thinking'
    case 'plan': return 'plan'
    case 'tool': return toolActivityKind(entry)
    case 'permission': return 'tools'
  }
}

function isEntryActive(entry: AcpProcessEntry): boolean {
  if (entry.kind === 'thought') return entry.streaming
  if (entry.kind === 'tool') return entry.status === 'in_progress' || entry.status === 'pending'
  return false
}

function activeDetailOf(entry: AcpProcessEntry): string | undefined {
  switch (entry.kind) {
    case 'thought':
      return thoughtPreview(entry.text, true)
    case 'tool': {
      if (entry.command !== undefined && entry.command.trim() !== '') {
        return singleLine(entry.command)
      }
      const loc = entry.locations?.[0]?.path
      if (loc !== undefined && loc.trim() !== '') return loc.trim()
      const diffPath = entry.diffs?.[0]?.path
      if (diffPath !== undefined && diffPath.trim() !== '') return diffPath.trim()
      const clean = singleLine(entry.title)
      return clean !== '' ? clean : undefined
    }
    case 'plan': {
      const current = entry.entries.find(item => item.status === 'in_progress') ?? entry.entries[0]
      return current?.content.trim() || undefined
    }
    case 'permission':
      return entry.title.trim() || undefined
  }
}

/** Aggregate a contiguous run of process entries into native `ChatGroupSeat` summary data. */
export function summarizeProcessGroup(entries: readonly AcpProcessEntry[]): ProcessGroupSummary {
  const countsMap = new Map<ProcessActivityKind, number>()
  const firstOrder = new Map<ProcessActivityKind, number>()
  let active = false
  let runningActivity: ProcessActivityKind = 'thinking'
  let runningDetail: string | undefined

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!
    const kind = entryActivityKind(entry)
    countsMap.set(kind, (countsMap.get(kind) ?? 0) + 1)
    if (!firstOrder.has(kind)) firstOrder.set(kind, index)
    if (isEntryActive(entry)) {
      active = true
      runningActivity = kind
      runningDetail = activeDetailOf(entry)
    }
  }

  const counts: ProcessActivityCount[] = [...countsMap.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((left, right) =>
      right.count - left.count || (firstOrder.get(left.kind) ?? 0) - (firstOrder.get(right.kind) ?? 0))

  if (!active && counts.length > 0) {
    runningActivity = counts[0]!.kind
  }

  return { active, counts, runningActivity, runningDetail }
}

/** Format a step-process header title using DSH's native `'chat'` locale keys. */
export function formatProcessGroupTitle(
  summary: ProcessGroupSummary,
  tChat: ChatT,
  detailed = true,
): string {
  if (summary.active) {
    const label = tChat(`message.stepProcess.${summary.runningActivity}`)
    if (detailed && summary.runningDetail !== undefined && summary.runningDetail !== '') {
      return `${label}${tChat('message.turnProcess.separator')}${summary.runningDetail}`
    }
    return label
  }

  const labels = summary.counts.slice(0, 3).map(({ kind }) => tChat(`message.stepProcess.done.${kind}`))
  const first = labels[0]
  if (first === undefined) return tChat('message.stepProcess.done.thinking')
  const continuation = (label: string): string => label.charAt(0).toLowerCase() + label.slice(1)
  const second = labels[1]
  if (second === undefined) return first
  if (labels.length === 2) {
    const prefix = tChat('message.stepProcess.sharedPrefix')
    const shared = prefix !== '' && first.startsWith(prefix) && second.startsWith(prefix)
    return tChat('message.stepProcess.joinTwo', {
      first,
      second: continuation(shared ? second.slice(prefix.length) : second),
    })
  }
  const title = [first, ...labels.slice(1).map(continuation)].join(tChat('message.stepProcess.comma'))
  return summary.counts.length > 3 ? tChat('message.stepProcess.more', { title }) : title
}

function buildSegments(entries: readonly AcpEntry[]): TurnSegment[] {
  const segments: TurnSegment[] = []
  let buffer: AcpProcessEntry[] = []

  const flush = (): void => {
    if (buffer.length === 0) return
    segments.push({
      kind: 'process-group',
      id: `pg:${buffer[0]!.id}`,
      entries: buffer,
      summary: summarizeProcessGroup(buffer),
    })
    buffer = []
  }

  for (const entry of entries) {
    if (isProcessEntry(entry)) {
      buffer.push(entry)
    } else if (entry.kind === 'assistant' || entry.kind === 'user' || entry.kind === 'notice' || entry.kind === 'error') {
      flush()
      segments.push({ kind: 'entry', entry })
    }
  }
  flush()
  return segments
}

function isLifecycleTail(entry: AcpEntry): entry is AcpErrorEntry | AcpNoticeEntry {
  return entry.kind === 'error' || entry.kind === 'notice'
}

function isNonReplySegment(segment: TurnSegment): boolean {
  return segment.kind === 'process-group' || segment.entry.kind !== 'assistant'
}

/** Partition a flat ACP conversation transcript into native DSH Turns & Process Groups. */
export function groupConversationTurns(conversation: AcpConversationView): GroupedTranscript {
  const visible = conversation.entries.filter(
    entry => !(entry.kind === 'permission' && entry.status === 'pending'),
  )
  const preface: AcpEntry[] = []
  const rawTurns: { user: AcpTurnAnchor; body: AcpEntry[] }[] = []

  for (const entry of visible) {
    if ((entry.kind === 'user' && entry.steered !== true) || entry.kind === 'wake') {
      rawTurns.push({ user: entry, body: [] })
    } else if (rawTurns.length === 0) {
      preface.push(entry)
    } else {
      rawTurns[rawTurns.length - 1]!.body.push(entry)
    }
  }

  const convRunning = conversation.status === 'running' || conversation.status === 'starting'
  const lastSettledIndex = convRunning ? rawTurns.length - 2 : rawTurns.length - 1

  const turns: AcpTurn[] = rawTurns.map(({ user, body }, index) => {
    const isLast = index === rawTurns.length - 1
    const isActive = isLast && convRunning
    const hasInterleavedInput = body.some(entry => entry.kind === 'user')

    if (isActive) {
      const processSegments = buildSegments(body)
      return {
        id: user.id,
        turnNumber: index + 1,
        user,
        isActive: true,
        outcome: 'running',
        startedAt: user.at,
        endedAt: undefined,
        elapsedMs: undefined,
        processSegments,
        hasProcessContent: processSegments.length > 0,
        hasNonReplyProcess: processSegments.some(isNonReplySegment),
        hasInterleavedInput,
        closingAssistants: [],
        tailEntries: [],
        closingText: '',
        closingAt: undefined,
        usage: undefined,
      }
    }

    let tailStart = body.length
    while (tailStart > 0 && isLifecycleTail(body[tailStart - 1]!)) {
      tailStart -= 1
    }
    // A final plan refresh must not hide the answer or remove its copy action.
    if (body[tailStart - 1]?.kind === 'plan' && body[tailStart - 2]?.kind === 'assistant') {
      tailStart -= 1
    }
    const tailEntries = body.slice(tailStart) as AcpTurn['tailEntries']

    let closingStart = tailStart
    while (closingStart > 0 && body[closingStart - 1]!.kind === 'assistant') {
      closingStart -= 1
    }
    const closingAssistants = body.slice(closingStart, tailStart) as AcpAssistantEntry[]
    const leadingBody = body.slice(0, closingStart)
    const processSegments = buildSegments(leadingBody)

    const reason = user.stopReason ?? (isLast ? conversation.stopReason : undefined)
    const hasError = reason === 'error' || reason === 'interrupted' || body.some(entry => entry.kind === 'error')
      || (isLast && user.stopReason === undefined && conversation.status === 'error')
    const hasStopped = body.some(entry =>
      entry.kind === 'notice' && (entry.code === 'cancelling' || entry.code === 'interrupted'),
    ) || reason === 'cancelled'

    const outcome: TurnOutcome = hasError ? 'error' : hasStopped ? 'stopped' : 'completed'

    let latestBodyAt = 0
    for (const entry of body) {
      if (entry.at > latestBodyAt) latestBodyAt = entry.at
    }
    const endedAt = user.endedAt ?? (latestBodyAt > user.at ? latestBodyAt : undefined)
    const elapsedMs = endedAt !== undefined && endedAt >= user.at
      ? Math.max(1000, endedAt - user.at)
      : undefined

    const closingText = closingAssistants
      .map(entry => entry.text.trim())
      .filter(text => text !== '')
      .join('\n\n')
    const lastClosing = closingAssistants[closingAssistants.length - 1]
    const closingAt = endedAt ?? lastClosing?.at
    const usage = user.turnUsage ?? (index === lastSettledIndex ? conversation.usage : undefined)

    return {
      id: user.id,
      turnNumber: index + 1,
      user,
      isActive: false,
      outcome,
      startedAt: user.at,
      endedAt,
      elapsedMs,
      processSegments,
      hasProcessContent: processSegments.length > 0,
      hasNonReplyProcess: processSegments.some(isNonReplySegment),
      hasInterleavedInput,
      closingAssistants,
      tailEntries,
      closingText,
      closingAt,
      usage,
    }
  })

  return { preface, turns }
}

/** Build elapsed-time fragments matching native `message-chrome.ts` (`formatRunDuration`). */
export function formatRunDuration(ms: number, tChat: ChatT): RunDurationPart[] {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  const seconds = total % 60
  const parts: RunDurationPart[] = []
  if (hours > 0) {
    parts.push({ text: String(hours), numeric: true }, { text: tChat('duration.hourUnit'), numeric: false })
  }
  if (total >= 60) {
    parts.push({ text: String(minutes), numeric: true }, { text: tChat('duration.minuteUnit'), numeric: false })
  }
  parts.push({ text: String(seconds), numeric: true }, { text: tChat('duration.secondUnit'), numeric: false })
  return parts
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** Format a local message timestamp matching native `message-chrome.ts` (`formatMessageClock`). */
export function formatMessageClock(time: number, tChat: ChatT, now: number = Date.now()): string {
  const d = new Date(time)
  const n = new Date(now)
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (
    d.getFullYear() === n.getFullYear()
    && d.getMonth() === n.getMonth()
    && d.getDate() === n.getDate()
  ) {
    return clock
  }
  const params = { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() }
  const md = d.getFullYear() === n.getFullYear() ? tChat('clock.md', params) : tChat('clock.ymd', params)
  return `${md} ${clock}`
}

/** Compact token count matching native `token-format.ts`: 517 / 12.2K / 517K / 1.2M. */
export function formatCompactTokens(value: number, tConv: ConversationT): string {
  const scaled = (candidate: number): string =>
    candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10)
  if (value < 1_000) return String(Math.max(0, Math.round(value)))
  if (value < 1_000_000) return tConv('number.thousand', { value: scaled(value / 1_000) })
  return tConv('number.million', { value: scaled(value / 1_000_000) })
}

/** Exact integer token count with 3-digit comma grouping. */
export function formatExactTokens(value: number): string {
  const digits = String(Math.max(0, Math.round(value)))
  const groups: string[] = []
  for (let end = digits.length; end > 0; end -= 3) {
    groups.unshift(digits.slice(Math.max(0, end - 3), end))
  }
  return groups.join(',')
}
