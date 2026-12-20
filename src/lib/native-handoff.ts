import { createHash, randomUUID } from 'node:crypto'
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
import type { AcpConversationView, AcpTakeover } from './session-protocol.js'

const confirmation = {
  confirmed: z.literal(true),
  id: z.string().min(1),
  revision: z.int().nonnegative(),
  level: z.enum(['brief', 'summary', 'detailed']),
  notice: z.string().min(1).max(2048),
  // Only compare this untrusted echo. The seed is built exclusively from the Host's own selection.
  turns: z.array(z.unknown()).min(1).max(handoffLimits.detailed),
  workspaceId: z.string().min(1),
  workspacePath: z.string().min(1),
}

export const handoffSchema = z.discriminatedUnion('mode', [
  z.strictObject({ ...confirmation, mode: z.literal('copy') }),
  z.strictObject({ ...confirmation, mode: z.literal('branch'), cutId: z.string().min(1) }),
  z.strictObject({ ...confirmation, mode: z.literal('takeover') }),
])

type Handoff = z.infer<typeof handoffSchema>
export type TakeoverInput = Extract<Handoff, { mode: 'takeover' }>
type IndependentInput = Exclude<Handoff, TakeoverInput>
type Refusal = { ok: false; code: 'invalid-workspace' | 'stale-preview' | 'handoff-unavailable'
  | 'takeover-busy' | 'takeover-pending' | 'takeover-conflict' }
type Locale = AcpTakeover['locale']
type Destination = Pick<AcpTakeover, 'workspaceId' | 'workspacePath'>
type Policy = Destination & Pick<AcpTakeover, 'level' | 'locale'>
type TakeoverSeed = Policy & Pick<AcpTakeover, 'operationId' | 'targetId' | 'createdAt'>
type Transfer = { mode: 'copy'; level: HandoffLevel } | { mode: 'branch'; level: HandoffLevel; cutId: string }
  | ({ mode: 'takeover'; version: 1 } & TakeoverSeed)

// The first line is a fixed localized notice, never a path supplied by the browser.
const languages: readonly Locale[] = ['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru']
const locales = new Map<Locale, typeof en.session>()
function labelsFor(locale: Locale): typeof en.session {
  const labels = locales.get(locale)
    ?? JSON.parse(readFileSync(new URL(`../locale/${locale}.json`, import.meta.url), 'utf8')).session
  locales.set(locale, labels)
  return labels
}

function selection(view: AcpConversationView, level: HandoffLevel, labels: typeof en.session, cutId?: string) {
  return selectHandoff(view, level, (key, params) =>
    labels[key].replace(/\{(\w+)\}/g, (_, name) => String(params?.[name])), cutId)
}

function reviewedHistory(view: AcpConversationView, input: Handoff) {
  const { id, notice, turns, level, revision } = input
  if (!input.confirmed || view.id !== id || view.revision !== revision) return
  for (const locale of languages) {
    const labels = labelsFor(locale)
    if (!notice.startsWith(`${labels.handoffSource}\n`)) continue
    const preview = selection(view, level, labels, input.mode === 'branch' ? input.cutId : undefined)
    if (!preview.turns.length || (input.mode === 'branch' && preview.turns.at(-1)?.anchorId !== input.cutId)) return
    // The wire format omits absent optional properties.
    if (preview.notice === notice && isDeepStrictEqual(JSON.parse(JSON.stringify(preview.turns)), turns)) return { preview, locale }
  }
}

