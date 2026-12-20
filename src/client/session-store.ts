/**
 * Shared reactive store for interactive ACP sessions (main page and activity hub).
 *
 * Uses Server-Sent Events (`/api/acp-agents/sessions/events`) for real-time
 * streaming and catalog updates, falling back to revision-checked HTTP fetches
 * when SSE is unavailable or recovering. Drafts are preserved per conversation
 * and only cleared once the Host accepts the prompt.
 *
 * @module @miorin/dsh-acp-agents/client/session-store
 */

import type {
  AcpActiveSessionService,
  AcpActiveSessionSnapshot,
} from '../lib/companion.js'
import type {
  AcpConfigValue,
  AcpConversationDetail,
  AcpConversationStatus,
  AcpConversationView,
  AcpEntriesDelta,
  AcpPermissionEntry,
  AcpStateView,
} from '../lib/session-protocol.js'
import {
  AcpApiError,
  createHandoff,
  eventsUrl,
  type HandoffReceipt,
  type HandoffRequest,
  loadConversation,
  loadState,
  runAction,
} from './session-api.js'

const ACTIVE_KEY = 'dsh-acp-agents.session.active'
const TABS_KEY = 'dsh-acp-agents.session.tabs'
const WORKSPACE_KEY = 'dsh-acp-agents.session.last-workspace'
const MIN_RECONNECT_MS = 1_000
const MAX_RECONNECT_MS = 15_000

/** One prompt queued while an ACP conversation is busy. */
export interface QueuedPrompt {
  readonly id: string
  readonly text: string
  readonly createdAt: number
}

/** Keep a receipt across tab changes until the user dismisses it. */
export type HandoffState =
  | { readonly phase: 'saving'; readonly path: string }
  | { readonly phase: 'saved'; readonly path: string; readonly receipt: HandoffReceipt
      readonly overview: { turns: number; tools: number; problems: number } }
  | { readonly phase: 'failed'; readonly code: string }

/** Observable UI snapshot for all interactive session surfaces. */
export interface SessionStoreSnapshot {
  readonly loaded: boolean
  readonly unavailable: boolean
  readonly state: AcpStateView | undefined
  readonly active: AcpConversationView | undefined
  readonly activeId: string | undefined
  readonly tabs: readonly string[]
  readonly handoffs: ReadonlyMap<string, HandoffState>
  readonly drafts: Readonly<Record<string, string>>
  readonly queues: Readonly<Record<string, readonly QueuedPrompt[]>>
  readonly heroDraft: string
  readonly heroProfileId: string | undefined
  readonly heroCwd: string | undefined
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
  readonly activityHub: boolean
}

const EMPTY: SessionStoreSnapshot = {
  loaded: false,
  unavailable: false,
  state: undefined,
  active: undefined,
  activeId: undefined,
  tabs: [],
  handoffs: new Map(),
  drafts: {},
  queues: {},
  heroDraft: '',
  heroProfileId: undefined,
  heroCwd: undefined,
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
  activityHub: false,
}

function readStoredId(key: string): string | undefined {
  try {
    const value = localStorage.getItem(key)
    return value !== null && value !== '' ? value : undefined
  } catch {
    return undefined
  }
}

