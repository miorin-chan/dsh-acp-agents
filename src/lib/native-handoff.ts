import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { ContentBlock, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId, SessionSeq, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import type en from '../../locale/en.json'
import { selectHandoff, handoffLimits, type HandoffLevel, type HandoffSelection, type PreviewTurn } from './session-handoff.js'
import type { AcpConversationView } from './session-protocol.js'

export const handoffSchema = z.strictObject({
  confirmed: z.literal(true),
  id: z.string().min(1),
  revision: z.int().nonnegative(),
  level: z.enum(['brief', 'summary', 'detailed']),
  notice: z.string().min(1).max(2048),
  // Only compare this untrusted echo. The seed is built exclusively from the Host's own selection.
  turns: z.array(z.unknown()).min(1).max(handoffLimits.detailed),
  workspaceId: z.string().min(1),
  workspacePath: z.string().min(1),
})

type Handoff = z.infer<typeof handoffSchema>
type Result = { ok: true; id: SessionId; attached: boolean }
  | { ok: false; code: 'invalid-workspace' | 'stale-preview' | 'handoff-unavailable' }

// The first line is a fixed localized notice, never a path supplied by the browser.
const locales = new Map<string, typeof en.session>()
function reviewedHistory(view: AcpConversationView, { notice, turns, level, revision }: Handoff) {
  if (view.revision !== revision) return
  for (const locale of ['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru']) {
    const labels: typeof en.session = locales.get(locale)
      ?? JSON.parse(readFileSync(new URL(`../locale/${locale}.json`, import.meta.url), 'utf8')).session
    locales.set(locale, labels)
    if (!notice.startsWith(`${labels.handoffSource}\n`)) continue
    const preview = selectHandoff(view, level, (key, params) =>
      labels[key].replace(/\{(\w+)\}/g, (_, name) => String(params?.[name])))
    // The wire format omits absent optional properties.
    if (preview.notice === notice && isDeepStrictEqual(JSON.parse(JSON.stringify(preview.turns)), turns)) return preview
  }
}

function nativeTitle(title: string): string {
  const name = title.replace(/\s+/g, ' ').trim()
  if (!name) return 'ACP'
  let result = 'ACP'
  for (const char of ` · ${name}`) {
    if (Buffer.byteLength(result + char) > 80) break
    result += char
  }
  return result.trim()
}

type HistoryRow = PreviewTurn['rows'][number]
type Activity = 'origin' | 'wake' | 'plan' | 'permission' | 'error' | 'outcome'

function summaryLine(text: string) {
  const line = text.replace(/\s+/g, ' ')
  return line.length <= 120 ? line : line.slice(0, 119).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'acp-handoff': {
      kind: 'acp-handoff'
      form: 'notice'
      summary: string
      activity: Activity
      origin?: { id: string; profileId: string; revision: number; updatedAt: number; level: HandoffLevel }
      turns?: Omit<PreviewTurn, 'heading' | 'rows'>[]
      plan?: HistoryRow['plan']
    }
  }
}

function turnEnd(turn: PreviewTurn): TurnEndReason {
  switch (turn.stopReason) {
    case 'end_turn': return { kind: 'completed' }
    case 'cancelled': return { kind: 'aborted', reason: { kind: 'legacy' } }
    case 'max_tokens': return { kind: 'max-tokens' }
    case 'refusal': return { kind: 'blocked' }
    case 'error': return { kind: 'error', error: { code: 'UNKNOWN',
      message: turn.rows.find(row => row.kind === 'error')?.text || turn.heading } }
    default: return { kind: 'interrupted' }
  }
}

