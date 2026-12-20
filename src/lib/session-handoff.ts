import type { AcpConversationSummary, AcpConversationView, AcpEntry, AcpToolEntry, AcpUserEntry, AcpWakeEntry } from './session-protocol.js'
import type en from '../../locale/en.json'

type HandoffKey = Extract<keyof typeof en.session, `handoff${string}`>
type SessionT = (key: HandoffKey, params?: Record<string, number>) => string

export const handoffLimits = { brief: 2_000, summary: 6_000, detailed: 16_000 } as const
export type HandoffLevel = keyof typeof handoffLimits
type Snapshot = Pick<AcpConversationView, 'entries' | 'status'>
type Turn = { anchor: AcpUserEntry | AcpWakeEntry; body: AcpEntry[] }

/** Per-turn evidence only. The conversation's current stop reason can belong to a different turn. */
function replyRange({ anchor, body }: Turn) {
  if (anchor.endedAt === undefined || anchor.stopReason !== 'end_turn') return undefined
  let end = body.length
  while (end && (body[end - 1]?.kind === 'notice' || body[end - 1]?.kind === 'plan')) end--
  let start = end
  while (start) {
    const entry = body[start - 1]!
    if (entry.kind !== 'assistant') break
    if (entry.streaming || entry.truncated || !entry.text.trim()) return undefined
    start--
  }
  return start < end ? { start, end } : undefined
}

type Role = 'user' | 'wake' | 'steer' | 'reply' | 'todo' | 'problem' | 'file' | 'other'
type ToolSummary = { action: string; status: AcpToolEntry['status']; exitCode: number | null }
type Row = {
  at: number
  role: Role
  label: string
  text: string
  weight: number // Number of source entries represented, including aggregated tools.
  files?: { kind: 'diff' | 'location'; path: string; line?: number }[]
  plan?: { status: string; content: string }[]
  shortened?: boolean
} & (
  | { kind: 'tool'; tool: ToolSummary }
  | { kind: 'user' | 'wake' | 'steer' | 'reply' | 'fragment' | 'plan' | 'error' | 'permission'; tool?: never }
)

export interface PreviewTurn {
  /** Local anchor in the source transcript. Ordinals restart after a fresh context. */
  anchorId: string
  ordinal: number
  heading: string
  at: number
  endedAt?: number
  stopReason?: string
  usage?: AcpUserEntry['turnUsage']
  rows: Row[]
}

export interface HandoffSelection {
  limit: number
  notice: string
  turns: PreviewTurn[]
  tools: number
  problems: number
}

function needsAttention(tool: AcpToolEntry) {
  return tool.status !== 'completed' || (tool.exitCode ?? 0) !== 0
}

function toolRows(tools: readonly AcpToolEntry[], level: HandoffLevel, t: SessionT) {
  const groups = new Map<string, AcpToolEntry[]>()
  for (const tool of tools) {
    if (level === 'brief' && !needsAttention(tool)) continue
    const kind = tool.toolKind?.replace(/\s+/g, ' ').trim() || t('handoffUnknown')
    const exit = tool.exitCode != null || kind === 'execute' || tool.status === 'failed'
      ? ` · ${t('handoffExit')} ${tool.exitCode ?? t('handoffUnknown')}` : ''
    const label = `${kind} · ${tool.status}${exit}`
    const group = groups.get(label)
    if (group) group.push(tool)
    else groups.set(label, [tool])
  }
  const rows = new Map<AcpToolEntry, Row>()
  for (const [label, group] of groups) {
    const paths = new Map<string, NonNullable<Row['files']>[number]>()
    if (level !== 'brief') {
      for (const tool of group) {
        for (const { path } of tool.diffs ?? []) paths.set(`${t('handoffDiff')} ${path}`, { kind: 'diff', path })
        for (const { path, line } of tool.locations ?? []) {
          paths.set(`${t('handoffLocation')} ${path}${line === undefined ? '' : `:${line}`}`,
            { kind: 'location', path, ...(line === undefined ? {} : { line }) })
        }
      }
    }
    const first = group[0]!
    const problem = needsAttention(first)
    const count = level === 'summary' || group.length > 1 ? ` ×${group.length}` : ''
    const clipped = group.some(tool => tool.truncated) ? ` · ${t('handoffTruncated')}` : ''
    const action = first.toolKind?.replace(/\s+/g, ' ').trim() || t('handoffUnknown')
    rows.set(first, { kind: 'tool', at: first.at, role: problem ? 'problem' : paths.size ? 'file' : 'other',
      label: `${t('handoffTool')}${count} ${label}${clipped}`, text: [...paths.keys()].join(' · '), weight: group.length,
      tool: { action: excerpt(action, 64), status: first.status, exitCode: first.exitCode ?? null }, files: [...paths.values()] })
  }
  return rows
}

