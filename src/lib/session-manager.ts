/**
 * Host-side owner of every interactive ACP conversation in `dsh-acp-agents`.
 *
 * Manages persistent transcripts in the `acp_session` storage domain, owns one
 * long-lived `AcpSessionProcess` per active conversation, folds ACP updates
 * (including diffs, terminal commands/outputs, locations, plans, usage, and
 * config options), enforces bounded transcript text, supports `session/load`
 * context resume on restart, and notifies SSE subscribers on every state or
 * transcript change.
 *
 * @module @miorin/dsh-acp-agents/session-manager
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Domain, DomainFacility, KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-working-directory'
import { AcpError, isRecord, parseConfigOptions, readUsage, textOf, truncateSafe } from './acp-core.js'
import {
  AcpResumeUnsupportedError,
  AcpSessionProcess,
  extractToolFields,
  type AcpPermissionRequest,
} from './acp-session.js'
import type { AcpAgentsConfig, ProfileConfig, SessionPermissionPolicy } from './config.js'
import { resolveTimeoutMs } from './deadline.js'
import type { AcpRuntimeSettingsStore } from './runtime-settings.js'
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  type AcpConfigOption,
  type AcpConfigValue,
  type AcpConversationSummary,
  type AcpConversationView,
  type AcpErrorEntry,
  type AcpStagedSessionView,
  type AcpStateView,
} from './session-protocol.js'
import { conversationDomain, type ActionRequest, type ConversationRecord } from './session-schema.js'

const TITLE_LIMIT = 80
const TEXT_LIMIT = 400_000

type PermissionEntry = Extract<ConversationRecord['entries'][number], { kind: 'permission' }>

interface RuntimeStart {
  readonly controller: AbortController
  readonly ready: Promise<AcpSessionProcess>
}

interface StagedSink {
  record: ConversationRecord | undefined
}

interface StagedRuntime {
  readonly id: string
  readonly profileId: string
  readonly profileLabel: string
  readonly cwd: string
  status: 'starting' | 'ready'
  configOptions: ConversationRecord['configOptions']
  readonly controller: AbortController
  readonly sink: StagedSink
  ready: Promise<AcpSessionProcess>
  process: AcpSessionProcess | undefined
  idleTimer: ReturnType<typeof setTimeout> | undefined
  cancelled: boolean
  promoted: boolean
}

export type SessionChange =
  | { readonly kind: 'state'; readonly immediate: boolean }
  | { readonly kind: 'conversation'; readonly id: string; readonly immediate: boolean }
  | { readonly kind: 'entries'; readonly id: string; readonly entryIds: readonly string[]; readonly immediate: boolean }
  | { readonly kind: 'deleted'; readonly id: string; readonly immediate: boolean }

function newId(): string {
  return randomUUID()
}

function findLastEntry<T>(entries: readonly T[], predicate: (entry: T) => boolean): T | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!
    if (predicate(entry)) return entry
  }
  return undefined
}

function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT - 1)}…` : line
}

function appendBoundedText(entry: { text: string }, chunk: string): void {
  if (chunk === '' || entry.text.length >= TEXT_LIMIT) return
  const remaining = TEXT_LIMIT - entry.text.length
  if (chunk.length <= remaining) {
    entry.text += chunk
    return
  }
  let cut = remaining
  if (cut > 0 && /[\uD800-\uDBFF]/u.test(chunk[cut - 1] ?? '')) cut -= 1
  entry.text += `${chunk.slice(0, cut)}\n…`
}

function toolStatus(value: unknown): 'pending' | 'in_progress' | 'completed' | 'failed' | undefined {
  if (value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'failed') return value
  return undefined
}

function cloneConfigOptions(options: readonly AcpConfigOption[]): ConversationRecord['configOptions'] {
  return options.map(option => ({
    id: option.id,
    name: option.name,
    ...option.description === undefined ? {} : { description: option.description },
    ...option.category === undefined ? {} : { category: option.category },
    type: option.type,
    currentValue: option.currentValue,
    ...option.options === undefined ? {} : { options: option.options.map(choice => ({ ...choice })) },
    ...option.groups === undefined ? {} : {
      groups: option.groups.map(group => ({
        ...group.group === undefined ? {} : { group: group.group },
        name: group.name,
        options: group.options.map(choice => ({ ...choice })),
      })),
    },
  }))
}

function readWorkingDirectory(ctx: Context): string | undefined {
  return ((ctx as { get?: (name: string) => unknown }).get?.('workingDirectory') as { readonly defaultDirectory?: string } | undefined)?.defaultDirectory
}

/** Owns persistent transcripts and the live ACP processes behind them. */
export class AcpSessionManager {
  private readonly records = new Map<string, ConversationRecord>()
  private readonly runtimes = new Map<string, AcpSessionProcess>()
  private readonly starts = new Map<string, RuntimeStart>()
  private readonly stops = new Map<string, Promise<void>>()
  private readonly waking = new Set<string>()
  private readonly cancelling = new Set<string>()
  private readonly startCancelled = new Set<string>()
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly writes = new Map<string, Promise<void>>()
  private readonly subscribers = new Set<(change: SessionChange) => void>()
  private readonly profiles: ReadonlyMap<string, ProfileConfig>
  private staged: StagedRuntime | undefined
  private domain: Domain<typeof conversationDomain> | undefined
  private table: KvTable<string, ConversationRecord> | undefined
  private storageFork: { dispose(): Promise<void> } | undefined
  private settingsUnsub: (() => void) | undefined
  private catalogRevision = 0
  private disposal: Promise<void> | undefined

  constructor(
    private readonly ctx: Context,
    private readonly config: AcpAgentsConfig,
    private readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle,
    private readonly runtimeSettings?: AcpRuntimeSettingsStore,
  ) {
    this.profiles = new Map(config.profiles.map(profile => [profile.id, profile]))
    if (runtimeSettings !== undefined) {
      this.settingsUnsub = runtimeSettings.subscribe(() => {
        this.onRuntimeSettingsChanged()
      })
    }
  }

  /** The directory new conversations start in. */
  get defaultDirectory(): string {
    return this.config.defaultCwd ?? readWorkingDirectory(this.ctx) ?? process.cwd()
  }

  /** Subscribe to state/transcript mutations for SSE push. */
  subscribe(listener: (change: SessionChange) => void): () => void {
    this.subscribers.add(listener)
    return () => {
      this.subscribers.delete(listener)
    }
  }

  /** Load persisted conversations and mark interrupted turns as errors. */
  async open(): Promise<void> {
    const facility = (this.ctx as { get?: (name: string) => unknown }).get?.('storageDomain') as DomainFacility | undefined
    if (facility !== undefined) {
      await this.attachStorage(facility)
      return
    }
    ;(this.ctx.logger as { debug?: (message: string) => void }).debug?.(
      'acp-agents: storageDomain is unavailable; interactive transcripts live in memory until it attaches',
    )
    if (typeof this.ctx.inject === 'function') {
      this.storageFork = this.ctx.inject(['storageDomain'], scope => {
        scope.effect(() => {
          void this.attachStorage(scope.storageDomain)
          return async () => {
            await Promise.allSettled([...this.writes.values()])
            const current = this.domain
            this.domain = undefined
            this.table = undefined
            await current?.close().catch(() => {})
          }
        }, 'acp-agents: interactive transcript storage')
      })
    }
  }

