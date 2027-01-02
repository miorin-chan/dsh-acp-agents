/**
 * Shared reactive store for interactive ACP session bindings (unified native
 * Hero executor seat, embedded native `InputBar`, takeover docks, and activity
 * hub).
 *
 * Uses Server-Sent Events (`/api/acp-agents/sessions/events`) for catalog and
 * binding updates, falling back to revision-checked HTTP fetches when SSE is
 * unavailable or recovering. Conversation transcripts live inside DSH native
 * `Session`s rather than this store.
 *
 * @module @miorin/dsh-acp-agents/client/session-store
 */

import { subscribeSse, type SseSubscription } from '@miorin/dsh-http-bridge/client'
import type { SessionT } from './locale.js'
import type { ModelPresetsService } from './model-presets.js'
import type {
  AcpActiveSessionService,
  AcpActiveSessionSnapshot,
} from '../lib/companion.js'
import type {
  AcpActionRequest,
  AcpConfigOption,
  AcpConfigValue,
  AcpConversationDetail,
  AcpConversationStatus,
  AcpConversationSummary,
  AcpConversationView,
  AcpDefaultMode,
  AcpHeroTarget,
  AcpModelChoice,
  AcpPendingPermission,
  AcpPendingQuestionSummary,
  AcpPromptAttachment,
  AcpQueuedPrompt,
  AcpQuestionAnswerItem,
  AcpStateView,
} from '../lib/session-protocol.js'
import { modelOptions } from '../lib/model-catalog.js'
import {
  AcpApiError,
  eventsUrl,
  loadConversation,
  loadState,
  runAction,
} from './session-api.js'

const MIN_RECONNECT_MS = 1_000
const MAX_RECONNECT_MS = 15_000
const HERO_FALLBACK_KEY = '__hero__'
const LAST_EXECUTOR_STORAGE_KEY = 'dsh.acp-agents.lastExecutor'

/** Which backend will own Turn 1 submitted from DSH's unified New Session Hero. */
export type HeroExecutorMode = AcpHeroTarget

/** Workspace-scoped defaults supplied by optional `dsh-workspace-default-preset`. */
export interface WorkspaceHeroDefaults {
  readonly defaultMode: 'native' | 'acp' | null
  readonly acpProfileId: string | null
}

/** Change event emitted by optional `dsh-workspace-default-preset`. */
export interface WorkspaceDefaultChangeEvent {
  readonly workspaceId: string
  readonly field: 'defaultMode' | 'agentPreset' | 'acpProfileId'
  readonly value: {
    readonly defaultMode?: 'native' | 'acp' | null
    readonly agentPreset?: string | null
    readonly acpProfileId?: string | null
  }
}

/** Optional `workspacePresetDefaults` Client service contract. */
export interface WorkspacePresetDefaultsLike {
  getAcpProfileId(workspaceId: string): Promise<string | null>
  getDefaults?(workspaceId: string): Promise<WorkspaceHeroDefaults>
  subscribe?(listener: (event: WorkspaceDefaultChangeEvent) => void): () => void
}

/** Per-blank-session Hero selection and draft non-model options. */
export interface BlankSessionHeroEntry {
  readonly mode?: HeroExecutorMode | undefined
  readonly explicitMode: boolean
  readonly acpProfileId?: string | undefined
  readonly explicitProfile: boolean
  readonly draftOptions: Readonly<Record<string, Readonly<Record<string, AcpConfigValue>>>>
  readonly selectionSeq: number
}

/** Active main-view session context synchronized from Hero and composer seats. */
export interface MainSessionContext {
  readonly sessionId: string | undefined
  readonly isBlank: boolean
  readonly cwd: string | undefined
  readonly workspaceId?: string | undefined
}

/** Options accepted by {@link AcpSessionStore.create}. */
export interface AcpCreateOptions {
  readonly sessionId?: string | undefined
  readonly title?: string | undefined
  readonly stagedId?: string | undefined
  readonly workspaceId?: string | undefined
  readonly attachments?: readonly AcpPromptAttachment[] | undefined
  readonly preferredOptions?: Readonly<Record<string, AcpConfigValue>> | undefined
  readonly onAccepted?: ((id: string) => void) | undefined
}

/** Optimistic local echo of a follow-up prompt whose `enqueue` RPC is still in flight. */
export interface AcpOptimisticPrompt {
  readonly requestId: string
  readonly text: string
  readonly attachmentNames: readonly string[]
}

/** Observable UI snapshot for all interactive session surfaces. */
export interface SessionStoreSnapshot {
  readonly modelPresets?: ModelPresetsService | undefined
  readonly loaded: boolean
  readonly unavailable: boolean
  readonly state: AcpStateView | undefined
  readonly active: AcpConversationView | undefined
  readonly activeId: string | undefined
  readonly activeById: Readonly<Record<string, AcpConversationView>>
  readonly drafts: Readonly<Record<string, string>>
  readonly pendingEnqueues: Readonly<Record<string, readonly AcpOptimisticPrompt[]>>
  readonly blankSessions: Readonly<Record<string, BlankSessionHeroEntry>>
  readonly workspaceDefaults: Readonly<Record<string, WorkspaceHeroDefaults>>
  readonly loadedWorkspaces: Readonly<Record<string, true>>
  readonly localLastExecutor: HeroExecutorMode | undefined
  readonly heroMode: HeroExecutorMode
  readonly heroSelectionSeq: number
  readonly heroProfileId: string | undefined
  readonly stagedFocus: { readonly profileId: string; readonly cwd: string } | undefined
  readonly heroBusy: boolean
  readonly creatingSessionId: string | undefined
  readonly heroStageBusy: boolean
  readonly heroConfigBusy: boolean
  readonly error: string | undefined
  readonly errorSeq: number
  readonly busyIds: readonly string[]
  readonly sendingIds: readonly string[]
  readonly steeringIds: readonly string[]
  readonly cancellingIds: readonly string[]
  readonly answeringPermissions: readonly string[]
  readonly answeringQuestions: readonly string[]
  readonly activityHub: boolean
}

const NATIVE_HERO_MODE: HeroExecutorMode = Object.freeze({ kind: 'native' })

const EMPTY_BLANK_ENTRY: BlankSessionHeroEntry = Object.freeze({
  explicitMode: false,
  explicitProfile: false,
  draftOptions: Object.freeze({}),
  selectionSeq: 0,
})

const EMPTY: SessionStoreSnapshot = {
  loaded: false,
  unavailable: false,
  state: undefined,
  active: undefined,
  activeId: undefined,
  activeById: {},
  drafts: {},
  pendingEnqueues: {},
  blankSessions: {},
  workspaceDefaults: {},
  loadedWorkspaces: {},
  localLastExecutor: undefined,
  heroMode: NATIVE_HERO_MODE,
  heroSelectionSeq: 0,
  heroProfileId: undefined,
  stagedFocus: undefined,
  heroBusy: false,
  creatingSessionId: undefined,
  heroStageBusy: false,
  heroConfigBusy: false,
  error: undefined,
  errorSeq: 0,
  busyIds: [],
  sendingIds: [],
  steeringIds: [],
  cancellingIds: [],
  answeringPermissions: [],
  answeringQuestions: [],
  activityHub: false,
}

function heroKeyOf(sessionId: string | undefined): string {
  return sessionId !== undefined && sessionId !== '' ? sessionId : HERO_FALLBACK_KEY
}

function readStoredLastExecutor(): HeroExecutorMode | undefined {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(LAST_EXECUTOR_STORAGE_KEY)
    if (raw === null || raw === '') return undefined
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const kind = (parsed as { kind?: unknown }).kind
    if (kind === 'native') return NATIVE_HERO_MODE
    if (kind === 'acp') {
      const profileId = (parsed as { profileId?: unknown }).profileId
      if (typeof profileId === 'string' && profileId !== '') return { kind: 'acp', profileId }
    }
    return undefined
  } catch {
    return undefined
  }
}

function writeStoredLastExecutor(mode: HeroExecutorMode): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(LAST_EXECUTOR_STORAGE_KEY, JSON.stringify(mode))
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

function sameHeroMode(left: HeroExecutorMode, right: HeroExecutorMode): boolean {
  if (left.kind !== right.kind) return false
  return left.kind === 'native' || (right.kind === 'acp' && left.profileId === right.profileId)
}

/** Web Crypto exposes randomUUID only in secure contexts. LAN clients also have getRandomValues. */
function newQueueId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function detailOf(snapshot: SessionStoreSnapshot, id: string): AcpConversationView | undefined {
  return snapshot.activeById[id] ?? (snapshot.active?.id === id ? snapshot.active : undefined)
}

/** Return the newest binding summary available for `id`. */
export function currentConversation(snapshot: SessionStoreSnapshot, id: string): AcpConversationSummary | undefined {
  const summary = snapshot.state?.conversations.find(item => item.id === id)
  const active = detailOf(snapshot, id)
  if (active === undefined) return summary
  if (summary && (summary.revision > active.revision || (summary.revision === active.revision && summary.released))) {
    return summary
  }
  return active
}

/** A first start can still establish a binding. An existing stopped conversation must already have one. */
function readOnlyHint(
  snapshot: SessionStoreSnapshot,
  conversation: AcpConversationSummary,
): 'missingSessionHint' | 'profileMissingHint' | 'noLoadSessionHint' | 'resumeFailedHint' | 'handoffStorageHint' | undefined {
  if (conversation.handoffPending) return 'handoffStorageHint'
  const stopped = !conversation.live && conversation.status !== 'starting'
  if (stopped && !conversation.hasSession) return 'missingSessionHint'
  if (snapshot.state && !snapshot.state.profiles.some(profile => profile.id === conversation.profileId)) return 'profileMissingHint'
  if (stopped && conversation.canLoadSession === false) return 'noLoadSessionHint'
  if (stopped && conversation.status === 'error') return 'resumeFailedHint'
  return undefined
}

