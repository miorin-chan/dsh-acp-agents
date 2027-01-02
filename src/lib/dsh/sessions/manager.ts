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
  AcpModelConflictError,
  AcpPromptQueue,
  AcpQueueChangedError,
  AcpQueueStorageError,
  AcpResumeUnsupportedError,
  AcpSessionProcess,
  DSH_ACP_CLIENT_INFO,
  buildAcpPromptBlocks,
  encodeFormElicitationAnswers,
  findPermissionOption,
  isRecord,
  modelChoice,
  modelConflict,
  modelOptions,
  observeCatalog,
  optionValues,
  readTokenUsage,
  releaseBlockers,
  remoteDeleteTarget,
  resolveEffectiveMcpServers,
  resolveTimeoutMs,
  truncateSafe,
  validateConfigOptionValue,
  type AcpAgentsConfig,
  type AcpElicitationRequest,
  type AcpPermissionRequest,
  type AcpReleaseBlocker,
  type AcpSessionCallbacks,
  type AcpSessionLaunch,
  type NewSessionLaunch,
  type ParsedFormElicitation,
  type PermissionPolicy,
  type ProfileConfig,
  type ResumeSessionLaunch,
} from '../../acp-client.js'
import type {
  AcpSessionChangeEvent,
  AcpSessionsService,
} from '../../companion.js'
import { readWorkspaceAdditionalDirectories } from '../context.js'
import {
  buildDshLoggedAnswers,
  toDshLoggedQuestions,
  type DshLoggedAnswer,
  type DshLoggedQuestion,
} from '../elicitation-log.js'
import { NativeSessionBridge } from '../bridge/index.js'
import {
  softAttachStorageDomainTracked,
  type StorageDomainAttachment,
  type StorageDomainSoftAttachContext,
} from '../../knobs-host.js'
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
  type AcpProcessView,
  type AcpPromptAttachment,
  type AcpQuestionAnswerItem,
  type AcpStagedSessionView,
  type AcpStateView,
  type AcpWakeMeta,
} from '../../session-protocol.js'
import {
  conversationDomain,
  type ActionRequest,
  type ConversationRecord,
  type HeroPreferenceRecord,
  type ObservedCatalogRecord,
  type ProfilePreference,
} from './schema.js'

type ConfigChange = Extract<ActionRequest, {
  action: 'config' | 'stage_config' | 'config_model' | 'stage_config_model' | 'config_confirm' | 'stage_config_confirm'
}>
type ConfigTarget = Pick<ConversationRecord, 'id' | 'profileId' | 'configOptions' | 'modelConfigConflict'>

import {
  DEFAULT_AUTONOMOUS_QUIET_MS,
  DEFAULT_EXPLICIT_AUTONOMOUS_IDLE_MS,
  isAutonomousContentUpdate,
  parseAutonomousOutcome,
  parseAutonomousWakeMeta,
  parseIsoTimestampMs,
  turnEndReasonForStopReason,
  type ActiveAutonomousTurn,
  type AutonomousOutcome,
} from './autonomous-turn.js'
import { attachExternalSessionImpl } from './external-attach.js'
import {
  applyOfflineProfileConfigValue,
  applyOfflineProfileModelValue,
  cloneConfigOptions,
  cloneObservedCatalog,
  launchPreferenceArgsOf,
  persistLastExecutorPreference,
  persistObservedProfileOptions,
  persistProfileCatalog,
  persistProfilePreference,
  recordObservedProfileOptions,
  rememberProfileSelection,
  setLastExecutorPreference,
  setProfilePreference,
  type PreferencesState,
} from './preferences.js'
import {
  clearStagedIdleTimer,
  disposeStaged,
  scheduleStagedIdleTimer,
  type StagedHost,
  type StagedRuntime,
  type StagedSink,
} from './staged-client.js'
import { decodeSessionContentUpdate } from './autonomous-turn.js'

const TITLE_LIMIT = 80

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


export interface AcpSessionManagerOptions {
  /** Quiet period that settles an unframed autonomous turn (default 1.2 s). */
  readonly autonomousQuietMs?: number
  /**
   * Idle fallback that settles an explicitly framed autonomous turn (`session/wake`,
   * `session/autonomous_start`) whose end notification never arrives (default 60 s).
   */
  readonly explicitAutonomousQuietMs?: number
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


function readWorkingDirectory(ctx: Pick<Context, 'get'>): string | undefined {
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
  readonly dshQuestions: readonly DshLoggedQuestion[]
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

type SlotLifecycle =
  | { readonly kind: 'hibernated' }
  | {
      readonly kind: 'starting'
      start?: RuntimeStart
      stop?: Promise<void>
      waking: boolean
      cancelling: boolean
      startCancelled: boolean
    }
  | {
      readonly kind: 'active'
      readonly runtime: AcpSessionProcess
      start?: RuntimeStart
      stop?: Promise<void>
      waking: boolean
      cancelling: boolean
      startCancelled: boolean
      idleTimer?: ReturnType<typeof setTimeout>
    }
  | {
      readonly kind: 'stopping'
      readonly stop: Promise<void>
      start?: RuntimeStart
      startCancelled: boolean
    }

interface SessionRuntimeSlot {
  lifecycle: SlotLifecycle
  releasePhase?: 'preflight' | 'handoff'
  pendingHandoff?: PendingHandoff
  configuring: boolean
  submitting?: boolean
  autonomousTurn?: ActiveAutonomousTurn
  promptSettlement?: Promise<void>
  steerQueue?: Promise<void>
  openTools?: Set<string>
  permissions?: AcpPendingPermission[]
  questions?: PendingQuestionRecord[]
  turnContextUsed?: number
}


export class AcpSessionManager {
  private readonly bridge: NativeSessionBridge
  private readonly records = new Map<string, ConversationRecord>()
  private readonly followUps = new AcpPromptQueue(id => {
    const record = this.records.get(id)
    if (record && !record.released) this.bump(record, { touchTime: false, immediate: true, catalog: true })
  })
  private readonly preferences = new Map<string, ProfilePreference>()
  private readonly applying = new WeakSet<ConfigTarget>()
  private readonly catalogs = new Map<string, ObservedCatalogRecord>()
  private readonly observedOptions = new Map<string, ConversationRecord['configOptions']>()
  private readonly mutatedObservedOptions = new Set<string>()
  private lastExecutor: HeroPreferenceRecord | undefined
  private mutatedLastExecutor = false
  private readonly profileWrites = new Map<string, Promise<void>>()
  private readonly mutatedPreferences = new Set<string>()
  private readonly slots = new Map<string, SessionRuntimeSlot>()
  private readonly archiveStops = new Map<string, Promise<void>>()
  private readonly pendingRemoteDeletes = new Set<Promise<void>>()
  private readonly writingTitles = new Map<string, number>()
  private readonly titleWrites = new Map<string, Promise<void>>()
  private readonly titleSeq = new Map<string, number>()
  private readonly children = new Map<string, ManagedChild>()
  private readonly writes = new Map<string, Promise<boolean>>()
  private readonly checkpoints = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly subscribers = new Set<(change: SessionChange) => void>()
  private readonly profiles: ReadonlyMap<string, ProfileConfig>
  private readonly autonomousQuietMs: number
  private readonly explicitAutonomousQuietMs: number
  private knownProfiles: ReadonlyMap<string, ProfileConfig>
  private staged: StagedRuntime | undefined
  private domain: Domain<typeof conversationDomain> | undefined
  private table: KvTable<string, ConversationRecord> | undefined
  private preferencesTable: KvTable<string, ProfilePreference> | undefined
  private storage: StorageDomainAttachment | undefined
  private opening: Promise<void> | undefined
  private settingsUnsub: (() => void) | undefined
  private catalogRevision = 0
  private disposal: Promise<void> | undefined

  constructor(
    private readonly ctx: Pick<Context, 'emit' | 'get' | 'inject' | 'logger'>,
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
    this.explicitAutonomousQuietMs = options?.explicitAutonomousQuietMs !== undefined && options.explicitAutonomousQuietMs > 0
      ? options.explicitAutonomousQuietMs
      : DEFAULT_EXPLICIT_AUTONOMOUS_IDLE_MS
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
        lifecycle: { kind: 'hibernated' },
        configuring: false,
      }
      this.slots.set(id, entry)
    }
    return entry
  }

  private runtimeOf(id: string): AcpSessionProcess | undefined {
    const lc = this.getSlot(id)?.lifecycle
    return lc?.kind === 'active' ? lc.runtime : undefined
  }

  private startOf(slot: SessionRuntimeSlot | undefined): RuntimeStart | undefined {
    if (slot === undefined || slot.lifecycle.kind === 'hibernated') return undefined
    return slot.lifecycle.start
  }

  private isWaking(slot: SessionRuntimeSlot | undefined): boolean {
    return slot !== undefined
      && (slot.lifecycle.kind === 'starting' || slot.lifecycle.kind === 'active')
      && slot.lifecycle.waking
  }

  private isCancelling(slot: SessionRuntimeSlot | undefined): boolean {
    return slot !== undefined
      && (slot.lifecycle.kind === 'starting' || slot.lifecycle.kind === 'active')
      && slot.lifecycle.cancelling
  }

  private setCancelling(slot: SessionRuntimeSlot, value: boolean): void {
    if (slot.lifecycle.kind === 'starting' || slot.lifecycle.kind === 'active') {
      slot.lifecycle.cancelling = value
    }
  }

  private ensureMutableLifecycle(
    slot: SessionRuntimeSlot,
  ): Extract<SlotLifecycle, { kind: 'starting' | 'active' }> {
    switch (slot.lifecycle.kind) {
      case 'starting':
      case 'active':
        return slot.lifecycle
      case 'hibernated': {
        const next: Extract<SlotLifecycle, { kind: 'starting' }> = {
          kind: 'starting',
          waking: false,
          cancelling: false,
          startCancelled: false,
        }
        slot.lifecycle = next
        return next
      }
      case 'stopping': {
        const next: Extract<SlotLifecycle, { kind: 'starting' }> = {
          kind: 'starting',
          stop: slot.lifecycle.stop,
          ...slot.lifecycle.start === undefined ? {} : { start: slot.lifecycle.start },
          waking: false,
          cancelling: false,
          startCancelled: slot.lifecycle.startCancelled,
        }
        slot.lifecycle = next
        return next
      }
    }
  }