  private async attachStorage(facility: DomainFacility): Promise<void> {
    if (this.disposal !== undefined || this.domain !== undefined) return
    try {
      const domain = await facility.open(conversationDomain)
      if (this.disposal !== undefined || this.domain !== undefined) {
        await domain.close()
        return
      }
      this.domain = domain
      this.table = domain.table('conversations')
      const interrupted: string[] = []
      const preExisting = [...this.records.keys()]
      let loadedAny = false
      for (const [id, record] of this.table.entries()) {
        if (this.records.has(id)) continue
        loadedAny = true
        if (record.status === 'running' || record.status === 'starting') {
          const lastUser = findLastEntry(record.entries, entry => entry.kind === 'user')
          const unfinishedTurn = record.status === 'running'
            || (lastUser?.kind === 'user' && lastUser.endedAt === undefined)
          this.cancelPendingPermissions(record)
          this.finishStreaming(record)
          if (unfinishedTurn) {
            record.status = 'error'
            record.lastError = 'DSH closed while this turn was running'
            record.entries = [...record.entries, this.errorEntry(record.lastError, 'interrupted')]
            this.finishTurn(record)
          } else {
            record.status = 'idle'
          }
          record.revision += 1
          interrupted.push(id)
        }
        this.records.set(id, record)
        this.catalogRevision = Math.max(this.catalogRevision, record.revision)
      }
      if (loadedAny || interrupted.length > 0) {
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
      }
      const toPersist = new Set([...interrupted, ...preExisting])
      if (toPersist.size > 0) {
        await Promise.all([...toPersist].map(id => this.persist(id)))
      }
    } catch (error) {
      this.ctx.logger.warn(`acp-agents: could not open interactive transcript storage: ${error instanceof Error ? error.message : String(error)}`)
      this.domain = undefined
      this.table = undefined
    }
  }

  /** Summaries and static facts for the UI. */
  state(): AcpStateView {
    const conversations: AcpConversationSummary[] = [...this.records.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map(record => this.summaryOf(record))
    const staged = this.stagedView()
    return {
      revision: this.catalogRevision,
      defaultCwd: this.defaultDirectory,
      collapsedNewButton: this.runtimeSettings ? this.runtimeSettings.collapsedNewButtonEnabled() : true,
      profiles: this.config.profiles.map(profile => ({ id: profile.id, label: profile.label })),
      conversations,
      ...staged === undefined ? {} : { staged },
    }
  }

  private stagedView(): AcpStagedSessionView | undefined {
    const staged = this.staged
    if (staged === undefined) return undefined
    return {
      id: staged.id,
      profileId: staged.profileId,
      profileLabel: staged.profileLabel,
      cwd: staged.cwd,
      status: staged.status,
      configOptions: staged.configOptions,
    }
  }

  /** One conversation with its transcript, or undefined. */
  conversation(id: string): AcpConversationView | undefined {
    const record = this.records.get(id)
    if (record === undefined) return undefined
    return {
      ...this.summaryOf(record),
      createdAt: record.createdAt,
      ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
      ...record.stopReason === undefined ? {} : { stopReason: record.stopReason },
      ...record.lastError === undefined ? {} : { lastError: record.lastError },
      entries: record.entries,
      configOptions: record.configOptions,
      ...record.usage === undefined ? {} : { usage: record.usage },
    }
  }

  /** Execute one validated panel action. */
  async act(request: ActionRequest): Promise<string | undefined> {
    this.assertOpen()
    switch (request.action) {
      case 'create': return this.create(request.profileId, request.cwd, request.title, request.initialPrompt, request.stagedId)
      case 'stage': return this.stage(request.profileId, request.cwd)
      case 'unstage': await this.unstage(request.id); return undefined
      case 'stage_config': await this.setStagedConfig(request.id, request.optionId, request.value); return undefined
      case 'prompt': await this.prompt(request.id, request.text); return undefined
      case 'cancel': this.cancel(request.id, request.force === true); return undefined
      case 'config': await this.setConfig(request.id, request.optionId, request.value); return undefined
      case 'permission': await this.answerPermission(request.id, request.requestId, request.optionId); return undefined
      case 'disconnect': await this.disconnect(request.id); return undefined
      case 'restart': await this.restart(request.id, request.fresh === true); return undefined
      case 'rename': await this.rename(request.id, request.title); return undefined
      case 'delete': await this.delete(request.id); return undefined
    }
  }

  /** Stop every starting or live child and flush pending transcript writes. */
  dispose(): Promise<void> {
    this.disposal ??= Promise.resolve().then(async () => {
      this.settingsUnsub?.()
      this.settingsUnsub = undefined
      for (const timer of this.idleTimers.values()) clearTimeout(timer)
      this.idleTimers.clear()
      const staged = this.staged
      const owned = new Set([...this.starts.keys(), ...this.runtimes.keys(), ...this.stops.keys()])
      await Promise.allSettled([
        ...staged === undefined ? [] : [this.disposeStaged(staged)],
        ...[...owned].map(id => this.stopRuntime(id)),
      ])
      await Promise.allSettled([...this.writes.values()])
      await this.storageFork?.dispose().catch(() => {})
      this.storageFork = undefined
      const current = this.domain
      this.domain = undefined
      this.table = undefined
      await current?.close().catch(() => {})
    })
    return this.disposal
  }

  private summaryOf(record: ConversationRecord): AcpConversationSummary {
    const runtime = this.runtimes.get(record.id)
    const canLoadSession = runtime?.canLoadSession ?? record.canLoadSession
    return {
      id: record.id,
      title: record.title,
      profileId: record.profileId,
      profileLabel: record.profileLabel,
      cwd: record.cwd,
      status: record.status,
      live: runtime !== undefined,
      hasSession: record.acpSessionId !== undefined,
      ...canLoadSession === undefined ? {} : { canLoadSession },
      pendingPermission: record.entries.some(entry => entry.kind === 'permission' && entry.status === 'pending'),
      cancelling: this.cancelling.has(record.id),
      updatedAt: record.updatedAt,
      revision: record.revision,
    }
  }

  private clearIdleTimer(id: string): void {
    const timer = this.idleTimers.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.idleTimers.delete(id)
    }
  }

  private idleTimeoutMs(): number {
    return this.runtimeSettings
      ? this.runtimeSettings.sessionIdleTimeoutMs()
      : (this.config.sessionIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)
  }

  private sessionPermissionOf(profile: ProfileConfig): SessionPermissionPolicy {
    return this.runtimeSettings
      ? this.runtimeSettings.sessionPermissionOf(profile)
      : (profile.sessionPermission ?? 'ask')
  }