function turnRows(turn: Turn, index: number, running: boolean, plan: AcpEntry | undefined,
  level: HandoffLevel, t: SessionT) {
  const { anchor, body } = turn
  const reply = replyRange(turn)
  const reason = running && anchor.endedAt === undefined ? t('handoffRunning')
    : anchor.stopReason?.replace(/\s+/g, ' ').trim() || t('handoffUnknown')
  const outcome = `${t('handoffReason')} ${reason}${reply ? '' : ` · ${t('handoffNoReply')}`}`
  const clipped = level !== 'detailed' && body.some(e => e.kind === 'assistant' && e.truncated)
    ? ` · ${t('handoffTruncated')}` : ''
  const heading = `#${index + 1} · ${outcome}${clipped}`
  const rows: Row[] = [{
    kind: anchor.kind, at: anchor.at, role: anchor.kind, weight: 1,
    label: anchor.kind === 'user' ? t('handoffUser') : t('handoffWake'),
    text: anchor.kind === 'user' ? anchor.text : `[${anchor.source}] ${anchor.summary}`,
  }]
  const tools = level === 'detailed' ? undefined : toolRows(body.filter(e => e.kind === 'tool'), level, t)
  for (const [i, entry] of body.entries()) {
    switch (entry.kind) {
      case 'user':
        rows.push({ kind: 'steer', at: entry.at, role: 'steer', label: t('handoffSteer'), text: entry.text, weight: 1 })
        break
      case 'assistant': {
        const final = reply && i >= reply.start && i < reply.end
        if (final || level === 'detailed') {
          const label = final ? t('handoffReply') : t('handoffFragment')
          rows.push({ kind: final ? 'reply' : 'fragment', at: entry.at, role: final ? 'reply' : 'other', text: entry.text, weight: 1,
            label: entry.truncated ? `${label} · ${t('handoffTruncated')}` : label })
        }
        break
      }
      case 'plan': {
        if (entry !== plan) break
        const pending = entry.entries.filter(item => item.status !== 'completed')
        if (pending.length) rows.push({ kind: 'plan', at: entry.at, role: 'todo', label: t('handoffTodo'), weight: 1,
          plan: pending.map(({ content, status }) => ({ content, status })),
          text: pending.map(item => `[${item.status}] ${item.content}`).join('\n') })
        break
      }
      case 'error':
        rows.push({ kind: 'error', at: entry.at, role: 'problem', label: t('handoffError'), text: entry.message, weight: 1 })
        break
      case 'permission': {
        const choice = entry.options.find(option => option.optionId === entry.selectedOptionId)
        rows.push({ kind: 'permission', at: entry.at, role: entry.status === 'pending' ? 'problem' : 'other', label: t('handoffPermission'),
          text: entry.status === 'selected' && choice ? choice.kind : entry.status, weight: 1 })
        break
      }
      case 'tool': {
        const item = (tools ?? toolRows([entry], level, t)).get(entry)
        if (item) rows.push(item)
        break
      }
    }
  }
  return { heading, rows }
}

// Keep both ends, including late corrections. Bound work on 400k-character messages.
function excerpt(value: string, limit: number) {
  if (value.length <= limit) return value
  const points = Array.from(value.slice(0, limit * 2 + 2))
  if (points.length <= limit) return value
  const tail = Math.floor(limit / 3)
  return points.slice(0, limit - tail - 3).join('') + ' … ' + Array.from(value.slice(-tail * 2)).slice(-tail).join('')
}

function length(text: string) { return Array.from(text).length }

// Keep original message content in the selection. Only the clipboard format indents continuation lines.
function indented(text: string) { return text.replace(/\n/g, '\n  ') }

