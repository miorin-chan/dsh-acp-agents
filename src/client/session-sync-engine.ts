/**
 * Ref-counted conversation watching, SSE subscription lifecycle, visibility
 * handling, and revision-checked HTTP synchronization for `AcpSessionStore`.
 *
 * @module @miorin/dsh-acp-agents/client/session-sync-engine
 */

import { subscribeSse, type SseSubscription } from '@miorin/dsh-http-bridge/client'
import type {
  AcpConversationDetail,
  AcpConversationView,
  AcpStateView,
} from '../lib/session-protocol.js'
import {
  AcpApiError,
  eventsUrl,
  loadConversation,
  loadState,
} from './session-api.js'
import {
  messageOf,
  omitRecordKey,
  type SessionStorePatch,
  type SessionStoreSnapshot,
} from './session-selectors.js'

const MIN_RECONNECT_MS = 1_000
const MAX_RECONNECT_MS = 15_000

interface WatchedConversation {
  refs: number
  detail: AcpConversationView | undefined
  request: AbortController | undefined
}

export interface SessionSyncHost {
  readonly isDisposed: () => boolean
  readonly getSnapshot: () => SessionStoreSnapshot
  readonly update: (patch: SessionStorePatch) => void
  readonly syncNativeDraft?: ((id: string, text: string) => void) | undefined
  readonly onBlankSessionOwned: (id: string) => void
}

export class SessionSyncEngine {
  private totalRefs = 0
  private readonly watched = new Map<string, WatchedConversation>()
  private streamSubscription: SseSubscription | undefined
  private streamKey: string | undefined
  private streamConnected = false
  private stateRequest: AbortController | undefined
  private visibilityBound = false

  constructor(private readonly host: SessionSyncHost) {}

  get hasRefs(): boolean {
    return this.totalRefs > 0
  }

  get hasLiveStream(): boolean {
    if (!this.streamConnected || this.streamSubscription === undefined) return false
    const expectedKey = this.host.getSnapshot().activeId ?? '__state__'
    return this.streamKey === expectedKey
  }

  isWatched(id: string): boolean {
    return this.watched.has(id)
  }

  start(): () => void {
    if (this.host.isDisposed()) return () => {}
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
   * Observe full binding details while an ACP-owned conversation surface is
   * mounted. Ref-counted per conversation so split panes never cancel or
   * clobber each other.
   */
  watchConversation(id: string): () => void {
    if (this.host.isDisposed() || id === '') return () => {}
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
    const snapshot = this.host.getSnapshot()
    if (snapshot.activeId !== id) {
      this.host.update({ activeId: id, active: entry.detail })
    }
    if (!this.host.getSnapshot().unavailable && (isFirstForId || entry.detail === undefined)) {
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
        const latest = this.host.getSnapshot()
        const nextActiveById = omitRecordKey(latest.activeById, id)
        if (latest.activeId === id) {
          const nextId = this.watched.keys().next().value
          const nextDetail = nextId !== undefined ? this.watched.get(nextId)?.detail : undefined
          this.host.update({ activeId: nextId, active: nextDetail, activeById: nextActiveById })
          if (nextId !== undefined && !this.host.getSnapshot().unavailable && nextDetail === undefined) {
            void this.refreshConversation(nextId)
          }
        } else if (nextActiveById !== latest.activeById) {
          this.host.update({ activeById: nextActiveById })
        }
      }
      if (this.totalRefs === 0) {
        this.stop()
      } else {
        this.syncStream()
      }
    }
  }

  async refreshAll(): Promise<void> {
    await this.refreshState(true)
    if (!this.host.getSnapshot().unavailable && this.watched.size > 0) {
      await Promise.all([...this.watched.keys()].map(id => this.refreshConversation(id, true)))
    }
  }

  abortRequestsForDisable(): void {
    this.closeStream()
    this.stateRequest?.abort()
    this.stateRequest = undefined
    this.abortWatchedRequests(true)
  }

  dispose(): void {
    this.totalRefs = 0
    this.stop()
    this.watched.clear()
  }

  stop(): void {
    this.closeStream()
    this.unbindVisibility()
    this.stateRequest?.abort()
    this.stateRequest = undefined
    this.abortWatchedRequests(false)
  }