  private onRuntimeSettingsChanged(): void {
    if (this.disposal !== undefined || this.runtimeSettings === undefined) return
    if (!this.runtimeSettings.sessionsEnabled()) {
      if (this.staged !== undefined) {
        void this.disposeStaged(this.staged)
      }
      for (const [id, record] of this.records) {
        if (
          this.runtimes.has(id)
          && record.status === 'idle'
          && !this.starts.has(id)
          && !this.waking.has(id)
          && !record.entries.some(entry => entry.kind === 'permission' && entry.status === 'pending')
        ) {
          this.clearIdleTimer(id)
          void this.hibernateRuntime(id, record)
        }
      }
    }
    for (const record of this.records.values()) {
      if (this.runtimes.has(record.id)) this.scheduleIdleTimer(record)
    }
    if (this.staged !== undefined) this.scheduleStagedIdleTimer(this.staged)
    this.catalogRevision += 1
    this.emit({ kind: 'state', immediate: true })
  }

  private scheduleIdleTimer(record: ConversationRecord): void {
    this.clearIdleTimer(record.id)
    const timeoutMs = this.idleTimeoutMs()
    if (
      this.disposal !== undefined
      || timeoutMs <= 0
      || record.status !== 'idle'
      || record.canLoadSession !== true
      || !this.runtimes.has(record.id)
      || record.entries.some(entry => entry.kind === 'permission' && entry.status === 'pending')
    ) {
      return
    }
    const id = record.id
    const timer = setTimeout(() => {
      this.idleTimers.delete(id)
      const current = this.records.get(id)
      if (
        this.disposal !== undefined
        || current !== record
        || current.status !== 'idle'
        || current.canLoadSession !== true
        || !this.runtimes.has(id)
        || this.starts.has(id)
        || this.waking.has(id)
        || current.entries.some(entry => entry.kind === 'permission' && entry.status === 'pending')
      ) {
        return
      }
      void this.hibernateRuntime(id, current)
    }, timeoutMs)
    timer.unref?.()
    this.idleTimers.set(id, timer)
  }

  private async hibernateRuntime(id: string, record: ConversationRecord): Promise<void> {
    await this.stopRuntime(id)
    if (this.disposal === undefined && this.records.get(id) === record && !this.runtimes.has(id)) {
      this.bump(record, { touchTime: false, immediate: true, catalog: true })
    }
  }

  private emit(change: SessionChange): void {
    for (const listener of this.subscribers) {
      try {
        listener(change)
      } catch {
        // An observer error must not interrupt state mutations.
      }
    }
  }

  private assertOpen(): void {
    if (this.disposal !== undefined) throw new AcpError('session', 'the ACP session manager is closed')
  }

  private assertStarting(record: ConversationRecord): void {
    this.assertOpen()
    if (this.records.get(record.id) !== record || record.status !== 'starting') {
      throw new AcpError('session', 'ACP session startup was cancelled')
    }
  }

  private profileOf(id: string): ProfileConfig {
    const profile = this.profiles.get(id)
    if (profile === undefined) throw new AcpError('configuration', `unknown ACP profile "${id}"`)
    return profile
  }

  private recordOf(id: string): ConversationRecord {
    const record = this.records.get(id)
    if (record === undefined) throw new AcpError('session', 'conversation not found')
    return record
  }

  private clearStagedIdleTimer(target: StagedRuntime): void {
    if (target.idleTimer !== undefined) {
      clearTimeout(target.idleTimer)
      target.idleTimer = undefined
    }
  }

  private scheduleStagedIdleTimer(target: StagedRuntime): void {
    this.clearStagedIdleTimer(target)
    const timeoutMs = this.idleTimeoutMs()
    if (
      this.disposal !== undefined
      || timeoutMs <= 0
      || this.staged !== target
      || target.status !== 'ready'
      || target.promoted
      || target.cancelled
    ) {
      return
    }
    const timer = setTimeout(() => {
      target.idleTimer = undefined
      if (this.disposal !== undefined || this.staged !== target || target.promoted || target.cancelled) return
      void this.disposeStaged(target)
    }, timeoutMs)
    timer.unref?.()
    target.idleTimer = timer
  }

  private async disposeStaged(target: StagedRuntime): Promise<void> {
    this.clearStagedIdleTimer(target)
    target.cancelled = true
    if (this.staged === target) {
      this.staged = undefined
      this.catalogRevision += 1
      this.emit({ kind: 'state', immediate: true })
    }
    const process = target.process
    target.process = undefined
    target.controller.abort(new AcpError('session', 'ACP client loading was cancelled'))
    const [settled] = await Promise.allSettled([target.ready, this.disposeProcess(process)])
    if (settled.status === 'fulfilled' && settled.value !== process && !target.promoted) {
      await this.disposeProcess(settled.value)
    }
  }

  private async stage(profileId: string, cwd: string): Promise<string> {
    const profile = this.profileOf(profileId)
    if (!isAbsolute(cwd)) throw new AcpError('configuration', 'the working directory must be absolute')
    while (this.staged !== undefined) {
      await this.disposeStaged(this.staged)
    }
    this.assertOpen()

    const controller = new AbortController()
    const { signal } = controller
    const sink: StagedSink = { record: undefined }
    const staged: StagedRuntime = {
      id: newId(),
      profileId: profile.id,
      profileLabel: profile.label,
      cwd,
      status: 'starting',
      configOptions: [],
      controller,
      sink,
      ready: undefined as unknown as Promise<AcpSessionProcess>,
      process: undefined,
      idleTimer: undefined,
      cancelled: false,
      promoted: false,
    }

    const ready = Promise.resolve().then(async () => {
      let process: AcpSessionProcess | undefined
      let startupFailure: AcpError | undefined
      const abort = (): void => { void process?.dispose().catch(() => {}) }
      try {
        process = await AcpSessionProcess.start({
          command: profile.command,
          args: profile.args,
          env: profile.env,
          cwd,
          disposeEofGraceMs: this.config.disposeEofGraceMs,
          disposeGraceMs: this.config.disposeGraceMs,
          spawn: this.spawn,
          ...profile.model === undefined ? {} : { model: profile.model },
          ...profile.effort === undefined ? {} : { effort: profile.effort },
          ...profile.modelConfigId === undefined ? {} : { modelConfigId: profile.modelConfigId },
          ...profile.effortConfigId === undefined ? {} : { effortConfigId: profile.effortConfigId },
          sessionOptions: profile.sessionOptions,
          onDiagnostic: (message) => {
            this.ctx.logger.warn(`acp-agents[${profile.id}]: ${message}`)
          },
        }, {
          onUpdate: update => {
            const record = sink.record
            if (record !== undefined) {
              if (process !== undefined && this.runtimes.get(record.id) === process) {
                this.applyUpdate(record, update)
              }
              return
            }
            if (this.staged !== staged || process === undefined || staged.process !== process) return
            const kind = update.sessionUpdate
            if (kind === 'config_option_update' || kind === 'current_mode_update') {
              staged.configOptions = cloneConfigOptions(process.configOptions)
              this.catalogRevision += 1
              this.emit({ kind: 'state', immediate: true })
            }
          },
          onPermission: request => {
            const record = sink.record
            if (record === undefined) return false
            if (process === undefined || this.runtimes.get(record.id) !== process || !process.isRunning) return false
            this.addPermission(record, process, request, this.sessionPermissionOf(profile))
            return true
          },
          onExit: error => {
            startupFailure = error
            const record = sink.record
            if (record !== undefined) {
              if (process !== undefined) this.handleExit(record, process, error)
              return
            }
            if (this.staged === staged) {
              this.clearStagedIdleTimer(staged)
              this.staged = undefined
              staged.process = undefined
              this.catalogRevision += 1
              this.emit({ kind: 'state', immediate: true })
              this.ctx.logger.warn(`acp-agents[${profile.id}]: pre-loaded ACP client exited: ${error.message}`)
              void this.disposeProcess(process)
            }
          },
        }, signal)
        signal.addEventListener('abort', abort, { once: true })
        signal.throwIfAborted()
        if (startupFailure !== undefined) throw startupFailure
        if (staged.promoted) {
          return process
        }
        if (this.disposal !== undefined || this.staged !== staged || staged.cancelled) {
          throw new AcpError('session', 'ACP client loading was cancelled')
        }
        staged.process = process
        staged.status = 'ready'
        staged.configOptions = cloneConfigOptions(process.configOptions)
        this.scheduleStagedIdleTimer(staged)
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
        return process
      } catch (error) {
        await this.disposeProcess(process)
        if (!staged.promoted && this.staged === staged) {
          this.clearStagedIdleTimer(staged)
          this.staged = undefined
          staged.process = undefined
          this.catalogRevision += 1
          this.emit({ kind: 'state', immediate: true })
        }
        throw error
      } finally {
        signal.removeEventListener('abort', abort)
      }
    })
    staged.ready = ready
    void ready.catch(() => {})

    this.staged = staged
    this.catalogRevision += 1
    this.emit({ kind: 'state', immediate: true })

    try {
      await ready
      return staged.id
    } catch (error) {
      if (staged.cancelled || staged.promoted) return staged.id
      throw error
    }
  }

