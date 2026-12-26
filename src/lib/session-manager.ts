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
  AcpSessionsService,
} from './companion.js'
import type { AcpAgentsConfig, ProfileConfig, SessionPermissionPolicy } from './config.js'
import { resolveTimeoutMs } from './deadline.js'
import { encodeFormElicitationAnswers, type DshLoggedAnswer, type ParsedFormElicitation } from './elicitation.js'
import { NativeSessionBridge, type NativeTurnEndReason } from './native-session-bridge.js'
import { releaseBlockers, type AcpReleaseBlocker } from './release-policy.js'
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

export type SessionChange =
  | { readonly kind: 'state'; readonly immediate: boolean }
  | { readonly kind: 'conversation'; readonly id: string; readonly immediate: boolean }
  | { readonly kind: 'deleted'; readonly id: string; readonly immediate: boolean }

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

interface SessionRuntimeSlot {
  runtime?: AcpSessionProcess
  start?: RuntimeStart
  stop?: Promise<void>
  waking: boolean
  cancelling: boolean
  startCancelled: boolean
  releasing: boolean
  configuring: boolean
  autonomousTurn?: ActiveAutonomousTurn
  promptSettlement?: Promise<void>
  steerQueue?: Promise<void>
  idleTimer?: ReturnType<typeof setTimeout>
  openTools?: Set<string>
  permissions?: AcpPendingPermission[]
  questions?: PendingQuestionRecord[]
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
  private readonly preferences = new Map<string, ProfilePreference>()
  private readonly preferenceWrites = new Map<string, Promise<void>>()
  private readonly mutatedPreferences = new Set<string>()
  private readonly slots = new Map<string, SessionRuntimeSlot>()
  private readonly pendingRemoteDeletes = new Set<Promise<void>>()
  private readonly writingTitles = new Set<string>()
  private readonly titleSeq = new Map<string, number>()
  private readonly children = new Map<string, ManagedChild>()
  private readonly writes = new Map<string, Promise<void>>()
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
        releasing: false,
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
      && !entry.releasing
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

  private enqueueBackgroundRemoteDelete(
    snapshotRecord: Pick<ConversationRecord, 'profileId' | 'cwd' | 'acpSessionId' | 'canDeleteSession'>,
  ): void {
    const task = this.deleteRemoteBestEffort(snapshotRecord)
      .then(() => undefined, () => undefined)
      .finally(() => { this.pendingRemoteDeletes.delete(task) })
    this.pendingRemoteDeletes.add(task)
  }

  /** Whether `sessionId` is currently running or starting a turn. */
  isRunning(sessionId: string): boolean {
    const record = this.records.get(sessionId)
    if (record === undefined || record.released) return false
    return record.status === 'running' || record.status === 'starting' || this.getSlot(sessionId)?.autonomousTurn !== undefined
  }

  /** Stop an ACP-owned session cleanly (disconnect only; does not delete remote session). */
  async stopForArchive(id: string): Promise<void> {
    if (!this.isAcpOwned(id)) return
    await this.disconnect(id)
  }

