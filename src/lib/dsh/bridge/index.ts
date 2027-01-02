/**
 * Bridges interactive ACP session state onto real DSH native v4 `Session`s.
 *
 * Composes `stream.ts` (live deltas & assistant message commits),
 * `tool-mapper.ts` (Read/Diff/Terminal/question mapping), and `takeover.ts`
 * (preflight & zero-copy `releaseToDsh`).
 *
 * @module @miorin/dsh-acp-agents/dsh/bridge
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ExtractedToolFields } from '../../acp-client.js'
import type { DshLoggedQuestion } from '../elicitation-log.js'
import type { NativeTokenUsage } from '../token-usage.js'
import type { AcpPlanItem, AcpPromptAttachment, AcpToolStatus } from '../../session-protocol.js'
import {
  CORDIS_ROOT,
  advanceStep,
  closeActiveBlock,
  commitAssistantStream,
  deferElicitationIfToolsOpen,
  emitChunk,
  emitEvent,
  emitSteerMessage,
  ensureStreamStarted,
  extractFirstUserPrompt,
  foldLastTurn,
  formatAttachmentFallback,
  getService,
  hasSystemHead,
  normalizeModelId,
  queueToolResult,
  toTurnEndReason,
  type CreateNativeSessionInput,
  type ElicitationOutcome,
  type NativeAgentDefaultModelService,
  type NativeAgentsService,
  type NativeAttachmentService,
  type NativeFsService,
  type NativeHandle,
  type NativePromptAdmissionPart,
  type NativeSessionLike,
  type NativeSessionStoreService,
  type NativeTurnEndReason,
  type NativeWorkingDirectoryService,
  type NativeWorkspaceRegistryService,
  type OpenNativeTurnInput,
  type TurnState,
} from './stream.js'
import {
  coldSummaryOf,
  hasNativeAgent,
  lastLoggedPressureTokens,
  preflightRelease,
  releaseToDsh,
  type TakeoverHost,
} from './takeover.js'
import {
  advertiseSyntheticQuestion,
  advertiseToolState,
  appendInterruptedToolResult,
  appendToolResult,
  applyElicitationOutcome,
  classifyToolForAdvertisement,
  mergeToolFields,
  normalizeTodoStatus,
  safeJsonStringify,
} from './tool-mapper.js'

export type { CreateNativeSessionInput, NativeTurnEndReason, OpenNativeTurnInput }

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
    const rawRoot: unknown = Reflect.get(this.ctx, CORDIS_ROOT)
    const rootCtx = typeof rawRoot === 'object' && rawRoot !== null && 'get' in rawRoot && typeof rawRoot.get === 'function'
      ? rawRoot as Pick<Context, 'get'>
      : undefined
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

    ensureStreamStarted(this.ctx, handle.session, turn)
    if (turn.activeBlockType !== 'reasoning') {
      closeActiveBlock(this.ctx, handle.session, turn)
      turn.activeBlockIndex += 1
      turn.activeBlockType = 'reasoning'
      turn.blocks.push({ type: 'reasoning', text: '' })
      emitChunk(this.ctx, handle.session, turn, {
        type: 'block-start',
        index: turn.activeBlockIndex,
        blockType: 'reasoning',
      })
    }
    const block = turn.blocks.at(-1)
    if (block?.type === 'reasoning') block.text += text
    emitChunk(this.ctx, handle.session, turn, {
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

    ensureStreamStarted(this.ctx, handle.session, turn)
    const current = turn.blocks.at(-1)
    const messageChanged = current?.type === 'text'
      && messageId !== undefined
      && current.messageId !== undefined
      && current.messageId !== messageId
    if (turn.activeBlockType !== 'text' || messageChanged) {
      closeActiveBlock(this.ctx, handle.session, turn)
      turn.activeBlockIndex += 1
      turn.activeBlockType = 'text'
      turn.blocks.push({
        type: 'text',
        text: '',
        ...messageId === undefined ? {} : { messageId },
      })
      emitChunk(this.ctx, handle.session, turn, {
        type: 'block-start',
        index: turn.activeBlockIndex,
        blockType: 'text',
      })
    } else if (current?.type === 'text' && current.messageId === undefined && messageId !== undefined) {
      current.messageId = messageId
    }
    const block = turn.blocks.at(-1)
    if (block?.type === 'text') block.text += text
    emitChunk(this.ctx, handle.session, turn, {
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
    commitAssistantStream(this.ctx, handle.session, turn)
    if (turn.stepSettledTools || turn.stepHasAssistantMessage) {
      advanceStep(handle.session, turn)
    }
    emitSteerMessage(handle.session, turn, text, content)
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
        phase: { kind: 'pending' },
        cwd: turn.cwd,
      }
      turn.tools.set(acpToolCallId, state)
    }
    state.sawAcpToolUpdate = true
    mergeToolFields(state, fields, nextStatus)

    if (state.phase.kind === 'pending') {
      const spec = classifyToolForAdvertisement(state)
      if (spec.name === 'acp_tool' && (state.status === 'pending' || state.status === undefined)) {
        return
      }
      advertiseToolState(this.ctx, handle.session, turn, state, spec)
    }

    if (state.phase.kind === 'advertised' && (state.status === 'completed' || state.status === 'failed')) {
      queueToolResult(handle.session, turn, state, (s, t) => this.flushSettledToolBatch(s, t))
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
    if (matched !== undefined && matched.phase.kind !== 'settled') {
      if (matched.phase.kind !== 'pending' && matched.name === 'ask_user_question') {
        turn.elicitationBindings.set(requestId, { kind: 'tool', acpToolCallId: matched.acpToolCallId })
        return
      }
      if (matched.phase.kind === 'pending') {
        matched.advertisedQuestions = questions
        advertiseToolState(this.ctx, handle.session, turn, matched, {
          name: 'ask_user_question',
          arguments: safeJsonStringify({ questions }),
        })
        turn.elicitationBindings.set(requestId, { kind: 'tool', acpToolCallId: matched.acpToolCallId })
        return
      }
    }

    const acpToolCallId = `elicitation:${requestId}`
    const dshCallId = `call-${randomUUID()}`
    if (deferElicitationIfToolsOpen(turn, requestId, acpToolCallId, dshCallId, questions)) {
      return
    }

    advertiseSyntheticQuestion(this.ctx, handle.session, turn, requestId, acpToolCallId, dshCallId, questions)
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
      if (deferElicitationIfToolsOpen(turn, requestId, acpToolCallId, dshCallId, outcome.questions, outcome)) {
        return
      }
      advertiseSyntheticQuestion(this.ctx, handle.session, turn, requestId, acpToolCallId, dshCallId, outcome.questions)
      binding = turn.elicitationBindings.get(requestId)
      if (binding === undefined) return
    }

    if (binding.kind === 'deferred') {
      binding.outcome = outcome
      return
    }

    const state = turn.tools.get(binding.acpToolCallId)
    if (state === undefined || state.phase.kind === 'settled') return
    applyElicitationOutcome(handle.session, turn, state, outcome, (s, t) => this.flushSettledToolBatch(s, t))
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
        if (state.phase.kind === 'pending') {
          advertiseToolState(this.ctx, handle.session, turn, state)
        }
      }
      commitAssistantStream(this.ctx, handle.session, turn, [], usage, contextUsedTokens)
      for (const state of turn.pendingResults.splice(0)) {
        if (state.phase.kind !== 'settled') {
          appendToolResult(handle.session, turn, state)
        }
      }
      for (const state of turn.tools.values()) {
        if (state.phase.kind === 'advertised' || state.phase.kind === 'result-ready') {
          state.phase = { kind: 'result-ready' }
          appendInterruptedToolResult(handle.session, turn, state, reason)
        }
      }
      if (turn.pendingDeferredElicitations.length > 0) {
        this.flushDeferredElicitations(handle.session, turn, reason)
      }
      if (turn.pendingSteers.length > 0) {
        advanceStep(handle.session, turn)
        for (const steer of turn.pendingSteers.splice(0)) {
          emitSteerMessage(handle.session, turn, steer.text, steer.content)
        }
      }
      const turnEndReason = toTurnEndReason(reason)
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
      const coldSummary = preserveListing && handle.dispose !== undefined ? coldSummaryOf(this.ctx, handle) : undefined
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


  private get takeoverHost(): TakeoverHost {
    return {
      ctx: this.ctx,
      handles: this.handles,
      agentRegistry: () => this.agentRegistry(),
      awaitOpeningTurn: id => this.awaitOpeningTurn(id),
      hasOpenTurn: id => this.hasOpenTurn(id),
      settleTurn: (id, reason, preserve) => this.settleTurn(id, reason, preserve),
      hibernate: (id, preserveListing) => this.hibernate(id, preserveListing),
    }
  }

  /** A native writer may outlive a failed handoff and a reload of this plugin. */
  hasNativeAgent(sessionId: string): boolean {
    return hasNativeAgent(this.takeoverHost, sessionId)
  }

  /** Check that DSH can take over before interrupting ACP work. Presets are optional. */
  preflightRelease(): Promise<void> {
    return preflightRelease(this.takeoverHost)
  }

  lastLoggedPressureTokens(sessionId: string): number | undefined {
    return lastLoggedPressureTokens(this.takeoverHost, sessionId)
  }

  releaseToDsh(sessionId: string, reserve?: () => Promise<void>): Promise<number | undefined> {
    return releaseToDsh(this.takeoverHost, sessionId, reserve)
  }

  async dispose(): Promise<void> {
    await Promise.allSettled(this.opening.values())
    const ids = new Set([...this.turns.keys(), ...this.handles.keys()])
    await Promise.allSettled([...ids].map(id => this.hibernate(id)))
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


  private flushDeferredElicitations(
    session: NativeSessionLike,
    turn: TurnState,
    interruptReason?: NativeTurnEndReason,
  ): void {
    const queue = turn.pendingDeferredElicitations.splice(0)
    for (const requestId of queue) {
      const binding = turn.elicitationBindings.get(requestId)
      if (binding === undefined || binding.kind !== 'deferred') continue
      const state = advertiseSyntheticQuestion(
        this.ctx,
        session,
        turn,
        requestId,
        binding.acpToolCallId,
        binding.dshCallId,
        binding.questions,
      )
      if (binding.outcome !== undefined) {
        applyElicitationOutcome(session, turn, state, binding.outcome, (s, t) => this.flushSettledToolBatch(s, t), false)
        state.phase = { kind: 'result-ready' }
        state.status = binding.outcome.kind === 'accepted' ? 'completed' : 'failed'
        turn.openToolIds.delete(state.dshCallId)
        appendToolResult(session, turn, state)
        turn.stepSettledTools = true
      } else if (interruptReason !== undefined) {
        state.questionOutcome = { kind: 'cancelled' }
        state.phase = { kind: 'result-ready' }
        appendInterruptedToolResult(session, turn, state, interruptReason)
        turn.stepSettledTools = true
      }
    }
  }

  private flushSettledToolBatch(session: NativeSessionLike, turn: TurnState): void {
    if (turn.pendingResults.length === 0) return
    commitAssistantStream(this.ctx, session, turn)
    const ready = turn.pendingResults.splice(0)
    for (const state of ready) {
      if (state.phase.kind !== 'settled') {
        appendToolResult(session, turn, state)
      }
    }
    turn.stepSettledTools = true
    if (turn.pendingDeferredElicitations.length > 0 && turn.openToolIds.size === 0) {
      this.flushDeferredElicitations(session, turn)
    }
    if (turn.pendingSteers.length > 0 && turn.openToolIds.size === 0) {
      advanceStep(session, turn)
      for (const steer of turn.pendingSteers.splice(0)) {
        emitSteerMessage(session, turn, steer.text, steer.content)
      }
    }
  }

}