  private settleStartingIfIdle(slot: SessionRuntimeSlot): void {
    if (slot.lifecycle.kind !== 'starting') return
    if (!slot.lifecycle.waking && slot.lifecycle.start === undefined && !slot.lifecycle.cancelling && !slot.lifecycle.startCancelled) {
      slot.lifecycle = slot.lifecycle.stop === undefined
        ? { kind: 'hibernated' }
        : { kind: 'stopping', stop: slot.lifecycle.stop, startCancelled: false }
    }
  }

  private pruneSlotIfIdle(id: string): void {
    const entry = this.slots.get(id)
    if (entry === undefined) return
    let lifecycleIdle: boolean
    switch (entry.lifecycle.kind) {
      case 'hibernated':
        lifecycleIdle = true
        break
      case 'starting':
        lifecycleIdle = entry.lifecycle.start === undefined
          && entry.lifecycle.stop === undefined
          && !entry.lifecycle.waking
          && !entry.lifecycle.cancelling
          && !entry.lifecycle.startCancelled
        if (lifecycleIdle) entry.lifecycle = { kind: 'hibernated' }
        break
      case 'active':
      case 'stopping':
        lifecycleIdle = false
        break
    }
    if (
      lifecycleIdle
      && entry.releasePhase === undefined
      && entry.pendingHandoff === undefined
      && !entry.configuring
      && !entry.submitting
      && entry.autonomousTurn === undefined
      && entry.promptSettlement === undefined
      && entry.steerQueue === undefined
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
   * Permanently remove bindings, queued prompts, runtimes, and remote ACP sessions
   * for Sessions deleted by the Workspace registry.
   */
  async deleteSessions(sessionIds: readonly string[]): Promise<void> {
    const ids = [...new Set(sessionIds.filter(id => id.length > 0))]
    let changed = false
    for (const id of ids) {
      await this.archiveStops.get(id)
      const record = this.records.get(id)
      if (record === undefined) continue
      changed = true
      this.clearIdleTimer(id)
      this.clearAutonomousTurn(id)
      this.clearOpenTools(id)
      this.clearPendingPermissions(id)
      this.clearPendingQuestions(id)
      this.clearCheckpoint(id)
      this.titleSeq.delete(id)
      this.writingTitles.delete(id)
      this.titleWrites.delete(id)
      const slot = this.getSlot(id)
      const live = this.runtimeOf(id)
      if (this.startOf(slot) !== undefined && slot !== undefined && slot.lifecycle.kind !== 'hibernated') {
        slot.lifecycle.startCancelled = true
      }
      this.records.delete(id)
      const target = !record.released ? remoteDeleteTarget(record) : null
      let remoteDeletedOnLive = false
      if (target !== null && live !== undefined && !live.isClosed && live.sessionId === target) {
        await this.deleteRemoteBestEffort(record, target, live)
        remoteDeletedOnLive = true
      }
      await this.stopRuntime(id)
      await this.bridge.hibernate(id, false)
      this.pruneSlotIfIdle(id)
      await this.followUps.discard(id).catch(() => {
        this.ctx.logger.warn('acp-agents: could not remove follow-ups for deleted session')
      })
      const table = this.table
      if (table !== undefined) {
        const previous = this.writes.get(id) ?? Promise.resolve()
        const task = previous.catch(() => {}).then(async () => {
          await table.delete(id)
          return true
        }).catch(error => {
          this.ctx.logger.warn(`acp-agents: interactive session binding delete failed: ${error instanceof Error ? error.message : String(error)}`)
          return false
        })
        this.writes.set(id, task)
        await task
        if (this.writes.get(id) === task) this.writes.delete(id)
      }
      if (target !== null && !remoteDeletedOnLive) {
        const remoteTask = this.deleteRemoteBestEffort(record, target)
          .finally(() => { this.pendingRemoteDeletes.delete(remoteTask) })
        this.pendingRemoteDeletes.add(remoteTask)
      }
    }
    if (changed) {
      this.catalogRevision += 1
      this.emit({ kind: 'state', immediate: true })
    }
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
    }
  }

  /**
   * Attach `acp_session` softly. Resolves after persisted thin bindings load (marking interrupted
   * turns as errors) when `storageDomain` is available now, otherwise immediately: bindings then
   * live in memory until storage attaches.
   */
  open(): Promise<void> {
    this.opening ??= this.startStorage()
    return this.opening
  }

  private startStorage(): Promise<void> {
    if (this.disposal !== undefined) return Promise.resolve()
    const ctx = this.ctx as unknown as StorageDomainSoftAttachContext<DomainFacility>
    if (ctx.get?.('storageDomain') === undefined) {
      ;(this.ctx.logger as { debug?: (message: string) => void }).debug?.(
        'acp-agents: storageDomain is unavailable; interactive session bindings live in memory until it attaches',
      )
    }
    const { attachment, ready } = softAttachStorageDomainTracked<DomainFacility>(ctx, {
      label: 'acp-agents: interactive session binding storage',
      attach: facility => this.attachStorage(facility),
      onError: error => {
        this.ctx.logger.warn(`acp-agents: interactive session binding storage failed: ${error instanceof Error ? error.message : String(error)}`)
      },
    })
    this.storage = attachment
    return ready
  }

  /** Drain queued and pending writes, then close `domain` if it is still the open one. Idempotent. */
  private async detachStorage(domain: Domain<typeof conversationDomain>): Promise<void> {
    if (this.domain !== domain) return
    await this.followUps.detach()
    await Promise.allSettled([...this.writes.values(), ...this.profileWrites.values()])
    if (this.domain !== domain) return
    this.domain = undefined
    this.table = undefined
    this.preferencesTable = undefined
    await domain.close().catch(() => {})
  }

  private async attachStorage(facility: DomainFacility): Promise<(() => Promise<void>) | void> {
    if (this.disposal !== undefined || this.domain !== undefined) return
    let opened: Domain<typeof conversationDomain> | undefined
    try {
      const domain = await facility.open(conversationDomain)
      opened = domain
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
      const catalogTable = domain.table('observed_catalog')
      for (const [id, saved] of catalogTable.entries()) {
        const live = this.catalogs.get(id)
        this.catalogs.set(id, live ? {
          models: live.models,
          effortsByModel: { ...saved.effortsByModel, ...live.effortsByModel },
        } : saved)
        loadedAny = true
      }
      const optionsTable = domain.table('observed_options')
      for (const [id, saved] of optionsTable.entries()) {
        if (!this.mutatedObservedOptions.has(id) && !this.observedOptions.has(id) && saved.length > 0) {
          this.observedOptions.set(id, cloneConfigOptions(saved))
          loadedAny = true
        }
      }
      const pendingOptionIds = [...this.mutatedObservedOptions]
      this.mutatedObservedOptions.clear()
      const uiStateTable = domain.table('ui_state')
      const savedHero = uiStateTable.get('hero')
      if (!this.mutatedLastExecutor && savedHero !== undefined) {
        this.lastExecutor = savedHero
        loadedAny = true
      }
      const persistLastExecutor = this.mutatedLastExecutor
      this.mutatedLastExecutor = false
      // Older bindings already contain advertised options. They reveal no actual request history.
      const legacyOptions: ConversationRecord[] = []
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
        if (!record.released && record.configOptions.length && !this.catalogs.has(record.profileId)) {
          legacyOptions.push(record)
        }
        this.catalogRevision = Math.max(this.catalogRevision, record.revision)
      }
      for (const { profileId, configOptions } of legacyOptions.sort((a, b) => a.updatedAt - b.updatedAt)) {
        const profile = this.knownProfile(profileId)
        if (!profile) continue
        const catalog = observeCatalog(configOptions, profile, this.catalogs.get(profileId))
        if (catalog) this.catalogs.set(profileId, cloneObservedCatalog(catalog))
      }
      for (const [id, catalog] of this.catalogs) {
        if (catalog !== catalogTable.get(id)) this.persistCatalog(id, catalog)
      }
      const rawQueueTable = domain.table('queued_prompts')
      this.followUps.attach({
        get: key => rawQueueTable.get(key),
        put: (key, value) => rawQueueTable.put(key, {
          sessionId: value.sessionId,
          profileId: value.profileId,
          remoteId: value.remoteId,
          position: value.position,
          version: value.version,
          text: value.text,
          state: value.state,
          ...value.attachments === undefined ? {} : { attachments: value.attachments.map(item => ({ ...item })) },
        }),
        delete: async key => { await rawQueueTable.delete(key) },
        entries: () => rawQueueTable.entries(),
      }, this.records)
      if (loadedAny) {
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
      }
      if (toPersist.size > 0 || pendingPrefIds.length > 0 || pendingOptionIds.length > 0 || persistLastExecutor) {
        await Promise.all([
          ...[...toPersist].map(id => this.persist(id)),
          ...pendingPrefIds.map(profileId => this.persistPreference(profileId)),
          ...pendingOptionIds.map(profileId => this.persistObservedOptions(profileId)),
          ...persistLastExecutor ? [this.persistLastExecutor()] : [],
        ])
      }
      return () => this.detachStorage(domain)
    } catch (error) {
      this.ctx.logger.warn(`acp-agents: could not open interactive session binding storage: ${error instanceof Error ? error.message : String(error)}`)
      if (opened !== undefined && this.domain === opened) {
        this.domain = undefined
        this.table = undefined
        this.preferencesTable = undefined
        await opened.close().catch(() => {})
      }
    }
  }

  get stateRevision(): number { return this.catalogRevision }

