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
  AcpWakeMeta,
} from './session-protocol.js'

/** Cordis Host service name exposing interactive ACP session queries, extension streams, and wake bridges. */
export const ACP_SESSIONS_SERVICE = 'acpSessions' as const

/** Cordis Client service name exposing the currently focused `acp-sessions` panel/session snapshot. */
export const ACP_ACTIVE_SESSION_SERVICE = 'acpActiveSession' as const

/** Mutation notification emitted by {@link AcpSessionsService.subscribe}. */
export type AcpSessionChangeEvent =
  | { readonly kind: 'state'; readonly immediate: boolean }
  | { readonly kind: 'conversation'; readonly id: string; readonly immediate: boolean }

/**
 * In-memory read-only extension frame forwarded to per-profile observers.
 * Never persisted to the `acp_session` transcript table.
 */
export type AcpExtensionEvent =
  | {
      readonly kind: 'notification'
      readonly conversationId: string
      readonly profileId: string
      readonly cwd: string
      readonly acpSessionId?: string
      readonly method: string
      readonly params: unknown
    }
  | {
      readonly kind: 'session_update'
      readonly conversationId: string
      readonly profileId: string
      readonly cwd: string
      readonly acpSessionId?: string
      /** `true` when `sessionUpdate` was not consumed by a standard ACP v1 branch; `false` for standard updates carrying `_meta`. */
      readonly unhandled: boolean
      readonly sessionUpdate: string
      readonly update: Readonly<Record<string, unknown>>
      readonly meta?: Readonly<Record<string, unknown>>
    }

/** Options passed to {@link AcpSessionsService.beginAutonomousTurn}. */
export interface AcpAutonomousTurnOptions extends AcpWakeMeta {
  /** Optional hook invoked when the user clicks Stop on this companion-driven turn. */
  readonly onCancel?: () => void
}

/** Terminal outcome passed to {@link AcpSessionsService.finishAutonomousTurn}. */
export interface AcpAutonomousTurnOutcome {
  readonly stopReason?: string
  readonly error?: string
  readonly errorCode?: string
}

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
  /** Subscribe to non-standard ACP notifications and unhandled/`_meta` updates for one `profileId`. */
  onExtension(profileId: string, listener: (event: AcpExtensionEvent) => void): () => void
  /** Wake a sleeping/idle resumable session if needed and run one ACP prompt anchored to a `kind: 'wake'` entry. */
  triggerWakePrompt(id: string, prompt: string, meta: AcpWakeMeta): Promise<void>
  /** Open a companion-driven autonomous `kind: 'wake'` turn and return its `turnId`. */
  beginAutonomousTurn(id: string, meta: AcpAutonomousTurnOptions): string
  /** Push one ACP-shaped `session/update` payload into an active companion autonomous turn owned by `turnId`. */
  pushAutonomousUpdate(id: string, turnId: string, update: Record<string, unknown>): void
  /** Settle an active companion autonomous turn owned by `turnId` back to `idle` (or `error`) and persist. */
  finishAutonomousTurn(id: string, turnId: string, outcome?: AcpAutonomousTurnOutcome): Promise<void>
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
