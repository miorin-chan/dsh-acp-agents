/**
 * Vendor-neutral Host and Client companion service contracts for `dsh-acp-agents`.
 *
 * Kept free of external runtime dependencies (all `@deepseek-ai/*` references
 * are `import type` / ambient module augmentations) so companion plugins can
 * inject `acpSessions` on the Host or `acpActiveSession` on the Client safely.
 *
 * @module @miorin/dsh-acp-agents/companion
 */

import type {} from '@deepseek-ai/cordis'
import type {
  AcpAttachExternalSessionInput,
  AcpConversationStatus,
  AcpConversationSummary,
  AcpConversationView,
  AcpExternalSessionListResult,
  AcpStateView,
} from './session-protocol.js'

/** Cordis Host service name exposing interactive ACP session queries, subscriptions, and external session discovery and attachment. */
export const ACP_SESSIONS_SERVICE = 'acpSessions' as const

/** Cordis Client service name exposing the currently focused `acp-sessions` panel/session snapshot. */
export const ACP_ACTIVE_SESSION_SERVICE = 'acpActiveSession' as const

/** Mutation notification emitted by {@link AcpSessionsService.subscribe}. */
export type AcpSessionChangeEvent =
  | { readonly kind: 'state'; readonly immediate: boolean }
  | { readonly kind: 'conversation'; readonly id: string; readonly immediate: boolean }

/** Optional Host-side Cordis service (`acpSessions`) for in-process companion plugins. */
export interface AcpSessionsService {
  /** Read-only summaries of all interactive ACP conversations, sorted newest first. */
  listSummaries(): readonly AcpConversationSummary[]
  /** Read-only snapshot of one conversation (`profileId`, `cwd`, `acpSessionId`, `status`, `live`), or `undefined`. */
  getConversation(id: string): AcpConversationView | undefined
  /** Whether `id` is currently owned by ACP (`false` after takeover or for unknown IDs). */
  isAcpOwned?(id: string): boolean
  /** List existing external sessions owned by one ACP agent profile via `session/list`. */
  listExternalSessions(
    profileId: string,
    options?: { readonly cwd?: string; readonly cursor?: string },
  ): Promise<AcpExternalSessionListResult>
  /** Attach an existing external ACP session into a native DSH `Session` via `session/load` or `session/resume`. */
  attachExternalSession(input: AcpAttachExternalSessionInput): Promise<string>
  /** Subscribe to conversation catalog and transcript state changes. */
  subscribe(listener: (change: AcpSessionChangeEvent) => void): () => void
}

/** Reactive Client-side snapshot of the active `acp-sessions` stage focus. */
export interface AcpActiveSessionSnapshot {
  readonly panelActive: boolean
  readonly view: 'none' | 'hero' | 'conversation'
  readonly conversationId?: string
  readonly profileId?: string
  readonly cwd?: string
  readonly acpSessionId?: string
  readonly status?: AcpConversationStatus
  readonly live?: boolean
}

/** Optional Client-side Cordis service (`acpActiveSession`) compatible with `useSyncExternalStore`. */
export interface AcpActiveSessionService {
  getSnapshot(): AcpActiveSessionSnapshot
  /** Enabled agents and the global choice for workspace menus. */
  getAgentRoster(): Pick<AcpStateView, 'profiles' | 'defaultProfileId'>
  /** The current selection for a blank session, even while the user is viewing a non-blank chat. */
  getHeroTarget(): { readonly kind: 'native' } | { readonly kind: 'acp'; readonly profileId: string }
  subscribe(listener: () => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    acpSessions: AcpSessionsService
    acpActiveSession: AcpActiveSessionService
  }
}
