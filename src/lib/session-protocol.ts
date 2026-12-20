/**
 * Wire types shared by the Host interactive session manager, HTTP/SSE routes,
 * and the browser UI (`main` panel and activity hub).
 *
 * Kept strictly pure TypeScript types (no Node runtime imports) so browser
 * bundles can import types safely under `verbatimModuleSyntax`.
 *
 * @module @miorin/dsh-acp-agents/session-protocol
 */

export const NATIVE_TARGET_ID = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The confirmed transfer survives process restarts and loss of its HTTP receipt. */
export interface AcpTakeover {
  readonly version: 1
  readonly phase: 'pending' | 'complete'
  /** The Host has already read the entire native prefix back, even if workspace attachment failed. */
  readonly historyVerified?: true
  readonly operationId: string
  readonly targetId: string
  readonly workspaceId: string
  readonly workspacePath: string
  readonly level: 'brief' | 'summary' | 'detailed'
  readonly locale: 'en' | 'zh' | 'ja' | 'de' | 'es' | 'fr' | 'pt' | 'ru'
  readonly revision: number
  readonly createdAt: number
  readonly previewDigest: string
}

/** One selectable ACP session configuration value. */
export type AcpConfigValue = string | boolean

/** One selectable choice inside a `select` config option. */
export interface AcpConfigChoice {
  readonly value: string
  readonly name: string
  readonly description?: string
}

/** One labeled group of choices inside a `select` config option. */
export interface AcpConfigOptionGroup {
  readonly group?: string
  readonly name: string
  readonly options: readonly AcpConfigChoice[]
}

/** One ACP `configOptions` entry advertised by the agent. */
export interface AcpConfigOption {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly category?: string
  readonly type: 'select' | 'boolean'
  readonly currentValue: AcpConfigValue
  readonly options?: readonly AcpConfigChoice[]
  readonly groups?: readonly AcpConfigOptionGroup[]
}

/** Tool call state exposed to the transcript. */
export type AcpToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

/** One file mutation block extracted from an ACP tool call or permission. */
export interface AcpToolDiff {
  readonly path: string
  readonly oldText: string | null
  readonly newText: string
}

/** One workspace location touched by an ACP tool call. */
export interface AcpToolLocation {
  readonly path: string
  readonly line?: number
}

/** One permission choice offered by the agent. */
export interface AcpPermissionOption {
  readonly optionId: string
  readonly name: string
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string
}

/** Structured notice codes translated on the Client, with `message` fallback. */
export type AcpNoticeCode =
  | 'restarted_new'
  | 'restarted_resumed'
  | 'cancelling'
  | 'closed'
  | 'interrupted'

interface EntryBase {
  readonly id: string
  /** Milliseconds since the Unix epoch, assigned by the Host. */
  readonly at: number
}

interface TurnEntry extends EntryBase {
  /** Milliseconds since the Unix epoch when this turn settled. */
  readonly endedAt?: number
  /** ACP reason or Host settlement (error, interrupted, cancelled, quiet). Missing means unknown.
   * Even end_turn does not guarantee a final answer or successful work. */
  readonly stopReason?: string
  /** Snapshot of agent-reported usage captured when this turn settled. */
  readonly turnUsage?: AcpUsage
}

/** A message typed by the user. */
export interface AcpUserEntry extends TurnEntry {
  readonly kind: 'user'
  readonly text: string
  /** True when injected mid-turn via ACP `_session/steering` rather than opening a new turn. */
  readonly steered?: boolean
}

/** Metadata describing what triggered an autonomous wake turn. */
export interface AcpWakeMeta {
  readonly source: string
  readonly trigger?: string
  readonly summary: string
}

/** An autonomous turn initiated by an external agent or companion rather than a human user message. */
export interface AcpWakeEntry extends TurnEntry, AcpWakeMeta {
  readonly kind: 'wake'
}

/** A committed or still-streaming assistant message. */
export interface AcpAssistantEntry extends EntryBase {
  readonly kind: 'assistant'
  readonly text: string
  readonly messageId?: string
  readonly streaming: boolean
  readonly truncated?: boolean
}

/** A reasoning block reported by the agent. */
export interface AcpThoughtEntry extends EntryBase {
  readonly kind: 'thought'
  readonly text: string
  readonly streaming: boolean
  readonly truncated?: boolean
}

/** A tool call or one of its updates. */
export interface AcpToolEntry extends EntryBase {
  readonly kind: 'tool'
  readonly toolCallId: string
  readonly title: string
  readonly toolKind?: string
  readonly status: AcpToolStatus
  readonly command?: string
  readonly output?: string
  readonly exitCode?: number | null
  readonly diffs?: readonly AcpToolDiff[]
  readonly locations?: readonly AcpToolLocation[]
  readonly rawInput?: unknown
  readonly detail?: string
  /** At least one update exceeded a local preview limit. */
  readonly truncated?: boolean
}

