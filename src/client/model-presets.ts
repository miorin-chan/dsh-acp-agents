import type { ComponentType } from 'react'
import type { AcpModelChoice, AcpObservedCatalog, AcpStateView } from '../lib/session-protocol.js'
import type { AcpSessionStore } from './session-store.js'

export const MODEL_PRESETS_SERVICE = 'modelPresets'

interface AcpSourceSnapshot {
  readonly profiles: readonly { id: string; label: string }[]
  readonly observedCatalogs?: Readonly<Record<string, AcpObservedCatalog>> | undefined
  readonly conversations: readonly { id: string; profileId: string; updatedAt: number; lastUsed?: AcpModelChoice | undefined }[]
}

export interface AcpTarget {
  readonly profileId: string
  readonly profileLabel: string
  readonly catalog: AcpObservedCatalog
  readonly current?: AcpModelChoice | undefined
  readonly lastUsed?: AcpModelChoice | undefined
  readonly locked: boolean
  readonly pending: boolean
  readonly conflict?: string | undefined
  apply(choice: AcpModelChoice): Promise<void>
  dismiss(): void
  openPane(): void
  back(): void
  reportFailure(message: string): void
}

/** Optional Client contract. The presets bundle owns both components and the settings editor. */
export interface ModelPresetsService {
  registerAcp(source: {
    subscribe(listener: () => void): () => void
    getSnapshot(): AcpSourceSnapshot
  }): () => void
  readonly Menu: ComponentType<AcpTarget>
  readonly Pane: ComponentType<AcpTarget>
}

const EMPTY: AcpSourceSnapshot = { profiles: [], conversations: [] }

/** Expose only the metadata needed for editing and usage counts, never conversation details or titles. */
export function connectModelPresets(store: AcpSessionStore, candidate: unknown): () => void {
  const service = candidate as ModelPresetsService | undefined
  if (typeof service?.registerAcp !== 'function' || !service.Menu || !service.Pane) {
    console.warn('[dsh-acp-agents] Incompatible modelPresets service')
    return () => {}
  }
  let previous: AcpStateView | undefined
  let snapshot = EMPTY
  const unregister = service.registerAcp({
    subscribe: store.subscribe,
    getSnapshot() {
      const { state } = store.getSnapshot()
      if (state !== previous) {
        previous = state
        snapshot = state === undefined ? EMPTY : {
          profiles: state.profiles.map(({ id, label }) => ({ id, label })),
          observedCatalogs: state.observedCatalogs,
          conversations: state.conversations.map(({ id, profileId, updatedAt, lastUsed }) => ({
            id, profileId, updatedAt, lastUsed,
          })),
        }
      }
      return snapshot
    },
  })
  store.setModelPresets(service)
  return () => {
    if (store.getSnapshot().modelPresets === service) store.setModelPresets(undefined)
    unregister()
  }
}
