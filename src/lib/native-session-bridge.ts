/**
 * Bridges interactive ACP session state onto real DSH native v4 `Session`s.
 *
 * Responsibilities:
 * - Create and attach native `Session` records (`session-<uuid>`) immediately on
 *   conversation creation by mounting an ACP-owned `AgentHandle` via `agents.create`
 *   / `agents.resume`, then attaching the session via `workspace.attachSession`.
 * - Stream reasoning and assistant text live over `agent/assistant-stream` without
 *   running a DSH `Agent`, committing durable `assistant/message` events at tool
 *   boundaries, steering injections, and turn settlement.
 * - Emit strictly V4-valid tool lifecycles (`assistant/message` advertising the exact
 *   matching `{ type: 'tool-call', id, name, arguments }`, then `tool/call`, then
 *   `tool/result` before `step/end`) mapped to DSH's native Read/Diff/Terminal cards.
 * - Borrow live `Agent`-owned sessions promoted by `WebController.follow` without
 *   taking over disposal, and dispose ACP-owned `AgentHandle`s right before
 *   `sessionController.resolveAgent` on takeover so DSH resumes cleanly in place.
 *
 * @module @miorin/dsh-acp-agents/native-session-bridge
 */

import { randomUUID } from 'node:crypto'
import { extname, isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  AcpError,
  isRecord,
  type ExtractedToolFields,
} from './acp-client.js'
import {
  parseRawQuestionToolInput,
  type DshLoggedAnswer,
  type DshLoggedQuestion,
} from './dsh/elicitation-log.js'
import { splitTurnUsageForContext, type NativeTokenUsage } from './dsh/token-usage.js'
import type { AcpPlanItem, AcpPromptAttachment, AcpToolDiff, AcpToolStatus, AcpWakeMeta } from './session-protocol.js'

const CORDIS_ROOT = Symbol.for('cordis.root')

const LANG_BY_EXT: Readonly<Record<string, string>> = {
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.mts': 'ts',
  '.cts': 'ts',
  '.js': 'js',
  '.jsx': 'jsx',
  '.mjs': 'js',
  '.cjs': 'js',
  '.json': 'json',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.md': 'markdown',
  '.css': 'css',
  '.html': 'html',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.sh': 'bash',
  '.zsh': 'bash',
  '.sql': 'sql',
}

interface NativeSessionEventLike {
  readonly type: string
  readonly seq: number
  readonly data?: Record<string, unknown>
}

interface NativeSessionLike {
  readonly id: string
  readonly cwd?: string
  readonly header?: {
    readonly createdAt: number
    readonly cwd?: string
    readonly origin?: string
    readonly parentSession?: string
  }
  readonly events?: readonly NativeSessionEventLike[]
  append(events: readonly unknown[]): readonly NativeSessionEventLike[]
}

interface NativeSessionListMetadata {
  readonly blank?: boolean
  readonly lastPromptAt?: number
}

interface NativeSessionQueryService {
  getListMetadata?(session: NativeSessionLike): NativeSessionListMetadata
}

interface NativeSessionProjectionsService {
  summaryKeys?(): Iterable<string>
  getProjections?(
    session: NativeSessionLike,
    keys: Iterable<string>,
  ): { readonly asOfSeq: number; readonly values: Readonly<Record<string, unknown>> } | { readonly error: unknown }
}

interface NativeSessionStoreService {
  get(sessionId: string): NativeSessionLike | undefined
  flush(session: NativeSessionLike): Promise<void>
}

interface NativeWorkspaceLike {
  readonly id?: string
  readonly defaultEnvironmentId?: string
  readonly sessionIds?: readonly string[]
  attachSession(sessionId: string): Promise<void>
}

type NativePromptAdmissionPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mediaType: string; readonly data: string; readonly name?: string }

interface NativeAttachmentService {
  admitPromptContent?(content: readonly NativePromptAdmissionPart[]): Promise<readonly Record<string, unknown>[]>
}

interface NativeWorkspaceRegistryService {
  get?(id: string): NativeWorkspaceLike | undefined
  list?(): readonly NativeWorkspaceLike[]
  readonly environments?: {
    mainDirectory?(id: string): string
  }
}

interface NativeSessionControllerService {
  resolveAgent(sessionId: string): Promise<unknown>
}

interface NativeAgentLike {
  readonly id: string
  readonly ctx?: Context
  readonly session: NativeSessionLike
}

interface NativeAgentPresetsService {
  resolve?(id?: string): Promise<{ readonly id: string; readonly broken?: string }>
  presetForSession?(session: NativeSessionLike): string | null
  composedPreset?(ctx: Context): string | undefined
  select?(agent: NativeAgentLike, agentPreset: string): Promise<string>
}

interface NativeAgentHandleLike {
  readonly agent: NativeAgentLike
  dispose(): Promise<void>
}

interface NativeAgentDefaultModelService {
  currentSelection?(): {
    readonly provider?: string
    readonly model?: string
    readonly reasoningEffort?: unknown
  }
}

interface NativeFsService {
  resolve?(path: string): Promise<string>
  processPath?(resolved: string): string
}

interface NativeAgentsService {
  get?(sessionId: string): NativeAgentLike | undefined
  turnBoundaryOf?(session: NativeSessionLike): { readonly lastTurn?: number | null } | undefined
  create?(options: {
    readonly sessionId?: string
    readonly agentOptions?: Record<string, unknown>
    readonly meta?: { readonly cwd?: string }
  }): Promise<NativeAgentHandleLike>
  resume?(options: {
    readonly resumeSessionId: string
    readonly agentOptions?: Record<string, unknown>
  }): Promise<NativeAgentHandleLike>
}

interface NativeWorkingDirectoryService {
  get?(target: unknown): string | undefined
}

interface NativeHandle {
  readonly sessionId: string
  readonly session: NativeSessionLike
  readonly dispose?: () => Promise<void>
  readonly borrowed: boolean
  readonly cwd: string
  lastContextKey?: string
}

type BufferedBlock =
  | { readonly type: 'reasoning'; text: string }
  | { readonly type: 'text'; text: string; messageId?: string }

interface ToolState {
  readonly acpToolCallId: string
  readonly dshCallId: string
  name: string
  arguments: string
  title: string
  toolName?: string
  toolKind?: string
  command?: string
  output?: string
  exitCode?: number | null
  diffs?: AcpToolDiff[]
  locations?: { readonly path: string; readonly line?: number }[]
  rawInput?: unknown
  detail?: string
  status?: AcpToolStatus
  advertised: boolean
  resultReady: boolean
  settled: boolean
  filePath?: string
  offset?: number
  limit?: number
  advertisedQuestions?: readonly DshLoggedQuestion[]
  advertisedTodos?: readonly LoggedTodoItem[]
  questionAnswers?: DshLoggedAnswer[]
  questionVerdict?: 'accepted' | 'declined' | 'cancelled'
  sawAcpToolUpdate?: boolean
  cwd: string
}

interface LoggedTodoItem {
  readonly content: string
  readonly status: 'pending' | 'in_progress' | 'completed'
}

type ElicitationOutcome =
  | {
      readonly kind: 'accepted'
      readonly questions: readonly DshLoggedQuestion[]
      readonly answers: readonly DshLoggedAnswer[]
    }
  | {
      readonly kind: 'declined' | 'cancelled'
      readonly questions: readonly DshLoggedQuestion[]
    }

type ElicitationBinding =
  | { readonly kind: 'tool'; readonly acpToolCallId: string }
  | {
      readonly kind: 'deferred'
      readonly acpToolCallId: string
      readonly dshCallId: string
      readonly questions: readonly DshLoggedQuestion[]
      outcome?: ElicitationOutcome
    }

interface TurnState {
  readonly turn: number
  step: number
  readonly profileId: string
  model: string
  readonly cwd: string
  attemptId?: string
  revision: number
  chunkIndex: number
  streamStarted: boolean
  activeBlockIndex: number
  activeBlockType?: 'reasoning' | 'text'
  blocks: BufferedBlock[]
  stepSettledTools: boolean
  stepHasAssistantMessage: boolean
  openToolIds: Set<string>
  pendingResults: ToolState[]
  pendingSteers: { readonly text: string; readonly content?: readonly Record<string, unknown>[] }[]
  pendingDeferredElicitations: string[]
  lastWrittenTodosKey?: string
  readonly elicitationBindings: Map<string, ElicitationBinding>
  readonly tools: Map<string, ToolState>
  closed: boolean
}

export type NativeTurnEndReason =
  | { readonly kind: 'completed' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'max-tokens' }
  | { readonly kind: 'interrupted' }
  | { readonly kind: 'error'; readonly message: string; readonly code?: string }

export interface CreateNativeSessionInput {
  /** Recheck after async admission and mounting, before appending any turn events. */
  readonly beforeTurn?: () => void
  readonly sessionId: string
  readonly cwd: string
  readonly workspaceId?: string
  readonly title: string
  readonly prompt: string
  readonly attachments?: readonly AcpPromptAttachment[]
  readonly profileId: string
  readonly model?: string
}

export interface OpenNativeTurnInput {
  readonly beforeTurn?: () => void
  readonly sessionId: string
  readonly cwd: string
  readonly profileId: string
  readonly model?: string
  readonly prompt?: string
  readonly attachments?: readonly AcpPromptAttachment[]
  readonly wake?: AcpWakeMeta
  readonly title?: string
}

function normalizeModelId(model: string | undefined): string | undefined {
  if (typeof model !== 'string') return undefined
  const trimmed = model.trim()
  return trimmed !== '' ? trimmed : undefined
}

function getService<T>(ctx: Pick<Context, 'get'>, name: string): T | undefined {
  return (ctx as { get?: (key: string) => unknown }).get?.(name) as T | undefined
}

function emitEvent(ctx: Pick<Context, 'emit'>, event: string, ...args: unknown[]): void {
  const emit = (ctx as { emit?: (name: string, ...rest: unknown[]) => unknown }).emit
  if (typeof emit === 'function') {
    emit.call(ctx, event, ...args)
  }
}

function extractFirstUserPrompt(session: NativeSessionLike | undefined): string | undefined {
  const events = session?.events
  if (!Array.isArray(events)) return undefined
  for (const event of events) {
    if (event.type !== 'user/message') continue
    const source = isRecord(event.data?.source) ? event.data.source : undefined
    if (source !== undefined && ('acpSteer' in source || 'acpWake' in source)) continue
    const content = event.data?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        return block.text
      }
    }
  }
  return undefined
}

function foldLastTurn(session: NativeSessionLike): number {
  const events = session.events
  if (!Array.isArray(events)) return 0
  let last = 0
  for (const event of events) {
    if ((event.type === 'turn/start' || event.type === 'turn/end') && typeof event.data?.turn === 'number') {
      if (event.data.turn > last) last = event.data.turn
    }
  }
  return last
}

function hasSystemHead(session: NativeSessionLike): boolean {
  const events = session.events
  if (!Array.isArray(events)) return false
  return events.some(event => event.type === 'system/message')
}

function formatAttachmentFallback(attachment: AcpPromptAttachment): string {
  if (attachment.type === 'image') {
    return attachment.name !== undefined && attachment.name !== ''
      ? `[Image: ${attachment.name} (${attachment.mediaType})]`
      : `[Image: ${attachment.mediaType}]`
  }
  const location = attachment.path?.trim() || attachment.uri?.trim()
  return location
    ? `[File: ${attachment.name}] (${location})`
    : `[File: ${attachment.name}]`
}

function normalizeTodoStatus(raw: string, allowSkippedAsCompleted = false): 'pending' | 'in_progress' | 'completed' {
  const lowered = raw.trim().toLowerCase()
  if (lowered === 'completed' || lowered === 'done' || lowered === 'finished' || (allowSkippedAsCompleted && lowered === 'skipped')) {
    return 'completed'
  }
  if (lowered === 'in_progress' || lowered === 'in-progress' || lowered === 'running' || lowered === 'active') {
    return 'in_progress'
  }
  return 'pending'
}