  private async unstage(id?: string): Promise<void> {
    const current = this.staged
    if (current === undefined) return
    if (id !== undefined && current.id !== id) return
    await this.disposeStaged(current)
  }

  private async setStagedConfig(id: string, optionId: string, value: AcpConfigValue): Promise<void> {
    const staged = this.staged
    if (
      staged === undefined
      || staged.id !== id
      || staged.status !== 'ready'
      || staged.process === undefined
      || staged.process.isClosed
    ) {
      throw new AcpError('session', 'the pre-loaded ACP client is not ready')
    }
    const process = staged.process
    const option = process.configOptions.find(candidate => candidate.id === optionId)
    if (option === undefined) {
      throw new AcpError('configuration', `unknown configuration option "${optionId}"`)
    }
    this.clearStagedIdleTimer(staged)
    try {
      await process.setConfigOption(optionId, value)
      if (this.staged !== staged || staged.process !== process) {
        if (staged.promoted && staged.sink.record !== undefined && this.runtimes.get(staged.sink.record.id) === process) {
          staged.sink.record.configOptions = cloneConfigOptions(process.configOptions)
          this.bump(staged.sink.record, { touchTime: false, immediate: true, catalog: false })
          void this.persist(staged.sink.record.id)
          return
        }
        throw new AcpError('session', 'the pre-loaded ACP client disconnected while applying configuration')
      }
      staged.configOptions = cloneConfigOptions(process.configOptions)
      this.scheduleStagedIdleTimer(staged)
      this.catalogRevision += 1
      this.emit({ kind: 'state', immediate: true })
    } catch (error) {
      if (this.staged === staged && staged.process === process) {
        this.scheduleStagedIdleTimer(staged)
      }
      throw error
    }
  }

  private async create(
    profileId: string,
    cwd: string,
    title: string | undefined,
    initialPrompt: string,
    stagedId?: string,
  ): Promise<string> {
    const profile = this.profileOf(profileId)
    if (!isAbsolute(cwd)) throw new AcpError('configuration', 'the working directory must be absolute')
    const firstPrompt = initialPrompt.trim()
    if (firstPrompt === '') throw new AcpError('prompt', 'the prompt is empty')

    let claimedStaged: StagedRuntime | undefined
    if (stagedId !== undefined) {
      const candidate = this.staged
      if (
        candidate === undefined
        || candidate.id !== stagedId
        || candidate.profileId !== profile.id
        || candidate.cwd !== cwd
        || candidate.cancelled
        || (candidate.status === 'ready' && (candidate.process === undefined || candidate.process.isClosed))
      ) {
        throw new AcpError(
          'session',
          'the pre-loaded ACP client is no longer available; load it again or send to start a new session',
        )
      }
      claimedStaged = candidate
    }

    const now = Date.now()
    const trimmedTitle = title?.trim().slice(0, TITLE_LIMIT) ?? ''
    const initialTitle = trimmedTitle !== '' ? trimmedTitle : firstLine(firstPrompt)
    const record: ConversationRecord = {
      id: newId(),
      profileId: profile.id,
      profileLabel: profile.label,
      title: initialTitle,
      cwd,
      createdAt: now,
      updatedAt: now,
      revision: 1,
      status: 'starting',
      entries: [{ id: newId(), at: now, kind: 'user', text: firstPrompt }],
      configOptions: [],
      ...trimmedTitle === '' ? {} : { titlePinned: true },
    }

    if (claimedStaged !== undefined) {
      this.clearStagedIdleTimer(claimedStaged)
      claimedStaged.promoted = true
      this.staged = undefined
      claimedStaged.sink.record = record
      this.records.set(record.id, record)
      if (claimedStaged.status === 'ready' && claimedStaged.process !== undefined) {
        const process = claimedStaged.process
        claimedStaged.process = undefined
        this.runtimes.set(record.id, process)
        record.acpSessionId = process.sessionId
        record.canLoadSession = process.canLoadSession
        if (process.configOptions.length > 0) {
          record.configOptions = cloneConfigOptions(process.configOptions)
        }
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
        void this.persist(record.id)
        void this.launchPromotedReady(record, process, firstPrompt)
      } else {
        this.starts.set(record.id, { controller: claimedStaged.controller, ready: claimedStaged.ready })
        this.catalogRevision += 1
        this.emit({ kind: 'state', immediate: true })
        void this.persist(record.id)
        void this.launchPromotedStarting(record, claimedStaged.ready, firstPrompt)
      }
      return record.id
    }

    this.records.set(record.id, record)
    this.catalogRevision += 1
    this.emit({ kind: 'state', immediate: true })
    void this.persist(record.id)
    void this.launchInitialRuntime(record, profile, firstPrompt)
    return record.id
  }

  private async launchPromotedReady(
    record: ConversationRecord,
    process: AcpSessionProcess,
    firstPrompt: string,
  ): Promise<void> {
    const id = record.id
    try {
      if (this.disposal !== undefined || this.records.get(id) !== record || this.runtimes.get(id) !== process) {
        return
      }
      await this.beginPromptTurn(record, process, firstPrompt)
    } catch (error) {
      if (this.disposal === undefined && this.records.get(id) === record && record.status === 'starting') {
        record.status = 'error'
        record.lastError = error instanceof Error ? error.message : String(error)
        record.entries.push(this.errorEntry(record.lastError))
        this.finishTurn(record)
        this.bump(record, { touchTime: true, immediate: true })
        await this.persist(id)
      }
    }
  }

