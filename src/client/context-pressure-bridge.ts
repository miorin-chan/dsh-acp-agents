/**
 * Scoped, restorable `contextPressure` projection face bridge so DSH's native
 * `ContextMeter` displays live ACP `usage_update` (`used / size`).
 *
 * @module @miorin/dsh-acp-agents/client/context-pressure-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { currentConversation, type AcpSessionStore } from './session-store.js'

interface ContextPressureSnapshot {
  readonly pressureTokens?: number
  readonly projectedTokens?: number
  readonly contextWindow?: number
}

interface ContextPressureFaceLike {
  getSnapshot(): ContextPressureSnapshot | undefined
  subscribe(listener: () => void): () => void
}

interface ProjectionStoreLike {
  faceOf?(key: string): ContextPressureFaceLike | undefined
  changed?(key: string): void
}

interface PatchedContextPressureFace {
  readonly sessionId: string
  readonly face: ContextPressureFaceLike
  readonly projections: ProjectionStoreLike
  readonly origGetSnapshot: () => ContextPressureSnapshot | undefined
  readonly origSubscribe: (listener: () => void) => () => void
  readonly listeners: Set<() => void>
  lastKey: string
  cached: ContextPressureSnapshot | undefined
}

function readProjectionStoreForSession(scope: Pick<Context, 'get'>, sessionId: string): ProjectionStoreLike | undefined {
  const sessions = (scope as { get?(name: string): unknown }).get?.('sessions') as
    | {
      binding?(id: SessionId): { readonly session?: { readonly projections?: ProjectionStoreLike } } | undefined
      readonly manager?: { projectionStore?(id: SessionId): ProjectionStoreLike | undefined }
    }
    | undefined
  const fromBinding = sessions?.binding?.(sessionId as SessionId)?.session?.projections
  if (fromBinding !== undefined && typeof fromBinding.faceOf === 'function') return fromBinding
  const fromManager = sessions?.manager?.projectionStore?.(sessionId as SessionId)
  return fromManager !== undefined && typeof fromManager.faceOf === 'function' ? fromManager : undefined
}

export interface ContextPressureBridge {
  readonly ensureFace: (sessionId: string) => void
  readonly syncAll: () => void
  readonly restore: () => void
}

export function createContextPressureBridge(
  scope: Pick<Context, 'get'>,
  store: AcpSessionStore,
  isDisposed: () => boolean,
): ContextPressureBridge {
  const patchedFaces = new Map<ContextPressureFaceLike, PatchedContextPressureFace>()

  const resolveLiveContextPressure = (
    sessionId: string,
    orig: ContextPressureSnapshot | undefined,
  ): { readonly key: string; readonly value?: ContextPressureSnapshot } => {
    const snapshot = store.getSnapshot()
    const summary = currentConversation(snapshot, sessionId)
    if (summary === undefined) return { key: 'native' }
    const detail = snapshot.activeById[sessionId] ?? (snapshot.active?.id === sessionId ? snapshot.active : undefined)
    const usage = summary.usage ?? detail?.usage
    const usedRaw = usage?.used
    const sizeRaw = usage?.size
    if (
      typeof usedRaw !== 'number'
      || !Number.isFinite(usedRaw)
      || usedRaw < 0
      || typeof sizeRaw !== 'number'
      || !Number.isFinite(sizeRaw)
      || sizeRaw <= 0
    ) {
      return { key: 'native' }
    }
    const used = Math.round(usedRaw)
    const size = Math.round(sizeRaw)
    if (!summary.released) {
      return {
        key: `acp:${String(used)}:${String(size)}`,
        value: {
          pressureTokens: used,
          projectedTokens: used,
          contextWindow: size,
        },
      }
    }
    const effectiveWindow = orig?.contextWindow ?? size
    const nativeSettled = summary.releasedPressureTokens !== undefined
      ? orig?.pressureTokens !== undefined
        && orig.pressureTokens !== summary.releasedPressureTokens
        && orig.pressureTokens <= effectiveWindow
      : orig?.pressureTokens !== undefined && orig.pressureTokens <= effectiveWindow
    if (nativeSettled) return { key: 'native' }
    const surfaceDelta = orig?.pressureTokens !== undefined && orig?.projectedTokens !== undefined
      ? Math.max(0, orig.projectedTokens - orig.pressureTokens)
      : 0
    const projected = used + surfaceDelta
    return {
      key: `acp-released:${String(used)}:${String(projected)}:${String(effectiveWindow)}`,
      value: {
        pressureTokens: used,
        projectedTokens: projected,
        contextWindow: effectiveWindow,
      },
    }
  }

  const notifyFace = (entry: PatchedContextPressureFace): void => {
    for (const listener of [...entry.listeners]) {
      try {
        listener()
      } catch {
        // Ignore subscriber errors so sibling observers stay updated.
      }
    }
    try {
      entry.projections.changed?.('contextPressure')
    } catch {
      // Ignore host projection store notification errors.
    }
  }

  const syncEntry = (entry: PatchedContextPressureFace, notifyOnChange: boolean): void => {
    const next = resolveLiveContextPressure(entry.sessionId, entry.origGetSnapshot())
    if (next.key === entry.lastKey) return
    entry.lastKey = next.key
    entry.cached = next.value
    if (notifyOnChange) notifyFace(entry)
  }

  const ensureFace = (sessionId: string): void => {
    if (isDisposed()) return
    const projections = readProjectionStoreForSession(scope, sessionId)
    const face = projections?.faceOf?.('contextPressure')
    if (
      projections === undefined
      || face === undefined
      || typeof face.getSnapshot !== 'function'
      || typeof face.subscribe !== 'function'
    ) {
      return
    }
    const existing = patchedFaces.get(face)
    if (existing !== undefined) {
      syncEntry(existing, true)
      return
    }
    const origGetSnapshot = face.getSnapshot.bind(face)
    const origSubscribe = face.subscribe.bind(face)
    const initial = resolveLiveContextPressure(sessionId, origGetSnapshot())
    const entry: PatchedContextPressureFace = {
      sessionId,
      face,
      projections,
      origGetSnapshot,
      origSubscribe,
      listeners: new Set(),
      lastKey: initial.key,
      cached: initial.value,
    }
    try {
      face.getSnapshot = () => {
        syncEntry(entry, false)
        return entry.cached !== undefined ? entry.cached : entry.origGetSnapshot()
      }
      face.subscribe = listener => {
        entry.listeners.add(listener)
        const offOrig = entry.origSubscribe(listener)
        return () => {
          entry.listeners.delete(listener)
          offOrig()
        }
      }
    } catch {
      return
    }
    patchedFaces.set(face, entry)
    if (initial.value !== undefined) notifyFace(entry)
  }

  const syncAll = (): void => {
    if (isDisposed()) return
    const snapshot = store.getSnapshot()
    const seen = new Set<string>()
    for (const raw of snapshot.state?.conversations ?? []) {
      seen.add(raw.id)
      if (!raw.released || raw.usage !== undefined) ensureFace(raw.id)
    }
    for (const entry of patchedFaces.values()) {
      if (!seen.has(entry.sessionId)) {
        syncEntry(entry, true)
      }
    }
  }

  const restore = (): void => {
    const entries = [...patchedFaces.values()]
    patchedFaces.clear()
    for (const entry of entries) {
      try {
        entry.face.getSnapshot = entry.origGetSnapshot
        entry.face.subscribe = entry.origSubscribe
      } catch {
        // Ignore frozen faces during teardown.
      }
      notifyFace(entry)
    }
  }

  return { ensureFace, syncAll, restore }
}
