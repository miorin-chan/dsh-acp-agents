/**
 * Workspace-scoped default executor subscription and lazy loader for
 * `AcpSessionStore` when optional `dsh-workspace-default-preset` is installed.
 *
 * @module @miorin/dsh-acp-agents/client/workspace-defaults-controller
 */

import type {
  BlankSessionHeroEntry,
  SessionStorePatch,
  SessionStoreSnapshot,
  WorkspaceHeroDefaults,
  WorkspacePresetDefaultsLike,
} from './session-selectors.js'

export interface WorkspaceDefaultsHost {
  readonly isDisposed: () => boolean
  readonly getSnapshot: () => SessionStoreSnapshot
  readonly update: (patch: SessionStorePatch) => void
}

export class WorkspaceDefaultsController {
  private readonly blankSessionWorkspaces = new Map<string, string>()
  private readonly workspaceLoads = new Map<string, Promise<void>>()
  private provider: WorkspacePresetDefaultsLike | undefined
  private unsub: (() => void) | undefined

  constructor(private readonly host: WorkspaceDefaultsHost) {}

  trackBlankWorkspace(sessionId: string, workspaceId: string): void {
    this.blankSessionWorkspaces.set(sessionId, workspaceId)
  }

  deleteBlankWorkspace(sessionId: string): void {
    this.blankSessionWorkspaces.delete(sessionId)
  }

  isReady(workspaceId?: string): boolean {
    if (workspaceId === undefined || workspaceId === '') return true
    if (this.provider === undefined) return true
    return this.host.getSnapshot().loadedWorkspaces[workspaceId] === true
  }

  bind(provider: WorkspacePresetDefaultsLike | undefined): () => void {
    this.unsub?.()
    this.unsub = undefined
    this.provider = provider
    if (provider === undefined) return () => {}
    if (typeof provider.subscribe === 'function') {
      this.unsub = provider.subscribe(event => {
        if (this.host.isDisposed()) return
        const snapshot = this.host.getSnapshot()
        const prev = snapshot.workspaceDefaults[event.workspaceId] ?? { defaultMode: null, acpProfileId: null }
        const nextDefaults: WorkspaceHeroDefaults = {
          defaultMode: event.value.defaultMode === undefined ? prev.defaultMode : event.value.defaultMode,
          acpProfileId: event.value.acpProfileId === undefined ? prev.acpProfileId : event.value.acpProfileId,
        }
        const nextBlankSessions: Record<string, BlankSessionHeroEntry> = { ...snapshot.blankSessions }
        for (const [blankId, wsId] of this.blankSessionWorkspaces) {
          if (wsId !== event.workspaceId) continue
          const existing = nextBlankSessions[blankId]
          if (existing === undefined) continue
          if (event.field === 'defaultMode') {
            nextBlankSessions[blankId] = {
              kind: 'unset',
              draftOptions: existing.draftOptions,
              selectionSeq: existing.selectionSeq + 1,
            }
          } else if (event.field === 'acpProfileId') {
            nextBlankSessions[blankId] = existing.kind === 'acp'
              ? { ...existing, explicitProfile: false, selectionSeq: existing.selectionSeq + 1 }
              : existing.kind === 'native'
                ? { ...existing, acpProfileId: undefined, explicitProfile: false, selectionSeq: existing.selectionSeq + 1 }
                : { ...existing, selectionSeq: existing.selectionSeq + 1 }
          }
        }
        this.host.update({
          workspaceDefaults: { ...snapshot.workspaceDefaults, [event.workspaceId]: nextDefaults },
          loadedWorkspaces: { ...snapshot.loadedWorkspaces, [event.workspaceId]: true },
          blankSessions: nextBlankSessions,
        })
      })
    }
    return () => {
      if (this.provider !== provider) return
      this.unsub?.()
      this.unsub = undefined
      this.provider = undefined
    }
  }

  async ensure(
    workspaceId: string | undefined,
    fallbackProvider?: WorkspacePresetDefaultsLike,
    force = false,
  ): Promise<void> {
    if (this.host.isDisposed() || workspaceId === undefined || workspaceId === '') return
    const provider = this.provider ?? fallbackProvider
    if (provider === undefined) return
    if (!force && this.host.getSnapshot().loadedWorkspaces[workspaceId] === true && typeof provider.subscribe === 'function') return
    const inflight = this.workspaceLoads.get(workspaceId)
    if (inflight !== undefined) return inflight
    let load!: Promise<void>
    load = (async () => {
      try {
        const fetched: WorkspaceHeroDefaults = typeof provider.getDefaults === 'function'
          ? await provider.getDefaults(workspaceId)
          : { defaultMode: null, acpProfileId: await provider.getAcpProfileId(workspaceId) }
        if (this.host.isDisposed()) return
        const snapshot = this.host.getSnapshot()
        const nextDefaults: WorkspaceHeroDefaults = {
          defaultMode: fetched.defaultMode === 'native' || fetched.defaultMode === 'acp' ? fetched.defaultMode : null,
          acpProfileId: typeof fetched.acpProfileId === 'string' && fetched.acpProfileId !== '' ? fetched.acpProfileId : null,
        }
        this.host.update({
          workspaceDefaults: { ...snapshot.workspaceDefaults, [workspaceId]: nextDefaults },
          loadedWorkspaces: { ...snapshot.loadedWorkspaces, [workspaceId]: true },
        })
      } catch {
        if (this.host.isDisposed()) return
        const snapshot = this.host.getSnapshot()
        if (snapshot.loadedWorkspaces[workspaceId] !== true) {
          this.host.update({
            loadedWorkspaces: { ...snapshot.loadedWorkspaces, [workspaceId]: true },
          })
        }
      } finally {
        if (this.workspaceLoads.get(workspaceId) === load) this.workspaceLoads.delete(workspaceId)
      }
    })()
    this.workspaceLoads.set(workspaceId, load)
    return load
  }

  dispose(): void {
    this.blankSessionWorkspaces.clear()
    this.workspaceLoads.clear()
    this.unsub?.()
    this.unsub = undefined
    this.provider = undefined
  }
}