/** An agent plan snapshot. */
export interface AcpPlanEntry extends EntryBase {
  readonly kind: 'plan'
  readonly entries: readonly {
    readonly content: string
    readonly status: string
    readonly priority?: string
  }[]
}

/** A permission prompt waiting for the user, or its settled state. */
export interface AcpPermissionEntry extends EntryBase {
  readonly kind: 'permission'
  readonly requestId: string
  readonly title: string
  readonly toolKind?: string
  readonly command?: string
  readonly diffs?: readonly AcpToolDiff[]
  readonly detail?: string
  readonly options: readonly AcpPermissionOption[]
  readonly status: 'pending' | 'selected' | 'cancelled'
  readonly selectedOptionId?: string
}

/** A lifecycle notice, such as a restart, resume, or process close. */
export interface AcpNoticeEntry extends EntryBase {
  readonly kind: 'notice'
  readonly code?: AcpNoticeCode
  readonly message: string
}

/** A terminal failure surfaced in the conversation. */
export interface AcpErrorEntry extends EntryBase {
  readonly kind: 'error'
  readonly code?: string
  readonly message: string
}

/** Everything the panel can draw in one conversation. */
export type AcpEntry =
  | AcpUserEntry
  | AcpWakeEntry
  | AcpAssistantEntry
  | AcpThoughtEntry
  | AcpToolEntry
  | AcpPlanEntry
  | AcpPermissionEntry
  | AcpNoticeEntry
  | AcpErrorEntry

/** Conversation lifecycle as the UI sees it. */
export type AcpConversationStatus = 'starting' | 'idle' | 'running' | 'error' | 'closed'

/** Token and cost facts reported by the agent. */
export interface AcpUsage {
  readonly used?: number
  readonly size?: number
  readonly cost?: { readonly amount: number; readonly currency: string }
}

/** One conversation shared by the panel switcher and the activity hub. */
export interface AcpConversationSummary {
  readonly id: string
  readonly workspaceId?: string
  /** Changes on explicit cancellation, so a disconnected client cannot replay pre-transfer writes. */
  readonly ownerToken?: string
  /** Absent until confirmation. Neither phase accepts ACP mutations. */
  readonly takeover?: Readonly<AcpTakeover>
  readonly title: string
  readonly profileId: string
  readonly profileLabel: string
  readonly cwd: string
  readonly status: AcpConversationStatus
  readonly live: boolean
  /** Whether an ACP session id has been established on the agent side. */
  readonly hasSession: boolean
  /** Current ACP session id on the agent side, when established. */
  readonly acpSessionId?: string
  /** Whether the agent advertised `agentCapabilities.loadSession: true` (undefined until known). */
  readonly canLoadSession?: boolean
  /** Whether the agent advertised top-level `_meta.steering.supported: true` (undefined until known). */
  readonly canSteer?: boolean
  readonly pendingPermission: boolean
  /** Pending requests in transcript order. Full permission details stay in the conversation. */
  readonly pendingPermissions?: readonly Pick<AcpPermissionEntry, 'requestId' | 'title' | 'at'>[]
  readonly cancelling: boolean
  /** The catalog only publishes cancellation so background clients can suppress automatic follow-ups. */
  readonly stopReason?: string
  readonly updatedAt: number
  readonly revision: number
}

/** A full conversation, including its transcript. */
export interface AcpConversationView extends AcpConversationSummary {
  readonly createdAt: number
  readonly acpSessionId?: string
  readonly lastError?: string
  readonly entries: readonly AcpEntry[]
  readonly configOptions: readonly AcpConfigOption[]
  readonly usage?: AcpUsage
}

/** Stable facts the UI needs before creating a conversation. */
export interface AcpProfileView {
  readonly id: string
  readonly label: string
}

/** Lifecycle status of an explicitly pre-loaded ACP client staged on the Hero page. */
export type AcpStagedStatus = 'starting' | 'ready'

/** Pre-loaded ACP client staged on the Hero page before the first prompt is sent. */
export interface AcpStagedSessionView {
  readonly id: string
  readonly profileId: string
  readonly profileLabel: string
  readonly cwd: string
  readonly status: AcpStagedStatus
  readonly configOptions: readonly AcpConfigOption[]
}

/** A managed child, from successful spawn until exit. Promotion preserves its identity. */
export interface AcpProcessView {
  readonly id: string
  readonly conversationId?: string
  readonly profileId: string
  readonly profileLabel: string
  readonly cwd: string
  readonly startedAt: number
  readonly status: 'starting' | 'running' | 'idle' | 'stopping'
}

/** The whole interactive session catalog state. */
export interface AcpStateView {
  readonly revision: number
  readonly defaultCwd: string
  readonly collapsedNewButton?: boolean
  readonly profiles: readonly AcpProfileView[]
  readonly conversations: readonly AcpConversationSummary[]
  readonly processes: readonly AcpProcessView[]
  readonly staged?: AcpStagedSessionView
}

