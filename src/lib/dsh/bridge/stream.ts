/**
 * Native V4 `Session` streaming types, event emission helpers, and
 * `agent/assistant-stream` block/attempt commitment utilities.
 *
 * @module @miorin/dsh-acp-agents/dsh/bridge/stream
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { isRecord } from '../../acp-client.js'
import type { DshLoggedAnswer, DshLoggedQuestion } from '../elicitation-log.js'
import { splitTurnUsageForContext, type NativeTokenUsage } from '../token-usage.js'
import type { AcpPlanItem, AcpPromptAttachment, AcpToolDiff, AcpToolStatus, AcpWakeMeta } from '../../session-protocol.js'

export const CORDIS_ROOT = Symbol.for('cordis.root')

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

export interface NativeSessionEventLike {
  readonly type: string
  readonly seq: number
  readonly data?: Record<string, unknown>
}

export interface NativeSessionLike {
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

export interface NativeSessionListMetadata {
  readonly blank?: boolean
  readonly lastPromptAt?: number
}

export interface NativeSessionQueryService {
  getListMetadata?(session: NativeSessionLike): NativeSessionListMetadata
}

export interface NativeSessionProjectionsService {
  summaryKeys?(): Iterable<string>
  getProjections?(
    session: NativeSessionLike,
    keys: Iterable<string>,
  ): { readonly asOfSeq: number; readonly values: Readonly<Record<string, unknown>> } | { readonly error: unknown }
}

export interface NativeSessionStoreService {
  get(sessionId: string): NativeSessionLike | undefined
  flush(session: NativeSessionLike): Promise<void>
}

export interface NativeWorkspaceLike {
  readonly id?: string
  readonly defaultEnvironmentId?: string
  readonly sessionIds?: readonly string[]
  attachSession(sessionId: string): Promise<void>
}

export type NativePromptAdmissionPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mediaType: string; readonly data: string; readonly name?: string }

export interface NativeAttachmentService {
  admitPromptContent?(content: readonly NativePromptAdmissionPart[]): Promise<readonly Record<string, unknown>[]>
}

export interface NativeWorkspaceRegistryService {
  get?(id: string): NativeWorkspaceLike | undefined
  list?(): readonly NativeWorkspaceLike[]
  readonly environments?: {
    mainDirectory?(id: string): string
  }
}

export interface NativeSessionControllerService {
  resolveAgent(sessionId: string): Promise<unknown>
}

export interface NativeAgentLike {
  readonly id: string
  readonly ctx?: Context
  readonly session: NativeSessionLike
}

export interface NativeAgentPresetsService {
  resolve?(id?: string): Promise<{ readonly id: string; readonly broken?: string }>
  presetForSession?(session: NativeSessionLike): string | null
  composedPreset?(ctx: Context): string | undefined
  select?(agent: NativeAgentLike, agentPreset: string): Promise<string>
}

export interface NativeAgentHandleLike {
  readonly agent: NativeAgentLike
  dispose(): Promise<void>
}

export interface NativeAgentDefaultModelService {
  currentSelection?(): {
    readonly provider?: string
    readonly model?: string
    readonly reasoningEffort?: unknown
  }
}

export interface NativeFsService {
  resolve?(path: string): Promise<string>
  processPath?(resolved: string): string
}

export interface NativeAgentsService {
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

export interface NativeWorkingDirectoryService {
  get?(target: unknown): string | undefined
}

export interface NativeHandle {
  readonly sessionId: string
  readonly session: NativeSessionLike
  readonly dispose?: () => Promise<void>
  readonly borrowed: boolean
  readonly cwd: string
  lastContextKey?: string
}

export type BufferedBlock =
  | { readonly type: 'reasoning'; text: string }
  | { readonly type: 'text'; text: string; messageId?: string }

export interface ToolState {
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

export interface LoggedTodoItem {
  readonly content: string
  readonly status: 'pending' | 'in_progress' | 'completed'
}

export type ElicitationOutcome =
  | {
      readonly kind: 'accepted'
      readonly questions: readonly DshLoggedQuestion[]
      readonly answers: readonly DshLoggedAnswer[]
    }
  | {
      readonly kind: 'declined' | 'cancelled'
      readonly questions: readonly DshLoggedQuestion[]
    }

export type ElicitationBinding =
  | { readonly kind: 'tool'; readonly acpToolCallId: string }
  | {
      readonly kind: 'deferred'
      readonly acpToolCallId: string
      readonly dshCallId: string
      readonly questions: readonly DshLoggedQuestion[]
      outcome?: ElicitationOutcome
    }

export interface TurnState {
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

export function normalizeModelId(model: string | undefined): string | undefined {
  if (typeof model !== 'string') return undefined
  const trimmed = model.trim()
  return trimmed !== '' ? trimmed : undefined
}

export function getService<T>(ctx: Pick<Context, 'get'>, name: string): T | undefined {
  return (ctx as { get?: (key: string) => unknown }).get?.(name) as T | undefined
}

export function emitEvent(ctx: Pick<Context, 'emit'>, event: string, ...args: unknown[]): void {
  const emit = (ctx as { emit?: (name: string, ...rest: unknown[]) => unknown }).emit
  if (typeof emit === 'function') {
    emit.call(ctx, event, ...args)
  }
}

export function extractFirstUserPrompt(session: NativeSessionLike | undefined): string | undefined {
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

export function foldLastTurn(session: NativeSessionLike): number {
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

export function hasSystemHead(session: NativeSessionLike): boolean {
  const events = session.events
  if (!Array.isArray(events)) return false
  return events.some(event => event.type === 'system/message')
}

export function formatAttachmentFallback(attachment: AcpPromptAttachment): string {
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


export function advanceStep(session: NativeSessionLike, turn: TurnState): void {
  session.append([
    ['step/end', { turn: turn.turn, step: turn.step }],
    ['step/start', { turn: turn.turn, step: turn.step + 1 }],
  ])
  turn.step += 1
  turn.stepSettledTools = false
  turn.stepHasAssistantMessage = false
}

export function ensureStreamStarted(ctx: Pick<Context, 'emit'>, session: NativeSessionLike, turn: TurnState): void {
  if (turn.streamStarted) return
  if ((turn.stepSettledTools || turn.stepHasAssistantMessage) && turn.openToolIds.size === 0) {
    advanceStep(session, turn)
  }
  turn.attemptId = `attempt-${randomUUID()}`
  turn.revision = 0
  turn.chunkIndex = 0
  turn.activeBlockIndex = -1
  turn.activeBlockType = undefined
  turn.blocks = []
  turn.streamStarted = true
  turn.revision += 1
  emitEvent(ctx, 'agent/assistant-stream', {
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

export function emitChunk(ctx: Pick<Context, 'emit'>, session: NativeSessionLike, turn: TurnState, chunk: Record<string, unknown>): void {
  if (!turn.streamStarted || turn.attemptId === undefined) return
  turn.revision += 1
  const index = turn.chunkIndex
  turn.chunkIndex += 1
  emitEvent(ctx, 'agent/assistant-stream', {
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

export function closeActiveBlock(ctx: Pick<Context, 'emit'>, session: NativeSessionLike, turn: TurnState): void {
  if (turn.activeBlockType === undefined || turn.activeBlockIndex < 0) return
  const block = turn.blocks.at(-1)
  if (block !== undefined) {
    const closedBlock = block.type === 'reasoning'
      ? { type: 'reasoning', text: block.text }
      : { type: 'text', text: block.text }
    emitChunk(ctx, session, turn, {
      type: 'block-end',
      index: turn.activeBlockIndex,
      block: closedBlock,
    })
  }
  turn.activeBlockType = undefined
}

export function appendAttemptUsage(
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

export function commitAssistantStream(
  ctx: Pick<Context, 'emit'>,
  session: NativeSessionLike,
  turn: TurnState,
  extraToolCalls: readonly { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly arguments: string }[] = [],
  usage?: NativeTokenUsage,
  contextUsedTokens?: number,
): void {
  if (turn.streamStarted) {
    closeActiveBlock(ctx, session, turn)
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
      emitEvent(ctx, 'agent/assistant-stream', {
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
        advanceStep(session, turn)
      }
      if (split.priorUsage !== undefined) appendAttemptUsage(session, turn, split.priorUsage)
      appendAttemptUsage(session, turn, split.finalUsage)
    }
    return
  }

  if (split?.priorUsage !== undefined) {
    appendAttemptUsage(session, turn, split.priorUsage)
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
    emitEvent(ctx, 'agent/assistant-stream', {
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

export function userMessageEntry(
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

export function emitSteerMessage(
  session: NativeSessionLike,
  turn: TurnState,
  text: string,
  content?: readonly Record<string, unknown>[],
): void {
  session.append([userMessageEntry(turn.profileId, content ?? text, { acpSteer: true })])
}

export function deferElicitationIfToolsOpen(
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

export function queueToolResult(
  session: NativeSessionLike,
  turn: TurnState,
  state: ToolState,
  flushSettledToolBatch: (session: NativeSessionLike, turn: TurnState) => void,
): void {
  state.resultReady = true
  turn.openToolIds.delete(state.dshCallId)
  turn.pendingResults.push(state)
  if (turn.openToolIds.size === 0) {
    flushSettledToolBatch(session, turn)
  }
}

export function toTurnEndReason(reason: NativeTurnEndReason): Record<string, unknown> {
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