  /** Summaries and static facts for the UI. */
  state(): AcpStateView {
    const conversations: AcpConversationSummary[] = [...this.records.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map(record => this.summaryOf(record))
    const staged = this.stagedView()
    const defaultMode = this.runtimeSettings?.defaultMode
    return {
      revision: this.catalogRevision,
      defaultCwd: this.defaultDirectory,
      ...defaultMode !== undefined && defaultMode !== 'native' ? { defaultMode } : {},
      ...this.lastExecutor === undefined ? {} : { lastExecutor: this.lastExecutor },
      defaultProfileId: this.runtimeSettings?.defaultProfileId,
      profiles: this.activeProfiles().map(profile => ({
        id: profile.id,
        label: profile.label,
        ...profile.autoLoad === true ? { autoLoad: true } : {},
        ...profile.modelConfigId === undefined ? {} : { modelConfigId: profile.modelConfigId },
        ...profile.effortConfigId === undefined ? {} : { effortConfigId: profile.effortConfigId },
        ...profile.model === undefined ? {} : { model: profile.model },
        ...profile.effort === undefined ? {} : { effort: profile.effort },
        ...profile.presetMode === undefined ? {} : { presetMode: profile.presetMode },
        ...Object.keys(profile.sessionOptions).length === 0 ? {} : { sessionOptions: { ...profile.sessionOptions } },
      })),
      ...this.catalogs.size ? { observedCatalogs: Object.fromEntries(this.catalogs) } : {},
      ...this.observedOptions.size ? { observedOptions: Object.fromEntries(this.observedOptions) } : {},
      ...this.preferences.size ? { preferences: Object.fromEntries(this.preferences) } : {},
      conversations,
      processes: [...this.children.values()].map(child => this.processView(child)),
      ...staged === undefined ? {} : { staged },
    }
  }

  private stagedView(): AcpStagedSessionView | undefined {
    const staged = this.staged
    if (staged === undefined) return undefined
    const status = staged.lifecycle.status === 'ready' ? 'ready' : 'starting'
    const modeFallback = staged.lifecycle.status === 'ready' ? staged.lifecycle.process.modeFallback : undefined
    return {
      id: staged.id,
      profileId: staged.profileId,
      profileLabel: staged.profileLabel,
      cwd: staged.cwd,
      status,
      configOptions: staged.configOptions,
      ...staged.modelConfigConflict === undefined ? {} : { modelConfigConflict: staged.modelConfigConflict },
      ...modeFallback === undefined ? {} : { modeFallback },
    }
  }

  /** Only the focused client needs the contents of pending follow-ups. */
  conversation(id: string, includeQueue = true): AcpConversationView | undefined {
    const record = this.records.get(id)
    if (record === undefined) return undefined
    const slot = this.getSlot(id)
    const runtime = this.runtimeOf(id)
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
      ...runtime?.modeFallback === undefined ? {} : { modeFallback: runtime.modeFallback },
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
      && request.action !== 'stage_config_model'
      && request.action !== 'stage_config_confirm'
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
          request.preferredOptions,
        )
      case 'attach_external':
        return this.attachExternalSession(request)
      case 'stage': return this.stage(request.profileId, request.cwd, request.preferredOptions)
      case 'hero_select':
        if (request.target.kind === 'acp') this.profileOf(request.target.profileId)
        this.setLastExecutor(request.target)
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
        return undefined
      case 'profile_config':
        this.applyOfflineProfileConfig(request.profileId, request.optionId, request.value)
        return undefined
      case 'profile_model':
        this.applyOfflineProfileModel(request.profileId, request.model, request.effort)
        return undefined
      case 'stop_process': await this.stopChild(request.id); return undefined
      case 'unstage': await this.unstage(request.id); return undefined
      case 'stage_config':
      case 'stage_config_model':
      case 'stage_config_confirm': await this.setStagedConfig(request); return undefined
      case 'enqueue':
      case 'queue_send':
      case 'queue_edit':
      case 'queue_remove': {
        const { id } = request
        const record = this.recordOf(id)
        const initialRuntime = this.runtimeOf(id)
        if (request.action === 'enqueue') {
          this.profileOf(record.profileId)
          this.assertSelection(record, initialRuntime)
          // The first checkpoint can predate session/new. Never rely on that placeholder once the recipient is known.
          const saved = this.table?.get(id)
          if (!saved || saved.profileId !== record.profileId || saved.acpSessionId !== record.acpSessionId) {
            if (!await this.persist(id)) throw new AcpQueueStorageError()
          }
          if (request.attachments?.length && initialRuntime) {
            buildAcpPromptBlocks(request.text, request.attachments, initialRuntime.promptCapabilities)
          }
        }
        let preparedRuntime: AcpSessionProcess | undefined
        await this.followUps.act(request, () => {
          this.assertSessionsEnabled()
          if (this.archiveStops.has(id)) throw new AcpError('session', 'This ACP session is being archived')
          const target = this.recordOf(id)
          if (request.action === 'queue_send') {
            const slot = this.getSlot(id)
            const currentRuntime = this.runtimeOf(id)
            this.assertSelection(target, currentRuntime)
            // Reject a stale button before persisting a dispatch claim. No delivery was attempted.
            if (target.status === 'starting' || this.startOf(slot) !== undefined || this.isWaking(slot) || this.isCancelling(slot)
              || this.hasPendingPermission(id) || this.hasPendingQuestion(id)) throw new AcpQueueChangedError()
            if (request.mode === 'prompt' && this.isTurnActive(target)) throw new AcpQueueChangedError()
            if (request.mode === 'steer' && (slot?.autonomousTurn || !currentRuntime?.canSteer
              || (target.status !== 'running' && target.status !== 'idle'))) throw new AcpQueueChangedError()
          }
          return target
        }, async () => {
          let currentRuntime = this.runtimeOf(id)
          if (!currentRuntime) {
            await this.restart(id)
            currentRuntime = this.runtimeOf(id)
            if (!currentRuntime) throw new AcpQueueChangedError()
          }
          preparedRuntime = currentRuntime
        }, (row, mode) => {
          this.assertSessionsEnabled()
          this.assertAcpOwner(id)
          const currentRuntime = this.runtimeOf(id)
          if (this.archiveStops.has(id) || (preparedRuntime && preparedRuntime !== currentRuntime)) {
            throw new AcpError('session', 'The ACP session disconnected before sending the follow-up')
          }
          return mode === 'steer' ? this.steer(id, row.text, row.attachments) : this.prompt(id, row.text, row.attachments)
        }, target => {
          const slot = this.getSlot(id)
          const latest = this.records.get(id)
          return this.disposal === undefined
            && latest !== undefined
            && !this.archiveStops.has(id)
            && !target.released
            && target.status === 'idle'
            && (!latest.stopReason || latest.stopReason === 'end_turn')
            && !this.isTurnActive(latest, this.runtimeOf(id))
            && !this.isCancelling(slot)
            && slot?.releasePhase === undefined
            && slot?.pendingHandoff === undefined
            && !slot?.configuring
            && !latest.modelConfigConflict
            && !this.hasPendingPermission(id)
            && !this.hasPendingQuestion(id)
        })
        return undefined
      }
      case 'prompt': await this.prompt(request.id, request.text, request.attachments); return undefined
      case 'steer': await this.steer(request.id, request.text, request.attachments); return undefined
      case 'cancel': await this.cancel(request.id, request.force === true); return undefined
      case 'config':
      case 'config_model':
      case 'config_confirm': {
        const slot = this.slot(request.id)
        if (slot.configuring || slot.submitting) throw new AcpError('session', 'ACP configuration or submission is in progress')
        slot.configuring = true
        try { await this.setConfig(request) }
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
        if (slot.lifecycle.kind === 'active' && slot.lifecycle.idleTimer !== undefined) {
          clearTimeout(slot.lifecycle.idleTimer)
          slot.lifecycle.idleTimer = undefined
        }
        if (slot.autonomousTurn !== undefined) {
          if (slot.autonomousTurn.quietTimer !== undefined) clearTimeout(slot.autonomousTurn.quietTimer)
          slot.autonomousTurn = undefined
        }
        if (slot.lifecycle.kind !== 'hibernated') {
          owned.add(id)
        }
      }
      this.titleSeq.clear()
      const staged = this.staged
      await Promise.allSettled([
        ...staged === undefined ? [] : [this.disposeStaged(staged)],
        ...[...owned].map(id => this.stopRuntime(id)),
      ])
      await Promise.allSettled([...this.pendingRemoteDeletes])
      await this.followUps.detach()
      await this.bridge.dispose().catch(() => {})
      await Promise.allSettled([...this.writes.values(), ...this.profileWrites.values()])
      // Awaits any in-flight attach before its detach cleanup closes the domain.
      await this.storage?.dispose()
      this.storage = undefined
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
        questions: item.dshQuestions,
      })
    }
  }

  private summaryOf(record: ConversationRecord): AcpConversationSummary {
    const slot = this.getSlot(record.id)
    const queue = record.released ? undefined : this.followUps.summary(record.id)
    const runtime = record.released ? undefined : this.runtimeOf(record.id)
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
      cancelling: this.isCancelling(slot),
      ...record.stopReason === undefined ? {} : { stopReason: record.stopReason },
      ...record.usage === undefined ? {} : { usage: record.usage },
      ...record.releasedPressureTokens === undefined ? {} : { releasedPressureTokens: record.releasedPressureTokens },
      ...record.lastUsed === undefined ? {} : { lastUsed: record.lastUsed },
      ...record.modelConfigConflict === undefined ? {} : { modelConfigConflict: record.modelConfigConflict },
      updatedAt: record.updatedAt,
      revision: record.revision,
    }
  }

  private clearIdleTimer(id: string): void {
    const slot = this.getSlot(id)
    if (slot === undefined || slot.lifecycle.kind !== 'active' || slot.lifecycle.idleTimer === undefined) return
    clearTimeout(slot.lifecycle.idleTimer)
    slot.lifecycle.idleTimer = undefined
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
      clientInfo: DSH_ACP_CLIENT_INFO,
      disposeEofGraceMs: this.config.disposeEofGraceMs,
      disposeGraceMs: this.config.disposeGraceMs,
      ...profile.teardownMode === undefined ? {} : { teardownMode: profile.teardownMode },
      spawn,
      onDiagnostic: (message: string) => {
        this.ctx.logger.warn(`acp-agents[${profile.id}]: ${message}`)
      },
      onNotificationError: (error: unknown, method: string) => {
        this.ctx.logger.warn(`acp-agents[${profile.id}]: notification handler "${method}" failed: ${error instanceof Error ? error.message : String(error)}`)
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
    if (!preserveConfigWhenEmpty || process.configOptions.length > 0 || process.modelConfigConflict) {
      this.refreshOptions(record, process, false)
    }
    record.modelConfigConflict ??= process.modelConfigConflict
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

  /** Attach an existing external ACP CLI session into a new native DSH `Session` (`session/load` or `session/resume`). */
  attachExternalSession(input: AcpAttachExternalSessionInput): Promise<string> {
    return attachExternalSessionImpl({
      ctx: this.ctx,
      bridge: this.bridge,
      records: this.records,
      children: this.children,
      disposal: this.disposal,
      assertSessionsEnabled: () => this.assertSessionsEnabled(),
      profileOf: id => this.profileOf(id),
      assertWorkspaceMatchesCwd: (workspaceId, cwd) => this.assertWorkspaceMatchesCwd(workspaceId, cwd),
      startSessionProcess: params => this.startSessionProcess(params),
      bindProcessToRecord: (record, process, preserve) => this.bindProcessToRecord(record, process, preserve),
      activeModelOf: (record, process) => this.activeModelOf(record, process),
      setActiveRuntime: (id, process) => {
        this.slot(id).lifecycle = {
          kind: 'active',
          runtime: process,
          waking: false,
          cancelling: false,
          startCancelled: false,
        }
      },
      syncBridgeModelAndContext: (record, process) => this.syncBridgeModelAndContext(record, process),
      notifyStateChanged: () => {
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
      },
      scheduleIdleTimer: record => this.scheduleIdleTimer(record),
      persist: id => this.persist(id),
      disposeProcess: process => this.disposeProcess(process),
    }, input)
  }


  private snapshotProfiles(): ReadonlyMap<string, ProfileConfig> {
    return this.runtimeSettings !== undefined
      ? new Map(this.runtimeSettings.allProfiles().map(entry => [entry.profile.id, entry.profile]))
      : this.profiles
  }


  private get prefsState(): PreferencesState {
    const self = this
    return {
      ctx: this.ctx,
      preferences: this.preferences,
      catalogs: this.catalogs,
      observedOptions: this.observedOptions,
      mutatedObservedOptions: this.mutatedObservedOptions,
      mutatedPreferences: this.mutatedPreferences,
      profileWrites: this.profileWrites,
      get lastExecutor() { return self.lastExecutor },
      set lastExecutor(value) { self.lastExecutor = value },
      get mutatedLastExecutor() { return self.mutatedLastExecutor },
      set mutatedLastExecutor(value) { self.mutatedLastExecutor = value },
      get domain() { return self.domain },
      get preferencesTable() { return self.preferencesTable },
      get isDisposed() { return self.disposal !== undefined },
      knownProfile: profileId => this.knownProfile(profileId),
      profileOf: profileId => this.profileOf(profileId),
      notifyCatalogChanged: () => {
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
      },
    }
  }

  private get stagedHost(): StagedHost {
    const self = this
    return {
      get isDisposed() { return self.disposal !== undefined },
      get current() { return self.staged },
      clearCurrentIf: target => { if (self.staged === target) self.staged = undefined },
      isApplying: target => self.applying.has(target),
      idleTimeoutMsOf: profileId => self.idleTimeoutMsOf(profileId),
      markChildStopping: id => { const child = self.children.get(id); if (child) child.stopping = true },
      notifyStateChanged: () => {
        self.catalogRevision += 1
        self.emit({ kind: 'state', immediate: true })
      },
      disposeProcess: process => self.disposeProcess(process),
    }
  }

  private setPreference(profileId: string, model: string | undefined, effort: string | undefined): void {
    setProfilePreference(this.prefsState, profileId, model, effort)
  }

  private launchPreferenceArgs(profileId: string) {
    return launchPreferenceArgsOf(this.prefsState, profileId)
  }

  private rememberSelection(
    profileId: string,
    optionId: string,
    requestedValue: AcpConfigValue,
    beforeOptions: readonly AcpConfigOption[],
    afterOptions: readonly AcpConfigOption[],
  ): void {
    rememberProfileSelection(this.prefsState, profileId, optionId, requestedValue, beforeOptions, afterOptions)
  }

  private setLastExecutor(target: HeroPreferenceRecord | undefined): void {
    setLastExecutorPreference(this.prefsState, target)
  }

  private persistLastExecutor(): Promise<void> {
    return persistLastExecutorPreference(this.prefsState)
  }

  private recordObservedOptions(profileId: string, options: readonly AcpConfigOption[], replace: boolean): void {
    recordObservedProfileOptions(this.prefsState, profileId, options, replace)
  }

  private persistObservedOptions(profileId: string): Promise<void> {
    return persistObservedProfileOptions(this.prefsState, profileId)
  }

  private applyOfflineProfileConfig(profileId: string, optionId: string, value: AcpConfigValue): void {
    applyOfflineProfileConfigValue(this.prefsState, profileId, optionId, value)
  }

  private applyOfflineProfileModel(profileId: string, model: string, effort: string | undefined): void {
    applyOfflineProfileModelValue(this.prefsState, profileId, model, effort)
  }

  private persistPreference(profileId: string): Promise<void> {
    return persistProfilePreference(this.prefsState, profileId)
  }

  private persistCatalog(profileId: string, catalog: ObservedCatalogRecord): void {
    persistProfileCatalog(this.prefsState, profileId, catalog)
  }

  private clearStagedIdleTimer(target: StagedRuntime): void {
    clearStagedIdleTimer(target)
  }

  private scheduleStagedIdleTimer(target: StagedRuntime): void {
    scheduleStagedIdleTimer(this.stagedHost, target)
  }

  private disposeStaged(target: StagedRuntime): Promise<void> {
    return disposeStaged(this.stagedHost, target)
  }


  private onRuntimeSettingsChanged(source: SettingsChangeSource): void {
    if (this.disposal !== undefined || this.runtimeSettings === undefined) return
    const nextProfiles = this.snapshotProfiles()
    if (source === 'patch') {
      if (this.lastExecutor?.kind === 'acp' && !nextProfiles.has(this.lastExecutor.profileId)) {
        this.setLastExecutor(undefined)
      }
      for (const profileId of [...this.observedOptions.keys()]) {
        if (!nextProfiles.has(profileId)) {
          this.observedOptions.delete(profileId)
          void this.persistObservedOptions(profileId)
        }
      }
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
        && slot?.lifecycle.kind === 'active'
        && record.status === 'idle'
        && slot.lifecycle.start === undefined
        && !slot.lifecycle.waking
        && !this.hasPendingPermission(id)
        && !this.hasPendingQuestion(id)
      ) {
        this.clearIdleTimer(id)
        void this.hibernateRuntime(id, record)
      }
    }
    for (const record of this.records.values()) {
      if (!record.released && this.runtimeOf(record.id) !== undefined) this.scheduleIdleTimer(record)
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
      || (process ?? this.runtimeOf(record.id))?.isRunning === true
    )
  }

  private releaseBlockersOf(record: ConversationRecord): readonly AcpReleaseBlocker[] {
    const id = record.id
    const slot = this.getSlot(id)
    return releaseBlockers({
      status: record.status,
      cancelling: this.isCancelling(slot),
      pendingPermissions: slot?.permissions?.length ?? 0,
      pendingQuestions: slot?.questions?.length ?? 0,
      queuedPrompts: this.followUps.summary(id)?.count ?? 0,
      openTurn: this.bridge.hasOpenTurn(id),
      activeTurn: this.isTurnActive(record),
      starting: this.startOf(slot) !== undefined || this.isWaking(slot),
    })
  }

  private settleIdleOrHibernate(record: ConversationRecord): void {
    const id = record.id
    const slot = this.getSlot(id)
    if (record.released || record.status !== 'idle' || slot?.lifecycle.kind !== 'active') return
    const shouldReleaseProcess = this.runtimeSettings !== undefined
      && (!this.runtimeSettings.sessionsEnabled() || this.activeProfile(record.profileId) === undefined)
    if (
      shouldReleaseProcess
      && slot.lifecycle.start === undefined
      && !slot.lifecycle.waking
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
    const slot = this.getSlot(record.id)
    if (
      this.disposal !== undefined
      || record.released
      || timeoutMs <= 0
      || record.status !== 'idle'
      || record.canLoadSession !== true
      || slot?.lifecycle.kind !== 'active'
      || this.hasPendingPermission(record.id)
      || this.hasPendingQuestion(record.id)
    ) {
      return
    }
    const id = record.id
    const active = slot.lifecycle
    const timer = setTimeout(() => {
      const currentSlot = this.getSlot(id)
      if (currentSlot?.lifecycle === active && active.idleTimer === timer) {
        active.idleTimer = undefined
      }
      const current = this.records.get(id)
      if (
        this.disposal !== undefined
        || current !== record
        || current.released
        || current.status !== 'idle'
        || current.canLoadSession !== true
        || currentSlot?.lifecycle.kind !== 'active'
        || currentSlot.lifecycle.start !== undefined
        || currentSlot.lifecycle.waking
        || this.hasPendingPermission(id)
        || this.hasPendingQuestion(id)
      ) {
        return
      }
      void this.hibernateRuntime(id, current)
    }, timeoutMs)
    timer.unref?.()
    active.idleTimer = timer
  }

  private async hibernateRuntime(id: string, record: ConversationRecord): Promise<void> {
    // Stop only the ACP subprocess. Keep the native Session handle entered so
    // `session/disposed` -> `api-session/removed` never drops the sidebar row.
    await this.stopRuntime(id)
    if (this.disposal === undefined && this.records.get(id) === record && this.runtimeOf(id) === undefined) {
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
    const status = view.conversationId === undefined
      ? (this.staged === undefined ? undefined : this.staged.lifecycle.status === 'ready' ? 'ready' : 'starting')
      : this.records.get(view.conversationId)?.status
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


  private startSessionProcess(params: {
    readonly profile: ProfileConfig
    readonly cwd: string
    readonly workspaceId?: string
    readonly childId: string
    readonly signal: AbortSignal
    readonly getRecord: () => ConversationRecord | undefined
    readonly launchOverrides?: Partial<Pick<NewSessionLaunch, 'mcpServers' | 'preferredModel' | 'preferredEffort' | 'preferredOptions' | 'onStalePreference'>>
      & Partial<Pick<ResumeSessionLaunch, 'resumeSessionId' | 'resumeHistoryMode' | 'onReplayUpdate' | 'restoreConfigOptions'>>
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
      if (this.runtimeOf(record.id) !== started || slot?.releasePhase === 'handoff' || slot?.pendingHandoff !== undefined) return undefined
      return { record, process: started }
    }
    const baseLaunch = {
      ...this.baseProcessSpec(
        profile,
        cwd,
        spec => this.spawnTracked(spec, childId, profile, cwd, getRecord()?.id),
      ),
      enableFormElicitation: true,
      mcpServers: launchOverrides?.mcpServers ?? this.effectiveMcpServersFor(profile),
      additionalDirectories: readWorkspaceAdditionalDirectories(this.ctx, cwd, workspaceId),
      additionalDirectoriesRequired: false,
      ...profile.model === undefined ? {} : { model: profile.model },
      ...profile.effort === undefined ? {} : { effort: profile.effort },
      ...profile.modelConfigId === undefined ? {} : { modelConfigId: profile.modelConfigId },
      ...profile.effortConfigId === undefined ? {} : { effortConfigId: profile.effortConfigId },
      sessionOptions: profile.sessionOptions,
    }
    const launch: AcpSessionLaunch = launchOverrides?.resumeSessionId !== undefined
      ? {
          ...baseLaunch,
          kind: 'resume',
          resumeSessionId: launchOverrides.resumeSessionId,
          ...launchOverrides.resumeHistoryMode === undefined ? {} : { resumeHistoryMode: launchOverrides.resumeHistoryMode },
          ...launchOverrides.onReplayUpdate === undefined ? {} : { onReplayUpdate: launchOverrides.onReplayUpdate },
          ...launchOverrides.restoreConfigOptions === undefined ? {} : { restoreConfigOptions: launchOverrides.restoreConfigOptions },
        }
      : {
          ...baseLaunch,
          kind: 'new',
          ...profile.presetMode === undefined ? {} : { presetMode: profile.presetMode },
          ...launchOverrides?.preferredModel === undefined ? {} : { preferredModel: launchOverrides.preferredModel },
          ...launchOverrides?.preferredEffort === undefined ? {} : { preferredEffort: launchOverrides.preferredEffort },
          ...launchOverrides?.preferredOptions === undefined ? {} : { preferredOptions: launchOverrides.preferredOptions },
          ...launchOverrides?.onStalePreference === undefined ? {} : { onStalePreference: launchOverrides.onStalePreference },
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

  private async stage(
    profileId: string,
    cwd: string,
    preferredOptions?: Readonly<Record<string, AcpConfigValue>>,
  ): Promise<string> {
    const profile = this.profileOf(profileId)
    if (!isAbsolute(cwd)) throw new AcpError('configuration', 'the working directory must be absolute')
    while (this.staged !== undefined) {
      if (this.staged.lifecycle.status === 'ready' && this.staged.lifecycle.promoting) {
        throw new AcpError('session', 'ACP submission is in progress')
      }
      await this.disposeStaged(this.staged)
    }
    this.assertOpen()

    const effectiveMcpServers = this.effectiveMcpServersFor(profile)
    const controller = new AbortController()
    const { signal } = controller
    const sink: StagedSink = { record: undefined }
    let resolveReady!: (process: AcpSessionProcess) => void
    let rejectReady!: (error: unknown) => void
    const ready = new Promise<AcpSessionProcess>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    void ready.catch(() => {})
    const staged: StagedRuntime = {
      id: newId(),
      profileId: profile.id,
      profileLabel: profile.label,
      profileSnapshot: profile,
      mcpServersSnapshot: effectiveMcpServers,
      cwd,
      lifecycle: { status: 'starting' },
      configOptions: [],
      controller,
      sink,
      ready,
    }

    this.staged = staged
    this.catalogRevision += 1
    this.emit({ kind: 'state', immediate: true })

    void (async () => {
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
            ...preferredOptions === undefined || Object.keys(preferredOptions).length === 0 ? {} : { preferredOptions },
          },
          onDetachedUpdate: (proc, update) => {
            if (this.staged !== staged || staged.lifecycle.status !== 'ready' || staged.lifecycle.process !== proc) return
            const kind = update.sessionUpdate
            if (kind === 'config_option_update' || kind === 'current_mode_update') {
              if (this.applying.has(staged)) return
              this.refreshOptions(staged, proc, true)
              this.catalogRevision += 1
              this.emit({ kind: 'state', immediate: true })
            }
          },
          onDetachedExit: (proc, error) => {
            if (this.staged === staged) {
              this.clearStagedIdleTimer(staged)
              this.staged = undefined
              staged.lifecycle = { status: 'failed' }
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
        if (this.disposal !== undefined || this.staged !== staged || staged.lifecycle.status === 'cancelled' || staged.lifecycle.status === 'failed') {
          throw new AcpError('session', 'ACP client loading was cancelled')
        }
        staged.lifecycle = { status: 'ready', process, promoting: false, idleTimer: undefined }
        this.recordObservedOptions(profile.id, process.baselineConfigOptions ?? process.configOptions, true)
        this.refreshOptions(staged, process, false)
        staged.modelConfigConflict ??= process.modelConfigConflict
        this.scheduleStagedIdleTimer(staged)
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
        resolveReady(process)
      } catch (error) {
        await this.disposeProcess(process)
        if (this.staged === staged) {
          this.clearStagedIdleTimer(staged)
          this.staged = undefined
          staged.lifecycle = { status: 'failed' }
          this.catalogRevision += 1
          this.emit({ kind: 'state', immediate: true })
        }
        rejectReady(error)
      } finally {
        signal.removeEventListener('abort', abort)
      }
    })()

    try {
      await ready
      return staged.id
    } catch (error) {
      if (staged.lifecycle.status === 'cancelled') return staged.id
      throw error
    }
  }

  private async unstage(id?: string): Promise<void> {
    const current = this.staged
    if (current === undefined) return
    if (id !== undefined && current.id !== id) return
    if (current.lifecycle.status === 'ready' && current.lifecycle.promoting) {
      throw new AcpError('session', 'ACP submission is in progress')
    }
    await this.disposeStaged(current)
  }

  /** Fold agent notifications into one final snapshot during a compound selection. */
  private refreshOptions(target: ConfigTarget, process: AcpSessionProcess, unsolicited: boolean): void {
    const { profileId } = target
    const profile = this.knownProfile(profileId)
    const before = modelOptions(target.configOptions, profile)
    target.configOptions = cloneConfigOptions(process.configOptions)
    const after = modelOptions(target.configOptions, profile)
    const catalog = observeCatalog(target.configOptions, profile, this.catalogs.get(profileId))
    if (catalog) {
      const mutableCatalog = cloneObservedCatalog(catalog)
      this.catalogs.set(profileId, mutableCatalog)
      this.persistCatalog(profileId, mutableCatalog)
    }
    this.recordObservedOptions(profileId, target.configOptions, false)
    target.modelConfigConflict ??= modelConflict(target.configOptions, profile)
    if (unsolicited) {
      for (const field of ['model', 'effort'] as const) {
        const previous = before[field]
        if (previous && previous.currentValue !== after[field]?.currentValue) {
          target.modelConfigConflict ??= `The agent changed "${previous.id}". Review the model and reasoning effort before sending.`
        }
      }
    }
  }

  private assertSelection(target: ConfigTarget, process?: AcpSessionProcess): void {
    const conflict = target.modelConfigConflict
      ?? modelConflict(process?.configOptions ?? target.configOptions, this.knownProfile(target.profileId))
    if (this.getSlot(target.id)?.configuring) throw new AcpModelConflictError('ACP configuration is already changing')
    if (conflict) throw new AcpModelConflictError(conflict)
  }

  private async applyConfiguration(
    target: ConfigTarget, process: AcpSessionProcess, request: ConfigChange,
  ): Promise<void> {
    const profile = this.knownProfile(target.profileId)
    const before = cloneConfigOptions(process.configOptions)
    const { model, effort } = modelOptions(before, profile)
    const single = 'optionId' in request
    const selecting = !single || request.optionId === model?.id || request.optionId === effort?.id
    const repairing = selecting && !!target.modelConfigConflict
    this.applying.add(target)
    try {
      if (single) {
        await process.setConfigOption(request.optionId, request.value)
        if (request.optionId === effort?.id && model
          && modelOptions(process.configOptions, profile).model?.currentValue !== model.currentValue) {
          throw new AcpError('configuration', 'The ACP agent changed the model while setting the reasoning effort')
        }
      } else if ('model' in request) {
        if (!model) throw new AcpError('configuration', `Model "${request.model}" is unavailable`)
        validateConfigOptionValue(model, request.model)
        if (repairing || model.currentValue !== request.model) {
          await process.setConfigOption(model.id, request.model)
        }
        if (request.effort !== undefined) {
          const live = modelOptions(process.configOptions, profile).effort
          if (!live) throw new AcpError('configuration', `Model "${request.model}" offers no reasoning effort "${request.effort}"`)
          validateConfigOptionValue(live, request.effort)
          if (repairing || live.currentValue !== request.effort) {
            await process.setConfigOption(live.id, request.effort)
          }
        }
        const actual = modelChoice(process.configOptions, profile)
        if (actual?.model !== request.model || (request.effort !== undefined && actual.effort !== request.effort)) {
          throw new AcpError('configuration', 'The ACP agent did not accept the requested model and reasoning effort')
        }
      } else if (!target.modelConfigConflict || [model, effort].some(o => o && (o.type === 'boolean' || optionValues(o).length))) {
        throw new AcpError('configuration', 'Select an available model or reasoning effort to resolve the conflict')
      }
      if (selecting) {
        const conflict = modelConflict(process.configOptions, profile)
        if (conflict) throw new AcpError('configuration', conflict)
        delete target.modelConfigConflict
      }
      if (single) {
        const actual = repairing ? modelChoice(process.configOptions, profile) : undefined
        if (actual) this.setPreference(target.profileId, actual.model, actual.effort)
        else this.rememberSelection(target.profileId, request.optionId, request.value, before, process.configOptions)
      } else if ('model' in request) {
        this.setPreference(target.profileId, request.model, request.effort)
      }
    } catch (error) {
      if (selecting && (single || 'model' in request)) {
        target.modelConfigConflict = (error instanceof Error ? error.message : String(error)) || 'The agent rejected the model selection'
        throw new AcpModelConflictError(target.modelConfigConflict)
      }
      throw error
    } finally {
      // The agent may already have changed model before rejecting the requested effort.
      this.applying.delete(target)
      this.refreshOptions(target, process, !selecting)
    }
  }

  private async setStagedConfig(request: ConfigChange): Promise<void> {
    const staged = this.staged
    if (
      staged === undefined
      || staged.id !== request.id
      || staged.lifecycle.status !== 'ready'
      || staged.lifecycle.process.isClosed
    ) {
      throw new AcpError('session', 'the pre-loaded ACP client is not ready')
    }
    const readyLifecycle = staged.lifecycle
    if (this.applying.has(staged) || readyLifecycle.promoting) throw new AcpError('session', 'ACP configuration or submission is in progress')
    const process = readyLifecycle.process
    this.clearStagedIdleTimer(staged)
    try {
      await this.applyConfiguration(staged, process, request)
      if (this.staged !== staged || staged.lifecycle !== readyLifecycle) {
        throw new AcpError('session', 'the pre-loaded ACP client disconnected while applying configuration')
      }
    } finally {
      if (this.staged === staged && staged.lifecycle === readyLifecycle) {
        this.scheduleStagedIdleTimer(staged)
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
      }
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
    preferredOptions?: Readonly<Record<string, AcpConfigValue>>,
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

    let claim: { staged: StagedRuntime; lifecycle: Extract<StagedRuntime['lifecycle'], { status: 'ready' }>; process: AcpSessionProcess } | undefined
    if (stagedId !== undefined) {
      const candidate = this.staged
      if (candidate?.id === stagedId && candidate.lifecycle.status === 'starting') await candidate.ready
      this.assertSessionsEnabled()
      if (
        candidate === undefined
        || this.staged !== candidate
        || candidate.id !== stagedId
        || candidate.profileId !== profile.id
        || candidate.cwd !== effectiveCwd
        || candidate.lifecycle.status !== 'ready'
        || candidate.lifecycle.process.isClosed
      ) {
        throw new AcpError(
          'session',
          'the pre-loaded ACP client is no longer available; load it again or send to start a new session',
        )
      }
      if (this.applying.has(candidate) || candidate.lifecycle.promoting) throw new AcpError('session', 'ACP configuration or submission is in progress')
      this.assertSelection(candidate, candidate.lifecycle.process)
      buildAcpPromptBlocks(firstPrompt, normalizedAttachments, candidate.lifecycle.process.promptCapabilities)
      claim = { staged: candidate, lifecycle: candidate.lifecycle, process: candidate.lifecycle.process }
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
    const initialModel = claim
      ? this.activeModelOf({ ...record, configOptions: claim.staged.configOptions }, claim.process)
      : this.activeModelOf(record)
    if (claim) {
      this.clearStagedIdleTimer(claim.staged)
      claim.lifecycle.promoting = true
    }
    try {
      await this.bridge.createSession({
        sessionId: id,
        cwd: effectiveCwd,
        ...effectiveWorkspaceId === undefined ? {} : { workspaceId: effectiveWorkspaceId },
        title: initialTitle,
        prompt: firstPrompt,
        ...normalizedAttachments === undefined ? {} : { attachments: normalizedAttachments },
        profileId: profile.id,
        model: initialModel,
        beforeTurn: () => {
          if (!claim) return
          if (this.staged !== claim.staged || claim.process.isClosed) {
            throw new AcpError('session', 'The pre-loaded ACP client disconnected before sending the prompt')
          }
          this.assertSelection(claim.staged, claim.process)
        },
      })
    } catch (error) {
      if (claim) {
        claim.lifecycle.promoting = false
        this.scheduleStagedIdleTimer(claim.staged)
      }
      throw error
    }

    if (claim) {
      const { staged, process } = claim
      if (this.staged === staged) this.staged = undefined
      staged.sink.record = record
      const child = this.children.get(staged.id)
      if (child) child.conversationId = record.id
      this.records.set(record.id, record)
      staged.lifecycle = { status: 'cancelled' }
      this.slot(record.id).lifecycle = {
        kind: 'active',
        runtime: process,
        waking: false,
        cancelling: false,
        startCancelled: false,
      }
      this.bindProcessToRecord(record, process)
      // A selection in the Hero may already have resolved the original startup conflict.
      record.modelConfigConflict = staged.modelConfigConflict
      this.setLastExecutor({ kind: 'acp', profileId: profile.id })
      this.catalogRevision += 1
      this.emit({ kind: 'state', immediate: true })
      try {
        await this.beginPromptTurn(record, process, firstPrompt, { openNativeTurn: false, attachments: normalizedAttachments })
      } catch (error) {
        await this.recoverFailedStart(record, error, { settleTurn: true, touchTime: true })
        throw error
      }
      return record.id
    }

    this.records.set(record.id, record)
    this.setLastExecutor({ kind: 'acp', profileId: profile.id })
    this.catalogRevision += 1
    this.emit({ kind: 'state', immediate: true })
    void this.persist(record.id)
    void this.launchInitialRuntime(record, profile, firstPrompt, normalizedAttachments, preferredOptions)
    return record.id
  }

  private async launchInitialRuntime(
    record: ConversationRecord,
    profile: ProfileConfig,
    firstPrompt: string,
    attachments?: readonly AcpPromptAttachment[],
    preferredOptions?: Readonly<Record<string, AcpConfigValue>>,
  ): Promise<void> {
    const id = record.id
    const slot = this.slot(id)
    this.ensureMutableLifecycle(slot).waking = true
    try {
      const process = await this.startRuntime(record, profile, { kind: 'create', preferredOptions })
      if (this.disposal !== undefined || this.records.get(id) !== record || this.runtimeOf(id) !== process) {
        return
      }
      await this.beginPromptTurn(record, process, firstPrompt, { openNativeTurn: false, attachments })
    } catch (error) {
      await this.recoverFailedStart(record, error, { settleTurn: true, touchTime: true })
    } finally {
      if (slot.lifecycle.kind === 'starting' || slot.lifecycle.kind === 'active') {
        slot.lifecycle.startCancelled = false
        slot.lifecycle.cancelling = false
        slot.lifecycle.waking = false
        this.settleStartingIfIdle(slot)
      }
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
    const userCancelled = slot !== undefined && slot.lifecycle.kind !== 'hibernated' && slot.lifecycle.startCancelled
    if (slot !== undefined) {
      if (slot.lifecycle.kind === 'starting' || slot.lifecycle.kind === 'active') {
        slot.lifecycle.startCancelled = false
        slot.lifecycle.cancelling = false
        this.settleStartingIfIdle(slot)
      } else if (slot.lifecycle.kind === 'stopping') {
        slot.lifecycle.startCancelled = false
      }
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
    launch:
      | { readonly kind: 'create'; readonly preferredOptions?: Readonly<Record<string, AcpConfigValue>> | undefined }
      | { readonly kind: 'resume'; readonly sessionId: string },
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
            ? {
                ...this.launchPreferenceArgs(profile.id),
                ...launch.preferredOptions === undefined || Object.keys(launch.preferredOptions).length === 0
                  ? {}
                  : { preferredOptions: launch.preferredOptions },
              }
            : { resumeSessionId: launch.sessionId, restoreConfigOptions: cloneConfigOptions(record.configOptions) },
          onExitObserved: error => { startupFailure = error },
        })
        signal.addEventListener('abort', abort, { once: true })
        signal.throwIfAborted()
        if (startupFailure !== undefined) throw startupFailure
        this.assertStarting(record)
        const lc = this.ensureMutableLifecycle(slot)
        slot.lifecycle = {
          kind: 'active',
          runtime: process,
          ...lc.start === undefined ? {} : { start: lc.start },
          ...lc.stop === undefined ? {} : { stop: lc.stop },
          waking: lc.waking,
          cancelling: lc.cancelling,
          startCancelled: lc.startCancelled,
        }
        if (launch.kind === 'create') {
          this.recordObservedOptions(profile.id, process.baselineConfigOptions ?? process.configOptions, true)
        }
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
      if (current !== undefined && current.lifecycle.kind !== 'hibernated' && current.lifecycle.start?.ready === ready) {
        current.lifecycle.start = undefined
        this.settleStartingIfIdle(current)
        this.pruneSlotIfIdle(id)
      }
    })
    this.ensureMutableLifecycle(slot).start = { controller, ready }
    return ready
  }

  private async ensureLiveRuntime(record: ConversationRecord): Promise<AcpSessionProcess> {
    const id = record.id
    const existing = this.runtimeOf(id)
    if (existing !== undefined) {
      this.clearIdleTimer(id)
      return existing
    }
    const existingSlot = this.getSlot(id)
    if (record.status === 'starting' || this.startOf(existingSlot) !== undefined || this.isWaking(existingSlot)) {
      throw new AcpError('session', 'this ACP session is already starting')
    }
    const sessionId = requireRemoteId(record)
    if (record.canLoadSession === false) {
      throw new AcpError('session', 'This ACP agent does not support session/resume or session/load. Let DSH take over or start a new conversation.')
    }
    const profile = this.profileOf(record.profileId)
    const slot = this.slot(id)
    this.ensureMutableLifecycle(slot).waking = true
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
      if (slot.lifecycle.kind === 'starting' || slot.lifecycle.kind === 'active') {
        slot.lifecycle.startCancelled = false
        slot.lifecycle.cancelling = false
        slot.lifecycle.waking = false
        this.settleStartingIfIdle(slot)
      }
      this.pruneSlotIfIdle(id)
    }
  }

  private stopRuntime(id: string, options?: { readonly forceKill?: boolean }): Promise<void> {
    this.clearIdleTimer(id)
    const slot = this.getSlot(id)
    if (slot === undefined) return Promise.resolve()
    switch (slot.lifecycle.kind) {
      case 'hibernated':
        this.pruneSlotIfIdle(id)
        return Promise.resolve()
      case 'stopping':
        return slot.lifecycle.stop
      case 'starting':
      case 'active': {
        const stopping = slot.lifecycle.stop
        const start = slot.lifecycle.start
        const runtime = slot.lifecycle.kind === 'active' ? slot.lifecycle.runtime : undefined
        const startCancelled = slot.lifecycle.startCancelled
        if (start === undefined && runtime === undefined) {
          slot.lifecycle = stopping === undefined
            ? { kind: 'hibernated' }
            : { kind: 'stopping', stop: stopping, startCancelled }
          this.pruneSlotIfIdle(id)
          return stopping ?? Promise.resolve()
        }
        this.markStopping(id)
        start?.controller.abort(new AcpError('session', 'ACP session startup was cancelled'))
        const stopped = Promise.allSettled([stopping, start?.ready, this.disposeProcess(runtime, options)]).then(() => {
          const current = this.getSlot(id)
          if (current !== undefined && current.lifecycle.kind === 'stopping' && current.lifecycle.stop === stopped) {
            current.lifecycle = { kind: 'hibernated' }
            this.pruneSlotIfIdle(id)
          } else if (current !== undefined && (current.lifecycle.kind === 'starting' || current.lifecycle.kind === 'active') && current.lifecycle.stop === stopped) {
            current.lifecycle.stop = undefined
            this.settleStartingIfIdle(current)
            this.pruneSlotIfIdle(id)
          }
        })
        slot.lifecycle = {
          kind: 'stopping',
          stop: stopped,
          ...start === undefined ? {} : { start },
          startCancelled,
        }
        return stopped
      }
    }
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

  private clearTurnTransientState(id: string, process?: AcpSessionProcess): void {
    const slot = this.getSlot(id)
    if (slot !== undefined) {
      this.setCancelling(slot, false)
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
        ? { kind: 'accepted', questions: entry.dshQuestions, answers: settlement.answers }
        : { kind: settlement.kind, questions: entry.dshQuestions },
    )
    this.bump(record, { touchTime: true, immediate: true })
    if (scheduleQuiet && this.getSlot(id)?.autonomousTurn !== undefined) {
      this.scheduleAutonomousQuietSettle(record)
    }
  }

  private async settleAutonomousTurn(record: ConversationRecord, outcome: AutonomousOutcome): Promise<void> {
    const id = record.id
    const slot = this.getSlot(id)
    if (slot?.autonomousTurn === undefined || this.records.get(id) !== record) return
    const cancelled = this.isCancelling(slot)
    this.clearAutonomousTurn(id)
    this.clearTurnTransientState(id)
    if (outcome.kind === 'error') {
      record.status = 'error'
      record.lastError = outcome.message
      await this.bridge.settleTurn(id, outcome)
    } else {
      record.status = 'idle'
      const stopReason = cancelled ? 'cancelled' : outcome.reason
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
    const runtime = this.runtimeOf(id)
    const ready = (): boolean => {
      const slot = this.getSlot(id)
      return this.disposal === undefined && !this.archiveStops.has(id) && !record.released
        && runtime !== undefined && this.runtimeOf(id) === runtime && !runtime.isClosed && !this.isCancelling(slot)
        && slot?.releasePhase === undefined && slot?.pendingHandoff === undefined
        && record.status === 'idle' && (!record.stopReason || record.stopReason === 'end_turn')
        && !slot?.configuring && !record.modelConfigConflict
        && !this.hasPendingPermission(id) && !this.hasPendingQuestion(id)
        && this.activeProfile(record.profileId) !== undefined && this.runtimeSettings?.sessionsEnabled() !== false
    }
    if (!ready()) return
    void this.followUps.advance(record, ready, row => {
      this.assertSelection(record, runtime)
      if (!ready()) throw new AcpError('session', 'The turn changed before sending the follow-up')
      return this.prompt(id, row.text, row.attachments)
    }).catch(error => {
      if (record.released || this.disposal !== undefined || error instanceof AcpModelConflictError) return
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
    this.assertSelection(record, this.runtimeOf(id))
    const slot = this.slot(id)
    if (slot.submitting) throw new AcpError('prompt', 'this conversation is already submitting')
    slot.submitting = true
    try {
      const process = await this.ensureLiveRuntime(record)
      this.assertAcpOwner(id)
      if (this.disposal !== undefined || this.records.get(id) !== record || this.runtimeOf(id) !== process) {
        throw new AcpError('session', 'the ACP session disconnected before sending the prompt')
      }
      if (this.isTurnActive(record, process)) {
        throw new AcpError('prompt', 'this conversation is already running')
      }
      await this.beginPromptTurn(record, process, trimmed, {
        openNativeTurn: true,
        ...normalizedAttachments === undefined ? {} : { attachments: normalizedAttachments },
      })
    } catch (error) {
      if (record.status === 'starting' && slot.lifecycle.kind === 'active' && error instanceof AcpModelConflictError) {
        record.status = 'idle'
        this.bump(record, { touchTime: false, immediate: true })
        this.settleIdleOrHibernate(record)
        await this.persist(id)
      }
      throw error
    } finally {
      slot.submitting = false
      this.pruneSlotIfIdle(id)
    }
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
      if (record.status === 'starting' || this.startOf(slot) !== undefined || this.isWaking(slot)) {
        throw new AcpError('session', 'cannot steer while this conversation is starting')
      }
      if (this.isCancelling(slot)) {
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

      const process = this.runtimeOf(id)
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
        const refreshedRuntime = this.runtimeOf(id)
        return this.disposal === undefined
          && this.records.get(id) === record
          && (sameProcess === undefined || refreshedRuntime === sameProcess)
          && !this.isTurnActive(record, sameProcess ?? refreshedRuntime)
          && record.status === 'idle'
          && !this.isCancelling(refreshed)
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

      this.assertSelection(record, process)
      const steerBlocks = buildAcpPromptBlocks(trimmed, normalizedAttachments, process.promptCapabilities)
      const admitted = normalizedAttachments !== undefined
        ? await this.bridge.admitUserContent(trimmed, normalizedAttachments)
        : undefined
      this.assertSelection(record, process)
      const selection = modelChoice(process.configOptions, this.knownProfile(record.profileId))
      const result = await process.steer(steerBlocks)
      if (this.disposal !== undefined || this.records.get(id) !== record || this.runtimeOf(id) !== process) {
        throw new AcpError('session', 'the ACP session disconnected while steering')
      }

      if (result.outcome === 'injected') {
        record.lastUsed = selection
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
        record.lastUsed = selection
        if (process.isRunning) {
          this.bridge.appendSteer(id, trimmed, admitted)
          this.bump(record, { touchTime: true, immediate: true })
          await this.persist(id)
          return
        }
        const settlement = this.getSlot(id)?.promptSettlement
        if (settlement !== undefined) await settlement
        if (this.disposal !== undefined || this.records.get(id) !== record || this.runtimeOf(id) !== process) {
          return
        }
        this.clearIdleTimer(id)
        record.status = 'running'
        record.lastError = undefined
        record.stopReason = undefined
        const currentSlot = this.slot(id)
        this.setCancelling(currentSlot, false)
        currentSlot.autonomousTurn = { explicit: false }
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
      readonly attachments?: readonly AcpPromptAttachment[]
    },
  ): Promise<void> {
    const id = record.id
    const profile = this.knownProfile(record.profileId)
    const timeoutMs = resolveTimeoutMs(profile?.timeoutMs, this.config.sessionTimeoutMs)
    this.assertSelection(record, process)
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
        beforeTurn: () => this.assertSelection(record, process),
        ...options.attachments === undefined ? {} : { attachments: options.attachments },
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
    this.setCancelling(slot, false)
    slot.turnContextUsed = undefined
    if (this.disposal !== undefined || this.runtimeOf(id) !== process) {
      if (this.records.get(id) === record && record.status === 'running' && this.runtimeOf(id) === undefined) {
        record.status = options.openNativeTurn ? previousStatus : 'idle'
        record.lastError = previousLastError
        record.stopReason = previousStopReason
        await this.bridge.settleTurn(id, { kind: 'interrupted' })
        this.bump(record, { touchTime: false, immediate: true })
        await this.persist(id)
      }
      throw new AcpError('session', 'the ACP session disconnected before sending the prompt')
    }

    try {
      this.assertSelection(record, process)
    } catch (error) {
      await this.bridge.settleTurn(id, { kind: 'interrupted' })
      record.status = 'idle'
      this.bump(record, { touchTime: false, immediate: true })
      this.settleIdleOrHibernate(record)
      await this.persist(id)
      throw error
    }
    const lastUsed = modelChoice(process.configOptions, profile)
    const settlement = process.promptRaw(promptBlocks, timeoutMs).then(async result => {
      let current = this.getSlot(id)
      if (this.runtimeOf(id) !== process) return
      const stopReason = isRecord(result) && typeof result.stopReason === 'string' ? result.stopReason : undefined
      const turnUsage = isRecord(result) ? readTokenUsage(result.usage) : undefined
      if (turnUsage !== undefined && current?.turnContextUsed === undefined) {
        await new Promise<void>(resolve => setImmediate(resolve))
        current = this.getSlot(id)
        if (this.runtimeOf(id) !== process) return
      }
      const promptTotal = turnUsage === undefined
        ? 0
        : turnUsage.inputTokens + (turnUsage.cacheReadTokens ?? 0) + (turnUsage.cacheWriteTokens ?? 0)
      const fallbackOverflowUsed = current?.turnContextUsed === undefined
        && record.usage?.size !== undefined
        && promptTotal > record.usage.size
        && record.usage.used !== undefined
        && record.usage.used > 0
        ? record.usage.used
        : undefined
      const turnContextUsed = current?.turnContextUsed ?? fallbackOverflowUsed
      const cancelled = this.isCancelling(current)
      this.clearTurnTransientState(id, process)
      record.stopReason = cancelled ? 'cancelled' : stopReason
      record.status = 'idle'
      await this.bridge.settleTurn(id, turnEndReasonForStopReason(stopReason, cancelled), false, turnUsage, turnContextUsed)
      this.bump(record, { touchTime: true, immediate: true })
      this.advanceQueue(record)
      this.settleIdleOrHibernate(record)
      await this.persist(id)
    }).catch(async error => {
      if (this.runtimeOf(id) !== process) return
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
    record.lastUsed = lastUsed
    this.bump(record, { touchTime: true, immediate: true })
    void this.persist(id)
  }

  private async forceStopTurn(record: ConversationRecord): Promise<void> {
    const id = record.id
    this.clearAutonomousTurn(id)
    this.clearIdleTimer(id)
    this.clearTurnTransientState(id)
    record.stopReason = 'cancelled'
    record.status = 'idle'
    await this.bridge.settleTurn(id, { kind: 'cancelled' })
    this.bump(record, { touchTime: true, immediate: true })
    void this.stopRuntime(id, { forceKill: true })
    void this.persist(id)
  }

  private async cancel(id: string, force = false): Promise<void> {
    const record = this.recordOf(id)
    const slot = this.getSlot(id)
    const start = this.startOf(slot)
    if (start !== undefined && slot !== undefined && (slot.lifecycle.kind === 'starting' || slot.lifecycle.kind === 'active')) {
      slot.lifecycle.startCancelled = true
      slot.lifecycle.cancelling = true
      start.controller.abort(new AcpError('session', 'ACP session startup was cancelled'))
      this.bump(record, { touchTime: false, immediate: true })
      return
    }
    const process = this.runtimeOf(id)
    const auto = slot?.autonomousTurn
    if (auto !== undefined && slot !== undefined && record.status === 'running') {
      if (force || this.isCancelling(slot)) {
        await this.forceStopTurn(record)
        return
      }
      this.setCancelling(slot, true)
      process?.cancel(true)
      this.clearPendingPermissions(id)
      this.clearPendingQuestions(id)
      this.bump(record, { touchTime: false, immediate: true })
      void this.persist(id)
      if (auto.quietTimer !== undefined) clearTimeout(auto.quietTimer)
      const cancelGraceMs = Math.min(this.autonomousQuietMs, 250)
      auto.quietTimer = setTimeout(() => {
        auto.quietTimer = undefined
        void this.settleAutonomousTurn(record, { kind: 'stop', reason: 'cancelled' })
      }, cancelGraceMs)
      auto.quietTimer.unref?.()
      return
    }
    if (process === undefined || slot === undefined || record.status !== 'running') return
    if (force || this.isCancelling(slot)) {
      await this.forceStopTurn(record)
      return
    }
    this.setCancelling(slot, true)
    process.cancel()
    this.clearPendingPermissions(id)
    this.clearPendingQuestions(id)
    this.bump(record, { touchTime: false, immediate: true })
    void this.persist(id)
  }

  private async setConfig(request: ConfigChange): Promise<void> {
    const { id } = request
    const record = this.recordOf(id)
    if (this.isTurnActive(record)) {
      throw new AcpError('configuration', 'cannot change configuration while a turn is running')
    }
    const process = await this.ensureLiveRuntime(record)
    if (this.disposal !== undefined || this.records.get(id) !== record || this.runtimeOf(id) !== process) {
      throw new AcpError('session', 'the ACP session disconnected while applying configuration')
    }
    if (this.isTurnActive(record, process)) {
      throw new AcpError('configuration', 'cannot change configuration while a turn is running')
    }
    try {
      await this.applyConfiguration(record, process, request)
      if (this.runtimeOf(id) !== process) {
        throw new AcpError('session', 'the ACP session disconnected while applying configuration')
      }
    } finally {
      if (this.runtimeOf(id) === process) {
        this.syncBridgeModelAndContext(record, process)
        if (!this.isTurnActive(record, process)) record.status = 'idle'
        this.bump(record, { touchTime: false, immediate: true })
        this.settleIdleOrHibernate(record)
        await this.persist(id)
      }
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
    const process = this.runtimeOf(id)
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
    if (this.getSlot(id)?.autonomousTurn !== undefined) {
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
    const dshQuestions = toDshLoggedQuestions(request.parsed)
    const slot = this.slot(record.id)
    const list = slot.questions ?? []
    list.push({ view, parsed: request.parsed, dshQuestions })
    slot.questions = list
    this.bridge.openQuestionElicitation(record.id, request.requestId, request.toolCallId, dshQuestions)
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
    const process = this.runtimeOf(id)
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
        : { kind: 'accepted', answers: buildDshLoggedAnswers(entry.parsed, answers ?? []) },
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
    const hadStart = this.startOf(slot) !== undefined
    const hadRuntime = this.runtimeOf(id) !== undefined
    if (!hadStart && !hadRuntime && !hadAutonomous) return
    if (hadStart && slot !== undefined && slot.lifecycle.kind !== 'hibernated') {
      slot.lifecycle.startCancelled = true
    }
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
    if (this.runtimeOf(id) !== undefined) {
      throw new AcpError('session', 'this ACP session is already connected')
    }
    const process = await this.ensureLiveRuntime(record)
    if (this.runtimeOf(id) !== process || record.released) return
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
    if (this.getSlot(id)?.autonomousTurn !== undefined) {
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

  private writeSessionTitle(id: string, cwd: string, title: string): Promise<void> {
    this.writingTitles.set(id, (this.writingTitles.get(id) ?? 0) + 1)
    const previous = this.titleWrites.get(id) ?? Promise.resolve()
    const task = previous.catch(() => {}).then(async () => {
      if (!this.records.has(id)) return
      await this.bridge.writeTitle(id, cwd, title)
    }).finally(() => {
      const remaining = (this.writingTitles.get(id) ?? 1) - 1
      if (remaining <= 0) this.writingTitles.delete(id)
      else this.writingTitles.set(id, remaining)
      if (this.titleWrites.get(id) === task) this.titleWrites.delete(id)
    })
    this.titleWrites.set(id, task)
    return task
  }

  private async rename(id: string, title: string): Promise<void> {
    const record = this.recordOf(id)
    const trimmed = title.trim().slice(0, TITLE_LIMIT)
    if (trimmed === '') throw new AcpError('configuration', 'conversation title must not be empty')
    record.title = trimmed
    record.titlePinned = true
    this.titleSeq.set(id, (this.titleSeq.get(id) ?? 0) + 1)
    await this.writeSessionTitle(id, record.cwd, trimmed)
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
      const live = this.runtimeOf(id)
      const canReuseLive = !force && live !== undefined && !live.isClosed && !this.isTurnActive(record, live)
      if (!canReuseLive) {
        this.clearAutonomousTurn(id)
        this.clearOpenTools(id)
        this.clearPendingPermissions(id)
        this.clearPendingQuestions(id)
        this.setCancelling(slot, false)
        if (slot.lifecycle.kind !== 'hibernated') slot.lifecycle.startCancelled = true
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
        if (canReuseLive && this.runtimeOf(id) === live) {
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
      if (slot.releasePhase === 'handoff' && slot.lifecycle.kind !== 'hibernated') {
        slot.lifecycle.startCancelled = false
      }
      slot.releasePhase = undefined
      this.pruneSlotIfIdle(id)
    }
  }

  private handleExit(record: ConversationRecord, process: AcpSessionProcess, error: AcpError): void {
    if (record.released || this.runtimeOf(record.id) !== process) return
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

  private openAcpAutonomousTurn(record: ConversationRecord, wake: AcpWakeMeta, explicit: boolean): void {
    const id = record.id
    if (this.getSlot(id)?.autonomousTurn !== undefined || record.status === 'running' || record.status === 'starting') return
    this.clearIdleTimer(id)
    this.clearOpenTools(id)
    record.status = 'running'
    record.lastError = undefined
    record.stopReason = undefined
    const slot = this.slot(id)
    this.setCancelling(slot, false)
    slot.autonomousTurn = { explicit }
    void this.bridge.openTurn({
      sessionId: id, cwd: record.cwd, profileId: record.profileId, model: this.activeModelOf(record), wake,
    })
    this.bump(record, { touchTime: true, immediate: true })
    void this.persist(id)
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
    this.openAcpAutonomousTurn(record, parseAutonomousWakeMeta(data), true)
    this.scheduleAutonomousQuietSettle(record)
  }

  private maybeSettleAcpAutonomousFromPayload(
    record: ConversationRecord,
    data: Record<string, unknown> | undefined,
  ): void {
    void this.settleAutonomousTurn(record, parseAutonomousOutcome(data))
  }

  private scheduleAutonomousQuietSettle(record: ConversationRecord): void {
    const id = record.id
    const slot = this.getSlot(id)
    const active = slot?.autonomousTurn
    if (active === undefined || this.disposal !== undefined || record.status !== 'running') {
      return
    }
    if (active.quietTimer !== undefined) {
      clearTimeout(active.quietTimer)
      active.quietTimer = undefined
    }
    // Explicitly framed turns close on their end notification, process exit, or cancel. A much
    // longer idle fallback still settles one whose end notification never arrives.
    const cancelling = this.isCancelling(slot)
    if (this.hasPendingPermission(id) || this.hasPendingQuestion(id)) return
    if ((slot?.openTools?.size ?? 0) > 0) return
    const explicitIdle = active.explicit && !cancelling
    const delayMs = cancelling
      ? Math.min(this.autonomousQuietMs, 250)
      : explicitIdle ? this.explicitAutonomousQuietMs : this.autonomousQuietMs
    active.quietTimer = setTimeout(() => {
      active.quietTimer = undefined
      if (this.disposal !== undefined || this.records.get(id) !== record) return
      if (explicitIdle) {
        this.ctx.logger.warn(`acp-agents[${record.profileId}]: autonomous turn sent no end notification for ${String(delayMs)} ms; settling it`)
      }
      void this.settleAutonomousTurn(record, { kind: 'stop', reason: 'end_turn' })
    }, delayMs)
    active.quietTimer.unref?.()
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
    } else if (method === 'session/autonomous_end' || method === 'session/wake_end') {
      this.maybeSettleAcpAutonomousFromPayload(record, data)
    }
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
    if (existingAuto !== undefined) {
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
      && this.startOf(slot) === undefined
      && !this.isWaking(slot)
    ) {
      this.openAcpAutonomousTurn(record, { source: 'acp:autonomous', summary: '' }, false)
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
      return
    }

    if (kind === 'autonomous_turn_end' || kind === 'wake_turn_end') {
      this.maybeSettleAcpAutonomousFromPayload(record, update)
      return
    }

    if (
      !process.isRunning
      && this.getSlot(record.id)?.autonomousTurn === undefined
      && record.status !== 'running'
      && record.status !== 'starting'
      && isAutonomousContentUpdate(update)
    ) {
      const trigger = typeof extMeta?.trigger === 'string' && extMeta.trigger.trim() !== ''
        ? extMeta.trigger.trim()
        : undefined
      const summary = typeof extMeta?.summary === 'string' ? extMeta.summary.trim() : ''
      this.openAcpAutonomousTurn(record, {
        source: 'acp:autonomous',
        ...trigger === undefined ? {} : { trigger },
        summary,
      }, false)
    }

    this.applyUpdate(record, update)
    if (this.getSlot(record.id)?.autonomousTurn !== undefined) {
      this.scheduleAutonomousQuietSettle(record)
    }
  }

  private applySyncedTitle(record: ConversationRecord, nextTitle: string): boolean {
    if (record.title === nextTitle) return false
    record.title = nextTitle
    void this.writeSessionTitle(record.id, record.cwd, nextTitle).catch(error => {
      this.ctx.logger.warn(`acp-agents: failed to persist synced session title: ${error instanceof Error ? error.message : String(error)}`)
    })
    return true
  }

  private applyUpdate(record: ConversationRecord, update: Record<string, unknown>): void {
    const kind = update.sessionUpdate
    const decoded = decodeSessionContentUpdate(update)
    if (decoded !== undefined && decoded.kind !== 'user_text') {
      switch (decoded.kind) {
        case 'message':
          this.bridge.pushMessageDelta(record.id, decoded.text, decoded.messageId)
          return
        case 'thought':
          this.bridge.pushThoughtDelta(record.id, decoded.text)
          return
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
          return
        }
        case 'plan':
          record.plan = { entries: decoded.entries, updatedAt: Date.now() }
          this.bridge.writeTodos(record.id, decoded.entries)
          this.bump(record, { touchTime: false, immediate: true, catalog: false })
          return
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
          return
      }
    }
    switch (kind) {
      case 'config_option_update': {
        const runtime = this.runtimeOf(record.id)
        if (!runtime || this.applying.has(record)) return
        this.refreshOptions(record, runtime, true)
        this.syncBridgeModelAndContext(record)
        this.bump(record, { touchTime: false, immediate: true })
        void this.persist(record.id)
        return
      }
      case 'current_mode_update': {
        const mode = typeof update.currentModeId === 'string' ? update.currentModeId : undefined
        if (mode === undefined) return
        record.configOptions = record.configOptions.map(option =>
          option.id === 'mode' || option.category === 'mode' ? { ...option, currentValue: mode } : option)
        this.bump(record, { touchTime: false, immediate: true, catalog: false })
        void this.persist(record.id)
        return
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
        return
      }
    }
  }

  private activeModelOf(record: ConversationRecord, process?: AcpSessionProcess): string {
    const profile = this.knownProfile(record.profileId)
    const { model: option } = modelOptions(record.configOptions, profile)
    if (typeof option?.currentValue === 'string' && option.currentValue.trim() !== '') {
      return option.currentValue.trim()
    }
    const live = process ?? this.runtimeOf(record.id)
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
