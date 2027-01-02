/**
 * Pure types, constants, and state selectors for `AcpSessionStore`.
 *
 * @module @miorin/dsh-acp-agents/client/session-selectors
 */

import type { AcpActiveSessionSnapshot } from '../lib/companion.js'
import type {
  AcpConfigValue,
  AcpConversationStatus,
  AcpConversationSummary,
  AcpConversationView,
  AcpDefaultMode,
  AcpHeroTarget,
  AcpPromptAttachment,
  AcpStateView,
} from '../lib/session-protocol.js'
import type { ModelPresetsService } from './model-presets.js'

export const HERO_FALLBACK_KEY = '__hero__'
const LAST_EXECUTOR_STORAGE_KEY = 'dsh.acp-agents.lastExecutor'

/** Which backend will own Turn 1 submitted from DSH's unified New Session Hero. */
export type HeroExecutorMode = AcpHeroTarget

/** Workspace-scoped defaults supplied by optional `dsh-workspace-default-preset`. */
export interface WorkspaceHeroDefaults {
  readonly defaultMode: 'native' | 'acp' | null
  readonly acpProfileId: string | null
}

/** Change event emitted by optional `dsh-workspace-default-preset`. */
export interface WorkspaceDefaultChangeEvent {
  readonly workspaceId: string
  readonly field: 'defaultMode' | 'agentPreset' | 'acpProfileId'
  readonly value: {
    readonly defaultMode?: 'native' | 'acp' | null
    readonly agentPreset?: string | null
    readonly acpProfileId?: string | null
  }
}

/** Optional `workspacePresetDefaults` Client service contract. */
export interface WorkspacePresetDefaultsLike {
  getAcpProfileId(workspaceId: string): Promise<string | null>
  getDefaults?(workspaceId: string): Promise<WorkspaceHeroDefaults>
  subscribe?(listener: (event: WorkspaceDefaultChangeEvent) => void): () => void
}

/** Per-blank-session Hero selection and draft non-model options. */
export type BlankSessionHeroEntry =
  | {
      readonly kind: 'unset'
      readonly draftOptions: Readonly<Record<string, Readonly<Record<string, AcpConfigValue>>>>
      readonly selectionSeq: number
    }
  | {
      readonly kind: 'native'
      readonly acpProfileId?: string | undefined
      readonly explicitProfile: boolean
      readonly draftOptions: Readonly<Record<string, Readonly<Record<string, AcpConfigValue>>>>
      readonly selectionSeq: number
    }
  | {
      readonly kind: 'acp'
      readonly profileId: string
      readonly explicitProfile: boolean
      readonly draftOptions: Readonly<Record<string, Readonly<Record<string, AcpConfigValue>>>>
      readonly selectionSeq: number
    }

/** Active main-view session context synchronized from Hero and composer seats. */
export interface MainSessionContext {
  readonly sessionId: string | undefined
  readonly isBlank: boolean
  readonly cwd: string | undefined
  readonly workspaceId?: string | undefined
}

/** Options accepted by `AcpSessionStore.create`. */
export interface AcpCreateOptions {
  readonly sessionId?: string | undefined
  readonly title?: string | undefined
  readonly stagedId?: string | undefined
  readonly workspaceId?: string | undefined
  readonly attachments?: readonly AcpPromptAttachment[] | undefined
  readonly preferredOptions?: Readonly<Record<string, AcpConfigValue>> | undefined
  readonly onAccepted?: ((id: string) => void) | undefined
}

/** Optimistic local echo of a follow-up prompt whose `enqueue` RPC is still in flight. */
export interface AcpOptimisticPrompt {
  readonly requestId: string
  readonly text: string
  readonly attachmentNames: readonly string[]
}

type SessionStoreLifecycle =
  | { readonly status: 'loading'; readonly loaded: false; readonly unavailable: false; readonly state: undefined }
  | { readonly status: 'error'; readonly loaded: true; readonly unavailable: false; readonly state: undefined }
  | { readonly status: 'unavailable'; readonly loaded: true; readonly unavailable: true; readonly state: undefined }
  | { readonly status: 'ready'; readonly loaded: true; readonly unavailable: false; readonly state: AcpStateView }