function nativeTitle(title: string, mode: Transfer['mode']): string {
  const name = title.replace(/\s+/g, ' ').trim()
  if (!name) return 'ACP'
  let result = mode === 'takeover' ? '' : 'ACP · '
  for (const char of name) {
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
      origin?: Pick<AcpConversationView, 'id' | 'profileId' | 'revision' | 'updatedAt'> & Transfer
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

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Reconstruct closed native steps, never live inbox items, tool invocations or authorizations. */
function history(view: AcpConversationView, transfer: Transfer, preview: HandoffSelection, importedAt: number): SessionEvent[] {
  // A retry, including in a fresh process, must reproduce even the message and tool-pair identities.
  let serial = 0
  const nextId = () => transfer.mode === 'takeover'
    ? digest(`${transfer.operationId}:${serial++}`).slice(0, 32) : randomUUID()
  const messageId = () => nextId() as MessageId
  const { id, profileId, revision, updatedAt } = view
  const origin = { id, profileId, revision, updatedAt, ...transfer }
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
          const callId = nextId() as ToolCallId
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
  // The current title may describe a later turn. A branch names only the reviewed cut-point excerpt.
  const title = transfer.mode === 'branch' ? preview.turns.at(-1)?.rows[0]?.text ?? '' : view.title
  events.push({ seq: next(), time: importedAt, type: 'session/title', data: {
    title: nativeTitle(title, transfer.mode), messageSeqs: [], source: { kind: 'user' },
  } })
  return events
}

function services(ctx: Context) {
  const registry = ctx.get('workspaceRegistry')
  const agents = ctx.get('agents')
  const persistence = ctx.get('sessionPersistence')
  return registry && agents && persistence ? { registry, agents, persistence } : undefined
}

type Host = NonNullable<ReturnType<typeof services>>

async function checkedWorkspace(registry: Host['registry'], input: Destination) {
  const workspaceId = input.workspaceId as Parameters<typeof registry.get>[0]
  const workspace = registry.get(workspaceId)
  if (!workspace || workspace.id !== workspaceId || workspace.path !== input.workspacePath
    || await realpath(workspace.path).catch(() => null) !== workspace.path
    || !await stat(workspace.path).then(s => s.isDirectory(), () => false)
    || registry.get(workspaceId) !== workspace) return
  return workspace
}

function sameWorkspace(view: AcpConversationView, target: Destination) {
  return view.cwd === target.workspacePath && (view.workspaceId === undefined || view.workspaceId === target.workspaceId)
}

function unsettled(view: AcpConversationView) {
  // Legacy closed turns can lack endedAt. A historical tool may also have no recorded outcome.
  return view.status === 'starting' || view.status === 'running' || view.cancelling || view.pendingPermission
    || !!view.pendingPermissions?.length || view.entries.some(entry =>
      (entry.kind === 'permission' && entry.status === 'pending')
      || ((entry.kind === 'assistant' || entry.kind === 'thought') && entry.streaming))
}

async function publish(ctx: Context, agents: Context['agents'], options: Parameters<Context['agents']['create']>[0]) {
  const handle = await agents.create(options)
  try {
    await handle.dispose()
  } catch {
    // Creation flushed the seed before publication. A teardown failure must not invite a second import.
    ctx.logger.warn(`acp-agents: could not release the new agent for ${options.sessionId}`)
  }
}

export async function createNativeHandoff(ctx: Context, read: () => AcpConversationView | undefined,
  input: IndependentInput, signal: AbortSignal): Promise<{ ok: true; id: SessionId; attached: boolean } | Refusal> {
  if (input.mode !== 'copy' && input.mode !== 'branch') return { ok: false, code: 'stale-preview' }
  const host = services(ctx)
  if (!host) return { ok: false, code: 'handoff-unavailable' }
  const workspace = await checkedWorkspace(host.registry, input)
  if (!workspace) return { ok: false, code: 'invalid-workspace' }

  const view = read()
  if (view?.takeover) return { ok: false, code: 'takeover-pending' }
  if (view && input.mode === 'copy' && unsettled(view)) return { ok: false, code: 'takeover-busy' }
  const reviewed = view && reviewedHistory(view, input)
  if (!view || !reviewed) return { ok: false, code: 'stale-preview' }
  signal.throwIfAborted()
  const id = `session-${randomUUID()}` as SessionId
  const source: Transfer = input.mode === 'branch' ? { mode: 'branch', cutId: input.cutId, level: input.level }
    : { mode: 'copy', level: input.level }
  await publish(ctx, host.agents, { sessionId: id, meta: { cwd: workspace.path },
    seed: history(view, source, reviewed.preview, Date.now()), signal })
  try {
    await workspace.attachSession(id)
    return { ok: true, id, attached: true }
  } catch {
    // Persistence has no rollback. Return the stored identity so opening it won't repeat the import.
    ctx.logger.warn(`acp-agents: stored ${id} but could not attach it to the workspace`)
    return { ok: true, id, attached: false }
  }
}

/** Pick an identity once, before recording the operation. No session is created or reserved here. */
export async function nativeCandidate(ctx: Context, id: string): Promise<string> {
  if (z.uuid().safeParse(id).success) {
    const candidate = `session-${id}` as SessionId
    const persistence = ctx.get('sessionPersistence')
    if (!persistence) throw Error('handoff-unavailable')
    if (await persistence.stat(candidate) === undefined) return candidate
  }
  return `session-${randomUUID()}`
}

function takeoverSeed(view: AcpConversationView, preview: HandoffSelection, operation: TakeoverSeed) {
  const { level, locale, workspaceId, workspacePath, operationId, targetId, createdAt } = operation
  return history(view, { mode: 'takeover', version: 1, level, locale, workspaceId, workspacePath,
    operationId, targetId, createdAt }, preview, createdAt)
}

// Pin both representations before the manager assigns the operation's IDs and timestamp. This catches
// changes in selection, translations or conversion across a restart without saving another transcript.
function previewDigest(view: AcpConversationView, preview: HandoffSelection, policy: Policy) {
  const seed = takeoverSeed(view, preview, { ...policy, operationId: '', targetId: '', createdAt: 0 })
  return digest(JSON.stringify([preview, seed]))
}

export async function prepareTakeover(ctx: Context, view: AcpConversationView, input: TakeoverInput,
  signal: AbortSignal): Promise<{ ok: true; locale: Locale; previewDigest: string } | Refusal> {
  if (input.mode !== 'takeover' || view.id !== input.id || view.revision !== input.revision) {
    return { ok: false, code: 'stale-preview' }
  }
  if (view.takeover) return { ok: false, code: 'takeover-pending' }
  if (unsettled(view)) return { ok: false, code: 'takeover-busy' }
  const host = services(ctx)
  if (!host || !host.persistence.stat || !host.persistence.open) return { ok: false, code: 'handoff-unavailable' }
  if (!sameWorkspace(view, input) || !await checkedWorkspace(host.registry, input)) {
    return { ok: false, code: 'invalid-workspace' }
  }
  signal.throwIfAborted()
  const reviewed = reviewedHistory(view, input)
  if (!reviewed) return { ok: false, code: 'stale-preview' }
  const { preview, locale } = reviewed
  return { ok: true, locale, previewDigest: previewDigest(view, preview, { ...input, locale }) }
}

/** Only the durable log can prove completion. SessionData read views can synthesize missing turn closers. */
async function storedPrefixMatches(persistence: Context['sessionPersistence'], operation: AcpTakeover,
  seed: readonly SessionEvent[]): Promise<boolean> {
  const reader = await persistence.open(operation.targetId as SessionId, 'read')
  try {
    const { header } = reader
    if (header.id !== operation.targetId || header.cwd !== operation.workspacePath
      || header.isSeeded !== false || header.parentSession !== undefined || header.origin !== undefined) return false
    const { events } = await reader.read(0, seed.length + 1)
    // DSH closes every non-empty, non-fork constructor seed with this marker before publication.
    const marker = events[seed.length]
    return marker?.type === 'session/end-seed' && marker.seq === seed.length && isDeepStrictEqual(marker.data, {})
      && isDeepStrictEqual(events.slice(0, seed.length), seed)
  } finally {
    await reader.close()
  }
}

/** The manager serializes this with cancellation and freezes the source before the first native write. */
export async function commitTakeover(ctx: Context, view: AcpConversationView, operation: AcpTakeover,
  signal: AbortSignal, onVerified?: () => Promise<void>): Promise<{ ok: true; id: SessionId; attached: true } | Refusal> {
  const host = services(ctx)
  if (!host || !host.persistence.stat || !host.persistence.open) return { ok: false, code: 'handoff-unavailable' }
  if (operation.version !== 1 || !languages.includes(operation.locale) || view.revision !== operation.revision) {
    return { ok: false, code: 'stale-preview' }
  }
  if (unsettled(view)) return { ok: false, code: 'takeover-busy' }
  const { persistence, registry, agents } = host
  const workspace = await checkedWorkspace(registry, operation)
  if (!workspace || !sameWorkspace(view, operation)) return { ok: false, code: 'invalid-workspace' }
  const preview = selection(view, operation.level, labelsFor(operation.locale))
  if (!preview.turns.length || previewDigest(view, preview, operation) !== operation.previewDigest) {
    return { ok: false, code: 'stale-preview' }
  }
  const seed = takeoverSeed(view, preview, operation)
  const id = operation.targetId as SessionId
  try {
    if (await persistence.stat(id) === undefined) {
      if (operation.phase !== 'pending' || operation.historyVerified || workspace.sessionIds.includes(id)) {
        return { ok: false, code: 'takeover-conflict' }
      }
      if (registry.get(workspace.id) !== workspace) return { ok: false, code: 'invalid-workspace' }
      if (signal.aborted) return { ok: false, code: 'takeover-pending' }
      // A cancelled create can still finish storage asynchronously. Once started, drain this attempt
      // before releasing the manager's lock, including when the requesting browser disconnects.
      try {
        await publish(ctx, agents, { sessionId: id, meta: { cwd: workspace.path }, seed })
      } catch {
        // Setup can fail after the seed was flushed. Inspect the original target before deciding.
        if (await persistence.stat(id) === undefined) return { ok: false, code: 'takeover-pending' }
      }
    }
    if (!await storedPrefixMatches(persistence, operation, seed)) return { ok: false, code: 'takeover-conflict' }
    if (operation.phase === 'pending' && !operation.historyVerified) await onVerified?.()
    if (registry.get(workspace.id) !== workspace) return { ok: false, code: 'invalid-workspace' }
    if (!workspace.sessionIds.includes(id)) await workspace.attachSession(id)
    if (registry.get(workspace.id) !== workspace || !workspace.sessionIds.includes(id)) {
      return { ok: false, code: 'takeover-pending' }
    }
    return { ok: true, id, attached: true }
  } catch (error) {
    if (error instanceof Error && (error.name === 'SessionPersistenceCorruptionError' || error.name === 'SessionFormatUnsupportedError')) {
      return { ok: false, code: 'takeover-conflict' }
    }
    return { ok: false, code: 'takeover-pending' }
  }
}

export async function canCancelTakeover(ctx: Context, operation: AcpTakeover): Promise<boolean> {
  if (operation.phase !== 'pending' || operation.historyVerified) return false
  try {
    const persistence = ctx.get('sessionPersistence')
    const registry = ctx.get('workspaceRegistry')
    if (!persistence || !registry) return false
    const workspace = await checkedWorkspace(registry, operation)
    const id = operation.targetId as SessionId
    return !!workspace && await persistence.stat(id) === undefined
      && registry.get(workspace.id) === workspace && !workspace.sessionIds.includes(id)
  } catch {
    return false
  }
}
