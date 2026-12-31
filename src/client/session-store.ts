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
  AcpConfigValue,
  AcpConversationDetail,
  AcpConversationStatus,
  AcpConversationSummary,
  AcpConversationView,
  AcpModelChoice,
  AcpPendingPermission,
  AcpPendingQuestionSummary,
  AcpPromptAttachment,
  AcpQueuedPrompt,
  AcpQuestionAnswerItem,
  AcpStateView,
} from '../lib/session-protocol.js'
import {
  AcpApiError,
  eventsUrl,
  loadConversation,
  loadState,
  runAction,
} from './session-api.js'

const MIN_RECONNECT_MS = 1_000
const MAX_RECONNECT_MS = 15_000

/** Which backend will own Turn 1 submitted from DSH's unified New Session Hero. */
export type HeroExecutorMode =
  | { readonly kind: 'native' }
  | { readonly kind: 'acp'; readonly profileId: string }

/** Active main-view session context synchronized from Hero and composer seats. */
export interface MainSessionContext {
  readonly sessionId: string | undefined
  readonly isBlank: boolean
  readonly cwd: string | undefined
}

/** Options accepted by {@link AcpSessionStore.create}. */
export interface AcpCreateOptions {
  readonly sessionId?: string | undefined
  readonly title?: string | undefined
  readonly stagedId?: string | undefined
  readonly workspaceId?: string | undefined
  readonly attachments?: readonly AcpPromptAttachment[] | undefined
  readonly onAccepted?: ((id: string) => void) | undefined
}