/** One conversation plus the revision it was read at. */
export interface AcpConversationDetail {
  readonly revision: number
  readonly conversation: AcpConversationView
}

/** Incremental entry updates pushed over SSE for an active conversation. */
export interface AcpEntriesDelta {
  readonly id: string
  readonly baseRevision: number
  readonly revision: number
  readonly entries: readonly AcpEntry[]
}

/** Requests the browser sends to the Host action route. */
export type AcpActionRequest =
  | {
      readonly action: 'create'
      readonly profileId: string
      readonly cwd: string
      readonly workspaceId?: string
      readonly title?: string
      readonly initialPrompt: string
      readonly stagedId?: string
    }
  | { readonly action: 'stage'; readonly profileId: string; readonly cwd: string }
  | { readonly action: 'stop_process'; readonly id: string }
  | { readonly action: 'unstage'; readonly id?: string }
  | { readonly action: 'stage_config'; readonly id: string; readonly optionId: string; readonly value: AcpConfigValue }
  | ({ readonly id: string; readonly ownerToken?: string } & (
    | { readonly action: 'prompt'; readonly text: string }
    | { readonly action: 'steer'; readonly text: string }
    | { readonly action: 'cancel'; readonly force?: boolean }
    | { readonly action: 'config'; readonly optionId: string; readonly value: AcpConfigValue }
    | { readonly action: 'permission'; readonly requestId: string; readonly optionId?: string }
    | { readonly action: 'disconnect' }
    | { readonly action: 'restart'; readonly fresh?: boolean }
    | { readonly action: 'rename'; readonly title: string }
    | { readonly action: 'delete' }
  ))

/** Successful action result. */
export interface AcpActionOk {
  readonly ok: true
  readonly id?: string
}

/** Failed action result. */
export interface AcpActionError {
  readonly ok: false
  readonly error: { readonly code: string; readonly message: string }
}

/** Either action result. */
export type AcpActionResult = AcpActionOk | AcpActionError

/** Authenticated same-origin route for live plugin detail-page settings. */
export const SETTINGS_API_PATH = '/api/acp-agents/settings'

/** Default idle hibernation timeout for resumable interactive sessions (15 min). */
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000

/** Upper bound for detail-page idle hibernation timeout (24 h = 1440 min). */
export const MAX_IDLE_TIMEOUT_MINUTES = 1_440

/** Upper bound for detail-page idle hibernation timeout in milliseconds. */
export const MAX_IDLE_TIMEOUT_MS = MAX_IDLE_TIMEOUT_MINUTES * 60_000

/** Effective and baseline settings for one configured ACP profile. */
export interface AcpProfileSettingsView {
  readonly id: string
  readonly label: string
  readonly commandSummary: string
  readonly permission: 'reject' | 'allow'
  readonly defaultPermission: 'reject' | 'allow'
  readonly sessionPermission: 'ask' | 'allow' | 'reject'
  readonly defaultSessionPermission: 'ask' | 'allow' | 'reject'
  /** Effective per-profile idle hibernation timeout in ms, or `null` when inheriting global `sessionIdleTimeoutMs`. */
  readonly idleTimeoutMs?: number | null
  /** Baseline `profile.idleTimeoutMs` from `cordis.patch.yml`, or `null` when omitted (inherits global). */
  readonly defaultIdleTimeoutMs?: number | null
}

/** Effective runtime settings returned by `GET` / `POST /api/acp-agents/settings`. */
export interface AcpEffectiveSettingsView {
  readonly sessions: boolean
  readonly defaultSessions: boolean
  readonly collapsedNewButton: boolean
  readonly defaultCollapsedNewButton: boolean
  readonly sessionIdleTimeoutMs: number
  readonly defaultSessionIdleTimeoutMs: number
  readonly hasOverrides: boolean
  readonly profiles: readonly AcpProfileSettingsView[]
}

/** Envelope returned by `GET` and `POST /api/acp-agents/settings`. */
export interface AcpSettingsResponse {
  readonly ok: true
  readonly settings: AcpEffectiveSettingsView
}

/** Partial override patch for one profile (`null` clears an override back to baseline). */
export interface AcpProfileSettingsPatch {
  readonly permission?: 'reject' | 'allow' | null
  readonly sessionPermission?: 'ask' | 'allow' | 'reject' | null
  readonly idleTimeoutMs?: number | null
}

/** Partial runtime settings patch submitted to `POST /api/acp-agents/settings`. */
export interface AcpSettingsPatch {
  readonly reset?: boolean
  readonly sessions?: boolean | null
  readonly collapsedNewButton?: boolean | null
  readonly sessionIdleTimeoutMs?: number | null
  readonly profiles?: Readonly<Record<string, AcpProfileSettingsPatch | null>>
}