function storeActiveId(id: string | undefined): void {
  try {
    if (id === undefined || id === '') localStorage.removeItem(ACTIVE_KEY)
    else localStorage.setItem(ACTIVE_KEY, id)
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function readTabs(activeId: string | undefined): string[] {
  const tabs = new Set<string>()
  try {
    const saved: unknown = JSON.parse(readStoredId(TABS_KEY) ?? '[]')
    if (Array.isArray(saved)) {
      for (const id of saved) if (typeof id === 'string' && id) tabs.add(id)
    }
  } catch { /* A corrupt entry must not hide the last active conversation. */ }
  if (activeId) tabs.add(activeId)
  return [...tabs]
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

/** Shared store backing the main ACP Sessions panel and activity hub. */
export class AcpSessionStore {
  private snapshot: SessionStoreSnapshot
  private activeSessionSnapshot: AcpActiveSessionSnapshot = INACTIVE_SESSION_SNAPSHOT
  private readonly listeners = new Set<() => void>()
  private readonly activeSessionListeners = new Set<() => void>()
  private totalRefs = 0
  private mainRefs = 0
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
  private returnTab: string | undefined

  constructor(private readonly refreshNativeSessions?: () => Promise<void>) {
    const activeId = readStoredId(ACTIVE_KEY)
    this.snapshot = {
      ...EMPTY,
      activeId,
      tabs: readTabs(activeId),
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

  /** Reactive companion service exposing the currently focused `acp-sessions` stage snapshot. */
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
   * @param watchActive - true when the main page is displaying the active transcript.
   */
  start(watchActive = false): () => void {
    if (this.disposed) return () => {}
    this.totalRefs += 1
    const prevMain = this.mainRefs
    if (watchActive) this.mainRefs += 1
    const first = this.totalRefs === 1
    const becameMain = watchActive && prevMain === 0 && this.mainRefs === 1

    if (becameMain) {
      this.syncActiveSessionSnapshot()
    }
    if (first) {
      this.bindVisibility()
      void this.refreshState()
    }
    if ((first || becameMain) && !this.snapshot.unavailable && this.snapshot.activeId !== undefined && this.mainRefs > 0) {
      void this.refreshConversation()
    }
    this.syncStream()

    let released = false
    return () => {
      if (released) return
      released = true
      this.totalRefs = Math.max(0, this.totalRefs - 1)
      const prevMainOnExit = this.mainRefs
      if (watchActive) this.mainRefs = Math.max(0, this.mainRefs - 1)
      if (watchActive && prevMainOnExit > 0 && this.mainRefs === 0) {
        this.syncActiveSessionSnapshot()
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
    this.mainRefs = 0
    this.stop()
    this.syncActiveSessionSnapshot()
    this.listeners.clear()
    this.activeSessionListeners.clear()
  }

  async handoff(request: HandoffRequest, tools: number, problems: number): Promise<void> {
    const { id, workspacePath: path } = request
    const previous = this.snapshot.handoffs.get(id)
    if (this.disposed || this.snapshot.unavailable || this.snapshot.active?.id !== id
      || (previous && previous.phase !== 'failed')) return
    if (this.snapshot.active.revision !== request.revision) {
      this.setHandoff(id, { phase: 'failed', code: 'stale-preview' })
      return
    }
    this.setHandoff(id, { phase: 'saving', path })
    try {
      const receipt = await createHandoff(request)
      // Refresh even if the user dismissed the dialog while saving. A list failure must
      // never turn a successful import into an invitation to create another Session.
      if (!this.disposed) void this.refreshNativeSessions?.().catch(() => {})
      this.setHandoff(id, { phase: 'saved', path, receipt, overview: { turns: request.turns.length, tools, problems } })
    } catch (error) {
      this.setHandoff(id, { phase: 'failed', code: error instanceof AcpApiError ? error.code : 'handoff' })
    }
  }

  dismissHandoff(id: string): void {
    const current = this.snapshot.handoffs.get(id)
    if (!current || current.phase === 'saving') return
    const handoffs = new Map(this.snapshot.handoffs)
    handoffs.delete(id)
    this.update({ handoffs })
  }

  private setHandoff(id: string, state: HandoffState): void {
    this.update({ handoffs: new Map(this.snapshot.handoffs).set(id, state) })
  }

  /** Re-read catalog state and active conversation manually. */
  async refresh(): Promise<void> {
    if (this.disposed) return
    if (this.snapshot.unavailable) this.update({ unavailable: false })
    await this.refreshState(true)
    if (!this.snapshot.unavailable && this.snapshot.activeId !== undefined && this.mainRefs > 0) {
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

  /** All entry points share one ordered set, independent of catalog activity order. */
  select(id: string | undefined): Promise<void> {
    const { tabs, activeId } = this.snapshot
    if (!id && activeId) this.returnTab = activeId
    return this.activate(id, id && !tabs.includes(id) ? [...tabs, id] : tabs)
  }

  /** Closing a tab never changes the conversation, its process, or its draft. */
  closeTab(id: string | undefined): void {
    const { tabs, activeId } = this.snapshot
    if (id === undefined) {
      if (!activeId) void this.select(this.returnTab ?? tabs.at(-1))
    } else if (tabs.includes(id)) {
      this.retainTabs(tabs.filter(tab => tab !== id))
    }
  }

  private retainTabs(remaining: readonly string[]): void {
    const { tabs, activeId } = this.snapshot
    if (remaining.length === tabs.length) return
    const neighbor = (id: string) => {
      const index = tabs.indexOf(id)
      return tabs.slice(index + 1).find(tab => remaining.includes(tab)) ?? remaining.at(-1)
    }
    if (this.returnTab && !remaining.includes(this.returnTab)) this.returnTab = neighbor(this.returnTab)
    if (activeId && !remaining.includes(activeId)) void this.activate(neighbor(activeId), remaining)
    else this.update({ tabs: remaining })
  }

  private async activate(id: string | undefined, tabs: readonly string[]): Promise<void> {
    const changed = id !== this.snapshot.activeId
    if (!changed && (id === undefined || this.snapshot.active?.id === id)) return
    this.conversationRequest?.abort()
    this.conversationRequest = undefined
    storeActiveId(id)
    this.update({
      activeId: id,
      tabs,
      active: changed ? undefined : this.snapshot.active,
      error: undefined,
    })
    this.syncStream()
    if (id !== undefined) {
      await this.refreshConversation(true)
    }
  }

  setDraft(id: string, text: string): void {
    if (this.snapshot.drafts[id] === text) return
    const next = { ...this.snapshot.drafts }
    if (text === '') delete next[id]
    else next[id] = text
    this.update({ drafts: next })
  }

  setHeroDraft(text: string): void {
    if (this.snapshot.heroDraft === text) return
    this.update({ heroDraft: text })
  }

  setHeroProfile(profileId: string | undefined): void {
    const staged = this.snapshot.state?.staged
    if (staged !== undefined && profileId !== undefined && staged.profileId !== profileId) {
      void this.unstageHero(staged.id)
    }
    if (this.snapshot.heroProfileId === profileId) return
    this.update({ heroProfileId: profileId })
  }

  /** Only a pick in the ACP workspace menu updates the persisted preference. */
  pickHeroWorkspace(workspaceId: string, nextCwd?: string): void {
    try {
      localStorage.setItem(WORKSPACE_KEY, workspaceId)
    } catch {
      // The selection still works for this page if storage is unavailable.
    }
    this.heroWorkspaceCwd = nextCwd
    const staged = this.snapshot.state?.staged
    if (staged !== undefined && (nextCwd === undefined || staged.cwd !== nextCwd)) {
      void this.unstageHero(staged.id)
    }
    this.update({ lastWorkspaceId: workspaceId, heroCwd: undefined })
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

  /** Switch to the Hero view pre-selected with a specific profile and working directory. */
  async openHeroWith(profileId: string | undefined, cwd: string | undefined): Promise<void> {
    if (cwd !== undefined) this.heroWorkspaceCwd = undefined
    const staged = this.snapshot.state?.staged
    if (staged !== undefined && (staged.profileId !== profileId || staged.cwd !== cwd)) {
      void this.unstageHero(staged.id)
    }
    this.update({ heroProfileId: profileId, heroCwd: cwd })
    await this.select(undefined)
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

  /** Send a message in the active conversation; clears its draft only on success. */
  async send(text: string, id = this.snapshot.activeId): Promise<boolean> {
    const trimmed = text.trim()
    if (id === undefined || trimmed === '') return false
    this.suppressedAutoFlush.delete(id)
    this.addId('sendingIds', id)
    this.update({ error: undefined })
    try {
      await runAction({ action: 'prompt', id, text: trimmed }, new AbortController().signal)
      this.setDraft(id, '')
      if (!this.hasLiveStream) await this.refreshConversation(true)
      return true
    } catch (error) {
      this.update({ error: messageOf(error) })
      return false
    } finally {
      this.removeId('sendingIds', id)
    }
  }

  /** Steer a running ACP turn with a mid-turn follow-up; clears its draft only on success. */
  async steer(text: string, id = this.snapshot.activeId): Promise<boolean> {
    const trimmed = text.trim()
    if (id === undefined || trimmed === '' || this.snapshot.steeringIds.includes(id)) return false
    this.suppressedAutoFlush.delete(id)
    this.addId('steeringIds', id)
    this.update({ error: undefined })
    try {
      await runAction({ action: 'steer', id, text: trimmed }, new AbortController().signal)
      this.setDraft(id, '')
      if (!this.hasLiveStream && this.snapshot.activeId === id) await this.refreshConversation(true)
      return true
    } catch (error) {
      this.update({ error: messageOf(error) })
      return false
    } finally {
      this.removeId('steeringIds', id)
    }
  }

  /** Queue a follow-up prompt while a turn is running; clears the current draft. */
  enqueue(text: string, id = this.snapshot.activeId): boolean {
    const trimmed = text.trim()
    if (id === undefined || trimmed === '') return false
    this.queueSeq += 1
    const item: QueuedPrompt = {
      id: `q-${String(this.queueSeq)}`,
      text: trimmed,
      createdAt: Date.now(),
    }
    const existing = this.snapshot.queues[id] ?? []
    const nextDrafts = { ...this.snapshot.drafts }
    delete nextDrafts[id]
    this.update({
      drafts: nextDrafts,
      queues: { ...this.snapshot.queues, [id]: [...existing, item] },
    })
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
    if (id === undefined) return false
    const summary = this.snapshot.active?.id === id
      ? this.snapshot.active
      : this.snapshot.state?.conversations.find(conv => conv.id === id)
    if (
      summary === undefined
      || summary.status === 'running'
      || summary.status === 'starting'
      || (!summary.live && summary.hasSession && summary.canLoadSession === false)
    ) {
      return false
    }
    const existing = this.snapshot.queues[id] ?? []
    const index = existing.findIndex(item => item.id === itemId)
    if (index < 0) return false
    const item = existing[index]!
    const remaining = [...existing.slice(0, index), ...existing.slice(index + 1)]
    const nextQueues = { ...this.snapshot.queues }
    if (remaining.length === 0) delete nextQueues[id]
    else nextQueues[id] = remaining
    this.suppressedAutoFlush.delete(id)
    const sendingIds = this.snapshot.sendingIds.includes(id)
      ? this.snapshot.sendingIds
      : [...this.snapshot.sendingIds, id]
    this.update({ queues: nextQueues, sendingIds, error: undefined })
    try {
      await runAction({ action: 'prompt', id, text: item.text }, new AbortController().signal)
      if (!this.hasLiveStream && this.snapshot.activeId === id) await this.refreshConversation(true)
      return true
    } catch (error) {
      const current = this.snapshot.queues[id] ?? []
      const restored = [...current.slice(0, Math.min(index, current.length)), item, ...current.slice(Math.min(index, current.length))]
      this.update({
        queues: { ...this.snapshot.queues, [id]: restored },
        error: messageOf(error),
      })
      return false
    } finally {
      this.removeId('sendingIds', id)
    }
  }

  /** Steer a specific queued prompt directly into the running turn; restores it on failure. */
  async steerQueued(itemId: string, id = this.snapshot.activeId): Promise<boolean> {
    if (id === undefined || this.snapshot.steeringIds.includes(id)) return false
    const summary = this.snapshot.active?.id === id
      ? this.snapshot.active
      : this.snapshot.state?.conversations.find(conv => conv.id === id)
    if (
      summary === undefined
      || !summary.live
      || summary.canSteer !== true
      || summary.status !== 'running'
      || summary.cancelling
      || summary.pendingPermission
    ) {
      return false
    }
    const existing = this.snapshot.queues[id] ?? []
    const index = existing.findIndex(item => item.id === itemId)
    if (index < 0) return false
    const item = existing[index]!
    const remaining = [...existing.slice(0, index), ...existing.slice(index + 1)]
    const nextQueues = { ...this.snapshot.queues }
    if (remaining.length === 0) delete nextQueues[id]
    else nextQueues[id] = remaining
    this.suppressedAutoFlush.delete(id)
    const steeringIds = this.snapshot.steeringIds.includes(id)
      ? this.snapshot.steeringIds
      : [...this.snapshot.steeringIds, id]
    this.update({ queues: nextQueues, steeringIds, error: undefined })
    try {
      await runAction({ action: 'steer', id, text: item.text }, new AbortController().signal)
      if (!this.hasLiveStream && this.snapshot.activeId === id) await this.refreshConversation(true)
      return true
    } catch (error) {
      const current = this.snapshot.queues[id] ?? []
      const insertAt = Math.min(index, current.length)
      const restored = [...current.slice(0, insertAt), item, ...current.slice(insertAt)]
      this.update({
        queues: { ...this.snapshot.queues, [id]: restored },
        error: messageOf(error),
      })
      return false
    } finally {
      this.removeId('steeringIds', id)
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

  /** Create a conversation when sending the opening user prompt. */
  async create(
    profileId: string,
    cwd: string,
    initialPrompt: string,
    title?: string,
    stagedId?: string,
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
        ...cleanTitle === undefined || cleanTitle === '' ? {} : { title: cleanTitle },
        ...stagedId === undefined || stagedId === '' ? {} : { stagedId },
      }, new AbortController().signal)
      if (id !== undefined) {
        this.setHeroDraft('')
        const { tabs, activeId } = this.snapshot
        const next = tabs.includes(id) ? tabs : [...tabs, id]
        // A slow create response must not steal focus from another tab.
        if (activeId === undefined) {
          storeActiveId(id)
          this.update({ activeId: id, active: undefined, tabs: next })
          this.syncStream()
        } else this.update({ tabs: next })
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

  async cancel(id = this.snapshot.activeId, force = false): Promise<void> {
    if (id === undefined) return
    this.suppressedAutoFlush.add(id)
    if (!force) this.addId('cancellingIds', id)
    try {
      await this.act({ action: 'cancel', id, ...force ? { force: true } : {} })
    } finally {
      this.removeId('cancellingIds', id)
    }
  }

  async disconnect(id = this.snapshot.activeId): Promise<void> {
    if (id === undefined) return
    this.suppressedAutoFlush.add(id)
    this.addId('busyIds', id)
    try {
      await this.act({ action: 'disconnect', id })
    } finally {
      this.removeId('busyIds', id)
    }
  }

  async restart(fresh = false, id = this.snapshot.activeId): Promise<void> {
    if (id === undefined) return
    this.addId('busyIds', id)
    try {
      await this.act({ action: 'restart', id, ...fresh ? { fresh: true } : {} })
    } finally {
      this.removeId('busyIds', id)
    }
  }

  async rename(title: string, id = this.snapshot.activeId): Promise<boolean> {
    if (id === undefined || title.trim() === '') return false
    try {
      this.update({ error: undefined })
      await runAction({ action: 'rename', id, title: title.trim() }, new AbortController().signal)
      if (!this.hasLiveStream) await this.refresh()
      return true
    } catch (error) {
      this.update({ error: messageOf(error) })
      return false
    }
  }

  async remove(id = this.snapshot.activeId): Promise<void> {
    if (id === undefined) return
    if (!await this.act({ action: 'delete', id })) return
    this.suppressedAutoFlush.delete(id)
    this.lastStatuses.delete(id)
    const nextDrafts = { ...this.snapshot.drafts }
    delete nextDrafts[id]
    const nextQueues = { ...this.snapshot.queues }
    delete nextQueues[id]
    this.closeTab(id)
    this.update({ drafts: nextDrafts, queues: nextQueues })
    if (!this.hasLiveStream) await this.refreshState(true)
  }

  async setConfig(optionId: string, value: AcpConfigValue): Promise<void> {
    const active = this.snapshot.active
    if (active === undefined) return
    this.addId('busyIds', active.id)
    try {
      await this.act({ action: 'config', id: active.id, optionId, value })
    } finally {
      this.removeId('busyIds', active.id)
    }
  }

  setActivityHub(activityHub: boolean): void {
    this.update({ activityHub })
  }

  isPending(id: string, requestId: string): boolean {
    if (this.disposed || this.snapshot.unavailable) return false
    const summary = this.snapshot.state?.conversations.find(item => item.id === id)
    if (!summary?.live || summary.cancelling || !summary.pendingPermission) return false
    if (summary.pendingPermissions) return summary.pendingPermissions.some(p => p.requestId === requestId)
    // A still-running older Host can only identify requests in the open transcript.
    const { active } = this.snapshot
    return active?.id === id && active.entries.some(p => p.kind === 'permission' && p.status === 'pending' && p.requestId === requestId)
  }

  /** Request IDs are UUIDs assigned by the Host. Never infer the target from the current selection. */
  async answerPermission(id: string, entry: AcpPermissionEntry, optionId: string | undefined, panel = false): Promise<boolean> {
    const { requestId } = entry
    const { answeringPermissions } = this.snapshot
    const current = () => !this.disposed && (panel
      ? this.snapshot.activityHub && this.isPending(id, requestId)
      : !this.snapshot.activityHub && this.snapshot.active?.id === id && this.snapshot.active.entries.some(
          item => item.kind === 'permission' && item.requestId === requestId && item.status === 'pending',
        ))
    if (entry.status !== 'pending' || answeringPermissions.includes(requestId) || !current()) return false
    if (optionId !== undefined && !entry.options.some(option => option.optionId === optionId)) return false
    this.update({ answeringPermissions: [...answeringPermissions, requestId] })
    let accepted = false
    try {
      if (!current()) return false
      await runAction({ action: 'permission', id, requestId, optionId }, new AbortController().signal)
      accepted = true
      if (!this.hasLiveStream) await this.refresh()
      return true
    } catch (error) {
      if (panel) throw error
      this.update({ error: messageOf(error) })
      return false
    } finally {
      // A successful HTTP response can arrive before the catalog withdraws the row.
      if (!accepted || !panel || !this.isPending(id, requestId)) {
        this.update({ answeringPermissions: this.snapshot.answeringPermissions.filter(item => item !== requestId) })
      }
    }
  }

  clearError(): void {
    if (this.snapshot.error !== undefined) this.update({ error: undefined })
  }

  private get hasLiveStream(): boolean {
    if (!this.streamConnected || this.eventSource === undefined) return false
    const expectedKey = this.mainRefs > 0 ? (this.snapshot.activeId ?? '__state__') : '__state__'
    return this.streamKey === expectedKey
  }

  private async act(request: Parameters<typeof runAction>[0]): Promise<boolean> {
    this.update({ error: undefined })
    try {
      await runAction(request, new AbortController().signal)
      if (!this.hasLiveStream) await this.refresh()
      return true
    } catch (error) {
      this.update({ error: messageOf(error) })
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
    const watchId = this.mainRefs > 0 ? this.snapshot.activeId : undefined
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

    source.addEventListener('open', () => {
      if (this.eventSource !== source) return
      this.streamConnected = true
      this.reconnectDelay = MIN_RECONNECT_MS
    })

    source.addEventListener('state', (event: Event) => {
      if (this.eventSource !== source) return
      try {
        const state = JSON.parse((event as MessageEvent<string>).data) as AcpStateView
        this.applyState(state)
      } catch {
        // Ignore malformed frame.
      }
    })

    source.addEventListener('conversation', (event: Event) => {
      if (this.eventSource !== source) return
      try {
        const detail = JSON.parse((event as MessageEvent<string>).data) as AcpConversationDetail
        this.applyConversation(detail.conversation)
      } catch {
        // Ignore malformed frame.
      }
    })

    source.addEventListener('entries', (event: Event) => {
      if (this.eventSource !== source) return
      try {
        const delta = JSON.parse((event as MessageEvent<string>).data) as AcpEntriesDelta
        this.applyEntriesDelta(delta)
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
          this.closeTab(payload.id)
          if (hadQueue) this.update({ queues: nextQueues })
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

  private applyState(state: AcpStateView): void {
    const activeId = this.snapshot.activeId
    const presentIds = new Set(state.conversations.map(conv => conv.id))
    this.retainTabs(this.snapshot.tabs.filter(id => presentIds.has(id)))
    for (const tracked of [...this.lastStatuses.keys()]) {
      if (!presentIds.has(tracked)) this.lastStatuses.delete(tracked)
    }

    const toFlush: string[] = []
    for (const conv of state.conversations) {
      const handledByActive = conv.id === activeId && this.mainRefs > 0
      if (handledByActive) continue
      const prev = this.lastStatuses.get(conv.id)
      this.lastStatuses.set(conv.id, conv.status)
      if ((prev === 'running' || prev === 'starting') && conv.status === 'idle') {
        const suppressed = this.suppressedAutoFlush.delete(conv.id)
        const canSend = conv.live || !conv.hasSession || conv.canLoadSession !== false
        if (
          !suppressed
          && canSend
          && !conv.pendingPermission
          && (this.snapshot.queues[conv.id]?.length ?? 0) > 0
        ) {
          toFlush.push(conv.id)
        }
      }
    }

    const shouldUpdateState = !this.snapshot.loaded || this.snapshot.state?.revision !== state.revision
    const cancellingIds = this.snapshot.cancellingIds.filter(id =>
      state.conversations.some(conv => conv.id === id && (conv.status === 'running' || conv.status === 'starting')),
    )
    const clearingInitialError = !this.snapshot.loaded && this.snapshot.error !== undefined

    if (shouldUpdateState || this.snapshot.unavailable || clearingInitialError || cancellingIds.length !== this.snapshot.cancellingIds.length) {
      const answeringPermissions = this.snapshot.answeringPermissions.filter(requestId => state.conversations.some(conv =>
        conv.pendingPermission && (conv.pendingPermissions?.some(p => p.requestId === requestId) ?? conv.id === activeId),
      ))
      this.update({
        loaded: true,
        unavailable: false,
        state,
        answeringPermissions,
        ...clearingInitialError ? { error: undefined } : {},
        cancellingIds,
      })
    }
    for (const id of toFlush) {
      void this.flushNextQueued(id)
    }
  }

  private applyConversation(conversation: AcpConversationView): void {
    if (conversation.id !== this.snapshot.activeId) return
    const prev = this.snapshot.active
    if (prev?.id === conversation.id && prev.revision === conversation.revision) return
    const prevStatus = prev?.id === conversation.id ? prev.status : this.lastStatuses.get(conversation.id)
    this.lastStatuses.set(conversation.id, conversation.status)
    const settledToIdle = (prevStatus === 'running' || prevStatus === 'starting') && conversation.status === 'idle'
    this.update({
      active: conversation,
      cancellingIds: conversation.status === 'running' || conversation.status === 'starting'
        ? this.snapshot.cancellingIds
        : this.snapshot.cancellingIds.filter(id => id !== conversation.id),
    })
    if (settledToIdle) {
      const suppressed = this.suppressedAutoFlush.delete(conversation.id)
      const canSend = conversation.live || !conversation.hasSession || conversation.canLoadSession !== false
      if (
        !suppressed
        && canSend
        && !conversation.pendingPermission
        && conversation.stopReason !== 'cancelled'
        && (this.snapshot.queues[conversation.id]?.length ?? 0) > 0
      ) {
        void this.flushNextQueued(conversation.id)
      }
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

  private async flushNextQueued(id: string): Promise<void> {
    if (this.disposed || this.flushingIds.has(id)) return
    const first = this.snapshot.queues[id]?.[0]
    if (first === undefined) return
    this.flushingIds.add(id)
    try {
      await this.sendQueuedNow(first.id, id)
    } finally {
      this.flushingIds.delete(id)
    }
  }

  private applyEntriesDelta(delta: AcpEntriesDelta): void {
    const prev = this.snapshot.active
    if (prev === undefined || prev.id !== delta.id || delta.id !== this.snapshot.activeId) return
    if (delta.revision <= prev.revision) return
    const byId = new Map(delta.entries.map(entry => [entry.id, entry]))
    const matched = new Set<string>()
    const nextEntries = prev.entries.map(entry => {
      const updated = byId.get(entry.id)
      if (updated === undefined) return entry
      matched.add(entry.id)
      return updated
    })
    for (const entry of delta.entries) {
      if (!matched.has(entry.id)) nextEntries.push(entry)
    }
    this.update({
      active: {
        ...prev,
        revision: delta.revision,
        entries: nextEntries,
      },
    })
  }

  private async refreshState(force = false): Promise<void> {
    if (this.disposed || this.stateRequest !== undefined) return
    const controller = new AbortController()
    this.stateRequest = controller
    try {
      const previous = this.snapshot.state
      const since = force ? undefined : previous?.revision
      const state = await loadState(controller.signal, since)
      if (this.disposed || controller.signal.aborted) return
      // A catalog pushed while this read was in flight may already have withdrawn a permission.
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
        this.closeTab(id)
        return
      }
      this.update({ error: messageOf(error) })
    } finally {
      if (this.conversationRequest === controller) this.conversationRequest = undefined
    }
  }

  private computeActiveSessionSnapshot(): AcpActiveSessionSnapshot {
    if (this.disposed || this.mainRefs <= 0 || this.snapshot.unavailable) {
      return INACTIVE_SESSION_SNAPSHOT
    }
    const activeId = this.snapshot.activeId
    if (activeId === undefined) {
      const profiles = this.snapshot.state?.profiles ?? []
      const staged = this.snapshot.state?.staged
      const defaultCwd = this.snapshot.state?.defaultCwd?.trim() ?? ''
      const cwd = this.snapshot.heroCwd
        ?? this.heroWorkspaceCwd
        ?? this.heroResolvedCwd
        ?? staged?.cwd
        ?? (defaultCwd !== '' ? defaultCwd : undefined)
      const selectedExplicit = this.snapshot.heroProfileId !== undefined
        && (profiles.length === 0 || profiles.some(p => p.id === this.snapshot.heroProfileId))
        ? this.snapshot.heroProfileId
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
    const conv = this.snapshot.active?.id === activeId
      ? this.snapshot.active
      : this.snapshot.state?.conversations.find(item => item.id === activeId)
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
    if (patch.tabs && patch.tabs !== this.snapshot.tabs) {
      try { localStorage.setItem(TABS_KEY, JSON.stringify(patch.tabs)) } catch { /* In-memory tabs still work. */ }
    }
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