interface SessionStoreCommonSnapshot {
  readonly modelPresets?: ModelPresetsService | undefined
  readonly active: AcpConversationView | undefined
  readonly activeId: string | undefined
  readonly activeById: Readonly<Record<string, AcpConversationView>>
  readonly drafts: Readonly<Record<string, string>>
  readonly pendingEnqueues: Readonly<Record<string, readonly AcpOptimisticPrompt[]>>
  readonly blankSessions: Readonly<Record<string, BlankSessionHeroEntry>>
  readonly workspaceDefaults: Readonly<Record<string, WorkspaceHeroDefaults>>
  readonly loadedWorkspaces: Readonly<Record<string, true>>
  readonly localLastExecutor: HeroExecutorMode | undefined
  readonly heroMode: HeroExecutorMode
  readonly heroSelectionSeq: number
  readonly heroProfileId: string | undefined
  readonly stagedFocus: { readonly profileId: string; readonly cwd: string } | undefined
  readonly heroBusy: boolean
  readonly creatingSessionId: string | undefined
  readonly heroStageBusy: boolean
  readonly heroConfigBusy: boolean
  readonly error: string | undefined
  readonly errorSeq: number
  readonly busyIds: readonly string[]
  readonly sendingIds: readonly string[]
  readonly steeringIds: readonly string[]
  readonly cancellingIds: readonly string[]
  readonly answeringPermissions: readonly string[]
  readonly answeringQuestions: readonly string[]
  readonly activityHub: boolean
}

/** Observable UI snapshot for all interactive session surfaces. */
export type SessionStoreSnapshot = SessionStoreCommonSnapshot & SessionStoreLifecycle

/** Partial update accepted by internal store controllers while preserving lifecycle invariants. */
export type SessionStorePatch = Partial<Omit<SessionStoreCommonSnapshot, 'heroMode' | 'heroProfileId' | 'heroSelectionSeq'>> & {
  readonly loaded?: boolean | undefined
  readonly unavailable?: boolean | undefined
  readonly state?: AcpStateView | undefined
}

export function resolveStoreLifecycle(
  loaded: boolean,
  unavailable: boolean,
  state: AcpStateView | undefined,
): SessionStoreLifecycle {
  if (unavailable) return { status: 'unavailable', loaded: true, unavailable: true, state: undefined }
  if (!loaded) return { status: 'loading', loaded: false, unavailable: false, state: undefined }
  if (state === undefined) return { status: 'error', loaded: true, unavailable: false, state: undefined }
  return { status: 'ready', loaded: true, unavailable: false, state }
}

export const NATIVE_HERO_MODE: HeroExecutorMode = Object.freeze({ kind: 'native' })

export const EMPTY_BLANK_ENTRY: BlankSessionHeroEntry = Object.freeze({
  kind: 'unset',
  draftOptions: Object.freeze({}),
  selectionSeq: 0,
})

export const EMPTY_SESSION_SNAPSHOT: SessionStoreSnapshot = {
  status: 'loading',
  loaded: false,
  unavailable: false,
  state: undefined,
  active: undefined,
  activeId: undefined,
  activeById: {},
  drafts: {},
  pendingEnqueues: {},
  blankSessions: {},
  workspaceDefaults: {},
  loadedWorkspaces: {},
  localLastExecutor: undefined,
  heroMode: NATIVE_HERO_MODE,
  heroSelectionSeq: 0,
  heroProfileId: undefined,
  stagedFocus: undefined,
  heroBusy: false,
  creatingSessionId: undefined,
  heroStageBusy: false,
  heroConfigBusy: false,
  error: undefined,
  errorSeq: 0,
  busyIds: [],
  sendingIds: [],
  steeringIds: [],
  cancellingIds: [],
  answeringPermissions: [],
  answeringQuestions: [],
  activityHub: false,
}

export const INACTIVE_SESSION_SNAPSHOT: AcpActiveSessionSnapshot = Object.freeze({
  panelActive: false,
  view: 'none',
})

export function heroKeyOf(sessionId: string | undefined): string {
  return sessionId !== undefined && sessionId !== '' ? sessionId : HERO_FALLBACK_KEY
}