  /** Handle DSH archiving an ACP-owned session: disconnect and optionally delete remote session. */
  async handleArchived(id: string): Promise<void> {
    if (!this.isAcpOwned(id)) return
    const record = this.records.get(id)
    if (record === undefined) return
    const live = this.getSlot(id)?.runtime
    const shouldDeleteRemote = this.deleteRemoteOnReleaseOrArchiveEnabled()
      && record.acpSessionId !== undefined
      && record.canDeleteSession === true
    let deletedRemote = false
    if (shouldDeleteRemote && live !== undefined && !live.isClosed && !this.isTurnActive(record, live)) {
      deletedRemote = await this.deleteRemoteBestEffort(record, live)
      await this.disconnect(id)
    } else {
      await this.disconnect(id)
      if (shouldDeleteRemote) {
        deletedRemote = await this.deleteRemoteBestEffort(record)
      }
    }
    if (deletedRemote && this.records.get(id) === record) {
      record.acpSessionId = undefined
      record.canLoadSession = false
      record.canDeleteSession = false
      this.bump(record, { touchTime: false, immediate: true, catalog: true })
      await this.persist(id)
    }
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

  /** Subscribe to state/conversation/delete mutations for SSE push. */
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
        const view = this.conversation(id)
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
      const interrupted: string[] = []
      const preExisting = [...this.records.keys()]
      let loadedAny = false
      for (const [id, stored] of this.table.entries()) {
        if (this.records.has(id) || stored.id !== id) continue
        const record = structuredClone(stored)
        loadedAny = true
        if (!record.released && (record.status === 'running' || record.status === 'starting')) {
          record.status = 'error'
          record.lastError = 'DSH closed while this turn was running'
          record.stopReason = 'interrupted'
          record.revision += 1
          interrupted.push(id)
        }
        this.records.set(id, record)
        this.catalogRevision = Math.max(this.catalogRevision, record.revision)
      }
      if (loadedAny || interrupted.length > 0) {
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
      }
      const toPersist = new Set([...interrupted, ...preExisting])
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
      collapsedNewButton: this.runtimeSettings ? this.runtimeSettings.collapsedNewButtonEnabled() : true,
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
    }
  }

  /** One conversation binding with config, usage, plan, and pending permissions. */
  conversation(id: string): AcpConversationView | undefined {
    const record = this.records.get(id)
    if (record === undefined) return undefined
    const slot = this.getSlot(id)
    const pendingPermissionRequests = slot?.permissions ?? []
    const pendingQuestionRecords = slot?.questions ?? []
    return {
      ...this.summaryOf(record),
      createdAt: record.createdAt,
      ...record.stopReason === undefined ? {} : { stopReason: record.stopReason },
      ...record.lastError === undefined ? {} : { lastError: record.lastError },
      configOptions: record.configOptions,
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
    this.assertSessionsEnabled()
    if (
      'id' in request
      && request.action !== 'stop_process'
      && request.action !== 'unstage'
      && request.action !== 'stage_config'
      && request.action !== 'delete'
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
        )
      case 'attach_external':
        return this.attachExternalSession(request)
      case 'stage': return this.stage(request.profileId, request.cwd)
      case 'stop_process': await this.stopChild(request.id); return undefined
      case 'unstage': await this.unstage(request.id); return undefined
      case 'stage_config': await this.setStagedConfig(request.id, request.optionId, request.value); return undefined
      case 'prompt': await this.prompt(request.id, request.text); return undefined
      case 'steer': await this.steer(request.id, request.text); return undefined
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
      case 'restart': await this.restart(request.id, request.fresh === true); return undefined
      case 'rename': await this.rename(request.id, request.title); return undefined
      case 'release': await this.release(request.id, request.force === true); return undefined
      case 'delete': await this.delete(request.id); return undefined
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
    const runtime = slot?.runtime
    const canLoadSession = runtime?.canLoadSession ?? record.canLoadSession
    const canDeleteSession = runtime?.canDeleteSession ?? record.canDeleteSession
    const canSteer = runtime?.canSteer ?? record.canSteer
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
      status: record.status,
      live: runtime !== undefined,
      hasSession: record.acpSessionId !== undefined,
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

  private idleTimeoutMsOf(profileId: string): number {
    const profile = this.runtimeSettings?.managedProfile(profileId)?.profile ?? this.profiles.get(profileId)
    if (this.runtimeSettings !== undefined) {
      return profile !== undefined
        ? this.runtimeSettings.idleTimeoutMsOf(profile)
        : this.runtimeSettings.sessionIdleTimeoutMs()
    }
    return profile?.idleTimeoutMs ?? this.config.sessionIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  }

  private sessionPermissionOf(profile: ProfileConfig): SessionPermissionPolicy {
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

  private deleteRemoteOnReleaseOrArchiveEnabled(): boolean {
    return this.runtimeSettings !== undefined
      ? this.runtimeSettings.deleteRemoteOnReleaseOrArchiveEnabled()
      : (this.config.deleteRemoteOnReleaseOrArchive !== false)
  }

  private async deleteRemoteBestEffort(
    record: Pick<ConversationRecord, 'profileId' | 'cwd' | 'acpSessionId' | 'canDeleteSession'>,
    liveProcess?: AcpSessionProcess,
  ): Promise<boolean> {
    const targetSessionId = record.acpSessionId
    if (targetSessionId === undefined || record.canDeleteSession !== true) return false
    if (liveProcess !== undefined && !liveProcess.isClosed) {
      if (!liveProcess.canDeleteSession) return false
      try {
        await liveProcess.deleteSession(targetSessionId)
        return true
      } catch (error) {
        this.ctx.logger?.warn?.(
          `acp-agents[${record.profileId}]: failed to delete remote ACP session ${targetSessionId}: ${error instanceof Error ? error.message : String(error)}`,
        )
        return false
      }
    }
    const profile = this.activeProfile(record.profileId)
      ?? this.runtimeSettings?.managedProfile(record.profileId)?.profile
      ?? this.profiles.get(record.profileId)
    if (profile === undefined) return false
    try {
      const outcome = await AcpSessionProcess.deleteExternalSession(
        {
          command: profile.command,
          args: profile.args,
          env: profile.env,
          cwd: record.cwd,
          disposeEofGraceMs: this.config.disposeEofGraceMs,
          disposeGraceMs: this.config.disposeGraceMs,
          ...profile.teardownMode === undefined ? {} : { teardownMode: profile.teardownMode },
          spawn: spec => this.spawn(spec),
          onDiagnostic: message => {
            this.ctx.logger.warn(`acp-agents[${profile.id}]: ${message}`)
          },
        },
        targetSessionId,
        AbortSignal.timeout(30_000),
      )
      return outcome === 'deleted'
    } catch (error) {
      this.ctx.logger?.warn?.(
        `acp-agents[${record.profileId}]: failed to delete remote ACP session ${targetSessionId}: ${error instanceof Error ? error.message : String(error)}`,
      )
      return false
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
      {
        command: profile.command,
        args: profile.args,
        env: profile.env,
        cwd,
        disposeEofGraceMs: this.config.disposeEofGraceMs,
        disposeGraceMs: this.config.disposeGraceMs,
        ...profile.teardownMode === undefined ? {} : { teardownMode: profile.teardownMode },
        spawn: spec => this.spawn(spec),
        onDiagnostic: message => {
          this.ctx.logger.warn(`acp-agents[${profile.id}]: ${message}`)
        },
      },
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
    if (input.workspaceId !== undefined) {
      const registry = this.ctx.get('workspaceRegistry')
      const workspace = registry?.get(input.workspaceId as Parameters<NonNullable<typeof registry>['get']>[0])
      let workspacePath: string | undefined
      if (registry && workspace) {
        try {
          workspacePath = registry.environments.mainDirectory(workspace.defaultEnvironmentId)
        } catch {
          workspacePath = undefined
        }
      }
      if (workspacePath !== input.cwd) {
        throw new AcpError('configuration', 'the selected workspace no longer matches this directory')
      }
    }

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
        acpSessionId: process.sessionId,
        canLoadSession: process.canLoadSession,
        canDeleteSession: process.canDeleteSession,
        canSteer: process.canSteer,
        configOptions: cloneConfigOptions(process.configOptions),
        ...titlePinned ? { titlePinned: true } : {},
      }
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
    const profile = this.activeProfile(profileId)
      ?? this.runtimeSettings?.managedProfile(profileId)?.profile
      ?? this.profiles.get(profileId)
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
    if (this.getSlot(id)?.releasing === true || this.records.get(id)?.released) {
      throw new AcpOwnershipError()
    }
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
      if (record === undefined || started === undefined || this.getSlot(record.id)?.runtime !== started) {
        return undefined
      }
      return { record, process: started }
    }
    const launch: AcpSessionLaunch = {
      command: profile.command,
      args: profile.args,
      env: profile.env,
      cwd,
      disposeEofGraceMs: this.config.disposeEofGraceMs,
      disposeGraceMs: this.config.disposeGraceMs,
      ...profile.teardownMode === undefined ? {} : { teardownMode: profile.teardownMode },
      spawn: spec => this.spawnTracked(spec, childId, profile, cwd, getRecord()?.id),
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
      onDiagnostic: message => {
        this.ctx.logger.warn(`acp-agents[${profile.id}]: ${message}`)
      },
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
  ): Promise<string> {
    const profile = this.profileOf(profileId)
    if (!isAbsolute(cwd)) throw new AcpError('configuration', 'the working directory must be absolute')
    if (workspaceId !== undefined) {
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
    const firstPrompt = initialPrompt.trim()
    if (firstPrompt === '') throw new AcpError('prompt', 'the prompt is empty')

    let claimedStaged: StagedRuntime | undefined
    if (stagedId !== undefined) {
      const candidate = this.staged
      if (
        candidate === undefined
        || candidate.id !== stagedId
        || candidate.profileId !== profile.id
        || candidate.cwd !== cwd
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

    const now = Date.now()
    const trimmedTitle = title?.trim().slice(0, TITLE_LIMIT) ?? ''
    const initialTitle = trimmedTitle !== '' ? trimmedTitle : firstLine(firstPrompt)
    const id = newSessionId()
    const record: ConversationRecord = {
      id,
      profileId: profile.id,
      profileLabel: profile.label,
      title: initialTitle,
      cwd,
      ...workspaceId === undefined ? {} : { workspaceId },
      createdAt: now,
      updatedAt: now,
      revision: 1,
      status: 'starting',
      configOptions: [],
      ...trimmedTitle === '' ? {} : { titlePinned: true },
    }

    // Create the native DSH Session BEFORE returning so the browser can navigate
    // into `main.conversation` immediately with zero race against `api-session/added`.
    const initialModel = claimedStaged?.status === 'ready' && claimedStaged.process !== undefined
      ? this.activeModelOf(
          { ...record, configOptions: cloneConfigOptions(claimedStaged.process.configOptions) },
          claimedStaged.process,
        )
      : this.activeModelOf(record)
    await this.bridge.createSession({
      sessionId: id,
      cwd,
      ...workspaceId === undefined ? {} : { workspaceId },
      title: initialTitle,
      prompt: firstPrompt,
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
        record.acpSessionId = process.sessionId
        record.canLoadSession = process.canLoadSession
        record.canDeleteSession = process.canDeleteSession
        record.canSteer = process.canSteer
        if (process.configOptions.length > 0) {
          record.configOptions = cloneConfigOptions(process.configOptions)
        }
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
        void this.persist(record.id)
        void this.launchPromotedReady(record, process, firstPrompt)
      } else {
        this.slot(record.id).start = { controller: claimedStaged.controller, ready: claimedStaged.ready }
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
        void this.persist(record.id)
        void this.launchPromotedStarting(record, claimedStaged.ready, firstPrompt)
      }
      return record.id
    }

    this.records.set(record.id, record)
    this.catalogRevision += 1
    this.emit({ kind: 'state', immediate: true })
    void this.persist(record.id)
    void this.launchInitialRuntime(record, profile, firstPrompt)
    return record.id
  }

  private async launchPromotedReady(
    record: ConversationRecord,
    process: AcpSessionProcess,
    firstPrompt: string,
  ): Promise<void> {
    const id = record.id
    try {
      if (this.disposal !== undefined || this.records.get(id) !== record || this.getSlot(id)?.runtime !== process) {
        return
      }
      await this.beginPromptTurn(record, process, firstPrompt, { openNativeTurn: false })
    } catch (error) {
      await this.failStartup(record, error)
    }
  }

  private async launchPromotedStarting(
    record: ConversationRecord,
    ready: Promise<AcpSessionProcess>,
    firstPrompt: string,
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
      record.acpSessionId = process.sessionId
      record.canLoadSession = process.canLoadSession
      record.canDeleteSession = process.canDeleteSession
      record.canSteer = process.canSteer
      record.configOptions = cloneConfigOptions(process.configOptions)
      await this.beginPromptTurn(record, process, firstPrompt, { openNativeTurn: false })
    } catch (error) {
      await this.failStartup(record, error)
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
  ): Promise<void> {
    const id = record.id
    const slot = this.slot(id)
    slot.waking = true
    try {
      const process = await this.startRuntime(record, profile, { resumeSessionId: undefined })
      if (this.disposal !== undefined || this.records.get(id) !== record || this.getSlot(id)?.runtime !== process) {
        return
      }
      await this.beginPromptTurn(record, process, firstPrompt, { openNativeTurn: false })
    } catch (error) {
      await this.failStartup(record, error)
    } finally {
      slot.startCancelled = false
      slot.cancelling = false
      slot.waking = false
      this.pruneSlotIfIdle(id)
    }
  }

  private async failStartup(record: ConversationRecord, error: unknown): Promise<void> {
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
      record.stopReason = 'cancelled'
      record.status = 'idle'
      await this.bridge.settleTurn(id, { kind: 'cancelled' })
    } else {
      record.status = 'error'
      record.lastError = error instanceof Error ? error.message : String(error)
      await this.bridge.settleTurn(id, { kind: 'error', message: record.lastError })
    }
    this.bump(record, { touchTime: true, immediate: true })
    await this.persist(id)
  }

  private startRuntime(
    record: ConversationRecord,
    profile: ProfileConfig,
    options: { readonly resumeSessionId?: string },
  ): Promise<AcpSessionProcess> {
    this.assertStarting(record)
    const id = record.id
    const controller = new AbortController()
    const { signal } = controller
    const { resumeSessionId } = options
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
          launchOverrides: resumeSessionId === undefined
            ? this.launchPreferenceArgs(profile.id)
            : { resumeSessionId, restoreConfigOptions: cloneConfigOptions(record.configOptions) },
          onExitObserved: error => { startupFailure = error },
        })
        signal.addEventListener('abort', abort, { once: true })
        signal.throwIfAborted()
        if (startupFailure !== undefined) throw startupFailure
        this.assertStarting(record)
        slot.runtime = process
        record.acpSessionId = process.sessionId
        record.canLoadSession = process.canLoadSession
        record.canDeleteSession = process.canDeleteSession
        record.canSteer = process.canSteer
        if (process.configOptions.length > 0 || resumeSessionId === undefined) {
          record.configOptions = cloneConfigOptions(process.configOptions)
        }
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
    if (record.acpSessionId !== undefined && record.canLoadSession === false) {
      throw new AcpError('session', 'this ACP agent does not support session/load; start a new conversation to continue')
    }
    const profile = this.profileOf(record.profileId)
    const resumeId = record.acpSessionId
    const slot = this.slot(id)
    slot.waking = true
    this.clearIdleTimer(id)
    record.status = 'starting'
    record.lastError = undefined
    record.stopReason = undefined
    this.bump(record, { touchTime: false, immediate: true })
    try {
      return await this.startRuntime(record, profile, { resumeSessionId: resumeId })
    } catch (error) {
      const userCancelled = slot.startCancelled
      slot.startCancelled = false
      slot.cancelling = false
      if (error instanceof AcpResumeUnsupportedError) {
        record.canLoadSession = false
      }
      if (this.disposal === undefined && this.records.get(id) === record && record.status === 'starting') {
        if (userCancelled) {
          record.status = 'idle'
        } else {
          record.status = 'error'
          record.lastError = error instanceof Error ? error.message : String(error)
        }
        this.bump(record, { touchTime: false, immediate: true })
        await this.persist(id)
      }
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
    this.assertOpen()
    const record = this.recordOf(id)
    const validatedMeta = this.validateWakeMeta(meta)
    const trimmed = typeof prompt === 'string' ? prompt.trim() : ''
    if (trimmed === '') throw new AcpError('prompt', 'the prompt is empty')
    const currentSlot = this.getSlot(id)
    if (
      record.status === 'running'
      || record.status === 'starting'
      || currentSlot?.start !== undefined
      || currentSlot?.waking === true
      || currentSlot?.autonomousTurn !== undefined
      || currentSlot?.runtime?.isRunning === true
    ) {
      throw new AcpError('session', 'cannot trigger wake prompt while this conversation is running or starting')
    }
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

  /** Open a companion-driven autonomous wake turn and return its `turnId`. */
  beginAutonomousTurn(id: string, meta: AcpAutonomousTurnOptions): string {
    this.assertOpen()
    const record = this.recordOf(id)
    const validatedMeta = this.validateWakeMeta(meta)
    const currentSlot = this.getSlot(id)
    if (
      record.status === 'running'
      || record.status === 'starting'
      || currentSlot?.start !== undefined
      || currentSlot?.waking === true
      || currentSlot?.autonomousTurn !== undefined
      || currentSlot?.runtime?.isRunning === true
    ) {
      throw new AcpError('session', 'cannot begin an autonomous turn while this conversation is running or starting')
    }
    this.clearIdleTimer(id)
    const turnId = newId()
    this.clearOpenTools(id)
    record.status = 'running'
    record.lastError = undefined
    record.stopReason = undefined
    const slot = this.slot(id)
    slot.cancelling = false
    slot.autonomousTurn = {
      turnId,
      origin: 'companion',
      ...typeof meta.onCancel === 'function' ? { onCancel: meta.onCancel } : {},
    }
    void this.bridge.openTurn({
      sessionId: id,
      cwd: record.cwd,
      profileId: record.profileId,
      model: this.activeModelOf(record),
      wake: validatedMeta,
    })
    this.bump(record, { touchTime: true, immediate: true })
    void this.persist(id)
    return turnId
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

  private async settleAutonomousTurn(record: ConversationRecord, outcome: AcpAutonomousTurnOutcome | 'quiet'): Promise<void> {
    const id = record.id
    this.clearAutonomousTurn(id)
    this.clearOpenTools(id)
    const slot = this.getSlot(id)
    const cancelled = slot?.cancelling === true
    if (slot !== undefined) {
      slot.cancelling = false
      this.pruneSlotIfIdle(id)
    }
    this.clearPendingPermissions(id)
    this.clearPendingQuestions(id)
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
    this.settleIdleOrHibernate(record)
    await this.persist(id)
  }

  private async prompt(id: string, text: string): Promise<void> {
    const record = this.recordOf(id)
    this.profileOf(record.profileId)
    if (this.isTurnActive(record)) {
      throw new AcpError('prompt', 'this conversation is already running')
    }
    const trimmed = text.trim()
    if (trimmed === '') throw new AcpError('prompt', 'the prompt is empty')

    const process = await this.ensureLiveRuntime(record)
    this.assertAcpOwner(id)
    if (this.disposal !== undefined || this.records.get(id) !== record || this.getSlot(id)?.runtime !== process) {
      throw new AcpError('session', 'the ACP session disconnected before sending the prompt')
    }
    if (this.isTurnActive(record, process)) {
      throw new AcpError('prompt', 'this conversation is already running')
    }
    await this.beginPromptTurn(record, process, trimmed, { openNativeTurn: true })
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

  private steer(id: string, text: string): Promise<void> {
    return this.serializeSteer(id, async () => {
      this.assertOpen()
      const record = this.recordOf(id)
      const trimmed = text.trim()
      if (trimmed === '') throw new AcpError('prompt', 'the prompt is empty')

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
          await this.prompt(id, trimmed)
          return
        }
        throw new AcpError('session', 'no active turn to steer')
      }

      if (process === undefined || !process.isRunning) {
        const settlement = this.getSlot(id)?.promptSettlement
        if (settlement !== undefined) await settlement
        const refreshed = this.getSlot(id)
        if (
          this.disposal === undefined
          && this.records.get(id) === record
          && !this.isTurnActive(record, refreshed?.runtime)
          && record.status === 'idle'
          && refreshed?.cancelling !== true
          && !this.hasPendingPermission(id)
          && !this.hasPendingQuestion(id)
        ) {
          await this.prompt(id, trimmed)
          return
        }
        throw new AcpError('session', 'no active ACP prompt to steer')
      }

      const result = await process.steer(trimmed)
      if (this.disposal !== undefined || this.records.get(id) !== record || this.getSlot(id)?.runtime !== process) {
        throw new AcpError('session', 'the ACP session disconnected while steering')
      }

      if (result.outcome === 'injected') {
        this.bridge.appendSteer(id, trimmed)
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
        const refreshed = this.getSlot(id)
        if (
          this.disposal === undefined
          && this.records.get(id) === record
          && refreshed?.runtime === process
          && !this.isTurnActive(record, process)
          && record.status === 'idle'
          && refreshed.cancelling !== true
          && !this.hasPendingPermission(id)
          && !this.hasPendingQuestion(id)
        ) {
          await this.prompt(id, trimmed)
          return
        }
        const detail = result.reason !== undefined ? ` (${result.reason})` : ''
        throw new AcpError('session', `ACP agent cannot accept steering right now${detail}`)
      }

      if (result.outcome === 'startedNewTurn') {
        if (process.isRunning) {
          this.bridge.appendSteer(id, trimmed)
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
    options: { readonly openNativeTurn: boolean; readonly wake?: AcpWakeMeta },
  ): Promise<void> {
    const id = record.id
    const profile = this.activeProfile(record.profileId)
      ?? this.runtimeSettings?.managedProfile(record.profileId)?.profile
      ?? this.profiles.get(record.profileId)
    const timeoutMs = resolveTimeoutMs(this.config.sessionTimeoutMs, profile?.timeoutMs)
    this.clearIdleTimer(id)
    this.clearOpenTools(id)
    record.status = 'running'
    record.lastError = undefined
    record.stopReason = undefined
    const slot = this.slot(id)
    slot.cancelling = false
    if (options.openNativeTurn) {
      await this.bridge.openTurn({
        sessionId: id,
        cwd: record.cwd,
        profileId: record.profileId,
        model: this.activeModelOf(record, process),
        prompt: trimmed,
        ...options.wake === undefined ? {} : { wake: options.wake },
      })
    } else {
      this.syncBridgeModelAndContext(record, process)
    }
    this.bump(record, { touchTime: true, immediate: true })
    await this.persist(id)
    if (this.disposal !== undefined || this.getSlot(id)?.runtime !== process) {
      if (this.records.get(id) === record && record.status === 'running' && this.getSlot(id)?.runtime === undefined) {
        record.status = 'idle'
        await this.bridge.settleTurn(id, { kind: 'interrupted' })
        this.bump(record, { touchTime: false, immediate: true })
        await this.persist(id)
      }
      throw new AcpError('session', 'the ACP session disconnected before sending the prompt')
    }

    const settlement = process.promptRaw(trimmed, timeoutMs).then(async result => {
      const current = this.getSlot(id)
      if (current?.runtime !== process) return
      const stopReason = isRecord(result) && typeof result.stopReason === 'string' ? result.stopReason : undefined
      const turnUsage = isRecord(result) ? readTokenUsage(result.usage) : undefined
      const cancelled = current.cancelling
      current.cancelling = false
      process.cancelPermissions()
      process.cancelElicitations()
      this.clearPendingPermissions(id)
      this.clearPendingQuestions(id)
      this.clearOpenTools(id)
      record.stopReason = cancelled ? 'cancelled' : stopReason
      record.status = 'idle'
      await this.bridge.settleTurn(id, turnEndReasonForStopReason(stopReason, cancelled), false, turnUsage)
      this.bump(record, { touchTime: true, immediate: true })
      this.settleIdleOrHibernate(record)
      await this.persist(id)
    }).catch(async error => {
      const current = this.getSlot(id)
      if (current?.runtime !== process) return
      current.cancelling = false
      process.cancelPermissions()
      process.cancelElicitations()
      this.clearPendingPermissions(id)
      this.clearPendingQuestions(id)
      this.clearOpenTools(id)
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
        this.clearAutonomousTurn(id)
        this.clearOpenTools(id)
        slot.cancelling = false
        this.clearIdleTimer(id)
        this.clearPendingPermissions(id)
        this.clearPendingQuestions(id)
        record.stopReason = 'cancelled'
        record.status = 'idle'
        await this.bridge.settleTurn(id, { kind: 'cancelled' })
        this.bump(record, { touchTime: true, immediate: true })
        if (force) void this.stopRuntime(id, { forceKill: true })
        else this.settleIdleOrHibernate(record)
        void this.persist(id)
        return
      }
      if (force || slot.cancelling) {
        this.clearAutonomousTurn(id)
        this.clearOpenTools(id)
        slot.cancelling = false
        this.clearIdleTimer(id)
        this.clearPendingPermissions(id)
        this.clearPendingQuestions(id)
        record.stopReason = 'cancelled'
        record.status = 'idle'
        await this.bridge.settleTurn(id, { kind: 'cancelled' })
        this.bump(record, { touchTime: true, immediate: true })
        void this.stopRuntime(id, { forceKill: true })
        void this.persist(id)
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
      slot.cancelling = false
      this.clearOpenTools(id)
      this.clearIdleTimer(id)
      this.clearPendingPermissions(id)
      this.clearPendingQuestions(id)
      record.stopReason = 'cancelled'
      record.status = 'idle'
      await this.bridge.settleTurn(id, { kind: 'cancelled' })
      this.bump(record, { touchTime: true, immediate: true })
      void this.stopRuntime(id, { forceKill: true })
      void this.persist(id)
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
    policy: SessionPermissionPolicy,
  ): void {
    if (policy !== 'ask') {
      const optionId = policy === 'allow'
        ? findPermissionOption(request.options, 'allow_once', 'allow_always')
        : findPermissionOption(request.options, 'reject_once', 'reject_always')
      process.resolvePermission(request.requestId, optionId)
      return
    }
    const item: AcpPendingPermission = {
      requestId: request.requestId,
      title: request.title,
      at: Date.now(),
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
      list.splice(index, 1)
      if (list.length === 0) {
        slot.permissions = undefined
        this.pruneSlotIfIdle(id)
      }
      this.bump(record, { touchTime: true, immediate: true })
      throw new AcpError('session', 'the ACP permission request is no longer pending')
    }
    list.splice(index, 1)
    if (list.length === 0) {
      slot.permissions = undefined
      this.pruneSlotIfIdle(id)
    }
    this.bump(record, { touchTime: true, immediate: true })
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
      list.splice(index, 1)
      if (list.length === 0) {
        slot.questions = undefined
        this.pruneSlotIfIdle(id)
      }
      this.bridge.settleQuestionElicitation(
        id,
        requestId,
        settlement.kind === 'accepted'
          ? { kind: 'accepted', questions: entry.parsed.dshQuestions, answers: settlement.answers }
          : { kind: settlement.kind, questions: entry.parsed.dshQuestions },
      )
      this.bump(record, { touchTime: true, immediate: true })
      if (settlement.kind !== 'cancelled' && this.getSlot(id)?.autonomousTurn?.origin === 'acp') {
        this.scheduleAutonomousQuietSettle(record)
      }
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
    if (record.status === 'running' || this.bridge.hasOpenTurn(id)) {
      record.stopReason = 'cancelled'
      await this.bridge.settleTurn(id, { kind: 'cancelled' })
    }
    if (record.status === 'running' || record.status === 'starting') {
      record.status = 'idle'
    }
    await this.stopRuntime(id)
    if (this.records.get(id) !== record) return
    this.bump(record, { touchTime: false, immediate: true, catalog: true })
    await this.persist(id)
  }

  private async restart(id: string, fresh: boolean): Promise<void> {
    const record = this.recordOf(id)
    if (record.status === 'running') throw new AcpError('session', 'cancel the running turn before restarting')
    const existingSlot = this.getSlot(id)
    if (record.status === 'starting' || existingSlot?.start !== undefined || existingSlot?.waking === true) {
      throw new AcpError('session', 'this ACP session is already starting')
    }
    if (!fresh) {
      if (existingSlot?.runtime !== undefined) {
        throw new AcpError('session', 'this ACP session is already connected')
      }
      await this.ensureLiveRuntime(record)
      if (this.records.get(id) !== record) return
      record.status = 'idle'
      this.bump(record, { touchTime: false, immediate: true })
      this.scheduleIdleTimer(record)
      await this.persist(id)
      return
    }
    const profile = this.profileOf(record.profileId)
    const slot = this.slot(id)
    slot.waking = true
    this.clearIdleTimer(id)
    record.status = 'starting'
    record.acpSessionId = undefined
    record.canSteer = undefined
    record.stopReason = undefined
    record.lastError = undefined
    this.clearPendingPermissions(id)
    this.clearPendingQuestions(id)
    this.bump(record, { touchTime: false, immediate: true })
    const stopping = this.stopRuntime(id)
    try {
      await this.persist(id)
      await stopping
      await this.startRuntime(record, profile, { resumeSessionId: undefined })
      if (this.records.get(id) !== record) return
      record.status = 'idle'
      this.bump(record, { touchTime: true, immediate: true })
      this.scheduleIdleTimer(record)
      await this.persist(id)
    } catch (error) {
      const userCancelled = slot.startCancelled
      slot.startCancelled = false
      slot.cancelling = false
      if (this.disposal === undefined && this.records.get(id) === record && record.status === 'starting') {
        if (userCancelled) {
          record.status = 'idle'
        } else {
          record.status = 'error'
          record.lastError = error instanceof Error ? error.message : String(error)
        }
        this.bump(record, { touchTime: true, immediate: true })
        await this.persist(id)
      }
      throw error
    } finally {
      slot.startCancelled = false
      slot.cancelling = false
      slot.waking = false
      this.pruneSlotIfIdle(id)
    }
  }

  private handleLivePermissionCancelled(record: ConversationRecord, requestId: string): void {
    const id = record.id
    const slot = this.getSlot(id)
    const list = slot?.permissions
    const index = list?.findIndex(candidate => candidate.requestId === requestId) ?? -1
    if (list === undefined || slot === undefined || index < 0) return
    list.splice(index, 1)
    if (list.length === 0) {
      slot.permissions = undefined
      this.pruneSlotIfIdle(id)
    }
    this.bump(record, { touchTime: true, immediate: true })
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
    list.splice(index, 1)
    if (list.length === 0) {
      slot.questions = undefined
      this.pruneSlotIfIdle(id)
    }
    this.bridge.settleQuestionElicitation(id, requestId, {
      kind: 'cancelled',
      questions: entry.parsed.dshQuestions,
    })
    this.bump(record, { touchTime: true, immediate: true })
    if (this.getSlot(id)?.autonomousTurn?.origin === 'acp') {
      this.scheduleAutonomousQuietSettle(record)
    }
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
  private async release(id: string, force = false): Promise<void> {
    const record = this.records.get(id)
    if (record === undefined) throw new AcpError('session', 'conversation not found')
    if (record.released) return
    const slot = this.slot(id)
    if (slot.releasing) throw new AcpError('session', 'this session is already being handed back to DSH')
    if (!force) {
      const blockers = this.releaseBlockersOf(record)
      if (blockers.length > 0) {
        this.pruneSlotIfIdle(id)
        throw new AcpError(
          'session',
          `cannot hand this ACP session back to DSH while ${blockers.join(', ')}; finish or cancel the active work and resolve approvals first, or force the handoff`,
        )
      }
    }
    slot.releasing = true
    try {
      await this.bridge.preflightRelease()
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
        if (this.records.get(id) !== record) return
        if (record.status === 'running' || record.status === 'starting') record.status = 'idle'
      }
      try {
        await this.bridge.releaseToDsh(id)
      } catch (error) {
        record.lastError = error instanceof Error ? error.message : String(error)
        this.bump(record, { touchTime: true, immediate: true })
        if (canReuseLive && this.getSlot(id)?.runtime === live) {
          this.settleIdleOrHibernate(record)
        }
        await this.persist(id)
        throw error
      }
      if (this.records.get(id) !== record) return
      record.released = true
      record.status = 'released'
      record.lastError = undefined
      record.plan = undefined
      if (this.deleteRemoteOnReleaseOrArchiveEnabled() && record.acpSessionId !== undefined && record.canDeleteSession === true) {
        if (canReuseLive && live !== undefined && !live.isClosed) {
          const deleted = await this.deleteRemoteBestEffort(record, live)
          if (deleted && this.records.get(id) === record) {
            record.canDeleteSession = false
          }
        } else {
          const snapshot = { ...record }
          record.canDeleteSession = false
          this.enqueueBackgroundRemoteDelete(snapshot)
        }
      }
      if (canReuseLive) {
        await this.stopRuntime(id)
      }
      this.bump(record, { touchTime: true, immediate: true, catalog: true })
      await this.persist(id)
    } finally {
      slot.releasing = false
      slot.startCancelled = false
      this.pruneSlotIfIdle(id)
    }
  }

  private async delete(id: string): Promise<void> {
    this.clearIdleTimer(id)
    this.clearCheckpoint(id)
    this.clearAutonomousTurn(id)
    this.clearOpenTools(id)
    this.clearPendingPermissions(id)
    this.clearPendingQuestions(id)
    this.titleSeq.delete(id)
    const record = this.records.get(id)
    const live = this.getSlot(id)?.runtime
    const existed = this.records.delete(id)
    if (existed) {
      this.catalogRevision += 1
      this.emit({ kind: 'deleted', id, immediate: true })
    }
    if (record?.acpSessionId !== undefined && record.canDeleteSession === true) {
      if (live !== undefined && !live.isClosed) {
        await this.deleteRemoteBestEffort(record, live)
        await this.stopRuntime(id)
      } else {
        await this.stopRuntime(id)
        this.enqueueBackgroundRemoteDelete({ ...record })
      }
    } else {
      await this.stopRuntime(id)
    }
    await this.bridge.forget(id)
    await this.writes.get(id)?.catch(() => {})
    this.writes.delete(id)
    try {
      await this.table?.delete(id)
    } catch (error) {
      this.ctx.logger.warn(`acp-agents: could not delete interactive session binding: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private handleExit(record: ConversationRecord, process: AcpSessionProcess, error: AcpError): void {
    if (this.getSlot(record.id)?.runtime !== process) return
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
    const id = record.id
    const currentSlot = this.getSlot(id)
    if (currentSlot?.autonomousTurn !== undefined || record.status === 'running' || record.status === 'starting') return
    this.clearIdleTimer(id)
    this.clearOpenTools(id)
    const turnId = newId()
    record.status = 'running'
    record.lastError = undefined
    record.stopReason = undefined
    const slot = this.slot(id)
    slot.cancelling = false
    slot.autonomousTurn = { turnId, origin: 'acp' }
    void this.bridge.openTurn({
      sessionId: id,
      cwd: record.cwd,
      profileId: record.profileId,
      model: this.activeModelOf(record),
      wake: meta,
    })
    this.bump(record, { touchTime: true, immediate: true })
    void this.persist(id)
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
    if (method === 'session/autonomous_start' || method === 'session/wake') {
      if (
        !process.isRunning
        && this.getSlot(record.id)?.autonomousTurn === undefined
        && record.status !== 'running'
        && record.status !== 'starting'
      ) {
        const data = isRecord(params) ? params : undefined
        const source = typeof data?.source === 'string' && data.source.trim() !== '' ? data.source.trim() : 'acp:autonomous'
        const trigger = typeof data?.trigger === 'string' && data.trigger.trim() !== '' ? data.trigger.trim() : undefined
        const summary = typeof data?.summary === 'string' ? data.summary.trim() : ''
        this.openAcpAutonomousTurn(record, { source, ...trigger === undefined ? {} : { trigger }, summary })
        this.scheduleAutonomousQuietSettle(record)
      }
    } else if (method === 'session/autonomous_end') {
      if (this.getSlot(record.id)?.autonomousTurn?.origin === 'acp') {
        const data = isRecord(params) ? params : undefined
        const stopReason = typeof data?.stopReason === 'string' ? data.stopReason : undefined
        const error = typeof data?.error === 'string' ? data.error : undefined
        const errorCode = typeof data?.errorCode === 'string' ? data.errorCode : undefined
        this.settleAcpAutonomousTurn(record, {
          stopReason,
          ...error === undefined ? {} : { error },
          ...errorCode === undefined ? {} : { errorCode },
        })
      }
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

  private handleLivePermission(
    record: ConversationRecord,
    process: AcpSessionProcess,
    profile: ProfileConfig,
    request: AcpPermissionRequest,
  ): boolean {
    if (process.isRunning) {
      this.addPermission(record, process, request, this.sessionPermissionOf(profile))
      return true
    }
    const slot = this.getSlot(record.id)
    const existingAuto = slot?.autonomousTurn
    if (existingAuto?.origin === 'acp') {
      if (existingAuto.quietTimer !== undefined) {
        clearTimeout(existingAuto.quietTimer)
        existingAuto.quietTimer = undefined
      }
      this.addPermission(record, process, request, this.sessionPermissionOf(profile))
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
      this.addPermission(record, process, request, this.sessionPermissionOf(profile))
      this.scheduleAutonomousQuietSettle(record)
      return true
    }
    return false
  }

  private handleLiveElicitation(
    record: ConversationRecord,
    process: AcpSessionProcess,
    request: AcpElicitationRequest,
  ): boolean {
    if (process.isRunning) {
      this.addQuestion(record, request)
      return true
    }
    const slot = this.getSlot(record.id)
    const existingAuto = slot?.autonomousTurn
    if (existingAuto?.origin === 'acp') {
      if (existingAuto.quietTimer !== undefined) {
        clearTimeout(existingAuto.quietTimer)
        existingAuto.quietTimer = undefined
      }
      this.addQuestion(record, request)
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
      this.addQuestion(record, request)
      this.scheduleAutonomousQuietSettle(record)
      return true
    }
    return false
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
      if (
        !process.isRunning
        && this.getSlot(record.id)?.autonomousTurn === undefined
        && record.status !== 'running'
        && record.status !== 'starting'
      ) {
        const source = typeof update.source === 'string' && update.source.trim() !== '' ? update.source.trim() : 'acp:autonomous'
        const trigger = typeof update.trigger === 'string' && update.trigger.trim() !== '' ? update.trigger.trim() : undefined
        const summary = typeof update.summary === 'string' ? update.summary.trim() : ''
        this.openAcpAutonomousTurn(record, { source, ...trigger === undefined ? {} : { trigger }, summary })
        this.scheduleAutonomousQuietSettle(record)
      }
      this.emitExtension(record.profileId, {
        kind: 'session_update',
        conversationId: record.id,
        profileId: record.profileId,
        cwd: record.cwd,
        ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
        unhandled: true,
        sessionUpdate: kind,
        update,
        ...extMeta === undefined ? {} : { meta: extMeta },
      })
      return
    }

    if (kind === 'autonomous_turn_end' || kind === 'wake_turn_end') {
      if (this.getSlot(record.id)?.autonomousTurn?.origin === 'acp') {
        const stopReason = typeof update.stopReason === 'string' ? update.stopReason : undefined
        const error = typeof update.error === 'string' ? update.error : undefined
        const errorCode = typeof update.errorCode === 'string' ? update.errorCode : undefined
        this.settleAcpAutonomousTurn(record, {
          stopReason,
          ...error === undefined ? {} : { error },
          ...errorCode === undefined ? {} : { errorCode },
        })
      }
      this.emitExtension(record.profileId, {
        kind: 'session_update',
        conversationId: record.id,
        profileId: record.profileId,
        cwd: record.cwd,
        ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
        unhandled: true,
        sessionUpdate: kind,
        update,
        ...extMeta === undefined ? {} : { meta: extMeta },
      })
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

    if (!handled) {
      this.emitExtension(record.profileId, {
        kind: 'session_update',
        conversationId: record.id,
        profileId: record.profileId,
        cwd: record.cwd,
        ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
        unhandled: true,
        sessionUpdate: kind,
        update,
        ...extMeta === undefined ? {} : { meta: extMeta },
      })
    } else if (extMeta !== undefined) {
      this.emitExtension(record.profileId, {
        kind: 'session_update',
        conversationId: record.id,
        profileId: record.profileId,
        cwd: record.cwd,
        ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
        unhandled: false,
        sessionUpdate: kind,
        update,
        meta: extMeta,
      })
    }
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
            const nextTitle = truncateSafe(update.title.trim(), TITLE_LIMIT)
            if (record.title !== nextTitle) {
              record.title = nextTitle
              this.writingTitles.add(record.id)
              void this.bridge.writeTitle(record.id, record.cwd, nextTitle).finally(() => {
                this.writingTitles.delete(record.id)
              })
              mutated = true
            }
          } else if (update.title === null) {
            const seq = (this.titleSeq.get(record.id) ?? 0) + 1
            this.titleSeq.set(record.id, seq)
            const syncFirst = this.bridge.peekFirstUserPromptText(record.id)
            if (syncFirst !== undefined) {
              const fallback = firstLine(syncFirst) || (record.acpSessionId ?? record.profileLabel).slice(0, TITLE_LIMIT)
              if (record.title !== fallback) {
                record.title = fallback
                this.writingTitles.add(record.id)
                void this.bridge.writeTitle(record.id, record.cwd, fallback).finally(() => {
                  this.writingTitles.delete(record.id)
                })
                mutated = true
              }
            } else {
              void this.bridge.firstUserPromptText(record.id, record.cwd).then(firstText => {
                if (this.records.get(record.id) !== record || record.titlePinned || this.titleSeq.get(record.id) !== seq) {
                  return
                }
                const fallback = (firstText ? firstLine(firstText) : '') || (record.acpSessionId ?? record.profileLabel).slice(0, TITLE_LIMIT)
                if (record.title === fallback) return
                record.title = fallback
                this.writingTitles.add(record.id)
                void this.bridge.writeTitle(record.id, record.cwd, fallback).finally(() => {
                  this.writingTitles.delete(record.id)
                })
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
    const profile = this.activeProfile(record.profileId)
      ?? this.runtimeSettings?.managedProfile(record.profileId)?.profile
      ?? this.profiles.get(record.profileId)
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

  private persist(id: string): Promise<void> {
    this.clearCheckpoint(id)
    if (this.disposal !== undefined) return Promise.resolve()
    const table = this.table
    if (table === undefined) return Promise.resolve()
    const record = this.records.get(id)
    if (record === undefined) return Promise.resolve()
    const previous = this.writes.get(id) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(async () => {
      if (this.records.get(id) !== record) return
      await table.put(id, record)
    }).catch(error => {
      this.ctx.logger.warn(`acp-agents: interactive session binding write failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    this.writes.set(id, next)
    return next
  }
}
