/**
 * Wire types shared by the Host interactive session manager, HTTP/SSE routes,
 * and the browser UI (native conversation takeover, ACP Hero launcher, and
 * activity hub).
 *
 * Kept strictly pure TypeScript types (no Node runtime imports) so browser
 * bundles can import types safely under `verbatimModuleSyntax`.
 *
 * @module @miorin/dsh-acp-agents/session-protocol
 */

/**
 * Permission policy for one ACP profile. Declared here instead of imported from the ACP client
 * core so the published `dist/types` stay free of devDependency imports; the Host regression
 * tests assert it stays identical to the runtime definition.
 */
export type PermissionPolicy = 'reject' | 'ask' | 'allow'

/** Preset session mode requested at `session/new`, mirrored from the ACP client core. */
export type PresetMode = 'agent' | 'auto'

export const NATIVE_TARGET_ID = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** One selectable ACP session configuration value. */
export type AcpConfigValue = string | boolean

/** Global default new-session executor mode owned by `dsh-acp-agents`. */
export const ACP_DEFAULT_MODES = ['native', 'acp', 'last'] as const
export type AcpDefaultMode = (typeof ACP_DEFAULT_MODES)[number]

/** Effective executor target for a blank New Session Hero. */
export type AcpHeroTarget =
  | { readonly kind: 'native' }
  | { readonly kind: 'acp'; readonly profileId: string }

/** Remembered per-profile interactive model and reasoning effort preference. */
export interface AcpProfilePreference {
  readonly model?: string
  readonly effort?: string
}

/** A missing effort leaves the agent’s choice intact. The empty string is an explicit value. */
export interface AcpModelChoice {
  readonly model: string
  readonly effort?: string
}

export interface AcpObservedCatalog {
  readonly models: readonly { id: string; name: string; group?: string }[]
  /** Absent keys have never been observed. An empty array means no selectable effort. */
  readonly effortsByModel: Readonly<Record<string, readonly { id: string; name: string }[]>>
}

export type AcpModeFallback =
  | { readonly preferred: 'agent'; readonly selected: 'workspace-write' | 'read-only' }
  | { readonly preferred: 'auto'; readonly selected: 'default' }

/** One configured MCP server passed to ACP `session/new`, `session/load`, or `session/resume`. */
export type AcpMcpServerConfig =
  | {
      readonly type: 'stdio'
      readonly name: string
      readonly command: string
      readonly args: readonly string[]
      readonly env: Readonly<Record<string, string>>
    }
  | {
      readonly type: 'http'
      readonly name: string
      readonly url: string
      readonly headers: Readonly<Record<string, string>>
    }
  | {
      readonly type: 'sse'
      readonly name: string
      readonly url: string
      readonly headers: Readonly<Record<string, string>>
    }

/** One external session summary returned by ACP `session/list`. */
export interface AcpExternalSessionInfo {
  readonly sessionId: string
  readonly cwd: string
  readonly additionalDirectories?: readonly string[]
  readonly title?: string
  readonly updatedAt?: string
}

/** One page returned by ACP `session/list`. */
export interface AcpExternalSessionListResult {
  readonly sessions: readonly AcpExternalSessionInfo[]
  readonly nextCursor?: string
}

/** Input for attaching an existing external ACP CLI session into DSH. */
export interface AcpAttachExternalSessionInput {
  readonly profileId: string
  readonly sessionId: string
  readonly cwd: string
  readonly workspaceId?: string
  readonly title?: string
}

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

/** Tool call state reported by ACP updates. */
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

/** Slim summary of a pending permission request safe for catalog subscribers. */
export interface AcpPendingPermissionSummary {
  readonly requestId: string
  readonly title: string
  readonly at: number
}

/** Full pending permission request rendered inside the active composer dock. */
export interface AcpPendingPermission extends AcpPendingPermissionSummary {
  /** Native DSH `tool/call` id paired with this approval request, when advertised. */
  readonly dshCallId?: string
  readonly toolKind?: string
  readonly command?: string
  readonly diffs?: readonly AcpToolDiff[]
  readonly detail?: string
  readonly options: readonly AcpPermissionOption[]
}

