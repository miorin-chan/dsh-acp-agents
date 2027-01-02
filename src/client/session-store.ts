/**
 * Shared reactive store for interactive ACP session bindings (unified native
 * Hero executor seat, embedded native `InputBar`, takeover docks, and activity
 * hub).
 *
 * Delegates pure selectors, workspace defaults, Hero selection state, and
 * SSE/HTTP synchronization to focused helper modules while preserving the
 * `AcpSessionStore` facade and public exports.
 *
 * @module @miorin/dsh-acp-agents/client/session-store
 */

import { modelOptions } from '@miorin/acp-client/core'
import type {
  AcpActiveSessionService,
  AcpActiveSessionSnapshot,
} from '../lib/companion.js'
import type {
  AcpActionRequest,
  AcpConfigValue,
  AcpModelChoice,
  AcpPendingPermission,
  AcpPendingQuestionSummary,
  AcpPromptAttachment,
  AcpQueuedPrompt,
  AcpQuestionAnswerItem,
} from '../lib/session-protocol.js'
import { HeroController } from './hero-controller.js'
import type { SessionT } from './locale.js'
import type { ModelPresetsService } from './model-presets.js'
import { AcpApiError, runAction } from './session-api.js'
import {
  EMPTY_SESSION_SNAPSHOT,
  INACTIVE_SESSION_SNAPSHOT,
  canSteerConversation,
  canWakeConversation,
  computeActiveSessionSnapshot,
  currentConversation,
  detailOf,
  effectiveHeroMode,
  hasPendingInteraction,
  heroKeyOf,
  messageOf,
  newQueueId,
  omitRecordKey,
  readConversationState,
  readOnlyHint,
  readStoredLastExecutor,
  resolveAcpProfileForBlank,
  resolveHeroModeForBlank,
  resolveHeroSelectionSeq,
  sameActiveSessionSnapshot,
  writeStoredLastExecutor,
  type AcpCreateOptions,
  type AcpOptimisticPrompt,
  type BlankSessionHeroEntry,
  type HeroExecutorMode,
  type MainSessionContext,
  type SessionStoreSnapshot,
  type WorkspaceDefaultChangeEvent,
  type WorkspaceHeroDefaults,
  type WorkspacePresetDefaultsLike,
} from './session-selectors.js'
import { SessionSyncEngine } from './session-sync-engine.js'
import { WorkspaceDefaultsController } from './workspace-defaults-controller.js'

export {
  canSteerConversation,
  canWakeConversation,
  currentConversation,
  effectiveHeroMode,
  hasPendingInteraction,
  readConversationState,
  resolveAcpProfileForBlank,
  resolveHeroModeForBlank,
  resolveHeroSelectionSeq,
  type AcpCreateOptions,
  type AcpOptimisticPrompt,
  type BlankSessionHeroEntry,
  type HeroExecutorMode,
  type MainSessionContext,
  type SessionStoreSnapshot,
  type WorkspaceDefaultChangeEvent,
  type WorkspaceHeroDefaults,
  type WorkspacePresetDefaultsLike,
}

/** Shared store backing unified Hero mode, embedded native composer controls, docks, and activity hub. */
export class AcpSessionStore {
  private snapshot = EMPTY_SESSION_SNAPSHOT
  private activeSessionSnapshot: AcpActiveSessionSnapshot = INACTIVE_SESSION_SNAPSHOT
  private readonly listeners = new Set<() => void>()
  private readonly activeSessionListeners = new Set<() => void>()
  private disposed = false
  private readonly workspaceDefaults: WorkspaceDefaultsController
  private readonly hero: HeroController
  private readonly syncEngine: SessionSyncEngine