  async refreshState(force = false): Promise<void> {
    if (this.host.isDisposed() || (this.stateRequest && !force)) return
    this.stateRequest?.abort()
    const controller = new AbortController()
    this.stateRequest = controller
    try {
      const previous = this.host.getSnapshot().state
      const since = force ? undefined : previous?.revision
      const state = await loadState(controller.signal, since)
      if (this.host.isDisposed() || controller.signal.aborted) return
      const current = this.host.getSnapshot()
      if (current.state !== previous && state && state.revision < (current.state?.revision ?? 0)) return
      if (state !== undefined) this.applyState(state)
      else if (!current.loaded || current.unavailable) {
        this.host.update({ loaded: true, unavailable: false, error: undefined })
      }
      this.syncStream()
    } catch (error) {
      if (this.host.isDisposed() || controller.signal.aborted) return
      if (error instanceof AcpApiError && error.status === 404) {
        this.closeStream()
        this.abortWatchedRequests(true)
        this.host.update({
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
      this.host.update({ loaded: true, unavailable: false, error: messageOf(error) })
      this.syncStream()
    } finally {
      if (this.stateRequest === controller) this.stateRequest = undefined
    }
  }

  async refreshConversation(id: string, force = false): Promise<void> {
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
        const snapshot = this.host.getSnapshot()
        const nextActiveById = omitRecordKey(snapshot.activeById, id)
        this.host.update({
          activeById: nextActiveById,
          ...snapshot.active?.id === id ? { active: undefined } : {},
        })
        return
      }
      this.host.update({ error: messageOf(error) })
    } finally {
      if (entry.request === controller) entry.request = undefined
    }
  }

  private readonly onVisibility = (): void => {
    if (typeof document === 'undefined' || this.host.isDisposed()) return
    if (document.hidden) {
      this.closeStream()
      return
    }
    if (this.totalRefs > 0 && !this.host.getSnapshot().unavailable) {
      this.syncStream()
      void this.refreshAll()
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
    const snapshot = this.host.getSnapshot()
    if (
      this.host.isDisposed()
      || this.totalRefs === 0
      || !snapshot.loaded
      || snapshot.unavailable
      || typeof document === 'undefined'
      || document.hidden
    ) {
      this.closeStream()
      return
    }
    const watchId = snapshot.activeId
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
            if (receivedState && state.revision <= (this.host.getSnapshot().state?.revision ?? -1)) return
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
              const snapshot = this.host.getSnapshot()
              const nextDrafts = omitRecordKey(snapshot.drafts, deletedId)
              const hadDraft = nextDrafts !== snapshot.drafts
              const nextPendingEnqueues = omitRecordKey(snapshot.pendingEnqueues, deletedId)
              const hadPending = nextPendingEnqueues !== snapshot.pendingEnqueues
              const watchedEntry = this.watched.get(deletedId)
              if (watchedEntry !== undefined) {
                watchedEntry.request?.abort()
                watchedEntry.request = undefined
                watchedEntry.detail = undefined
              }
              const nextActiveById = omitRecordKey(snapshot.activeById, deletedId)
              const hadActiveById = nextActiveById !== snapshot.activeById
              if (hadDraft || hadPending || hadActiveById || snapshot.active?.id === deletedId) {
                this.host.update({
                  ...hadDraft ? { drafts: nextDrafts } : {},
                  ...hadPending ? { pendingEnqueues: nextPendingEnqueues } : {},
                  ...hadActiveById ? { activeById: nextActiveById } : {},
                  ...snapshot.active?.id === deletedId ? { active: undefined } : {},
                })
              }
              this.host.syncNativeDraft?.(deletedId, '')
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
        if (this.host.isDisposed() || this.host.getSnapshot().unavailable || this.totalRefs === 0) return false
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

  private applyState(state: AcpStateView, newStream = false): void {
    const snapshot = this.host.getSnapshot()
    const shouldUpdateState = newStream || !snapshot.loaded || snapshot.state?.revision !== state.revision
    const cancellingIds = snapshot.cancellingIds.filter(id =>
      state.conversations.some(conv => conv.id === id && (conv.status === 'running' || conv.status === 'starting')),
    )
    const clearingInitialError = !snapshot.loaded && snapshot.error !== undefined

    const stagedFocus = snapshot.stagedFocus !== undefined
      && state.staged !== undefined
      && state.staged.profileId === snapshot.stagedFocus.profileId
      && state.staged.cwd === snapshot.stagedFocus.cwd
      ? snapshot.stagedFocus
      : undefined
    const stagedFocusChanged = stagedFocus !== snapshot.stagedFocus

    if (shouldUpdateState || snapshot.unavailable || clearingInitialError || stagedFocusChanged || cancellingIds.length !== snapshot.cancellingIds.length) {
      const answeringPermissions = snapshot.answeringPermissions.filter(requestId => state.conversations.some(conv =>
        !conv.released && !conv.cancelling && conv.pendingPermissions?.some(p => p.requestId === requestId),
      ))
      const answeringQuestions = snapshot.answeringQuestions.filter(requestId => state.conversations.some(conv =>
        !conv.released && !conv.cancelling && conv.pendingQuestions?.some(q => q.requestId === requestId),
      ))
      let nextBlankSessions = snapshot.blankSessions
      for (const conv of state.conversations) {
        if (!conv.released && conv.id in nextBlankSessions) {
          nextBlankSessions = omitRecordKey(nextBlankSessions, conv.id)
          this.host.onBlankSessionOwned(conv.id)
        }
      }
      this.host.update({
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
    const activeId = this.host.getSnapshot().activeId
    for (const [watchedId, entry] of this.watched) {
      if (watchedId === activeId) continue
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
    const snapshot = this.host.getSnapshot()
    this.host.update({
      activeById: { ...snapshot.activeById, [conversation.id]: conversation },
      ...snapshot.activeId === conversation.id ? { active: conversation } : {},
      cancellingIds: conversation.status === 'running' || conversation.status === 'starting'
        ? snapshot.cancellingIds
        : snapshot.cancellingIds.filter(id => id !== conversation.id),
    })
  }
}
