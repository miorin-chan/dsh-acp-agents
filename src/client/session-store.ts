/**
 * Shared reactive store for interactive ACP session bindings (native composer
 * takeover, ACP Hero launcher, and activity hub).
 *
 * Uses Server-Sent Events (`/api/acp-agents/sessions/events`) for catalog and
 * binding updates, falling back to revision-checked HTTP fetches when SSE is
 * unavailable or recovering. Conversation transcripts live inside DSH native
 * `Session`s rather than this store.
 *
 * @module @miorin/dsh-acp-agents/client/session-store
 */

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
  AcpPendingPermission,
  AcpPendingQuestionSummary,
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

const WORKSPACE_KEY = 'dsh-acp-agents.session.last-workspace'
const PROFILE_KEY = 'dsh-acp-agents.session.last-profile'
const MIN_RECONNECT_MS = 1_000
const MAX_RECONNECT_MS = 15_000

function isNonNormalStopReason(stopReason: string | undefined): boolean {
  return stopReason !== undefined && stopReason !== 'end_turn'
}

/** One prompt queued while an ACP conversation is busy. */
export interface QueuedPrompt {
  readonly id: string
  readonly text: string
  readonly createdAt: number
}

/** Observable UI snapshot for all interactive session surfaces. */
export interface SessionStoreSnapshot {
  readonly loaded: boolean
  readonly unavailable: boolean
  readonly state: AcpStateView | undefined
  readonly active: AcpConversationView | undefined
  readonly activeId: string | undefined
  readonly drafts: Readonly<Record<string, string>>
  readonly queues: Readonly<Record<string, readonly QueuedPrompt[]>>
  readonly heroDraft: string
  readonly heroProfileId: string | undefined
  readonly stagedFocus: { readonly profileId: string; readonly cwd: string } | undefined
  readonly lastWorkspaceId: string | undefined
  readonly heroBusy: boolean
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

const EMPTY: SessionStoreSnapshot = {
  loaded: false,
  unavailable: false,
  state: undefined,
  active: undefined,
  activeId: undefined,
  drafts: {},
  queues: {},
  heroDraft: '',
  heroProfileId: undefined,
  stagedFocus: undefined,
  lastWorkspaceId: undefined,
  heroBusy: false,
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

function readStoredId(key: string): string | undefined {
  try {
    const value = localStorage.getItem(key)
    return value !== null && value !== '' ? value : undefined
  } catch {
    return undefined
  }
}

function writeStoredId(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Selection still works in memory if browser storage is unavailable.
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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

/** Shared store backing native composer takeovers, ACP Hero launcher, and activity hub. */
export class AcpSessionStore {
  private snapshot: SessionStoreSnapshot
  private activeSessionSnapshot: AcpActiveSessionSnapshot = INACTIVE_SESSION_SNAPSHOT
  private readonly listeners = new Set<() => void>()
  private readonly activeSessionListeners = new Set<() => void>()
  private totalRefs = 0
  private heroRefs = 0
  private watchedIds = new Map<string, number>()
  private heroWorkspaceCwd: string | undefined
  private heroResolvedProfileId: string | undefined
  private heroResolvedCwd: string | undefined
  private eventSource: EventSource | undefined
  private streamKey: string | undefined
  private streamConnected = false
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private reconnectDelay = MIN_RECONNECT_MS
  private stateRequest: AbortController | undefined
  private conversationRequest: AbortController | undefined
  private visibilityBound = false
  private disposed = false
  private queueSeq = 0
  private readonly suppressedAutoFlush = new Set<string>()
  private readonly flushingIds = new Set<string>()
  private readonly lastStatuses = new Map<string, AcpConversationStatus>()

  constructor(
    private readonly refreshNativeSessions?: () => Promise<void>,
    private readonly syncNativeDraft?: (id: string, text: string) => void,
  ) {
    this.snapshot = {
      ...EMPTY,
      heroProfileId: readStoredId(PROFILE_KEY),
      lastWorkspaceId: readStoredId(WORKSPACE_KEY),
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
    subscribe: (listener: () => void) => {
      this.activeSessionListeners.add(listener)
      return () => {
        this.activeSessionListeners.delete(listener)
      }
    },
  }

  /**
   * Retain the store while a UI surface is mounted.
   * @param heroActive - true when the ACP Hero launcher panel is mounted.
   */
  start(heroActive = false): () => void {
    if (this.disposed) return () => {}
    this.totalRefs += 1
    if (heroActive) {
      this.heroRefs += 1
      this.syncActiveSessionSnapshot()
    }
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
      if (heroActive) {
        this.heroRefs = Math.max(0, this.heroRefs - 1)
        this.syncActiveSessionSnapshot()
      }
      if (this.totalRefs === 0) {
        this.stop()
      } else {
        this.syncStream()
      }
    }
  }

  /**
   * Observe full binding details (`configOptions`, `usage`, `plan`, pending
   * permissions) while a native conversation composer overlay is mounted.
   */
  watchConversation(id: string): () => void {
    if (this.disposed || id === '') return () => {}
    this.totalRefs += 1
    this.watchedIds.set(id, (this.watchedIds.get(id) ?? 0) + 1)
    if (this.totalRefs === 1) {
      this.bindVisibility()
      void this.refreshState()
    }
    if (this.snapshot.activeId !== id) {
      this.conversationRequest?.abort()
      this.conversationRequest = undefined
      this.update({ activeId: id, active: this.snapshot.active?.id === id ? this.snapshot.active : undefined })
    }
    if (!this.snapshot.unavailable) {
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
    this.heroRefs = 0
    this.watchedIds.clear()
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
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
      this.closeStream()
      this.stateRequest?.abort()
      this.stateRequest = undefined
      this.conversationRequest?.abort()
      this.conversationRequest = undefined
      this.update({
        loaded: true,
        unavailable: true,
        error: undefined,
        state: undefined,
        active: undefined,
        answeringPermissions: [],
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
    const next = { ...this.snapshot.drafts }
    if (text === '') delete next[id]
    else next[id] = text
    this.update({ drafts: next })
    if (syncNative) this.syncNativeDraft?.(id, text)
  }

  setHeroDraft(text: string): void {
    if (this.snapshot.heroDraft === text) return
    this.update({ heroDraft: text })
  }

  setHeroProfile(profileId: string | undefined): void {
    if (profileId !== undefined && profileId !== '') writeStoredId(PROFILE_KEY, profileId)
    const staged = this.snapshot.state?.staged
    if (staged !== undefined && profileId !== undefined && staged.profileId !== profileId) {
      void this.unstageHero(staged.id)
    }
    if (this.snapshot.heroProfileId === profileId && this.snapshot.stagedFocus === undefined) return
    this.update({ heroProfileId: profileId, stagedFocus: undefined })
  }

  /** Only a pick in the ACP workspace menu updates the persisted preference. */
  pickHeroWorkspace(workspaceId: string, nextCwd?: string): void {
    writeStoredId(WORKSPACE_KEY, workspaceId)
    this.heroWorkspaceCwd = nextCwd
    const staged = this.snapshot.state?.staged
    if (staged !== undefined && (nextCwd === undefined || staged.cwd !== nextCwd)) {
      void this.unstageHero(staged.id)
    }
    this.update({ lastWorkspaceId: workspaceId, stagedFocus: undefined })
  }

  /** Sync the Hero view's resolved profile and workspace path into the `acpActiveSession` snapshot. */
  setHeroResolvedContext(profileId: string | undefined, cwd: string | undefined): void {
    if (this.disposed) return
    const cleanProfile = profileId !== undefined && profileId !== '' ? profileId : undefined
    const cleanCwd = cwd !== undefined && cwd !== '' ? cwd : undefined
    if (this.heroResolvedProfileId === cleanProfile && this.heroResolvedCwd === cleanCwd) return
    this.heroResolvedProfileId = cleanProfile
    this.heroResolvedCwd = cleanCwd
    this.syncActiveSessionSnapshot()
  }

  /** Temporarily point Hero at a live preloaded ACP client without overwriting saved preferences. */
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

  /** Apply one ACP config option to the pre-loaded Hero client. */
  async setHeroConfig(id: string, optionId: string, value: AcpConfigValue): Promise<void> {
    this.update({ heroConfigBusy: true, error: undefined })
    try {
      await runAction({ action: 'stage_config', id, optionId, value }, new AbortController().signal)
      if (!this.hasLiveStream) await this.refreshState(true)
    } catch (error) {
      this.update({ error: messageOf(error) })
    } finally {
      this.update({ heroConfigBusy: false })
    }
  }

  /** Send a message in an ACP-owned conversation; clears its draft only on success. */
  async send(text: string, id = this.snapshot.activeId): Promise<boolean> {
    const trimmed = text.trim()
    if (!id || !trimmed || !this.canPrompt(id) || this.snapshot.sendingIds.includes(id)) return false
    this.suppressedAutoFlush.delete(id)
    this.addId('sendingIds', id)
    this.update({ error: undefined })
    try {
      await runAction({ action: 'prompt', id, text: trimmed }, new AbortController().signal)
      if (this.snapshot.drafts[id]?.trim() === trimmed) this.setDraft(id, '')
      if (!this.hasLiveStream) await this.refresh()
      return true
    } catch (error) {
      this.handleFailure(error)
      return false
    } finally {
      this.removeId('sendingIds', id)
    }
  }

  /** Steer a running ACP turn with a mid-turn follow-up; clears its draft only on success. */
  async steer(text: string, id = this.snapshot.activeId): Promise<boolean> {
    const trimmed = text.trim()
    if (!id || !trimmed || !this.canPrompt(id) || this.snapshot.steeringIds.includes(id)) return false
    this.suppressedAutoFlush.delete(id)
    this.addId('steeringIds', id)
    this.update({ error: undefined })
    try {
      await runAction({ action: 'steer', id, text: trimmed }, new AbortController().signal)
      if (this.snapshot.drafts[id]?.trim() === trimmed) this.setDraft(id, '')
      if (!this.hasLiveStream) await this.refresh()
      return true
    } catch (error) {
      this.handleFailure(error)
      return false
    } finally {
      this.removeId('steeringIds', id)
    }
  }

  /** Queue a follow-up prompt while a turn is running; clears the current draft. */
  enqueue(text: string, id = this.snapshot.activeId): boolean {
    const trimmed = text.trim()
    if (!id || !trimmed || !this.canPrompt(id)) return false
    this.queueSeq += 1
    const item: QueuedPrompt = {
      id: `q-${String(this.queueSeq)}`,
      text: trimmed,
      createdAt: Date.now(),
    }
    const existing = this.snapshot.queues[id] ?? []
    const hadDraft = id in this.snapshot.drafts
    const nextDrafts = { ...this.snapshot.drafts }
    delete nextDrafts[id]
    this.update({
      drafts: nextDrafts,
      queues: { ...this.snapshot.queues, [id]: [...existing, item] },
    })
    if (hadDraft) this.syncNativeDraft?.(id, '')
    return true
  }

  /** Edit a queued prompt in place (or remove it when cleared). */
  updateQueued(itemId: string, text: string, id = this.snapshot.activeId): void {
    if (id === undefined) return
    const existing = this.snapshot.queues[id]
    if (existing === undefined || existing.length === 0) return
    const trimmed = text.trim()
    if (trimmed === '') {
      this.removeQueued(itemId, id)
      return
    }
    let changed = false
    const updated = existing.map(item => {
      if (item.id !== itemId || item.text === trimmed) return item
      changed = true
      return { ...item, text: trimmed }
    })
    if (!changed) return
    this.update({ queues: { ...this.snapshot.queues, [id]: updated } })
  }

  /** Remove one queued prompt without sending it. */
  removeQueued(itemId: string, id = this.snapshot.activeId): void {
    if (id === undefined) return
    const existing = this.snapshot.queues[id]
    if (existing === undefined) return
    const remaining = existing.filter(item => item.id !== itemId)
    if (remaining.length === existing.length) return
    const nextQueues = { ...this.snapshot.queues }
    if (remaining.length === 0) delete nextQueues[id]
    else nextQueues[id] = remaining
    this.update({ queues: nextQueues })
  }

  /** Send a specific queued prompt immediately while the conversation is idle. */
  async sendQueuedNow(itemId: string, id = this.snapshot.activeId): Promise<boolean> {
    if (!id || !this.canPrompt(id) || this.snapshot.sendingIds.includes(id)) return false
    const summary = currentConversation(this.snapshot, id)
    if (!summary || summary.released || summary.status === 'running' || summary.status === 'starting') return false
    return this.dispatchQueued('prompt', id, itemId)
  }

  /** Steer a specific queued prompt directly into the running turn; restores it on failure. */
  async steerQueued(itemId: string, id = this.snapshot.activeId): Promise<boolean> {
    if (!id || !this.canPrompt(id) || this.snapshot.steeringIds.includes(id)) return false
    const summary = currentConversation(this.snapshot, id)
    if (
      summary === undefined
      || summary.released
      || !summary.live
      || summary.canSteer !== true
      || summary.status !== 'running'
      || summary.cancelling
      || summary.pendingPermission
    ) {
      return false
    }
    return this.dispatchQueued('steer', id, itemId)
  }

  private async dispatchQueued(action: 'prompt' | 'steer', id: string, itemId: string): Promise<boolean> {
    const existing = this.snapshot.queues[id] ?? []
    const index = existing.findIndex(item => item.id === itemId)
    if (index < 0) return false
    const item = existing[index]!
    const remaining = [...existing.slice(0, index), ...existing.slice(index + 1)]
    const nextQueues = { ...this.snapshot.queues }
    if (remaining.length === 0) delete nextQueues[id]
    else nextQueues[id] = remaining
    this.suppressedAutoFlush.delete(id)
    const field = action === 'prompt' ? 'sendingIds' : 'steeringIds'
    this.update({ queues: nextQueues, [field]: [...this.snapshot[field], id], error: undefined })
    try {
      await runAction({ action, id, text: item.text }, new AbortController().signal)
      if (!this.hasLiveStream) await this.refresh()
      return true
    } catch (error) {
      const current = currentConversation(this.snapshot, id)
      if (current && !current.released) {
        const restored = [...this.snapshot.queues[id] ?? []]
        restored.splice(index, 0, item)
        this.update({ queues: { ...this.snapshot.queues, [id]: restored } })
      }
      this.handleFailure(error)
      return false
    } finally {
      this.removeId(field, id)
    }
  }

  /** Steer all currently queued prompts in FIFO order (Cmd/Ctrl+Enter on an empty composer). */
  async steerAllQueued(id = this.snapshot.activeId): Promise<boolean> {
    if (id === undefined || this.snapshot.steeringIds.includes(id)) return false
    const snapshotItems = [...(this.snapshot.queues[id] ?? [])]
    if (snapshotItems.length === 0) return false
    for (const item of snapshotItems) {
      const ok = await this.steerQueued(item.id, id)
      if (!ok) return false
    }
    return true
  }

  /** Create a native DSH `Session` backed by ACP when sending the opening prompt. */
  async create(
    profileId: string,
    cwd: string,
    initialPrompt: string,
    title?: string,
    stagedId?: string,
    workspaceId?: string,
    onAccepted?: (id: string) => void,
  ): Promise<string | undefined> {
    const cleanPrompt = initialPrompt.trim()
    if (cleanPrompt === '') return undefined
    this.update({ heroBusy: true, error: undefined })
    try {
      const cleanTitle = title?.trim()
      const id = await runAction({
        action: 'create',
        profileId,
        cwd,
        initialPrompt: cleanPrompt,
        ...workspaceId ? { workspaceId } : {},
        ...cleanTitle === undefined || cleanTitle === '' ? {} : { title: cleanTitle },
        ...stagedId === undefined || stagedId === '' ? {} : { stagedId },
      }, new AbortController().signal)
      if (id !== undefined) {
        onAccepted?.(id)
        writeStoredId(PROFILE_KEY, profileId)
        this.update({ heroDraft: '', heroProfileId: profileId, stagedFocus: undefined })
        await this.refresh()
      }
      return id
    } catch (error) {
      this.update({ error: messageOf(error) })
      return undefined
    } finally {
      this.update({ heroBusy: false })
    }
  }

  /** Hand ownership of an ACP session back to DSH in place with zero copy. */
  async release(
    id = this.snapshot.activeId,
    force = false,
    options?: { readonly onError?: (message: string) => void },
  ): Promise<boolean> {
    if (!id || !this.canMutate(id)) return false
    this.suppressedAutoFlush.add(id)
    this.addId('busyIds', id)
    try {
      const ok = await this.act({ action: 'release', id, ...force ? { force: true } : {} }, options)
      if (ok && !this.disposed) {
        const nextQueues = { ...this.snapshot.queues }
        delete nextQueues[id]
        this.update({ queues: nextQueues })
        await this.refresh()
        void this.refreshNativeSessions?.().catch(() => {})
      }
      return ok
    } finally {
      this.removeId('busyIds', id)
    }
  }

  async cancel(id = this.snapshot.activeId, force = false): Promise<void> {
    if (!id || !this.canMutate(id)) return
    this.suppressedAutoFlush.add(id)
    if (!force) this.addId('cancellingIds', id)
    try {
      await this.act({ action: 'cancel', id, ...force ? { force: true } : {} })
    } finally {
      this.removeId('cancellingIds', id)
    }
  }

  /** Stop one tracked ACP child process by its child ID. */
  async stopProcess(id: string): Promise<boolean> {
    const child = this.snapshot.state?.processes?.find(process => process.id === id)
    if (!child || child.status === 'stopping' || this.snapshot.busyIds.includes(id)) return false
    if (child.conversationId) {
      if (!this.canMutate(child.conversationId)) return false
      this.suppressedAutoFlush.add(child.conversationId)
    }
    this.addId('busyIds', id)
    try {
      return await this.act({ action: 'stop_process', id })
    } finally {
      this.removeId('busyIds', id)
    }
  }

  async disconnect(id = this.snapshot.activeId): Promise<void> {
    if (!id || !this.canMutate(id)) return
    this.suppressedAutoFlush.add(id)
    this.addId('busyIds', id)
    try {
      await this.act({ action: 'disconnect', id })
    } finally {
      this.removeId('busyIds', id)
    }
  }

  async restart(fresh = false, id = this.snapshot.activeId): Promise<void> {
    if (!id || !this.canMutate(id)) return
    this.addId('busyIds', id)
    try {
      await this.act({ action: 'restart', id, ...fresh ? { fresh: true } : {} })
    } finally {
      this.removeId('busyIds', id)
    }
  }

  async rename(title: string, id = this.snapshot.activeId): Promise<boolean> {
    if (!id || !this.canMutate(id) || title.trim() === '') return false
    return this.act({ action: 'rename', id, title: title.trim() })
  }

  async remove(id = this.snapshot.activeId): Promise<void> {
    if (!id || this.disposed || this.snapshot.unavailable) return
    if (!await this.act({ action: 'delete', id })) return
    this.suppressedAutoFlush.delete(id)
    this.lastStatuses.delete(id)
    const nextDrafts = { ...this.snapshot.drafts }
    delete nextDrafts[id]
    const nextQueues = { ...this.snapshot.queues }
    delete nextQueues[id]
    this.update({
      drafts: nextDrafts,
      queues: nextQueues,
      ...this.snapshot.activeId === id ? { active: undefined } : {},
    })
    this.syncNativeDraft?.(id, '')
    if (!this.hasLiveStream) await this.refreshState(true)
  }

  async setConfig(optionId: string, value: AcpConfigValue, id = this.snapshot.activeId): Promise<void> {
    if (!id || !this.canMutate(id)) return
    this.addId('busyIds', id)
    try {
      await this.act({ action: 'config', id, optionId, value })
    } finally {
      this.removeId('busyIds', id)
    }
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
    if (!this.streamConnected || this.eventSource === undefined) return false
    const expectedKey = this.snapshot.activeId ?? '__state__'
    return this.streamKey === expectedKey
  }

  private canMutate(id: string): boolean {
    const summary = this.snapshot.state?.conversations.find(item => item.id === id)
    return !this.disposed && !this.snapshot.unavailable && summary !== undefined && !summary.released
  }

  private canPrompt(id: string): boolean {
    const source = currentConversation(this.snapshot, id)
    return !!source && this.canMutate(id) && !!this.snapshot.state?.profiles.some(p => p.id === source.profileId)
      && (source.live || source.status === 'starting' || !source.hasSession || source.canLoadSession !== false)
  }

  private handleFailure(error: unknown, onError?: (message: string) => void): void {
    const message = messageOf(error)
    if (onError !== undefined) onError(message)
    else this.update({ error: message })
    if (error instanceof AcpApiError && error.code === 'released') void this.refresh()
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
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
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
      || (typeof document !== 'undefined' && document.hidden)
    ) {
      this.closeStream()
      return
    }
    if (typeof EventSource === 'undefined') return
    const watchId = this.snapshot.activeId
    const nextKey = watchId ?? '__state__'
    if (this.eventSource !== undefined && this.streamKey === nextKey) return
    this.openStream(watchId, nextKey)
  }

  private openStream(watchId: string | undefined, key: string): void {
    this.closeStream()
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    this.streamKey = key

    const source = new EventSource(eventsUrl(watchId))
    this.eventSource = source
    let receivedState = false
    let receivedDetail = false

    source.addEventListener('open', () => {
      if (this.eventSource !== source) return
      this.streamConnected = true
      this.reconnectDelay = MIN_RECONNECT_MS
    })

    source.addEventListener('state', (event: Event) => {
      if (this.eventSource !== source) return
      try {
        const state = JSON.parse((event as MessageEvent<string>).data) as AcpStateView
        if (receivedState && state.revision <= (this.snapshot.state?.revision ?? -1)) return
        if (!receivedState) this.stateRequest?.abort()
        this.applyState(state, !receivedState)
        receivedState = true
      } catch {
        // Ignore malformed frame.
      }
    })

    source.addEventListener('conversation', (event: Event) => {
      if (this.eventSource !== source) return
      try {
        const detail = JSON.parse((event as MessageEvent<string>).data) as AcpConversationDetail
        if (detail.conversation.id !== watchId || watchId !== this.snapshot.activeId) return
        if (!receivedDetail) this.conversationRequest?.abort()
        this.applyConversation(detail.conversation, !receivedDetail)
        receivedDetail = true
      } catch {
        // Ignore malformed frame.
      }
    })

    source.addEventListener('deleted', (event: Event) => {
      if (this.eventSource !== source) return
      try {
        const payload = JSON.parse((event as MessageEvent<string>).data) as { readonly id?: string }
        if (payload.id !== undefined) {
          this.suppressedAutoFlush.delete(payload.id)
          this.lastStatuses.delete(payload.id)
          const nextQueues = { ...this.snapshot.queues }
          const hadQueue = payload.id in nextQueues
          if (hadQueue) delete nextQueues[payload.id]
          const nextDrafts = { ...this.snapshot.drafts }
          const hadDraft = payload.id in nextDrafts
          if (hadDraft) delete nextDrafts[payload.id]
          if (hadQueue || hadDraft || this.snapshot.active?.id === payload.id) {
            this.update({
              ...hadQueue ? { queues: nextQueues } : {},
              ...hadDraft ? { drafts: nextDrafts } : {},
              ...this.snapshot.active?.id === payload.id ? { active: undefined } : {},
            })
          }
          this.syncNativeDraft?.(payload.id, '')
        }
      } catch {
        // Ignore malformed frame.
      }
    })

    source.onerror = () => {
      if (this.eventSource !== source) return
      this.closeStream()
      if (this.disposed || this.snapshot.unavailable || this.totalRefs === 0) return
      const delay = this.reconnectDelay
      this.reconnectDelay = Math.min(MAX_RECONNECT_MS, this.reconnectDelay * 2)
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined
        this.syncStream()
      }, delay)
    }
  }

  private closeStream(): void {
    if (this.eventSource !== undefined) {
      this.eventSource.close()
      this.eventSource = undefined
    }
    this.streamKey = undefined
    this.streamConnected = false
  }

  private stop(): void {
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    this.closeStream()
    this.unbindVisibility()
    this.stateRequest?.abort()
    this.stateRequest = undefined
    this.conversationRequest?.abort()
    this.conversationRequest = undefined
  }

  private applyState(state: AcpStateView, newStream = false): void {
    const activeId = this.snapshot.activeId
    const presentIds = new Set(state.conversations.map(conv => conv.id))
    for (const tracked of [...this.lastStatuses.keys()]) {
      if (!presentIds.has(tracked)) this.lastStatuses.delete(tracked)
    }

    const toFlush: string[] = []
    for (const conv of state.conversations) {
      if (conv.id === activeId && this.watchedIds.has(conv.id)) continue
      if (this.shouldAutoFlush(conv, newStream)) toFlush.push(conv.id)
    }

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
    for (const id of toFlush) {
      void this.flushNextQueued(id)
    }
  }

  private shouldAutoFlush(conversation: AcpConversationSummary, newStream: boolean): boolean {
    const { id, status } = conversation
    const previous = this.lastStatuses.get(id)
    this.lastStatuses.set(id, status)
    if (conversation.released || status !== 'idle' || (previous !== 'running' && previous !== 'starting')) return false
    if (this.suppressedAutoFlush.delete(id) || isNonNormalStopReason(conversation.stopReason)) return false
    if (!this.snapshot.queues[id]?.length) return false
    return !newStream || (currentConversation(this.snapshot, id)?.revision ?? 0) <= conversation.revision
  }

  private applyConversation(conversation: AcpConversationView, newStream = false): void {
    if (conversation.id !== this.snapshot.activeId) return
    const prev = this.snapshot.active
    if (!newStream && prev?.id === conversation.id && prev.revision >= conversation.revision) return
    const flush = this.shouldAutoFlush(conversation, newStream)
    this.update({
      active: conversation,
      cancellingIds: conversation.status === 'running' || conversation.status === 'starting'
        ? this.snapshot.cancellingIds
        : this.snapshot.cancellingIds.filter(id => id !== conversation.id),
    })
    if (flush) void this.flushNextQueued(conversation.id)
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

  private async flushNextQueued(id: string): Promise<void> {
    if (this.disposed || this.flushingIds.has(id)) return
    const current = currentConversation(this.snapshot, id)
    if (!current || current.released || isNonNormalStopReason(current.stopReason)) return
    const first = this.snapshot.queues[id]?.[0]
    if (first === undefined) return
    this.flushingIds.add(id)
    try {
      await this.sendQueuedNow(first.id, id)
    } finally {
      this.flushingIds.delete(id)
    }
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
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = undefined
        this.closeStream()
        this.conversationRequest?.abort()
        this.conversationRequest = undefined
        this.update({
          loaded: true,
          unavailable: true,
          error: undefined,
          state: undefined,
          active: undefined,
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
        panelActive: true,
        view: 'conversation' as const,
        conversationId: activeId,
        ...conv?.profileId === undefined ? {} : { profileId: conv.profileId },
        ...conv?.cwd === undefined ? {} : { cwd: conv.cwd },
        ...conv?.acpSessionId === undefined ? {} : { acpSessionId: conv.acpSessionId },
        ...conv?.status === undefined ? {} : { status: conv.status },
        ...conv?.live === undefined ? {} : { live: conv.live },
      })
    }
    if (this.heroRefs <= 0) return INACTIVE_SESSION_SNAPSHOT
    const profiles = this.snapshot.state?.profiles ?? []
    const staged = this.snapshot.state?.staged
    const defaultCwd = this.snapshot.state?.defaultCwd?.trim() ?? ''
    const cwd = this.snapshot.stagedFocus?.cwd
      ?? this.heroWorkspaceCwd
      ?? this.heroResolvedCwd
      ?? staged?.cwd
      ?? (defaultCwd !== '' ? defaultCwd : undefined)
    const focusedProfile = this.snapshot.stagedFocus?.profileId
    const selectedExplicit = (focusedProfile ?? this.snapshot.heroProfileId) !== undefined
      && (profiles.length === 0 || profiles.some(p => p.id === (focusedProfile ?? this.snapshot.heroProfileId)))
      ? (focusedProfile ?? this.snapshot.heroProfileId)
      : undefined
    const profileId = selectedExplicit
      ?? this.heroResolvedProfileId
      ?? (staged !== undefined && staged.cwd === cwd ? staged.profileId : undefined)
      ?? profiles[0]?.id
    const activeStaged = staged !== undefined
      && profileId !== undefined
      && staged.profileId === profileId
      && staged.cwd === cwd
      ? staged
      : undefined
    return Object.freeze({
      panelActive: true,
      view: 'hero' as const,
      ...profileId === undefined ? {} : { profileId },
      ...cwd === undefined || cwd === '' ? {} : { cwd },
      ...activeStaged !== undefined
        ? { status: (activeStaged.status === 'starting' ? 'starting' : 'idle') as AcpConversationStatus, live: true }
        : { live: false },
    })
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
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      ...bumpErrorSeq ? { errorSeq: this.snapshot.errorSeq + 1 } : {},
    }
    this.syncActiveSessionSnapshot()
    for (const listener of this.listeners) listener()
  }
}