function excerptBody(text: string, budget: number) {
  if (!text.includes('\n')) return excerpt(text, budget)
  if (text.length <= budget * 2 && length(indented(text)) <= budget) return text
  function fit(chars: string[], remaining: number) {
    let n = 0
    for (const point of chars) {
      remaining -= point === '\n' ? 3 : 1
      if (remaining < 0) break
      n++
    }
    return chars.slice(0, n)
  }
  const tail = fit(Array.from(text.slice(-budget * 2)).reverse(), Math.floor(budget / 3)).reverse().join('')
  const head = fit(Array.from(text.slice(0, budget * 2)), budget - length(indented(tail)) - 3).join('')
  return `${head} … ${tail}`
}

function contextStart(entries: readonly AcpEntry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (entry.kind === 'notice' && entry.code === 'restarted_new') return i + 1
  }
  return 0
}

function isAnchor(entry: AcpEntry): entry is AcpUserEntry | AcpWakeEntry {
  return entry.kind === 'wake' || (entry.kind === 'user' && !entry.steered)
}

export function handoffBusy(conversation: AcpConversationSummary): boolean {
  return conversation.status === 'running' || conversation.status === 'starting' || conversation.cancelling
    || conversation.pendingPermission || !!conversation.pendingPermissions?.length
}

function isOpen(entry: AcpEntry) {
  if (isAnchor(entry)) return entry.endedAt === undefined
  if (entry.kind === 'permission') return entry.status === 'pending'
  return (entry.kind === 'assistant' || entry.kind === 'thought') && entry.streaming
}

export function hasOpenTurn({ entries }: Snapshot) {
  for (let i = contextStart(entries); i < entries.length; i++) if (isOpen(entries[i]!)) return true
  return false
}

/** Enumerate exclusive prefix ends. A damaged open body must never become a completed native turn. */
function* settledPrefixes(entries: readonly AcpEntry[], from: number) {
  let ordinal = 0
  let anchor: AcpUserEntry | AcpWakeEntry | undefined
  for (let i = from; i <= entries.length; i++) {
    const entry = entries[i]
    if (!entry || isAnchor(entry)) {
      if (anchor) yield { id: anchor.id, ordinal, end: i }
      anchor = entry
      ordinal++
    }
    if (entry && isOpen(entry)) return
  }
}

/** Only settled anchors from this context can be named by a branch. */
export function branchPoints({ entries }: Snapshot): { id: string; ordinal: number }[] {
  return Array.from(settledPrefixes(entries, contextStart(entries)), ({ id, ordinal }) => ({ id, ordinal }))
}

/** Cut before selection so later evidence cannot displace earlier rows or change the last plan. */
function branchEnd(entries: readonly AcpEntry[], from: number, cutId: string): number {
  for (const point of settledPrefixes(entries, from)) {
    if (point.id !== cutId) continue
    let matched = false
    for (let i = from; i < entries.length; i++) {
      if (entries[i]!.id !== cutId) continue
      if (matched) return from
      matched = true
    }
    return point.end
  }
  return from
}