const TODO_TOOL_NAMES = new Set([
  'update_steps',
  'todo_write',
  'todowrite',
  'update_plan',
  'write_todos',
  'update todo list',
])

const FILE_PATH_KEYS = ['file_path', 'path', 'filePath', 'Path', 'target_file', 'file', 'notebook_path'] as const
const STANDARD_TOOL_KINDS = new Set([
  'read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other',
])

function isEmptyRecordInput(rawInput: unknown): boolean {
  return isRecord(rawInput) && Object.keys(rawInput).length === 0
}

function parseTodoToolInput(
  title: string,
  toolName: string | undefined,
  rawInput: unknown,
): readonly LoggedTodoItem[] | undefined {
  const normalizedName = toolName?.trim().toLowerCase()
  const normalizedTitle = title.trim().toLowerCase()
  const nameMatched = (normalizedName !== undefined && TODO_TOOL_NAMES.has(normalizedName))
    || TODO_TOOL_NAMES.has(normalizedTitle)

  let rawEntries: unknown
  if (isRecord(rawInput)) {
    if (Array.isArray(rawInput.steps)) rawEntries = rawInput.steps
    else if (Array.isArray(rawInput.todos)) rawEntries = rawInput.todos
    else if (Array.isArray(rawInput.plan)) rawEntries = rawInput.plan
  } else if (nameMatched && Array.isArray(rawInput)) {
    rawEntries = rawInput
  }

  if (!Array.isArray(rawEntries)) return undefined
  // Reject record inputs carrying `steps`/`todos`/`plan` without matching name unless the item shape is unambiguous.
  if (!nameMatched && isRecord(rawInput) && !Array.isArray(rawInput.steps) && !Array.isArray(rawInput.todos)) {
    return undefined
  }

  const seen = new Set<string>()
  const todos: LoggedTodoItem[] = []
  for (const item of rawEntries) {
    if (!isRecord(item)) return undefined
    const rawText = typeof item.content === 'string' ? item.content
      : typeof item.title === 'string' ? item.title
        : typeof item.step === 'string' ? item.step
          : typeof item.text === 'string' ? item.text
            : typeof item.description === 'string' ? item.description
              : undefined
    const base = rawText?.trim()
    if (base === undefined || base === '') return undefined
    let content = base
    if (seen.has(content)) {
      let suffix = 2
      while (seen.has(`${base} (${String(suffix)})`)) suffix += 1
      content = `${base} (${String(suffix)})`
    }
    seen.add(content)
    const rawStatus = typeof item.status === 'string' ? item.status : 'pending'
    todos.push({ content, status: normalizeTodoStatus(rawStatus, true) })
  }
  return todos
}

function synthesizeInputDiffs(filePath: string, rawInput: unknown): AcpToolDiff[] | undefined {
  if (!isRecord(rawInput)) return undefined
  const pairs: readonly (readonly [string, string])[] = [
    ['old_string', 'new_string'],
    ['old_str', 'new_str'],
    ['oldText', 'newText'],
    ['Target', 'Replacement'],
  ]
  for (const [oldKey, newKey] of pairs) {
    const oldVal = rawInput[oldKey]
    const newVal = rawInput[newKey]
    if (typeof oldVal === 'string' && typeof newVal === 'string') {
      return [{ path: filePath, oldText: oldVal === '' ? null : oldVal, newText: newVal }]
    }
  }
  const rawEdits = Array.isArray(rawInput.Edits) ? rawInput.Edits
    : Array.isArray(rawInput.edits) ? rawInput.edits
      : undefined
  if (rawEdits !== undefined && rawEdits.length > 0) {
    const hunks: AcpToolDiff[] = []
    for (const entry of rawEdits) {
      if (!isRecord(entry)) return undefined
      let matched = false
      for (const [oldKey, newKey] of [['Target', 'Replacement'], ['oldText', 'newText'], ['old_string', 'new_string']] as const) {
        const oldVal = entry[oldKey]
        const newVal = entry[newKey]
        if (typeof oldVal === 'string' && typeof newVal === 'string') {
          hunks.push({ path: filePath, oldText: oldVal === '' ? null : oldVal, newText: newVal })
          matched = true
          break
        }
      }
      if (!matched) return undefined
    }
    return hunks
  }
  return undefined
}

function inferEffectiveToolKind(
  toolKind: string | undefined,
  toolName: string | undefined,
  title: string,
): string | undefined {
  const loweredKind = toolKind?.trim().toLowerCase()
  if (loweredKind !== undefined && loweredKind !== 'other' && STANDARD_TOOL_KINDS.has(loweredKind)) {
    return loweredKind
  }
  const candidate = (toolName ?? title).trim().toLowerCase()
  if (candidate === 'update_focus' || candidate === 'think' || candidate === 'thinking') return 'think'
  if (
    candidate === 'exit_plan_mode'
    || candidate === 'exitplanmode'
    || candidate === 'enter_plan_mode'
    || candidate === 'enterplanmode'
    || candidate === 'switch_mode'
  ) {
    return 'switch_mode'
  }
  if (candidate === 'delete_file' || candidate === 'remove_file') return 'delete'
  if (candidate === 'move_file' || candidate === 'rename_file') return 'move'
  return loweredKind !== undefined && STANDARD_TOOL_KINDS.has(loweredKind) ? loweredKind : toolKind
}

function resolveFilePath(raw: string | undefined, cwd: string): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const trimmed = raw.trim()
  return isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed)
}