/** One image or file attachment sent with an interactive ACP prompt or steer. */
export type AcpPromptAttachment =
  | {
      readonly type: 'image'
      readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
      readonly data: string
      readonly name?: string
    }
  | {
      readonly type: 'file'
      readonly name: string
      readonly path?: string
      readonly uri?: string
      readonly mimeType?: string
      readonly text?: string
    }

/** One selectable choice inside a structured ACP form-elicitation question. */
export interface AcpQuestionOption {
  readonly value: string
  readonly label: string
  readonly description?: string
  readonly recommended?: boolean
}

interface AcpQuestionBase {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly required: boolean
}

/** Choice-based question (single-select or multi-select) with optional free-form input. */
export interface AcpSelectQuestionItem extends AcpQuestionBase {
  readonly kind: 'select'
  readonly options: readonly AcpQuestionOption[]
  readonly multiSelect: boolean
  readonly allowCustom: boolean
  readonly defaultSelected?: readonly string[]
  readonly minItems?: number
  readonly maxItems?: number
}

/** Yes/No or empty-object confirmation question. */
export interface AcpBooleanQuestionItem extends AcpQuestionBase {
  readonly kind: 'boolean'
  readonly defaultValue?: boolean
}

/** Free-form string question with optional JSON Schema length and pattern constraints. */
export interface AcpTextQuestionItem extends AcpQuestionBase {
  readonly kind: 'text'
  readonly defaultValue?: string
  readonly minLength?: number
  readonly maxLength?: number
  readonly pattern?: string
}

/** Numeric or integer question with optional inclusive bounds. */
export interface AcpNumberQuestionItem extends AcpQuestionBase {
  readonly kind: 'number'
  readonly integer: boolean
  readonly defaultValue?: string
  readonly minimum?: number
  readonly maximum?: number
}

/** Discriminated union of normalized questions from an ACP `elicitation/create` form request. */
export type AcpQuestionItem =
  | AcpSelectQuestionItem
  | AcpBooleanQuestionItem
  | AcpTextQuestionItem
  | AcpNumberQuestionItem

/** Slim summary of a pending form-elicitation request safe for catalog subscribers. */
export interface AcpPendingQuestionSummary {
  readonly requestId: string
  readonly title: string
  readonly questionCount: number
  readonly at: number
}

/** Full pending form-elicitation request rendered inside the composer or review panel. */
export interface AcpPendingQuestion extends AcpPendingQuestionSummary {
  readonly toolCallId?: string
  readonly message?: string
  readonly questions: readonly AcpQuestionItem[]
}