/** Select evidence under a whole-document code-point budget, then restore transcript order. */
export function selectHandoff(view: Snapshot, level: HandoffLevel, t: SessionT, cutId?: string): HandoffSelection {
  const limit = handoffLimits[level]
  const from = contextStart(view.entries)
  const end = cutId === undefined ? view.entries.length : branchEnd(view.entries, from, cutId)
  const turns: Turn[] = []
  let plan: AcpEntry | undefined
  for (let i = from; i < end; i++) {
    const entry = view.entries[i]!
    if (isAnchor(entry)) turns.push({ anchor: entry, body: [] })
    else turns.at(-1)?.body.push(entry)
    if (entry.kind === 'plan') plan = entry
  }
  if (!turns.length) return { limit, notice: '', turns: [], tools: 0, problems: 0 }

  const active = cutId === undefined && (view.status === 'running' || view.status === 'starting')
  const groups = turns.map((turn, i) => turnRows(turn, i, active && i === turns.length - 1, plan, level, t))
  const rows = groups.flatMap(group => group.rows)
  const headers = new Map<Row, Row>()
  const headings = new Map<Row, string>()
  const latest = new Map<Role, Row>()
  for (const group of groups) {
    headings.set(group.rows[0]!, group.heading)
    for (const row of group.rows) {
      headers.set(row, group.rows[0]!)
      latest.set(row.role, row)
    }
  }
  const firstUser = rows.find(row => row.role === 'user')
  const priority = [groups.at(-1)!.rows[0], latest.get('user'), latest.get('steer'), firstUser, latest.get('todo'),
    latest.get('problem'), latest.get('reply'), latest.get('file')]
  const selected = new Map<Row, Row>()
  const expandable = new Map<Row, string>()
  const source = t('handoffSource') + (from ? `\n${t('handoffReset')}` : '')
  let omitted = end - from
  let skipped = groups.length
  let shortened = 0
  const omissions = () => t('handoffOmitted', { turns: skipped, entries: omitted, shortened })
  // Reserve space for the largest possible counts before accepting any rows.
  const reserve = t('handoffOmitted', { turns: skipped, entries: omitted, shortened: omitted })
  let available = limit - length(source) - length(reserve) - 1
  function take(row: Row, cap: number) {
    if (selected.has(row)) return
    const header = headers.get(row)!
    if (header !== row && !selected.has(header)) {
      take(header, Math.min(cap, 120))
      if (!selected.has(header)) return
    }
    const label = excerpt(row.label, 160)
    const prefix = (header === row ? `\n\n${excerpt(headings.get(row)!, 160)}\n` : '\n') + label + (row.text ? '  ' : '')
    if (length(prefix) > available) return
    const body = row.text.replace(/\r\n?|\u2028|\u2029/g, '\n')
    const text = excerptBody(body, cap)
    const line = prefix + indented(text)
    const cost = length(line)
    if (cost > available) return
    selected.set(row, { ...row, label, text })
    available -= cost
    omitted -= row.weight
    if (header === row) skipped--
    if (text !== body) expandable.set(row, body)
    if (text !== body || label !== row.label) shortened++
    if (header === row && length(headings.get(row)!) > 160) shortened++
  }
  const cap = Math.floor(limit / 16)
  for (const row of priority) if (row) take(row, cap)
  for (let i = rows.length - 1; i >= 0 && available > 0; i--) take(rows[i]!, cap)
  // The first pass protects a range of evidence. Give spare space back in selection order.
  for (const [row, body] of expandable) {
    if (available <= 0) break
    const item = selected.get(row)!
    const before = length(indented(item.text))
    item.text = excerptBody(body, before + available)
    available -= length(indented(item.text)) - before
    if (item.text === body && length(row.label) <= 160) shortened--
  }
  // Use only budgeted rows in both views. Never interpret message text as a turn boundary.
  const included: PreviewTurn[] = []
  let tools = 0
  let problems = 0
  for (const [index, { heading, rows: group }] of groups.entries()) {
    if (!selected.has(group[0]!)) continue
    const items: Row[] = []
    for (const row of group) {
      const item = selected.get(row)
      if (!item) continue
      // Do not retain unreviewed tails in metadata.
      if (item.text !== row.text.replace(/\r\n?|\u2028|\u2029/g, '\n') || item.label !== row.label) {
        item.shortened = true
        delete item.files
        delete item.plan
      }
      items.push(item)
      if (item.tool) tools += item.weight
      if (item.role === 'problem') problems += item.weight
    }
    const { id: anchorId, at, endedAt, stopReason, turnUsage } = turns[index]!.anchor
    const usage = turnUsage?.used === undefined ? undefined : { used: turnUsage.used,
      ...(turnUsage.size === undefined ? {} : { size: turnUsage.size }),
      ...(turnUsage.cost ? { cost: { amount: turnUsage.cost.amount, currency: excerpt(turnUsage.cost.currency, 24) } } : {}) }
    included.push({ anchorId, ordinal: index + 1, heading: excerpt(heading, 160), at,
      ...(endedAt === undefined ? {} : { endedAt }), ...(usage ? { usage } : {}),
      ...(stopReason ? { stopReason: excerpt(stopReason.replace(/\s+/g, ' ').trim(), 64) } : {}), rows: items })
  }
  return { limit, notice: `${source}\n${omissions()}`, turns: included, tools, problems }
}

/** The clipboard is the only consumer of the flattened transcript. */
export function buildHandoff(view: Snapshot, level: HandoffLevel, t: SessionT, cutId?: string) {
  const selection = selectHandoff(view, level, t, cutId)
  const text = selection.notice + selection.turns.map(turn => `\n\n${turn.heading}` + turn.rows.map(row =>
    `\n${row.label}${row.text ? `  ${indented(row.text)}` : ''}`).join('')).join('')
  return { ...selection, text, count: length(text) }
}