export function readStoredLastExecutor(): HeroExecutorMode | undefined {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(LAST_EXECUTOR_STORAGE_KEY)
    if (raw === null || raw === '') return undefined
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const kind = (parsed as { kind?: unknown }).kind
    if (kind === 'native') return NATIVE_HERO_MODE
    if (kind === 'acp') {
      const profileId = (parsed as { profileId?: unknown }).profileId
      if (typeof profileId === 'string' && profileId !== '') return { kind: 'acp', profileId }
    }
    return undefined
  } catch {
    return undefined
  }
}

export function writeStoredLastExecutor(mode: HeroExecutorMode): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(LAST_EXECUTOR_STORAGE_KEY, JSON.stringify(mode))
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

export function sameHeroMode(left: HeroExecutorMode, right: HeroExecutorMode): boolean {
  if (left.kind !== right.kind) return false
  return left.kind === 'native' || (right.kind === 'acp' && left.profileId === right.profileId)
}

/** Web Crypto exposes randomUUID only in secure contexts. LAN clients also have getRandomValues. */
export function newQueueId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function detailOf(snapshot: SessionStoreSnapshot, id: string): AcpConversationView | undefined {
  return snapshot.activeById[id] ?? (snapshot.active?.id === id ? snapshot.active : undefined)
}

/** Return the newest binding summary available for `id`. */
export function currentConversation(snapshot: SessionStoreSnapshot, id: string): AcpConversationSummary | undefined {
  const summary = snapshot.state?.conversations.find(item => item.id === id)
  const active = detailOf(snapshot, id)
  if (active === undefined) return summary
  if (summary && (summary.revision > active.revision || (summary.revision === active.revision && summary.released))) {
    return summary
  }
  return active
}

/** A first start can still establish a binding. An existing stopped conversation must already have one. */
export function readOnlyHint(
  snapshot: SessionStoreSnapshot,
  conversation: AcpConversationSummary,
): 'missingSessionHint' | 'profileMissingHint' | 'noLoadSessionHint' | 'resumeFailedHint' | 'handoffStorageHint' | undefined {
  if (conversation.handoffPending) return 'handoffStorageHint'
  const stopped = !conversation.live && conversation.status !== 'starting'
  if (stopped && !conversation.hasSession) return 'missingSessionHint'
  if (snapshot.state && !snapshot.state.profiles.some(profile => profile.id === conversation.profileId)) return 'profileMissingHint'
  if (stopped && conversation.canLoadSession === false) return 'noLoadSessionHint'
  if (stopped && conversation.status === 'error') return 'resumeFailedHint'
  return undefined
}

/** A failed wake requires an explicit retry before messages can be sent. */
export function canWakeConversation(snapshot: SessionStoreSnapshot, conversation: AcpConversationSummary): boolean {
  const hint = readOnlyHint(snapshot, conversation)
  return hint === undefined || hint === 'resumeFailedHint'
}

/** The catalog can announce a new request before the focused stream delivers its form. */
export function hasPendingInteraction(view: AcpConversationView): boolean {
  return view.pendingPermission || view.pendingQuestion
    || view.pendingPermissionRequests.length > 0 || view.pendingQuestionRequests.length > 0
}

export function canSteerConversation(view: AcpConversationView, cancelling: boolean): boolean {
  return view.status === 'running' && view.live && view.canSteer === true && !cancelling && !hasPendingInteraction(view)
}

function resolveConversationView(summary: AcpConversationSummary, detail: AcpConversationView | undefined): AcpConversationView {
  if (detail === undefined) {
    return {
      ...summary,
      createdAt: summary.updatedAt,
      configOptions: [],
      pendingPermissionRequests: [],
      pendingQuestionRequests: [],
    }
  }
  if (summary.revision <= detail.revision) return detail
  const usage = summary.usage ?? detail.usage
  return {
    ...summary,
    createdAt: detail.createdAt,
    ...detail.lastError === undefined ? {} : { lastError: detail.lastError },
    configOptions: detail.configOptions,
    ...summary.live && detail.modeFallback !== undefined ? { modeFallback: detail.modeFallback } : {},
    ...summary.queue && summary.queue.revision === detail.queue?.revision && detail.queuedPrompts
      ? { queuedPrompts: detail.queuedPrompts } : {},
    ...usage === undefined ? {} : { usage },
    ...detail.plan === undefined ? {} : { plan: detail.plan },
    pendingPermissionRequests: summary.pendingPermission ? detail.pendingPermissionRequests : [],
    pendingQuestionRequests: summary.pendingQuestion ? detail.pendingQuestionRequests : [],
  }
}