/** One structured answer submitted by the user for an elicitation question. */
export interface AcpQuestionAnswerItem {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

/** One entry in the latest ACP agent plan snapshot. */
export interface AcpPlanItem {
  readonly content: string
  readonly status: string
  readonly priority?: string
}

/** Latest ACP plan snapshot mirrored into the native composer overlay dock. */
export interface AcpPlanSnapshot {
  readonly entries: readonly AcpPlanItem[]
  readonly updatedAt: number
}

/** Metadata describing what triggered an autonomous wake turn. */
export interface AcpWakeMeta {
  readonly source: string
  readonly trigger?: string
  readonly summary: string
}

/** Conversation lifecycle as the UI sees it. */
export type AcpConversationStatus = 'starting' | 'idle' | 'running' | 'error' | 'closed' | 'released'

/** Token and cost facts reported by the agent. */
export interface AcpUsage {
  readonly used?: number
  readonly size?: number
  readonly cost?: { readonly amount: number; readonly currency: string }
}

/** A queue row for the focused composer. Attachment bodies never travel back through SSE. */
export interface AcpQueuedPrompt {
  readonly id: string
  readonly version: number
  readonly text: string
  readonly attachmentNames: readonly string[]
  readonly state: 'pending' | 'sending' | 'review' | 'blocked'
}

/** Thin binding summary shared by the native composer takeover and activity hub. */
export interface AcpConversationSummary {
  readonly id: string
  readonly lastUsed?: AcpModelChoice
  readonly modelConfigConflict?: string
  readonly workspaceId?: string
  /** True once ownership has been released in place to DSH's native agent loop. */
  readonly released?: true
  /** A mounted native writer is waiting for a durable handoff. Neither side may send yet. */
  readonly handoffPending?: true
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
  /** Whether the agent advertised `agentCapabilities.loadSession: true` or `sessionCapabilities.resume` (undefined until known). */
  readonly canLoadSession?: boolean
  /** Whether the agent advertised `sessionCapabilities.delete` (undefined until known). */
  readonly canDeleteSession?: boolean
  /** Advertised steering capability, temporarily off for autonomous turns without an active prompt. */
  readonly canSteer?: boolean
  readonly pendingPermission: boolean
  /** Pending requests in arrival order. Full permission details stay in the conversation view. */
  readonly pendingPermissions?: readonly AcpPendingPermissionSummary[]
  readonly pendingQuestion: boolean
  /** Pending form-elicitation requests in arrival order. Full schemas stay in the conversation view. */
  readonly pendingQuestions?: readonly AcpPendingQuestionSummary[]
  readonly cancelling: boolean
  readonly queue?: { readonly count: number; readonly revision: string }
  /** Latest turn outcome. The Host decides whether to advance queued follow-ups. */
  readonly stopReason?: string
  /** Latest reported context window and cost snapshot so live UI stays accurate before detail fetch. */
  readonly usage?: AcpUsage
  /** Last durable prompt-side pressure tokens logged before ownership transferred to DSH. */
  readonly releasedPressureTokens?: number
  readonly updatedAt: number
  readonly revision: number
}

/** Full binding metadata for one ACP-backed native conversation. */
export interface AcpConversationView extends AcpConversationSummary {
  readonly modeFallback?: AcpModeFallback
  readonly createdAt: number
  readonly queuedPrompts?: readonly AcpQueuedPrompt[]
  readonly lastError?: string
  readonly configOptions: readonly AcpConfigOption[]
  readonly usage?: AcpUsage
  readonly plan?: AcpPlanSnapshot
  readonly pendingPermissionRequests: readonly AcpPendingPermission[]
  readonly pendingQuestionRequests: readonly AcpPendingQuestion[]
}

/** Stable facts the UI needs before creating a conversation. */
export interface AcpProfileView {
  readonly id: string
  readonly label: string
  readonly modelConfigId?: string
  readonly effortConfigId?: string
  readonly model?: string
  readonly effort?: string
  readonly presetMode?: PresetMode
  readonly sessionOptions?: Readonly<Record<string, AcpConfigValue>>
  /** Emitted when `true` so the New Session Hero auto-stages this profile on selection. */
  readonly autoLoad?: boolean
}

/** Lifecycle status of an explicitly pre-loaded ACP client staged on the Hero page. */
export type AcpStagedStatus = 'starting' | 'ready'

/** Pre-loaded ACP client staged on the Hero page before the first prompt is sent. */
export interface AcpStagedSessionView {
  readonly modelConfigConflict?: string
  readonly modeFallback?: AcpModeFallback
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
  readonly observedCatalogs?: Readonly<Record<string, AcpObservedCatalog>>
  readonly observedOptions?: Readonly<Record<string, readonly AcpConfigOption[]>> | undefined
  readonly preferences?: Readonly<Record<string, AcpProfilePreference>> | undefined
  readonly defaultCwd: string
  readonly defaultMode?: AcpDefaultMode | undefined
  readonly lastExecutor?: AcpHeroTarget | undefined
  readonly defaultProfileId?: string | undefined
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

/** Longest Base64 payload of one image attachment, 22.5 MB of image data. */
export const MAX_IMAGE_BASE64_LENGTH = 30_000_000

/**
 * Largest action request. Images travel inside it as Base64, so this follows DSH's own default body
 * limit, which leaves room for every image its composer lets into one message.
 */
export const MAX_ACTION_BODY_BYTES = 300 * 1024 * 1024

/** Requests the browser sends to the Host action route. */
export type AcpActionRequest =
  | {
      readonly action: 'create'
      readonly profileId: string
      readonly cwd: string
      readonly workspaceId?: string
      readonly sessionId?: string
      readonly title?: string
      readonly initialPrompt: string
      readonly attachments?: readonly AcpPromptAttachment[]
      readonly stagedId?: string
      readonly preferredOptions?: Readonly<Record<string, AcpConfigValue>>
    }
  | {
      readonly action: 'attach_external'
      readonly profileId: string
      readonly sessionId: string
      readonly cwd: string
      readonly workspaceId?: string
      readonly title?: string
    }
  | {
      readonly action: 'stage'
      readonly profileId: string
      readonly cwd: string
      readonly preferredOptions?: Readonly<Record<string, AcpConfigValue>>
    }
  | { readonly action: 'hero_select'; readonly target: AcpHeroTarget }
  | { readonly action: 'profile_config'; readonly profileId: string; readonly optionId: string; readonly value: AcpConfigValue }
  | ({ readonly action: 'profile_model'; readonly profileId: string } & AcpModelChoice)
  | { readonly action: 'stop_process'; readonly id: string }
  | { readonly action: 'unstage'; readonly id?: string }
  | { readonly action: 'stage_config'; readonly id: string; readonly optionId: string; readonly value: AcpConfigValue }
  | ({ readonly action: 'stage_config_model'; readonly id: string } & AcpModelChoice)
  | { readonly action: 'stage_config_confirm'; readonly id: string }
  | ({ readonly id: string } & (
    | { readonly action: 'config_confirm' }
    | ({ readonly action: 'config_model' } & AcpModelChoice)
    | { readonly action: 'prompt'; readonly text: string; readonly attachments?: readonly AcpPromptAttachment[] }
    | { readonly action: 'steer'; readonly text: string; readonly attachments?: readonly AcpPromptAttachment[] }
    | {
        readonly action: 'enqueue'
        readonly itemId: string
        readonly profileId: string
        readonly remoteId: string | null
        readonly text: string
        readonly attachments?: readonly AcpPromptAttachment[]
      }
    | { readonly action: 'queue_edit'; readonly itemId: string; readonly version: number; readonly text: string }
    | { readonly action: 'queue_remove'; readonly itemId: string; readonly version: number }
    | { readonly action: 'queue_send'; readonly itemId: string; readonly version: number; readonly mode: 'prompt' | 'steer' }
    | { readonly action: 'cancel'; readonly force?: boolean }
    | { readonly action: 'config'; readonly optionId: string; readonly value: AcpConfigValue }
    | { readonly action: 'permission'; readonly requestId: string; readonly optionId?: string }
    | {
        readonly action: 'question'
        readonly requestId: string
        readonly outcome: 'accept' | 'decline'
        readonly answers?: readonly AcpQuestionAnswerItem[]
      }
    | { readonly action: 'disconnect' }
    | { readonly action: 'restart' }
    | { readonly action: 'rename'; readonly title: string }
    | {
        readonly action: 'release'
        /** The reviewed remote deletion target, or null when the dialog showed no deletion warning. */
        readonly confirmedDeleteId: string | null
        /** Present only for an explicit force confirmation with queued work. */
        readonly confirmedQueue?: string
        readonly force?: boolean
      }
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

/** Editable full ACP agent definition carried over the owner-authenticated settings API. */
export interface AcpProfileDefinitionView {
  readonly presetMode?: PresetMode
  readonly id: string
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly sessionOptions: Readonly<Record<string, AcpConfigValue>>
  readonly mcpServers?: readonly AcpMcpServerConfig[]
  readonly permission: PermissionPolicy
  readonly sessionPermission?: PermissionPolicy
  readonly model?: string
  readonly effort?: string
  readonly modelConfigId?: string
  readonly effortConfigId?: string
  readonly timeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly teardownMode?: 'kill' | 'detach'
  readonly autoLoad?: boolean
}

/** Pure-data template entry advertised to the settings UI for one-click prefill. */
export interface AcpPresetView extends AcpProfileDefinitionView {
  readonly loginHintKey: 'codex' | 'claude' | 'antigravity' | 'opencode'
}

/** Effective and baseline settings for one configured ACP profile. */
export interface AcpProfileSettingsView {
  readonly id: string
  readonly label: string
  readonly commandSummary: string
  readonly enabled: boolean
  readonly source: 'baseline' | 'custom'
  readonly edited: boolean
  readonly presetId?: string
  readonly definition: AcpProfileDefinitionView
  readonly permission: PermissionPolicy
  readonly defaultPermission: PermissionPolicy
  readonly sessionPermission: PermissionPolicy
  readonly defaultSessionPermission: PermissionPolicy
  /** Effective per-profile idle hibernation timeout in ms, or `null` when inheriting global `sessionIdleTimeoutMs`. */
  readonly idleTimeoutMs?: number | null
  /** Baseline `profile.idleTimeoutMs` from `cordis.patch.yml`, or `null` when omitted (inherits global). */
  readonly defaultIdleTimeoutMs?: number | null
  /** Effective auto-preload flag when this profile is selected on the New Session Hero. */
  readonly autoLoad: boolean
  /** Baseline `profile.autoLoad` from `cordis.patch.yml` (defaults to `false`). */
  readonly defaultAutoLoad: boolean
}

/** Effective runtime settings returned by `GET` / `POST /api/acp-agents/settings`. */
export interface AcpEffectiveSettingsView {
  readonly delegation: boolean
  readonly defaultDelegation: boolean
  readonly sessions: boolean
  readonly defaultSessions: boolean
  readonly defaultMode: AcpDefaultMode
  readonly defaultDefaultMode: AcpDefaultMode
  readonly defaultProfileId?: string | undefined
  readonly sessionIdleTimeoutMs: number
  readonly defaultSessionIdleTimeoutMs: number
  readonly mcpServers: readonly AcpMcpServerConfig[]
  readonly defaultMcpServers: readonly AcpMcpServerConfig[]
  readonly hasOverrides: boolean
  readonly profiles: readonly AcpProfileSettingsView[]
  readonly presets: readonly AcpPresetView[]
}

/** Envelope returned by `GET` and `POST /api/acp-agents/settings`. */
export interface AcpSettingsResponse {
  readonly ok: true
  readonly settings: AcpEffectiveSettingsView
}

/** Partial override patch for one profile (`null` clears an override back to baseline). */
export interface AcpProfileSettingsPatch {
  readonly enabled?: boolean | null
  readonly permission?: PermissionPolicy | null
  readonly sessionPermission?: PermissionPolicy | null
  readonly idleTimeoutMs?: number | null
  readonly autoLoad?: boolean | null
}

/** Full editable agent definition submitted to create or update a profile. */
export interface AcpProfileDefinitionInput {
  readonly presetMode?: PresetMode
  readonly id: string
  readonly label?: string
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly sessionOptions?: Readonly<Record<string, AcpConfigValue>>
  readonly mcpServers?: readonly AcpMcpServerConfig[]
  readonly permission?: PermissionPolicy
  readonly sessionPermission?: PermissionPolicy
  readonly model?: string
  readonly effort?: string
  readonly modelConfigId?: string
  readonly effortConfigId?: string
  readonly timeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly teardownMode?: 'kill' | 'detach'
  readonly autoLoad?: boolean
  readonly enabled?: boolean
  readonly presetId?: string
}

/** Partial runtime settings patch submitted to `POST /api/acp-agents/settings`. */
export interface AcpSettingsPatch {
  readonly reset?: boolean
  readonly delegation?: boolean | null
  readonly sessions?: boolean | null
  readonly defaultMode?: AcpDefaultMode | null
  readonly defaultProfileId?: string | null
  readonly sessionIdleTimeoutMs?: number | null
  readonly mcpServers?: readonly AcpMcpServerConfig[] | null
  readonly profiles?: Readonly<Record<string, AcpProfileSettingsPatch | null>>
  readonly upsertProfile?: AcpProfileDefinitionInput
  readonly deleteProfile?: string
  readonly restoreProfile?: string
}
