import type { AcpConversationView, AcpEntry, AcpToolEntry, AcpUserEntry, AcpWakeEntry } from './session-protocol.js'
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
interface Row {
  role: Role
  label: string
  text: string
  weight: number // Number of source entries represented, including aggregated tools.
}

function needsAttention(tool: AcpToolEntry) {
  return tool.status !== 'completed' || (tool.exitCode ?? 0) !== 0
}

function toolRows(tools: readonly AcpToolEntry[], level: HandoffLevel, t: SessionT): Row[] {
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
  return Array.from(groups, ([label, group]) => {
    const paths = new Set<string>()
    if (level !== 'brief') {
      for (const tool of group) {
        for (const { path } of tool.diffs ?? []) paths.add(`${t('handoffDiff')} ${path}`)
        for (const { path, line } of tool.locations ?? []) {
          paths.add(`${t('handoffLocation')} ${path}${line === undefined ? '' : `:${line}`}`)
        }
      }
    }
    const problem = needsAttention(group[0]!)
    const count = level === 'summary' || group.length > 1 ? ` ×${group.length}` : ''
    const clipped = group.some(tool => tool.truncated) ? ` · ${t('handoffTruncated')}` : ''
    return { role: problem ? 'problem' : paths.size ? 'file' : 'other', label: `${t('handoffTool')}${count} ${label}${clipped}`,
      text: [...paths].join(' · '), weight: group.length }
  })
}

function turnRows(turn: Turn, index: number, running: boolean, plan: AcpEntry | undefined,
  level: HandoffLevel, t: SessionT): Row[] {
  const { anchor, body } = turn
  const reply = replyRange(turn)
  const reason = running && anchor.endedAt === undefined ? t('handoffRunning')
    : anchor.stopReason?.replace(/\s+/g, ' ').trim() || t('handoffUnknown')
  const outcome = `${t('handoffReason')} ${reason}${reply ? '' : ` · ${t('handoffNoReply')}`}`
  const clipped = level !== 'detailed' && body.some(e => e.kind === 'assistant' && e.truncated)
    ? ` · ${t('handoffTruncated')}` : ''
  const rows: Row[] = [{
    role: anchor.kind, weight: 1,
    label: `#${index + 1} · ${outcome}${clipped}\n${anchor.kind === 'user' ? t('handoffUser') : t('handoffWake')}`,
    text: anchor.kind === 'user' ? anchor.text : `[${anchor.source}] ${anchor.summary}`,
  }]
  const tools: AcpToolEntry[] = []
  for (const [i, entry] of body.entries()) {
    switch (entry.kind) {
      case 'user':
        rows.push({ role: 'steer', label: t('handoffSteer'), text: entry.text, weight: 1 })
        break
      case 'assistant': {
        const final = reply && i >= reply.start && i < reply.end
        if (final || level === 'detailed') {
          const label = final ? t('handoffReply') : t('handoffFragment')
          rows.push({ role: final ? 'reply' : 'other', text: entry.text, weight: 1,
            label: entry.truncated ? `${label} · ${t('handoffTruncated')}` : label })
        }
        break
      }
      case 'plan': {
        if (entry !== plan) break
        const pending = entry.entries.filter(item => item.status !== 'completed')
        if (pending.length) rows.push({ role: 'todo', label: t('handoffTodo'), weight: 1,
          text: pending.map(item => `[${item.status}] ${item.content}`).join('\n') })
        break
      }
      case 'error':
        rows.push({ role: 'problem', label: t('handoffError'), text: entry.message, weight: 1 })
        break
      case 'permission': {
        const choice = entry.options.find(option => option.optionId === entry.selectedOptionId)
        rows.push({ role: entry.status === 'pending' ? 'problem' : 'other', label: t('handoffPermission'),
          text: entry.status === 'selected' && choice ? choice.kind : entry.status, weight: 1 })
        break
      }
      case 'tool':
        if (level === 'detailed') rows.push(...toolRows([entry], level, t))
        else tools.push(entry)
        break
    }
  }
  return rows.concat(toolRows(tools, level, t))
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

/** Select evidence under a whole-document code-point budget, then restore transcript order. */
export function buildHandoff(view: Snapshot, level: HandoffLevel, t: SessionT) {
  const limit = handoffLimits[level]
  let from = view.entries.length
  while (from > 0) {
    const entry = view.entries[from - 1]!
    if (entry.kind === 'notice' && entry.code === 'restarted_new') break
    from--
  }
  const turns: Turn[] = []
  let plan: AcpEntry | undefined
  for (let i = from; i < view.entries.length; i++) {
    const entry = view.entries[i]!
    if (entry.kind === 'wake' || (entry.kind === 'user' && !entry.steered)) turns.push({ anchor: entry, body: [] })
    else turns.at(-1)?.body.push(entry)
    if (entry.kind === 'plan') plan = entry
  }
  if (!turns.length) return { text: '', count: 0, limit }

  const active = view.status === 'running' || view.status === 'starting'
  const groups = turns.map((turn, i) => turnRows(turn, i, active && i === turns.length - 1, plan, level, t))
  const rows = groups.flat()
  const headers = new Map<Row, Row>()
  const latest = new Map<Role, Row>()
  for (const group of groups) {
    for (const row of group) {
      headers.set(row, group[0]!)
      latest.set(row.role, row)
    }
  }
  const first = rows.find(row => row.role === 'user')
  const priority = [groups.at(-1)![0], latest.get('user'), latest.get('steer'), first, latest.get('todo'),
    latest.get('problem'), latest.get('reply'), latest.get('file')]
  const selected = new Map<Row, string>()
  const expandable = new Map<Row, { prefix: string; body: string }>()
  const source = t('handoffSource') + (from ? `\n${t('handoffReset')}` : '')
  let omitted = view.entries.length - from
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
    const prefix = (header === row ? '\n\n' : '\n') + label + (row.text ? '  ' : '')
    if (length(prefix) > available) return
    const body = row.text.replace(/\r\n?|\n|\u2028|\u2029/g, '\n  ')
    const text = excerpt(body, cap)
    const line = prefix + text
    const cost = length(line)
    if (cost > available) return
    selected.set(row, line)
    available -= cost
    omitted -= row.weight
    if (header === row) skipped--
    if (text !== body) expandable.set(row, { prefix, body })
    if (text !== body || label !== row.label) shortened++
  }
  const cap = Math.floor(limit / 16)
  for (const row of priority) if (row) take(row, cap)
  for (let i = rows.length - 1; i >= 0 && available > 0; i--) take(rows[i]!, cap)
  // The first pass protects a range of evidence. Give spare space back in selection order.
  for (const [row, { prefix, body }] of expandable) {
    if (available <= 0) break
    const before = length(selected.get(row)!)
    const text = excerpt(body, before - length(prefix) + available)
    selected.set(row, prefix + text)
    available -= length(prefix + text) - before
    if (text === body && length(row.label) <= 160) shortened--
  }
  const text = `${source}\n${omissions()}` + rows.map(row => selected.get(row)).join('')
  return { text, count: length(text), limit }
}