/** Keep the editor, its native input lock and the recovery banner on the same revision. */
export function readConversationState(snapshot: SessionStoreSnapshot, session: string | AcpConversationSummary) {
  const summary = typeof session === 'string' ? currentConversation(snapshot, session) : session
  if (!summary || summary.released) return undefined
  const view = resolveConversationView(summary, detailOf(snapshot, summary.id))
  if (view.released) return undefined
  return { view, readOnlyHint: readOnlyHint(snapshot, view) }
}

export function blankEntryProfileId(entry: BlankSessionHeroEntry | undefined): string | undefined {
  if (entry === undefined) return undefined
  switch (entry.kind) {
    case 'acp':
      return entry.profileId
    case 'native':
      return entry.acpProfileId
    case 'unset':
      return undefined
  }
}

/** Resolve the ACP profile that a blank session would use when entering or switching to ACP. */
export function resolveAcpProfileForBlank(
  snapshot: SessionStoreSnapshot,
  sessionId?: string,
  workspaceId?: string,
): string | undefined {
  const profiles = snapshot.state?.profiles ?? []
  if (profiles.length === 0) return undefined
  const entry = snapshot.blankSessions[heroKeyOf(sessionId)]
  if (entry !== undefined && entry.kind !== 'unset' && entry.explicitProfile) {
    const candidate = entry.kind === 'acp' ? entry.profileId : entry.acpProfileId
    if (candidate !== undefined && profiles.some(p => p.id === candidate)) return candidate
  }
  const ws = workspaceId !== undefined && workspaceId !== '' ? snapshot.workspaceDefaults[workspaceId] : undefined
  if (ws?.acpProfileId && profiles.some(p => p.id === ws.acpProfileId)) {
    return ws.acpProfileId
  }
  const globalMode: AcpDefaultMode = snapshot.state?.defaultMode ?? 'native'
  const last = snapshot.localLastExecutor ?? snapshot.state?.lastExecutor
  if (globalMode === 'last' && last?.kind === 'acp' && profiles.some(p => p.id === last.profileId)) {
    return last.profileId
  }
  const globalProfileId = snapshot.state?.defaultProfileId
  if (globalProfileId !== undefined && profiles.some(p => p.id === globalProfileId)) {
    return globalProfileId
  }
  return profiles[0]?.id
}

/** Resolve the effective Hero executor mode for a blank session, respecting staged focus and defaults. */
export function resolveHeroModeForBlank(
  snapshot: SessionStoreSnapshot,
  sessionId?: string,
  workspaceId?: string,
): HeroExecutorMode {
  const profiles = snapshot.state?.profiles ?? []
  if (snapshot.unavailable || profiles.length === 0) return NATIVE_HERO_MODE
  if (
    snapshot.stagedFocus !== undefined
    && snapshot.stagedFocus.profileId !== ''
    && profiles.some(p => p.id === snapshot.stagedFocus?.profileId)
  ) {
    return { kind: 'acp', profileId: snapshot.stagedFocus.profileId }
  }
  const entry = snapshot.blankSessions[heroKeyOf(sessionId)]
  if (entry?.kind === 'native') return NATIVE_HERO_MODE
  if (entry?.kind === 'acp') {
    if (entry.explicitProfile) return { kind: 'acp', profileId: entry.profileId }
    const profileId = resolveAcpProfileForBlank(snapshot, sessionId, workspaceId)
    return profileId !== undefined ? { kind: 'acp', profileId } : NATIVE_HERO_MODE
  }
  const ws = workspaceId !== undefined && workspaceId !== '' ? snapshot.workspaceDefaults[workspaceId] : undefined
  let desiredKind: 'native' | 'acp'
  if (ws?.defaultMode === 'native' || ws?.defaultMode === 'acp') {
    desiredKind = ws.defaultMode
  } else {
    const globalMode: AcpDefaultMode = snapshot.state?.defaultMode ?? 'native'
    const last = snapshot.localLastExecutor ?? snapshot.state?.lastExecutor
    desiredKind = globalMode === 'acp' ? 'acp' : globalMode === 'last' ? (last?.kind ?? 'native') : 'native'
  }
  if (desiredKind !== 'acp') return NATIVE_HERO_MODE
  const profileId = resolveAcpProfileForBlank(snapshot, sessionId, workspaceId)
  return profileId !== undefined ? { kind: 'acp', profileId } : NATIVE_HERO_MODE
}

