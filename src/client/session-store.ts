/**
 * Shared reactive store for interactive ACP sessions (main page + left sidebar footer).
 *
 * Uses Server-Sent Events (`/api/acp-agents/sessions/events`) for real-time
 * streaming and catalog updates, falling back to revision-checked HTTP fetches
 * when SSE is unavailable or recovering. Drafts are preserved per conversation
 * and only cleared once the Host accepts the prompt.
 *
 * @module @miorin/dsh-acp-agents/client/session-store
 */

import type {
  AcpConfigValue,
  AcpConversationDetail,
  AcpConversationView,
  AcpEntriesDelta,
  AcpStateView,
} from '../lib/session-protocol.js'
import {
  AcpApiError,
  eventsUrl,
  loadConversation,
  loadState,
  runAction,
} from './session-api.js'

const ACTIVE_KEY = 'dsh-acp-agents.session.active'
const MIN_RECONNECT_MS = 1_000
const MAX_RECONNECT_MS = 15_000

/** Observable UI snapshot for all interactive session surfaces. */
export interface SessionStoreSnapshot {
  readonly loaded: boolean
  readonly unavailable: boolean
  readonly state: AcpStateView | undefined
  readonly active: AcpConversationView | undefined
  readonly activeId: string | undefined
  readonly drafts: Readonly<Record<string, string>>
  readonly heroDraft: string
  readonly error: string | undefined
  readonly errorSeq: number
  readonly busy: boolean
  readonly sending: boolean
  readonly cancellingIds: readonly string[]
  readonly answeringPermissions: readonly string[]
}

const EMPTY: SessionStoreSnapshot = {
  loaded: false,
  unavailable: false,
  state: undefined,
  active: undefined,
  activeId: undefined,
  drafts: {},
  heroDraft: '',
  error: undefined,
  errorSeq: 0,
  busy: false,
  sending: false,
  cancellingIds: [],
  answeringPermissions: [],
}

