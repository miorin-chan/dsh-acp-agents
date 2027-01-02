/**
 * Bridges ACP session running state, missing-session list reconciliation, and
 * pending approval/question publication into DSH's native session services.
 *
 * @module @miorin/dsh-acp-agents/client/native-status-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { AcpConversationView } from '../lib/session-protocol.js'
import { currentConversation, type AcpSessionStore } from './session-store.js'

interface NativeSessionsStatusHost {
  readonly list: {
    getSnapshot(): {
      readonly phase?: string
      readonly byId: Readonly<Record<string, { readonly running?: boolean } | undefined>>
    }
    subscribe(listener: () => void): () => void
  }
  handleSessionStatus(sessionId: SessionId, running: boolean): void
  refresh?(): Promise<void>
}

function readSessionsStatusHost(scope: Pick<Context, 'get'>): NativeSessionsStatusHost | undefined {
  const candidate = (scope as { get?(name: string): unknown }).get?.('sessions') as
    | {
      readonly list?: { getSnapshot?: unknown; subscribe?: unknown }
      handleSessionStatus?: unknown
    }
    | undefined
  if (
    typeof candidate?.list?.getSnapshot === 'function'
    && typeof candidate.list.subscribe === 'function'
    && typeof candidate.handleSessionStatus === 'function'
  ) {
    return candidate as unknown as NativeSessionsStatusHost
  }
  return undefined
}

interface PendingInteractionHost {
  registerPendingInteraction(
    precedence: (interaction: { readonly key: string; readonly kind: string; readonly sessionId: SessionId }) => number,
  ): (
    interaction: { readonly key: string; readonly kind: string; readonly sessionId: SessionId },
    delegate: () => Promise<void>,
  ) => () => void
}

function readPendingInteractionHost(scope: Pick<Context, 'get'>): PendingInteractionHost | undefined {
  const candidate = (scope as { get?(name: string): unknown }).get?.('uiSession') as
    | { registerPendingInteraction?: unknown }
    | undefined
  return typeof candidate?.registerPendingInteraction === 'function'
    ? candidate as unknown as PendingInteractionHost
    : undefined
}

export interface NativeStatusBridge {
  readonly syncNativeSessions: () => void
  readonly syncPendingInteractions: () => void
  readonly dispose: () => void
}

export function createNativeStatusBridge(
  scope: Pick<Context, 'get'>,
  store: AcpSessionStore,
  isDisposed: () => boolean,
  onAfterSessionSync: () => void,
): NativeStatusBridge {
  const sessionsHost = readSessionsStatusHost(scope)
  const assertedRunning = new Set<SessionId>()
  const reconciledMissing = new Set<string>()
  let reconcileInFlight = false

  const syncRunning = (): void => {
    if (isDisposed() || sessionsHost === undefined) return
    const snapshot = store.getSnapshot()
    const activeRunning = new Set<SessionId>()
    for (const raw of snapshot.state?.conversations ?? []) {
      const conv = currentConversation(snapshot, raw.id) ?? raw
      if (!conv.released && (conv.status === 'running' || conv.status === 'starting')) {
        activeRunning.add(conv.id as SessionId)
      }
    }
    const { byId } = sessionsHost.list.getSnapshot()
    for (const id of activeRunning) {
      assertedRunning.add(id)
      if (byId[id] !== undefined && byId[id].running !== true) {
        sessionsHost.handleSessionStatus(id, true)
      }
    }
    for (const id of [...assertedRunning]) {
      if (activeRunning.has(id)) continue
      assertedRunning.delete(id)
      if (byId[id]?.running === true) {
        sessionsHost.handleSessionStatus(id, false)
      }
    }
  }

  const reconcileMissingSessions = (): void => {
    if (isDisposed() || reconcileInFlight || typeof sessionsHost?.refresh !== 'function') return
    const list = sessionsHost.list.getSnapshot()
    if (list.phase !== 'ready') return
    const snapshot = store.getSnapshot()
    let needsRefresh = false
    for (const raw of snapshot.state?.conversations ?? []) {
      const conv = currentConversation(snapshot, raw.id) ?? raw
      if (conv.released) continue
      if (list.byId[conv.id] !== undefined) {
        reconciledMissing.delete(conv.id)
      } else if (!reconciledMissing.has(conv.id)) {
        reconciledMissing.add(conv.id)
        needsRefresh = true
      }
    }
    if (!needsRefresh) return
    reconcileInFlight = true
    void sessionsHost.refresh()
      .catch(() => {})
      .finally(() => {
        reconcileInFlight = false
        reconcileMissingSessions()
      })
  }

  const syncNativeSessions = (): void => {
    syncRunning()
    reconcileMissingSessions()
    onAfterSessionSync()
  }

  const pendingHost = readPendingInteractionHost(scope)
  const publishPending = pendingHost?.registerPendingInteraction(() => 0)
  const publishedInteractions = new Map<string, { readonly key: string; readonly stop: () => void }>()

  const clearPendingInteractions = (): void => {
    for (const entry of publishedInteractions.values()) entry.stop()
    publishedInteractions.clear()
  }

  const syncPendingInteractions = (): void => {
    if (isDisposed() || publishPending === undefined) return
    const snapshot = store.getSnapshot()
    const desired = new Map<string, { readonly key: string; readonly kind: 'approval' | 'question' }>()
    for (const raw of snapshot.state?.conversations ?? []) {
      const conv = currentConversation(snapshot, raw.id) ?? raw
      if (conv.released || conv.cancelling || snapshot.cancellingIds.includes(conv.id)) continue
      const pendingPerms = 'pendingPermissionRequests' in conv
        ? (conv as AcpConversationView).pendingPermissionRequests
        : conv.pendingPermissions
      const permToken = pendingPerms !== undefined
        ? pendingPerms[0]?.requestId
        : (conv.pendingPermission ? 'pending' : undefined)
      if (permToken !== undefined && permToken !== '') {
        desired.set(conv.id, { key: `acp-permission:${conv.id}:${permToken}`, kind: 'approval' })
        continue
      }
      const pendingQs = 'pendingQuestionRequests' in conv
        ? (conv as AcpConversationView).pendingQuestionRequests
        : conv.pendingQuestions
      const qToken = pendingQs !== undefined
        ? pendingQs[0]?.requestId
        : (conv.pendingQuestion ? 'pending' : undefined)
      if (qToken !== undefined && qToken !== '') {
        desired.set(conv.id, { key: `acp-question:${conv.id}:${qToken}`, kind: 'question' })
      }
    }
    for (const [id, entry] of [...publishedInteractions]) {
      if (desired.get(id)?.key !== entry.key) {
        publishedInteractions.delete(id)
        entry.stop()
      }
    }
    for (const [id, target] of desired) {
      if (publishedInteractions.has(id)) continue
      const stop = publishPending({ key: target.key, kind: target.kind, sessionId: id as SessionId }, async () => {})
      publishedInteractions.set(id, { key: target.key, stop })
    }
  }

  syncNativeSessions()
  syncPendingInteractions()
  const stopRunningList = sessionsHost === undefined ? undefined : sessionsHost.list.subscribe(syncNativeSessions)

  const dispose = (): void => {
    stopRunningList?.()
    clearPendingInteractions()
    if (sessionsHost !== undefined) {
      const { byId } = sessionsHost.list.getSnapshot()
      for (const id of assertedRunning) {
        if (byId[id]?.running === true) sessionsHost.handleSessionStatus(id, false)
      }
      assertedRunning.clear()
      reconciledMissing.clear()
    }
  }

  return { syncNativeSessions, syncPendingInteractions, dispose }
}