  private async launchPromotedStarting(
    record: ConversationRecord,
    ready: Promise<AcpSessionProcess>,
    firstPrompt: string,
  ): Promise<void> {
    const id = record.id
    this.waking.add(id)
    try {
      const process = await ready
      if (this.disposal !== undefined || this.records.get(id) !== record || record.status !== 'starting') {
        await this.disposeProcess(process)
        return
      }
      this.runtimes.set(id, process)
      record.acpSessionId = process.sessionId
      record.canLoadSession = process.canLoadSession
      record.configOptions = cloneConfigOptions(process.configOptions)
      await this.beginPromptTurn(record, process, firstPrompt)
    } catch (error) {
      const userCancelled = this.startCancelled.delete(id)
      this.cancelling.delete(id)
      if (this.disposal === undefined && this.records.get(id) === record && record.status === 'starting') {
        if (userCancelled) {
          record.stopReason = 'cancelled'
          record.status = 'idle'
        } else {
          record.status = 'error'
          record.lastError = error instanceof Error ? error.message : String(error)
          record.entries.push(this.errorEntry(record.lastError))
        }
        this.finishTurn(record)
        this.bump(record, { touchTime: true, immediate: true })
        await this.persist(id)
      }
    } finally {
      this.starts.delete(id)
      this.startCancelled.delete(id)
      this.cancelling.delete(id)
      this.waking.delete(id)
    }
  }

  private async launchInitialRuntime(
    record: ConversationRecord,
    profile: ProfileConfig,
    firstPrompt: string,
  ): Promise<void> {
    const id = record.id
    this.waking.add(id)
    try {
      const process = await this.startRuntime(record, profile, { announceFresh: false })
      if (this.disposal !== undefined || this.records.get(id) !== record || this.runtimes.get(id) !== process) {
        return
      }
      await this.beginPromptTurn(record, process, firstPrompt)
    } catch (error) {
      const userCancelled = this.startCancelled.delete(id)
      this.cancelling.delete(id)
      if (this.disposal === undefined && this.records.get(id) === record && record.status === 'starting') {
        if (userCancelled) {
          record.stopReason = 'cancelled'
          record.status = 'idle'
        } else {
          record.status = 'error'
          record.lastError = error instanceof Error ? error.message : String(error)
          record.entries.push(this.errorEntry(record.lastError))
        }
        this.finishTurn(record)
        this.bump(record, { touchTime: true, immediate: true })
        await this.persist(id)
      }
    } finally {
      this.startCancelled.delete(id)
      this.cancelling.delete(id)
      this.waking.delete(id)
    }
  }

  private startRuntime(
    record: ConversationRecord,
    profile: ProfileConfig,
    options: { readonly announceFresh: boolean; readonly resumeSessionId?: string },
  ): Promise<AcpSessionProcess> {
    this.assertStarting(record)
    const id = record.id
    const controller = new AbortController()
    const { signal } = controller
    const { announceFresh, resumeSessionId } = options
    const ready = Promise.resolve().then(async () => {
      let process: AcpSessionProcess | undefined
      let startupFailure: AcpError | undefined
      const live = () => process !== undefined && this.runtimes.get(id) === process
      const abort = () => { void process?.dispose().catch(() => {}) }
      try {
        process = await AcpSessionProcess.start({
          command: profile.command,
          args: profile.args,
          env: profile.env,
          cwd: record.cwd,
          disposeEofGraceMs: this.config.disposeEofGraceMs,
          disposeGraceMs: this.config.disposeGraceMs,
          spawn: this.spawn,
          ...resumeSessionId === undefined
            ? {}
            : { resumeSessionId, restoreConfigOptions: cloneConfigOptions(record.configOptions) },
          ...profile.model === undefined ? {} : { model: profile.model },
          ...profile.effort === undefined ? {} : { effort: profile.effort },
          ...profile.modelConfigId === undefined ? {} : { modelConfigId: profile.modelConfigId },
          ...profile.effortConfigId === undefined ? {} : { effortConfigId: profile.effortConfigId },
          sessionOptions: profile.sessionOptions,
          onDiagnostic: (message) => {
            this.ctx.logger.warn(`acp-agents[${profile.id}]: ${message}`)
          },
        }, {
          onUpdate: update => { if (live()) this.applyUpdate(record, update) },
          onPermission: request => {
            if (!live() || !process?.isRunning) return false
            this.addPermission(record, process, request, this.sessionPermissionOf(profile))
            return true
          },
          onExit: error => {
            startupFailure = error
            if (process !== undefined) this.handleExit(record, process, error)
          },
        }, signal)
        signal.addEventListener('abort', abort, { once: true })
        signal.throwIfAborted()
        if (startupFailure !== undefined) throw startupFailure
        this.assertStarting(record)
        this.runtimes.set(id, process)
        record.acpSessionId = process.sessionId
        record.canLoadSession = process.canLoadSession
        if (process.configOptions.length > 0 || resumeSessionId === undefined) {
          record.configOptions = cloneConfigOptions(process.configOptions)
        }
        if (announceFresh) {
          record.entries.push({
            id: newId(),
            at: Date.now(),
            kind: 'notice',
            code: 'restarted_new',
            message: 'Started a new ACP session; the previous context is not carried over',
          })
        }
        return process
      } catch (error) {
        await this.disposeProcess(process)
        throw error
      } finally {
        signal.removeEventListener('abort', abort)
      }
    }).finally(() => { this.starts.delete(id) })
    this.starts.set(id, { controller, ready })
    return ready
  }

  private async ensureLiveRuntime(record: ConversationRecord): Promise<AcpSessionProcess> {
    const id = record.id
    const existing = this.runtimes.get(id)
    if (existing !== undefined) {
      this.clearIdleTimer(id)
      return existing
    }
    if (record.status === 'starting' || this.starts.has(id) || this.waking.has(id)) {
      throw new AcpError('session', 'this ACP session is already starting')
    }
    if (record.acpSessionId !== undefined && record.canLoadSession === false) {
      throw new AcpError('session', 'this ACP agent does not support session/load; start a new conversation to continue')
    }
    const profile = this.profileOf(record.profileId)
    const resumeId = record.acpSessionId
    this.waking.add(id)
    this.clearIdleTimer(id)
    record.status = 'starting'
    record.lastError = undefined
    record.stopReason = undefined
    this.bump(record, { touchTime: false, immediate: true })
    try {
      return await this.startRuntime(record, profile, { announceFresh: false, resumeSessionId: resumeId })
    } catch (error) {
      const userCancelled = this.startCancelled.delete(id)
      this.cancelling.delete(id)
      if (error instanceof AcpResumeUnsupportedError) {
        record.canLoadSession = false
      }
      if (this.disposal === undefined && this.records.get(id) === record && record.status === 'starting') {
        if (userCancelled) {
          record.status = 'idle'
        } else {
          record.status = 'error'
          record.lastError = error instanceof Error ? error.message : String(error)
        }
        this.bump(record, { touchTime: false, immediate: true })
        await this.persist(id)
      }
      throw error
    } finally {
      this.startCancelled.delete(id)
      this.cancelling.delete(id)
      this.waking.delete(id)
    }
  }