function activeIdFromStorage(): string | undefined {
  try {
    const value = localStorage.getItem(ACTIVE_KEY)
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Shared store backing both the main ACP Sessions panel and sidebar section. */
export class AcpSessionStore {
  private snapshot: SessionStoreSnapshot
  private readonly listeners = new Set<() => void>()
  private totalRefs = 0
  private mainRefs = 0
  private eventSource: EventSource | undefined
  private streamKey: string | undefined
  private streamConnected = false
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private reconnectDelay = MIN_RECONNECT_MS
  private stateRequest: AbortController | undefined
  private conversationRequest: AbortController | undefined
  private visibilityBound = false
  private disposed = false

  constructor() {
    const stored = activeIdFromStorage()
    this.snapshot = { ...EMPTY, activeId: stored }
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  readonly getSnapshot = (): SessionStoreSnapshot => this.snapshot

  /**
   * Retain the store while a UI surface is mounted.
   * @param watchActive - true when the main page is displaying the active transcript.
   */
  start(watchActive = false): () => void {
    if (this.disposed) return () => {}
    this.totalRefs += 1
    if (watchActive) this.mainRefs += 1
    const first = this.totalRefs === 1
    const becameMain = watchActive && this.mainRefs === 1

    if (first) {
      this.bindVisibility()
      void this.refreshState()
    }
    if ((first || becameMain) && !this.snapshot.unavailable && this.snapshot.activeId !== undefined && this.mainRefs > 0) {
      void this.refreshConversation()
    }
    this.syncStream()

    return () => {
      this.totalRefs = Math.max(0, this.totalRefs - 1)
      if (watchActive) this.mainRefs = Math.max(0, this.mainRefs - 1)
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
    this.listeners.clear()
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

  /** Select a conversation (`undefined` opens the Hero / New Session view). */
  async select(id: string | undefined): Promise<void> {
    const changed = id !== this.snapshot.activeId
    if (!changed && (id === undefined || this.snapshot.active?.id === id)) return
    this.conversationRequest?.abort()
    this.conversationRequest = undefined
    storeActiveId(id)
    this.update({
      activeId: id,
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

  /** Send a message in the active conversation; clears its draft only on success. */
  async send(text: string): Promise<boolean> {
    const active = this.snapshot.active
    const trimmed = text.trim()
    if (active === undefined || trimmed === '') return false
    this.update({ sending: true, error: undefined })
    try {
      await runAction({ action: 'prompt', id: active.id, text: trimmed }, new AbortController().signal)
      this.setDraft(active.id, '')
      if (!this.hasLiveStream) await this.refreshConversation(true)
      return true
    } catch (error) {
      this.update({ error: messageOf(error) })
      return false
    } finally {
      this.update({ sending: false })
    }
  }

  /** Create a conversation (optionally sending the first prompt immediately). */
  async create(profileId: string, cwd: string, title?: string, initialPrompt?: string): Promise<string | undefined> {
    this.update({ busy: true, error: undefined })
    try {
      const cleanTitle = title?.trim()
      const cleanPrompt = initialPrompt?.trim()
      const id = await runAction({
        action: 'create',
        profileId,
        cwd,
        ...cleanTitle === undefined || cleanTitle === '' ? {} : { title: cleanTitle },
        ...cleanPrompt === undefined || cleanPrompt === '' ? {} : { initialPrompt: cleanPrompt },
      }, new AbortController().signal)
      if (id !== undefined) {
        if (cleanPrompt !== undefined && cleanPrompt !== '') {
          this.setHeroDraft('')
        }
        storeActiveId(id)
        this.update({ activeId: id, active: undefined })
        this.syncStream()
        await this.refresh()
      }
      return id
    } catch (error) {
      this.update({ error: messageOf(error) })
      return undefined
    } finally {
      this.update({ busy: false })
    }
  }

  async cancel(id = this.snapshot.activeId): Promise<void> {
    if (id === undefined) return
    if (!this.snapshot.cancellingIds.includes(id)) {
      this.update({ cancellingIds: [...this.snapshot.cancellingIds, id] })
    }
    try {
      await this.act({ action: 'cancel', id })
    } finally {
      this.update({ cancellingIds: this.snapshot.cancellingIds.filter(item => item !== id) })
    }
  }

  async close(id = this.snapshot.activeId): Promise<void> {
    if (id === undefined) return
    await this.act({ action: 'close', id })
  }

  async restart(fresh = false, id = this.snapshot.activeId): Promise<void> {
    if (id === undefined) return
    this.update({ busy: true })
    try {
      await this.act({ action: 'restart', id, ...fresh ? { fresh: true } : {} })
    } finally {
      this.update({ busy: false })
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
    await this.act({ action: 'delete', id })
    const nextDrafts = { ...this.snapshot.drafts }
    delete nextDrafts[id]
    if (this.snapshot.activeId === id) {
      storeActiveId(undefined)
      this.update({ activeId: undefined, active: undefined, drafts: nextDrafts })
      this.syncStream()
    } else {
      this.update({ drafts: nextDrafts })
    }
    if (!this.hasLiveStream) await this.refreshState(true)
  }

  async setConfig(optionId: string, value: AcpConfigValue): Promise<void> {
    const active = this.snapshot.active
    if (active === undefined) return
    await this.act({ action: 'config', id: active.id, optionId, value })
  }

  async answerPermission(requestId: string, optionId: string | undefined): Promise<void> {
    const active = this.snapshot.active
    if (active === undefined) return
    if (!this.snapshot.answeringPermissions.includes(requestId)) {
      this.update({ answeringPermissions: [...this.snapshot.answeringPermissions, requestId] })
    }
    try {
      await this.act({
        action: 'permission',
        id: active.id,
        requestId,
        ...optionId === undefined ? {} : { optionId },
      })
    } finally {
      this.update({
        answeringPermissions: this.snapshot.answeringPermissions.filter(item => item !== requestId),
      })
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

  private async act(request: Parameters<typeof runAction>[0]): Promise<void> {
    this.update({ error: undefined })
    try {
      await runAction(request, new AbortController().signal)
      if (!this.hasLiveStream) await this.refresh()
    } catch (error) {
      this.update({ error: messageOf(error) })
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
        if (payload.id !== undefined && payload.id === this.snapshot.activeId) {
          storeActiveId(undefined)
          this.update({ activeId: undefined, active: undefined })
          this.syncStream()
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
    const staleActive = activeId !== undefined && !state.conversations.some(conv => conv.id === activeId)
    if (staleActive) storeActiveId(undefined)

    const shouldUpdateState = !this.snapshot.loaded || this.snapshot.state?.revision !== state.revision
    const cancellingIds = this.snapshot.cancellingIds.filter(id =>
      state.conversations.some(conv => conv.id === id && conv.status === 'running'),
    )
    const clearingInitialError = !this.snapshot.loaded && this.snapshot.error !== undefined

    if (shouldUpdateState || this.snapshot.unavailable || staleActive || clearingInitialError || cancellingIds.length !== this.snapshot.cancellingIds.length) {
      this.update({
        loaded: true,
        unavailable: false,
        state,
        ...clearingInitialError ? { error: undefined } : {},
        cancellingIds,
        ...staleActive ? { activeId: undefined, active: undefined } : {},
      })
      if (staleActive) this.syncStream()
    }
  }

  private applyConversation(conversation: AcpConversationView): void {
    if (conversation.id !== this.snapshot.activeId) return
    const prev = this.snapshot.active
    if (prev?.id === conversation.id && prev.revision === conversation.revision) return
    this.update({
      active: conversation,
      cancellingIds: conversation.status === 'running'
        ? this.snapshot.cancellingIds
        : this.snapshot.cancellingIds.filter(id => id !== conversation.id),
    })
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
      const since = force ? undefined : this.snapshot.state?.revision
      const state = await loadState(controller.signal, since)
      if (this.disposed || controller.signal.aborted) return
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
      if (this.snapshot.activeId !== id) return
      if (conversation !== undefined) this.applyConversation(conversation)
    } catch (error) {
      if (controller.signal.aborted) return
      if (error instanceof AcpApiError && error.status === 404) {
        storeActiveId(undefined)
        this.update({ activeId: undefined, active: undefined })
        this.syncStream()
        return
      }
      this.update({ error: messageOf(error) })
    } finally {
      if (this.conversationRequest === controller) this.conversationRequest = undefined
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
    for (const listener of this.listeners) listener()
  }
}