  constructor(
    private readonly refreshNativeSessions?: () => Promise<void>,
    private readonly syncNativeDraft?: (id: string, text: string) => void,
    private readonly t?: SessionT,
  ) {
    const stored = readStoredLastExecutor()
    if (stored !== undefined) {
      this.snapshot = { ...this.snapshot, localLastExecutor: stored }
    }
    const baseHost = {
      isDisposed: () => this.disposed,
      getSnapshot: () => this.snapshot,
      update: (patch: Partial<SessionStoreSnapshot>) => this.update(patch),
    }
    this.workspaceDefaults = new WorkspaceDefaultsController(baseHost)
    this.hero = new HeroController({
      ...baseHost,
      isAcpOwned: id => this.isAcpOwned(id),
      unstageHero: id => this.unstageHero(id),
      trackBlankWorkspace: (sessionId, workspaceId) => this.workspaceDefaults.trackBlankWorkspace(sessionId, workspaceId),
      deleteBlankWorkspace: sessionId => this.workspaceDefaults.deleteBlankWorkspace(sessionId),
    })
    this.syncEngine = new SessionSyncEngine({
      ...baseHost,
      syncNativeDraft: this.syncNativeDraft,
      onBlankSessionOwned: id => this.workspaceDefaults.deleteBlankWorkspace(id),
    })
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  readonly getSnapshot = (): SessionStoreSnapshot => this.snapshot

  /** Reactive companion service exposing the currently focused ACP view snapshot. */
  readonly activeSessionService: AcpActiveSessionService = {
    getSnapshot: () => this.activeSessionSnapshot,
    getAgentRoster: () => {
      const { profiles = [], defaultProfileId, defaultMode } = this.snapshot.state ?? {}
      return {
        profiles,
        defaultProfileId,
        ...defaultMode === undefined ? {} : { defaultMode },
      }
    },
    getHeroTarget: () => {
      const mainCtx = this.hero.getMainSessionContext()
      const mode = this.resolveHeroMode(mainCtx.sessionId, mainCtx.workspaceId)
      if (!this.disposed && !this.snapshot.unavailable && mode.kind === 'acp'
        && this.snapshot.state?.profiles.some(p => p.id === mode.profileId)) return { ...mode }
      return { kind: 'native' }
    },
    subscribe: (listener: () => void) => {
      this.activeSessionListeners.add(listener)
      return () => {
        this.activeSessionListeners.delete(listener)
      }
    },
  }

  /** Whether `id` is currently owned by an unreleased ACP conversation binding. */
  isAcpOwned(id: string | undefined): boolean {
    if (!id || this.disposed || this.snapshot.unavailable) return false
    const conv = currentConversation(this.snapshot, id)
    return conv !== undefined && !conv.released
  }

  /** Return the latest synchronized main-view session context. */
  getMainSessionContext(): MainSessionContext {
    return this.hero.getMainSessionContext()
  }

  /** Resolve the effective Hero mode for the given blank session and workspace. */
  resolveHeroMode(sessionId?: string, workspaceId?: string): HeroExecutorMode {
    return resolveHeroModeForBlank(this.snapshot, sessionId, workspaceId)
  }

  /** Whether workspace defaults for `workspaceId` are known (or no provider is installed). */
  isWorkspaceDefaultsReady(workspaceId?: string): boolean {
    return this.workspaceDefaults.isReady(workspaceId)
  }

  /** Bind the optional `workspacePresetDefaults` Client service and keep blank sessions synced. */
  bindWorkspaceDefaults(provider: WorkspacePresetDefaultsLike | undefined): () => void {
    return this.workspaceDefaults.bind(provider)
  }

  /** Fetch workspace defaults once (or force-refresh when a provider lacks `subscribe`). */
  async ensureWorkspaceDefaults(
    workspaceId: string | undefined,
    fallbackProvider?: WorkspacePresetDefaultsLike,
    force = false,
  ): Promise<void> {
    return this.workspaceDefaults.ensure(workspaceId, fallbackProvider, force)
  }

  /** Retain the store while a UI surface is mounted. */
  start(_unusedHeroActive = false): () => void {
    return this.syncEngine.start()
  }

  /** Observe full binding details while an ACP-owned conversation surface is mounted. */
  watchConversation(id: string): () => void {
    return this.syncEngine.watchConversation(id)
  }

  /** Tear down all streams, timers, and listeners when the client bundle unloads. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.workspaceDefaults.dispose()
    this.hero.resetOnDispose()
    this.syncEngine.dispose()
    this.syncActiveSessionSnapshot()
    this.listeners.clear()
    this.activeSessionListeners.clear()
  }

  /** Re-read catalog state and all watched binding metadata manually. */
  async refresh(): Promise<void> {
    if (this.disposed) return
    if (this.snapshot.unavailable) this.update({ unavailable: false })
    await this.syncEngine.refreshAll()
  }

  /** Apply live plugin-settings changes without reloading the bundle. */
  notifySettingsChanged(sessionsEnabled: boolean): void {
    if (this.disposed) return
    if (!sessionsEnabled) {
      this.syncEngine.abortRequestsForDisable()
      this.hero.clearAutoLoadBudget()
      this.update({
        loaded: true,
        unavailable: true,
        error: undefined,
        state: undefined,
        active: undefined,
        activeById: {},
        stagedFocus: undefined,
        answeringPermissions: [],
        answeringQuestions: [],
      })
      return
    }
    if (this.syncEngine.hasRefs) {
      void this.refresh()
    } else if (this.snapshot.unavailable) {
      this.update({ unavailable: false, error: undefined })
    }
  }

  setDraft(id: string, text: string, syncNative = true): void {
    if ((this.snapshot.drafts[id] ?? '') === text) return
    const next = text === ''
      ? omitRecordKey(this.snapshot.drafts, id)
      : { ...this.snapshot.drafts, [id]: text }
    this.update({ drafts: next })
    if (syncNative) this.syncNativeDraft?.(id, text)
  }

  setHeroMode(
    mode: HeroExecutorMode,
    options?: {
      readonly sessionId?: string | undefined
      readonly workspaceId?: string | undefined
      readonly userInitiated?: boolean | undefined
    },
  ): void {
    this.hero.setHeroMode(mode, options)
  }

  transferHeroSession(fromSessionId: string, toSessionId: string, fromWorkspaceId?: string): void {
    this.hero.transferHeroSession(fromSessionId, toSessionId, fromWorkspaceId)
  }

  setHeroDraftOption(
    sessionId: string | undefined,
    profileId: string,
    optionId: string,
    value: AcpConfigValue,
  ): void {
    this.hero.setHeroDraftOption(sessionId, profileId, optionId, value)
  }

  claimHeroAutoLoad(key: string): boolean {
    return this.hero.claimHeroAutoLoad(key)
  }

  setMainSessionContext(next: MainSessionContext): void {
    this.hero.setMainSessionContext(next)
  }

  focusStagedHero(profileId: string, cwd: string): void {
    this.hero.focusStagedHero(profileId, cwd)
  }

  /** Explicitly pre-load an ACP client on the Hero page to inspect and configure options before sending. */
  async stageHero(
    profileId: string,
    cwd: string,
    preferredOptions?: Readonly<Record<string, AcpConfigValue>>,
  ): Promise<boolean> {
    if (profileId === '' || cwd === '') return false
    this.update({ heroStageBusy: true, error: undefined })
    try {
      await runAction({
        action: 'stage',
        profileId,
        cwd,
        ...preferredOptions === undefined || Object.keys(preferredOptions).length === 0 ? {} : { preferredOptions },
      }, new AbortController().signal)
      if (!this.syncEngine.hasLiveStream) await this.syncEngine.refreshState(true)
      return true
    } catch (error) {
      this.update({ error: messageOf(error) })
      return false
    } finally {
      this.update({ heroStageBusy: false })
    }
  }

  /** Close any pre-loaded ACP client staged on the Hero page. */
  async unstageHero(id?: string): Promise<void> {
    try {
      this.update({ error: undefined })
      await runAction({ action: 'unstage', ...id === undefined ? {} : { id } }, new AbortController().signal)
      if (!this.syncEngine.hasLiveStream) await this.syncEngine.refreshState(true)
    } catch (error) {
      this.update({ error: messageOf(error) })
    }
  }

  async setHeroConfig(
    id: string,
    optionId: string,
    value: AcpConfigValue,
    context?: { readonly sessionId?: string | undefined; readonly profileId?: string | undefined },
  ): Promise<void> {
    if (context?.profileId !== undefined) {
      const profile = this.snapshot.state?.profiles.find(p => p.id === context.profileId)
      const options = this.snapshot.state?.staged?.id === id ? this.snapshot.state.staged.configOptions : []
      const { model, effort } = modelOptions(options, profile)
      if (optionId !== model?.id && optionId !== effort?.id) {
        this.hero.setHeroDraftOption(context.sessionId, context.profileId, optionId, value)
      }
    }
    await this.configure({ action: 'stage_config', id, optionId, value }).catch(error => this.handleFailure(error))
  }

  async setOfflineProfileConfig(profileId: string, optionId: string, value: AcpConfigValue): Promise<void> {
    if (this.disposed || this.snapshot.heroBusy || this.snapshot.heroConfigBusy) return
    this.update({ heroConfigBusy: true, error: undefined })
    try {
      await runAction({ action: 'profile_config', profileId, optionId, value }, new AbortController().signal)
      if (!this.syncEngine.hasLiveStream) await this.syncEngine.refreshState(true)
    } catch (error) {
      this.handleFailure(error)
    } finally {
      this.update({ heroConfigBusy: false })
    }
  }

  async applyOfflineModel(profileId: string, choice: AcpModelChoice): Promise<void> {
    if (this.disposed || this.snapshot.heroBusy || this.snapshot.heroConfigBusy) {
      throw new Error(this.t?.('modelConfigPending') ?? 'ACP configuration is in progress')
    }
    this.update({ heroConfigBusy: true, error: undefined })
    try {
      await runAction({
        action: 'profile_model',
        profileId,
        model: choice.model,
        ...choice.effort === undefined ? {} : { effort: choice.effort },
      }, new AbortController().signal)
      if (!this.syncEngine.hasLiveStream) await this.syncEngine.refreshState(true)
    } finally {
      this.update({ heroConfigBusy: false })
    }
  }

  async applyModel(action: 'config_model' | 'stage_config_model', id: string, choice: AcpModelChoice): Promise<void> {
    const { model, effort } = choice
    await this.configure({ action, id, model, ...effort === undefined ? {} : { effort } })
  }

  async confirmConfig(action: 'config_confirm' | 'stage_config_confirm', id: string): Promise<void> {
    await this.configure({ action, id }).catch(error => this.handleFailure(error))
  }

  private async configure(request: Extract<AcpActionRequest, {
    action: 'config' | 'stage_config' | 'config_model' | 'stage_config_model' | 'config_confirm' | 'stage_config_confirm'
  }>): Promise<void> {
    const { id } = request
    const staged = request.action.startsWith('stage_')
    const state = this.snapshot
    const blocked = staged
      ? state.heroBusy || state.heroConfigBusy || state.state?.staged?.id !== id || state.state.staged.status !== 'ready'
      : !this.canPrompt(id) || state.busyIds.includes(id) || state.sendingIds.includes(id) || state.steeringIds.includes(id)
    if (this.disposed || blocked) {
      const pending = staged ? state.heroConfigBusy : state.busyIds.includes(id)
      throw new Error(this.t?.(pending ? 'modelConfigPending' : 'queueChanged'))
    }
    const run = async () => {
      this.clearError()
      try {
        await runAction(request, new AbortController().signal)
      } finally {
        if (!this.syncEngine.hasLiveStream) await this.refresh()
      }
    }
    if (!staged) return this.withBusyId('busyIds', id, run)
    this.update({ heroConfigBusy: true })
    try {
      await run()
    } finally {
      this.update({ heroConfigBusy: false })
    }
  }

  async send(
    text: string,
    id = this.snapshot.activeId,
    attachments?: readonly AcpPromptAttachment[],
  ): Promise<boolean> {
    return this.dispatchPrompt('prompt', text, id, attachments)
  }

  async steer(
    text: string,
    id = this.snapshot.activeId,
    attachments?: readonly AcpPromptAttachment[],
  ): Promise<boolean> {
    return this.dispatchPrompt('steer', text, id, attachments)
  }

  private async dispatchPrompt(
    action: 'prompt' | 'steer',
    text: string,
    id = this.snapshot.activeId,
    attachments?: readonly AcpPromptAttachment[],
  ): Promise<boolean> {
    const trimmed = text.trim()
    const hasAttachments = attachments !== undefined && attachments.length > 0
    const field = action === 'prompt' ? 'sendingIds' : 'steeringIds'
    if (!id || (!trimmed && !hasAttachments) || !this.canSend(id) || this.snapshot[field].includes(id)) return false
    this.update({ error: undefined })
    return this.withBusyId(field, id, async () => {
      try {
        await runAction({
          action,
          id,
          text: trimmed,
          ...hasAttachments ? { attachments } : {},
        }, new AbortController().signal)
        if (this.snapshot.drafts[id]?.trim() === trimmed) this.setDraft(id, '')
        if (!this.syncEngine.hasLiveStream) await this.refresh()
        return true
      } catch (error) {
        this.handleFailure(error)
        return false
      }
    })
  }

  async enqueue(
    text: string,
    id = this.snapshot.activeId,
    attachments?: readonly AcpPromptAttachment[],
  ): Promise<boolean> {
    const trimmed = text.trim()
    if (!id || (!trimmed && !attachments?.length) || !this.canSend(id) || this.snapshot.sendingIds.includes(id)) return false
    const target = currentConversation(this.snapshot, id)
    if (!target) return false
    if (target.status !== 'running' && target.status !== 'starting') {
      const normalIdle = target.status === 'idle'
        && (!target.stopReason || target.stopReason === 'end_turn')
        && (target.queue?.count ?? 0) === 0
        && !target.pendingPermission
        && !target.pendingQuestion
        && !target.cancelling
        && !this.snapshot.cancellingIds.includes(id)
      if (!normalIdle) return false
      return this.send(text, id, attachments)
    }
    const itemId = newQueueId()
    const optimistic: AcpOptimisticPrompt = {
      requestId: itemId,
      text: trimmed,
      attachmentNames: attachments?.map(a => a.name || (a.type === 'image' ? a.mediaType : 'file')) ?? [],
    }
    return this.withBusyId('sendingIds', id, async () => {
      const existingPending = this.snapshot.pendingEnqueues[id] ?? []
      this.update({
        error: undefined,
        pendingEnqueues: { ...this.snapshot.pendingEnqueues, [id]: [...existingPending, optimistic] },
      })
      try {
        await runAction({
          action: 'enqueue', id, itemId, text: trimmed, profileId: target.profileId, remoteId: target.acpSessionId ?? null,
          ...attachments?.length ? { attachments } : {},
        }, new AbortController().signal)
      } catch (error) {
        if (!(error instanceof AcpApiError)) await this.refresh()
        if (!readConversationState(this.snapshot, id)?.view.queuedPrompts?.some(item => item.id === itemId)) {
          this.handleFailure(error)
          return false
        }
      } finally {
        this.removePendingEnqueue(id, itemId)
      }
      if (this.snapshot.drafts[id]?.trim() === trimmed) this.setDraft(id, '')
      if (!this.syncEngine.hasLiveStream) await this.refresh()
      return true
    })
  }

  async updateQueued(item: AcpQueuedPrompt, text: string, id: string): Promise<boolean> {
    if (!this.canMutate(id) || item.state === 'sending' || (!text.trim() && !item.attachmentNames.length)) return false
    if (item.text === text.trim()) return true
    return this.act({ action: 'queue_edit', id, itemId: item.id, version: item.version, text })
  }

  async removeQueued(item: AcpQueuedPrompt, id: string): Promise<boolean> {
    if (!this.canMutate(id) || item.state === 'sending') return false
    return this.act({ action: 'queue_remove', id, itemId: item.id, version: item.version })
  }

  async sendQueuedNow(item: AcpQueuedPrompt, id: string): Promise<boolean> {
    if (!this.canSend(id) || this.snapshot.sendingIds.includes(id) || item.state === 'sending') return false
    const view = readConversationState(this.snapshot, id)?.view
    if (!view || view.status === 'running' || view.status === 'starting' || view.cancelling
      || this.snapshot.cancellingIds.includes(id) || hasPendingInteraction(view)) return false
    return this.dispatchQueued('prompt', id, item)
  }

  async steerQueued(item: AcpQueuedPrompt, id: string): Promise<boolean> {
    if (!this.canSend(id) || this.snapshot.steeringIds.includes(id) || item.state !== 'pending') return false
    const view = readConversationState(this.snapshot, id)?.view
    if (!view || !canSteerConversation(view, view.cancelling || this.snapshot.cancellingIds.includes(id))) return false
    return this.dispatchQueued('steer', id, item)
  }

  private dispatchQueued(mode: 'prompt' | 'steer', id: string, item: AcpQueuedPrompt): Promise<boolean> {
    return this.withBusyId(mode === 'prompt' ? 'sendingIds' : 'steeringIds', id, () =>
      this.act({ action: 'queue_send', id, itemId: item.id, version: item.version, mode }))
  }

  async steerAllQueued(id = this.snapshot.activeId): Promise<boolean> {
    if (id === undefined || this.snapshot.steeringIds.includes(id)) return false
    const snapshotItems = readConversationState(this.snapshot, id)?.view.queuedPrompts ?? []
    if (!snapshotItems.length || snapshotItems.some(item => item.state !== 'pending')) return false
    for (const item of snapshotItems) {
      const ok = await this.steerQueued(item, id)
      if (!ok) return false
    }
    return true
  }

  async create(
    profileId: string,
    cwd: string,
    initialPrompt: string,
    options?: AcpCreateOptions,
  ): Promise<string | undefined> {
    if (this.isAcpOwned(options?.sessionId)) return undefined
    const staged = this.snapshot.state?.staged
    const matching = staged?.profileId === profileId && staged.cwd === cwd ? staged : undefined
    if (this.snapshot.heroBusy || !this.checkModel(matching?.modelConfigConflict, this.snapshot.heroConfigBusy
      || (this.snapshot.heroStageBusy && !matching))) return undefined
    if (options?.stagedId && options.stagedId !== matching?.id) {
      this.update({ error: this.t?.('queueChanged') })
      return undefined
    }
    const cleanPrompt = initialPrompt.trim()
    const hasAttachments = options?.attachments !== undefined && options.attachments.length > 0
    if (cleanPrompt === '' && !hasAttachments) return undefined
    this.update({
      heroBusy: true,
      creatingSessionId: options?.sessionId,
      error: undefined,
    })
    try {
      const cleanTitle = options?.title?.trim()
      const id = await runAction({
        action: 'create',
        profileId,
        cwd,
        initialPrompt: cleanPrompt,
        ...options?.sessionId === undefined || options.sessionId === '' ? {} : { sessionId: options.sessionId },
        ...options?.workspaceId === undefined || options.workspaceId === '' ? {} : { workspaceId: options.workspaceId },
        ...cleanTitle === undefined || cleanTitle === '' ? {} : { title: cleanTitle },
        ...matching ? { stagedId: matching.id } : {},
        ...hasAttachments ? { attachments: options.attachments } : {},
        ...options?.preferredOptions === undefined || Object.keys(options.preferredOptions).length === 0
          ? {}
          : { preferredOptions: options.preferredOptions },
      }, new AbortController().signal)
      if (id !== undefined) {
        const nextMode: HeroExecutorMode = { kind: 'acp', profileId }
        writeStoredLastExecutor(nextMode)
        let nextBlankSessions = omitRecordKey(this.snapshot.blankSessions, id)
        if (options?.sessionId !== undefined && options.sessionId !== '') {
          nextBlankSessions = omitRecordKey(nextBlankSessions, options.sessionId)
          this.workspaceDefaults.deleteBlankWorkspace(options.sessionId)
        }
        this.workspaceDefaults.deleteBlankWorkspace(id)
        this.update({ localLastExecutor: nextMode, blankSessions: nextBlankSessions })
        options?.onAccepted?.(id)
        await this.refresh()
        void this.refreshNativeSessions?.().catch(() => {})
      }
      return id
    } catch (error) {
      this.handleFailure(error)
      return undefined
    } finally {
      this.update({ heroBusy: false, creatingSessionId: undefined })
    }
  }

  async release(
    id: string,
    confirmedDeleteId: string | null,
    force = false,
    options?: { readonly onError?: (message: string) => void; readonly confirmedQueue?: string | undefined },
  ): Promise<boolean> {
    if (!id || !this.canMutate(id)) return false
    return this.withBusyId('busyIds', id, async () => {
      const ok = await this.act({
        action: 'release', id, confirmedDeleteId, ...force ? { force: true } : {},
        ...force && options?.confirmedQueue ? { confirmedQueue: options.confirmedQueue } : {},
      }, options)
      if (ok && !this.disposed) {
        const nextPendingEnqueues = omitRecordKey(this.snapshot.pendingEnqueues, id)
        if (nextPendingEnqueues !== this.snapshot.pendingEnqueues) {
          this.update({ pendingEnqueues: nextPendingEnqueues })
        }
        await this.refresh()
        void this.refreshNativeSessions?.().catch(() => {})
      }
      return ok
    })
  }

  async cancel(id = this.snapshot.activeId, force = false): Promise<void> {
    if (!id || !this.canMutate(id)) return
    await this.withBusyId('cancellingIds', id, () => (
      this.act({ action: 'cancel', id, ...force ? { force: true } : {} })
    ), !force)
  }

  async stopProcess(id: string): Promise<boolean> {
    const child = this.snapshot.state?.processes?.find(process => process.id === id)
    if (!child || child.status === 'stopping' || this.snapshot.busyIds.includes(id)) return false
    if (child.conversationId && !this.canMutate(child.conversationId)) return false
    return this.withBusyId('busyIds', id, () => this.act({ action: 'stop_process', id }))
  }

  async disconnect(id = this.snapshot.activeId): Promise<void> {
    if (!id || !this.canMutate(id)) return
    await this.withBusyId('busyIds', id, () => this.act({ action: 'disconnect', id }))
  }

  async restart(id = this.snapshot.activeId): Promise<void> {
    if (!id || !this.canMutate(id)) return
    const source = currentConversation(this.snapshot, id)
    if (!source || source.released || !canWakeConversation(this.snapshot, source)) return
    await this.withBusyId('busyIds', id, () => this.act({ action: 'restart', id }))
  }

  async rename(title: string, id = this.snapshot.activeId): Promise<boolean> {
    if (!id || !this.canMutate(id) || title.trim() === '') return false
    return this.act({ action: 'rename', id, title: title.trim() })
  }

  async setConfig(optionId: string, value: AcpConfigValue, id = this.snapshot.activeId): Promise<void> {
    if (!id || !this.canPrompt(id)) return
    await this.configure({ action: 'config', id, optionId, value }).catch(error => this.handleFailure(error))
  }

  setModelPresets(modelPresets: ModelPresetsService | undefined): void {
    this.update({ modelPresets })
  }

  setActivityHub(activityHub: boolean): void {
    this.update({ activityHub })
  }

  isPending(id: string, requestId: string): boolean {
    if (!this.canMutate(id)) return false
    const summary = this.snapshot.state?.conversations.find(item => item.id === id)
    return !summary?.cancelling && !!summary?.pendingPermissions?.some(p => p.requestId === requestId)
  }

  isQuestionPending(id: string, requestId: string): boolean {
    if (!this.canMutate(id)) return false
    const summary = this.snapshot.state?.conversations.find(item => item.id === id)
    return !summary?.cancelling && !!summary?.pendingQuestions?.some(q => q.requestId === requestId)
  }

  async answerPermission(id: string, request: AcpPendingPermission, optionId: string | undefined, panel = false): Promise<boolean> {
    const { requestId } = request
    const { answeringPermissions } = this.snapshot
    const current = () => {
      const detail = detailOf(this.snapshot, id)
      return this.canMutate(id) && (panel
        ? this.snapshot.activityHub && this.isPending(id, requestId)
        : detail !== undefined && detail.pendingPermissionRequests.some(item => item.requestId === requestId))
    }
    if (answeringPermissions.includes(requestId) || !current()) return false
    if (optionId !== undefined && !request.options.some(option => option.optionId === optionId)) return false
    this.update({ answeringPermissions: [...answeringPermissions, requestId] })
    let accepted = false
    try {
      if (!current()) return false
      await runAction({ action: 'permission', id, requestId, optionId }, new AbortController().signal)
      accepted = true
      if (!this.syncEngine.hasLiveStream) await this.refresh()
      return true
    } catch (error) {
      this.handleFailure(error)
      if (panel) throw error
      return false
    } finally {
      if (!accepted || !panel || !this.isPending(id, requestId)) {
        this.update({ answeringPermissions: this.snapshot.answeringPermissions.filter(item => item !== requestId) })
      }
    }
  }

  async answerQuestion(
    id: string,
    entry: Pick<AcpPendingQuestionSummary, 'requestId'>,
    outcome: 'accept' | 'decline',
    answers?: readonly AcpQuestionAnswerItem[],
    rethrow = false,
  ): Promise<boolean> {
    const { requestId } = entry
    const { answeringQuestions } = this.snapshot
    const isCurrent = () => {
      const detail = detailOf(this.snapshot, id)
      return this.canMutate(id) && (
        this.isQuestionPending(id, requestId)
        || (detail !== undefined
          && !detail.cancelling
          && detail.pendingQuestionRequests.some(item => item.requestId === requestId))
      )
    }
    if (answeringQuestions.includes(requestId) || !isCurrent()) return false
    this.update({ answeringQuestions: [...answeringQuestions, requestId] })
    let accepted = false
    try {
      if (!isCurrent()) return false
      await runAction({
        action: 'question',
        id,
        requestId,
        outcome,
        ...outcome === 'accept' && answers !== undefined ? { answers } : {},
      }, new AbortController().signal)
      accepted = true
      if (!this.syncEngine.hasLiveStream) await this.refresh()
      return true
    } catch (error) {
      this.handleFailure(error)
      if (rethrow) throw error
      return false
    } finally {
      if (!accepted || !rethrow || !this.isQuestionPending(id, requestId)) {
        this.update({ answeringQuestions: this.snapshot.answeringQuestions.filter(item => item !== requestId) })
      }
    }
  }

  clearError(): void {
    if (this.snapshot.error !== undefined) this.update({ error: undefined })
  }

  private canMutate(id: string): boolean {
    const summary = this.snapshot.state?.conversations.find(item => item.id === id)
    return !this.disposed && !this.snapshot.unavailable && summary !== undefined && !summary.released
  }

  private canPrompt(id: string): boolean {
    const source = currentConversation(this.snapshot, id)
    return !!source && !source.released && this.canMutate(id) && readOnlyHint(this.snapshot, source) === undefined
  }

  private checkModel(reason: string | undefined, pending: boolean): boolean {
    if (!reason && !pending) return true
    this.update({ error: reason ? this.t?.('modelConfigConflict', { reason }) ?? reason : this.t?.('modelConfigPending') })
    return false
  }

  private canSend(id: string): boolean {
    return this.canPrompt(id) && this.checkModel(currentConversation(this.snapshot, id)?.modelConfigConflict,
      this.snapshot.busyIds.includes(id))
  }

  private handleFailure(error: unknown, onError?: (message: string) => void): void {
    const code = error instanceof AcpApiError ? error.code : undefined
    const key = code === 'handoff-storage' ? 'handoffStorageHint'
      : code === 'queue-storage' ? 'queueStorageHint'
        : code === 'queue-changed' ? 'queueChanged' : undefined
    const message = code === 'model-conflict' && this.t ? this.t('modelConfigConflict', { reason: messageOf(error) })
      : key && this.t ? this.t(key) : messageOf(error)
    if (onError !== undefined) onError(message)
    else this.update({ error: message })
    if (code === 'released' || key || (code === 'model-conflict' && !this.syncEngine.hasLiveStream)) void this.refresh()
  }

  private async act(
    request: Extract<AcpActionRequest, { id: string }>,
    options?: { readonly onError?: (message: string) => void },
  ): Promise<boolean> {
    if (options?.onError === undefined) this.update({ error: undefined })
    try {
      await runAction(request, new AbortController().signal)
      if (!this.syncEngine.hasLiveStream) await this.refresh()
      return true
    } catch (error) {
      this.handleFailure(error, options?.onError)
      return false
    }
  }

  private async withBusyId<T>(
    field: 'busyIds' | 'sendingIds' | 'steeringIds' | 'cancellingIds',
    id: string,
    task: () => Promise<T>,
    track = true,
  ): Promise<T> {
    if (track) this.addId(field, id)
    try {
      return await task()
    } finally {
      this.removeId(field, id)
    }
  }

  private addId(field: 'busyIds' | 'sendingIds' | 'steeringIds' | 'cancellingIds', id: string): void {
    const current = this.snapshot[field]
    if (current.includes(id)) return
    this.update({ [field]: [...current, id] } as Partial<SessionStoreSnapshot>)
  }

  private removeId(field: 'busyIds' | 'sendingIds' | 'steeringIds' | 'cancellingIds', id: string): void {
    const current = this.snapshot[field]
    if (!current.includes(id)) return
    this.update({ [field]: current.filter(item => item !== id) } as Partial<SessionStoreSnapshot>)
  }

  private removePendingEnqueue(id: string, requestId: string): void {
    const current = this.snapshot.pendingEnqueues[id]
    if (!current?.some(item => item.requestId === requestId)) return
    const next = current.filter(item => item.requestId !== requestId)
    this.update({
      pendingEnqueues: next.length === 0
        ? omitRecordKey(this.snapshot.pendingEnqueues, id)
        : { ...this.snapshot.pendingEnqueues, [id]: next },
    })
  }

  private syncActiveSessionSnapshot(): void {
    const next = computeActiveSessionSnapshot(
      this.snapshot,
      this.hero.getMainSessionContext(),
      this.disposed,
      id => this.syncEngine.isWatched(id),
    )
    if (sameActiveSessionSnapshot(this.activeSessionSnapshot, next)) return
    this.activeSessionSnapshot = next
    for (const listener of [...this.activeSessionListeners]) {
      try {
        listener()
      } catch {
        // Keep companion active-session observers isolated.
      }
    }
  }

  private update(patch: Partial<SessionStoreSnapshot>): void {
    if (this.disposed) return
    const bumpErrorSeq = patch.error !== undefined && patch.error !== ''
    const nextState = 'state' in patch ? patch.state : this.snapshot.state
    const candidateFocus = 'stagedFocus' in patch ? patch.stagedFocus : this.snapshot.stagedFocus
    const stagedFocus = 'state' in patch
      && candidateFocus !== undefined
      && (
        nextState?.staged === undefined
        || nextState.staged.profileId !== candidateFocus.profileId
        || nextState.staged.cwd !== candidateFocus.cwd
      )
      ? undefined
      : candidateFocus
    const merged: SessionStoreSnapshot = {
      ...this.snapshot,
      ...patch,
      stagedFocus,
      ...bumpErrorSeq ? { errorSeq: this.snapshot.errorSeq + 1 } : {},
    }
    const mainCtx = this.hero.getMainSessionContext()
    const mainEntry = merged.blankSessions[heroKeyOf(mainCtx.sessionId)]
    const derivedHeroMode = resolveHeroModeForBlank(merged, mainCtx.sessionId, mainCtx.workspaceId)
    const derivedProfileId = derivedHeroMode.kind === 'acp' ? derivedHeroMode.profileId : mainEntry?.acpProfileId
    const derivedSelectionSeq = mainEntry?.selectionSeq ?? 0
    this.snapshot = {
      ...merged,
      heroMode: derivedHeroMode,
      heroProfileId: derivedProfileId,
      heroSelectionSeq: derivedSelectionSeq,
    }
    this.syncActiveSessionSnapshot()
    for (const listener of this.listeners) listener()
  }
}