  private stopRuntime(id: string): Promise<void> {
    this.clearIdleTimer(id)
    const stopping = this.stops.get(id)
    if (stopping !== undefined) return stopping
    const start = this.starts.get(id)
    const runtime = this.runtimes.get(id)
    this.runtimes.delete(id)
    this.cancelling.delete(id)
    if (start === undefined && runtime === undefined) return Promise.resolve()
    start?.controller.abort(new AcpError('session', 'ACP session startup was cancelled'))
    const stopped = Promise.allSettled([start?.ready, this.disposeProcess(runtime)]).then(() => {
      this.stops.delete(id)
    })
    this.stops.set(id, stopped)
    return stopped
  }

  private async disposeProcess(process: AcpSessionProcess | undefined): Promise<void> {
    try {
      await process?.dispose()
    } catch (error) {
      this.ctx.logger.warn(`acp-agents: interactive child cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async prompt(id: string, text: string): Promise<void> {
    const record = this.recordOf(id)
    if (record.status === 'running') throw new AcpError('prompt', 'this conversation is already running')
    const trimmed = text.trim()
    if (trimmed === '') throw new AcpError('prompt', 'the prompt is empty')

    const process = await this.ensureLiveRuntime(record)
    if (this.disposal !== undefined || this.records.get(id) !== record || this.runtimes.get(id) !== process) {
      throw new AcpError('session', 'the ACP session disconnected before sending the prompt')
    }
    const hadUser = record.entries.some(entry => entry.kind === 'user')
    record.entries.push({ id: newId(), at: Date.now(), kind: 'user', text: trimmed })
    if (!hadUser && !record.titlePinned) record.title = firstLine(trimmed)
    await this.beginPromptTurn(record, process, trimmed)
  }

  private async beginPromptTurn(
    record: ConversationRecord,
    process: AcpSessionProcess,
    trimmed: string,
  ): Promise<void> {
    const id = record.id
    const profile = this.profiles.get(record.profileId)
    const timeoutMs = resolveTimeoutMs(this.config.sessionTimeoutMs, profile?.timeoutMs)
    this.clearIdleTimer(id)
    record.status = 'running'
    record.lastError = undefined
    record.stopReason = undefined
    this.cancelling.delete(id)
    this.bump(record, { touchTime: true, immediate: true })
    await this.persist(id)
    if (this.disposal !== undefined || this.runtimes.get(id) !== process) {
      if (this.records.get(id) === record && record.status === 'running' && !this.runtimes.has(id)) {
        record.status = 'idle'
        this.bump(record, { touchTime: false, immediate: true })
        await this.persist(id)
      }
      throw new AcpError('session', 'the ACP session disconnected before sending the prompt')
    }

    void process.prompt(trimmed, timeoutMs).then(async stopReason => {
      this.cancelling.delete(id)
      if (this.runtimes.get(id) !== process) return
      process.cancelPermissions()
      this.cancelPendingPermissions(record)
      record.stopReason = stopReason
      record.status = 'idle'
      this.finishStreaming(record)
      this.finishTurn(record)
      this.bump(record, { touchTime: true, immediate: true })
      this.scheduleIdleTimer(record)
      await this.persist(id)
    }).catch(async error => {
      this.cancelling.delete(id)
      if (this.runtimes.get(id) !== process) return
      process.cancelPermissions()
      this.cancelPendingPermissions(record)
      if (process.isClosed) void this.stopRuntime(id)
      record.status = 'error'
      record.lastError = error instanceof Error ? error.message : String(error)
      record.entries.push(this.errorEntry(record.lastError))
      this.finishStreaming(record)
      this.finishTurn(record)
      this.bump(record, { touchTime: true, immediate: true })
      await this.persist(id)
    })
  }

  private cancel(id: string, force = false): void {
    const record = this.recordOf(id)
    const start = this.starts.get(id)
    if (start !== undefined) {
      this.startCancelled.add(id)
      this.cancelling.add(id)
      start.controller.abort(new AcpError('session', 'ACP session startup was cancelled'))
      this.bump(record, { touchTime: false, immediate: true })
      return
    }
    const process = this.runtimes.get(id)
    if (process === undefined || record.status !== 'running') return
    if (force || this.cancelling.has(id)) {
      this.cancelling.delete(id)
      this.clearIdleTimer(id)
      this.cancelPendingPermissions(record)
      record.stopReason = 'cancelled'
      record.status = 'idle'
      this.finishStreaming(record)
      this.finishTurn(record)
      this.bump(record, { touchTime: true, immediate: true })
      void this.stopRuntime(id)
      void this.persist(id)
      return
    }
    this.cancelling.add(id)
    process.cancel()
    this.cancelPendingPermissions(record)
    this.bump(record, { touchTime: false, immediate: true })
    void this.persist(id)
  }

  private async setConfig(id: string, optionId: string, value: AcpConfigValue): Promise<void> {
    const record = this.recordOf(id)
    if (record.status === 'running') {
      throw new AcpError('configuration', 'cannot change configuration while a turn is running')
    }
    const process = await this.ensureLiveRuntime(record)
    if (this.runtimes.get(id) !== process) {
      throw new AcpError('session', 'the ACP session disconnected while applying configuration')
    }
    const option = process.configOptions.find(candidate => candidate.id === optionId)
    if (option === undefined) {
      record.status = 'idle'
      this.bump(record, { touchTime: false, immediate: true })
      this.scheduleIdleTimer(record)
      throw new AcpError('configuration', `unknown configuration option "${optionId}"`)
    }
    try {
      await process.setConfigOption(optionId, value)
      if (this.runtimes.get(id) !== process) {
        throw new AcpError('session', 'the ACP session disconnected while applying configuration')
      }
      record.configOptions = cloneConfigOptions(process.configOptions)
      record.status = 'idle'
      this.bump(record, { touchTime: false, immediate: true })
      this.scheduleIdleTimer(record)
      await this.persist(id)
    } catch (error) {
      if (this.runtimes.get(id) === process && record.status === 'starting') {
        record.status = 'idle'
        this.bump(record, { touchTime: false, immediate: true })
        this.scheduleIdleTimer(record)
      }
      throw error
    }
  }

  private addPermission(
    record: ConversationRecord,
    process: AcpSessionProcess,
    request: AcpPermissionRequest,
    policy: SessionPermissionPolicy,
  ): void {
    const entry: PermissionEntry = {
      id: newId(),
      at: Date.now(),
      kind: 'permission',
      requestId: request.requestId,
      title: request.title,
      ...request.toolKind === undefined ? {} : { toolKind: request.toolKind },
      ...request.command === undefined ? {} : { command: request.command },
      ...request.diffs === undefined ? {} : { diffs: [...request.diffs] },
      ...request.detail === undefined ? {} : { detail: request.detail },
      options: request.options.map(option => ({ ...option })),
      status: 'pending',
    }
    if (policy !== 'ask') {
      // A per-request policy must not implicitly select an always option.
      const kind = policy === 'allow' ? 'allow_once' : 'reject_once'
      const optionId = entry.options.find(option => option.kind === kind)?.optionId
      if (!this.settlePermission(process, entry, optionId)) entry.status = 'cancelled'
    }
    this.finishStreaming(record)
    record.entries.push(entry)
    this.bump(record, { touchTime: true, immediate: true })
    void this.persist(record.id)
  }

  private async answerPermission(id: string, requestId: string, optionId: string | undefined): Promise<void> {
    const record = this.recordOf(id)
    const process = this.runtimes.get(id)
    const entry = findLastEntry(record.entries, candidate => candidate.kind === 'permission' && candidate.requestId === requestId)
    if (process === undefined || entry?.kind !== 'permission' || entry.status !== 'pending') {
      throw new AcpError('session', 'the ACP permission request is no longer pending')
    }
    if (optionId !== undefined && !entry.options.some(option => option.optionId === optionId)) {
      throw new AcpError('configuration', 'the ACP agent did not offer that permission option')
    }
    if (!this.settlePermission(process, entry, optionId)) {
      throw new AcpError('session', 'the ACP permission request is no longer pending')
    }
    this.bump(record, { touchTime: true, immediate: true })
    await this.persist(id)
  }

  private settlePermission(process: AcpSessionProcess, entry: PermissionEntry, optionId: string | undefined): boolean {
    if (!process.resolvePermission(entry.requestId, optionId)) return false
    entry.status = optionId === undefined ? 'cancelled' : 'selected'
    entry.selectedOptionId = optionId
    return true
  }

  private async disconnect(id: string): Promise<void> {
    const record = this.records.get(id)
    if (record === undefined) return
    this.clearIdleTimer(id)
    const hadStart = this.starts.has(id)
    const hadRuntime = this.runtimes.has(id)
    if (!hadStart && !hadRuntime) return
    if (hadStart) this.startCancelled.add(id)
    const wasRunning = record.status === 'running'
    this.cancelPendingPermissions(record)
    this.finishStreaming(record)
    if (wasRunning) {
      record.stopReason = 'cancelled'
      this.finishTurn(record)
    }
    if (record.status === 'running' || record.status === 'starting') {
      record.status = 'idle'
    }
    await this.stopRuntime(id)
    if (this.records.get(id) !== record) return
    this.bump(record, { touchTime: false, immediate: true, catalog: true })
    await this.persist(id)
  }

  private async restart(id: string, fresh: boolean): Promise<void> {
    const record = this.recordOf(id)
    if (record.status === 'running') throw new AcpError('session', 'cancel the running turn before restarting')
    if (record.status === 'starting' || this.starts.has(id) || this.waking.has(id)) {
      throw new AcpError('session', 'this ACP session is already starting')
    }
    if (!fresh) {
      if (this.runtimes.has(id)) {
        throw new AcpError('session', 'this ACP session is already connected')
      }
      await this.ensureLiveRuntime(record)
      if (this.records.get(id) !== record) return
      record.status = 'idle'
      this.bump(record, { touchTime: false, immediate: true })
      this.scheduleIdleTimer(record)
      await this.persist(id)
      return
    }
    const profile = this.profileOf(record.profileId)
    this.waking.add(id)
    this.clearIdleTimer(id)
    record.status = 'starting'
    record.acpSessionId = undefined
    record.stopReason = undefined
    record.lastError = undefined
    this.cancelPendingPermissions(record)
    this.bump(record, { touchTime: false, immediate: true })
    const stopping = this.stopRuntime(id)
    try {
      await this.persist(id)
      await stopping
      await this.startRuntime(record, profile, { announceFresh: true })
      if (this.records.get(id) !== record) return
      record.status = 'idle'
      this.bump(record, { touchTime: true, immediate: true })
      this.scheduleIdleTimer(record)
      await this.persist(id)
    } catch (error) {
      const userCancelled = this.startCancelled.delete(id)
      this.cancelling.delete(id)
      if (this.disposal === undefined && this.records.get(id) === record && record.status === 'starting') {
        if (userCancelled) {
          record.status = 'idle'
        } else {
          record.status = 'error'
          record.lastError = error instanceof Error ? error.message : String(error)
          record.entries.push(this.errorEntry(record.lastError))
        }
        this.bump(record, { touchTime: true, immediate: true })
        await this.persist(id)
      }
      throw error
    } finally {
      this.startCancelled.delete(id)
      this.cancelling.delete(id)
      this.waking.delete(id)
    }
  }

  private async rename(id: string, title: string): Promise<void> {
    const record = this.recordOf(id)
    const trimmed = title.trim().slice(0, TITLE_LIMIT)
    if (trimmed === '') throw new AcpError('configuration', 'conversation title must not be empty')
    record.title = trimmed
    record.titlePinned = true
    this.bump(record, { touchTime: true, immediate: true })
    await this.persist(id)
  }

  private async delete(id: string): Promise<void> {
    this.clearIdleTimer(id)
    const existed = this.records.delete(id)
    if (existed) {
      this.catalogRevision += 1
      this.emit({ kind: 'deleted', id, immediate: true })
    }
    await this.stopRuntime(id)
    await this.writes.get(id)?.catch(() => {})
    this.writes.delete(id)
    try {
      await this.table?.delete(id)
    } catch (error) {
      this.ctx.logger.warn(`acp-agents: could not delete interactive transcript: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private handleExit(record: ConversationRecord, process: AcpSessionProcess, error: AcpError): void {
    if (this.runtimes.get(record.id) !== process) return
    this.clearIdleTimer(record.id)
    void this.stopRuntime(record.id)
    record.status = 'error'
    record.lastError = error.message
    this.cancelPendingPermissions(record)
    record.entries.push(this.errorEntry(error.message))
    this.finishStreaming(record)
    this.finishTurn(record)
    this.bump(record, { touchTime: true, immediate: true })
    void this.persist(record.id)
  }

  private applyUpdate(record: ConversationRecord, update: Record<string, unknown>): void {
    const kind = update.sessionUpdate
    if (typeof kind !== 'string') return
    switch (kind) {
      case 'agent_message_chunk': {
        const text = textOf(update.content, false)
        if (text === undefined || text === '') return
        const messageId = typeof update.messageId === 'string' && update.messageId !== '' ? update.messageId : undefined
        const last = record.entries.at(-1)
        if (last?.kind === 'assistant' && last.streaming && (messageId === undefined || last.messageId === undefined || last.messageId === messageId)) {
          appendBoundedText(last, text)
          this.bumpEntries(record, [last.id], { immediate: false })
        } else {
          const sealed = this.finishStreaming(record)
          const created = {
            id: newId(),
            at: Date.now(),
            kind: 'assistant' as const,
            text: truncateSafe(text, TEXT_LIMIT),
            ...messageId === undefined ? {} : { messageId },
            streaming: true,
          }
          record.entries.push(created)
          this.bumpEntries(record, [...sealed, created.id], { immediate: false })
        }
        return
      }
      case 'agent_thought_chunk': {
        const text = textOf(update.content, false)
        if (text === undefined || text === '') return
        const last = record.entries.at(-1)
        if (last?.kind === 'thought' && last.streaming) {
          appendBoundedText(last, text)
          this.bumpEntries(record, [last.id], { immediate: false })
        } else {
          const sealed = this.finishStreaming(record)
          const created = {
            id: newId(),
            at: Date.now(),
            kind: 'thought' as const,
            text: truncateSafe(text, TEXT_LIMIT),
            streaming: true,
          }
          record.entries.push(created)
          this.bumpEntries(record, [...sealed, created.id], { immediate: false })
        }
        return
      }
      case 'tool_call':
      case 'tool_call_update': {
        const toolCallId = typeof update.toolCallId === 'string' && update.toolCallId !== '' ? update.toolCallId : undefined
        if (toolCallId === undefined) return
        const fields = extractToolFields(update)
        const nextStatus = toolStatus(update.status)
        const existing = findLastEntry(record.entries, entry => entry.kind === 'tool' && entry.toolCallId === toolCallId)
        if (existing !== undefined && existing.kind === 'tool') {
          if (fields.title !== undefined) existing.title = fields.title
          if (nextStatus !== undefined) existing.status = nextStatus
          if (fields.toolKind !== undefined) existing.toolKind = fields.toolKind
          if (fields.command !== undefined) existing.command = fields.command
          if (fields.output !== undefined) existing.output = fields.output
          if (fields.exitCode !== undefined) existing.exitCode = fields.exitCode
          if (fields.diffs !== undefined) existing.diffs = [...fields.diffs]
          if (fields.locations !== undefined) existing.locations = [...fields.locations]
          if (fields.rawInput !== undefined) existing.rawInput = fields.rawInput
          if (fields.detail !== undefined) existing.detail = fields.detail
          this.bumpEntries(record, [existing.id], { immediate: true })
        } else {
          const sealed = this.finishStreaming(record)
          const created = {
            id: newId(),
            at: Date.now(),
            kind: 'tool' as const,
            toolCallId,
            title: fields.title ?? toolCallId,
            ...fields.toolKind === undefined ? {} : { toolKind: fields.toolKind },
            status: nextStatus ?? 'in_progress',
            ...fields.command === undefined ? {} : { command: fields.command },
            ...fields.output === undefined ? {} : { output: fields.output },
            ...fields.exitCode === undefined ? {} : { exitCode: fields.exitCode },
            ...fields.diffs === undefined ? {} : { diffs: [...fields.diffs] },
            ...fields.locations === undefined ? {} : { locations: [...fields.locations] },
            ...fields.rawInput === undefined ? {} : { rawInput: fields.rawInput },
            ...fields.detail === undefined ? {} : { detail: fields.detail },
          }
          record.entries.push(created)
          this.bumpEntries(record, [...sealed, created.id], { immediate: true })
        }
        return
      }
      case 'plan': {
        const raw = Array.isArray(update.entries) ? update.entries : []
        const entries = raw.flatMap(item => isRecord(item) && typeof item.content === 'string'
          ? [{
              content: item.content,
              status: typeof item.status === 'string' ? item.status : 'pending',
              ...typeof item.priority === 'string' ? { priority: item.priority } : {},
            }]
          : [])
        const existing = findLastEntry(record.entries, entry => entry.kind === 'plan')
        if (existing !== undefined && existing.kind === 'plan') {
          existing.entries = entries
          this.bumpEntries(record, [existing.id], { immediate: true })
        } else {
          const created = { id: newId(), at: Date.now(), kind: 'plan' as const, entries }
          record.entries.push(created)
          this.bumpEntries(record, [created.id], { immediate: true })
        }
        return
      }
      case 'config_option_update': {
        const options = parseConfigOptions(update.configOptions)
        if (options.length > 0) {
          record.configOptions = cloneConfigOptions(options)
          this.bump(record, { touchTime: false, immediate: true, catalog: false })
          void this.persist(record.id)
        }
        return
      }
      case 'current_mode_update': {
        const mode = typeof update.currentModeId === 'string' ? update.currentModeId : undefined
        if (mode === undefined) return
        record.configOptions = record.configOptions.map(option =>
          option.id === 'mode' || option.category === 'mode' ? { ...option, currentValue: mode } : option)
        this.bump(record, { touchTime: false, immediate: true, catalog: false })
        void this.persist(record.id)
        return
      }
      case 'usage_update': {
        const parsed = readUsage(update)
        if (parsed !== undefined) {
          record.usage = parsed
          this.bump(record, { touchTime: false, immediate: true, catalog: false })
        }
        return
      }
      case 'session_info_update': {
        if (!record.titlePinned && typeof update.title === 'string' && update.title.trim() !== '') {
          record.title = truncateSafe(update.title.trim(), TITLE_LIMIT)
          this.bump(record, { touchTime: false, immediate: true, catalog: true })
        }
        return
      }
      default:
        return
    }
  }

  private cancelPendingPermissions(record: ConversationRecord): void {
    for (const entry of record.entries) {
      if (entry.kind === 'permission' && entry.status === 'pending') entry.status = 'cancelled'
    }
  }

  private finishStreaming(record: ConversationRecord): string[] {
    const sealed: string[] = []
    for (const entry of record.entries) {
      if ((entry.kind === 'assistant' || entry.kind === 'thought') && entry.streaming) {
        entry.streaming = false
        sealed.push(entry.id)
      }
    }
    return sealed
  }

  private finishTurn(record: ConversationRecord): void {
    const user = findLastEntry(record.entries, entry => entry.kind === 'user')
    if (user?.kind !== 'user') return
    if (user.endedAt === undefined) user.endedAt = Date.now()
    if (record.usage !== undefined) {
      user.turnUsage = {
        ...record.usage.used === undefined ? {} : { used: record.usage.used },
        ...record.usage.size === undefined ? {} : { size: record.usage.size },
        ...record.usage.cost === undefined ? {} : { cost: { ...record.usage.cost } },
      }
    }
  }

  private errorEntry(message: string, code?: string): AcpErrorEntry {
    return {
      id: newId(),
      at: Date.now(),
      kind: 'error',
      ...code === undefined ? {} : { code },
      message,
    }
  }

  private bump(
    record: ConversationRecord,
    options: { readonly touchTime: boolean; readonly immediate: boolean; readonly catalog?: boolean },
  ): void {
    record.revision += 1
    if (options.touchTime) record.updatedAt = Date.now()
    if (options.catalog !== false) this.catalogRevision += 1
    this.emit({ kind: 'conversation', id: record.id, immediate: options.immediate })
  }

  private bumpEntries(
    record: ConversationRecord,
    entryIds: readonly string[],
    options: { readonly immediate: boolean },
  ): void {
    record.revision += 1
    this.emit({ kind: 'entries', id: record.id, entryIds, immediate: options.immediate })
  }

  private persist(id: string): Promise<void> {
    if (this.disposal !== undefined) return Promise.resolve()
    const table = this.table
    if (table === undefined) return Promise.resolve()
    const record = this.records.get(id)
    if (record === undefined) return Promise.resolve()
    const previous = this.writes.get(id) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(async () => {
      if (this.records.get(id) !== record) return
      await table.put(id, record)
    }).catch(error => {
      this.ctx.logger.warn(`acp-agents: interactive transcript write failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    this.writes.set(id, next)
    return next
  }
}