/** Resolve the selection generation for a blank session (used to gate Hero `autoLoad`). */
export function resolveHeroSelectionSeq(snapshot: SessionStoreSnapshot, sessionId?: string): number {
  return snapshot.blankSessions[heroKeyOf(sessionId)]?.selectionSeq ?? 0
}

/** Resolve the effective Hero executor mode, honoring a temporary staged-client focus. */
export function effectiveHeroMode(snapshot: SessionStoreSnapshot): HeroExecutorMode {
  if (snapshot.stagedFocus !== undefined && snapshot.stagedFocus.profileId !== '') {
    return { kind: 'acp', profileId: snapshot.stagedFocus.profileId }
  }
  return snapshot.heroMode
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function omitRecordKey<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

export function sameActiveSessionSnapshot(
  left: AcpActiveSessionSnapshot,
  right: AcpActiveSessionSnapshot,
): boolean {
  return left.panelActive === right.panelActive
    && left.view === right.view
    && left.conversationId === right.conversationId
    && left.profileId === right.profileId
    && left.cwd === right.cwd
    && left.acpSessionId === right.acpSessionId
    && left.status === right.status
    && left.live === right.live
}

export function computeActiveSessionSnapshot(
  snapshot: SessionStoreSnapshot,
  mainSessionContext: MainSessionContext,
  isDisposed: boolean,
  isWatched: (id: string) => boolean,
): AcpActiveSessionSnapshot {
  if (isDisposed || snapshot.unavailable) {
    return INACTIVE_SESSION_SNAPSHOT
  }
  const activeId = snapshot.activeId
  if (activeId !== undefined && isWatched(activeId)) {
    const conv = currentConversation(snapshot, activeId)
    if (conv?.released) return INACTIVE_SESSION_SNAPSHOT
    return Object.freeze({
      panelActive: false,
      view: 'conversation' as const,
      conversationId: activeId,
      ...conv?.profileId === undefined ? {} : { profileId: conv.profileId },
      ...conv?.cwd === undefined ? {} : { cwd: conv.cwd },
      ...conv?.acpSessionId === undefined ? {} : { acpSessionId: conv.acpSessionId },
      ...conv?.status === undefined ? {} : { status: conv.status },
      ...conv?.live === undefined ? {} : { live: conv.live },
    })
  }
  if (mainSessionContext.isBlank) {
    const mode = resolveHeroModeForBlank(snapshot, mainSessionContext.sessionId, mainSessionContext.workspaceId)
    const profiles = snapshot.state?.profiles ?? []
    if (mode.kind !== 'acp') return INACTIVE_SESSION_SNAPSHOT
    if (profiles.length > 0 && !profiles.some(p => p.id === mode.profileId)) {
      return INACTIVE_SESSION_SNAPSHOT
    }
    const staged = snapshot.state?.staged
    const defaultCwd = snapshot.state?.defaultCwd?.trim() ?? ''
    const cwd = snapshot.stagedFocus?.cwd
      ?? mainSessionContext.cwd
      ?? staged?.cwd
      ?? (defaultCwd !== '' ? defaultCwd : undefined)
    const activeStaged = staged !== undefined
      && staged.profileId === mode.profileId
      && staged.cwd === cwd
      ? staged
      : undefined
    return Object.freeze({
      panelActive: false,
      view: 'hero' as const,
      profileId: mode.profileId,
      ...cwd === undefined || cwd === '' ? {} : { cwd },
      ...activeStaged !== undefined
        ? { status: (activeStaged.status === 'starting' ? 'starting' : 'idle') as AcpConversationStatus, live: true }
        : { live: false },
    })
  }
  return INACTIVE_SESSION_SNAPSHOT
}
