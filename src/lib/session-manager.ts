/**
 * Host-side owner of every interactive ACP session binding in `dsh-acp-agents`.
 *
 * Persists thin binding metadata (`acp_session` v2, no transcript duplication),
 * streams real-time conversation events into DSH native v4 `Session`s via
 * {@link NativeSessionBridge}, owns long-lived `AcpSessionProcess` instances,
 * keeps pending permission approvals in memory, supports `session/load` resume,
 * and hands sessions back to DSH in place with zero copy.
 *
 * @module @miorin/dsh-acp-agents/session-manager
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Domain, DomainFacility, KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import {
  AcpError,
  buildAcpPromptBlocks,
  contentBlockText,
  findOption,
  findPermissionOption,
  isRecord,
  optionValues,
  parseConfigOptions,
  readTokenUsage,
  readUsage,
  readWorkspaceAdditionalDirectories,
  resolveEffectiveMcpServers,
  truncateSafe,
} from './acp-core.js'
import {
  AcpResumeUnsupportedError,
  AcpSessionProcess,
  extractToolFields,
  type AcpElicitationRequest,
  type AcpPermissionRequest,
  type AcpSessionCallbacks,
  type AcpSessionLaunch,
  type ExtractedToolFields,
} from './acp-session.js'
import type {
  AcpAutonomousTurnOptions,
  AcpAutonomousTurnOutcome,
  AcpExtensionEvent,
  AcpSessionChangeEvent,
  AcpSessionsService,
} from './companion.js'
import type { AcpAgentsConfig, PermissionPolicy, ProfileConfig } from './config.js'
import { resolveTimeoutMs } from './deadline.js'
import { encodeFormElicitationAnswers, type DshLoggedAnswer, type ParsedFormElicitation } from './elicitation.js'
import { NativeSessionBridge, type NativeTurnEndReason } from './native-session-bridge.js'
import { AcpPromptQueue, AcpQueueChangedError, AcpQueueStorageError } from './prompt-queue.js'
import { releaseBlockers, remoteDeleteTarget, type AcpReleaseBlocker } from './release-policy.js'
import {
  sameMcpServers,
  sameProfileLaunchConfig,
  type AcpRuntimeSettingsStore,
  type SettingsChangeSource,
} from './runtime-settings.js'
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  type AcpAttachExternalSessionInput,
  type AcpConfigOption,
  type AcpConfigValue,
  type AcpConversationSummary,
  type AcpConversationView,
  type AcpExternalSessionListResult,
  type AcpMcpServerConfig,
  type AcpPendingPermission,
  type AcpPendingPermissionSummary,
  type AcpPendingQuestion,
  type AcpPendingQuestionSummary,
  type AcpPlanItem,
  type AcpProcessView,
  type AcpPromptAttachment,
  type AcpQuestionAnswerItem,
  type AcpStagedSessionView,
  type AcpStateView,
  type AcpToolStatus,
  type AcpWakeMeta,
} from './session-protocol.js'
import { conversationDomain, type ActionRequest, type ConversationRecord, type ProfilePreference } from './session-schema.js'

const TITLE_LIMIT = 80
const DEFAULT_AUTONOMOUS_QUIET_MS = 1_200

export class AcpOwnershipError extends AcpError {
  constructor() {
    super('session', 'This session has been handed back to DSH and is no longer controlled by ACP.')
  }
}

export class AcpHandoffStorageError extends AcpError {
  constructor() {
    super('session', 'Could not save the handoff. ACP still controls this session. Check storage and try again.')
  }
}

interface ActiveAutonomousTurn {
  readonly turnId: string
  readonly origin: 'companion' | 'acp'
  readonly onCancel?: () => void
  quietTimer?: ReturnType<typeof setTimeout>
}

export interface AcpSessionManagerOptions {
  readonly autonomousQuietMs?: number
}

interface RuntimeStart {
  readonly controller: AbortController
  readonly ready: Promise<AcpSessionProcess>
}

interface ManagedChild {
  readonly id: string
  readonly profileId: string
  readonly profileLabel: string
  readonly cwd: string
  readonly startedAt: number
  conversationId?: string
  stopping: boolean
}

interface StagedSink {
  record: ConversationRecord | undefined
}

interface StagedRuntime {
  readonly id: string
  readonly profileId: string
  readonly profileLabel: string
  readonly profileSnapshot: ProfileConfig
  readonly mcpServersSnapshot: readonly AcpMcpServerConfig[]
  readonly cwd: string
  status: 'starting' | 'ready'
  configOptions: ConversationRecord['configOptions']
  readonly controller: AbortController
  readonly sink: StagedSink
  ready: Promise<AcpSessionProcess>
  process: AcpSessionProcess | undefined
  idleTimer: ReturnType<typeof setTimeout> | undefined
  cancelled: boolean
  promoted: boolean
}

export type SessionChange = AcpSessionChangeEvent

function requireRemoteId(record: ConversationRecord): string {
  if (record.acpSessionId === undefined || record.acpSessionId.trim() === '') {
    throw new AcpError('session', 'The remote session ID is missing. Your history is saved. Let DSH take over or start a new conversation.')
  }
  return record.acpSessionId
}

function newId(): string {
  return randomUUID()
}

function newSessionId(): string {
  return `session-${randomUUID()}`
}

function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT - 1)}…` : line
}

function normalizePromptInput(
  text: string,
  attachments: readonly AcpPromptAttachment[] | undefined,
): { readonly trimmed: string; readonly attachments?: readonly AcpPromptAttachment[] } {
  const trimmed = text.trim()
  const list = attachments !== undefined && attachments.length > 0 ? attachments : undefined
  if (trimmed === '' && list === undefined) throw new AcpError('prompt', 'the prompt is empty')
  return {
    trimmed,
    ...list === undefined ? {} : { attachments: list },
  }
}

function promptTitleFallback(text: string, attachments?: readonly AcpPromptAttachment[]): string {
  if (text !== '') return firstLine(text)
  const first = attachments?.[0]
  if (first === undefined) return 'ACP session'
  const raw = first.name?.trim() || (first.type === 'image' ? 'Image' : 'File')
  return firstLine(raw)
}

function toolStatus(value: unknown): AcpToolStatus | undefined {
  if (value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'failed') return value
  return undefined
}

function parseIsoTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const ms = Date.parse(raw)
  return Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : undefined
}

function turnEndReasonForStopReason(stopReason: string | undefined, localCancelled: boolean): NativeTurnEndReason {
  if (localCancelled || stopReason === 'cancelled') return { kind: 'cancelled' }
  if (stopReason === 'max_tokens') return { kind: 'max-tokens' }
  if (stopReason === 'refusal') {
    return { kind: 'error', message: 'The ACP agent refused to continue this turn.', code: 'ACP_REFUSAL' }
  }
  if (stopReason === 'max_turn_requests') {
    return { kind: 'error', message: 'The ACP agent reached its maximum per-turn request limit.', code: 'ACP_MAX_TURN_REQUESTS' }
  }
  return { kind: 'completed' }
}

function cloneConfigOptions(options: readonly AcpConfigOption[]): ConversationRecord['configOptions'] {
  return options.map(option => ({
    id: option.id,
    name: option.name,
    ...option.description === undefined ? {} : { description: option.description },
    ...option.category === undefined ? {} : { category: option.category },
    type: option.type,
    currentValue: option.currentValue,
    ...option.options === undefined ? {} : { options: option.options.map(choice => ({ ...choice })) },
    ...option.groups === undefined ? {} : {
      groups: option.groups.map(group => ({
        ...group.group === undefined ? {} : { group: group.group },
        name: group.name,
        options: group.options.map(choice => ({ ...choice })),
      })),
    },
  }))
}

function readWorkingDirectory(ctx: Context): string | undefined {
  return ((ctx as { get?: (name: string) => unknown }).get?.('workingDirectory') as { readonly defaultDirectory?: string } | undefined)?.defaultDirectory
}

function slimPermissionSummary(permission: AcpPendingPermission): AcpPendingPermissionSummary {
  const heading = permission.title.trim().split(/[\r\n]/u, 1)[0] ?? ''
  const command = permission.command?.trim().split(/[\r\n]/u, 1)[0]
  const title = command && heading.includes(command) ? '' : truncateSafe(heading, TITLE_LIMIT - 1).replace('\n', '')
  return { requestId: permission.requestId, title, at: permission.at }
}

interface PendingQuestionRecord {
  readonly view: AcpPendingQuestion
  readonly parsed: ParsedFormElicitation
}

function slimQuestionSummary(question: AcpPendingQuestion): AcpPendingQuestionSummary {
  const heading = question.title.trim().split(/[\r\n]/u, 1)[0] ?? ''
  const title = truncateSafe(heading, TITLE_LIMIT - 1).replace('\n', '')
  return {
    requestId: question.requestId,
    title,
    questionCount: question.questionCount,
    at: question.at,
  }
}

interface PendingHandoff {
  readonly pressureTokens: number | undefined
}

interface SessionRuntimeSlot {
  runtime?: AcpSessionProcess
  start?: RuntimeStart
  stop?: Promise<void>
  waking: boolean
  cancelling: boolean
  startCancelled: boolean
  releasePhase?: 'preflight' | 'handoff'
  pendingHandoff?: PendingHandoff
  configuring: boolean
  autonomousTurn?: ActiveAutonomousTurn
  promptSettlement?: Promise<void>
  steerQueue?: Promise<void>
  idleTimer?: ReturnType<typeof setTimeout>
  openTools?: Set<string>
  permissions?: AcpPendingPermission[]
  questions?: PendingQuestionRecord[]
  turnContextUsed?: number
}

type DecodedContentUpdate =
  | { readonly kind: 'user_text'; readonly text: string }
  | { readonly kind: 'message'; readonly text: string; readonly messageId?: string }
  | { readonly kind: 'thought'; readonly text: string }
  | {
      readonly kind: 'tool'
      readonly toolCallId: string
      readonly fields: ExtractedToolFields
      readonly status?: AcpToolStatus
    }
  | { readonly kind: 'plan'; readonly entries: AcpPlanItem[] }
  | { readonly kind: 'usage'; readonly usage: NonNullable<ReturnType<typeof readUsage>> }

function decodePlanEntries(raw: unknown): AcpPlanItem[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap(item => isRecord(item) && typeof item.content === 'string'
    ? [{
        content: item.content,
        status: typeof item.status === 'string' ? item.status : 'pending',
        ...typeof item.priority === 'string' ? { priority: item.priority } : {},
      }]
    : [])
}

function decodeSessionContentUpdate(update: Record<string, unknown>): DecodedContentUpdate | undefined {
  switch (update.sessionUpdate) {
    case 'user_message_chunk': {
      const text = contentBlockText(update.content)
      return text !== undefined && text !== '' ? { kind: 'user_text', text } : undefined
    }
    case 'agent_message_chunk': {
      const text = contentBlockText(update.content)
      if (text === undefined || text === '') return undefined
      const messageId = typeof update.messageId === 'string' && update.messageId !== '' ? update.messageId : undefined
      return { kind: 'message', text, ...messageId === undefined ? {} : { messageId } }
    }
    case 'agent_thought_chunk': {
      const text = contentBlockText(update.content)
      return text !== undefined && text !== '' ? { kind: 'thought', text } : undefined
    }
    case 'tool_call':
    case 'tool_call_update': {
      const toolCallId = typeof update.toolCallId === 'string' && update.toolCallId !== '' ? update.toolCallId : undefined
      if (toolCallId === undefined) return undefined
      const status = toolStatus(update.status)
      return {
        kind: 'tool',
        toolCallId,
        fields: extractToolFields(update),
        ...status === undefined ? {} : { status },
      }
    }
    case 'plan':
      return { kind: 'plan', entries: decodePlanEntries(update.entries) }
    case 'usage_update': {
      const usage = readUsage(update)
      return usage !== undefined ? { kind: 'usage', usage } : undefined
    }
    default:
      return undefined
  }
}

const EFFORT_FALLBACK_IDS = ['reasoning_effort', 'effort', 'thought_level'] as const

/** Owns thin ACP session bindings, native `Session` streaming, and live ACP processes. */
export class AcpSessionManager {
  private readonly bridge: NativeSessionBridge
  private readonly records = new Map<string, ConversationRecord>()
  private readonly followUps = new AcpPromptQueue(id => {
    const record = this.records.get(id)
    if (record && !record.released) this.bump(record, { touchTime: false, immediate: true, catalog: true })
  })
  private readonly preferences = new Map<string, ProfilePreference>()
  private readonly preferenceWrites = new Map<string, Promise<void>>()
  private readonly mutatedPreferences = new Set<string>()
  private readonly slots = new Map<string, SessionRuntimeSlot>()
  private readonly archiveStops = new Map<string, Promise<void>>()
  private readonly pendingRemoteDeletes = new Set<Promise<void>>()
  private readonly writingTitles = new Set<string>()
  private readonly titleSeq = new Map<string, number>()
  private readonly children = new Map<string, ManagedChild>()
  private readonly writes = new Map<string, Promise<boolean>>()
  private readonly checkpoints = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly subscribers = new Set<(change: SessionChange) => void>()
  private readonly extensionListeners = new Map<string, Set<(event: AcpExtensionEvent) => void>>()
  private readonly profiles: ReadonlyMap<string, ProfileConfig>
  private readonly autonomousQuietMs: number
  private knownProfiles: ReadonlyMap<string, ProfileConfig>
  private staged: StagedRuntime | undefined
  private domain: Domain<typeof conversationDomain> | undefined
  private table: KvTable<string, ConversationRecord> | undefined
  private preferencesTable: KvTable<string, ProfilePreference> | undefined
  private storageFork: { dispose(): Promise<void> } | undefined
  private settingsUnsub: (() => void) | undefined
  private catalogRevision = 0
  private disposal: Promise<void> | undefined

  constructor(
    private readonly ctx: Context,
    private readonly config: AcpAgentsConfig,
    private readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle,
    private readonly runtimeSettings?: AcpRuntimeSettingsStore,
    options?: AcpSessionManagerOptions,
  ) {
    this.bridge = new NativeSessionBridge(ctx)
    this.profiles = new Map(config.profiles.map(profile => [profile.id, profile]))
    this.knownProfiles = this.snapshotProfiles()
    this.autonomousQuietMs = options?.autonomousQuietMs !== undefined && options.autonomousQuietMs > 0
      ? options.autonomousQuietMs
      : DEFAULT_AUTONOMOUS_QUIET_MS
    if (runtimeSettings !== undefined) {
      this.settingsUnsub = runtimeSettings.subscribe(source => {
        this.onRuntimeSettingsChanged(source)
      })
    }
  }

  /** The directory new conversations start in. */
  get defaultDirectory(): string {
    return this.config.defaultCwd ?? readWorkingDirectory(this.ctx) ?? process.cwd()
  }

  /** Whether `sessionId` is currently owned by ACP (blocks DSH's native `agent/pre-step`). */
  isAcpOwned(sessionId: string): boolean {
    const record = this.records.get(sessionId)
    return record !== undefined && !record.released
  }

  private getSlot(id: string): SessionRuntimeSlot | undefined {
    return this.slots.get(id)
  }

  private slot(id: string): SessionRuntimeSlot {
    let entry = this.slots.get(id)
    if (entry === undefined) {
      entry = {
        waking: false,
        cancelling: false,
        startCancelled: false,
        configuring: false,
      }
      this.slots.set(id, entry)
    }
    return entry
  }

  private pruneSlotIfIdle(id: string): void {
    const entry = this.slots.get(id)
    if (entry === undefined) return
    if (
      entry.runtime === undefined
      && entry.start === undefined
      && entry.stop === undefined
      && !entry.waking
      && !entry.cancelling
      && !entry.startCancelled
      && entry.releasePhase === undefined
      && entry.pendingHandoff === undefined
      && !entry.configuring
      && entry.autonomousTurn === undefined
      && entry.promptSettlement === undefined
      && entry.steerQueue === undefined
      && entry.idleTimer === undefined
      && (entry.openTools === undefined || entry.openTools.size === 0)
      && (entry.permissions === undefined || entry.permissions.length === 0)
      && (entry.questions === undefined || entry.questions.length === 0)
    ) {
      this.slots.delete(id)
    }
  }

  private clearOpenTools(id: string): void {
    const entry = this.getSlot(id)
    if (entry === undefined || entry.openTools === undefined) return
    entry.openTools = undefined
    this.pruneSlotIfIdle(id)
  }

  /** Whether `sessionId` is currently running or starting a turn. */
  isRunning(sessionId: string): boolean {
    const record = this.records.get(sessionId)
    if (record === undefined || record.released) return false
    return record.status === 'running' || record.status === 'starting' || this.getSlot(sessionId)?.autonomousTurn !== undefined
  }

  /** Register shutdown before returning to the workspace queue. Keep the binding for unarchive. */
  stopForArchive(id: string): Promise<void> {
    const pending = this.archiveStops.get(id)
    if (pending !== undefined) return pending
    if (this.disposal !== undefined || !this.isAcpOwned(id)) return Promise.resolve()
    const task = Promise.resolve().then(async () => {
      await this.disconnect(id)
      await this.bridge.hibernate(id, false)
    }).finally(() => { this.archiveStops.delete(id) })
    this.archiveStops.set(id, task)
    return task
  }

  /**
   * Reopen only the local writer. Its announcement restores the row, and owning it lets
   * takeover replace the Agent whose cached turn predates subsequent ACP messages.
   */
  async restoreAfterArchive(id: string): Promise<void> {
    await this.archiveStops.get(id)
    const record = this.records.get(id)
    if (!record || record.released || this.disposal) return
    await this.bridge.ensureSession(id, record.cwd)
  }