/** A failed wake requires an explicit retry before messages can be sent. */
export function canWakeConversation(snapshot: SessionStoreSnapshot, conversation: AcpConversationSummary): boolean {
  const hint = readOnlyHint(snapshot, conversation)
  return hint === undefined || hint === 'resumeFailedHint'
}

/** The catalog can announce a new request before the focused stream delivers its form. */
export function hasPendingInteraction(view: AcpConversationView): boolean {
  return view.pendingPermission || view.pendingQuestion
    || view.pendingPermissionRequests.length > 0 || view.pendingQuestionRequests.length > 0
}

export function canSteerConversation(view: AcpConversationView, cancelling: boolean): boolean {
  return view.status === 'running' && view.live && view.canSteer === true && !cancelling && !hasPendingInteraction(view)
}

function resolveConversationView(summary: AcpConversationSummary, detail: AcpConversationView | undefined): AcpConversationView {
  if (detail === undefined) {
    return {
      ...summary,
      createdAt: summary.updatedAt,
      configOptions: [],
      pendingPermissionRequests: [],
      pendingQuestionRequests: [],
    }
  }
  if (summary.revision <= detail.revision) return detail
  const usage = summary.usage ?? detail.usage
  return {
    ...summary,
    createdAt: detail.createdAt,
    ...detail.lastError === undefined ? {} : { lastError: detail.lastError },
    configOptions: detail.configOptions,
    ...summary.live && detail.modeFallback !== undefined ? { modeFallback: detail.modeFallback } : {},
    ...summary.queue && summary.queue.revision === detail.queue?.revision && detail.queuedPrompts
      ? { queuedPrompts: detail.queuedPrompts } : {},
    ...usage === undefined ? {} : { usage },
    ...detail.plan === undefined ? {} : { plan: detail.plan },
    pendingPermissionRequests: summary.pendingPermission ? detail.pendingPermissionRequests : [],
    pendingQuestionRequests: summary.pendingQuestion ? detail.pendingQuestionRequests : [],
  }
}

/** Keep the editor, its native input lock and the recovery banner on the same revision. */
export function readConversationState(snapshot: SessionStoreSnapshot, session: string | AcpConversationSummary) {
  const summary = typeof session === 'string' ? currentConversation(snapshot, session) : session
  if (!summary || summary.released) return undefined
  const view = resolveConversationView(summary, detailOf(snapshot, summary.id))
  if (view.released) return undefined
  return { view, readOnlyHint: readOnlyHint(snapshot, view) }
}

/** Resolve the ACP profile that a blank session would use when entering or switching to ACP. */
export function resolveAcpProfileForBlank(
  snapshot: SessionStoreSnapshot,
  sessionId?: string,
  workspaceId?: string,
): string | undefined {
  const profiles = snapshot.state?.profiles ?? []
  if (profiles.length === 0) return undefined
  const entry = snapshot.blankSessions[heroKeyOf(sessionId)]
  if (entry?.explicitProfile && entry.acpProfileId !== undefined && profiles.some(p => p.id === entry.acpProfileId)) {
    return entry.acpProfileId
  }
  const ws = workspaceId !== undefined && workspaceId !== '' ? snapshot.workspaceDefaults[workspaceId] : undefined
  if (ws?.acpProfileId && profiles.some(p => p.id === ws.acpProfileId)) {
    return ws.acpProfileId
  }
  const globalMode: AcpDefaultMode = snapshot.state?.defaultMode ?? 'native'
  const last = snapshot.localLastExecutor ?? snapshot.state?.lastExecutor
  if (globalMode === 'last' && last?.kind === 'acp' && profiles.some(p => p.id === last.profileId)) {
    return last.profileId
  }
  const globalProfileId = snapshot.state?.defaultProfileId
  if (globalProfileId !== undefined && profiles.some(p => p.id === globalProfileId)) {
    return globalProfileId
  }
  return profiles[0]?.id
}

/** Resolve the effective Hero executor mode for a blank session, respecting staged focus and defaults. */
export function resolveHeroModeForBlank(
  snapshot: SessionStoreSnapshot,
  sessionId?: string,
  workspaceId?: string,
): HeroExecutorMode {
  const profiles = snapshot.state?.profiles ?? []
  if (snapshot.unavailable || profiles.length === 0) return NATIVE_HERO_MODE
  if (
    snapshot.stagedFocus !== undefined
    && snapshot.stagedFocus.profileId !== ''
    && profiles.some(p => p.id === snapshot.stagedFocus?.profileId)
  ) {
    return { kind: 'acp', profileId: snapshot.stagedFocus.profileId }
  }
  const entry = snapshot.blankSessions[heroKeyOf(sessionId)]
  if (entry?.explicitMode && entry.mode !== undefined) {
    if (entry.mode.kind === 'native') return NATIVE_HERO_MODE
    if (entry.explicitProfile) return entry.mode
    const profileId = resolveAcpProfileForBlank(snapshot, sessionId, workspaceId)
    return profileId !== undefined ? { kind: 'acp', profileId } : NATIVE_HERO_MODE
  }
  const ws = workspaceId !== undefined && workspaceId !== '' ? snapshot.workspaceDefaults[workspaceId] : undefined
  let desiredKind: 'native' | 'acp'
  if (ws?.defaultMode === 'native' || ws?.defaultMode === 'acp') {
    desiredKind = ws.defaultMode
  } else {
    const globalMode: AcpDefaultMode = snapshot.state?.defaultMode ?? 'native'
    const last = snapshot.localLastExecutor ?? snapshot.state?.lastExecutor
    desiredKind = globalMode === 'acp' ? 'acp' : globalMode === 'last' ? (last?.kind ?? 'native') : 'native'
  }
  if (desiredKind !== 'acp') return NATIVE_HERO_MODE
  const profileId = resolveAcpProfileForBlank(snapshot, sessionId, workspaceId)
  return profileId !== undefined ? { kind: 'acp', profileId } : NATIVE_HERO_MODE
}

/** Resolve the selection generation for a blank session (used to gate Hero `autoLoad`). */
export function resolveHeroSelectionSeq(snapshot: SessionStoreSnapshot, sessionId?: string): number {
  return snapshot.blankSessions[heroKeyOf(sessionId)]?.selectionSeq ?? 0
}