/** Observable UI snapshot for all interactive session surfaces. */
export interface SessionStoreSnapshot {
  readonly modelPresets?: ModelPresetsService | undefined
  readonly loaded: boolean
  readonly unavailable: boolean
  readonly state: AcpStateView | undefined
  readonly active: AcpConversationView | undefined
  readonly activeId: string | undefined
  readonly drafts: Readonly<Record<string, string>>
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

const EMPTY: SessionStoreSnapshot = {
  loaded: false,
  unavailable: false,
  state: undefined,
  active: undefined,
  activeId: undefined,
  drafts: {},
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

/** Web Crypto exposes randomUUID only in secure contexts. LAN clients also have getRandomValues. */
function newQueueId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Return the newest binding summary available for `id`. */
export function currentConversation(snapshot: SessionStoreSnapshot, id: string): AcpConversationSummary | undefined {
  const summary = snapshot.state?.conversations.find(item => item.id === id)
  const active = snapshot.active
  if (active?.id !== id) return summary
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
  const view = resolveConversationView(summary, snapshot.active?.id === summary.id ? snapshot.active : undefined)
  if (view.released) return undefined
  return { view, readOnlyHint: readOnlyHint(snapshot, view) }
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

/** Shared store backing unified Hero mode, embedded native composer controls, docks, and activity hub. */
export class AcpSessionStore {
  private snapshot = EMPTY
  private activeSessionSnapshot: AcpActiveSessionSnapshot = INACTIVE_SESSION_SNAPSHOT
  private mainSessionContext: MainSessionContext = {
    sessionId: undefined,
    isBlank: false,
    cwd: undefined,
  }
  private readonly listeners = new Set<() => void>()
  private readonly activeSessionListeners = new Set<() => void>()
  private totalRefs = 0
  private watchedIds = new Map<string, number>()
  private streamSubscription: SseSubscription | undefined
  private streamKey: string | undefined
  private streamConnected = false
  private stateRequest: AbortController | undefined
  private conversationRequest: AbortController | undefined
  private visibilityBound = false
  private disposed = false
  private lastHeroAutoLoadKey: string | undefined

  constructor(
    private readonly refreshNativeSessions?: () => Promise<void>,
    private readonly syncNativeDraft?: (id: string, text: string) => void,
    private readonly t?: SessionT,
  ) {}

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
      const { profiles = [], defaultProfileId } = this.snapshot.state ?? {}
      return { profiles, defaultProfileId }
    },
    getHeroTarget: () => {
      const mode = effectiveHeroMode(this.snapshot)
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
   */
  watchConversation(id: string): () => void {
    if (this.disposed || id === '') return () => {}
    this.totalRefs += 1
    const prevRefs = this.watchedIds.get(id) ?? 0
    this.watchedIds.set(id, prevRefs + 1)
    if (this.totalRefs === 1) {
      this.bindVisibility()
      void this.refreshState()
    }
    const switched = this.snapshot.activeId !== id
    if (switched) {
      this.conversationRequest?.abort()
      this.conversationRequest = undefined
      this.update({ activeId: id, active: this.snapshot.active?.id === id ? this.snapshot.active : undefined })
    }
    if (!this.snapshot.unavailable && (switched || prevRefs === 0)) {
      void this.refreshConversation(true)
    }
    this.syncStream()

    let released = false
    return () => {
      if (released) return
      released = true
      this.totalRefs = Math.max(0, this.totalRefs - 1)
      const count = (this.watchedIds.get(id) ?? 1) - 1
      if (count <= 0) this.watchedIds.delete(id)
      else this.watchedIds.set(id, count)
      if (this.snapshot.activeId === id && !this.watchedIds.has(id)) {
        const nextId = this.watchedIds.keys().next().value
        this.conversationRequest?.abort()
        this.conversationRequest = undefined
        this.update({ activeId: nextId, active: undefined })
        if (nextId !== undefined && !this.snapshot.unavailable) {
          void this.refreshConversation(true)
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
    this.watchedIds.clear()
    this.lastHeroAutoLoadKey = undefined
    this.mainSessionContext = { sessionId: undefined, isBlank: false, cwd: undefined }
    this.stop()
    this.syncActiveSessionSnapshot()
    this.listeners.clear()
    this.activeSessionListeners.clear()
  }

  /** Re-read catalog state and focused binding metadata manually. */
  async refresh(): Promise<void> {
    if (this.disposed) return
    if (this.snapshot.unavailable) this.update({ unavailable: false })
    await this.refreshState(true)
    if (!this.snapshot.unavailable && this.snapshot.activeId !== undefined) {
      await this.refreshConversation(true)
    }
  }

  /** Apply live plugin-settings changes without reloading the bundle. */
  notifySettingsChanged(sessionsEnabled: boolean): void {
    if (this.disposed) return
    if (!sessionsEnabled) {
      this.closeStream()
      this.stateRequest?.abort()
      this.stateRequest = undefined
      this.conversationRequest?.abort()
      this.conversationRequest = undefined
      this.lastHeroAutoLoadKey = undefined
      this.update({
        loaded: true,
        unavailable: true,
        error: undefined,
        state: undefined,
        active: undefined,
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

  setHeroMode(mode: HeroExecutorMode): void {
    const prevMode = effectiveHeroMode(this.snapshot)
    const modeChanged = prevMode.kind !== mode.kind
      || (prevMode.kind === 'acp' && mode.kind === 'acp' && prevMode.profileId !== mode.profileId)
    const staged = this.snapshot.state?.staged
    const { cwd } = this.mainSessionContext
    if (staged && (mode.kind === 'native' || staged.profileId !== mode.profileId || (cwd && staged.cwd !== cwd))) {
      void this.unstageHero(staged.id)
    }
    this.update({
      heroMode: mode,
      heroProfileId: mode.kind === 'acp' ? mode.profileId : this.snapshot.heroProfileId,
      stagedFocus: undefined,
      ...modeChanged ? { heroSelectionSeq: this.snapshot.heroSelectionSeq + 1 } : {},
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

  /** Synchronize the current main-view session id, blank flag, and effective working directory. */
  setMainSessionContext(next: MainSessionContext): void {
    if (this.disposed) return
    const cleanId = next.sessionId !== undefined && next.sessionId !== '' ? next.sessionId : undefined
    const cleanCwd = next.cwd !== undefined && next.cwd !== '' ? next.cwd : undefined
    if (
      this.mainSessionContext.sessionId === cleanId
      && this.mainSessionContext.isBlank === next.isBlank
      && this.mainSessionContext.cwd === cleanCwd
    ) {
      return
    }
    const leavingHero = this.mainSessionContext.isBlank && (!next.isBlank || cleanId !== this.mainSessionContext.sessionId)
    this.mainSessionContext = {
      sessionId: cleanId,
      isBlank: next.isBlank,
      cwd: cleanCwd,
    }
    if (leavingHero) {
      this.lastHeroAutoLoadKey = undefined
      return this.update({
        heroMode: NATIVE_HERO_MODE,
        heroProfileId: undefined,
        stagedFocus: undefined,
        heroSelectionSeq: this.snapshot.heroSelectionSeq + 1,
      })
    }
    this.syncActiveSessionSnapshot()
    for (const listener of this.listeners) listener()
  }

  /** Temporarily point Hero at a live preloaded ACP client. */
  focusStagedHero(profileId: string, cwd: string): void {
    if (profileId === '' || cwd === '') return
    const current = this.snapshot.stagedFocus
    if (current?.profileId === profileId && current.cwd === cwd) return
    this.update({ stagedFocus: { profileId, cwd } })
  }

  /** Explicitly pre-load an ACP client on the Hero page to inspect and configure options before sending. */
  async stageHero(profileId: string, cwd: string): Promise<boolean> {
    if (profileId === '' || cwd === '') return false
    this.update({ heroStageBusy: true, error: undefined })
    try {
      await runAction({ action: 'stage', profileId, cwd }, new AbortController().signal)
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

  async setHeroConfig(id: string, optionId: string, value: AcpConfigValue): Promise<void> {
    await this.configure({ action: 'stage_config', id, optionId, value }).catch(error => this.handleFailure(error))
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
    if (!target || (target.status !== 'running' && target.status !== 'starting')) return false
    const itemId = newQueueId()
    return this.withBusyId('sendingIds', id, async () => {
      this.update({ error: undefined })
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
      }, new AbortController().signal)
      if (id !== undefined) {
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
    const current = () => this.canMutate(id) && (panel
      ? this.snapshot.activityHub && this.isPending(id, requestId)
      : this.snapshot.active?.id === id && this.snapshot.active.pendingPermissionRequests.some(
          item => item.requestId === requestId,
        ))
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
    const isCurrent = () => this.canMutate(id) && (
      this.isQuestionPending(id, requestId)
      || (this.snapshot.active?.id === id
        && !this.snapshot.active.cancelling
        && this.snapshot.active.pendingQuestionRequests.some(item => item.requestId === requestId))
    )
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
          } catch {
            // Ignore malformed frame.
          }
          return
        }
        if (event.event === 'conversation') {
          try {
            const detail = JSON.parse(event.data) as AcpConversationDetail
            if (detail.conversation.id !== watchId || watchId !== this.snapshot.activeId) return
            if (!receivedDetail) this.conversationRequest?.abort()
            this.applyConversation(detail.conversation, !receivedDetail)
            receivedDetail = true
          } catch {
            // Ignore malformed frame.
          }
          return
        }
        if (event.event === 'deleted') {
          try {
            const payload = JSON.parse(event.data) as { readonly id?: string }
            if (payload.id !== undefined) {
              const nextDrafts = omitRecordKey(this.snapshot.drafts, payload.id)
              const hadDraft = nextDrafts !== this.snapshot.drafts
              if (hadDraft || this.snapshot.active?.id === payload.id) {
                this.update({
                  ...hadDraft ? { drafts: nextDrafts } : {},
                  ...this.snapshot.active?.id === payload.id ? { active: undefined } : {},
                })
              }
              this.syncNativeDraft?.(payload.id, '')
            }
          } catch {
            // Ignore malformed frame.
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

  private stop(): void {
    this.closeStream()
    this.unbindVisibility()
    this.stateRequest?.abort()
    this.stateRequest = undefined
    this.conversationRequest?.abort()
    this.conversationRequest = undefined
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
      this.update({
        loaded: true,
        unavailable: false,
        state,
        stagedFocus,
        answeringPermissions,
        answeringQuestions,
        ...clearingInitialError ? { error: undefined } : {},
        cancellingIds,
      })
    }
  }

  private applyConversation(conversation: AcpConversationView, newStream = false): void {
    if (conversation.id !== this.snapshot.activeId) return
    const prev = this.snapshot.active
    if (!newStream && prev?.id === conversation.id && prev.revision >= conversation.revision) return
    this.update({
      active: conversation,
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
        this.conversationRequest?.abort()
        this.conversationRequest = undefined
        this.update({
          loaded: true,
          unavailable: true,
          error: undefined,
          state: undefined,
          active: undefined,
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

  private async refreshConversation(force = false): Promise<void> {
    const id = this.snapshot.activeId
    if (id === undefined) {
      if (this.snapshot.active !== undefined) this.update({ active: undefined })
      return
    }
    if (this.conversationRequest !== undefined) {
      if (!force) return
      this.conversationRequest.abort()
    }
    const controller = new AbortController()
    this.conversationRequest = controller
    try {
      const since = !force && this.snapshot.active?.id === id ? this.snapshot.active.revision : undefined
      const conversation = await loadConversation(id, controller.signal, since)
      if (controller.signal.aborted || this.snapshot.activeId !== id) return
      if (conversation !== undefined) this.applyConversation(conversation)
    } catch (error) {
      if (controller.signal.aborted) return
      if (error instanceof AcpApiError && error.status === 404) {
        this.update({ active: undefined })
        return
      }
      this.update({ error: messageOf(error) })
    } finally {
      if (this.conversationRequest === controller) this.conversationRequest = undefined
    }
  }

  private computeActiveSessionSnapshot(): AcpActiveSessionSnapshot {
    if (this.disposed || this.snapshot.unavailable) {
      return INACTIVE_SESSION_SNAPSHOT
    }
    const activeId = this.snapshot.activeId
    if (activeId !== undefined && this.watchedIds.has(activeId)) {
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
      const mode = effectiveHeroMode(this.snapshot)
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
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      stagedFocus,
      ...bumpErrorSeq ? { errorSeq: this.snapshot.errorSeq + 1 } : {},
    }
    this.syncActiveSessionSnapshot()
    for (const listener of this.listeners) listener()
  }
}