  /** Mirror an external native `session/title` rename into the thin binding record. */
  syncExternalTitle(sessionId: string, title: string): void {
    if (this.writingTitles.has(sessionId)) return
    const record = this.records.get(sessionId)
    if (record === undefined) return
    const trimmed = title.trim().slice(0, TITLE_LIMIT)
    if (trimmed === '' || record.title === trimmed) return
    record.title = trimmed
    record.titlePinned = true
    this.titleSeq.set(sessionId, (this.titleSeq.get(sessionId) ?? 0) + 1)
    this.bump(record, { touchTime: false, immediate: true, catalog: true })
    void this.persist(sessionId)
  }

  /** Subscribe to state and conversation mutations for SSE push. */
  subscribe(listener: (change: SessionChange) => void): () => void {
    this.subscribers.add(listener)
    return () => {
      this.subscribers.delete(listener)
    }
  }

  /** Subscribe to non-standard ACP notifications and unhandled/`_meta` updates for one `profileId`. */
  onExtension(profileId: string, listener: (event: AcpExtensionEvent) => void): () => void {
    const key = profileId.trim()
    if (key === '') throw new AcpError('configuration', 'profileId must be a non-empty string')
    let bucket = this.extensionListeners.get(key)
    if (bucket === undefined) {
      bucket = new Set()
      this.extensionListeners.set(key, bucket)
    }
    bucket.add(listener)
    let active = true
    return () => {
      if (!active) return
      active = false
      const current = this.extensionListeners.get(key)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.extensionListeners.delete(key)
    }
  }

  /** Build the optional Host companion service (`acpSessions`) backed by this manager. */
  createCompanionService(ready: Promise<void> = Promise.resolve()): AcpSessionsService {
    return {
      listSummaries: () => this.state().conversations,
      getConversation: (id: string) => {
        const view = this.conversation(id, false)
        if (view === undefined) return undefined
        return structuredClone(view)
      },
      isAcpOwned: (id: string) => this.isAcpOwned(id),
      listExternalSessions: async (profileId, options) => {
        await ready
        this.assertSessionsEnabled()
        return this.listExternalSessions(profileId, options)
      },
      attachExternalSession: async input => {
        await ready
        this.assertSessionsEnabled()
        return this.attachExternalSession(input)
      },
      subscribe: listener => this.subscribe(listener),
      onExtension: (profileId, listener) => this.onExtension(profileId, listener),
      triggerWakePrompt: async (id, prompt, meta) => {
        await ready
        this.assertSessionsEnabled()
        await this.triggerWakePrompt(id, prompt, meta)
      },
      beginAutonomousTurn: (id, meta) => {
        this.assertSessionsEnabled()
        return this.beginAutonomousTurn(id, meta)
      },
      pushAutonomousUpdate: (id, turnId, update) => {
        this.pushAutonomousUpdate(id, turnId, update)
      },
      finishAutonomousTurn: (id, turnId, outcome) => {
        return this.finishAutonomousTurn(id, turnId, outcome)
      },
    }
  }

  /** Load persisted thin bindings and mark interrupted active turns as errors. */
  async open(): Promise<void> {
    const facility = (this.ctx as { get?: (name: string) => unknown }).get?.('storageDomain') as DomainFacility | undefined
    if (facility !== undefined) {
      await this.attachStorage(facility)
      return
    }
    ;(this.ctx.logger as { debug?: (message: string) => void }).debug?.(
      'acp-agents: storageDomain is unavailable; interactive session bindings live in memory until it attaches',
    )
    if (typeof this.ctx.inject === 'function') {
      this.storageFork = this.ctx.inject(['storageDomain'], scope => {
        scope.effect(() => {
          void this.attachStorage(scope.storageDomain)
          return async () => {
            await this.followUps.detach()
            await Promise.allSettled([...this.writes.values(), ...this.preferenceWrites.values()])
            const current = this.domain
            this.domain = undefined
            this.table = undefined
            this.preferencesTable = undefined
            await current?.close().catch(() => {})
          }
        }, 'acp-agents: interactive session binding storage')
      })
    }
  }

  private async attachStorage(facility: DomainFacility): Promise<void> {
    if (this.disposal !== undefined || this.domain !== undefined) return
    try {
      const domain = await facility.open(conversationDomain)
      if (this.disposal !== undefined || this.domain !== undefined) {
        await domain.close()
        return
      }
      this.domain = domain
      this.table = domain.table('conversations')
      this.preferencesTable = domain.table('preferences')
      for (const [profileId, pref] of this.preferencesTable.entries()) {
        if (this.mutatedPreferences.has(profileId)) continue
        const normalized: ProfilePreference = {
          ...pref.model === undefined ? {} : { model: pref.model },
          ...pref.effort === undefined ? {} : { effort: pref.effort },
        }
        if (normalized.model !== undefined || normalized.effort !== undefined) {
          this.preferences.set(profileId, normalized)
        }
      }
      const pendingPrefIds = [...this.mutatedPreferences]
      this.mutatedPreferences.clear()
      const toPersist = new Set(this.records.keys())
      let loadedAny = false
      for (const [id, stored] of this.table.entries()) {
        if (this.records.has(id) || stored.id !== id) continue
        const record = structuredClone(stored)
        if (record.acpSessionId?.trim() === '') delete record.acpSessionId
        loadedAny = true
        if (record.handoffPrepared) {
          // Reloading only the plugin preserves DSH's existing writer and cached turn.
          // A fresh Host has no such writer and can safely resume the original ACP binding.
          if (!record.released && this.bridge.hasNativeAgent(id)) {
            this.slot(id).pendingHandoff = { pressureTokens: this.bridge.lastLoggedPressureTokens(id) }
          } else {
            delete record.handoffPrepared
            toPersist.add(id)
          }
          record.revision += 1
        }
        if (!record.released && (record.status === 'running' || record.status === 'starting')) {
          record.status = 'error'
          record.lastError = 'DSH closed while this turn was running'
          record.stopReason = 'interrupted'
          record.revision += 1
          toPersist.add(id)
        }
        this.records.set(id, record)
        this.catalogRevision = Math.max(this.catalogRevision, record.revision)
      }
      this.followUps.attach(domain.table('queued_prompts'), this.records)
      if (loadedAny) {
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
      }
      if (toPersist.size > 0 || pendingPrefIds.length > 0) {
        await Promise.all([
          ...[...toPersist].map(id => this.persist(id)),
          ...pendingPrefIds.map(profileId => this.persistPreference(profileId)),
        ])
      }
    } catch (error) {
      this.ctx.logger.warn(`acp-agents: could not open interactive session binding storage: ${error instanceof Error ? error.message : String(error)}`)
      this.domain = undefined
      this.table = undefined
      this.preferencesTable = undefined
    }
  }

  get stateRevision(): number { return this.catalogRevision }