/** Resolve the effective Hero executor mode, honoring a temporary staged-client focus. */
export function effectiveHeroMode(snapshot: SessionStoreSnapshot): HeroExecutorMode {
  if (snapshot.stagedFocus !== undefined && snapshot.stagedFocus.profileId !== '') {
    return { kind: 'acp', profileId: snapshot.stagedFocus.profileId }
  }
  return snapshot.heroMode
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function omitRecordKey<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

const INACTIVE_SESSION_SNAPSHOT: AcpActiveSessionSnapshot = Object.freeze({
  panelActive: false,
  view: 'none',
})

function sameActiveSessionSnapshot(
  left: AcpActiveSessionSnapshot,
  right: AcpActiveSessionSnapshot,
): boolean {
  return left.panelActive === right.panelActive
    && left.view === right.view
    && left.conversationId === right.conversationId
    && left.profileId === right.profileId
    && left.cwd === right.cwd
    && left.acpSessionId === right.acpSessionId
    && left.status === right.status
    && left.live === right.live
}

interface WatchedConversation {
  refs: number
  detail: AcpConversationView | undefined
  request: AbortController | undefined
}

/** Shared store backing unified Hero mode, embedded native composer controls, docks, and activity hub. */
export class AcpSessionStore {
  private snapshot = EMPTY
  private activeSessionSnapshot: AcpActiveSessionSnapshot = INACTIVE_SESSION_SNAPSHOT
  private mainSessionContext: MainSessionContext = {
    sessionId: undefined,
    isBlank: false,
    cwd: undefined,
    workspaceId: undefined,
  }
  private readonly listeners = new Set<() => void>()
  private readonly activeSessionListeners = new Set<() => void>()
  private readonly blankSessionWorkspaces = new Map<string, string>()
  private readonly workspaceLoads = new Map<string, Promise<void>>()
  private workspaceDefaultsProvider: WorkspacePresetDefaultsLike | undefined
  private unsubWorkspaceDefaults: (() => void) | undefined
  private totalRefs = 0
  private readonly watched = new Map<string, WatchedConversation>()
  private streamSubscription: SseSubscription | undefined
  private streamKey: string | undefined
  private streamConnected = false
  private stateRequest: AbortController | undefined
  private visibilityBound = false
  private disposed = false
  private lastHeroAutoLoadKey: string | undefined

  constructor(
    private readonly refreshNativeSessions?: () => Promise<void>,
    private readonly syncNativeDraft?: (id: string, text: string) => void,
    private readonly t?: SessionT,
  ) {
    const stored = readStoredLastExecutor()
    if (stored !== undefined) {
      this.snapshot = { ...this.snapshot, localLastExecutor: stored }
    }
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  readonly getSnapshot = (): SessionStoreSnapshot => this.snapshot

  /** Reactive companion service exposing the currently focused ACP view snapshot. */
  readonly activeSessionService: AcpActiveSessionService = {
    getSnapshot: () => this.activeSessionSnapshot,
    getAgentRoster: () => {
      const { profiles = [], defaultProfileId, defaultMode } = this.snapshot.state ?? {}
      return {
        profiles,
        defaultProfileId,
        ...defaultMode === undefined ? {} : { defaultMode },
      }
    },
    getHeroTarget: () => {
      const mode = this.resolveHeroMode(this.mainSessionContext.sessionId, this.mainSessionContext.workspaceId)
      if (!this.disposed && !this.snapshot.unavailable && mode.kind === 'acp'
        && this.snapshot.state?.profiles.some(p => p.id === mode.profileId)) return { ...mode }
      return { kind: 'native' }
    },
    subscribe: (listener: () => void) => {
      this.activeSessionListeners.add(listener)
      return () => {
        this.activeSessionListeners.delete(listener)
      }
    },
  }

  /** Whether `id` is currently owned by an unreleased ACP conversation binding. */
  isAcpOwned(id: string | undefined): boolean {
    if (!id || this.disposed || this.snapshot.unavailable) return false
    const conv = currentConversation(this.snapshot, id)
    return conv !== undefined && !conv.released
  }

  /** Return the latest synchronized main-view session context. */
  getMainSessionContext(): MainSessionContext {
    return this.mainSessionContext
  }

  /** Resolve the effective Hero mode for the given blank session and workspace. */
  resolveHeroMode(sessionId?: string, workspaceId?: string): HeroExecutorMode {
    return resolveHeroModeForBlank(this.snapshot, sessionId, workspaceId)
  }

  /** Whether workspace defaults for `workspaceId` are known (or no provider is installed). */
  isWorkspaceDefaultsReady(workspaceId?: string): boolean {
    if (workspaceId === undefined || workspaceId === '') return true
    if (this.workspaceDefaultsProvider === undefined) return true
    return this.snapshot.loadedWorkspaces[workspaceId] === true
  }

  /** Bind the optional `workspacePresetDefaults` Client service and keep blank sessions synced. */
  bindWorkspaceDefaults(provider: WorkspacePresetDefaultsLike | undefined): () => void {
    this.unsubWorkspaceDefaults?.()
    this.unsubWorkspaceDefaults = undefined
    this.workspaceDefaultsProvider = provider
    if (provider === undefined) return () => {}
    if (typeof provider.subscribe === 'function') {
      this.unsubWorkspaceDefaults = provider.subscribe(event => {
        if (this.disposed) return
        const prev = this.snapshot.workspaceDefaults[event.workspaceId] ?? { defaultMode: null, acpProfileId: null }
        const nextDefaults: WorkspaceHeroDefaults = {
          defaultMode: event.value.defaultMode === undefined ? prev.defaultMode : event.value.defaultMode,
          acpProfileId: event.value.acpProfileId === undefined ? prev.acpProfileId : event.value.acpProfileId,
        }
        const nextBlankSessions: Record<string, BlankSessionHeroEntry> = { ...this.snapshot.blankSessions }
        for (const [blankId, wsId] of this.blankSessionWorkspaces) {
          if (wsId !== event.workspaceId) continue
          const existing = nextBlankSessions[blankId]
          if (existing === undefined) continue
          if (event.field === 'defaultMode') {
            nextBlankSessions[blankId] = {
              ...existing,
              explicitMode: false,
              mode: undefined,
              selectionSeq: existing.selectionSeq + 1,
            }
          } else if (event.field === 'acpProfileId') {
            nextBlankSessions[blankId] = {
              ...existing,
              explicitProfile: false,
              acpProfileId: undefined,
              selectionSeq: existing.selectionSeq + 1,
            }
          }
        }
        this.update({
          workspaceDefaults: { ...this.snapshot.workspaceDefaults, [event.workspaceId]: nextDefaults },
          loadedWorkspaces: { ...this.snapshot.loadedWorkspaces, [event.workspaceId]: true },
          blankSessions: nextBlankSessions,
        })
      })
    }
    return () => {
      if (this.workspaceDefaultsProvider !== provider) return
      this.unsubWorkspaceDefaults?.()
      this.unsubWorkspaceDefaults = undefined
      this.workspaceDefaultsProvider = undefined
    }
  }

  /** Fetch workspace defaults once (or force-refresh when a provider lacks `subscribe`). */
  async ensureWorkspaceDefaults(
    workspaceId: string | undefined,
    fallbackProvider?: WorkspacePresetDefaultsLike,
    force = false,
  ): Promise<void> {
    if (this.disposed || workspaceId === undefined || workspaceId === '') return
    const provider = this.workspaceDefaultsProvider ?? fallbackProvider
    if (provider === undefined) return
    if (!force && this.snapshot.loadedWorkspaces[workspaceId] === true && typeof provider.subscribe === 'function') return
    const inflight = this.workspaceLoads.get(workspaceId)
    if (inflight !== undefined) return inflight
    let load!: Promise<void>
    load = (async () => {
      try {
        const fetched: WorkspaceHeroDefaults = typeof provider.getDefaults === 'function'
          ? await provider.getDefaults(workspaceId)
          : { defaultMode: null, acpProfileId: await provider.getAcpProfileId(workspaceId) }
        if (this.disposed) return
        const nextDefaults: WorkspaceHeroDefaults = {
          defaultMode: fetched.defaultMode === 'native' || fetched.defaultMode === 'acp' ? fetched.defaultMode : null,
          acpProfileId: typeof fetched.acpProfileId === 'string' && fetched.acpProfileId !== '' ? fetched.acpProfileId : null,
        }
        this.update({
          workspaceDefaults: { ...this.snapshot.workspaceDefaults, [workspaceId]: nextDefaults },
          loadedWorkspaces: { ...this.snapshot.loadedWorkspaces, [workspaceId]: true },
        })
      } catch {
        if (this.disposed) return
        if (this.snapshot.loadedWorkspaces[workspaceId] !== true) {
          this.update({
            loadedWorkspaces: { ...this.snapshot.loadedWorkspaces, [workspaceId]: true },
          })
        }
      } finally {
        if (this.workspaceLoads.get(workspaceId) === load) this.workspaceLoads.delete(workspaceId)
      }
    })()
    this.workspaceLoads.set(workspaceId, load)
    return load
  }

  /** Retain the store while a UI surface is mounted. */
  start(_unusedHeroActive = false): () => void {
    if (this.disposed) return () => {}
    this.totalRefs += 1
    if (this.totalRefs === 1) {
      this.bindVisibility()
      void this.refreshState()
    }
    this.syncStream()

    let released = false
    return () => {
      if (released) return
      released = true
      this.totalRefs = Math.max(0, this.totalRefs - 1)
      if (this.totalRefs === 0) {
        this.stop()
      } else {
        this.syncStream()
      }
    }
  }

  /**
   * Observe full binding details (`configOptions`, `usage`, `plan`, pending
   * permissions/questions) while an ACP-owned conversation surface is mounted.
   * Ref-counted per conversation so split panes never cancel or clobber each other.
   */
  watchConversation(id: string): () => void {
    if (this.disposed || id === '') return () => {}
    this.totalRefs += 1
    let entry = this.watched.get(id)
    const isFirstForId = entry === undefined
    if (entry === undefined) {
      entry = { refs: 1, detail: undefined, request: undefined }
      this.watched.set(id, entry)
    } else {
      entry.refs += 1
    }
    if (this.totalRefs === 1) {
      this.bindVisibility()
      void this.refreshState()
    }
    const switched = this.snapshot.activeId !== id
    if (switched) {
      this.update({ activeId: id, active: entry.detail })
    }
    if (!this.snapshot.unavailable && (isFirstForId || entry.detail === undefined)) {
      void this.refreshConversation(id, isFirstForId)
    }
    this.syncStream()

    let released = false
    return () => {
      if (released) return
      released = true
      this.totalRefs = Math.max(0, this.totalRefs - 1)
      const current = this.watched.get(id)
      let removed = false
      if (current !== undefined) {
        current.refs -= 1
        if (current.refs <= 0) {
          current.request?.abort()
          current.request = undefined
          this.watched.delete(id)
          removed = true
        }
      }
      if (removed) {
        const nextActiveById = omitRecordKey(this.snapshot.activeById, id)
        if (this.snapshot.activeId === id) {
          const nextId = this.watched.keys().next().value
          const nextDetail = nextId !== undefined ? this.watched.get(nextId)?.detail : undefined
          this.update({ activeId: nextId, active: nextDetail, activeById: nextActiveById })
          if (nextId !== undefined && !this.snapshot.unavailable && nextDetail === undefined) {
            void this.refreshConversation(nextId)
          }
        } else if (nextActiveById !== this.snapshot.activeById) {
          this.update({ activeById: nextActiveById })
        }
      }
      if (this.totalRefs === 0) {
        this.stop()
      } else {
        this.syncStream()
      }
    }
  }

  /** Tear down all streams, timers, and listeners when the client bundle unloads. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.totalRefs = 0
    this.blankSessionWorkspaces.clear()
    this.workspaceLoads.clear()
    this.unsubWorkspaceDefaults?.()
    this.unsubWorkspaceDefaults = undefined
    this.workspaceDefaultsProvider = undefined
    this.lastHeroAutoLoadKey = undefined
    this.mainSessionContext = { sessionId: undefined, isBlank: false, cwd: undefined, workspaceId: undefined }
    this.stop()
    this.watched.clear()
    this.syncActiveSessionSnapshot()
    this.listeners.clear()
    this.activeSessionListeners.clear()
  }

  /** Re-read catalog state and all watched binding metadata manually. */
  async refresh(): Promise<void> {
    if (this.disposed) return
    if (this.snapshot.unavailable) this.update({ unavailable: false })
    await this.refreshState(true)
    if (!this.snapshot.unavailable && this.watched.size > 0) {
      await Promise.all([...this.watched.keys()].map(id => this.refreshConversation(id, true)))
    }
  }

  /** Apply live plugin-settings changes without reloading the bundle. */
  notifySettingsChanged(sessionsEnabled: boolean): void {
    if (this.disposed) return
    if (!sessionsEnabled) {
      this.closeStream()
      this.stateRequest?.abort()
      this.stateRequest = undefined
      this.abortWatchedRequests(true)
      this.lastHeroAutoLoadKey = undefined
      this.update({
        loaded: true,
        unavailable: true,
        error: undefined,
        state: undefined,
        active: undefined,
        activeById: {},
        stagedFocus: undefined,
        answeringPermissions: [],
        answeringQuestions: [],
      })
      return
    }
    if (this.totalRefs > 0) {
      void this.refresh()
    } else if (this.snapshot.unavailable) {
      this.update({ unavailable: false, error: undefined })
    }
  }

  setDraft(id: string, text: string, syncNative = true): void {
    if ((this.snapshot.drafts[id] ?? '') === text) return
    const next = text === ''
      ? omitRecordKey(this.snapshot.drafts, id)
      : { ...this.snapshot.drafts, [id]: text }
    this.update({ drafts: next })
    if (syncNative) this.syncNativeDraft?.(id, text)
  }

  private recordLastExecutor(mode: HeroExecutorMode): void {
    writeStoredLastExecutor(mode)
    if ((this.snapshot.state?.defaultMode ?? 'native') === 'last') {
      void runAction({ action: 'hero_select', target: mode }, new AbortController().signal).catch(() => {})
    }
  }

  setHeroMode(
    mode: HeroExecutorMode,
    options?: {
      readonly sessionId?: string | undefined
      readonly workspaceId?: string | undefined
      readonly userInitiated?: boolean | undefined
    },
  ): void {
    const targetSessionId = options?.sessionId ?? this.mainSessionContext.sessionId
    const targetWorkspaceId = options?.workspaceId ?? this.mainSessionContext.workspaceId
    const key = heroKeyOf(targetSessionId)
    const prevEntry = this.snapshot.blankSessions[key] ?? EMPTY_BLANK_ENTRY
    const prevMode = resolveHeroModeForBlank(this.snapshot, targetSessionId, targetWorkspaceId)
    const modeChanged = !sameHeroMode(prevMode, mode)
    const staged = this.snapshot.state?.staged
    const { cwd } = this.mainSessionContext
    // Keep warm staged clients alive across ACP <-> native tab switches; only tear
    // down when switching to a different ACP profile or a mismatched directory.
    if (
      mode.kind === 'acp'
      && staged !== undefined
      && (staged.profileId !== mode.profileId || (cwd !== undefined && cwd !== '' && staged.cwd !== cwd))
    ) {
      void this.unstageHero(staged.id)
    }
    const nextAcpProfileId = mode.kind === 'acp'
      ? mode.profileId
      : (prevEntry.acpProfileId ?? resolveAcpProfileForBlank(this.snapshot, targetSessionId, targetWorkspaceId))
    const nextEntry: BlankSessionHeroEntry = {
      mode,
      explicitMode: true,
      acpProfileId: nextAcpProfileId,
      explicitProfile: mode.kind === 'acp' ? true : prevEntry.explicitProfile,
      draftOptions: prevEntry.draftOptions,
      selectionSeq: modeChanged ? prevEntry.selectionSeq + 1 : prevEntry.selectionSeq,
    }
    const recordLocal = options?.userInitiated === true
    if (recordLocal) {
      this.recordLastExecutor(mode)
    }
    this.update({
      blankSessions: { ...this.snapshot.blankSessions, [key]: nextEntry },
      stagedFocus: undefined,
      ...recordLocal ? { localLastExecutor: mode } : {},
    })
  }

  /** Transfer a blank session's Hero executor selection and draft options when switching workspaces on Hero. */
  transferHeroSession(fromSessionId: string, toSessionId: string, fromWorkspaceId?: string): void {
    if (this.disposed || fromSessionId === '' || toSessionId === '' || fromSessionId === toSessionId) return
    const fromKey = heroKeyOf(fromSessionId)
    const toKey = heroKeyOf(toSessionId)
    const fromEntry = this.snapshot.blankSessions[fromKey]
    const effectiveMode = resolveHeroModeForBlank(this.snapshot, fromSessionId, fromWorkspaceId)
    const draftOptions = fromEntry?.draftOptions ?? {}
    if (
      effectiveMode.kind !== 'acp'
      && !fromEntry?.explicitMode
      && !fromEntry?.explicitProfile
      && Object.keys(draftOptions).length === 0
    ) {
      return
    }
    const acpProfileId = effectiveMode.kind === 'acp'
      ? effectiveMode.profileId
      : (fromEntry?.acpProfileId ?? resolveAcpProfileForBlank(this.snapshot, fromSessionId, fromWorkspaceId))
    const prevTo = this.snapshot.blankSessions[toKey]
    const nextTo: BlankSessionHeroEntry = {
      mode: effectiveMode,
      explicitMode: true,
      acpProfileId,
      explicitProfile: acpProfileId !== undefined && (effectiveMode.kind === 'acp' || fromEntry?.explicitProfile === true),
      draftOptions,
      selectionSeq: (prevTo?.selectionSeq ?? 0) + 1,
    }
    this.update({
      blankSessions: { ...this.snapshot.blankSessions, [toKey]: nextTo },
    })
  }

  /** Record a temporary non-model Hero draft option (`mode`, extra options) for a blank session and profile. */
  setHeroDraftOption(
    sessionId: string | undefined,
    profileId: string,
    optionId: string,
    value: AcpConfigValue,
  ): void {
    if (this.disposed || profileId === '' || optionId === '') return
    const key = heroKeyOf(sessionId)
    const prevEntry = this.snapshot.blankSessions[key] ?? EMPTY_BLANK_ENTRY
    const prevProfileDraft = prevEntry.draftOptions[profileId] ?? {}
    if (prevProfileDraft[optionId] === value) return
    const nextEntry: BlankSessionHeroEntry = {
      ...prevEntry,
      draftOptions: {
        ...prevEntry.draftOptions,
        [profileId]: { ...prevProfileDraft, [optionId]: value },
      },
    }
    this.update({
      blankSessions: { ...this.snapshot.blankSessions, [key]: nextEntry },
    })
  }

  /**
   * Claim the single automatic Hero preload budget for `key` (`sessionId`,
   * selection generation, `profileId`, `cwd`), preventing retry loops after
   * cancellation, close, failure, or process exit.
   */
  claimHeroAutoLoad(key: string): boolean {
    if (this.disposed || this.lastHeroAutoLoadKey === key) return false
    this.lastHeroAutoLoadKey = key
    return true
  }

  /** Synchronize the current main-view session id, blank flag, workspace id, and working directory. */
  setMainSessionContext(next: MainSessionContext): void {
    if (this.disposed) return
    const cleanId = next.sessionId !== undefined && next.sessionId !== '' ? next.sessionId : undefined
    const cleanCwd = next.cwd !== undefined && next.cwd !== '' ? next.cwd : undefined
    const cleanWorkspaceId = next.workspaceId !== undefined && next.workspaceId !== '' ? next.workspaceId : undefined
    if (
      this.mainSessionContext.sessionId === cleanId
      && this.mainSessionContext.isBlank === next.isBlank
      && this.mainSessionContext.cwd === cleanCwd
      && this.mainSessionContext.workspaceId === cleanWorkspaceId
    ) {
      return
    }
    const prev = this.mainSessionContext
    this.mainSessionContext = {
      sessionId: cleanId,
      isBlank: next.isBlank,
      cwd: cleanCwd,
      workspaceId: cleanWorkspaceId,
    }
    if (next.isBlank && cleanId !== undefined && cleanWorkspaceId !== undefined) {
      this.blankSessionWorkspaces.set(cleanId, cleanWorkspaceId)
    }

    // The exact blank session transitioned to a started conversation.
    if (prev.sessionId !== undefined && prev.sessionId === cleanId && prev.isBlank && !next.isBlank) {
      this.blankSessionWorkspaces.delete(cleanId)
      const nextBlankSessions = omitRecordKey(this.snapshot.blankSessions, cleanId)
      const startedNative = !this.isAcpOwned(cleanId)
      if (startedNative) {
        this.recordLastExecutor(NATIVE_HERO_MODE)
        const staged = this.snapshot.state?.staged
        if (staged !== undefined && (prev.cwd === undefined || staged.cwd === prev.cwd)) {
          void this.unstageHero(staged.id)
        }
      }
      this.update({
        blankSessions: nextBlankSessions,
        stagedFocus: undefined,
        ...startedNative ? { localLastExecutor: NATIVE_HERO_MODE } : {},
      })
      return
    }

    if (next.isBlank && cleanCwd !== undefined) {
      const activeMode = resolveHeroModeForBlank(this.snapshot, cleanId, cleanWorkspaceId)
      const staged = this.snapshot.state?.staged
      if (activeMode.kind === 'acp' && staged !== undefined && staged.profileId === activeMode.profileId && staged.cwd !== cleanCwd) {
        const profile = this.snapshot.state?.profiles.find(p => p.id === activeMode.profileId)
        if (profile?.autoLoad !== true) {
          void this.unstageHero(staged.id)
        }
      }
    }

    this.update({})
  }

  /** Temporarily point Hero at a live preloaded ACP client. */
  focusStagedHero(profileId: string, cwd: string): void {
    if (profileId === '' || cwd === '') return
    const current = this.snapshot.stagedFocus
    if (current?.profileId === profileId && current.cwd === cwd) return
    this.update({ stagedFocus: { profileId, cwd } })
  }

  /** Explicitly pre-load an ACP client on the Hero page to inspect and configure options before sending. */
  async stageHero(
    profileId: string,
    cwd: string,
    preferredOptions?: Readonly<Record<string, AcpConfigValue>>,
  ): Promise<boolean> {
    if (profileId === '' || cwd === '') return false
    this.update({ heroStageBusy: true, error: undefined })
    try {
      await runAction({
        action: 'stage',
        profileId,
        cwd,
        ...preferredOptions === undefined || Object.keys(preferredOptions).length === 0 ? {} : { preferredOptions },
      }, new AbortController().signal)
      if (!this.hasLiveStream) await this.refreshState(true)
      return true
    } catch (error) {
      this.update({ error: messageOf(error) })
      return false
    } finally {
      this.update({ heroStageBusy: false })
    }
  }

  /** Close any pre-loaded ACP client staged on the Hero page. */
  async unstageHero(id?: string): Promise<void> {
    try {
      this.update({ error: undefined })
      await runAction({ action: 'unstage', ...id === undefined ? {} : { id } }, new AbortController().signal)
      if (!this.hasLiveStream) await this.refreshState(true)
    } catch (error) {
      this.update({ error: messageOf(error) })
    }
  }

  async setHeroConfig(
    id: string,
    optionId: string,
    value: AcpConfigValue,
    context?: { readonly sessionId?: string | undefined; readonly profileId?: string | undefined },
  ): Promise<void> {
    if (context?.profileId !== undefined) {
      const profile = this.snapshot.state?.profiles.find(p => p.id === context.profileId)
      const options = this.snapshot.state?.staged?.id === id ? this.snapshot.state.staged.configOptions : []
      const { model, effort } = modelOptions(options, profile)
      if (optionId !== model?.id && optionId !== effort?.id) {
        this.setHeroDraftOption(context.sessionId, context.profileId, optionId, value)
      }
    }
    await this.configure({ action: 'stage_config', id, optionId, value }).catch(error => this.handleFailure(error))
  }

  async setOfflineProfileConfig(profileId: string, optionId: string, value: AcpConfigValue): Promise<void> {
    if (this.disposed || this.snapshot.heroBusy || this.snapshot.heroConfigBusy) return
    this.update({ heroConfigBusy: true, error: undefined })
    try {
      await runAction({ action: 'profile_config', profileId, optionId, value }, new AbortController().signal)
      if (!this.hasLiveStream) await this.refreshState(true)
    } catch (error) {
      this.handleFailure(error)
    } finally {
      this.update({ heroConfigBusy: false })
    }
  }

  async applyOfflineModel(profileId: string, choice: AcpModelChoice): Promise<void> {
    if (this.disposed || this.snapshot.heroBusy || this.snapshot.heroConfigBusy) {
      throw new Error(this.t?.('modelConfigPending') ?? 'ACP configuration is in progress')
    }
    this.update({ heroConfigBusy: true, error: undefined })
    try {
      await runAction({
        action: 'profile_model',
        profileId,
        model: choice.model,
        ...choice.effort === undefined ? {} : { effort: choice.effort },
      }, new AbortController().signal)
      if (!this.hasLiveStream) await this.refreshState(true)
    } finally {
      this.update({ heroConfigBusy: false })
    }
  }

  async applyModel(action: 'config_model' | 'stage_config_model', id: string, choice: AcpModelChoice): Promise<void> {
    // Send a single operation, even when the choice matches the current, conflicted values.
    const { model, effort } = choice
    await this.configure({ action, id, model, ...effort === undefined ? {} : { effort } })
  }

  async confirmConfig(action: 'config_confirm' | 'stage_config_confirm', id: string): Promise<void> {
    await this.configure({ action, id }).catch(error => this.handleFailure(error))
  }

  private async configure(request: Extract<AcpActionRequest, {
    action: 'config' | 'stage_config' | 'config_model' | 'stage_config_model' | 'config_confirm' | 'stage_config_confirm'
  }>): Promise<void> {
    const { id } = request
    const staged = request.action.startsWith('stage_')
    const state = this.snapshot
    const blocked = staged
      ? state.heroBusy || state.heroConfigBusy || state.state?.staged?.id !== id || state.state.staged.status !== 'ready'
      : !this.canPrompt(id) || state.busyIds.includes(id) || state.sendingIds.includes(id) || state.steeringIds.includes(id)
    if (this.disposed || blocked) {
      const pending = staged ? state.heroConfigBusy : state.busyIds.includes(id)
      throw new Error(this.t?.(pending ? 'modelConfigPending' : 'queueChanged'))
    }
    const run = async () => {
      this.clearError()
      try {
        await runAction(request, new AbortController().signal)
      } finally {
        // A rejected effort may have changed the model. Fetch both values on failure too if SSE is down.
        if (!this.hasLiveStream) await this.refresh()
      }
    }
    if (!staged) return this.withBusyId('busyIds', id, run)
    this.update({ heroConfigBusy: true })
    try {
      await run()
    } finally {
      this.update({ heroConfigBusy: false })
    }
  }

  /** Send a message in an ACP-owned conversation; clears legacy text draft only on success. */
  async send(
    text: string,
    id = this.snapshot.activeId,
    attachments?: readonly AcpPromptAttachment[],
  ): Promise<boolean> {
    return this.dispatchPrompt('prompt', text, id, attachments)
  }

  /** Steer a running ACP turn with a mid-turn follow-up; clears legacy text draft only on success. */
  async steer(
    text: string,
    id = this.snapshot.activeId,
    attachments?: readonly AcpPromptAttachment[],
  ): Promise<boolean> {
    return this.dispatchPrompt('steer', text, id, attachments)
  }

  private async dispatchPrompt(
    action: 'prompt' | 'steer',
    text: string,
    id = this.snapshot.activeId,
    attachments?: readonly AcpPromptAttachment[],
  ): Promise<boolean> {
    const trimmed = text.trim()
    const hasAttachments = attachments !== undefined && attachments.length > 0
    const field = action === 'prompt' ? 'sendingIds' : 'steeringIds'
    if (!id || (!trimmed && !hasAttachments) || !this.canSend(id) || this.snapshot[field].includes(id)) return false
    this.update({ error: undefined })
    return this.withBusyId(field, id, async () => {
      try {
        await runAction({
          action,
          id,
          text: trimmed,
          ...hasAttachments ? { attachments } : {},
        }, new AbortController().signal)
        if (this.snapshot.drafts[id]?.trim() === trimmed) this.setDraft(id, '')
        if (!this.hasLiveStream) await this.refresh()
        return true
      } catch (error) {
        this.handleFailure(error)
        return false
      }
    })
  }

  /** Return success only after the Host has accepted the complete follow-up, including attachments. */
  async enqueue(
    text: string,
    id = this.snapshot.activeId,
    attachments?: readonly AcpPromptAttachment[],
  ): Promise<boolean> {
    const trimmed = text.trim()
    if (!id || (!trimmed && !attachments?.length) || !this.canSend(id) || this.snapshot.sendingIds.includes(id)) return false
    const target = currentConversation(this.snapshot, id)
    if (!target) return false
    if (target.status !== 'running' && target.status !== 'starting') {
      const normalIdle = target.status === 'idle'
        && (!target.stopReason || target.stopReason === 'end_turn')
        && (target.queue?.count ?? 0) === 0
        && !target.pendingPermission
        && !target.pendingQuestion
        && !target.cancelling
        && !this.snapshot.cancellingIds.includes(id)
      if (!normalIdle) return false
      return this.send(text, id, attachments)
    }
    const itemId = newQueueId()
    const optimistic: AcpOptimisticPrompt = {
      requestId: itemId,
      text: trimmed,
      attachmentNames: attachments?.map(a => a.name || (a.type === 'image' ? a.mediaType : 'file')) ?? [],
    }
    return this.withBusyId('sendingIds', id, async () => {
      const existingPending = this.snapshot.pendingEnqueues[id] ?? []
      this.update({
        error: undefined,
        pendingEnqueues: { ...this.snapshot.pendingEnqueues, [id]: [...existingPending, optimistic] },
      })
      try {
        await runAction({
          action: 'enqueue', id, itemId, text: trimmed, profileId: target.profileId, remoteId: target.acpSessionId ?? null,
          ...attachments?.length ? { attachments } : {},
        }, new AbortController().signal)
      } catch (error) {
        // A lost receipt can arrive after the queue echo. Never resubmit on a transport error.
        if (!(error instanceof AcpApiError)) await this.refresh()
        if (!readConversationState(this.snapshot, id)?.view.queuedPrompts?.some(item => item.id === itemId)) {
          this.handleFailure(error)
          return false
        }
      } finally {
        this.removePendingEnqueue(id, itemId)
      }
      if (this.snapshot.drafts[id]?.trim() === trimmed) this.setDraft(id, '')
      if (!this.hasLiveStream) await this.refresh()
      return true
    })
  }

  async updateQueued(item: AcpQueuedPrompt, text: string, id: string): Promise<boolean> {
    if (!this.canMutate(id) || item.state === 'sending' || (!text.trim() && !item.attachmentNames.length)) return false
    if (item.text === text.trim()) return true
    return this.act({ action: 'queue_edit', id, itemId: item.id, version: item.version, text })
  }

  async removeQueued(item: AcpQueuedPrompt, id: string): Promise<boolean> {
    if (!this.canMutate(id) || item.state === 'sending') return false
    return this.act({ action: 'queue_remove', id, itemId: item.id, version: item.version })
  }

  async sendQueuedNow(item: AcpQueuedPrompt, id: string): Promise<boolean> {
    if (!this.canSend(id) || this.snapshot.sendingIds.includes(id) || item.state === 'sending') return false
    const view = readConversationState(this.snapshot, id)?.view
    if (!view || view.status === 'running' || view.status === 'starting' || view.cancelling
      || this.snapshot.cancellingIds.includes(id) || hasPendingInteraction(view)) return false
    return this.dispatchQueued('prompt', id, item)
  }

  async steerQueued(item: AcpQueuedPrompt, id: string): Promise<boolean> {
    if (!this.canSend(id) || this.snapshot.steeringIds.includes(id) || item.state !== 'pending') return false
    const view = readConversationState(this.snapshot, id)?.view
    if (!view || !canSteerConversation(view, view.cancelling || this.snapshot.cancellingIds.includes(id))) return false
    return this.dispatchQueued('steer', id, item)
  }

  private dispatchQueued(mode: 'prompt' | 'steer', id: string, item: AcpQueuedPrompt): Promise<boolean> {
    return this.withBusyId(mode === 'prompt' ? 'sendingIds' : 'steeringIds', id, () =>
      this.act({ action: 'queue_send', id, itemId: item.id, version: item.version, mode }))
  }

  /** Steer all currently queued prompts in FIFO order (Cmd/Ctrl+Enter on an empty composer). */
  async steerAllQueued(id = this.snapshot.activeId): Promise<boolean> {
    if (id === undefined || this.snapshot.steeringIds.includes(id)) return false
    const snapshotItems = readConversationState(this.snapshot, id)?.view.queuedPrompts ?? []
    if (!snapshotItems.length || snapshotItems.some(item => item.state !== 'pending')) return false
    for (const item of snapshotItems) {
      const ok = await this.steerQueued(item, id)
      if (!ok) return false
    }
    return true
  }

  /**
   * Create (or adopt in place when `options.sessionId` refers to a blank native
   * `Session`) an ACP-backed DSH conversation when sending the opening prompt.
   */
  async create(
    profileId: string,
    cwd: string,
    initialPrompt: string,
    options?: AcpCreateOptions,
  ): Promise<string | undefined> {
    // The binding can arrive while the Hero is still encoding the opening draft.
    if (this.isAcpOwned(options?.sessionId)) return undefined
    const staged = this.snapshot.state?.staged
    const matching = staged?.profileId === profileId && staged.cwd === cwd ? staged : undefined
    if (this.snapshot.heroBusy || !this.checkModel(matching?.modelConfigConflict, this.snapshot.heroConfigBusy
      || (this.snapshot.heroStageBusy && !matching))) return undefined
    if (options?.stagedId && options.stagedId !== matching?.id) {
      this.update({ error: this.t?.('queueChanged') })
      return undefined
    }
    const cleanPrompt = initialPrompt.trim()
    const hasAttachments = options?.attachments !== undefined && options.attachments.length > 0
    if (cleanPrompt === '' && !hasAttachments) return undefined
    this.update({
      heroBusy: true,
      creatingSessionId: options?.sessionId,
      error: undefined,
    })
    try {
      const cleanTitle = options?.title?.trim()
      const id = await runAction({
        action: 'create',
        profileId,
        cwd,
        initialPrompt: cleanPrompt,
        ...options?.sessionId === undefined || options.sessionId === '' ? {} : { sessionId: options.sessionId },
        ...options?.workspaceId === undefined || options.workspaceId === '' ? {} : { workspaceId: options.workspaceId },
        ...cleanTitle === undefined || cleanTitle === '' ? {} : { title: cleanTitle },
        ...matching ? { stagedId: matching.id } : {},
        ...hasAttachments ? { attachments: options.attachments } : {},
        ...options?.preferredOptions === undefined || Object.keys(options.preferredOptions).length === 0
          ? {}
          : { preferredOptions: options.preferredOptions },
      }, new AbortController().signal)
      if (id !== undefined) {
        const nextMode: HeroExecutorMode = { kind: 'acp', profileId }
        writeStoredLastExecutor(nextMode)
        let nextBlankSessions = omitRecordKey(this.snapshot.blankSessions, id)
        if (options?.sessionId !== undefined && options.sessionId !== '') {
          nextBlankSessions = omitRecordKey(nextBlankSessions, options.sessionId)
          this.blankSessionWorkspaces.delete(options.sessionId)
        }
        this.blankSessionWorkspaces.delete(id)
        this.update({ localLastExecutor: nextMode, blankSessions: nextBlankSessions })
        options?.onAccepted?.(id)
        await this.refresh()
        void this.refreshNativeSessions?.().catch(() => {})
      }
      return id
    } catch (error) {
      this.handleFailure(error)
      return undefined
    } finally {
      this.update({ heroBusy: false, creatingSessionId: undefined })
    }
  }

  /** Hand ownership of an ACP session back to DSH in place with zero copy. */
  async release(
    id: string,
    confirmedDeleteId: string | null,
    force = false,
    options?: { readonly onError?: (message: string) => void; readonly confirmedQueue?: string | undefined },
  ): Promise<boolean> {
    if (!id || !this.canMutate(id)) return false
    return this.withBusyId('busyIds', id, async () => {
      const ok = await this.act({
        action: 'release', id, confirmedDeleteId, ...force ? { force: true } : {},
        ...force && options?.confirmedQueue ? { confirmedQueue: options.confirmedQueue } : {},
      }, options)
      if (ok && !this.disposed) {
        const nextPendingEnqueues = omitRecordKey(this.snapshot.pendingEnqueues, id)
        if (nextPendingEnqueues !== this.snapshot.pendingEnqueues) {
          this.update({ pendingEnqueues: nextPendingEnqueues })
        }
        await this.refresh()
        void this.refreshNativeSessions?.().catch(() => {})
      }
      return ok
    })
  }

  async cancel(id = this.snapshot.activeId, force = false): Promise<void> {
    if (!id || !this.canMutate(id)) return
    await this.withBusyId('cancellingIds', id, () => (
      this.act({ action: 'cancel', id, ...force ? { force: true } : {} })
    ), !force)
  }

  /** Stop one tracked ACP child process by its child ID. */
  async stopProcess(id: string): Promise<boolean> {
    const child = this.snapshot.state?.processes?.find(process => process.id === id)
    if (!child || child.status === 'stopping' || this.snapshot.busyIds.includes(id)) return false
    if (child.conversationId && !this.canMutate(child.conversationId)) return false
    return this.withBusyId('busyIds', id, () => this.act({ action: 'stop_process', id }))
  }

  async disconnect(id = this.snapshot.activeId): Promise<void> {
    if (!id || !this.canMutate(id)) return
    await this.withBusyId('busyIds', id, () => this.act({ action: 'disconnect', id }))
  }

  async restart(id = this.snapshot.activeId): Promise<void> {
    if (!id || !this.canMutate(id)) return
    const source = currentConversation(this.snapshot, id)
    if (!source || source.released || !canWakeConversation(this.snapshot, source)) return
    await this.withBusyId('busyIds', id, () => this.act({ action: 'restart', id }))
  }

  async rename(title: string, id = this.snapshot.activeId): Promise<boolean> {
    if (!id || !this.canMutate(id) || title.trim() === '') return false
    return this.act({ action: 'rename', id, title: title.trim() })
  }

  async setConfig(optionId: string, value: AcpConfigValue, id = this.snapshot.activeId): Promise<void> {
    if (!id || !this.canPrompt(id)) return
    await this.configure({ action: 'config', id, optionId, value }).catch(error => this.handleFailure(error))
  }

  setModelPresets(modelPresets: ModelPresetsService | undefined): void {
    this.update({ modelPresets })
  }

  setActivityHub(activityHub: boolean): void {
    this.update({ activityHub })
  }

  isPending(id: string, requestId: string): boolean {
    if (!this.canMutate(id)) return false
    const summary = this.snapshot.state?.conversations.find(item => item.id === id)
    return !summary?.cancelling && !!summary?.pendingPermissions?.some(p => p.requestId === requestId)
  }

  isQuestionPending(id: string, requestId: string): boolean {
    if (!this.canMutate(id)) return false
    const summary = this.snapshot.state?.conversations.find(item => item.id === id)
    return !summary?.cancelling && !!summary?.pendingQuestions?.some(q => q.requestId === requestId)
  }

  /** Answer a pending permission request by its exact UUID. */
  async answerPermission(id: string, request: AcpPendingPermission, optionId: string | undefined, panel = false): Promise<boolean> {
    const { requestId } = request
    const { answeringPermissions } = this.snapshot
    const current = () => {
      const detail = detailOf(this.snapshot, id)
      return this.canMutate(id) && (panel
        ? this.snapshot.activityHub && this.isPending(id, requestId)
        : detail !== undefined && detail.pendingPermissionRequests.some(
            item => item.requestId === requestId,
          ))
    }
    if (answeringPermissions.includes(requestId) || !current()) return false
    if (optionId !== undefined && !request.options.some(option => option.optionId === optionId)) return false
    this.update({ answeringPermissions: [...answeringPermissions, requestId] })
    let accepted = false
    try {
      if (!current()) return false
      await runAction({ action: 'permission', id, requestId, optionId }, new AbortController().signal)
      accepted = true
      if (!this.hasLiveStream) await this.refresh()
      return true
    } catch (error) {
      this.handleFailure(error)
      if (panel) throw error
      return false
    } finally {
      if (!accepted || !panel || !this.isPending(id, requestId)) {
        this.update({ answeringPermissions: this.snapshot.answeringPermissions.filter(item => item !== requestId) })
      }
    }
  }

  /** Answer or decline a pending form-elicitation question request by its exact UUID. */
  async answerQuestion(
    id: string,
    entry: Pick<AcpPendingQuestionSummary, 'requestId'>,
    outcome: 'accept' | 'decline',
    answers?: readonly AcpQuestionAnswerItem[],
    rethrow = false,
  ): Promise<boolean> {
    const { requestId } = entry
    const { answeringQuestions } = this.snapshot
    const isCurrent = () => {
      const detail = detailOf(this.snapshot, id)
      return this.canMutate(id) && (
        this.isQuestionPending(id, requestId)
        || (detail !== undefined
          && !detail.cancelling
          && detail.pendingQuestionRequests.some(item => item.requestId === requestId))
      )
    }
    if (answeringQuestions.includes(requestId) || !isCurrent()) return false
    this.update({ answeringQuestions: [...answeringQuestions, requestId] })
    let accepted = false
    try {
      if (!isCurrent()) return false
      await runAction({
        action: 'question',
        id,
        requestId,
        outcome,
        ...outcome === 'accept' && answers !== undefined ? { answers } : {},
      }, new AbortController().signal)
      accepted = true
      if (!this.hasLiveStream) await this.refresh()
      return true
    } catch (error) {
      this.handleFailure(error)
      if (rethrow) throw error
      return false
    } finally {
      if (!accepted || !rethrow || !this.isQuestionPending(id, requestId)) {
        this.update({ answeringQuestions: this.snapshot.answeringQuestions.filter(item => item !== requestId) })
      }
    }
  }

  clearError(): void {
    if (this.snapshot.error !== undefined) this.update({ error: undefined })
  }

  private get hasLiveStream(): boolean {
    if (!this.streamConnected || this.streamSubscription === undefined) return false
    const expectedKey = this.snapshot.activeId ?? '__state__'
    return this.streamKey === expectedKey
  }

  private canMutate(id: string): boolean {
    const summary = this.snapshot.state?.conversations.find(item => item.id === id)
    return !this.disposed && !this.snapshot.unavailable && summary !== undefined && !summary.released
  }

  private canPrompt(id: string): boolean {
    const source = currentConversation(this.snapshot, id)
    return !!source && !source.released && this.canMutate(id) && readOnlyHint(this.snapshot, source) === undefined
  }

  private checkModel(reason: string | undefined, pending: boolean): boolean {
    if (!reason && !pending) return true
    this.update({ error: reason ? this.t?.('modelConfigConflict', { reason }) ?? reason : this.t?.('modelConfigPending') })
    return false
  }

  private canSend(id: string): boolean {
    return this.canPrompt(id) && this.checkModel(currentConversation(this.snapshot, id)?.modelConfigConflict,
      this.snapshot.busyIds.includes(id))
  }

  private handleFailure(error: unknown, onError?: (message: string) => void): void {
    const code = error instanceof AcpApiError ? error.code : undefined
    const key = code === 'handoff-storage' ? 'handoffStorageHint'
      : code === 'queue-storage' ? 'queueStorageHint'
        : code === 'queue-changed' ? 'queueChanged' : undefined
    const message = code === 'model-conflict' && this.t ? this.t('modelConfigConflict', { reason: messageOf(error) })
      : key && this.t ? this.t(key) : messageOf(error)
    if (onError !== undefined) onError(message)
    else this.update({ error: message })
    if (code === 'released' || key || (code === 'model-conflict' && !this.hasLiveStream)) void this.refresh()
  }

  private async act(
    request: Extract<AcpActionRequest, { id: string }>,
    options?: { readonly onError?: (message: string) => void },
  ): Promise<boolean> {
    if (options?.onError === undefined) this.update({ error: undefined })
    try {
      await runAction(request, new AbortController().signal)
      if (!this.hasLiveStream) await this.refresh()
      return true
    } catch (error) {
      this.handleFailure(error, options?.onError)
      return false
    }
  }

  private readonly onVisibility = (): void => {
    if (typeof document === 'undefined' || this.disposed) return
    if (document.hidden) {
      this.closeStream()
      return
    }
    if (this.totalRefs > 0 && !this.snapshot.unavailable) {
      this.syncStream()
      void this.refresh()
    }
  }

  private bindVisibility(): void {
    if (this.visibilityBound || typeof document === 'undefined') return
    document.addEventListener('visibilitychange', this.onVisibility)
    this.visibilityBound = true
  }

  private unbindVisibility(): void {
    if (!this.visibilityBound || typeof document === 'undefined') return
    document.removeEventListener('visibilitychange', this.onVisibility)
    this.visibilityBound = false
  }

  private syncStream(): void {
    if (
      this.disposed
      || this.totalRefs === 0
      || !this.snapshot.loaded
      || this.snapshot.unavailable
      || typeof document === 'undefined'
      || document.hidden
    ) {
      this.closeStream()
      return
    }
    const watchId = this.snapshot.activeId
    const nextKey = watchId ?? '__state__'
    if (this.streamSubscription !== undefined && this.streamKey === nextKey) return
    this.openStream(watchId, nextKey)
  }

  private openStream(watchId: string | undefined, key: string): void {
    this.closeStream()
    this.streamKey = key

    let receivedState = false
    let receivedDetail = false
    const subscription = subscribeSse(eventsUrl(watchId), {
      initialDelayMs: MIN_RECONNECT_MS,
      maxDelayMs: MAX_RECONNECT_MS,
      onOpen: () => {
        if (this.streamSubscription !== subscription) return
        receivedState = false
        receivedDetail = false
        this.streamConnected = true
      },
      onEvent: event => {
        if (this.streamSubscription !== subscription) return
        if (event.event === 'state') {
          try {
            const state = JSON.parse(event.data) as AcpStateView
            if (receivedState && state.revision <= (this.snapshot.state?.revision ?? -1)) return
            if (!receivedState) this.stateRequest?.abort()
            this.applyState(state, !receivedState)
            receivedState = true
          } catch (error) {
            console.warn('[dsh-acp-agents] Malformed SSE state frame; resyncing state', error)
            void this.refreshState(true)
          }
          return
        }
        if (event.event === 'conversation') {
          try {
            const detail = JSON.parse(event.data) as AcpConversationDetail
            const targetId = detail.conversation.id
            const entry = this.watched.get(targetId)
            if (entry === undefined) return
            const isNewForStream = targetId === watchId && !receivedDetail
            if (isNewForStream) {
              entry.request?.abort()
              entry.request = undefined
            }
            this.applyConversation(detail.conversation, isNewForStream)
            if (targetId === watchId) receivedDetail = true
          } catch (error) {
            console.warn('[dsh-acp-agents] Malformed SSE conversation frame; resyncing state', error)
            void this.refreshState(true)
            if (watchId !== undefined && this.watched.has(watchId)) {
              void this.refreshConversation(watchId, true)
            }
          }
          return
        }
        if (event.event === 'deleted') {
          try {
            const payload = JSON.parse(event.data) as { readonly id?: string }
            if (payload.id !== undefined) {
              const deletedId = payload.id
              const nextDrafts = omitRecordKey(this.snapshot.drafts, deletedId)
              const hadDraft = nextDrafts !== this.snapshot.drafts
              const nextPendingEnqueues = omitRecordKey(this.snapshot.pendingEnqueues, deletedId)
              const hadPending = nextPendingEnqueues !== this.snapshot.pendingEnqueues
              const watchedEntry = this.watched.get(deletedId)
              if (watchedEntry !== undefined) {
                watchedEntry.request?.abort()
                watchedEntry.request = undefined
                watchedEntry.detail = undefined
              }
              const nextActiveById = omitRecordKey(this.snapshot.activeById, deletedId)
              const hadActiveById = nextActiveById !== this.snapshot.activeById
              if (hadDraft || hadPending || hadActiveById || this.snapshot.active?.id === deletedId) {
                this.update({
                  ...hadDraft ? { drafts: nextDrafts } : {},
                  ...hadPending ? { pendingEnqueues: nextPendingEnqueues } : {},
                  ...hadActiveById ? { activeById: nextActiveById } : {},
                  ...this.snapshot.active?.id === deletedId ? { active: undefined } : {},
                })
              }
              this.syncNativeDraft?.(deletedId, '')
            }
          } catch (error) {
            console.warn('[dsh-acp-agents] Malformed SSE deleted frame; resyncing state', error)
            void this.refreshState(true)
          }
        }
      },
      onError: () => {
        if (this.streamSubscription !== subscription) return
        this.streamConnected = false
      },
      shouldReconnect: error => {
        if (this.disposed || this.snapshot.unavailable || this.totalRefs === 0) return false
        if (error.kind === 'unavailable') return false
        if (error.kind === 'http' && error.status !== undefined && [401, 403, 404, 415].includes(error.status)) {
          return false
        }
        return true
      },
    })
    this.streamSubscription = subscription
  }

  private closeStream(): void {
    if (this.streamSubscription !== undefined) {
      const subscription = this.streamSubscription
      this.streamSubscription = undefined
      subscription.close()
    }
    this.streamKey = undefined
    this.streamConnected = false
  }

  private abortWatchedRequests(clearDetails: boolean): void {
    for (const entry of this.watched.values()) {
      entry.request?.abort()
      entry.request = undefined
      if (clearDetails) entry.detail = undefined
    }
  }

  private stop(): void {
    this.closeStream()
    this.unbindVisibility()
    this.stateRequest?.abort()
    this.stateRequest = undefined
    this.abortWatchedRequests(false)
  }

  private applyState(state: AcpStateView, newStream = false): void {
    const shouldUpdateState = newStream || !this.snapshot.loaded || this.snapshot.state?.revision !== state.revision
    const cancellingIds = this.snapshot.cancellingIds.filter(id =>
      state.conversations.some(conv => conv.id === id && (conv.status === 'running' || conv.status === 'starting')),
    )
    const clearingInitialError = !this.snapshot.loaded && this.snapshot.error !== undefined

    const stagedFocus = this.snapshot.stagedFocus !== undefined
      && state.staged !== undefined
      && state.staged.profileId === this.snapshot.stagedFocus.profileId
      && state.staged.cwd === this.snapshot.stagedFocus.cwd
      ? this.snapshot.stagedFocus
      : undefined
    const stagedFocusChanged = stagedFocus !== this.snapshot.stagedFocus

    if (shouldUpdateState || this.snapshot.unavailable || clearingInitialError || stagedFocusChanged || cancellingIds.length !== this.snapshot.cancellingIds.length) {
      const answeringPermissions = this.snapshot.answeringPermissions.filter(requestId => state.conversations.some(conv =>
        !conv.released && !conv.cancelling && conv.pendingPermissions?.some(p => p.requestId === requestId),
      ))
      const answeringQuestions = this.snapshot.answeringQuestions.filter(requestId => state.conversations.some(conv =>
        !conv.released && !conv.cancelling && conv.pendingQuestions?.some(q => q.requestId === requestId),
      ))
      let nextBlankSessions = this.snapshot.blankSessions
      for (const conv of state.conversations) {
        if (!conv.released && conv.id in nextBlankSessions) {
          nextBlankSessions = omitRecordKey(nextBlankSessions, conv.id)
          this.blankSessionWorkspaces.delete(conv.id)
        }
      }
      this.update({
        loaded: true,
        unavailable: false,
        state,
        stagedFocus,
        blankSessions: nextBlankSessions,
        answeringPermissions,
        answeringQuestions,
        ...clearingInitialError ? { error: undefined } : {},
        cancellingIds,
      })
    }
    for (const [watchedId, entry] of this.watched) {
      if (watchedId === this.snapshot.activeId) continue
      const summary = state.conversations.find(conv => conv.id === watchedId)
      if (summary !== undefined && !summary.released && (entry.detail === undefined || summary.revision > entry.detail.revision)) {
        void this.refreshConversation(watchedId)
      }
    }
  }

  private applyConversation(conversation: AcpConversationView, newStream = false): void {
    const entry = this.watched.get(conversation.id)
    if (entry === undefined) return
    const prev = entry.detail
    if (!newStream && prev !== undefined && prev.revision >= conversation.revision) return
    entry.detail = conversation
    this.update({
      activeById: { ...this.snapshot.activeById, [conversation.id]: conversation },
      ...this.snapshot.activeId === conversation.id ? { active: conversation } : {},
      cancellingIds: conversation.status === 'running' || conversation.status === 'starting'
        ? this.snapshot.cancellingIds
        : this.snapshot.cancellingIds.filter(id => id !== conversation.id),
    })
  }

  private async withBusyId<T>(
    field: 'busyIds' | 'sendingIds' | 'steeringIds' | 'cancellingIds',
    id: string,
    task: () => Promise<T>,
    track = true,
  ): Promise<T> {
    if (track) this.addId(field, id)
    try {
      return await task()
    } finally {
      this.removeId(field, id)
    }
  }

  private addId(field: 'busyIds' | 'sendingIds' | 'steeringIds' | 'cancellingIds', id: string): void {
    const current = this.snapshot[field]
    if (current.includes(id)) return
    this.update({ [field]: [...current, id] } as Partial<SessionStoreSnapshot>)
  }

  private removeId(field: 'busyIds' | 'sendingIds' | 'steeringIds' | 'cancellingIds', id: string): void {
    const current = this.snapshot[field]
    if (!current.includes(id)) return
    this.update({ [field]: current.filter(item => item !== id) } as Partial<SessionStoreSnapshot>)
  }

  private removePendingEnqueue(id: string, requestId: string): void {
    const current = this.snapshot.pendingEnqueues[id]
    if (!current?.some(item => item.requestId === requestId)) return
    const next = current.filter(item => item.requestId !== requestId)
    this.update({
      pendingEnqueues: next.length === 0
        ? omitRecordKey(this.snapshot.pendingEnqueues, id)
        : { ...this.snapshot.pendingEnqueues, [id]: next },
    })
  }

  private async refreshState(force = false): Promise<void> {
    if (this.disposed || (this.stateRequest && !force)) return
    this.stateRequest?.abort()
    const controller = new AbortController()
    this.stateRequest = controller
    try {
      const previous = this.snapshot.state
      const since = force ? undefined : previous?.revision
      const state = await loadState(controller.signal, since)
      if (this.disposed || controller.signal.aborted) return
      if (this.snapshot.state !== previous && state && state.revision < (this.snapshot.state?.revision ?? 0)) return
      if (state !== undefined) this.applyState(state)
      else if (!this.snapshot.loaded || this.snapshot.unavailable) {
        this.update({ loaded: true, unavailable: false, error: undefined })
      }
      this.syncStream()
    } catch (error) {
      if (this.disposed || controller.signal.aborted) return
      if (error instanceof AcpApiError && error.status === 404) {
        this.closeStream()
        this.abortWatchedRequests(true)
        this.update({
          loaded: true,
          unavailable: true,
          error: undefined,
          state: undefined,
          active: undefined,
          activeById: {},
          stagedFocus: undefined,
        })
        return
      }
      this.update({ loaded: true, unavailable: false, error: messageOf(error) })
      this.syncStream()
    } finally {
      if (this.stateRequest === controller) this.stateRequest = undefined
    }
  }

  private async refreshConversation(id: string, force = false): Promise<void> {
    const entry = this.watched.get(id)
    if (entry === undefined) return
    if (entry.request !== undefined) {
      if (!force) return
      entry.request.abort()
    }
    const controller = new AbortController()
    entry.request = controller
    try {
      const since = !force ? entry.detail?.revision : undefined
      const conversation = await loadConversation(id, controller.signal, since)
      if (controller.signal.aborted || this.watched.get(id) !== entry) return
      if (conversation !== undefined) this.applyConversation(conversation)
    } catch (error) {
      if (controller.signal.aborted || this.watched.get(id) !== entry) return
      if (error instanceof AcpApiError && error.status === 404) {
        entry.detail = undefined
        const nextActiveById = omitRecordKey(this.snapshot.activeById, id)
        this.update({
          activeById: nextActiveById,
          ...this.snapshot.active?.id === id ? { active: undefined } : {},
        })
        return
      }
      this.update({ error: messageOf(error) })
    } finally {
      if (entry.request === controller) entry.request = undefined
    }
  }

  private computeActiveSessionSnapshot(): AcpActiveSessionSnapshot {
    if (this.disposed || this.snapshot.unavailable) {
      return INACTIVE_SESSION_SNAPSHOT
    }
    const activeId = this.snapshot.activeId
    if (activeId !== undefined && this.watched.has(activeId)) {
      const conv = currentConversation(this.snapshot, activeId)
      if (conv?.released) return INACTIVE_SESSION_SNAPSHOT
      return Object.freeze({
        panelActive: false,
        view: 'conversation' as const,
        conversationId: activeId,
        ...conv?.profileId === undefined ? {} : { profileId: conv.profileId },
        ...conv?.cwd === undefined ? {} : { cwd: conv.cwd },
        ...conv?.acpSessionId === undefined ? {} : { acpSessionId: conv.acpSessionId },
        ...conv?.status === undefined ? {} : { status: conv.status },
        ...conv?.live === undefined ? {} : { live: conv.live },
      })
    }
    if (this.mainSessionContext.isBlank) {
      const mode = resolveHeroModeForBlank(this.snapshot, this.mainSessionContext.sessionId, this.mainSessionContext.workspaceId)
      const profiles = this.snapshot.state?.profiles ?? []
      if (mode.kind !== 'acp') return INACTIVE_SESSION_SNAPSHOT
      if (profiles.length > 0 && !profiles.some(p => p.id === mode.profileId)) {
        return INACTIVE_SESSION_SNAPSHOT
      }
      const staged = this.snapshot.state?.staged
      const defaultCwd = this.snapshot.state?.defaultCwd?.trim() ?? ''
      const cwd = this.snapshot.stagedFocus?.cwd
        ?? this.mainSessionContext.cwd
        ?? staged?.cwd
        ?? (defaultCwd !== '' ? defaultCwd : undefined)
      const activeStaged = staged !== undefined
        && staged.profileId === mode.profileId
        && staged.cwd === cwd
        ? staged
        : undefined
      return Object.freeze({
        panelActive: false,
        view: 'hero' as const,
        profileId: mode.profileId,
        ...cwd === undefined || cwd === '' ? {} : { cwd },
        ...activeStaged !== undefined
          ? { status: (activeStaged.status === 'starting' ? 'starting' : 'idle') as AcpConversationStatus, live: true }
          : { live: false },
      })
    }
    return INACTIVE_SESSION_SNAPSHOT
  }

  private syncActiveSessionSnapshot(): void {
    const next = this.computeActiveSessionSnapshot()
    if (sameActiveSessionSnapshot(this.activeSessionSnapshot, next)) return
    this.activeSessionSnapshot = next
    for (const listener of [...this.activeSessionListeners]) {
      try {
        listener()
      } catch {
        // Keep companion active-session observers isolated.
      }
    }
  }

  private update(patch: Partial<SessionStoreSnapshot>): void {
    if (this.disposed) return
    const bumpErrorSeq = patch.error !== undefined && patch.error !== ''
    const nextState = 'state' in patch ? patch.state : this.snapshot.state
    const candidateFocus = 'stagedFocus' in patch ? patch.stagedFocus : this.snapshot.stagedFocus
    const stagedFocus = 'state' in patch
      && candidateFocus !== undefined
      && (
        nextState?.staged === undefined
        || nextState.staged.profileId !== candidateFocus.profileId
        || nextState.staged.cwd !== candidateFocus.cwd
      )
      ? undefined
      : candidateFocus
    const merged: SessionStoreSnapshot = {
      ...this.snapshot,
      ...patch,
      stagedFocus,
      ...bumpErrorSeq ? { errorSeq: this.snapshot.errorSeq + 1 } : {},
    }
    const mainId = this.mainSessionContext.sessionId
    const mainWs = this.mainSessionContext.workspaceId
    const mainEntry = merged.blankSessions[heroKeyOf(mainId)]
    const derivedHeroMode = resolveHeroModeForBlank(merged, mainId, mainWs)
    const derivedProfileId = derivedHeroMode.kind === 'acp' ? derivedHeroMode.profileId : mainEntry?.acpProfileId
    const derivedSelectionSeq = mainEntry?.selectionSeq ?? 0
    this.snapshot = {
      ...merged,
      heroMode: derivedHeroMode,
      heroProfileId: derivedProfileId,
      heroSelectionSeq: derivedSelectionSeq,
    }
    this.syncActiveSessionSnapshot()
    for (const listener of this.listeners) listener()
  }
}