function rawInputString(rawInput: unknown, keys: readonly string[]): string | undefined {
  if (!isRecord(rawInput)) return undefined
  for (const key of keys) {
    const value = rawInput[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

function rawInputExactString(rawInput: unknown, keys: readonly string[]): string | undefined {
  if (!isRecord(rawInput)) return undefined
  for (const key of keys) {
    const value = rawInput[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

function rawInputNumber(rawInput: unknown, keys: readonly string[]): number | undefined {
  if (!isRecord(rawInput)) return undefined
  for (const key of keys) {
    const value = rawInput[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value)
  }
  return undefined
}

function langForPath(filePath: string): string | undefined {
  const ext = extname(filePath).toLowerCase()
  return LANG_BY_EXT[ext]
}

function stripReadEnvelope(text: string): string {
  const trimmed = text.trim()
  const match = trimmed.match(/^<content>(?:\r?\n)?([\s\S]*?)(?:\r?\n)?<\/content>$/)
  return match ? match[1]! : text
}

function buildReadPayload(filePath: string, offset: number | undefined, text: string): {
  readonly meta: Record<string, unknown>
  readonly body: string
} {
  const startOffset = offset !== undefined && offset >= 1 ? offset : 1
  const clean = stripReadEnvelope(text)
  const rawLines = clean === '' ? [] : clean.split(/\r?\n/)
  // Adopt embedded line numbers only when every line matches and numbers strictly ascend.
  let previous = 0
  let embeddedValid = rawLines.length > 0
  const embedded: { number: number; text: string }[] = []
  for (const line of rawLines) {
    const tabMatch = line.match(/^(\d+)\t([\s\S]*)$/)
    if (!tabMatch) {
      embeddedValid = false
      break
    }
    const num = Number(tabMatch[1])
    if (!Number.isSafeInteger(num) || num < 1 || num <= previous) {
      embeddedValid = false
      break
    }
    previous = num
    embedded.push({ number: num, text: tabMatch[2]! })
  }
  const numbered = embeddedValid
    ? embedded
    : rawLines.map((line, index) => ({ number: startOffset + index, text: line }))
  const lastNumber = numbered.at(-1)?.number ?? 0
  const lang = langForPath(filePath)
  const contentLines = numbered.map(line => `${line.number}\t${line.text}`).join('\n')
  const body = `<path>${filePath}</path>\n<type>file</type>\n<content>\n${contentLines}\n</content>`
  const meta: Record<string, unknown> = {
    path: filePath,
    offset: numbered[0]?.number ?? startOffset,
    lines: numbered,
    totalLines: Math.max(numbered.length, lastNumber),
    ...lang === undefined ? {} : { lang },
  }
  return { meta, body }
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return '{}'
  }
}

function toJsonSafe(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return undefined
  }
}

/**
 * Manages live DSH native `Session` write handles and emits strictly V4-valid
 * conversation events for interactive ACP sessions.
 *
 * When `sessions` or `agents.create` / `agents.resume` are absent (e.g. minimal
 * unit-test contexts), every operation degrades safely to a no-op.
 */
export class NativeSessionBridge {
  private readonly handles = new Map<string, NativeHandle>()
  private readonly turns = new Map<string, TurnState>()
  private readonly opening = new Map<string, Promise<NativeHandle | undefined>>()
  private readonly openingTurns = new Map<string, { promise: Promise<boolean>; pending: (() => void)[] }>()
  private readonly closing = new Map<string, Promise<void>>()

  constructor(private readonly ctx: Pick<Context, 'emit' | 'get' | 'logger'>) {}

  /** Whether native DSH session services are wired on this Host context. */
  get available(): boolean {
    return getService<NativeSessionStoreService>(this.ctx, 'sessions') !== undefined
      && this.hasAgentLifecycle(this.agentRegistry())
  }

  private agentRegistry(): NativeAgentsService | undefined {
    const rootCtx = (this.ctx as unknown as Readonly<Record<symbol, Context | undefined>>)[CORDIS_ROOT]
    return (rootCtx === undefined ? undefined : getService<NativeAgentsService>(rootCtx, 'agents'))
      ?? getService<NativeAgentsService>(this.ctx, 'agents')
  }

  private hasAgentLifecycle(
    agents: NativeAgentsService | undefined,
  ): agents is NativeAgentsService & Required<Pick<NativeAgentsService, 'create' | 'resume'>> {
    return typeof agents?.create === 'function' && typeof agents?.resume === 'function'
  }

  private liveAgentOptions(): Record<string, unknown> {
    const defaults = getService<NativeAgentDefaultModelService>(this.ctx, 'agentDefaultModel')
    if (typeof defaults?.currentSelection !== 'function') return {}
    return {
      get provider() { return defaults.currentSelection?.()?.provider },
      get model() { return defaults.currentSelection?.()?.model },
      get reasoningEffort() { return defaults.currentSelection?.()?.reasoningEffort },
    }
  }

  private async canonicalCwd(cwd: string): Promise<string> {
    const fs = getService<NativeFsService>(this.ctx, 'fs')
    if (typeof fs?.resolve !== 'function' || typeof fs?.processPath !== 'function') return cwd
    try {
      return fs.processPath(await fs.resolve(cwd))
    } catch {
      return cwd
    }
  }

  /** Whether a native turn is currently open in memory for `sessionId`. */
  hasOpenTurn(sessionId: string): boolean {
    const turn = this.turns.get(sessionId)
    return turn !== undefined && !turn.closed
  }

  private lastTurnOf(session: NativeSessionLike): number {
    const agents = getService<NativeAgentsService>(this.ctx, 'agents')
    const rawLast = agents?.turnBoundaryOf?.(session)?.lastTurn
    return typeof rawLast === 'number' && Number.isFinite(rawLast)
      ? Math.max(rawLast, foldLastTurn(session))
      : foldLastTurn(session)
  }

  /**
   * Inspect whether `sessionId` is a currently live blank native `Session`.
   * Only agentless blank sessions (`agents.get(sessionId) === undefined`) are
   * marked `adoptable: true` because a live `ReactLoopAgent` caches `phase.lastTurn = 0`.
   */
  peekBlankSession(sessionId: string): {
    readonly adoptable: boolean
    readonly cwd?: string
    readonly workspaceId?: string
  } | undefined {
    const sessions = getService<NativeSessionStoreService>(this.ctx, 'sessions')
    const live = sessions?.get(sessionId)
    if (live === undefined) return undefined
    if (this.hasOpenTurn(sessionId) || this.lastTurnOf(live) !== 0) return undefined

    const agents = getService<NativeAgentsService>(this.ctx, 'agents')
    const liveAgent = agents?.get?.(sessionId)
    const adoptable = liveAgent === undefined && !this.handles.has(sessionId)

    const workingDirectory = getService<NativeWorkingDirectoryService>(this.ctx, 'workingDirectory')
    let cwd: string | undefined
    if (typeof workingDirectory?.get === 'function') {
      for (const target of [liveAgent, liveAgent?.ctx, live]) {
        if (target === undefined) continue
        try {
          const candidate = workingDirectory.get(target)
          if (typeof candidate === 'string' && isAbsolute(candidate)) {
            cwd = candidate
            break
          }
        } catch { /* try next target */ }
      }
    }
    cwd ??= live.cwd ?? live.header?.cwd

    const registry = getService<NativeWorkspaceRegistryService>(this.ctx, 'workspaceRegistry')
    let workspaceId: string | undefined
    if (typeof registry?.list === 'function') {
      const owner = registry.list().find(entry => Array.isArray(entry.sessionIds) && entry.sessionIds.includes(sessionId))
      if (typeof owner?.id === 'string' && owner.id !== '') {
        workspaceId = owner.id
      }
    }

    return {
      adoptable,
      ...cwd === undefined ? {} : { cwd },
      ...workspaceId === undefined ? {} : { workspaceId },
    }
  }

  /** Look up the native DSH `callId` bound to an ACP tool call in the active turn, if advertised. */
  dshCallIdForTool(sessionId: string, acpToolCallId: string): string | undefined {
    const turn = this.turns.get(sessionId)
    if (turn === undefined || turn.closed) return undefined
    return turn.tools.get(acpToolCallId)?.dshCallId
  }

  /**
   * Admit user text and optional attachments into V4 `user/message.content` blocks.
   * Calls `ctx.attachments.admitPromptContent` with canonical base64 image payloads
   * when mounted; falls back to text summaries when absent (e.g. minimal mocks).
   */
  async admitUserContent(
    text: string,
    attachments?: readonly AcpPromptAttachment[],
  ): Promise<readonly Record<string, unknown>[]> {
    if (attachments === undefined || attachments.length === 0) {
      return [{ type: 'text', text }]
    }
    const service = getService<NativeAttachmentService>(this.ctx, 'attachments')
    const hasImages = attachments.some(attachment => attachment.type === 'image')
    if (hasImages && typeof service?.admitPromptContent === 'function') {
      const parts: NativePromptAdmissionPart[] = attachments.map(attachment => {
        if (attachment.type === 'image') {
          return {
            type: 'image',
            mediaType: attachment.mediaType,
            data: attachment.data,
            ...attachment.name === undefined ? {} : { name: attachment.name },
          }
        }
        return { type: 'text', text: formatAttachmentFallback(attachment) }
      })
      if (text !== '') parts.push({ type: 'text', text })
      return [...await service.admitPromptContent(parts)]
    }
    const blocks: Record<string, unknown>[] = attachments.map(attachment => ({
      type: 'text',
      text: formatAttachmentFallback(attachment),
    }))
    if (text !== '') blocks.push({ type: 'text', text })
    return blocks
  }

  private async mountOwnedHandle(
    sessionId: string,
    mode: 'create' | 'restore',
    cwd: string,
  ): Promise<NativeHandle> {
    const agents = this.agentRegistry()
    if (!this.hasAgentLifecycle(agents)) {
      throw new Error('agents lifecycle service is unavailable')
    }
    const resolvedInputCwd = mode === 'create' ? await this.canonicalCwd(cwd) : cwd
    const agentOptions = this.liveAgentOptions()
    const agentHandle = mode === 'create'
      ? await agents.create({ sessionId, agentOptions, meta: { cwd: resolvedInputCwd } })
      : await agents.resume({ resumeSessionId: sessionId, agentOptions })
    const session = agentHandle.agent.session
    const handle: NativeHandle = {
      sessionId,
      session,
      dispose: () => agentHandle.dispose(),
      borrowed: false,
      cwd: session.header?.cwd ?? session.cwd ?? (mode === 'create' ? resolvedInputCwd : cwd),
    }
    this.handles.set(sessionId, handle)
    return handle
  }

  private createTurnState(
    turn: number,
    profileId: string,
    model: string | undefined,
    cwd: string,
  ): TurnState {
    return {
      turn,
      step: 1,
      profileId,
      model: normalizeModelId(model) ?? profileId,
      cwd,
      revision: 0,
      chunkIndex: 0,
      streamStarted: false,
      activeBlockIndex: -1,
      blocks: [],
      stepSettledTools: false,
      stepHasAssistantMessage: false,
      openToolIds: new Set(),
      pendingResults: [],
      pendingSteers: [],
      pendingDeferredElicitations: [],
      elicitationBindings: new Map(),
      tools: new Map(),
      closed: false,
    }
  }

  private userMessageEntry(
    profileId: string,
    content: string | readonly Record<string, unknown>[],
    extraSource?: Record<string, unknown>,
  ): unknown[] {
    return ['user/message', {
      id: randomUUID(),
      role: 'user',
      source: { kind: 'user', acpProfile: profileId, ...extraSource },
      content: typeof content === 'string' ? [{ type: 'text', text: content }] : [...content],
    }, { surfaceOp: 'append' }]
  }

  private async awaitOpeningTurn(sessionId: string): Promise<void> {
    const pendingTurn = this.openingTurns.get(sessionId)
    if (pendingTurn !== undefined) await pendingTurn.promise.catch(() => {})
  }

  /**
   * Create a brand-new native `Session` (or adopt an existing live blank `Session`
   * in place as a borrowed handle), attach it to the workspace, and open Turn 1.
   */
  async createSession(input: CreateNativeSessionInput): Promise<boolean> {
    if (!this.available) return false
    const sessions = getService<NativeSessionStoreService>(this.ctx, 'sessions')
    if (sessions === undefined) return false

    const userContent = await this.admitUserContent(input.prompt, input.attachments)
    const pendingClose = this.closing.get(input.sessionId)
    if (pendingClose !== undefined) await pendingClose
    input.beforeTurn?.()
    const agents = getService<NativeAgentsService>(this.ctx, 'agents')
    const live = !this.handles.has(input.sessionId) ? sessions.get(input.sessionId) : undefined
    let handle: NativeHandle
    let adopted = false
    if (
      live !== undefined
      && agents?.get?.(input.sessionId) === undefined
      && !this.hasOpenTurn(input.sessionId)
      && this.lastTurnOf(live) === 0
    ) {
      adopted = true
      handle = {
        sessionId: input.sessionId,
        session: live,
        borrowed: true,
        cwd: live.cwd ?? live.header?.cwd ?? input.cwd,
      }
      this.handles.set(input.sessionId, handle)
    } else {
      handle = await this.mountOwnedHandle(input.sessionId, 'create', input.cwd)
      try {
        input.beforeTurn?.()
      } catch (error) {
        await this.hibernate(input.sessionId, false)
        throw error
      }
    }
    this.turns.set(input.sessionId, this.createTurnState(1, input.profileId, input.model, handle.cwd))

    const batch: unknown[] = [
      ['turn/start', { turn: 1 }],
      ['step/start', { turn: 1, step: 1 }],
    ]
    if (!adopted || !hasSystemHead(handle.session)) {
      batch.push(['system/message', {
        turn: 1,
        step: 1,
        message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content: [] },
      }, { surfaceOp: 'append' }])
    }
    batch.push(
      this.userMessageEntry(input.profileId, userContent),
      ['session/title', { title: input.title, messageSeqs: [], source: { kind: 'user' } }],
    )
    handle.session.append(batch)

    await sessions.flush(handle.session)
    await this.attachWorkspace(input.sessionId, handle.cwd, input.workspaceId)
    emitEvent(this.ctx, 'api-session/status', input.sessionId, true)
    return true
  }

  /** Create an empty native `Session` (no active turn), attach it to the workspace, and persist its title. */
  async createEmptySession(input: {
    readonly sessionId: string
    readonly cwd: string
    readonly workspaceId?: string
    readonly title: string
  }): Promise<boolean> {
    if (!this.available) return false
    const sessions = getService<NativeSessionStoreService>(this.ctx, 'sessions')
    if (sessions === undefined) return false

    const pendingClose = this.closing.get(input.sessionId)
    if (pendingClose !== undefined) await pendingClose

    const handle = await this.mountOwnedHandle(input.sessionId, 'create', input.cwd)
    handle.session.append([
      ['session/title', { title: input.title, messageSeqs: [], source: { kind: 'user' } }],
    ])
    await sessions.flush(handle.session)
    await this.attachWorkspace(input.sessionId, input.cwd, input.workspaceId)
    return true
  }

  /**
   * Ensure a writable native `Session` handle exists.
   * Borrows an already-live session (e.g. promoted by `WebController.follow`)
   * without taking ownership of its write handle or disposal.
   */
  async ensureSession(sessionId: string, cwd: string): Promise<NativeHandle | undefined> {
    if (!this.available) return undefined
    const sessions = getService<NativeSessionStoreService>(this.ctx, 'sessions')
    if (sessions === undefined) return undefined

    const pendingClose = this.closing.get(sessionId)
    if (pendingClose !== undefined) await pendingClose

    const existing = this.handles.get(sessionId)
    if (existing !== undefined) {
      const live = sessions.get(sessionId)
      if (live === undefined || live === existing.session) return existing
      this.handles.delete(sessionId)
    }

    const pendingOpen = this.opening.get(sessionId)
    if (pendingOpen !== undefined) return pendingOpen

    const work = (async (): Promise<NativeHandle | undefined> => {
      const live = sessions.get(sessionId)
      if (live !== undefined) {
        const borrowed: NativeHandle = {
          sessionId,
          session: live,
          borrowed: true,
          cwd: live.cwd ?? cwd,
        }
        this.handles.set(sessionId, borrowed)
        return borrowed
      }
      try {
        return await this.mountOwnedHandle(sessionId, 'restore', cwd)
      } catch (error) {
        this.ctx.logger?.warn?.(
          `acp-agents: could not reopen native session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        )
        return undefined
      }
    })().finally(() => {
      if (this.opening.get(sessionId) === work) this.opening.delete(sessionId)
    })
    this.opening.set(sessionId, work)
    return work
  }

  /** Open a new turn (human prompt or autonomous wake) inside the native `Session`. */
  openTurn(input: OpenNativeTurnInput): Promise<boolean> {
    if (!this.available) return Promise.resolve(false)
    const previousOpening = this.openingTurns.get(input.sessionId)?.promise
    const entry: { promise: Promise<boolean>; pending: (() => void)[] } = {
      promise: Promise.resolve(false),
      pending: [],
    }
    const work = (async (): Promise<boolean> => {
      if (previousOpening !== undefined) {
        await previousOpening.catch(() => {})
      }
      const handle = await this.ensureSession(input.sessionId, input.cwd)
      if (handle === undefined) {
        if (this.openingTurns.get(input.sessionId) === entry) this.openingTurns.delete(input.sessionId)
        return false
      }

      const hasAttachments = input.attachments !== undefined && input.attachments.length > 0
      const hasPromptContent = input.wake !== undefined
        || (input.prompt !== undefined && input.prompt !== '')
        || hasAttachments
      const admittedContent = hasPromptContent
        ? await this.admitUserContent(
            input.wake !== undefined
              ? (input.prompt !== undefined && input.prompt.trim() !== '' ? input.prompt : input.wake.summary)
              : (input.prompt ?? ''),
            input.attachments,
          )
        : undefined

      const prior = this.turns.get(input.sessionId)
      if (prior !== undefined && !prior.closed) {
        await this.settleTurn(input.sessionId, { kind: 'interrupted' }, true)
      }

      input.beforeTurn?.()
      const lastTurn = this.lastTurnOf(handle.session)
      const turn = lastTurn + 1
      this.turns.set(input.sessionId, this.createTurnState(turn, input.profileId, input.model, handle.cwd))

      const batch: unknown[] = [
        ['turn/start', { turn }],
        ['step/start', { turn, step: 1 }],
      ]
      if (!hasSystemHead(handle.session)) {
        batch.push(['system/message', {
          turn,
          step: 1,
          message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content: [] },
        }, { surfaceOp: 'append' }])
      }
      if (input.wake !== undefined && admittedContent !== undefined) {
        batch.push(this.userMessageEntry(input.profileId, admittedContent, {
          acpWake: {
            source: input.wake.source,
            ...input.wake.trigger === undefined ? {} : { trigger: input.wake.trigger },
            summary: input.wake.summary,
          },
        }))
      } else if (admittedContent !== undefined) {
        batch.push(this.userMessageEntry(input.profileId, admittedContent))
      }
      if (input.title !== undefined && input.title.trim() !== '') {
        batch.push(['session/title', { title: input.title.trim(), messageSeqs: [], source: { kind: 'user' } }])
      }
      handle.session.append(batch)
      if (this.openingTurns.get(input.sessionId) === entry) {
        this.openingTurns.delete(input.sessionId)
      }
      for (const op of entry.pending) op()
      entry.pending.length = 0
      emitEvent(this.ctx, 'api-session/status', input.sessionId, true)
      const sessions = getService<NativeSessionStoreService>(this.ctx, 'sessions')
      await sessions?.flush(handle.session)
      return true
    })().finally(() => {
      if (this.openingTurns.get(input.sessionId) === entry) {
        this.openingTurns.delete(input.sessionId)
      }
    })
    entry.promise = work
    this.openingTurns.set(input.sessionId, entry)
    return work
  }

  /** Stream a reasoning delta into the active turn's live assistant stream. */
  pushThoughtDelta(sessionId: string, text: string): void {
    if (text === '' || this.deferIfOpening(sessionId, () => { this.pushThoughtDelta(sessionId, text) })) return
    const handle = this.handles.get(sessionId)
    const turn = this.turns.get(sessionId)
    if (handle === undefined || turn === undefined || turn.closed) return

    this.ensureStreamStarted(handle.session, turn)
    if (turn.activeBlockType !== 'reasoning') {
      this.closeActiveBlock(handle.session, turn)
      turn.activeBlockIndex += 1
      turn.activeBlockType = 'reasoning'
      turn.blocks.push({ type: 'reasoning', text: '' })
      this.emitChunk(handle.session, turn, {
        type: 'block-start',
        index: turn.activeBlockIndex,
        blockType: 'reasoning',
      })
    }
    const block = turn.blocks.at(-1)
    if (block?.type === 'reasoning') block.text += text
    this.emitChunk(handle.session, turn, {
      type: 'reasoning-delta',
      index: turn.activeBlockIndex,
      text,
    })
  }

  /** Stream an assistant message text delta into the active turn's live assistant stream. */
  pushMessageDelta(sessionId: string, text: string, messageId?: string): void {
    if (text === '' || this.deferIfOpening(sessionId, () => { this.pushMessageDelta(sessionId, text, messageId) })) return
    const handle = this.handles.get(sessionId)
    const turn = this.turns.get(sessionId)
    if (handle === undefined || turn === undefined || turn.closed) return

    this.ensureStreamStarted(handle.session, turn)
    const current = turn.blocks.at(-1)
    const messageChanged = current?.type === 'text'
      && messageId !== undefined
      && current.messageId !== undefined
      && current.messageId !== messageId
    if (turn.activeBlockType !== 'text' || messageChanged) {
      this.closeActiveBlock(handle.session, turn)
      turn.activeBlockIndex += 1
      turn.activeBlockType = 'text'
      turn.blocks.push({
        type: 'text',
        text: '',
        ...messageId === undefined ? {} : { messageId },
      })
      this.emitChunk(handle.session, turn, {
        type: 'block-start',
        index: turn.activeBlockIndex,
        blockType: 'text',
      })
    } else if (current?.type === 'text' && current.messageId === undefined && messageId !== undefined) {
      current.messageId = messageId
    }
    const block = turn.blocks.at(-1)
    if (block?.type === 'text') block.text += text
    this.emitChunk(handle.session, turn, {
      type: 'text-delta',
      index: turn.activeBlockIndex,
      text,
    })
  }

  /** Insert a mid-turn steering user message cleanly into the native log. */
  appendSteer(
    sessionId: string,
    text: string,
    content?: readonly Record<string, unknown>[],
  ): void {
    if (this.deferIfOpening(sessionId, () => { this.appendSteer(sessionId, text, content) })) return
    const handle = this.handles.get(sessionId)
    const turn = this.turns.get(sessionId)
    if (handle === undefined || turn === undefined || turn.closed) return

    if (turn.openToolIds.size > 0) {
      turn.pendingSteers.push({ text, ...content === undefined ? {} : { content } })
      return
    }
    this.commitAssistantStream(handle.session, turn)
    if (turn.stepSettledTools || turn.stepHasAssistantMessage) {
      this.advanceStep(handle.session, turn)
    }
    this.emitSteerMessage(handle.session, turn, text, content)
  }

  /**
   * Advertise or settle an ACP tool call using strictly V4-valid relationships.
   *
   * Advertises `{ type: 'tool-call', id, name, arguments }` inside an
   * `assistant/message` before `tool/call`, and settles via `tool/result`
   * once status reaches `completed` or `failed`.
   */
  upsertTool(
    sessionId: string,
    acpToolCallId: string,
    fields: ExtractedToolFields,
    nextStatus: AcpToolStatus | undefined,
  ): void {
    if (this.deferIfOpening(sessionId, () => { this.upsertTool(sessionId, acpToolCallId, fields, nextStatus) })) return
    const handle = this.handles.get(sessionId)
    const turn = this.turns.get(sessionId)
    if (handle === undefined || turn === undefined || turn.closed) return

    let state = turn.tools.get(acpToolCallId)
    if (state === undefined) {
      state = {
        acpToolCallId,
        dshCallId: `call-${randomUUID()}`,
        name: 'acp_tool',
        arguments: '{}',
        title: fields.title ?? acpToolCallId,
        ...nextStatus === undefined ? {} : { status: nextStatus },
        advertised: false,
        resultReady: false,
        settled: false,
        cwd: turn.cwd,
      }
      turn.tools.set(acpToolCallId, state)
    }
    state.sawAcpToolUpdate = true
    this.mergeToolFields(state, fields, nextStatus)

    if (!state.advertised) {
      const spec = this.classifyToolForAdvertisement(state)
      if (spec.name === 'acp_tool' && (state.status === 'pending' || state.status === undefined)) {
        return
      }
      this.advertiseToolState(handle.session, turn, state, spec)
    }

    if (state.advertised && !state.resultReady && (state.status === 'completed' || state.status === 'failed')) {
      this.queueToolResult(handle.session, turn, state)
    }
  }

  /**
   * Bind an ACP form-elicitation request to an `ask_user_question` tool call
   * inside the native V4 session log without violating open tool-batch barriers.
   */
  openQuestionElicitation(
    sessionId: string,
    requestId: string,
    toolCallId: string | undefined,
    questions: readonly DshLoggedQuestion[],
  ): void {
    if (this.deferIfOpening(sessionId, () => { this.openQuestionElicitation(sessionId, requestId, toolCallId, questions) })) return
    const handle = this.handles.get(sessionId)
    const turn = this.turns.get(sessionId)
    if (handle === undefined || turn === undefined || turn.closed) return
    if (turn.elicitationBindings.has(requestId)) return

    const matched = toolCallId !== undefined ? turn.tools.get(toolCallId) : undefined
    if (matched !== undefined && !matched.settled) {
      if (matched.advertised && matched.name === 'ask_user_question') {
        turn.elicitationBindings.set(requestId, { kind: 'tool', acpToolCallId: matched.acpToolCallId })
        return
      }
      if (!matched.advertised) {
        matched.advertisedQuestions = questions
        this.advertiseToolState(handle.session, turn, matched, {
          name: 'ask_user_question',
          arguments: safeJsonStringify({ questions }),
        })
        turn.elicitationBindings.set(requestId, { kind: 'tool', acpToolCallId: matched.acpToolCallId })
        return
      }
    }

    const acpToolCallId = `elicitation:${requestId}`
    const dshCallId = `call-${randomUUID()}`
    if (this.deferElicitationIfToolsOpen(turn, requestId, acpToolCallId, dshCallId, questions)) {
      return
    }

    this.advertiseSyntheticQuestion(handle.session, turn, requestId, acpToolCallId, dshCallId, questions)
  }

  /**
   * Record the outcome of an ACP form-elicitation request on its linked
   * `ask_user_question` tool call, settling synthetic calls immediately once
   * the current tool batch barrier is clear.
   */
  settleQuestionElicitation(
    sessionId: string,
    requestId: string,
    outcome: ElicitationOutcome,
  ): void {
    if (this.deferIfOpening(sessionId, () => { this.settleQuestionElicitation(sessionId, requestId, outcome) })) return
    const handle = this.handles.get(sessionId)
    const turn = this.turns.get(sessionId)
    if (handle === undefined || turn === undefined || turn.closed) return

    let binding = turn.elicitationBindings.get(requestId)
    if (binding === undefined) {
      const acpToolCallId = `elicitation:${requestId}`
      const dshCallId = `call-${randomUUID()}`
      if (this.deferElicitationIfToolsOpen(turn, requestId, acpToolCallId, dshCallId, outcome.questions, outcome)) {
        return
      }
      this.advertiseSyntheticQuestion(handle.session, turn, requestId, acpToolCallId, dshCallId, outcome.questions)
      binding = turn.elicitationBindings.get(requestId)
      if (binding === undefined) return
    }

    if (binding.kind === 'deferred') {
      binding.outcome = outcome
      return
    }

    const state = turn.tools.get(binding.acpToolCallId)
    if (state === undefined || state.settled) return
    this.applyElicitationOutcome(handle.session, turn, state, outcome)
  }

  /** Record a plan update as a native `todo/write` event, deduplicating adjacent identical snapshots. */
  writeTodos(sessionId: string, entries: readonly AcpPlanItem[]): void {
    if (this.deferIfOpening(sessionId, () => { this.writeTodos(sessionId, entries) })) return
    const handle = this.handles.get(sessionId)
    const turn = this.turns.get(sessionId)
    if (handle === undefined || turn === undefined || turn.closed) return
    const todos = entries.map(entry => ({
      content: entry.content,
      status: normalizeTodoStatus(entry.status),
    }))
    const key = safeJsonStringify(todos)
    if (turn.lastWrittenTodosKey === key) return
    turn.lastWrittenTodosKey = key
    handle.session.append([['todo/write', { todos }]])
  }

  /** Synchronously read the first non-steered user prompt text if the session is live in memory. */
  peekFirstUserPromptText(sessionId: string): string | undefined {
    const session = this.handles.get(sessionId)?.session
      ?? getService<NativeSessionStoreService>(this.ctx, 'sessions')?.get(sessionId)
    return extractFirstUserPrompt(session)
  }

  /** Read the first non-steered user prompt text from memory or storage. */
  async firstUserPromptText(sessionId: string, cwd: string): Promise<string | undefined> {
    const live = this.peekFirstUserPromptText(sessionId)
    if (live !== undefined) return live
    if (!this.available) return undefined
    const handle = await this.ensureSession(sessionId, cwd)
    return extractFirstUserPrompt(handle?.session)
  }

  /** Persist a user/session title on the native `Session` (`messageSeqs: []`). */
  async writeTitle(sessionId: string, cwd: string, title: string): Promise<void> {
    const trimmed = title.trim()
    if (trimmed === '' || !this.available) return
    const handle = await this.ensureSession(sessionId, cwd)
    if (handle === undefined) return
    handle.session.append([
      ['session/title', { title: trimmed, messageSeqs: [], source: { kind: 'user' } }],
    ])
    const sessions = getService<NativeSessionStoreService>(this.ctx, 'sessions')
    await sessions?.flush(handle.session)
  }

  /** Update the negotiated model id recorded on subsequent assistant messages in the open turn. */
  setTurnModel(sessionId: string, model: string | undefined): void {
    const normalized = normalizeModelId(model)
    if (normalized === undefined || this.deferIfOpening(sessionId, () => { this.setTurnModel(sessionId, normalized) })) return
    const turn = this.turns.get(sessionId)
    if (turn !== undefined && !turn.closed) turn.model = normalized
  }

  /**
   * Append a log-only `request/context` event when the ACP model route or
   * advertised context window changes. Ignores non-positive or non-integer
   * capacities so `dsh-token-meter` projections stay valid.
   */
  recordContext(
    sessionId: string,
    input: { readonly model?: string; readonly contextWindow?: number },
  ): void {
    const contextWindow = input.contextWindow
    if (typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return
    if (this.deferIfOpening(sessionId, () => { this.recordContext(sessionId, input) })) return
    const handle = this.handles.get(sessionId)
    if (handle === undefined) return
    const model = normalizeModelId(input.model) ?? this.turns.get(sessionId)?.model
    if (model === undefined) return
    const key = `${model}\0${String(contextWindow)}`
    if (handle.lastContextKey === key) return
    handle.lastContextKey = key
    handle.session.append([['request/context', { provider: 'acp', model, contextWindow }]])
  }

  private deferIfOpening(sessionId: string, op: () => void): boolean {
    const pendingTurn = this.openingTurns.get(sessionId)
    if (this.hasOpenTurn(sessionId) || pendingTurn === undefined) return false
    pendingTurn.pending.push(op)
    return true
  }

  /** Commit pending stream output, settle open tools, close step/turn, and flush. */
  async settleTurn(
    sessionId: string,
    reason: NativeTurnEndReason,
    skipPendingWait = false,
    usage?: NativeTokenUsage,
    contextUsedTokens?: number,
  ): Promise<void> {
    if (!skipPendingWait) await this.awaitOpeningTurn(sessionId)
    const handle = this.handles.get(sessionId)
    const turn = this.turns.get(sessionId)
    if (turn !== undefined && !turn.closed && handle !== undefined) {
      for (const state of turn.tools.values()) {
        if (!state.advertised && !state.settled) {
          this.advertiseToolState(handle.session, turn, state)
        }
      }
      this.commitAssistantStream(handle.session, turn, [], usage, contextUsedTokens)
      for (const state of turn.pendingResults.splice(0)) {
        if (!state.settled) {
          this.appendToolResult(handle.session, turn, state)
        }
      }
      for (const state of turn.tools.values()) {
        if (state.advertised && !state.settled) {
          state.resultReady = true
          this.appendInterruptedToolResult(handle.session, turn, state, reason)
        }
      }
      if (turn.pendingDeferredElicitations.length > 0) {
        this.flushDeferredElicitations(handle.session, turn, reason)
      }
      if (turn.pendingSteers.length > 0) {
        this.advanceStep(handle.session, turn)
        for (const steer of turn.pendingSteers.splice(0)) {
          this.emitSteerMessage(handle.session, turn, steer.text, steer.content)
        }
      }
      const turnEndReason = this.toTurnEndReason(reason)
      handle.session.append([
        ['step/end', { turn: turn.turn, step: turn.step }],
        ['turn/end', { turn: turn.turn, reason: turnEndReason }],
      ])
      turn.closed = true
    }
    this.turns.delete(sessionId)
    emitEvent(this.ctx, 'api-session/status', sessionId, false)
    if (handle !== undefined) {
      const sessions = getService<NativeSessionStoreService>(this.ctx, 'sessions')
      await sessions?.flush(handle.session)
    }
  }

  /**
   * Flush and release an owned write handle in strict teardown order:
   * `flush` -> `data.close()` -> `detach()`.
   * Borrowed (Agent-owned) handles are flushed without closing or detaching.
   * When `preserveListing` is true (default), republishes a cold `api-session/added`
   * summary right after `detach()` so `session/disposed` -> `api-session/removed`
   * does not drop persisted ACP sessions from connected clients' session lists.
   */
  async hibernate(sessionId: string, preserveListing = true): Promise<void> {
    const pendingClose = this.closing.get(sessionId)
    if (pendingClose !== undefined) {
      await pendingClose
      return
    }
    if (!this.openingTurns.has(sessionId) && !this.hasOpenTurn(sessionId) && !this.handles.has(sessionId)) {
      return
    }

    const work = (async () => {
      await this.awaitOpeningTurn(sessionId)
      if (this.hasOpenTurn(sessionId)) {
        await this.settleTurn(sessionId, { kind: 'interrupted' }, true)
      }
      const handle = this.handles.get(sessionId)
      if (handle === undefined) return
      this.handles.delete(sessionId)
      const sessions = getService<NativeSessionStoreService>(this.ctx, 'sessions')
      const warn = (op: string, error: unknown): void => {
        this.ctx.logger?.warn?.(
          `acp-agents: native session ${op} failed during hibernate (${sessionId}): ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (handle.borrowed) {
        await sessions?.flush(handle.session).catch(error => { warn('flush', error) })
        return
      }
      await sessions?.flush(handle.session).catch(error => { warn('flush', error) })
      const coldSummary = preserveListing && handle.dispose !== undefined ? this.coldSummaryOf(handle) : undefined
      await handle.dispose?.().catch(error => { warn('dispose', error) })
      if (coldSummary !== undefined) {
        emitEvent(this.ctx, 'api-session/added', coldSummary)
      }
    })().finally(() => {
      if (this.closing.get(sessionId) === work) this.closing.delete(sessionId)
    })
    this.closing.set(sessionId, work)
    await work
  }

  private requireSessionController(): NativeSessionControllerService {
    const controller = getService<NativeSessionControllerService>(this.ctx, 'sessionController')
    if (typeof controller?.resolveAgent !== 'function') {
      throw new AcpError('session', 'The DSH session controller is unavailable')
    }
    return controller
  }

  /** A native writer may outlive a failed handoff and a reload of this plugin. */
  hasNativeAgent(sessionId: string): boolean {
    return this.handles.get(sessionId)?.borrowed !== false && this.agentRegistry()?.get?.(sessionId) !== undefined
  }

  /** Check that DSH can take over before interrupting ACP work. Presets are optional. */
  async preflightRelease(): Promise<void> {
    this.requireSessionController()
    const presets = getService<NativeAgentPresetsService>(this.ctx, 'agentPresets')
    if (typeof presets?.resolve !== 'function') return
    let resolved: { readonly id: string; readonly broken?: string }
    try {
      resolved = await presets.resolve()
    } catch (error) {
      throw new AcpError('session', error instanceof Error ? error.message : String(error))
    }
    if (typeof resolved?.broken === 'string' && resolved.broken.trim() !== '') {
      throw new AcpError('session', `Agent preset "${resolved.id}" failed to load: ${resolved.broken}`)
    }
  }

  private pressureOfUsage(usage: unknown): number | undefined {
    if (!isRecord(usage) || typeof usage.inputTokens !== 'number' || !Number.isFinite(usage.inputTokens) || usage.inputTokens < 0) {
      return undefined
    }
    const cacheRead = typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens) && usage.cacheReadTokens >= 0
      ? usage.cacheReadTokens
      : 0
    const cacheWrite = typeof usage.cacheWriteTokens === 'number' && Number.isFinite(usage.cacheWriteTokens) && usage.cacheWriteTokens >= 0
      ? usage.cacheWriteTokens
      : 0
    const total = Math.round(usage.inputTokens + cacheRead + cacheWrite)
    return Number.isSafeInteger(total) ? total : undefined
  }

  /** Read the most recent durable prompt-side pressure sample in the session log. */
  lastLoggedPressureTokens(sessionId: string): number | undefined {
    const session = this.handles.get(sessionId)?.session
      ?? getService<NativeSessionStoreService>(this.ctx, 'sessions')?.get(sessionId)
    const events = session?.events
    if (!Array.isArray(events)) return undefined
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i]!
      if (event.type === 'assistant/message' && event.data?.usage !== undefined) {
        const pressure = this.pressureOfUsage(event.data.usage)
        if (pressure !== undefined) return pressure
      } else if (event.type === 'assistant/attempt' && Array.isArray(event.data?.stream)) {
        const stream = event.data.stream as readonly unknown[]
        for (let j = stream.length - 1; j >= 0; j -= 1) {
          const record = stream[j]
          if (isRecord(record) && record.type === 'chunk' && isRecord(record.chunk) && record.chunk.type === 'usage') {
            const pressure = this.pressureOfUsage(record.chunk.usage)
            if (pressure !== undefined) return pressure
          }
        }
      }
    }
    return undefined
  }

  /**
   * Hand an interactive ACP session back to DSH in place with zero copy.
   * Hibernates the ACP write handle, wakes the native Agent (zero LLM calls),
   * and records the Agent's composed preset if none is recorded yet so DSH's
   * native pre-turn composer preset picker immediately reflects it.
   * Reserve the handoff after settling the old turn but before relinquishing the writer.
   * Returns the latest durable prompt-side pressure sample logged before release.
   */
  async releaseToDsh(sessionId: string, reserve?: () => Promise<void>): Promise<number | undefined> {
    await this.awaitOpeningTurn(sessionId)
    if (this.hasOpenTurn(sessionId)) {
      await this.settleTurn(sessionId, { kind: 'cancelled' }, true)
    }
    await reserve?.()
    const releasedPressureTokens = this.lastLoggedPressureTokens(sessionId)
    await this.hibernate(sessionId)
    const resolved = await this.requireSessionController().resolveAgent(sessionId)
    if (!isRecord(resolved) || resolved.error !== undefined || !isRecord(resolved.agent) || resolved.agent.id !== sessionId) {
      const error = isRecord(resolved) ? resolved.error : undefined
      const detail = isRecord(error) && typeof error.message === 'string' && error.message.trim() !== ''
        ? error.message
        : 'Could not activate native DSH agent'
      throw new AcpError('session', detail)
    }
    const agent = resolved.agent as unknown as NativeAgentLike
    const presets = getService<NativeAgentPresetsService>(this.ctx, 'agentPresets')
    if (
      presets === undefined
      || agent.ctx === undefined
      || typeof presets.composedPreset !== 'function'
      || typeof presets.select !== 'function'
    ) {
      return releasedPressureTokens
    }
    const recorded = typeof presets.presetForSession === 'function'
      ? presets.presetForSession(agent.session)
      : null
    if (recorded !== null) return releasedPressureTokens
    const composed = presets.composedPreset(agent.ctx)
    if (typeof composed !== 'string' || composed.trim() === '') return releasedPressureTokens
    try {
      await presets.select(agent, composed)
    } catch (error) {
      throw new AcpError('session', error instanceof Error ? error.message : String(error))
    }
    return releasedPressureTokens
  }

  /** Settle all active turns and close all owned native handles on plugin dispose. */
  async dispose(): Promise<void> {
    await Promise.allSettled(this.opening.values())
    const ids = new Set([...this.turns.keys(), ...this.handles.keys()])
    await Promise.allSettled([...ids].map(id => this.hibernate(id)))
  }

  private coldSummaryOf(handle: NativeHandle): Record<string, unknown> {
    const header = handle.session.header
    let metadata: NativeSessionListMetadata | undefined
    try {
      metadata = getService<NativeSessionQueryService>(this.ctx, 'sessionQuery')?.getListMetadata?.(handle.session)
    } catch { /* fall back to projection metadata or defaults */ }

    let projections: { readonly kind: 'cached'; readonly asOfSeq: number; readonly values: Readonly<Record<string, unknown>> } | undefined
    try {
      const service = getService<NativeSessionProjectionsService>(this.ctx, 'sessionProjections')
      const keys = service?.summaryKeys?.()
      const snapshot = keys === undefined ? undefined : service?.getProjections?.(handle.session, keys)
      if (snapshot !== undefined && !('error' in snapshot) && Object.keys(snapshot.values).length > 0) {
        projections = { kind: 'cached', asOfSeq: snapshot.asOfSeq, values: snapshot.values }
      }
    } catch { /* serve row without projection hints */ }

    const listMeta = metadata ?? (projections?.values.sessionListMetadata as NativeSessionListMetadata | undefined)
    const cwd = header?.cwd ?? handle.session.cwd ?? handle.cwd
    return {
      sessionId: handle.sessionId,
      updatedAt: Math.max(header?.createdAt ?? 0, listMeta?.lastPromptAt ?? 0),
      agentAvailable: false,
      formatStatus: 'current',
      running: false,
      blank: listMeta?.blank ?? false,
      ...header?.parentSession === undefined ? {} : { parentSessionId: header.parentSession },
      ...header?.origin === undefined ? {} : { origin: header.origin },
      cwd,
      ...projections === undefined ? {} : { projections },
    }
  }

  private async attachWorkspace(sessionId: string, cwd: string, workspaceId?: string): Promise<void> {
    const registry = getService<NativeWorkspaceRegistryService>(this.ctx, 'workspaceRegistry')
    if (registry === undefined) return
    if (
      typeof registry.list === 'function'
      && registry.list().some(entry => Array.isArray(entry.sessionIds) && entry.sessionIds.includes(sessionId))
    ) {
      return
    }
    let workspace = workspaceId !== undefined ? registry.get?.(workspaceId) : undefined
    if (workspace === undefined && typeof registry.list === 'function') {
      const list = registry.list()
      workspace = list.find((entry) => {
        if (typeof entry.defaultEnvironmentId !== 'string' || entry.defaultEnvironmentId === '') return false
        try {
          return registry.environments?.mainDirectory?.(entry.defaultEnvironmentId) === cwd
        } catch {
          return false
        }
      })
    }
    if (workspace !== undefined) {
      await workspace.attachSession(sessionId).catch(error => {
        this.ctx.logger?.warn?.(
          `acp-agents: could not attach session ${sessionId} to workspace: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
    }
  }

  private ensureStreamStarted(session: NativeSessionLike, turn: TurnState): void {
    if (turn.streamStarted) return
    if ((turn.stepSettledTools || turn.stepHasAssistantMessage) && turn.openToolIds.size === 0) {
      this.advanceStep(session, turn)
    }
    turn.attemptId = `attempt-${randomUUID()}`
    turn.revision = 0
    turn.chunkIndex = 0
    turn.activeBlockIndex = -1
    turn.activeBlockType = undefined
    turn.blocks = []
    turn.streamStarted = true
    turn.revision += 1
    emitEvent(this.ctx, 'agent/assistant-stream', {
      agent: { session },
      frame: {
        type: 'start',
        attemptId: turn.attemptId,
        revision: turn.revision,
        turn: turn.turn,
        step: turn.step,
      },
    })
  }

  private emitChunk(session: NativeSessionLike, turn: TurnState, chunk: Record<string, unknown>): void {
    if (!turn.streamStarted || turn.attemptId === undefined) return
    turn.revision += 1
    const index = turn.chunkIndex
    turn.chunkIndex += 1
    emitEvent(this.ctx, 'agent/assistant-stream', {
      agent: { session },
      frame: {
        type: 'chunk',
        attemptId: turn.attemptId,
        revision: turn.revision,
        index,
        time: Date.now(),
        chunk,
      },
    })
  }

  private closeActiveBlock(session: NativeSessionLike, turn: TurnState): void {
    if (turn.activeBlockType === undefined || turn.activeBlockIndex < 0) return
    const block = turn.blocks.at(-1)
    if (block !== undefined) {
      const closedBlock = block.type === 'reasoning'
        ? { type: 'reasoning', text: block.text }
        : { type: 'text', text: block.text }
      this.emitChunk(session, turn, {
        type: 'block-end',
        index: turn.activeBlockIndex,
        block: closedBlock,
      })
    }
    turn.activeBlockType = undefined
  }

  private appendAttemptUsage(
    session: NativeSessionLike,
    turn: TurnState,
    attemptUsage: NativeTokenUsage,
  ): void {
    const now = Date.now()
    session.append([
      ['assistant/attempt', {
        turn: turn.turn,
        step: turn.step,
        stream: [
          { type: 'chunk', time: now, chunk: { type: 'usage', usage: attemptUsage } },
          { type: 'chunk', time: now, chunk: { type: 'finish', finishReason: 'tool-calls' } },
        ],
      }],
    ])
  }

  private commitAssistantStream(
    session: NativeSessionLike,
    turn: TurnState,
    extraToolCalls: readonly { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly arguments: string }[] = [],
    usage?: NativeTokenUsage,
    contextUsedTokens?: number,
  ): void {
    if (turn.streamStarted) {
      this.closeActiveBlock(session, turn)
    }
    const content: Record<string, unknown>[] = []
    for (const block of turn.blocks) {
      if (block.text === '') continue
      content.push(block.type === 'reasoning'
        ? { type: 'reasoning', text: block.text }
        : { type: 'text', text: block.text })
    }
    for (const call of extraToolCalls) {
      content.push({ ...call })
    }

    const attemptId = turn.attemptId
    const wasStarted = turn.streamStarted
    const chunkIndex = turn.chunkIndex
    turn.streamStarted = false
    turn.attemptId = undefined
    turn.activeBlockType = undefined
    turn.activeBlockIndex = -1
    turn.blocks = []
    turn.chunkIndex = 0

    const split = usage === undefined ? undefined : splitTurnUsageForContext(usage, contextUsedTokens)

    if (content.length === 0) {
      if (wasStarted && attemptId !== undefined) {
        turn.revision += 1
        emitEvent(this.ctx, 'agent/assistant-stream', {
          agent: { session },
          frame: {
            type: 'end',
            attemptId,
            revision: turn.revision,
            index: chunkIndex,
            outcome: { kind: 'abandoned' },
          },
        })
      }
      if (split !== undefined) {
        if ((turn.stepSettledTools || turn.stepHasAssistantMessage) && turn.openToolIds.size === 0) {
          this.advanceStep(session, turn)
        }
        if (split.priorUsage !== undefined) this.appendAttemptUsage(session, turn, split.priorUsage)
        this.appendAttemptUsage(session, turn, split.finalUsage)
      }
      return
    }

    if (split?.priorUsage !== undefined) {
      this.appendAttemptUsage(session, turn, split.priorUsage)
    }

    const [committed] = session.append([
      ['assistant/message', {
        turn: turn.turn,
        step: turn.step,
        stream: [],
        ...split === undefined ? {} : { usage: split.finalUsage },
        message: {
          id: randomUUID(),
          role: 'assistant',
          source: { kind: 'model', provider: 'acp', model: turn.model },
          content,
        },
      }, { surfaceOp: 'append' }],
    ])
    turn.stepHasAssistantMessage = true

    if (wasStarted && attemptId !== undefined) {
      turn.revision += 1
      emitEvent(this.ctx, 'agent/assistant-stream', {
        agent: { session },
        frame: {
          type: 'end',
          attemptId,
          revision: turn.revision,
          index: chunkIndex,
          outcome: committed !== undefined
            ? { kind: 'committed', eventType: 'assistant/message', seq: committed.seq }
            : { kind: 'abandoned' },
        },
      })
    }
  }

  private emitSteerMessage(
    session: NativeSessionLike,
    turn: TurnState,
    text: string,
    content?: readonly Record<string, unknown>[],
  ): void {
    session.append([this.userMessageEntry(turn.profileId, content ?? text, { acpSteer: true })])
  }

  private deferElicitationIfToolsOpen(
    turn: TurnState,
    requestId: string,
    acpToolCallId: string,
    dshCallId: string,
    questions: readonly DshLoggedQuestion[],
    outcome?: ElicitationOutcome,
  ): boolean {
    if (turn.openToolIds.size === 0) return false
    turn.elicitationBindings.set(requestId, {
      kind: 'deferred',
      acpToolCallId,
      dshCallId,
      questions,
      ...outcome === undefined ? {} : { outcome },
    })
    turn.pendingDeferredElicitations.push(requestId)
    return true
  }

  private queueToolResult(session: NativeSessionLike, turn: TurnState, state: ToolState): void {
    state.resultReady = true
    turn.openToolIds.delete(state.dshCallId)
    turn.pendingResults.push(state)
    if (turn.openToolIds.size === 0) {
      this.flushSettledToolBatch(session, turn)
    }
  }

  private advertiseSyntheticQuestion(
    session: NativeSessionLike,
    turn: TurnState,
    requestId: string,
    acpToolCallId: string,
    dshCallId: string,
    questions: readonly DshLoggedQuestion[],
  ): ToolState {
    const args = safeJsonStringify({ questions })
    const state: ToolState = {
      acpToolCallId,
      dshCallId,
      name: 'ask_user_question',
      arguments: args,
      title: questions[0]?.question ?? 'ask_user_question',
      status: 'in_progress',
      advertised: false,
      resultReady: false,
      settled: false,
      advertisedQuestions: questions,
      sawAcpToolUpdate: false,
      cwd: turn.cwd,
    }
    turn.tools.set(acpToolCallId, state)
    turn.elicitationBindings.set(requestId, { kind: 'tool', acpToolCallId })
    this.advertiseToolState(session, turn, state, { name: 'ask_user_question', arguments: args })
    return state
  }

  private applyElicitationOutcome(
    session: NativeSessionLike,
    turn: TurnState,
    state: ToolState,
    outcome: ElicitationOutcome,
    settleIfOpen = true,
  ): void {
    if (outcome.kind === 'accepted') {
      state.questionVerdict = 'accepted'
      const existing = state.questionAnswers ?? []
      const advertised = state.advertisedQuestions ?? []
      let incoming = outcome.answers
      if (advertised.length > 0) {
        if (existing.length === 0 && incoming.length === advertised.length) {
          incoming = incoming.map((answer, index) => ({
            ...answer,
            id: advertised[index]!.id,
          }))
        } else {
          const advertisedIds = new Set(advertised.map(q => q.id))
          const usedIds = new Set(existing.map(a => a.id))
          incoming = incoming.map(answer => {
            if (advertisedIds.has(answer.id) && !usedIds.has(answer.id)) {
              usedIds.add(answer.id)
              return answer
            }
            const nextSlot = advertised.find(q => !usedIds.has(q.id))
            if (nextSlot !== undefined) {
              usedIds.add(nextSlot.id)
              return { ...answer, id: nextSlot.id }
            }
            return answer
          })
        }
      }
      const merged = new Map<string, DshLoggedAnswer>()
      for (const answer of existing) merged.set(answer.id, answer)
      for (const answer of incoming) merged.set(answer.id, answer)
      state.questionAnswers = [...merged.values()]
    } else if (outcome.kind === 'declined') {
      state.questionVerdict = 'declined'
    } else {
      if (state.questionVerdict !== 'accepted' && state.questionVerdict !== 'declined') {
        state.questionVerdict = 'cancelled'
      }
    }

    if (settleIfOpen && !state.sawAcpToolUpdate && !state.resultReady) {
      state.status = outcome.kind === 'accepted' ? 'completed' : 'failed'
      this.queueToolResult(session, turn, state)
    }
  }

  private flushDeferredElicitations(
    session: NativeSessionLike,
    turn: TurnState,
    interruptReason?: NativeTurnEndReason,
  ): void {
    const queue = turn.pendingDeferredElicitations.splice(0)
    for (const requestId of queue) {
      const binding = turn.elicitationBindings.get(requestId)
      if (binding === undefined || binding.kind !== 'deferred') continue
      const state = this.advertiseSyntheticQuestion(
        session,
        turn,
        requestId,
        binding.acpToolCallId,
        binding.dshCallId,
        binding.questions,
      )
      if (binding.outcome !== undefined) {
        this.applyElicitationOutcome(session, turn, state, binding.outcome, false)
        state.resultReady = true
        state.status = binding.outcome.kind === 'accepted' ? 'completed' : 'failed'
        turn.openToolIds.delete(state.dshCallId)
        this.appendToolResult(session, turn, state)
        turn.stepSettledTools = true
      } else if (interruptReason !== undefined) {
        state.questionVerdict = 'cancelled'
        state.resultReady = true
        this.appendInterruptedToolResult(session, turn, state, interruptReason)
        turn.stepSettledTools = true
      }
    }
  }

  private flushSettledToolBatch(session: NativeSessionLike, turn: TurnState): void {
    if (turn.pendingResults.length === 0) return
    this.commitAssistantStream(session, turn)
    const ready = turn.pendingResults.splice(0)
    for (const state of ready) {
      if (!state.settled) {
        this.appendToolResult(session, turn, state)
      }
    }
    turn.stepSettledTools = true
    if (turn.pendingDeferredElicitations.length > 0 && turn.openToolIds.size === 0) {
      this.flushDeferredElicitations(session, turn)
    }
    if (turn.pendingSteers.length > 0 && turn.openToolIds.size === 0) {
      this.advanceStep(session, turn)
      for (const steer of turn.pendingSteers.splice(0)) {
        this.emitSteerMessage(session, turn, steer.text, steer.content)
      }
    }
  }

  private advanceStep(session: NativeSessionLike, turn: TurnState): void {
    session.append([
      ['step/end', { turn: turn.turn, step: turn.step }],
      ['step/start', { turn: turn.turn, step: turn.step + 1 }],
    ])
    turn.step += 1
    turn.stepSettledTools = false
    turn.stepHasAssistantMessage = false
  }

  private advertiseToolState(
    session: NativeSessionLike,
    turn: TurnState,
    state: ToolState,
    spec = this.classifyToolForAdvertisement(state),
  ): void {
    if (state.advertised) return
    if ((turn.stepSettledTools || turn.stepHasAssistantMessage) && turn.openToolIds.size === 0) {
      this.commitAssistantStream(session, turn)
      this.advanceStep(session, turn)
    }
    state.name = spec.name
    state.arguments = spec.arguments
    state.filePath = spec.filePath
    state.offset = spec.offset
    state.limit = spec.limit

    this.commitAssistantStream(session, turn, [
      { type: 'tool-call', id: state.dshCallId, name: state.name, arguments: state.arguments },
    ])
    session.append([
      ['tool/call', {
        turn: turn.turn,
        step: turn.step,
        callId: state.dshCallId,
        name: state.name,
        arguments: state.arguments,
      }],
    ])
    state.advertised = true
    turn.openToolIds.add(state.dshCallId)
  }

  private mergeToolFields(state: ToolState, fields: ExtractedToolFields, nextStatus: AcpToolStatus | undefined): void {
    if (fields.title !== undefined) state.title = fields.title
    if (fields.toolName !== undefined) state.toolName = fields.toolName
    if (fields.toolKind !== undefined) state.toolKind = fields.toolKind
    if (fields.command !== undefined) state.command = fields.command
    if (fields.output !== undefined) state.output = fields.output
    if (fields.exitCode !== undefined) state.exitCode = fields.exitCode
    if (fields.diffs !== undefined) state.diffs = [...fields.diffs]
    if (fields.locations !== undefined) state.locations = [...fields.locations]
    if (fields.rawInput !== undefined) state.rawInput = fields.rawInput
    if (fields.detail !== undefined) state.detail = fields.detail
    if (nextStatus !== undefined && !state.resultReady && !state.settled) state.status = nextStatus
  }

  private classifyToolForAdvertisement(state: ToolState): {
    readonly name: string
    readonly arguments: string
    readonly filePath?: string
    readonly offset?: number
    readonly limit?: number
  } {
    const kind = state.toolKind?.toLowerCase()
    const rawName = state.toolName?.trim().toLowerCase()
    const isPending = state.status === 'pending' || state.status === undefined
    const locPath = resolveFilePath(state.locations?.[0]?.path, state.cwd)
    const inputPath = resolveFilePath(
      rawInputString(state.rawInput, FILE_PATH_KEYS),
      state.cwd,
    )
    const diffPath = resolveFilePath(state.diffs?.[0]?.path, state.cwd)
    const filePath = diffPath ?? locPath ?? inputPath

    const questionItems = parseRawQuestionToolInput(state.title, state.toolKind, state.rawInput)
      ?? (state.toolName !== undefined
        ? parseRawQuestionToolInput(state.toolName, state.toolKind, state.rawInput)
        : undefined)
    if (questionItems !== undefined) {
      state.advertisedQuestions = questionItems
      return {
        name: 'ask_user_question',
        arguments: safeJsonStringify({ questions: questionItems }),
      }
    }

    const todos = parseTodoToolInput(state.title, state.toolName, state.rawInput)
    if (todos !== undefined) {
      state.advertisedTodos = todos
      return {
        name: 'todo_write',
        arguments: safeJsonStringify({ todos }),
      }
    }

    if (rawName === 'apply_patch') {
      const patchInput = rawInputExactString(state.rawInput, ['input', 'patch'])
      if (patchInput !== undefined && patchInput.trimStart().startsWith('*** Begin Patch')) {
        return {
          name: 'apply_patch',
          arguments: safeJsonStringify({ input: patchInput }),
        }
      }
    }

    const isWriteName = rawName === 'write' || rawName === 'write_file' || rawName === 'create_file'
    const isEditOrWrite = kind === 'edit'
      || (state.diffs !== undefined && state.diffs.length > 0)
      || rawName === 'edit'
      || rawName === 'edit_file'
      || rawName === 'replace_file_content'
      || rawName === 'multi_replace_file_content'
      || rawName === 'str_replace_editor'
      || isWriteName
    if (isEditOrWrite && filePath !== undefined) {
      const firstDiff = state.diffs?.[0]
      if (firstDiff !== undefined && firstDiff.oldText === null) {
        return {
          name: 'write',
          arguments: safeJsonStringify({ file_path: filePath, content: firstDiff.newText }),
          filePath,
        }
      }
      if (isWriteName) {
        const content = firstDiff?.newText ?? rawInputExactString(state.rawInput, ['content', 'Content', 'file_text'])
        return {
          name: 'write',
          arguments: safeJsonStringify({
            file_path: filePath,
            ...content === undefined ? {} : { content },
          }),
          filePath,
        }
      }
      // Omit old_string/new_string when not yet known so diffCardModel falls
      // through cleanly to appliedDiffs(block.meta) on settle.
      return {
        name: 'edit',
        arguments: safeJsonStringify({ file_path: filePath }),
        filePath,
      }
    }

    if ((kind === 'read' || rawName === 'read' || rawName === 'read_file' || rawName === 'view_file') && filePath !== undefined) {
      const rawOffset = rawInputNumber(state.rawInput, ['offset', 'startLine', 'start_line', 'StartLine'])
        ?? state.locations?.[0]?.line
      const offset = rawOffset !== undefined && rawOffset >= 1 ? rawOffset : undefined
      let limit = rawInputNumber(state.rawInput, ['limit', 'lineCount', 'line_count'])
      if (limit === undefined) {
        const endLine = rawInputNumber(state.rawInput, ['endLine', 'end_line', 'EndLine'])
        const start = offset ?? 1
        if (endLine !== undefined && endLine >= start && endLine >= 1) {
          limit = endLine - start + 1
        }
      }
      const args: Record<string, unknown> = { file_path: filePath }
      if (offset !== undefined) args.offset = offset
      if (limit !== undefined && limit >= 1) args.limit = limit
      return {
        name: 'read',
        arguments: safeJsonStringify(args),
        filePath,
        ...offset === undefined ? {} : { offset },
        ...limit === undefined ? {} : { limit },
      }
    }

    const isShellName = rawName === 'bash' || rawName === 'run_command' || rawName === 'exec_command' || rawName === 'shell'
    const isCodeName = rawName === 'run_code' || rawName === 'execute_code' || rawName === 'repl' || rawName === 'python'
    if (isCodeName || (kind === 'execute' && state.command === undefined && !isShellName)) {
      const code = rawInputExactString(state.rawInput, ['code', 'Code', 'script', 'Script'])
      if (code !== undefined) {
        const description = rawInputString(state.rawInput, ['description', 'toolSummary'])
        return {
          name: 'run_code',
          arguments: safeJsonStringify({
            code,
            ...description === undefined ? {} : { description },
          }),
        }
      }
    }

    if (kind === 'execute' || state.command !== undefined || isShellName) {
      if (!(isPending && state.command === undefined && isEmptyRecordInput(state.rawInput))) {
        const command = state.command ?? state.title
        const description = rawInputString(state.rawInput, ['description', 'toolSummary'])
          ?? (state.title.trim() !== '' ? state.title.trim() : command)
        const workdir = resolveFilePath(
          rawInputString(state.rawInput, ['workdir', 'cwd', 'Workdir', 'Cwd', 'DirectoryPath']),
          state.cwd,
        ) ?? state.cwd
        return {
          name: 'bash',
          arguments: safeJsonStringify({ command, description, workdir }),
        }
      }
    }

    if (rawName === 'web_search' || rawName === 'websearch' || rawName === 'search_web' || rawName === 'google_web_search') {
      let queries: string[] | undefined
      if (isRecord(state.rawInput) && Array.isArray(state.rawInput.queries)) {
        const list = state.rawInput.queries.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
          .map(item => item.trim())
        if (list.length > 0) queries = list
      }
      if (queries === undefined) {
        const single = rawInputString(state.rawInput, ['query', 'Query', 'q', 'search_query'])
        if (single !== undefined) queries = [single]
        else if (!isPending && state.rawInput === undefined && state.title.trim() !== '') queries = [state.title.trim()]
      }
      if (queries !== undefined) {
        return {
          name: 'web_search',
          arguments: safeJsonStringify({ queries }),
        }
      }
    }

    if (
      kind === 'fetch'
      || rawName === 'web_fetch'
      || rawName === 'webfetch'
      || rawName === 'fetch'
      || rawName === 'fetch_url'
      || rawName === 'read_url_content'
    ) {
      let url = rawInputString(state.rawInput, ['url', 'uri', 'Url', 'URI', 'href'])
      if (url === undefined && !isPending) {
        url = state.title.match(/https?:\/\/\S+/)?.[0]
      }
      if (url !== undefined) {
        return {
          name: 'web_fetch',
          arguments: safeJsonStringify({ url }),
        }
      }
    }

    const hasGlobOnlyInput = isRecord(state.rawInput)
      && (state.rawInput.glob !== undefined || state.rawInput.file_pattern !== undefined)
      && state.rawInput.pattern === undefined
      && state.rawInput.query === undefined
      && state.rawInput.regex === undefined
    if (
      rawName === 'glob'
      || rawName === 'find_by_name'
      || rawName === 'find_files'
      || (kind === 'search' && hasGlobOnlyInput)
    ) {
      const pattern = rawInputString(state.rawInput, ['pattern', 'Pattern', 'glob', 'file_pattern', 'query'])
        ?? (!isPending && !isEmptyRecordInput(state.rawInput) && state.title.trim() !== '' ? state.title.trim() : undefined)
      if (pattern !== undefined) {
        const searchPath = resolveFilePath(
          rawInputString(state.rawInput, ['path', 'Path', 'SearchDirectory', 'dir', 'directory']),
          state.cwd,
        )
        return {
          name: 'glob',
          arguments: safeJsonStringify({
            pattern,
            ...searchPath === undefined ? {} : { path: searchPath },
          }),
        }
      }
    }

    if (
      kind === 'search'
      || rawName === 'grep'
      || rawName === 'grep_search'
      || rawName === 'search'
      || rawName === 'ripgrep'
      || rawName === 'rg'
    ) {
      if (!(isPending && isEmptyRecordInput(state.rawInput))) {
        const pattern = rawInputString(state.rawInput, ['pattern', 'Pattern', 'query', 'Query', 'regex']) ?? state.title
        const searchPath = resolveFilePath(
          rawInputString(state.rawInput, ['path', 'Path', 'SearchPath', 'SearchDirectory', 'dir', 'directory']),
          state.cwd,
        )
        return {
          name: 'grep',
          arguments: safeJsonStringify({
            pattern,
            ...searchPath === undefined ? {} : { path: searchPath },
          }),
        }
      }
    }

    if (rawName === 'skill' || rawName === 'use_skill' || rawName === 'activate_skill') {
      const skillName = rawInputString(state.rawInput, ['name', 'Name', 'skill', 'skill_name'])
      if (skillName !== undefined) {
        return {
          name: 'skill',
          arguments: safeJsonStringify({ name: skillName }),
        }
      }
    }

    if (rawName === 'subagent' || rawName === 'invoke_subagent' || rawName === 'task' || rawName === 'spawn_agent') {
      const prompt = rawInputString(state.rawInput, ['prompt', 'Prompt', 'task', 'message'])
      if (prompt !== undefined) {
        const description = rawInputString(state.rawInput, ['description', 'Role', 'role', 'TypeName', 'subagent_type'])
          ?? state.title
        return {
          name: 'subagent',
          arguments: safeJsonStringify({ description, prompt }),
        }
      }
    }

    if (rawName === 'exit_plan_mode' || rawName === 'exitplanmode') {
      const plan = rawInputExactString(state.rawInput, ['plan', 'markdown'])
      if (plan !== undefined && /^#\s+\S/.test(plan.trim())) {
        return {
          name: 'exit_plan_mode',
          arguments: safeJsonStringify({ plan }),
        }
      }
    }

    const effectiveKind = inferEffectiveToolKind(state.toolKind, state.toolName, state.title)
    const resolvedLocations = state.locations?.map(loc => ({
      path: resolveFilePath(loc.path, state.cwd) ?? loc.path,
      ...loc.line === undefined ? {} : { line: loc.line },
    })) ?? []
    return {
      name: 'acp_tool',
      arguments: safeJsonStringify({
        title: state.title,
        ...state.toolName === undefined ? {} : { name: state.toolName },
        ...effectiveKind === undefined ? {} : { kind: effectiveKind },
        ...resolvedLocations.length === 0 ? {} : { locations: resolvedLocations },
        ...state.rawInput === undefined ? {} : { input: toJsonSafe(state.rawInput) },
      }),
    }
  }

  private appendToolResult(session: NativeSessionLike, turn: TurnState, state: ToolState): void {
    const failed = state.status === 'failed'
    let meta: Record<string, unknown> | undefined
    let text = ''
    let isError = failed
    let errorObj: { readonly name: string; readonly code: string; readonly reason: string } | undefined

    if (state.name === 'ask_user_question') {
      if (state.questionVerdict === 'declined') {
        isError = true
        text = 'the user cancelled ask_user_question'
        errorObj = { name: 'UserQuestionError', code: 'ASK_CANCELLED', reason: text }
      } else if (state.questionVerdict === 'cancelled') {
        isError = true
        text = 'ask_user_question was aborted before the user answered'
        errorObj = { name: 'UserQuestionError', code: 'ASK_ABORTED', reason: text }
      } else if (state.questionAnswers !== undefined && state.questionAnswers.length > 0) {
        isError = false
        text = JSON.stringify({ answers: state.questionAnswers })
      } else {
        text = state.output ?? state.detail ?? (failed ? `${state.title} failed` : `${state.title} completed`)
      }
    } else if (state.name === 'todo_write') {
      const todos = state.advertisedTodos
      if (!failed && todos !== undefined) {
        const todosKey = safeJsonStringify(todos)
        if (turn.lastWrittenTodosKey !== todosKey) {
          turn.lastWrittenTodosKey = todosKey
          session.append([['todo/write', { todos: [...todos] }]])
        }
      }
      const rawText = state.output ?? state.detail
      if (rawText !== undefined && rawText !== 'OK' && rawText !== `${state.title} completed`) {
        text = rawText
      } else if (todos !== undefined) {
        const pending = todos.filter(item => item.status === 'pending').length
        const inProgress = todos.filter(item => item.status === 'in_progress').length
        const completed = todos.filter(item => item.status === 'completed').length
        text = `Updated todo list: ${pending} pending, ${inProgress} in progress, ${completed} completed.`
      } else {
        text = failed ? `${state.title} failed` : `${state.title} completed`
      }
    } else if (state.name === 'bash') {
      // terminalCardModel requires isError: false and parses trailing `[exit code: N]`.
      isError = false
      const workdir = resolveFilePath(rawInputString(state.rawInput, ['workdir', 'cwd', 'Workdir', 'Cwd', 'DirectoryPath']), state.cwd) ?? state.cwd
      meta = { cwd: workdir }
      const rawOutput = state.output ?? state.detail ?? ''
      const exitSuffix = state.exitCode !== undefined && state.exitCode !== null && state.exitCode !== 0
        ? `\n[exit code: ${state.exitCode}]`
        : failed && (state.exitCode === undefined || state.exitCode === null)
          ? '\n[exit code: 1]'
          : ''
      text = `${rawOutput}${exitSuffix}`.trimStart()
      if (text === '') text = failed ? '[exit code: 1]' : '(no output)'
    } else if (state.name === 'edit' || state.name === 'write' || state.name === 'apply_patch') {
      const effectiveDiffs = state.diffs !== undefined && state.diffs.length > 0
        ? state.diffs
        : (!failed && state.name === 'edit' && state.filePath !== undefined
            ? synthesizeInputDiffs(state.filePath, state.rawInput)
            : undefined)
      if (effectiveDiffs !== undefined && effectiveDiffs.length > 0) {
        const targetPath = resolveFilePath(state.filePath ?? effectiveDiffs[0]?.path, state.cwd) ?? effectiveDiffs[0]!.path
        isError = false
        meta = {
          path: targetPath,
          diffs: effectiveDiffs.map(diff => ({
            path: resolveFilePath(diff.path, state.cwd) ?? diff.path,
            oldText: diff.oldText,
            newText: diff.newText,
          })),
        }
        text = state.detail ?? state.output ?? `Updated ${targetPath}`
      } else {
        text = state.output ?? state.detail ?? (failed ? `${state.title} failed` : `${state.title} completed`)
        if (state.locations !== undefined && state.locations.length > 0) {
          meta = {
            locations: state.locations.map(loc => ({
              path: resolveFilePath(loc.path, state.cwd) ?? loc.path,
              ...loc.line === undefined ? {} : { line: loc.line },
            })),
          }
        }
      }
    } else if (state.name === 'read' && state.filePath !== undefined && !failed) {
      const rawText = state.detail ?? state.output ?? ''
      const payload = buildReadPayload(state.filePath, state.offset, rawText)
      meta = payload.meta
      text = payload.body
    } else if (state.name === 'subagent') {
      // Omit meta so subagentDetails renders the Markdown reply and task prompt card.
      text = state.output ?? state.detail ?? (failed ? `${state.title} failed` : `${state.title} completed`)
    } else {
      const hasExplicitOutput = state.output !== undefined || state.detail !== undefined
      text = state.output ?? state.detail ?? (failed ? `${state.title} failed` : `${state.title} completed`)
      const extraMeta: Record<string, unknown> = {}
      if (state.locations !== undefined && state.locations.length > 0) {
        extraMeta.locations = state.locations.map(loc => ({
          path: resolveFilePath(loc.path, state.cwd) ?? loc.path,
          ...loc.line === undefined ? {} : { line: loc.line },
        }))
      }
      if (!failed && state.diffs !== undefined && state.diffs.length > 0) {
        extraMeta.diffs = state.diffs.map(diff => ({
          path: resolveFilePath(diff.path, state.cwd) ?? diff.path,
          oldText: diff.oldText,
          newText: diff.newText,
        }))
      }
      if (!failed && !hasExplicitOutput) {
        extraMeta.syntheticOutput = true
      }
      if (Object.keys(extraMeta).length > 0) meta = extraMeta
    }

    this.appendToolResultEvent(session, turn, state, {
      text,
      isError,
      ...meta === undefined ? {} : { meta },
      ...isError
        ? { error: errorObj ?? { name: 'AcpToolError', code: 'TOOL_FAILED', reason: text.slice(0, 500) } }
        : {},
    })
  }

  private appendToolResultEvent(
    session: NativeSessionLike,
    turn: TurnState,
    state: ToolState,
    payload: {
      readonly text: string
      readonly isError: boolean
      readonly meta?: Record<string, unknown>
      readonly error?: { readonly name: string; readonly code: string; readonly reason: string }
    },
  ): void {
    const resultData: Record<string, unknown> = {
      turn: turn.turn,
      step: turn.step,
      ...payload.meta === undefined ? {} : { meta: payload.meta },
      ...payload.error === undefined ? {} : { error: payload.error },
      message: {
        id: randomUUID(),
        role: 'tool',
        source: { kind: 'tool', callId: state.dshCallId },
        toolCallId: state.dshCallId,
        isError: payload.isError,
        content: [{ type: 'text', text: payload.text }],
      },
    }
    session.append([['tool/result', resultData, { surfaceOp: 'append' }]])
    state.settled = true
    turn.openToolIds.delete(state.dshCallId)
  }

  private appendInterruptedToolResult(
    session: NativeSessionLike,
    turn: TurnState,
    state: ToolState,
    reason: NativeTurnEndReason,
  ): void {
    if (state.name === 'ask_user_question') {
      if (state.questionVerdict !== 'accepted' && state.questionVerdict !== 'declined') {
        state.questionVerdict = 'cancelled'
      }
      this.appendToolResult(session, turn, state)
      return
    }
    const label = reason.kind === 'cancelled'
      ? 'Cancelled before completion'
      : reason.kind === 'max-tokens'
        ? 'Stopped at token limit before completion'
        : reason.kind === 'error'
          ? reason.message
          : 'Interrupted before completion'
    if (state.name === 'bash') {
      state.output = state.output ? `${state.output}\n${label}` : label
      state.exitCode = -1
      state.status = 'failed'
      this.appendToolResult(session, turn, state)
      return
    }
    this.appendToolResultEvent(session, turn, state, {
      text: label,
      isError: true,
      error: {
        name: 'AcpToolInterrupted',
        code: reason.kind === 'cancelled' ? 'CANCELLED' : 'INTERRUPTED',
        reason: label.slice(0, 500),
      },
    })
  }

  private toTurnEndReason(reason: NativeTurnEndReason): Record<string, unknown> {
    switch (reason.kind) {
      case 'completed':
        return { kind: 'completed' }
      case 'cancelled':
        return { kind: 'aborted', reason: { kind: 'user' } }
      case 'max-tokens':
        return { kind: 'max-tokens' }
      case 'interrupted':
        return { kind: 'interrupted' }
      case 'error':
        return {
          kind: 'error',
          error: {
            message: reason.message,
            code: reason.code ?? 'ACP_ERROR',
          },
        }
    }
  }
}