/** Reconstruct closed native steps, never live inbox items, tool invocations or authorizations. */
function history(view: AcpConversationView, level: HandoffLevel, preview: HandoffSelection): SessionEvent[] {
  const importedAt = Date.now()
  const messageId = () => randomUUID() as MessageId
  const { id, profileId, revision, updatedAt } = view
  const origin = { id, profileId, revision, updatedAt, level }
  const events: SessionEvent[] = []
  const next = () => events.length as SessionSeq
  for (const [index, selected] of preview.turns.entries()) {
    const turn = index + 1
    let time = Number.isSafeInteger(selected.at) ? selected.at : importedAt
    let position = { turn, step: 1 }
    let answered = false
    const input = (source: UserMessage['source'], text: string) => {
      events.push({ seq: next(), time, type: 'user/message', surfaceOp: 'append', data: {
        id: messageId(), role: 'user', source, content: [{ type: 'text', text }],
      } })
    }
    function context(activity: Activity, text: string, row?: HistoryRow) {
      input({ kind: 'acp-handoff', activity, form: 'notice', summary: summaryLine(text),
        ...(activity === 'origin' ? { origin, turns: preview.turns.map(({ heading, rows, ...facts }) => facts) } : {}),
        ...(row?.plan ? { plan: row.plan } : {}) }, text)
    }
    function assistant(content: ContentBlock[], part: 'fragment' | 'reply' | 'tool', partial = false) {
      const source = { kind: 'model' as const, provider: 'acp-handoff', model: 'acp-handoff', acpPart: part }
      events.push({ seq: next(), time, type: 'assistant/message', surfaceOp: 'append', data: { ...position,
        stream: [], ...(partial ? { interrupted: true } : {}), message: { id: messageId(), role: 'assistant',
          source, content },
      } })
      answered = true
    }
    events.push({ seq: next(), time, type: 'turn/start', data: { turn } })
    events.push({ seq: next(), time, type: 'step/start', data: position })
    if (index === 0) {
      // A continuation replaces the empty system head with the target workspace's own prompt.
      events.push({ seq: next(), time, type: 'system/message', surfaceOp: 'append', data: { ...position,
        message: { id: messageId(), role: 'system', source: { kind: 'system-prompt' }, content: [] } } })
      context('origin', `${preview.notice}\nACP · ${profileId} · ${id}`)
    }
    for (const row of selected.rows) {
      const rowTime = Number.isSafeInteger(row.at) ? Math.max(time, row.at) : time
      if (answered) {
        events.push({ seq: next(), time, type: 'step/end', data: position })
        position = { turn, step: position.step + 1 }
        answered = false
        events.push({ seq: next(), time: rowTime, type: 'step/start', data: position })
      }
      time = rowTime
      switch (row.kind) {
        case 'user':
        case 'steer': {
          const source = { kind: 'user' as const, acpPart: row.kind }
          input(source, row.text)
          break
        }
        case 'reply':
        case 'fragment':
          assistant([{ type: 'text', text: row.text }], row.kind,
            row.kind === 'fragment' && row === selected.rows.at(-1) && turnEnd(selected).kind !== 'completed')
          break
        case 'tool': {
          // This name has no executor. Pair each reviewed group locally, even when ACP reused an ID.
          const callId = randomUUID() as ToolCallId
          const tool = row.tool
          const name = 'acp_history'
          const result = row.text ? `${row.label}\n${row.text}` : row.label
          const args = JSON.stringify({ summary: summaryLine(result), action: tool.action, count: row.weight })
          assistant([{ type: 'tool-call', id: callId, name, arguments: args }], 'tool')
          events.push({ seq: next(), time, type: 'tool/call', data: { ...position, callId, name, arguments: args } })
          events.push({ seq: next(), time, type: 'tool/result', surfaceOp: 'append', data: { ...position,
            meta: { ...tool, count: row.weight, files: row.files ?? [] },
            message: { id: messageId(), role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
              isError: row.role === 'problem', content: [{ type: 'text', text: result }] },
          } })
          break
        }
        default:
          context(row.kind, `${row.label} · ${row.text}`, row)
      }
    }
    if (selected.endedAt !== undefined && Number.isSafeInteger(selected.endedAt)) time = Math.max(time, selected.endedAt)
    if (!selected.rows.some(row => row.kind === 'reply')) context('outcome', selected.heading)
    events.push({ seq: next(), time, type: 'step/end', data: position })
    events.push({ seq: next(), time, type: 'turn/end', data: { turn, reason: turnEnd(selected) } })
  }
  events.push({ seq: next(), time: importedAt, type: 'session/title', data: {
    title: nativeTitle(view.title), messageSeqs: [], source: { kind: 'user' },
  } })
  return events
}

export async function createNativeHandoff(ctx: Context, read: () => AcpConversationView | undefined,
  input: Handoff, signal: AbortSignal): Promise<Result> {
  const registry = ctx.get('workspaceRegistry')
  const agents = ctx.get('agents')
  if (!registry || !agents || !ctx.get('sessionPersistence')) return { ok: false, code: 'handoff-unavailable' }
  const workspaceId = input.workspaceId as Parameters<typeof registry.get>[0]
  const workspace = registry.get(workspaceId)
  if (!workspace || workspace.path !== input.workspacePath
    || await realpath(workspace.path).catch(() => null) !== workspace.path
    || !await stat(workspace.path).then(s => s.isDirectory(), () => false)
    || registry.get(workspaceId) !== workspace) return { ok: false, code: 'invalid-workspace' }

  const view = read()
  const preview = view && view.id === input.id && reviewedHistory(view, input)
  if (!view || !preview) return { ok: false, code: 'stale-preview' }
  signal.throwIfAborted()
  const id = `session-${randomUUID()}` as SessionId
  const handle = await agents.create({ sessionId: id, meta: { cwd: workspace.path },
    seed: history(view, input.level, preview), signal })
  try {
    await handle.dispose()
  } catch {
    // Creation published a durable seed. A teardown failure must not invite a second import.
    ctx.logger.warn(`acp-agents: could not release the new agent for ${id}`)
  }
  try {
    await workspace.attachSession(id)
    return { ok: true, id, attached: true }
  } catch {
    // Persistence has no rollback. Return the stored identity so opening it won't repeat the import.
    ctx.logger.warn(`acp-agents: stored ${id} but could not attach it to the workspace`)
    return { ok: true, id, attached: false }
  }
}