  /** Summaries and static facts for the UI. */
  state(): AcpStateView {
    const conversations: AcpConversationSummary[] = [...this.records.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map(record => this.summaryOf(record))
    const staged = this.stagedView()
    return {
      revision: this.catalogRevision,
      defaultCwd: this.defaultDirectory,
      defaultProfileId: this.runtimeSettings?.defaultProfileId,
      profiles: this.activeProfiles().map(profile => ({ id: profile.id, label: profile.label })),
      conversations,
      processes: [...this.children.values()].map(child => this.processView(child)),
      ...staged === undefined ? {} : { staged },
    }
  }

  private stagedView(): AcpStagedSessionView | undefined {
    const staged = this.staged
    if (staged === undefined) return undefined
    return {
      id: staged.id,
      profileId: staged.profileId,
      profileLabel: staged.profileLabel,
      cwd: staged.cwd,
      status: staged.status,
      configOptions: staged.configOptions,
      ...staged.process?.modeFallback === undefined ? {} : { modeFallback: staged.process.modeFallback },
    }
  }

  /** Only the focused client needs the contents of pending follow-ups. */
  conversation(id: string, includeQueue = true): AcpConversationView | undefined {
    const record = this.records.get(id)
    if (record === undefined) return undefined
    const slot = this.getSlot(id)
    const pendingPermissionRequests = slot?.permissions ?? []
    const pendingQuestionRecords = slot?.questions ?? []
    const queuedPrompts = record.released || !includeQueue ? undefined : this.followUps.view(id)
    return {
      ...this.summaryOf(record),
      ...queuedPrompts === undefined ? {} : { queuedPrompts },
      createdAt: record.createdAt,
      ...record.stopReason === undefined ? {} : { stopReason: record.stopReason },
      ...record.lastError === undefined ? {} : { lastError: record.lastError },
      configOptions: record.configOptions,
      ...slot?.runtime?.modeFallback === undefined ? {} : { modeFallback: slot.runtime.modeFallback },
      ...record.usage === undefined ? {} : { usage: record.usage },
      ...record.plan === undefined ? {} : { plan: record.plan },
      pendingPermissionRequests: pendingPermissionRequests.map(item => ({
        ...item,
        options: item.options.map(opt => ({ ...opt })),
        ...item.diffs === undefined ? {} : { diffs: item.diffs.map(diff => ({ ...diff })) },
      })),
      pendingQuestionRequests: pendingQuestionRecords.map(item => structuredClone(item.view)),
    }
  }

  /** Execute one validated client action. */
  async act(request: ActionRequest): Promise<string | undefined> {
    if ('id' in request && request.id !== undefined) {
      const stopping = this.archiveStops.get(request.id)
      if (stopping !== undefined) await stopping
    }
    this.assertSessionsEnabled()
    if (
      'id' in request
      && request.action !== 'stop_process'
      && request.action !== 'unstage'
      && request.action !== 'stage_config'
      && request.action !== 'release'
    ) {
      this.assertAcpOwner(request.id)
    }
    switch (request.action) {
      case 'create':
        return this.create(
          request.profileId,
          request.cwd,
          request.title,
          request.initialPrompt,
          request.stagedId,
          request.workspaceId,
          request.sessionId,
          request.attachments,
        )
      case 'attach_external':
        return this.attachExternalSession(request)
      case 'stage': return this.stage(request.profileId, request.cwd)
      case 'stop_process': await this.stopChild(request.id); return undefined
      case 'unstage': await this.unstage(request.id); return undefined
      case 'stage_config': await this.setStagedConfig(request.id, request.optionId, request.value); return undefined
      case 'enqueue':
      case 'queue_send':
      case 'queue_edit':
      case 'queue_remove': {
        const { id } = request
        const record = this.recordOf(id)
        const runtime = this.getSlot(id)?.runtime
        if (request.action === 'enqueue') {
          this.profileOf(record.profileId)
          // The first checkpoint can predate session/new. Never rely on that placeholder once the recipient is known.
          const saved = this.table?.get(id)
          if (!saved || saved.profileId !== record.profileId || saved.acpSessionId !== record.acpSessionId) {
            if (!await this.persist(id)) throw new AcpQueueStorageError()
          }
          if (request.attachments?.length && runtime) buildAcpPromptBlocks(request.text, request.attachments, runtime.promptCapabilities)
        }
        await this.followUps.act(request, () => {
          this.assertSessionsEnabled()
          if (this.archiveStops.has(id)) throw new AcpError('session', 'This ACP session is being archived')
          const target = this.recordOf(id)
          if (request.action === 'queue_send') {
            // Reject a stale button before persisting a dispatch claim. No delivery was attempted.
            const slot = this.getSlot(id)
            if (target.status === 'starting' || slot?.start || slot?.waking || slot?.cancelling
              || this.hasPendingPermission(id) || this.hasPendingQuestion(id)
              || (runtime && runtime !== slot?.runtime)) throw new AcpQueueChangedError()
            if (request.mode === 'prompt' && this.isTurnActive(target)) throw new AcpQueueChangedError()
            if (request.mode === 'steer' && (slot?.autonomousTurn || !runtime?.canSteer
              || (target.status !== 'running' && target.status !== 'idle'))) throw new AcpQueueChangedError()
          }
          return target
        }, (row, mode) => {
          this.assertSessionsEnabled()
          this.assertAcpOwner(id)
          if (this.archiveStops.has(id) || (runtime && runtime !== this.getSlot(id)?.runtime)) {
            throw new AcpError('session', 'The ACP session disconnected before sending the follow-up')
          }
          return mode === 'steer' ? this.steer(id, row.text, row.attachments) : this.prompt(id, row.text, row.attachments)
        })
        return undefined
      }
      case 'prompt': await this.prompt(request.id, request.text, request.attachments); return undefined
      case 'steer': await this.steer(request.id, request.text, request.attachments); return undefined
      case 'cancel': await this.cancel(request.id, request.force === true); return undefined
      case 'config': {
        const slot = this.slot(request.id)
        if (slot.configuring) throw new AcpError('session', 'ACP configuration is already changing')
        slot.configuring = true
        try { await this.setConfig(request.id, request.optionId, request.value) }
        finally {
          slot.configuring = false
          this.pruneSlotIfIdle(request.id)
        }
        return undefined
      }
      case 'permission': await this.answerPermission(request.id, request.requestId, request.optionId); return undefined
      case 'question':
        await this.answerQuestion(request.id, request.requestId, request.outcome, request.answers)
        return undefined
      case 'disconnect': await this.disconnect(request.id); return undefined
      case 'restart': await this.restart(request.id); return undefined
      case 'rename': await this.rename(request.id, request.title); return undefined
      case 'release': await this.release(request.id, request.confirmedDeleteId, request.force === true, request.confirmedQueue); return undefined
    }
  }

  /** Stop every starting or live child, flush bindings, and close native handles. */
  dispose(): Promise<void> {
    if (!this.disposal) {
      for (const id of this.checkpoints.keys()) void this.persist(id)
    }
    this.disposal ??= Promise.resolve().then(async () => {
      this.settingsUnsub?.()
      this.settingsUnsub = undefined
      await Promise.allSettled(this.archiveStops.values())
      const owned = new Set<string>()
      for (const [id, slot] of this.slots) {
        if (slot.idleTimer !== undefined) {
          clearTimeout(slot.idleTimer)
          slot.idleTimer = undefined
        }
        if (slot.autonomousTurn !== undefined) {
          if (slot.autonomousTurn.quietTimer !== undefined) clearTimeout(slot.autonomousTurn.quietTimer)
          slot.autonomousTurn = undefined
        }
        if (slot.start !== undefined || slot.runtime !== undefined || slot.stop !== undefined) {
          owned.add(id)
        }
      }
      this.extensionListeners.clear()
      this.titleSeq.clear()
      const staged = this.staged
      await Promise.allSettled([
        ...staged === undefined ? [] : [this.disposeStaged(staged)],
        ...[...owned].map(id => this.stopRuntime(id)),
      ])
      await Promise.allSettled([...this.pendingRemoteDeletes])
      await this.followUps.detach()
      await this.bridge.dispose().catch(() => {})
      await Promise.allSettled([...this.writes.values(), ...this.preferenceWrites.values()])
      await this.storageFork?.dispose().catch(() => {})
      this.storageFork = undefined
      const current = this.domain
      this.domain = undefined
      this.table = undefined
      this.preferencesTable = undefined
      await current?.close().catch(() => {})
    })
    return this.disposal
  }

  private hasPendingPermission(id: string): boolean {
    const list = this.getSlot(id)?.permissions
    return list !== undefined && list.length > 0
  }

  private hasPendingQuestion(id: string): boolean {
    const list = this.getSlot(id)?.questions
    return list !== undefined && list.length > 0
  }

  private clearPendingPermissions(id: string): void {
    const slot = this.getSlot(id)
    if (slot === undefined || slot.permissions === undefined) return
    slot.permissions = undefined
    this.pruneSlotIfIdle(id)
  }

  private clearPendingQuestions(id: string): void {
    const slot = this.getSlot(id)
    const list = slot?.questions
    if (slot !== undefined) {
      slot.questions = undefined
      this.pruneSlotIfIdle(id)
    }
    if (list === undefined || list.length === 0) return
    for (const item of list) {
      this.bridge.settleQuestionElicitation(id, item.view.requestId, {
        kind: 'cancelled',
        questions: item.parsed.dshQuestions,
      })
    }
  }

  private summaryOf(record: ConversationRecord): AcpConversationSummary {
    const slot = this.getSlot(record.id)
    const queue = record.released ? undefined : this.followUps.summary(record.id)
    const runtime = record.released ? undefined : slot?.runtime
    const canLoadSession = runtime?.canLoadSession ?? record.canLoadSession
    const canDeleteSession = runtime?.canDeleteSession ?? record.canDeleteSession
    // Autonomous turns have no pending session/prompt into which the agent could inject text.
    const canSteer = slot?.autonomousTurn ? false : runtime?.canSteer ?? record.canSteer
    const pendingList = slot?.permissions ?? []
    const pendingPermissions = pendingList.map(slimPermissionSummary)
    const questionList = slot?.questions ?? []
    const pendingQuestions = questionList.map(item => slimQuestionSummary(item.view))
    return {
      id: record.id,
      title: record.title,
      profileId: record.profileId,
      profileLabel: record.profileLabel,
      cwd: record.cwd,
      ...record.workspaceId === undefined ? {} : { workspaceId: record.workspaceId },
      ...record.released ? { released: true as const } : {},
      ...slot?.pendingHandoff === undefined || record.released ? {} : { handoffPending: true as const },
      status: record.status,
      live: runtime !== undefined,
      hasSession: record.acpSessionId !== undefined,
      ...queue === undefined ? {} : { queue },
      ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
      ...canLoadSession === undefined ? {} : { canLoadSession },
      ...canDeleteSession === undefined ? {} : { canDeleteSession },
      ...canSteer === undefined ? {} : { canSteer },
      pendingPermission: pendingPermissions.length > 0,
      ...pendingPermissions.length === 0 ? {} : { pendingPermissions },
      pendingQuestion: pendingQuestions.length > 0,
      ...pendingQuestions.length === 0 ? {} : { pendingQuestions },
      cancelling: slot?.cancelling === true,
      ...record.stopReason === undefined ? {} : { stopReason: record.stopReason },
      ...record.usage === undefined ? {} : { usage: record.usage },
      ...record.releasedPressureTokens === undefined ? {} : { releasedPressureTokens: record.releasedPressureTokens },
      updatedAt: record.updatedAt,
      revision: record.revision,
    }
  }

  private clearIdleTimer(id: string): void {
    const slot = this.getSlot(id)
    if (slot === undefined || slot.idleTimer === undefined) return
    clearTimeout(slot.idleTimer)
    slot.idleTimer = undefined
    this.pruneSlotIfIdle(id)
  }

  private clearAutonomousTurn(id: string): void {
    const slot = this.getSlot(id)
    const turn = slot?.autonomousTurn
    if (turn === undefined || slot === undefined) return
    if (turn.quietTimer !== undefined) {
      clearTimeout(turn.quietTimer)
      turn.quietTimer = undefined
    }
    slot.autonomousTurn = undefined
    this.pruneSlotIfIdle(id)
  }

  private activeProfiles(): readonly ProfileConfig[] {
    return this.runtimeSettings !== undefined ? this.runtimeSettings.activeProfiles() : this.config.profiles
  }

  private activeProfile(id: string): ProfileConfig | undefined {
    return this.runtimeSettings !== undefined ? this.runtimeSettings.activeProfile(id) : this.profiles.get(id)
  }

  private knownProfile(profileId: string): ProfileConfig | undefined {
    return this.activeProfile(profileId)
      ?? this.runtimeSettings?.managedProfile(profileId)?.profile
      ?? this.profiles.get(profileId)
  }

  private baseProcessSpec(
    profile: ProfileConfig,
    cwd: string,
    spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle = spec => this.spawn(spec),
  ) {
    return {
      command: profile.command,
      args: profile.args,
      env: profile.env,
      cwd,
      disposeEofGraceMs: this.config.disposeEofGraceMs,
      disposeGraceMs: this.config.disposeGraceMs,
      ...profile.teardownMode === undefined ? {} : { teardownMode: profile.teardownMode },
      spawn,
      onDiagnostic: (message: string) => {
        this.ctx.logger.warn(`acp-agents[${profile.id}]: ${message}`)
      },
    }
  }

  private assertWorkspaceMatchesCwd(workspaceId: string | undefined, cwd: string): void {
    if (workspaceId === undefined) return
    const registry = this.ctx.get('workspaceRegistry')
    const workspace = registry?.get(workspaceId as Parameters<NonNullable<typeof registry>['get']>[0])
    let workspacePath: string | undefined
    if (registry && workspace) {
      try {
        workspacePath = registry.environments.mainDirectory(workspace.defaultEnvironmentId)
      } catch {
        workspacePath = undefined
      }
    }
    if (workspacePath !== cwd) {
      throw new AcpError('configuration', 'the selected workspace no longer matches this directory')
    }
  }

  private bindProcessToRecord(
    record: ConversationRecord,
    process: AcpSessionProcess,
    preserveConfigWhenEmpty = false,
  ): void {
    record.acpSessionId = process.sessionId
    record.canLoadSession = process.canLoadSession
    record.canDeleteSession = process.canDeleteSession
    record.canSteer = process.canSteer
    if (!preserveConfigWhenEmpty || process.configOptions.length > 0) {
      record.configOptions = cloneConfigOptions(process.configOptions)
    }
  }

  private assertIdleForWake(id: string, record: ConversationRecord, actionLabel: string): void {
    const currentSlot = this.getSlot(id)
    if (
      record.status === 'running'
      || record.status === 'starting'
      || currentSlot?.start !== undefined
      || currentSlot?.waking === true
      || currentSlot?.autonomousTurn !== undefined
      || currentSlot?.runtime?.isRunning === true
    ) {
      throw new AcpError('session', `cannot ${actionLabel} while this conversation is running or starting`)
    }
  }

  private idleTimeoutMsOf(profileId: string): number {
    const profile = this.runtimeSettings?.managedProfile(profileId)?.profile ?? this.profiles.get(profileId)
    if (this.runtimeSettings !== undefined) {
      return profile !== undefined
        ? this.runtimeSettings.idleTimeoutMsOf(profile)
        : this.runtimeSettings.sessionIdleTimeoutMs()
    }
    return profile?.idleTimeoutMs ?? this.config.sessionIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  }

  private sessionPermissionOf(profile: ProfileConfig): PermissionPolicy {
    return this.runtimeSettings
      ? this.runtimeSettings.sessionPermissionOf(profile)
      : (profile.sessionPermission ?? 'ask')
  }

  private effectiveMcpServersFor(profile: ProfileConfig): readonly AcpMcpServerConfig[] {
    const globalServers = this.runtimeSettings !== undefined
      ? this.runtimeSettings.globalMcpServers()
      : this.config.mcpServers
    return resolveEffectiveMcpServers(globalServers, profile.mcpServers)
  }

  private async deleteRemoteBestEffort(
    record: Pick<ConversationRecord, 'profileId' | 'cwd'>,
    targetSessionId: string,
    liveProcess?: AcpSessionProcess,
  ): Promise<void> {
    try {
      if (liveProcess !== undefined) {
        if (liveProcess.sessionId !== targetSessionId || !liveProcess.canDeleteSession) return
        await liveProcess.deleteSession(targetSessionId)
        return
      }
      const profile = this.knownProfile(record.profileId)
      if (profile === undefined) return
      await AcpSessionProcess.deleteExternalSession(
        this.baseProcessSpec(profile, record.cwd),
        targetSessionId,
        AbortSignal.timeout(30_000),
      )
    } catch (error) {
      this.ctx.logger?.warn?.(
        `acp-agents[${record.profileId}]: failed to delete remote ACP session ${targetSessionId}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /** List existing external sessions owned by an ACP agent via `session/list`. */
  async listExternalSessions(
    profileId: string,
    options?: { readonly cwd?: string; readonly cursor?: string },
  ): Promise<AcpExternalSessionListResult> {
    this.assertSessionsEnabled()
    const profile = this.profileOf(profileId)
    const cwd = options?.cwd !== undefined && options.cwd.trim() !== ''
      ? options.cwd
      : this.defaultDirectory
    if (!isAbsolute(cwd)) throw new AcpError('configuration', 'the working directory must be absolute')
    return await AcpSessionProcess.listExternalSessions(
      this.baseProcessSpec(profile, cwd),
      {
        ...options?.cwd === undefined ? {} : { cwd: options.cwd },
        ...options?.cursor === undefined ? {} : { cursor: options.cursor },
      },
      AbortSignal.timeout(30_000),
    )
  }

  /** Attach an existing external ACP CLI session into a new native DSH `Session` (`session/load` or `session/resume`). */
  async attachExternalSession(input: AcpAttachExternalSessionInput): Promise<string> {
    this.assertSessionsEnabled()
    const profile = this.profileOf(input.profileId)
    if (!isAbsolute(input.cwd)) throw new AcpError('configuration', 'the working directory must be absolute')
    const externalSessionId = input.sessionId.trim()
    if (externalSessionId === '') throw new AcpError('configuration', 'external sessionId is required')
    for (const existing of this.records.values()) {
      if (existing.profileId === profile.id && existing.acpSessionId === externalSessionId) {
        throw new AcpError('session', `external ACP session "${externalSessionId}" is already attached in DSH`)
      }
    }
    this.assertWorkspaceMatchesCwd(input.workspaceId, input.cwd)

    const id = newSessionId()
    const childId = newId()
    const sink: StagedSink = { record: undefined }
    const replayUpdates: Record<string, unknown>[] = []
    const controller = new AbortController()

    let process: AcpSessionProcess | undefined
    try {
      process = await this.startSessionProcess({
        profile,
        cwd: input.cwd,
        workspaceId: input.workspaceId,
        childId,
        signal: controller.signal,
        getRecord: () => sink.record,
        launchOverrides: {
          resumeSessionId: externalSessionId,
          resumeHistoryMode: 'replay',
          onReplayUpdate: update => { replayUpdates.push(update) },
        },
      })

      if (this.disposal !== undefined) {
        await this.disposeProcess(process)
        throw new AcpError('session', 'the ACP session manager is closed')
      }

      let derivedTitle = input.title?.trim().slice(0, TITLE_LIMIT) ?? ''
      let titlePinned = derivedTitle !== ''
      let replayedUpdatedAt: number | undefined
      for (const update of replayUpdates) {
        if (update.sessionUpdate !== 'session_info_update') continue
        const parsedUpdatedAt = parseIsoTimestampMs(update.updatedAt)
        if (parsedUpdatedAt !== undefined) replayedUpdatedAt = parsedUpdatedAt
        if (!titlePinned) {
          if (typeof update.title === 'string' && update.title.trim() !== '') {
            derivedTitle = truncateSafe(update.title.trim(), TITLE_LIMIT)
          } else if (update.title === null) {
            derivedTitle = ''
          }
        }
      }
      if (derivedTitle === '') {
        let firstText: string | undefined
        for (const update of replayUpdates) {
          if (update.sessionUpdate !== 'user_message_chunk') continue
          const text = contentBlockText(update.content)
          if (text !== undefined && text.trim() !== '') {
            firstText = text
            break
          }
        }
        derivedTitle = firstText !== undefined ? firstLine(firstText) : externalSessionId.slice(0, TITLE_LIMIT)
      }

      const now = Date.now()
      const record: ConversationRecord = {
        id,
        profileId: profile.id,
        profileLabel: profile.label,
        title: derivedTitle,
        cwd: input.cwd,
        ...input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId },
        createdAt: now,
        updatedAt: replayedUpdatedAt ?? now,
        revision: 1,
        status: 'idle',
        configOptions: [],
        ...titlePinned ? { titlePinned: true } : {},
      }
      this.bindProcessToRecord(record, process)
      const model = this.activeModelOf(record, process)

      let openedNative = false
      let turnOpen = false
      let pendingUserText = ''
      const flushUserTurn = async (): Promise<void> => {
        if (pendingUserText === '') return
        const prompt = pendingUserText
        pendingUserText = ''
        if (turnOpen) {
          await this.bridge.settleTurn(id, { kind: 'completed' })
          turnOpen = false
        }
        if (!openedNative) {
          await this.bridge.createSession({
            sessionId: id,
            cwd: input.cwd,
            ...input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId },
            title: derivedTitle,
            prompt,
            profileId: profile.id,
            model,
          })
          openedNative = true
          turnOpen = true
        } else {
          await this.bridge.openTurn({
            sessionId: id,
            cwd: input.cwd,
            profileId: profile.id,
            model,
            prompt,
          })
          turnOpen = true
        }
      }

      const ensureTurnForReplay = async (): Promise<void> => {
        await flushUserTurn()
        if (!openedNative) {
          await this.bridge.createEmptySession({
            sessionId: id,
            cwd: input.cwd,
            ...input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId },
            title: derivedTitle,
          })
          openedNative = true
        }
        if (!turnOpen) {
          await this.bridge.openTurn({
            sessionId: id,
            cwd: input.cwd,
            profileId: profile.id,
            model,
          })
          turnOpen = true
        }
      }

      for (const update of replayUpdates) {
        const decoded = decodeSessionContentUpdate(update)
        if (decoded === undefined) continue
        switch (decoded.kind) {
          case 'user_text':
            pendingUserText += decoded.text
            break
          case 'message':
            await ensureTurnForReplay()
            this.bridge.pushMessageDelta(id, decoded.text, decoded.messageId)
            break
          case 'thought':
            await ensureTurnForReplay()
            this.bridge.pushThoughtDelta(id, decoded.text)
            break
          case 'tool':
            await ensureTurnForReplay()
            this.bridge.upsertTool(id, decoded.toolCallId, decoded.fields, decoded.status)
            break
          case 'plan':
            record.plan = { entries: decoded.entries, updatedAt: Date.now() }
            await ensureTurnForReplay()
            this.bridge.writeTodos(id, decoded.entries)
            break
          case 'usage':
            record.usage = decoded.usage
            break
        }
      }

      await flushUserTurn()
      if (turnOpen) {
        await this.bridge.settleTurn(id, { kind: 'completed' })
      }
      if (!openedNative) {
        await this.bridge.createEmptySession({
          sessionId: id,
          cwd: input.cwd,
          ...input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId },
          title: derivedTitle,
        })
      }

      const child = this.children.get(childId)
      if (child) child.conversationId = id
      sink.record = record
      this.records.set(id, record)
      this.slot(id).runtime = process
      this.syncBridgeModelAndContext(record, process)
      this.catalogRevision += 1
      this.emit({ kind: 'state', immediate: true })
      this.scheduleIdleTimer(record)
      await this.persist(id)
      return id
    } catch (error) {
      await this.disposeProcess(process)
      throw error
    }
  }

  private snapshotProfiles(): ReadonlyMap<string, ProfileConfig> {
    return this.runtimeSettings !== undefined
      ? new Map(this.runtimeSettings.allProfiles().map(entry => [entry.profile.id, entry.profile]))
      : this.profiles
  }

  private setPreference(profileId: string, model: string | undefined, effort: string | undefined): void {
    const prev = this.preferences.get(profileId)
    if (model === prev?.model && effort === prev?.effort) return
    if (model === undefined && effort === undefined) {
      this.preferences.delete(profileId)
    } else {
      this.preferences.set(profileId, {
        ...model === undefined ? {} : { model },
        ...effort === undefined ? {} : { effort },
      })
    }
    void this.persistPreference(profileId)
  }

  private launchPreferenceArgs(profileId: string): {
    readonly preferredModel?: string
    readonly preferredEffort?: string
    readonly onStalePreference?: (field: 'model' | 'effort', value: string, reason: string) => void
  } {
    const pref = this.preferences.get(profileId)
    if (pref === undefined || (pref.model === undefined && pref.effort === undefined)) return {}
    return {
      ...pref.model === undefined ? {} : { preferredModel: pref.model },
      ...pref.effort === undefined ? {} : { preferredEffort: pref.effort },
      onStalePreference: (field, value) => {
        const current = this.preferences.get(profileId)
        if (current?.[field] !== value) return
        this.setPreference(profileId, field === 'model' ? undefined : current.model, field === 'effort' ? undefined : current.effort)
      },
    }
  }

  private rememberSelection(
    profileId: string,
    optionId: string,
    requestedValue: AcpConfigValue,
    beforeOptions: readonly AcpConfigOption[],
    afterOptions: readonly AcpConfigOption[],
  ): void {
    if (typeof requestedValue !== 'string') return
    const profile = this.knownProfile(profileId)
    const beforeModel = findOption(beforeOptions, profile?.modelConfigId, 'model', ['model'])
    const afterModel = findOption(afterOptions, profile?.modelConfigId, 'model', ['model'])
    const beforeEffort = findOption(beforeOptions, profile?.effortConfigId, 'thought_level', EFFORT_FALLBACK_IDS)
    const afterEffort = findOption(afterOptions, profile?.effortConfigId, 'thought_level', EFFORT_FALLBACK_IDS)

    const isModel = optionId === beforeModel?.id || optionId === afterModel?.id
    const isEffort = !isModel && (optionId === beforeEffort?.id || optionId === afterEffort?.id)
    if (!isModel && !isEffort) return

    const afterEffortChoices = afterEffort !== undefined ? optionValues(afterEffort) : []
    const effortChoices = afterEffortChoices.length > 0
      ? afterEffortChoices
      : (beforeEffort !== undefined ? optionValues(beforeEffort) : [])
    if (requestedValue === '') {
      if (!isEffort || !effortChoices.includes('')) return
    } else if (requestedValue.trim() === '') {
      return
    }

    const prev = this.preferences.get(profileId)
    let nextModel = prev?.model
    let nextEffort = prev?.effort
    if (isModel) {
      nextModel = typeof afterModel?.currentValue === 'string' && afterModel.currentValue.trim() !== ''
        ? afterModel.currentValue
        : requestedValue
      if (nextEffort !== undefined && afterEffort !== undefined) {
        if (afterEffortChoices.length > 0 && !afterEffortChoices.includes(nextEffort)) nextEffort = undefined
      }
    } else {
      nextEffort = typeof afterEffort?.currentValue === 'string'
        && (afterEffort.currentValue.trim() !== '' || (afterEffort.currentValue === '' && effortChoices.includes('')))
        ? afterEffort.currentValue
        : requestedValue
    }
    this.setPreference(profileId, nextModel, nextEffort)
  }

  private persistPreference(profileId: string): Promise<void> {
    if (this.disposal !== undefined) return Promise.resolve()
    const table = this.preferencesTable
    if (table === undefined) {
      this.mutatedPreferences.add(profileId)
      return Promise.resolve()
    }
    const snapshot = this.preferences.get(profileId)
    const previous = this.preferenceWrites.get(profileId) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(async () => {
      if (this.preferences.get(profileId) !== snapshot) return
      if (snapshot === undefined || (snapshot.model === undefined && snapshot.effort === undefined)) {
        await table.delete(profileId)
      } else {
        await table.put(profileId, snapshot)
      }
    }).catch(error => {
      this.ctx.logger.warn(`acp-agents: interactive session preference write failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    this.preferenceWrites.set(profileId, next)
    return next
  }

  private onRuntimeSettingsChanged(source: SettingsChangeSource): void {
    if (this.disposal !== undefined || this.runtimeSettings === undefined) return
    const nextProfiles = this.snapshotProfiles()
    if (source === 'patch') {
      for (const [profileId, pref] of [...this.preferences.entries()]) {
        const prev = this.knownProfiles.get(profileId)
        const next = nextProfiles.get(profileId)
        if (next === undefined) {
          this.setPreference(profileId, undefined, undefined)
          continue
        }
        const clearModel = prev?.model !== next.model || prev?.modelConfigId !== next.modelConfigId
        const clearEffort = prev?.effort !== next.effort || prev?.effortConfigId !== next.effortConfigId
        this.setPreference(profileId, clearModel ? undefined : pref.model, clearEffort ? undefined : pref.effort)
      }
    }
    this.knownProfiles = nextProfiles
    const sessionsEnabled = this.runtimeSettings.sessionsEnabled()
    if (this.staged !== undefined) {
      const stagedProfile = this.activeProfile(this.staged.profileId)
      if (
        !sessionsEnabled
        || stagedProfile === undefined
        || !sameProfileLaunchConfig(stagedProfile, this.staged.profileSnapshot)
        || !sameMcpServers(this.effectiveMcpServersFor(stagedProfile), this.staged.mcpServersSnapshot)
      ) {
        void this.disposeStaged(this.staged)
      }
    }
    for (const [id, record] of this.records) {
      const profileAvailable = this.activeProfile(record.profileId) !== undefined
      const slot = this.getSlot(id)
      if (
        (!sessionsEnabled || !profileAvailable)
        && !record.released
        && slot?.runtime !== undefined
        && record.status === 'idle'
        && slot.start === undefined
        && !slot.waking
        && !this.hasPendingPermission(id)
        && !this.hasPendingQuestion(id)
      ) {
        this.clearIdleTimer(id)
        void this.hibernateRuntime(id, record)
      }
    }
    for (const record of this.records.values()) {
      if (!record.released && this.getSlot(record.id)?.runtime !== undefined) this.scheduleIdleTimer(record)
      else this.clearIdleTimer(record.id)
    }
    if (this.staged !== undefined) this.scheduleStagedIdleTimer(this.staged)
    this.catalogRevision += 1
    this.emit({ kind: 'state', immediate: true })
  }

  private isTurnActive(record: ConversationRecord, process?: AcpSessionProcess): boolean {
    const slot = this.getSlot(record.id)
    return (
      record.status === 'running'
      || slot?.autonomousTurn !== undefined
      || (process ?? slot?.runtime)?.isRunning === true
    )
  }

  private releaseBlockersOf(record: ConversationRecord): readonly AcpReleaseBlocker[] {
    const id = record.id
    const slot = this.getSlot(id)
    return releaseBlockers({
      status: record.status,
      cancelling: slot?.cancelling === true,
      pendingPermissions: slot?.permissions?.length ?? 0,
      pendingQuestions: slot?.questions?.length ?? 0,
      queuedPrompts: this.followUps.summary(id)?.count ?? 0,
      openTurn: this.bridge.hasOpenTurn(id),
      activeTurn: this.isTurnActive(record),
      starting: slot?.start !== undefined || slot?.waking === true,
    })
  }

  private settleIdleOrHibernate(record: ConversationRecord): void {
    const id = record.id
    const slot = this.getSlot(id)
    if (record.released || record.status !== 'idle' || slot?.runtime === undefined) return
    const shouldReleaseProcess = this.runtimeSettings !== undefined
      && (!this.runtimeSettings.sessionsEnabled() || this.activeProfile(record.profileId) === undefined)
    if (
      shouldReleaseProcess
      && slot.start === undefined
      && !slot.waking
      && !this.hasPendingPermission(id)
      && !this.hasPendingQuestion(id)
      && (record.canLoadSession === true || this.activeProfile(record.profileId) === undefined)
    ) {
      this.clearIdleTimer(id)
      void this.hibernateRuntime(id, record)
      return
    }
    this.scheduleIdleTimer(record)
  }

  private scheduleIdleTimer(record: ConversationRecord): void {
    this.clearIdleTimer(record.id)
    const timeoutMs = this.idleTimeoutMsOf(record.profileId)
    if (
      this.disposal !== undefined
      || record.released
      || timeoutMs <= 0
      || record.status !== 'idle'
      || record.canLoadSession !== true
      || this.getSlot(record.id)?.runtime === undefined
      || this.hasPendingPermission(record.id)
      || this.hasPendingQuestion(record.id)
    ) {
      return
    }
    const id = record.id
    const timer = setTimeout(() => {
      const currentSlot = this.getSlot(id)
      if (currentSlot !== undefined) {
        currentSlot.idleTimer = undefined
        this.pruneSlotIfIdle(id)
      }
      const current = this.records.get(id)
      if (
        this.disposal !== undefined
        || current !== record
        || current.released
        || current.status !== 'idle'
        || current.canLoadSession !== true
        || this.getSlot(id)?.runtime === undefined
        || this.getSlot(id)?.start !== undefined
        || this.getSlot(id)?.waking === true
        || this.hasPendingPermission(id)
        || this.hasPendingQuestion(id)
      ) {
        return
      }
      void this.hibernateRuntime(id, current)
    }, timeoutMs)
    timer.unref?.()
    this.slot(id).idleTimer = timer
  }

  private async hibernateRuntime(id: string, record: ConversationRecord): Promise<void> {
    // Stop only the ACP subprocess. Keep the native Session handle entered so
    // `session/disposed` -> `api-session/removed` never drops the sidebar row.
    await this.stopRuntime(id)
    if (this.disposal === undefined && this.records.get(id) === record && this.getSlot(id)?.runtime === undefined) {
      this.bump(record, { touchTime: false, immediate: true, catalog: true })
    }
  }

  private emit(change: SessionChange): void {
    for (const listener of this.subscribers) {
      try {
        listener(change)
      } catch {
        // An observer error must not interrupt state mutations.
      }
    }
  }

  private emitExtension(profileId: string, event: AcpExtensionEvent): void {
    const bucket = this.extensionListeners.get(profileId)
    if (bucket === undefined || bucket.size === 0) return
    for (const listener of [...bucket]) {
      try {
        const result = listener(event) as unknown
        if (result instanceof Promise) {
          void result.catch(error => {
            this.ctx.logger?.warn?.(
              `acp-agents[${profileId}]: async extension observer failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          })
        }
      } catch (error) {
        this.ctx.logger?.warn?.(
          `acp-agents[${profileId}]: extension observer threw: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  private assertOpen(): void {
    if (this.disposal !== undefined) throw new AcpError('session', 'the ACP session manager is closed')
  }

  private assertSessionsEnabled(): void {
    this.assertOpen()
    if (this.runtimeSettings !== undefined && !this.runtimeSettings.sessionsEnabled()) {
      throw new AcpError('session', 'interactive ACP sessions are disabled')
    }
  }

  private assertStarting(record: ConversationRecord): void {
    this.assertOpen()
    if (this.records.get(record.id) !== record || record.released || record.status !== 'starting') {
      throw new AcpError('session', 'ACP session startup was cancelled')
    }
  }

  private profileOf(id: string): ProfileConfig {
    const profile = this.activeProfile(id)
    if (profile !== undefined) return profile
    const managed = this.runtimeSettings?.managedProfile(id)
    if (managed !== undefined && !managed.enabled) {
      throw new AcpError('configuration', `ACP agent "${id}" is disabled`)
    }
    throw new AcpError('configuration', `unknown ACP profile "${id}"`)
  }

  private recordOf(id: string): ConversationRecord {
    this.assertAcpOwner(id)
    const record = this.records.get(id)
    if (record === undefined) throw new AcpError('session', 'conversation not found')
    return record
  }

  private assertAcpOwner(id: string): void {
    if (this.records.get(id)?.released) throw new AcpOwnershipError()
    const slot = this.getSlot(id)
    if (slot?.releasePhase !== undefined) throw new AcpError('session', 'this session is already being handed back to DSH')
    if (slot?.pendingHandoff !== undefined) throw new AcpHandoffStorageError()
  }

  private spawnTracked(
    spec: SubprocessSpawnSpec,
    id: string,
    profile: ProfileConfig,
    cwd: string,
    conversationId?: string,
  ): SubprocessHandle {
    const handle = this.spawn(spec)
    this.children.set(id, {
      id,
      profileId: profile.id,
      profileLabel: profile.label,
      cwd,
      ...conversationId === undefined ? {} : { conversationId },
      startedAt: Date.now(),
      stopping: false,
    })
    const remove = () => {
      if (!this.children.delete(id)) return
      this.catalogRevision++
      this.emit({ kind: 'state', immediate: true })
    }
    void handle.done.then(remove, remove)
    this.catalogRevision++
    this.emit({ kind: 'state', immediate: true })
    return handle
  }

  private processView(child: ManagedChild): AcpProcessView {
    const { stopping, ...view } = child
    const status = view.conversationId === undefined ? this.staged?.status : this.records.get(view.conversationId)?.status
    return {
      ...view,
      status: stopping ? 'stopping' : status === 'running' || status === 'starting' ? status : 'idle',
    }
  }

  private markStopping(id: string): void {
    for (const child of this.children.values()) {
      if (child.conversationId === id) child.stopping = true
    }
    this.catalogRevision++
    this.emit({ kind: 'state', immediate: true })
  }

  private async stopChild(id: string): Promise<void> {
    const child = this.children.get(id)
    if (!child || child.stopping) throw new AcpError('session', 'this ACP process is no longer active')
    if (!child.conversationId) return this.unstage(id)
    this.assertAcpOwner(child.conversationId)
    return this.disconnect(child.conversationId)
  }

  private clearStagedIdleTimer(target: StagedRuntime): void {
    if (target.idleTimer !== undefined) {
      clearTimeout(target.idleTimer)
      target.idleTimer = undefined
    }
  }

  private scheduleStagedIdleTimer(target: StagedRuntime): void {
    this.clearStagedIdleTimer(target)
    const timeoutMs = this.idleTimeoutMsOf(target.profileId)
    if (
      this.disposal !== undefined
      || timeoutMs <= 0
      || this.staged !== target
      || target.status !== 'ready'
      || target.promoted
      || target.cancelled
    ) {
      return
    }
    const timer = setTimeout(() => {
      target.idleTimer = undefined
      if (this.disposal !== undefined || this.staged !== target || target.promoted || target.cancelled) return
      void this.disposeStaged(target)
    }, timeoutMs)
    timer.unref?.()
    target.idleTimer = timer
  }

  private async disposeStaged(target: StagedRuntime): Promise<void> {
    this.clearStagedIdleTimer(target)
    const child = this.children.get(target.id)
    if (child) child.stopping = true
    target.cancelled = true
    if (this.staged === target) {
      this.staged = undefined
      this.catalogRevision += 1
      this.emit({ kind: 'state', immediate: true })
    }
    const process = target.process
    target.process = undefined
    target.controller.abort(new AcpError('session', 'ACP client loading was cancelled'))
    const [settled] = await Promise.allSettled([target.ready, this.disposeProcess(process)])
    if (settled.status === 'fulfilled' && settled.value !== process && !target.promoted) {
      await this.disposeProcess(settled.value)
    }
  }

  private startSessionProcess(params: {
    readonly profile: ProfileConfig
    readonly cwd: string
    readonly workspaceId?: string
    readonly childId: string
    readonly signal: AbortSignal
    readonly getRecord: () => ConversationRecord | undefined
    readonly launchOverrides?: Partial<Pick<
      AcpSessionLaunch,
      | 'mcpServers'
      | 'resumeSessionId'
      | 'resumeHistoryMode'
      | 'onReplayUpdate'
      | 'restoreConfigOptions'
      | 'preferredModel'
      | 'preferredEffort'
      | 'onStalePreference'
    >>
    readonly onDetachedUpdate?: (process: AcpSessionProcess, update: Record<string, unknown>) => void
    readonly onDetachedExit?: (process: AcpSessionProcess, error: AcpError) => void
    readonly onExitObserved?: (error: AcpError) => void
  }): Promise<AcpSessionProcess> {
    const { profile, cwd, workspaceId, childId, signal, getRecord, launchOverrides } = params
    let started: AcpSessionProcess | undefined
    const liveTarget = (): { readonly record: ConversationRecord; readonly process: AcpSessionProcess } | undefined => {
      const record = getRecord()
      if (record === undefined || record.released || started === undefined) return undefined
      const slot = this.getSlot(record.id)
      // During preflight ACP can still receive work. Once handoff starts the writer belongs to DSH.
      if (slot?.runtime !== started || slot.releasePhase === 'handoff' || slot.pendingHandoff !== undefined) return undefined
      return { record, process: started }
    }
    const launch: AcpSessionLaunch = {
      ...this.baseProcessSpec(
        profile,
        cwd,
        spec => this.spawnTracked(spec, childId, profile, cwd, getRecord()?.id),
      ),
      enableFormElicitation: true,
      mcpServers: launchOverrides?.mcpServers ?? this.effectiveMcpServersFor(profile),
      additionalDirectories: readWorkspaceAdditionalDirectories(this.ctx, cwd, workspaceId),
      additionalDirectoriesRequired: false,
      ...launchOverrides?.resumeSessionId === undefined ? {} : { resumeSessionId: launchOverrides.resumeSessionId },
      ...launchOverrides?.resumeHistoryMode === undefined ? {} : { resumeHistoryMode: launchOverrides.resumeHistoryMode },
      ...launchOverrides?.onReplayUpdate === undefined ? {} : { onReplayUpdate: launchOverrides.onReplayUpdate },
      ...launchOverrides?.restoreConfigOptions === undefined ? {} : { restoreConfigOptions: launchOverrides.restoreConfigOptions },
      ...launchOverrides?.preferredModel === undefined ? {} : { preferredModel: launchOverrides.preferredModel },
      ...launchOverrides?.preferredEffort === undefined ? {} : { preferredEffort: launchOverrides.preferredEffort },
      ...launchOverrides?.onStalePreference === undefined ? {} : { onStalePreference: launchOverrides.onStalePreference },
      ...profile.model === undefined ? {} : { model: profile.model },
      ...profile.effort === undefined ? {} : { effort: profile.effort },
      ...profile.modelConfigId === undefined ? {} : { modelConfigId: profile.modelConfigId },
      ...profile.effortConfigId === undefined ? {} : { effortConfigId: profile.effortConfigId },
      sessionOptions: profile.sessionOptions,
      presetMode: profile.presetMode,
    }
    const callbacks: AcpSessionCallbacks = {
      onUpdate: (update, meta) => {
        const active = liveTarget()
        if (active !== undefined) {
          this.handleLiveUpdate(active.record, active.process, update, meta)
          return
        }
        if (getRecord() === undefined && started !== undefined) {
          params.onDetachedUpdate?.(started, update)
        }
      },
      onNotification: (method, notificationParams) => {
        const active = liveTarget()
        if (active !== undefined) {
          this.handleLiveNotification(active.record, active.process, method, notificationParams)
        }
      },
      onPermission: request => {
        const active = liveTarget()
        return active !== undefined
          ? this.handleLivePermission(active.record, active.process, profile, request)
          : false
      },
      onPermissionCancelled: requestId => {
        const active = liveTarget()
        if (active !== undefined) {
          this.handleLivePermissionCancelled(active.record, requestId)
        }
      },
      onElicitation: request => {
        const active = liveTarget()
        return active !== undefined
          ? this.handleLiveElicitation(active.record, active.process, request)
          : false
      },
      onElicitationCancelled: requestId => {
        const active = liveTarget()
        if (active !== undefined) {
          this.handleLiveElicitationCancelled(active.record, requestId)
        }
      },
      onExit: error => {
        params.onExitObserved?.(error)
        const record = getRecord()
        if (record !== undefined) {
          if (started !== undefined) this.handleExit(record, started, error)
          return
        }
        if (started !== undefined) {
          params.onDetachedExit?.(started, error)
        }
      },
    }
    return AcpSessionProcess.start(launch, callbacks, signal).then(process => {
      started = process
      return process
    })
  }

  private async stage(profileId: string, cwd: string): Promise<string> {
    const profile = this.profileOf(profileId)
    if (!isAbsolute(cwd)) throw new AcpError('configuration', 'the working directory must be absolute')
    while (this.staged !== undefined) {
      await this.disposeStaged(this.staged)
    }
    this.assertOpen()

    const effectiveMcpServers = this.effectiveMcpServersFor(profile)
    const controller = new AbortController()
    const { signal } = controller
    const sink: StagedSink = { record: undefined }
    const staged: StagedRuntime = {
      id: newId(),
      profileId: profile.id,
      profileLabel: profile.label,
      profileSnapshot: profile,
      mcpServersSnapshot: effectiveMcpServers,
      cwd,
      status: 'starting',
      configOptions: [],
      controller,
      sink,
      ready: undefined as unknown as Promise<AcpSessionProcess>,
      process: undefined,
      idleTimer: undefined,
      cancelled: false,
      promoted: false,
    }

    const ready = Promise.resolve().then(async () => {
      let process: AcpSessionProcess | undefined
      let startupFailure: AcpError | undefined
      const abort = (): void => { void process?.dispose().catch(() => {}) }
      try {
        process = await this.startSessionProcess({
          profile,
          cwd,
          childId: staged.id,
          signal,
          getRecord: () => sink.record,
          launchOverrides: {
            mcpServers: effectiveMcpServers,
            ...this.launchPreferenceArgs(profile.id),
          },
          onDetachedUpdate: (proc, update) => {
            if (this.staged !== staged || staged.process !== proc) return
            const kind = update.sessionUpdate
            if (kind === 'config_option_update' || kind === 'current_mode_update') {
              staged.configOptions = cloneConfigOptions(proc.configOptions)
              this.catalogRevision += 1
              this.emit({ kind: 'state', immediate: true })
            }
          },
          onDetachedExit: (proc, error) => {
            if (this.staged === staged) {
              this.clearStagedIdleTimer(staged)
              this.staged = undefined
              staged.process = undefined
              this.catalogRevision += 1
              this.emit({ kind: 'state', immediate: true })
              this.ctx.logger.warn(`acp-agents[${profile.id}]: pre-loaded ACP client exited: ${error.message}`)
              void this.disposeProcess(proc)
            }
          },
          onExitObserved: error => { startupFailure = error },
        })
        signal.addEventListener('abort', abort, { once: true })
        signal.throwIfAborted()
        if (startupFailure !== undefined) throw startupFailure
        if (staged.promoted) return process
        if (this.disposal !== undefined || this.staged !== staged || staged.cancelled) {
          throw new AcpError('session', 'ACP client loading was cancelled')
        }
        staged.process = process
        staged.status = 'ready'
        staged.configOptions = cloneConfigOptions(process.configOptions)
        this.scheduleStagedIdleTimer(staged)
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
        return process
      } catch (error) {
        await this.disposeProcess(process)
        if (!staged.promoted && this.staged === staged) {
          this.clearStagedIdleTimer(staged)
          this.staged = undefined
          staged.process = undefined
          this.catalogRevision += 1
          this.emit({ kind: 'state', immediate: true })
        }
        throw error
      } finally {
        signal.removeEventListener('abort', abort)
      }
    })
    staged.ready = ready
    void ready.catch(() => {})

    this.staged = staged
    this.catalogRevision += 1
    this.emit({ kind: 'state', immediate: true })

    try {
      await ready
      return staged.id
    } catch (error) {
      if (staged.cancelled || staged.promoted) return staged.id
      throw error
    }
  }

  private async unstage(id?: string): Promise<void> {
    const current = this.staged
    if (current === undefined) return
    if (id !== undefined && current.id !== id) return
    await this.disposeStaged(current)
  }

  private async setStagedConfig(id: string, optionId: string, value: AcpConfigValue): Promise<void> {
    const staged = this.staged
    if (
      staged === undefined
      || staged.id !== id
      || staged.status !== 'ready'
      || staged.process === undefined
      || staged.process.isClosed
    ) {
      throw new AcpError('session', 'the pre-loaded ACP client is not ready')
    }
    const process = staged.process
    const beforeOptions = cloneConfigOptions(process.configOptions)
    const option = beforeOptions.find(candidate => candidate.id === optionId)
    if (option === undefined) {
      throw new AcpError('configuration', `unknown configuration option "${optionId}"`)
    }
    this.clearStagedIdleTimer(staged)
    try {
      await process.setConfigOption(optionId, value)
      const afterOptions = cloneConfigOptions(process.configOptions)
      if (this.staged !== staged || staged.process !== process) {
        if (staged.promoted && staged.sink.record !== undefined && this.getSlot(staged.sink.record.id)?.runtime === process) {
          this.rememberSelection(staged.profileId, optionId, value, beforeOptions, afterOptions)
          staged.sink.record.configOptions = afterOptions
          this.bump(staged.sink.record, { touchTime: false, immediate: true, catalog: false })
          void this.persist(staged.sink.record.id)
          return
        }
        throw new AcpError('session', 'the pre-loaded ACP client disconnected while applying configuration')
      }
      this.rememberSelection(staged.profileId, optionId, value, beforeOptions, afterOptions)
      staged.configOptions = afterOptions
      this.scheduleStagedIdleTimer(staged)
      this.catalogRevision += 1
      this.emit({ kind: 'state', immediate: true })
    } catch (error) {
      if (this.staged === staged && staged.process === process) {
        this.scheduleStagedIdleTimer(staged)
      }
      throw error
    }
  }

  private async create(
    profileId: string,
    cwd: string,
    title: string | undefined,
    initialPrompt: string,
    stagedId?: string,
    workspaceId?: string,
    requestedSessionId?: string,
    attachments?: readonly AcpPromptAttachment[],
  ): Promise<string> {
    const profile = this.profileOf(profileId)
    if (!isAbsolute(cwd)) throw new AcpError('configuration', 'the working directory must be absolute')
    const { trimmed: firstPrompt, attachments: normalizedAttachments } = normalizePromptInput(initialPrompt, attachments)

    const blankCandidate = requestedSessionId !== undefined && !this.records.has(requestedSessionId)
      ? this.bridge.peekBlankSession(requestedSessionId)
      : undefined
    const adopting = blankCandidate?.adoptable === true && requestedSessionId !== undefined
    const effectiveCwd = blankCandidate?.cwd ?? cwd
    const effectiveWorkspaceId = blankCandidate?.workspaceId ?? workspaceId
    if (blankCandidate === undefined) {
      this.assertWorkspaceMatchesCwd(workspaceId, cwd)
    }

    let claimedStaged: StagedRuntime | undefined
    if (stagedId !== undefined) {
      const candidate = this.staged
      if (
        candidate === undefined
        || candidate.id !== stagedId
        || candidate.profileId !== profile.id
        || candidate.cwd !== effectiveCwd
        || candidate.cancelled
        || (candidate.status === 'ready' && (candidate.process === undefined || candidate.process.isClosed))
      ) {
        throw new AcpError(
          'session',
          'the pre-loaded ACP client is no longer available; load it again or send to start a new session',
        )
      }
      claimedStaged = candidate
    }

    if (claimedStaged?.status === 'ready' && claimedStaged.process !== undefined) {
      buildAcpPromptBlocks(firstPrompt, normalizedAttachments, claimedStaged.process.promptCapabilities)
    }

    const now = Date.now()
    const trimmedTitle = title?.trim().slice(0, TITLE_LIMIT) ?? ''
    const initialTitle = trimmedTitle !== '' ? trimmedTitle : promptTitleFallback(firstPrompt, normalizedAttachments)
    const id = adopting ? requestedSessionId : newSessionId()
    const record: ConversationRecord = {
      id,
      profileId: profile.id,
      profileLabel: profile.label,
      title: initialTitle,
      cwd: effectiveCwd,
      ...effectiveWorkspaceId === undefined ? {} : { workspaceId: effectiveWorkspaceId },
      createdAt: now,
      updatedAt: now,
      revision: 1,
      status: 'starting',
      configOptions: [],
      ...trimmedTitle === '' ? {} : { titlePinned: true },
    }

    // Create (or adopt an agentless blank session in place) BEFORE returning so the browser
    // can navigate into or stay inside `main.conversation` with zero race against `api-session/added`.
    const initialModel = claimedStaged?.status === 'ready' && claimedStaged.process !== undefined
      ? this.activeModelOf(
          { ...record, configOptions: cloneConfigOptions(claimedStaged.process.configOptions) },
          claimedStaged.process,
        )
      : this.activeModelOf(record)
    await this.bridge.createSession({
      sessionId: id,
      cwd: effectiveCwd,
      ...effectiveWorkspaceId === undefined ? {} : { workspaceId: effectiveWorkspaceId },
      title: initialTitle,
      prompt: firstPrompt,
      ...normalizedAttachments === undefined ? {} : { attachments: normalizedAttachments },
      profileId: profile.id,
      model: initialModel,
    })

    if (claimedStaged !== undefined) {
      this.clearStagedIdleTimer(claimedStaged)
      claimedStaged.promoted = true
      this.staged = undefined
      claimedStaged.sink.record = record
      const child = this.children.get(claimedStaged.id)
      if (child) child.conversationId = record.id
      this.records.set(record.id, record)
      if (claimedStaged.status === 'ready' && claimedStaged.process !== undefined) {
        const process = claimedStaged.process
        claimedStaged.process = undefined
        this.slot(record.id).runtime = process
        this.bindProcessToRecord(record, process, true)
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
        void this.persist(record.id)
        void this.launchPromotedReady(record, process, firstPrompt, normalizedAttachments)
      } else {
        this.slot(record.id).start = { controller: claimedStaged.controller, ready: claimedStaged.ready }
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
        void this.persist(record.id)
        void this.launchPromotedStarting(record, claimedStaged.ready, firstPrompt, normalizedAttachments)
      }
      return record.id
    }

    this.records.set(record.id, record)
    this.catalogRevision += 1
    this.emit({ kind: 'state', immediate: true })
    void this.persist(record.id)
    void this.launchInitialRuntime(record, profile, firstPrompt, normalizedAttachments)
    return record.id
  }

  private async launchPromotedReady(
    record: ConversationRecord,
    process: AcpSessionProcess,
    firstPrompt: string,
    attachments?: readonly AcpPromptAttachment[],
  ): Promise<void> {
    const id = record.id
    try {
      if (this.disposal !== undefined || this.records.get(id) !== record || this.getSlot(id)?.runtime !== process) {
        return
      }
      await this.beginPromptTurn(record, process, firstPrompt, { openNativeTurn: false, attachments })
    } catch (error) {
      await this.recoverFailedStart(record, error, { settleTurn: true, touchTime: true })
    }
  }

  private async launchPromotedStarting(
    record: ConversationRecord,
    ready: Promise<AcpSessionProcess>,
    firstPrompt: string,
    attachments?: readonly AcpPromptAttachment[],
  ): Promise<void> {
    const id = record.id
    const slot = this.slot(id)
    slot.waking = true
    try {
      const process = await ready
      if (this.disposal !== undefined || this.records.get(id) !== record || record.status !== 'starting') {
        await this.disposeProcess(process)
        return
      }
      slot.runtime = process
      this.bindProcessToRecord(record, process)
      await this.beginPromptTurn(record, process, firstPrompt, { openNativeTurn: false, attachments })
    } catch (error) {
      await this.recoverFailedStart(record, error, { settleTurn: true, touchTime: true })
    } finally {
      slot.start = undefined
      slot.startCancelled = false
      slot.cancelling = false
      slot.waking = false
      this.pruneSlotIfIdle(id)
    }
  }

  private async launchInitialRuntime(
    record: ConversationRecord,
    profile: ProfileConfig,
    firstPrompt: string,
    attachments?: readonly AcpPromptAttachment[],
  ): Promise<void> {
    const id = record.id
    const slot = this.slot(id)
    slot.waking = true
    try {
      const process = await this.startRuntime(record, profile, { kind: 'create' })
      if (this.disposal !== undefined || this.records.get(id) !== record || this.getSlot(id)?.runtime !== process) {
        return
      }
      await this.beginPromptTurn(record, process, firstPrompt, { openNativeTurn: false, attachments })
    } catch (error) {
      await this.recoverFailedStart(record, error, { settleTurn: true, touchTime: true })
    } finally {
      slot.startCancelled = false
      slot.cancelling = false
      slot.waking = false
      this.pruneSlotIfIdle(id)
    }
  }

  private async recoverFailedStart(
    record: ConversationRecord,
    error: unknown,
    options: { readonly settleTurn: boolean; readonly touchTime: boolean },
  ): Promise<void> {
    const id = record.id
    const slot = this.getSlot(id)
    const userCancelled = slot?.startCancelled === true
    if (slot !== undefined) {
      slot.startCancelled = false
      slot.cancelling = false
      this.pruneSlotIfIdle(id)
    }
    if (this.disposal !== undefined || this.records.get(id) !== record || record.status !== 'starting') {
      return
    }
    if (userCancelled) {
      record.status = 'idle'
      record.stopReason = 'cancelled'
      if (options.settleTurn) {
        await this.bridge.settleTurn(id, { kind: 'cancelled' })
      }
    } else {
      record.status = 'error'
      record.lastError = error instanceof Error ? error.message : String(error)
      if (options.settleTurn) {
        await this.bridge.settleTurn(id, { kind: 'error', message: record.lastError })
      }
    }
    this.bump(record, { touchTime: options.touchTime, immediate: true })
    await this.persist(id)
  }

  private startRuntime(
    record: ConversationRecord,
    profile: ProfileConfig,
    launch: { readonly kind: 'create' } | { readonly kind: 'resume'; readonly sessionId: string },
  ): Promise<AcpSessionProcess> {
    this.assertStarting(record)
    const id = record.id
    const controller = new AbortController()
    const { signal } = controller
    const slot = this.slot(id)
    const ready = Promise.resolve().then(async () => {
      let process: AcpSessionProcess | undefined
      let startupFailure: AcpError | undefined
      const abort = () => { void process?.dispose().catch(() => {}) }
      try {
        process = await this.startSessionProcess({
          profile,
          cwd: record.cwd,
          workspaceId: record.workspaceId,
          childId: newId(),
          signal,
          getRecord: () => record,
          launchOverrides: launch.kind === 'create'
            ? this.launchPreferenceArgs(profile.id)
            : { resumeSessionId: launch.sessionId, restoreConfigOptions: cloneConfigOptions(record.configOptions) },
          onExitObserved: error => { startupFailure = error },
        })
        signal.addEventListener('abort', abort, { once: true })
        signal.throwIfAborted()
        if (startupFailure !== undefined) throw startupFailure
        this.assertStarting(record)
        slot.runtime = process
        this.bindProcessToRecord(record, process, launch.kind === 'resume')
        this.syncBridgeModelAndContext(record, process)
        return process
      } catch (error) {
        await this.disposeProcess(process)
        throw error
      } finally {
        signal.removeEventListener('abort', abort)
      }
    }).finally(() => {
      const current = this.getSlot(id)
      if (current !== undefined && current.start?.ready === ready) {
        current.start = undefined
        this.pruneSlotIfIdle(id)
      }
    })
    slot.start = { controller, ready }
    return ready
  }

  private async ensureLiveRuntime(record: ConversationRecord): Promise<AcpSessionProcess> {
    const id = record.id
    const existing = this.getSlot(id)?.runtime
    if (existing !== undefined) {
      this.clearIdleTimer(id)
      return existing
    }
    const existingSlot = this.getSlot(id)
    if (record.status === 'starting' || existingSlot?.start !== undefined || existingSlot?.waking === true) {
      throw new AcpError('session', 'this ACP session is already starting')
    }
    const sessionId = requireRemoteId(record)
    if (record.canLoadSession === false) {
      throw new AcpError('session', 'This ACP agent does not support session/resume or session/load. Let DSH take over or start a new conversation.')
    }
    const profile = this.profileOf(record.profileId)
    const slot = this.slot(id)
    slot.waking = true
    this.clearIdleTimer(id)
    record.status = 'starting'
    record.lastError = undefined
    record.stopReason = undefined
    this.bump(record, { touchTime: false, immediate: true })
    try {
      return await this.startRuntime(record, profile, { kind: 'resume', sessionId })
    } catch (error) {
      if (error instanceof AcpResumeUnsupportedError) {
        record.canLoadSession = false
      }
      await this.recoverFailedStart(record, error, { settleTurn: false, touchTime: false })
      throw error
    } finally {
      slot.startCancelled = false
      slot.cancelling = false
      slot.waking = false
      this.pruneSlotIfIdle(id)
    }
  }

  private stopRuntime(id: string, options?: { readonly forceKill?: boolean }): Promise<void> {
    this.clearIdleTimer(id)
    const slot = this.getSlot(id)
    if (slot === undefined) return Promise.resolve()
    const stopping = slot.stop
    const start = slot.start
    const runtime = slot.runtime
    slot.runtime = undefined
    slot.cancelling = false
    if (start === undefined && runtime === undefined) {
      this.pruneSlotIfIdle(id)
      return stopping ?? Promise.resolve()
    }
    this.markStopping(id)
    start?.controller.abort(new AcpError('session', 'ACP session startup was cancelled'))
    const stopped = Promise.allSettled([stopping, start?.ready, this.disposeProcess(runtime, options)]).then(() => {
      const current = this.getSlot(id)
      if (current?.stop === stopped) {
        current.stop = undefined
        this.pruneSlotIfIdle(id)
      }
    })
    slot.stop = stopped
    return stopped
  }

  private async disposeProcess(
    process: AcpSessionProcess | undefined,
    options?: { readonly forceKill?: boolean },
  ): Promise<void> {
    try {
      await process?.dispose(options)
    } catch (error) {
      this.ctx.logger.warn(`acp-agents: interactive child cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private validateWakeMeta(meta: AcpWakeMeta): { readonly source: string; readonly trigger?: string; readonly summary: string } {
    if (!isRecord(meta)) throw new AcpError('configuration', 'wake metadata must be an object')
    const source = typeof meta.source === 'string' ? meta.source.trim() : ''
    if (source === '') throw new AcpError('configuration', 'wake metadata requires a non-empty source')
    const summary = typeof meta.summary === 'string' ? meta.summary.trim() : ''
    if (summary === '') throw new AcpError('configuration', 'wake metadata requires a non-empty summary')
    const trigger = typeof meta.trigger === 'string' && meta.trigger.trim() !== '' ? meta.trigger.trim() : undefined
    return {
      source,
      ...trigger === undefined ? {} : { trigger },
      summary,
    }
  }

  /** Wake a sleeping/idle resumable session if needed and run one ACP prompt anchored to a wake message. */
  async triggerWakePrompt(id: string, prompt: string, meta: AcpWakeMeta): Promise<void> {
    const stopping = this.archiveStops.get(id)
    if (stopping !== undefined) await stopping
    this.assertOpen()
    const record = this.recordOf(id)
    const validatedMeta = this.validateWakeMeta(meta)
    const trimmed = typeof prompt === 'string' ? prompt.trim() : ''
    if (trimmed === '') throw new AcpError('prompt', 'the prompt is empty')
    this.assertIdleForWake(id, record, 'trigger wake prompt')
    const process = await this.ensureLiveRuntime(record)
    this.assertAcpOwner(id)
    const nextSlot = this.getSlot(id)
    if (
      this.disposal !== undefined
      || this.records.get(id) !== record
      || nextSlot?.runtime !== process
      || process.isRunning
      || nextSlot?.autonomousTurn !== undefined
    ) {
      throw new AcpError('session', 'the ACP session became unavailable before sending the wake prompt')
    }
    await this.beginPromptTurn(record, process, trimmed, {
      openNativeTurn: true,
      wake: validatedMeta,
    })
  }

  private startAutonomousRecord(
    record: ConversationRecord,
    origin: 'companion' | 'acp',
    meta: { readonly source: string; readonly trigger?: string; readonly summary: string },
    onCancel?: () => void,
  ): string {
    const id = record.id
    this.clearIdleTimer(id)
    this.clearOpenTools(id)
    const turnId = newId()
    record.status = 'running'
    record.lastError = undefined
    record.stopReason = undefined
    const slot = this.slot(id)
    slot.cancelling = false
    slot.autonomousTurn = {
      turnId,
      origin,
      ...onCancel === undefined ? {} : { onCancel },
    }
    void this.bridge.openTurn({
      sessionId: id,
      cwd: record.cwd,
      profileId: record.profileId,
      model: this.activeModelOf(record),
      wake: meta,
    })
    this.bump(record, { touchTime: true, immediate: true })
    void this.persist(id)
    return turnId
  }

  /** Open a companion-driven autonomous wake turn and return its `turnId`. */
  beginAutonomousTurn(id: string, meta: AcpAutonomousTurnOptions): string {
    this.assertOpen()
    if (this.archiveStops.has(id)) throw new AcpError('session', 'This ACP session is being archived')
    const record = this.recordOf(id)
    const validatedMeta = this.validateWakeMeta(meta)
    this.assertIdleForWake(id, record, 'begin an autonomous turn')
    requireRemoteId(record)
    return this.startAutonomousRecord(
      record,
      'companion',
      validatedMeta,
      typeof meta.onCancel === 'function' ? meta.onCancel : undefined,
    )
  }

  /** Push one ACP-shaped `session/update` payload into an active companion autonomous turn. */
  pushAutonomousUpdate(id: string, turnId: string, update: Record<string, unknown>): void {
    this.assertOpen()
    const record = this.recordOf(id)
    const active = this.getSlot(id)?.autonomousTurn
    if (
      active === undefined
      || active.origin !== 'companion'
      || active.turnId !== turnId
      || record.status !== 'running'
    ) {
      throw new AcpError('session', 'autonomous turn is not active or turnId does not match')
    }
    if (!isRecord(update) || typeof update.sessionUpdate !== 'string') {
      throw new AcpError('prompt', 'autonomous update must include a string sessionUpdate kind')
    }
    this.applyUpdate(record, update)
  }

  /** Settle an active companion autonomous turn back to `idle` (or `error`) and persist. */
  async finishAutonomousTurn(id: string, turnId: string, outcome?: AcpAutonomousTurnOutcome): Promise<void> {
    this.assertOpen()
    const record = this.recordOf(id)
    const active = this.getSlot(id)?.autonomousTurn
    if (active === undefined || active.origin !== 'companion' || active.turnId !== turnId) {
      throw new AcpError('session', 'autonomous turn is not active or turnId does not match')
    }
    await this.settleAutonomousTurn(record, outcome ?? {})
  }

  private clearTurnTransientState(id: string, process?: AcpSessionProcess): void {
    const slot = this.getSlot(id)
    if (slot !== undefined) {
      slot.cancelling = false
      slot.turnContextUsed = undefined
      this.pruneSlotIfIdle(id)
    }
    if (process !== undefined) {
      process.cancelPermissions()
      process.cancelElicitations()
    }
    this.clearPendingPermissions(id)
    this.clearPendingQuestions(id)
    this.clearOpenTools(id)
  }

  private removePendingPermissionAt(
    record: ConversationRecord,
    slot: SessionRuntimeSlot,
    list: AcpPendingPermission[],
    index: number,
  ): void {
    list.splice(index, 1)
    if (list.length === 0) {
      slot.permissions = undefined
      this.pruneSlotIfIdle(record.id)
    }
    this.bump(record, { touchTime: true, immediate: true })
  }

  private settlePendingQuestionAt(
    record: ConversationRecord,
    slot: SessionRuntimeSlot,
    list: PendingQuestionRecord[],
    index: number,
    entry: PendingQuestionRecord,
    settlement:
      | { readonly kind: 'accepted'; readonly answers: readonly DshLoggedAnswer[] }
      | { readonly kind: 'declined' | 'cancelled' },
    scheduleQuiet: boolean,
  ): void {
    const id = record.id
    list.splice(index, 1)
    if (list.length === 0) {
      slot.questions = undefined
      this.pruneSlotIfIdle(id)
    }
    this.bridge.settleQuestionElicitation(
      id,
      entry.view.requestId,
      settlement.kind === 'accepted'
        ? { kind: 'accepted', questions: entry.parsed.dshQuestions, answers: settlement.answers }
        : { kind: settlement.kind, questions: entry.parsed.dshQuestions },
    )
    this.bump(record, { touchTime: true, immediate: true })
    if (scheduleQuiet && this.getSlot(id)?.autonomousTurn?.origin === 'acp') {
      this.scheduleAutonomousQuietSettle(record)
    }
  }

  private async settleAutonomousTurn(record: ConversationRecord, outcome: AcpAutonomousTurnOutcome | 'quiet'): Promise<void> {
    const id = record.id
    const cancelled = this.getSlot(id)?.cancelling === true
    this.clearAutonomousTurn(id)
    this.clearTurnTransientState(id)
    if (outcome !== 'quiet' && outcome.error !== undefined) {
      record.status = 'error'
      record.lastError = outcome.error
      await this.bridge.settleTurn(id, {
        kind: 'error',
        message: outcome.error,
        ...outcome.errorCode === undefined ? {} : { code: outcome.errorCode },
      })
    } else {
      record.status = 'idle'
      const stopReason = cancelled ? 'cancelled' : outcome === 'quiet' ? 'end_turn' : (outcome.stopReason ?? 'end_turn')
      record.stopReason = stopReason
      await this.bridge.settleTurn(id, turnEndReasonForStopReason(stopReason, cancelled))
    }
    this.bump(record, { touchTime: true, immediate: true })
    this.advanceQueue(record)
    this.settleIdleOrHibernate(record)
    await this.persist(id)
  }

  /** Only a normal turn settlement can drain a queue. Waking or reconnecting never counts as completion. */
  private advanceQueue(record: ConversationRecord): void {
    const id = record.id
    const runtime = this.getSlot(id)?.runtime
    const ready = (): boolean => {
      const slot = this.getSlot(id)
      return this.disposal === undefined && !this.archiveStops.has(id) && !record.released
        && runtime !== undefined && slot?.runtime === runtime && !runtime.isClosed && !slot.cancelling
        && slot.releasePhase === undefined && slot.pendingHandoff === undefined
        && record.status === 'idle' && (!record.stopReason || record.stopReason === 'end_turn')
        && !this.hasPendingPermission(id) && !this.hasPendingQuestion(id)
        && this.activeProfile(record.profileId) !== undefined && this.runtimeSettings?.sessionsEnabled() !== false
    }
    if (!ready()) return
    void this.followUps.advance(record, ready, row => {
      if (!ready()) throw new AcpError('session', 'The turn changed before sending the follow-up')
      return this.prompt(id, row.text, row.attachments)
    }).catch(error => {
      if (record.released || this.disposal !== undefined) return
      record.lastError = error instanceof Error ? error.message : String(error)
      this.bump(record, { touchTime: false, immediate: true })
    })
  }

  private async prompt(id: string, text: string, attachments?: readonly AcpPromptAttachment[]): Promise<void> {
    const record = this.recordOf(id)
    this.profileOf(record.profileId)
    if (this.isTurnActive(record)) {
      throw new AcpError('prompt', 'this conversation is already running')
    }
    const { trimmed, attachments: normalizedAttachments } = normalizePromptInput(text, attachments)

    const process = await this.ensureLiveRuntime(record)
    this.assertAcpOwner(id)
    if (this.disposal !== undefined || this.records.get(id) !== record || this.getSlot(id)?.runtime !== process) {
      throw new AcpError('session', 'the ACP session disconnected before sending the prompt')
    }
    if (this.isTurnActive(record, process)) {
      throw new AcpError('prompt', 'this conversation is already running')
    }
    await this.beginPromptTurn(record, process, trimmed, {
      openNativeTurn: true,
      ...normalizedAttachments === undefined ? {} : { attachments: normalizedAttachments },
    })
  }

  private serializeSteer<T>(id: string, work: () => Promise<T>): Promise<T> {
    const slot = this.slot(id)
    const previous = slot.steerQueue ?? Promise.resolve()
    const run = previous.catch(() => {}).then(work)
    const tail = run.then(() => undefined, () => undefined)
    slot.steerQueue = tail
    void tail.finally(() => {
      const current = this.getSlot(id)
      if (current?.steerQueue === tail) {
        current.steerQueue = undefined
        this.pruneSlotIfIdle(id)
      }
    })
    return run
  }

  private steer(id: string, text: string, attachments?: readonly AcpPromptAttachment[]): Promise<void> {
    return this.serializeSteer(id, async () => {
      this.assertOpen()
      const record = this.recordOf(id)
      const { trimmed, attachments: normalizedAttachments } = normalizePromptInput(text, attachments)

      const slot = this.getSlot(id)
      if (record.status === 'starting' || slot?.start !== undefined || slot?.waking === true) {
        throw new AcpError('session', 'cannot steer while this conversation is starting')
      }
      if (slot?.cancelling === true) {
        throw new AcpError('session', 'cannot steer while this turn is cancelling')
      }
      if (this.hasPendingPermission(id)) {
        throw new AcpError('session', 'answer the pending permission request before steering')
      }
      if (this.hasPendingQuestion(id)) {
        throw new AcpError('session', 'answer the pending question before steering')
      }
      if (slot?.autonomousTurn !== undefined) {
        throw new AcpError('session', 'cannot steer an autonomous turn without an active prompt')
      }

      const process = slot?.runtime
      const supportsSteer = process?.canSteer ?? record.canSteer
      if (supportsSteer !== true) {
        throw new AcpError('prompt', 'this ACP agent does not support mid-turn steering')
      }

      if (!this.isTurnActive(record, process)) {
        if (record.status === 'idle') {
          await this.prompt(id, trimmed, normalizedAttachments)
          return
        }
        throw new AcpError('session', 'no active turn to steer')
      }

      const canFallbackToPrompt = (sameProcess?: AcpSessionProcess): boolean => {
        const refreshed = this.getSlot(id)
        return this.disposal === undefined
          && this.records.get(id) === record
          && (sameProcess === undefined || refreshed?.runtime === sameProcess)
          && !this.isTurnActive(record, sameProcess ?? refreshed?.runtime)
          && record.status === 'idle'
          && refreshed?.cancelling !== true
          && !this.hasPendingPermission(id)
          && !this.hasPendingQuestion(id)
      }

      if (process === undefined || !process.isRunning) {
        const settlement = this.getSlot(id)?.promptSettlement
        if (settlement !== undefined) await settlement
        if (canFallbackToPrompt()) {
          await this.prompt(id, trimmed, normalizedAttachments)
          return
        }
        throw new AcpError('session', 'no active ACP prompt to steer')
      }

      const steerBlocks = buildAcpPromptBlocks(trimmed, normalizedAttachments, process.promptCapabilities)
      const admitted = normalizedAttachments !== undefined
        ? await this.bridge.admitUserContent(trimmed, normalizedAttachments)
        : undefined
      const result = await process.steer(steerBlocks)
      if (this.disposal !== undefined || this.records.get(id) !== record || this.getSlot(id)?.runtime !== process) {
        throw new AcpError('session', 'the ACP session disconnected while steering')
      }

      if (result.outcome === 'injected') {
        this.bridge.appendSteer(id, trimmed, admitted)
        this.bump(record, { touchTime: true, immediate: true })
        await this.persist(id)
        return
      }

      if (result.outcome === 'promptRequired') {
        if (process.isRunning) await Promise.resolve()
        if (!process.isRunning) {
          const settlement = this.getSlot(id)?.promptSettlement
          if (settlement !== undefined) await settlement
        }
        if (canFallbackToPrompt(process)) {
          await this.prompt(id, trimmed, normalizedAttachments)
          return
        }
        const detail = result.reason !== undefined ? ` (${result.reason})` : ''
        throw new AcpError('session', `ACP agent cannot accept steering right now${detail}`)
      }

      if (result.outcome === 'startedNewTurn') {
        if (process.isRunning) {
          this.bridge.appendSteer(id, trimmed, admitted)
          this.bump(record, { touchTime: true, immediate: true })
          await this.persist(id)
          return
        }
        const settlement = this.getSlot(id)?.promptSettlement
        if (settlement !== undefined) await settlement
        if (this.disposal !== undefined || this.records.get(id) !== record || this.getSlot(id)?.runtime !== process) {
          return
        }
        this.clearIdleTimer(id)
        const turnId = newId()
        record.status = 'running'
        record.lastError = undefined
        record.stopReason = undefined
        const currentSlot = this.slot(id)
        currentSlot.cancelling = false
        currentSlot.autonomousTurn = { turnId, origin: 'acp' }
        await this.bridge.openTurn({
          sessionId: id,
          cwd: record.cwd,
          profileId: record.profileId,
          model: this.activeModelOf(record, process),
          prompt: trimmed,
          ...normalizedAttachments === undefined ? {} : { attachments: normalizedAttachments },
        })
        this.bump(record, { touchTime: true, immediate: true })
        this.scheduleAutonomousQuietSettle(record)
        await this.persist(id)
        return
      }

      throw new AcpError('prompt', result.reason ?? 'ACP steering failed')
    })
  }

  private async beginPromptTurn(
    record: ConversationRecord,
    process: AcpSessionProcess,
    trimmed: string,
    options: {
      readonly openNativeTurn: boolean
      readonly wake?: AcpWakeMeta
      readonly attachments?: readonly AcpPromptAttachment[]
    },
  ): Promise<void> {
    const id = record.id
    const profile = this.knownProfile(record.profileId)
    const timeoutMs = resolveTimeoutMs(this.config.sessionTimeoutMs, profile?.timeoutMs)
    const promptBlocks = buildAcpPromptBlocks(trimmed, options.attachments, process.promptCapabilities)
    const previousStatus = record.status
    const previousLastError = record.lastError
    const previousStopReason = record.stopReason
    if (options.openNativeTurn) {
      await this.bridge.openTurn({
        sessionId: id,
        cwd: record.cwd,
        profileId: record.profileId,
        model: this.activeModelOf(record, process),
        prompt: trimmed,
        ...options.attachments === undefined ? {} : { attachments: options.attachments },
        ...options.wake === undefined ? {} : { wake: options.wake },
      })
    } else {
      this.syncBridgeModelAndContext(record, process)
    }
    this.clearIdleTimer(id)
    this.clearOpenTools(id)
    record.status = 'running'
    record.lastError = undefined
    record.stopReason = undefined
    const slot = this.slot(id)
    slot.cancelling = false
    slot.turnContextUsed = undefined
    this.bump(record, { touchTime: true, immediate: true })
    await this.persist(id)
    if (this.disposal !== undefined || this.getSlot(id)?.runtime !== process) {
      if (this.records.get(id) === record && record.status === 'running' && this.getSlot(id)?.runtime === undefined) {
        record.status = options.openNativeTurn ? previousStatus : 'idle'
        record.lastError = previousLastError
        record.stopReason = previousStopReason
        await this.bridge.settleTurn(id, { kind: 'interrupted' })
        this.bump(record, { touchTime: false, immediate: true })
        await this.persist(id)
      }
      throw new AcpError('session', 'the ACP session disconnected before sending the prompt')
    }

    const settlement = process.promptRaw(promptBlocks, timeoutMs).then(async result => {
      let current = this.getSlot(id)
      if (current?.runtime !== process) return
      const stopReason = isRecord(result) && typeof result.stopReason === 'string' ? result.stopReason : undefined
      const turnUsage = isRecord(result) ? readTokenUsage(result.usage) : undefined
      if (turnUsage !== undefined && current.turnContextUsed === undefined) {
        await new Promise<void>(resolve => setImmediate(resolve))
        current = this.getSlot(id)
        if (current?.runtime !== process) return
      }
      const promptTotal = turnUsage === undefined
        ? 0
        : turnUsage.inputTokens + (turnUsage.cacheReadTokens ?? 0) + (turnUsage.cacheWriteTokens ?? 0)
      const fallbackOverflowUsed = current.turnContextUsed === undefined
        && record.usage?.size !== undefined
        && promptTotal > record.usage.size
        && record.usage.used !== undefined
        && record.usage.used > 0
        ? record.usage.used
        : undefined
      const turnContextUsed = current.turnContextUsed ?? fallbackOverflowUsed
      const cancelled = current.cancelling
      this.clearTurnTransientState(id, process)
      record.stopReason = cancelled ? 'cancelled' : stopReason
      record.status = 'idle'
      await this.bridge.settleTurn(id, turnEndReasonForStopReason(stopReason, cancelled), false, turnUsage, turnContextUsed)
      this.bump(record, { touchTime: true, immediate: true })
      this.advanceQueue(record)
      this.settleIdleOrHibernate(record)
      await this.persist(id)
    }).catch(async error => {
      const current = this.getSlot(id)
      if (current?.runtime !== process) return
      this.clearTurnTransientState(id, process)
      if (process.isClosed) void this.stopRuntime(id)
      record.status = 'error'
      record.lastError = error instanceof Error ? error.message : String(error)
      await this.bridge.settleTurn(id, { kind: 'error', message: record.lastError })
      this.bump(record, { touchTime: true, immediate: true })
      await this.persist(id)
    }).finally(() => {
      const current = this.getSlot(id)
      if (current?.promptSettlement === settlement) {
        current.promptSettlement = undefined
        this.pruneSlotIfIdle(id)
      }
    })
    this.slot(id).promptSettlement = settlement
  }

  private async settleCancelledTurn(
    record: ConversationRecord,
    options: { readonly clearAutonomous?: boolean; readonly forceKill?: boolean; readonly hibernateIfIdle?: boolean },
  ): Promise<void> {
    const id = record.id
    if (options.clearAutonomous) this.clearAutonomousTurn(id)
    this.clearIdleTimer(id)
    this.clearTurnTransientState(id)
    record.stopReason = 'cancelled'
    record.status = 'idle'
    await this.bridge.settleTurn(id, { kind: 'cancelled' })
    this.bump(record, { touchTime: true, immediate: true })
    if (options.forceKill) void this.stopRuntime(id, { forceKill: true })
    else if (options.hibernateIfIdle) this.settleIdleOrHibernate(record)
    void this.persist(id)
  }

  private async cancel(id: string, force = false): Promise<void> {
    const record = this.recordOf(id)
    const slot = this.getSlot(id)
    const start = slot?.start
    if (start !== undefined && slot !== undefined) {
      slot.startCancelled = true
      slot.cancelling = true
      start.controller.abort(new AcpError('session', 'ACP session startup was cancelled'))
      this.bump(record, { touchTime: false, immediate: true })
      return
    }
    const process = slot?.runtime
    const auto = slot?.autonomousTurn
    if (auto !== undefined && slot !== undefined && record.status === 'running') {
      try {
        auto.onCancel?.()
      } catch {
        // Companion cancellation hook must not break turn cancellation.
      }
      if (auto.origin === 'companion') {
        if (auto.onCancel !== undefined && !force && !slot.cancelling) {
          slot.cancelling = true
          this.clearPendingPermissions(id)
          this.clearPendingQuestions(id)
          this.bump(record, { touchTime: false, immediate: true })
          void this.persist(id)
          return
        }
        await this.settleCancelledTurn(record, { clearAutonomous: true, forceKill: force, hibernateIfIdle: !force })
        return
      }
      if (force || slot.cancelling) {
        await this.settleCancelledTurn(record, { clearAutonomous: true, forceKill: true })
        return
      }
      slot.cancelling = true
      process?.cancel(true)
      this.clearPendingPermissions(id)
      this.clearPendingQuestions(id)
      this.bump(record, { touchTime: false, immediate: true })
      void this.persist(id)
      if (auto.quietTimer !== undefined) clearTimeout(auto.quietTimer)
      const cancelGraceMs = Math.min(this.autonomousQuietMs, 250)
      auto.quietTimer = setTimeout(() => {
        auto.quietTimer = undefined
        this.settleAcpAutonomousTurn(record, { stopReason: 'cancelled' })
      }, cancelGraceMs)
      auto.quietTimer.unref?.()
      return
    }
    if (process === undefined || slot === undefined || record.status !== 'running') return
    if (force || slot.cancelling) {
      await this.settleCancelledTurn(record, { forceKill: true })
      return
    }
    slot.cancelling = true
    process.cancel()
    this.clearPendingPermissions(id)
    this.clearPendingQuestions(id)
    this.bump(record, { touchTime: false, immediate: true })
    void this.persist(id)
  }

  private async setConfig(id: string, optionId: string, value: AcpConfigValue): Promise<void> {
    const record = this.recordOf(id)
    if (this.isTurnActive(record)) {
      throw new AcpError('configuration', 'cannot change configuration while a turn is running')
    }
    const process = await this.ensureLiveRuntime(record)
    if (this.disposal !== undefined || this.records.get(id) !== record || this.getSlot(id)?.runtime !== process) {
      throw new AcpError('session', 'the ACP session disconnected while applying configuration')
    }
    if (this.isTurnActive(record, process)) {
      throw new AcpError('configuration', 'cannot change configuration while a turn is running')
    }
    const beforeOptions = cloneConfigOptions(process.configOptions)
    const option = beforeOptions.find(candidate => candidate.id === optionId)
    if (option === undefined) {
      if (!this.isTurnActive(record, process)) record.status = 'idle'
      this.bump(record, { touchTime: false, immediate: true })
      this.settleIdleOrHibernate(record)
      throw new AcpError('configuration', `unknown configuration option "${optionId}"`)
    }
    try {
      await process.setConfigOption(optionId, value)
      if (this.getSlot(id)?.runtime !== process) {
        throw new AcpError('session', 'the ACP session disconnected while applying configuration')
      }
      const afterOptions = cloneConfigOptions(process.configOptions)
      this.rememberSelection(record.profileId, optionId, value, beforeOptions, afterOptions)
      record.configOptions = afterOptions
      this.syncBridgeModelAndContext(record, process)
      if (!this.isTurnActive(record, process)) record.status = 'idle'
      this.bump(record, { touchTime: false, immediate: true })
      this.settleIdleOrHibernate(record)
      await this.persist(id)
    } catch (error) {
      if (this.getSlot(id)?.runtime === process && record.status === 'starting') {
        record.status = 'idle'
        this.bump(record, { touchTime: false, immediate: true })
        this.settleIdleOrHibernate(record)
      }
      throw error
    }
  }

  private addPermission(
    record: ConversationRecord,
    process: AcpSessionProcess,
    request: AcpPermissionRequest,
    policy: PermissionPolicy,
  ): void {
    if (policy !== 'ask') {
      const optionId = policy === 'allow'
        ? findPermissionOption(request.options, 'allow_once', 'allow_always')
        : findPermissionOption(request.options, 'reject_once', 'reject_always')
      process.resolvePermission(request.requestId, optionId)
      return
    }
    const dshCallId = request.toolCallId !== undefined
      ? this.bridge.dshCallIdForTool(record.id, request.toolCallId)
      : undefined
    const item: AcpPendingPermission = {
      requestId: request.requestId,
      title: request.title,
      at: Date.now(),
      ...dshCallId === undefined ? {} : { dshCallId },
      ...request.toolKind === undefined ? {} : { toolKind: request.toolKind },
      ...request.command === undefined ? {} : { command: request.command },
      ...request.diffs === undefined ? {} : { diffs: [...request.diffs] },
      ...request.detail === undefined ? {} : { detail: request.detail },
      options: request.options.map(option => ({ ...option })),
    }
    const slot = this.slot(record.id)
    const list = slot.permissions ?? []
    list.push(item)
    slot.permissions = list
    this.bump(record, { touchTime: true, immediate: true })
  }

  private async answerPermission(id: string, requestId: string, optionId: string | undefined): Promise<void> {
    const record = this.recordOf(id)
    const slot = this.getSlot(id)
    const process = slot?.runtime
    const list = slot?.permissions
    const index = list?.findIndex(candidate => candidate.requestId === requestId) ?? -1
    const item = index >= 0 ? list?.[index] : undefined
    if (process === undefined || item === undefined || list === undefined || slot === undefined) {
      throw new AcpError('session', 'the ACP permission request is no longer pending')
    }
    if (optionId !== undefined && !item.options.some(option => option.optionId === optionId)) {
      throw new AcpError('configuration', 'the ACP agent did not offer that permission option')
    }
    if (!process.resolvePermission(requestId, optionId)) {
      this.removePendingPermissionAt(record, slot, list, index)
      throw new AcpError('session', 'the ACP permission request is no longer pending')
    }
    this.removePendingPermissionAt(record, slot, list, index)
    if (this.getSlot(id)?.autonomousTurn?.origin === 'acp') {
      this.scheduleAutonomousQuietSettle(record)
    }
  }

  /** Clarifying questions never auto-resolve via `sessionPermission`. */
  private addQuestion(record: ConversationRecord, request: AcpElicitationRequest): void {
    const view: AcpPendingQuestion = {
      requestId: request.requestId,
      title: request.parsed.title,
      questionCount: request.parsed.questions.length,
      at: Date.now(),
      ...request.toolCallId === undefined ? {} : { toolCallId: request.toolCallId },
      ...request.parsed.message === undefined ? {} : { message: request.parsed.message },
      questions: request.parsed.questions,
    }
    const slot = this.slot(record.id)
    const list = slot.questions ?? []
    list.push({ view, parsed: request.parsed })
    slot.questions = list
    this.bridge.openQuestionElicitation(record.id, request.requestId, request.toolCallId, request.parsed.dshQuestions)
    this.bump(record, { touchTime: true, immediate: true })
  }

  private async answerQuestion(
    id: string,
    requestId: string,
    outcome: 'accept' | 'decline',
    answers: readonly AcpQuestionAnswerItem[] | undefined,
  ): Promise<void> {
    const record = this.recordOf(id)
    const slot = this.getSlot(id)
    const process = slot?.runtime
    const list = slot?.questions
    const index = list?.findIndex(candidate => candidate.view.requestId === requestId) ?? -1
    const entry = index >= 0 ? list?.[index] : undefined
    if (process === undefined || entry === undefined || list === undefined || slot === undefined) {
      throw new AcpError('session', 'the ACP question is no longer pending')
    }

    const settlePending = (
      settlement:
        | { readonly kind: 'accepted'; readonly answers: readonly DshLoggedAnswer[] }
        | { readonly kind: 'declined' | 'cancelled' },
    ): void => {
      this.settlePendingQuestionAt(record, slot, list, index, entry, settlement, settlement.kind !== 'cancelled')
    }

    if (outcome === 'decline') {
      if (!process.resolveElicitation(requestId, { action: 'decline' })) {
        settlePending({ kind: 'cancelled' })
        throw new AcpError('session', 'the ACP question is no longer pending')
      }
      settlePending({ kind: 'declined' })
      return
    }

    const encoded = encodeFormElicitationAnswers(entry.parsed, answers ?? [])
    if (!encoded.ok) {
      throw new AcpError('configuration', encoded.message)
    }
    if (!process.resolveElicitation(requestId, encoded.response)) {
      settlePending({ kind: 'cancelled' })
      throw new AcpError('session', 'the ACP question is no longer pending')
    }
    settlePending(
      encoded.response.action === 'decline'
        ? { kind: 'declined' }
        : { kind: 'accepted', answers: encoded.dshAnswers },
    )
  }

  private async disconnect(id: string): Promise<void> {
    const record = this.records.get(id)
    if (record === undefined) return
    this.clearIdleTimer(id)
    const slot = this.getSlot(id)
    const hadAutonomous = slot?.autonomousTurn !== undefined
    this.clearAutonomousTurn(id)
    this.clearOpenTools(id)
    const hadStart = slot?.start !== undefined
    const hadRuntime = slot?.runtime !== undefined
    if (!hadStart && !hadRuntime && !hadAutonomous) return
    if (hadStart && slot !== undefined) slot.startCancelled = true
    this.clearPendingPermissions(id)
    this.clearPendingQuestions(id)
    const settleTurn = record.status === 'running' || this.bridge.hasOpenTurn(id)
    // A cancelled wake has no open turn, but must not trigger queued prompts on return to idle.
    if (settleTurn || record.status === 'starting') record.stopReason = 'cancelled'
    if (settleTurn) await this.bridge.settleTurn(id, { kind: 'cancelled' })
    if (record.status === 'running' || record.status === 'starting') {
      record.status = 'idle'
    }
    await this.stopRuntime(id)
    if (this.records.get(id) !== record) return
    this.bump(record, { touchTime: false, immediate: true, catalog: true })
    await this.persist(id)
  }

  private async restart(id: string): Promise<void> {
    const record = this.recordOf(id)
    if (record.status === 'running') throw new AcpError('session', 'cancel the running turn before restarting')
    if (this.getSlot(id)?.runtime !== undefined) {
      throw new AcpError('session', 'this ACP session is already connected')
    }
    const process = await this.ensureLiveRuntime(record)
    if (this.getSlot(id)?.runtime !== process || record.released) return
    record.status = 'idle'
    this.bump(record, { touchTime: false, immediate: true })
    this.scheduleIdleTimer(record)
    await this.persist(id)
  }

  private handleLivePermissionCancelled(record: ConversationRecord, requestId: string): void {
    const id = record.id
    const slot = this.getSlot(id)
    const list = slot?.permissions
    const index = list?.findIndex(candidate => candidate.requestId === requestId) ?? -1
    if (list === undefined || slot === undefined || index < 0) return
    this.removePendingPermissionAt(record, slot, list, index)
    if (this.getSlot(id)?.autonomousTurn?.origin === 'acp') {
      this.scheduleAutonomousQuietSettle(record)
    }
  }

  private handleLiveElicitationCancelled(record: ConversationRecord, requestId: string): void {
    const id = record.id
    const slot = this.getSlot(id)
    const list = slot?.questions
    const index = list?.findIndex(candidate => candidate.view.requestId === requestId) ?? -1
    const entry = index >= 0 ? list?.[index] : undefined
    if (list === undefined || slot === undefined || entry === undefined) return
    this.settlePendingQuestionAt(record, slot, list, index, entry, { kind: 'cancelled' }, true)
  }

  private async rename(id: string, title: string): Promise<void> {
    const record = this.recordOf(id)
    const trimmed = title.trim().slice(0, TITLE_LIMIT)
    if (trimmed === '') throw new AcpError('configuration', 'conversation title must not be empty')
    record.title = trimmed
    record.titlePinned = true
    this.titleSeq.set(id, (this.titleSeq.get(id) ?? 0) + 1)
    this.writingTitles.add(id)
    try {
      await this.bridge.writeTitle(id, record.cwd, trimmed)
    } finally {
      this.writingTitles.delete(id)
    }
    this.bump(record, { touchTime: true, immediate: true })
    await this.persist(id)
  }

  /** Hand ownership of an interactive ACP session back to DSH in place with zero copy. */
  private async release(id: string, confirmedDeleteId: string | null, force: boolean, confirmedQueue?: string): Promise<void> {
    const record = this.records.get(id)
    if (record === undefined) throw new AcpError('session', 'conversation not found')
    if (record.released) return
    const slot = this.slot(id)
    if (slot.releasePhase !== undefined) throw new AcpError('session', 'this session is already being handed back to DSH')
    const checkBlockers = (): void => {
      if (this.followUps.busy(id)) throw new AcpQueueChangedError('The queue is changing. Wait for it to finish and try again.')
      if (force) {
        if (confirmedQueue !== this.followUps.summary(id)?.revision) {
          throw new AcpQueueChangedError('The queue changed. Review the handoff and confirm again.')
        }
        return
      }
      const blockers = this.releaseBlockersOf(record)
      if (blockers.length > 0) {
        throw new AcpError(
          'session',
          `cannot hand this ACP session back to DSH while ${blockers.join(', ')}; finish or cancel the active work and resolve approvals first, or force the handoff`,
        )
      }
    }
    slot.releasePhase = 'preflight'
    try {
      checkBlockers()
      await this.bridge.preflightRelease()
      // Probe the actual binding before a forced takeover can interrupt a running turn.
      // ACP may receive new work or acquire a different remote ID while this write waits.
      if (!await this.persist(id)) throw new AcpHandoffStorageError()
      this.assertSessionsEnabled()
      checkBlockers()
      if (confirmedDeleteId !== remoteDeleteTarget(record)) {
        throw new AcpError('session', 'The remote session changed. Review the handoff and confirm again.')
      }
      slot.releasePhase = 'handoff'
      this.clearIdleTimer(id)
      const live = slot.runtime
      const canReuseLive = !force && live !== undefined && !live.isClosed && !this.isTurnActive(record, live)
      if (!canReuseLive) {
        this.clearAutonomousTurn(id)
        this.clearOpenTools(id)
        this.clearPendingPermissions(id)
        this.clearPendingQuestions(id)
        slot.cancelling = false
        slot.startCancelled = true
        await this.stopRuntime(id)
        if (this.records.get(id) !== record) throw new AcpError('session', 'conversation not found')
        if (record.status === 'running' || record.status === 'starting') {
          record.status = 'idle'
          record.stopReason = 'cancelled'
        }
      }
      const target = remoteDeleteTarget(record)
      try {
        const pressureTokens = await this.bridge.releaseToDsh(id, async () => {
          // Only reserve once the old turn has settled. A native writer acquired
          // by resolveAgent can survive a reload of this plugin.
          if (!record.handoffPrepared) {
            record.handoffPrepared = true
            if (!await this.persist(id)) {
              delete record.handoffPrepared
              throw new AcpHandoffStorageError()
            }
          }
          this.assertSessionsEnabled()
        })
        const handoff = { pressureTokens: pressureTokens ?? slot.pendingHandoff?.pressureTokens }
        if (!await this.persist(id, handoff)) {
          // resolveAgent caches the last native turn and gives us no disposable handle.
          // Keep blocking the native loop and prevent ACP from writing past that turn.
          slot.pendingHandoff = handoff
          throw new AcpHandoffStorageError()
        }
        slot.pendingHandoff = undefined
      } catch (error) {
        if (record.handoffPrepared && slot.pendingHandoff === undefined) {
          if (this.bridge.hasNativeAgent(id)) slot.pendingHandoff = { pressureTokens: this.bridge.lastLoggedPressureTokens(id) }
          else delete record.handoffPrepared
        }
        record.lastError = error instanceof Error ? error.message : String(error)
        this.bump(record, { touchTime: true, immediate: true })
        if (canReuseLive && this.getSlot(id)?.runtime === live) {
          this.settleIdleOrHibernate(record)
        }
        await this.persist(id)
        throw error
      }
      if (force) {
        await this.followUps.discard(id).catch(() => this.ctx.logger.warn('acp-agents: could not remove released follow-ups'))
      }
      if (target !== null && target === confirmedDeleteId) {
        if (canReuseLive && live !== undefined && !live.isClosed) {
          await this.deleteRemoteBestEffort(record, target, live)
        } else {
          const task = this.deleteRemoteBestEffort(record, target)
            .finally(() => { this.pendingRemoteDeletes.delete(task) })
          this.pendingRemoteDeletes.add(task)
        }
      }
      if (canReuseLive) await this.stopRuntime(id)
      this.catalogRevision += 1
      this.emit({ kind: 'conversation', id, immediate: true })
    } finally {
      if (slot.releasePhase === 'handoff') slot.startCancelled = false
      slot.releasePhase = undefined
      this.pruneSlotIfIdle(id)
    }
  }

  private handleExit(record: ConversationRecord, process: AcpSessionProcess, error: AcpError): void {
    if (record.released || this.getSlot(record.id)?.runtime !== process) return
    this.clearIdleTimer(record.id)
    this.clearAutonomousTurn(record.id)
    this.clearOpenTools(record.id)
    void this.stopRuntime(record.id)
    record.status = 'error'
    record.lastError = error.message
    this.clearPendingPermissions(record.id)
    this.clearPendingQuestions(record.id)
    void this.bridge.settleTurn(record.id, { kind: 'error', message: error.message })
    this.bump(record, { touchTime: true, immediate: true })
    void this.persist(record.id)
  }

  private openAcpAutonomousTurn(
    record: ConversationRecord,
    meta: { readonly source: string; readonly trigger?: string; readonly summary: string },
  ): void {
    const currentSlot = this.getSlot(record.id)
    if (currentSlot?.autonomousTurn !== undefined || record.status === 'running' || record.status === 'starting') return
    this.startAutonomousRecord(record, 'acp', meta)
  }

  private maybeOpenAcpAutonomousFromPayload(
    record: ConversationRecord,
    process: AcpSessionProcess,
    data: Record<string, unknown> | undefined,
  ): void {
    if (
      process.isRunning
      || this.getSlot(record.id)?.autonomousTurn !== undefined
      || record.status === 'running'
      || record.status === 'starting'
    ) {
      return
    }
    const source = typeof data?.source === 'string' && data.source.trim() !== '' ? data.source.trim() : 'acp:autonomous'
    const trigger = typeof data?.trigger === 'string' && data.trigger.trim() !== '' ? data.trigger.trim() : undefined
    const summary = typeof data?.summary === 'string' ? data.summary.trim() : ''
    this.openAcpAutonomousTurn(record, { source, ...trigger === undefined ? {} : { trigger }, summary })
    this.scheduleAutonomousQuietSettle(record)
  }

  private maybeSettleAcpAutonomousFromPayload(
    record: ConversationRecord,
    data: Record<string, unknown> | undefined,
  ): void {
    if (this.getSlot(record.id)?.autonomousTurn?.origin !== 'acp') return
    const stopReason = typeof data?.stopReason === 'string' ? data.stopReason : undefined
    const error = typeof data?.error === 'string' ? data.error : undefined
    const errorCode = typeof data?.errorCode === 'string' ? data.errorCode : undefined
    this.settleAcpAutonomousTurn(record, {
      stopReason,
      ...error === undefined ? {} : { error },
      ...errorCode === undefined ? {} : { errorCode },
    })
  }

  private settleAcpAutonomousTurn(
    record: ConversationRecord,
    outcome: AcpAutonomousTurnOutcome | 'quiet',
  ): void {
    const id = record.id
    const active = this.getSlot(id)?.autonomousTurn
    if (active === undefined || active.origin !== 'acp' || this.records.get(id) !== record) return
    void this.settleAutonomousTurn(record, outcome)
  }

  private scheduleAutonomousQuietSettle(record: ConversationRecord): void {
    const id = record.id
    const slot = this.getSlot(id)
    const active = slot?.autonomousTurn
    if (active === undefined || active.origin !== 'acp' || this.disposal !== undefined || record.status !== 'running') {
      return
    }
    if (active.quietTimer !== undefined) {
      clearTimeout(active.quietTimer)
      active.quietTimer = undefined
    }
    if (this.hasPendingPermission(id) || this.hasPendingQuestion(id)) return
    if ((slot?.openTools?.size ?? 0) > 0) return
    const delayMs = slot?.cancelling === true ? Math.min(this.autonomousQuietMs, 250) : this.autonomousQuietMs
    active.quietTimer = setTimeout(() => {
      active.quietTimer = undefined
      if (this.disposal !== undefined || this.records.get(id) !== record) return
      this.settleAcpAutonomousTurn(record, 'quiet')
    }, delayMs)
    active.quietTimer.unref?.()
  }

  private isAutonomousContentUpdate(update: Record<string, unknown>): boolean {
    const decoded = decodeSessionContentUpdate(update)
    return decoded !== undefined && decoded.kind !== 'user_text' && decoded.kind !== 'usage'
  }

  private handleLiveNotification(
    record: ConversationRecord,
    process: AcpSessionProcess,
    method: string,
    params: unknown,
  ): void {
    const data = isRecord(params) ? params : undefined
    if (method === 'session/autonomous_start' || method === 'session/wake') {
      this.maybeOpenAcpAutonomousFromPayload(record, process, data)
    } else if (method === 'session/autonomous_end') {
      this.maybeSettleAcpAutonomousFromPayload(record, data)
    }
    this.emitExtension(record.profileId, {
      kind: 'notification',
      conversationId: record.id,
      profileId: record.profileId,
      cwd: record.cwd,
      ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
      method,
      params,
    })
  }

  private acceptLiveInteraction(
    record: ConversationRecord,
    process: AcpSessionProcess,
    enqueue: () => void,
  ): boolean {
    if (process.isRunning) {
      enqueue()
      return true
    }
    const slot = this.getSlot(record.id)
    const existingAuto = slot?.autonomousTurn
    if (existingAuto?.origin === 'acp') {
      if (existingAuto.quietTimer !== undefined) {
        clearTimeout(existingAuto.quietTimer)
        existingAuto.quietTimer = undefined
      }
      enqueue()
      this.scheduleAutonomousQuietSettle(record)
      return true
    }
    if (
      record.status === 'idle'
      && slot?.start === undefined
      && slot?.waking !== true
      && existingAuto === undefined
    ) {
      this.openAcpAutonomousTurn(record, { source: 'acp:autonomous', summary: '' })
      enqueue()
      this.scheduleAutonomousQuietSettle(record)
      return true
    }
    return false
  }

  private handleLivePermission(
    record: ConversationRecord,
    process: AcpSessionProcess,
    profile: ProfileConfig,
    request: AcpPermissionRequest,
  ): boolean {
    return this.acceptLiveInteraction(record, process, () => {
      this.addPermission(record, process, request, this.sessionPermissionOf(profile))
    })
  }

  private handleLiveElicitation(
    record: ConversationRecord,
    process: AcpSessionProcess,
    request: AcpElicitationRequest,
  ): boolean {
    return this.acceptLiveInteraction(record, process, () => {
      this.addQuestion(record, request)
    })
  }

  private emitSessionUpdateExtension(
    record: ConversationRecord,
    sessionUpdate: string,
    update: Record<string, unknown>,
    unhandled: boolean,
    meta?: Record<string, unknown>,
  ): void {
    this.emitExtension(record.profileId, {
      kind: 'session_update',
      conversationId: record.id,
      profileId: record.profileId,
      cwd: record.cwd,
      ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
      unhandled,
      sessionUpdate,
      update,
      ...meta === undefined ? {} : { meta },
    })
  }

  private handleLiveUpdate(
    record: ConversationRecord,
    process: AcpSessionProcess,
    update: Record<string, unknown>,
    topMeta?: Record<string, unknown>,
  ): void {
    const kind = update.sessionUpdate
    if (typeof kind !== 'string') return
    const extMeta = isRecord(update._meta) ? update._meta : topMeta

    if (kind === 'autonomous_turn_start' || kind === 'wake_turn_start') {
      this.maybeOpenAcpAutonomousFromPayload(record, process, update)
      this.emitSessionUpdateExtension(record, kind, update, true, extMeta)
      return
    }

    if (kind === 'autonomous_turn_end' || kind === 'wake_turn_end') {
      this.maybeSettleAcpAutonomousFromPayload(record, update)
      this.emitSessionUpdateExtension(record, kind, update, true, extMeta)
      return
    }

    if (
      !process.isRunning
      && this.getSlot(record.id)?.autonomousTurn === undefined
      && record.status !== 'running'
      && record.status !== 'starting'
      && this.isAutonomousContentUpdate(update)
    ) {
      const trigger = typeof extMeta?.trigger === 'string' && extMeta.trigger.trim() !== ''
        ? extMeta.trigger.trim()
        : undefined
      const summary = typeof extMeta?.summary === 'string' ? extMeta.summary.trim() : ''
      this.openAcpAutonomousTurn(record, {
        source: 'acp:autonomous',
        ...trigger === undefined ? {} : { trigger },
        summary,
      })
    }

    const handled = this.applyUpdate(record, update)
    if (this.getSlot(record.id)?.autonomousTurn?.origin === 'acp') {
      this.scheduleAutonomousQuietSettle(record)
    }

    if (!handled || extMeta !== undefined) {
      this.emitSessionUpdateExtension(record, kind, update, !handled, extMeta)
    }
  }

  private applySyncedTitle(record: ConversationRecord, nextTitle: string): boolean {
    if (record.title === nextTitle) return false
    record.title = nextTitle
    this.writingTitles.add(record.id)
    void this.bridge.writeTitle(record.id, record.cwd, nextTitle).finally(() => {
      this.writingTitles.delete(record.id)
    })
    return true
  }

  private applyUpdate(record: ConversationRecord, update: Record<string, unknown>): boolean {
    const kind = update.sessionUpdate
    if (typeof kind !== 'string') return false
    const decoded = decodeSessionContentUpdate(update)
    if (decoded !== undefined && decoded.kind !== 'user_text') {
      switch (decoded.kind) {
        case 'message':
          this.bridge.pushMessageDelta(record.id, decoded.text, decoded.messageId)
          return true
        case 'thought':
          this.bridge.pushThoughtDelta(record.id, decoded.text)
          return true
        case 'tool': {
          if (decoded.status === 'completed' || decoded.status === 'failed') {
            const slot = this.getSlot(record.id)
            if (slot?.openTools !== undefined) {
              slot.openTools.delete(decoded.toolCallId)
              if (slot.openTools.size === 0) {
                slot.openTools = undefined
                this.pruneSlotIfIdle(record.id)
              }
            }
          } else {
            const slot = this.slot(record.id)
            slot.openTools ??= new Set()
            slot.openTools.add(decoded.toolCallId)
          }
          this.bridge.upsertTool(record.id, decoded.toolCallId, decoded.fields, decoded.status)
          return true
        }
        case 'plan':
          record.plan = { entries: decoded.entries, updatedAt: Date.now() }
          this.bridge.writeTodos(record.id, decoded.entries)
          this.bump(record, { touchTime: false, immediate: true, catalog: false })
          return true
        case 'usage':
          record.usage = decoded.usage
          if (decoded.usage.used !== undefined && (this.isTurnActive(record) || this.getSlot(record.id) !== undefined)) {
            this.slot(record.id).turnContextUsed = decoded.usage.used
          }
          if (decoded.usage.size !== undefined) {
            this.bridge.recordContext(record.id, {
              model: this.activeModelOf(record),
              contextWindow: decoded.usage.size,
            })
          }
          this.bump(record, { touchTime: false, immediate: true, catalog: false })
          return true
      }
    }
    switch (kind) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
      case 'tool_call':
      case 'tool_call_update':
      case 'usage_update':
        return true
      case 'config_option_update': {
        const options = parseConfigOptions(update.configOptions)
        if (options.length > 0) {
          record.configOptions = cloneConfigOptions(options)
          this.syncBridgeModelAndContext(record)
          this.bump(record, { touchTime: false, immediate: true, catalog: false })
          void this.persist(record.id)
        }
        return true
      }
      case 'current_mode_update': {
        const mode = typeof update.currentModeId === 'string' ? update.currentModeId : undefined
        if (mode === undefined) return true
        record.configOptions = record.configOptions.map(option =>
          option.id === 'mode' || option.category === 'mode' ? { ...option, currentValue: mode } : option)
        this.bump(record, { touchTime: false, immediate: true, catalog: false })
        void this.persist(record.id)
        return true
      }
      case 'session_info_update': {
        let mutated = false
        const nextUpdatedAt = parseIsoTimestampMs(update.updatedAt)
        if (nextUpdatedAt !== undefined && record.updatedAt !== nextUpdatedAt) {
          record.updatedAt = nextUpdatedAt
          mutated = true
        }
        if (!record.titlePinned) {
          if (typeof update.title === 'string' && update.title.trim() !== '') {
            this.titleSeq.set(record.id, (this.titleSeq.get(record.id) ?? 0) + 1)
            if (this.applySyncedTitle(record, truncateSafe(update.title.trim(), TITLE_LIMIT))) {
              mutated = true
            }
          } else if (update.title === null) {
            const seq = (this.titleSeq.get(record.id) ?? 0) + 1
            this.titleSeq.set(record.id, seq)
            const syncFirst = this.bridge.peekFirstUserPromptText(record.id)
            if (syncFirst !== undefined) {
              const fallback = firstLine(syncFirst) || (record.acpSessionId ?? record.profileLabel).slice(0, TITLE_LIMIT)
              if (this.applySyncedTitle(record, fallback)) mutated = true
            } else {
              void this.bridge.firstUserPromptText(record.id, record.cwd).then(firstText => {
                if (this.records.get(record.id) !== record || record.titlePinned || this.titleSeq.get(record.id) !== seq) {
                  return
                }
                const fallback = (firstText ? firstLine(firstText) : '') || (record.acpSessionId ?? record.profileLabel).slice(0, TITLE_LIMIT)
                if (!this.applySyncedTitle(record, fallback)) return
                this.bump(record, { touchTime: false, immediate: true, catalog: true })
                void this.persist(record.id)
              }).catch(() => {})
            }
          }
        }
        if (mutated) {
          this.bump(record, { touchTime: false, immediate: true, catalog: true })
          void this.persist(record.id)
        }
        return true
      }
      default:
        return false
    }
  }

  private activeModelOf(record: ConversationRecord, process?: AcpSessionProcess): string {
    const profile = this.knownProfile(record.profileId)
    const option = findOption(record.configOptions, profile?.modelConfigId, 'model', ['model'])
    if (typeof option?.currentValue === 'string' && option.currentValue.trim() !== '') {
      return option.currentValue.trim()
    }
    const live = process ?? this.getSlot(record.id)?.runtime
    if (live?.legacyModelId !== undefined && live.legacyModelId.trim() !== '') {
      return live.legacyModelId.trim()
    }
    if (profile?.model !== undefined && profile.model.trim() !== '') {
      return profile.model.trim()
    }
    return record.profileId
  }

  private syncBridgeModelAndContext(record: ConversationRecord, process?: AcpSessionProcess): void {
    const model = this.activeModelOf(record, process)
    this.bridge.setTurnModel(record.id, model)
    if (record.usage?.size !== undefined) {
      this.bridge.recordContext(record.id, { model, contextWindow: record.usage.size })
    }
  }

  private bump(
    record: ConversationRecord,
    options: { readonly touchTime: boolean; readonly immediate: boolean; readonly catalog?: boolean },
  ): void {
    record.revision += 1
    if (options.touchTime) record.updatedAt = Date.now()
    if (options.catalog !== false) this.catalogRevision += 1
    this.checkpoint(record)
    this.emit({ kind: 'conversation', id: record.id, immediate: options.immediate })
  }

  private checkpoint(record: ConversationRecord): void {
    const { id } = record
    if (this.disposal || !this.table || this.checkpoints.has(id)) return
    const timer = setTimeout(() => { void this.persist(id) }, 1_000)
    timer.unref?.()
    this.checkpoints.set(id, timer)
  }

  private clearCheckpoint(id: string): void {
    clearTimeout(this.checkpoints.get(id))
    this.checkpoints.delete(id)
  }

  private persist(id: string, handoff?: PendingHandoff): Promise<boolean> {
    this.clearCheckpoint(id)
    if (this.disposal !== undefined) return Promise.resolve(false)
    const table = this.table
    if (table === undefined) return Promise.resolve(false)
    const record = this.records.get(id)
    if (record === undefined) return Promise.resolve(false)
    const previous = this.writes.get(id) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(async () => {
      if (this.records.get(id) !== record) return false
      // KvTable retains its argument. Never lend it the mutable record used for routing.
      if (handoff === undefined) {
        await table.put(id, { ...record })
        return true
      }
      const release = {
        released: true, status: 'released', handoffPrepared: undefined, lastError: undefined, plan: undefined,
        ...handoff.pressureTokens === undefined ? {} : { releasedPressureTokens: handoff.pressureTokens },
        ...remoteDeleteTarget(record) === null ? {} : { canDeleteSession: false },
        updatedAt: Date.now(),
      } as const
      await table.put(id, { ...record, ...release, revision: record.revision + 1 })
      // Publish only the committed fields inside this write slot. A concurrent title
      // change keeps its own revision and its queued write must include the new owner.
      Object.assign(record, release)
      record.revision += 1
      return true
    }).catch(error => {
      this.ctx.logger.warn(`acp-agents: interactive session binding write failed: ${error instanceof Error ? error.message : String(error)}`)
      return false
    })
    this.writes.set(id, next)
    return next
  }
}
