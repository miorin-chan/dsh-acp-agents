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
import type {
  AcpAutonomousTurnOptions,
  AcpAutonomousTurnOutcome,
  AcpExtensionEvent,
  AcpSessionsService,
} from './companion.js'
import type { AcpAgentsConfig, ProfileConfig, SessionPermissionPolicy } from './config.js'
import { resolveTimeoutMs } from './deadline.js'
import {
  canCancelTakeover, commitTakeover, nativeCandidate, prepareTakeover, type TakeoverInput,
} from './native-handoff.js'
import type { AcpRuntimeSettingsStore } from './runtime-settings.js'
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  type AcpConfigOption,
  type AcpConfigValue,
  type AcpConversationSummary,
  type AcpConversationView,
  type AcpErrorEntry,
  type AcpProcessView,
  type AcpStagedSessionView,
  type AcpStateView,
  type AcpTakeover,
  type AcpWakeMeta,
} from './session-protocol.js'
import { conversationDomain, type ActionRequest, type ConversationRecord, type RecoveryRequest } from './session-schema.js'

const TITLE_LIMIT = 80
const TEXT_LIMIT = 400_000
const DEFAULT_AUTONOMOUS_QUIET_MS = 1_200

export class AcpOwnershipError extends AcpError {
  constructor() {
    super('session', 'This ACP view is read-only. Check the DSH takeover status or refresh the conversation.')
  }
}

type PermissionEntry = Extract<ConversationRecord['entries'][number], { kind: 'permission' }>

interface ActiveAutonomousTurn {
  readonly turnId: string
  readonly origin: 'companion' | 'acp'
  readonly onCancel?: () => void
  quietTimer?: ReturnType<typeof setTimeout>
}

export interface AcpSessionManagerOptions {
  readonly autonomousQuietMs?: number
}

interface RuntimeStart {
  readonly controller: AbortController
  readonly ready: Promise<AcpSessionProcess>
}

interface ManagedChild {
  readonly id: string
  readonly profileId: string
  readonly profileLabel: string
  readonly cwd: string
  readonly startedAt: number
  conversationId?: string
  stopping: boolean
}

type TransferResult = { ok: true; id: string; attached: true } | { ok: true } | {
  ok: false
  code: 'takeover-busy' | 'takeover-pending' | 'takeover-conflict' | 'handoff-unavailable' | 'invalid-workspace' | 'stale-preview'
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

function isTurnAnchor(
  entry: ConversationRecord['entries'][number],
): entry is Extract<ConversationRecord['entries'][number], { kind: 'user' | 'wake' }> {
  return (entry.kind === 'user' && entry.steered !== true) || entry.kind === 'wake'
}

function openTurn(record: ConversationRecord) {
  const anchor = findLastEntry(record.entries, isTurnAnchor)
  return anchor && isTurnAnchor(anchor) && anchor.endedAt === undefined ? anchor : undefined
}

// Tool ids are scoped to the turn. A steering message does not open a new one.
function findTurnEntryIndex(
  record: ConversationRecord,
  matches: (entry: ConversationRecord['entries'][number]) => boolean,
): number {
  for (let i = record.entries.length - 1; i >= 0; i--) {
    const entry = record.entries[i]!
    if (isTurnAnchor(entry) || (entry.kind === 'notice' && entry.code === 'restarted_new')) break
    if (matches(entry)) return i
  }
  return -1
}

function hasPendingPermission(record: ConversationRecord): boolean {
  return record.entries.some(entry => entry.kind === 'permission' && entry.status === 'pending')
}

function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT - 1)}…` : line
}

function appendBoundedText(entry: { text: string; truncated?: boolean }, chunk: string): void {
  if (chunk === '' || entry.truncated) return
  const remaining = TEXT_LIMIT - entry.text.length
  if (chunk.length > remaining) entry.truncated = true
  if (remaining > 0) entry.text += truncateSafe(chunk, remaining)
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
  private readonly children = new Map<string, ManagedChild>()
  private readonly unverifiedStops = new Map<AcpSessionProcess, string>()
  private readonly transfers = new Map<string, Promise<TransferResult>>()
  private readonly configuring = new Set<string>()
  private readonly runtimes = new Map<string, AcpSessionProcess>()
  private readonly starts = new Map<string, RuntimeStart>()
  private readonly stops = new Map<string, Promise<void>>()
  private readonly waking = new Set<string>()
  private readonly cancelling = new Set<string>()
  private readonly startCancelled = new Set<string>()
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly autonomousTurns = new Map<string, ActiveAutonomousTurn>()
  private readonly promptSettlements = new Map<string, Promise<void>>()
  private readonly steerQueues = new Map<string, Promise<void>>()
  private readonly writes = new Map<string, Promise<void>>()
  private readonly checkpoints = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly subscribers = new Set<(change: SessionChange) => void>()
  private readonly extensionListeners = new Map<string, Set<(event: AcpExtensionEvent) => void>>()
  private readonly profiles: ReadonlyMap<string, ProfileConfig>
  private readonly autonomousQuietMs: number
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
    options?: AcpSessionManagerOptions,
  ) {
    this.profiles = new Map(config.profiles.map(profile => [profile.id, profile]))
    this.autonomousQuietMs = options?.autonomousQuietMs !== undefined && options.autonomousQuietMs > 0
      ? options.autonomousQuietMs
      : DEFAULT_AUTONOMOUS_QUIET_MS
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

  /** Subscribe to non-standard ACP notifications and unhandled/`_meta` updates for one `profileId`. */
  onExtension(profileId: string, listener: (event: AcpExtensionEvent) => void): () => void {
    const key = profileId.trim()
    if (key === '') throw new AcpError('configuration', 'profileId must be a non-empty string')
    let bucket = this.extensionListeners.get(key)
    if (bucket === undefined) {
      bucket = new Set()
      this.extensionListeners.set(key, bucket)
    }
    bucket.add(listener)
    let active = true
    return () => {
      if (!active) return
      active = false
      const current = this.extensionListeners.get(key)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.extensionListeners.delete(key)
    }
  }

  /** Build the optional Host companion service (`acpSessions`) backed by this manager. */
  createCompanionService(ready: Promise<void> = Promise.resolve()): AcpSessionsService {
    return {
      listSummaries: () => this.state().conversations,
      getConversation: (id: string) => {
        const view = this.conversation(id)
        if (view === undefined) return undefined
        return structuredClone(view)
      },
      subscribe: listener => this.subscribe(listener),
      onExtension: (profileId, listener) => this.onExtension(profileId, listener),
      triggerWakePrompt: async (id, prompt, meta) => {
        await ready
        this.assertSessionsEnabled()
        await this.triggerWakePrompt(id, prompt, meta)
      },
      beginAutonomousTurn: (id, meta) => {
        this.assertSessionsEnabled()
        return this.beginAutonomousTurn(id, meta)
      },
      pushAutonomousUpdate: (id, turnId, update) => {
        this.pushAutonomousUpdate(id, turnId, update)
      },
      finishAutonomousTurn: (id, turnId, outcome) => {
        return this.finishAutonomousTurn(id, turnId, outcome)
      },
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
            await Promise.allSettled([...this.transfers.values(), ...this.writes.values()])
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
      for (const [id, stored] of this.table.entries()) {
        if (this.records.has(id) || stored.id !== id) continue
        // Domain reads are immutable. Mutate a private copy, never the durable snapshot.
        const record = structuredClone(stored)
        loadedAny = true
        if (!record.takeover && (record.status === 'running' || record.status === 'starting')) {
          const unfinishedTurn = record.status === 'running' || openTurn(record) !== undefined
          this.cancelPendingPermissions(record)
          this.finishStreaming(record)
          if (unfinishedTurn) {
            record.status = 'error'
            record.lastError = 'DSH closed while this turn was running'
            record.entries = [...record.entries, this.errorEntry(record.lastError, 'interrupted')]
            this.finishTurn(record, 'interrupted')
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

  get stateRevision(): number { return this.catalogRevision }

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
      processes: [...this.children.values()].map(child => this.processView(child)),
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
    this.assertSessionsEnabled()
    if ('id' in request && request.action !== 'stop_process' && request.action !== 'unstage' && request.action !== 'stage_config') {
      this.assertAcpOwner(request.id)
      if (request.ownerToken !== this.records.get(request.id)?.ownerToken) throw new AcpOwnershipError()
    }
    switch (request.action) {
      case 'create': return this.create(request.profileId, request.cwd, request.title, request.initialPrompt,
        request.stagedId, request.workspaceId)
      case 'stage': return this.stage(request.profileId, request.cwd)
      case 'stop_process': await this.stopChild(request.id); return undefined
      case 'unstage': await this.unstage(request.id); return undefined
      case 'stage_config': await this.setStagedConfig(request.id, request.optionId, request.value); return undefined
      case 'prompt': await this.prompt(request.id, request.text); return undefined
      case 'steer': await this.steer(request.id, request.text); return undefined
      case 'cancel': this.cancel(request.id, request.force === true); return undefined
      case 'config': {
        if (this.configuring.has(request.id)) throw new AcpError('session', 'ACP configuration is already changing')
        this.configuring.add(request.id)
        try { await this.setConfig(request.id, request.optionId, request.value) }
        finally { this.configuring.delete(request.id) }
        return undefined
      }
      case 'permission': await this.answerPermission(request.id, request.requestId, request.optionId); return undefined
      case 'disconnect': await this.disconnect(request.id); return undefined
      case 'restart': await this.restart(request.id, request.fresh === true); return undefined
      case 'rename': await this.rename(request.id, request.title); return undefined
      case 'delete': await this.delete(request.id); return undefined
    }
  }

  /** Fence all ACP entry points synchronously, before the first storage or workspace lookup. */
  async takeover(input: TakeoverInput | RecoveryRequest, signal: AbortSignal): Promise<TransferResult> {
    this.assertSessionsEnabled()
    const { id } = input
    if (this.transfers.has(id)) return { ok: false, code: 'takeover-busy' }
    const record = this.records.get(id)
    if (!record) return { ok: false, code: 'stale-preview' }
    if (!this.table) return { ok: false, code: 'handoff-unavailable' }
    if (this.isBusy(record)) return { ok: false, code: 'takeover-busy' }
    const transfer = Promise.resolve().then(() => this.transfer(record, input, signal))
    this.transfers.set(id, transfer)
    try {
      return await transfer
    } catch (error) {
      this.ctx.logger.warn(`acp-agents: transfer of ${id} interrupted: ${error instanceof Error ? error.message : String(error)}`)
      return { ok: false, code: this.records.get(id)?.takeover ? 'takeover-pending' : 'handoff-unavailable' }
    } finally {
      this.transfers.delete(id)
    }
  }

  private isBusy(record: ConversationRecord): boolean {
    const { id } = record
    return record.status === 'starting' || this.isTurnActive(record) || hasPendingPermission(record)
      || this.starts.has(id) || this.stops.has(id) || this.waking.has(id) || this.cancelling.has(id)
      || this.steerQueues.has(id) || this.configuring.has(id)
  }

  private async transfer(record: ConversationRecord, input: TakeoverInput | RecoveryRequest,
    signal: AbortSignal): Promise<TransferResult> {
    const { id } = record
    let op = record.takeover
    const view = this.conversation(id)!
    // The operation itself changes the wire revision, never the revision of the reviewed history.
    const source = { ...view, takeover: undefined, revision: op?.revision ?? view.revision }
    if (input.mode === 'takeover') {
      const prepared = await prepareTakeover(this.ctx, source, input, signal)
      if (!prepared.ok) return prepared
      if (op) {
        if (op.previewDigest !== prepared.previewDigest || op.workspaceId !== input.workspaceId
          || op.workspacePath !== input.workspacePath || op.level !== input.level || op.locale !== prepared.locale) {
          return { ok: false, code: 'stale-preview' }
        }
      } else {
        const targetId = await nativeCandidate(this.ctx, id)
        signal.throwIfAborted()
        this.assertSessionsEnabled()
        // The idle process can wake itself while the async lookups run. Never discard its new work.
        if (this.isBusy(record)) return { ok: false, code: 'takeover-busy' }
        if (record.revision !== input.revision) return { ok: false, code: 'stale-preview' }
        op = { version: 1, phase: 'pending', operationId: newId(), targetId, createdAt: Date.now(),
          workspaceId: input.workspaceId, workspacePath: input.workspacePath, revision: input.revision,
          locale: prepared.locale, previewDigest: prepared.previewDigest, level: input.level }
        // Revoking the runtime also unbinds its callbacks, including autonomous starts and approvals.
        await this.stopRuntime(id)
        try {
          record = await this.saveOwnership(record, op)
        } catch (error) {
          // Nothing has been sent to DSH. Publish the lost process without fabricating a transfer.
          this.bump(record, { touchTime: false, immediate: true })
          throw error
        }
      }
    } else if (!op || input.operationId !== op.operationId) {
      return { ok: false, code: 'stale-preview' }
    }
    if (input.mode === 'cancel') {
      if (op.phase !== 'pending' || !await canCancelTakeover(this.ctx, op)) {
        return { ok: false, code: 'takeover-conflict' }
      }
      await this.saveOwnership(record, undefined)
      return { ok: true }
    }
    if (op.phase === 'complete') return { ok: true, id: op.targetId, attached: true }
    if ([...this.children.values()].some(child => child.conversationId === id)) {
      return { ok: false, code: 'takeover-busy' }
    }
    // A direct child can exit while a descendant is still working. An inconclusive teardown
    // must remain a barrier on retries, even though the child row has already disappeared.
    for (const [process, sourceId] of this.unverifiedStops) {
      if (sourceId !== id) continue
      if (!await process.verifyExit().catch(() => false)) return { ok: false, code: 'takeover-busy' }
      this.unverifiedStops.delete(process)
    }
    this.assertSessionsEnabled()
    // Persist proof before linking. A later deletion can remove both the log and its workspace index.
    const verified = { ...op, historyVerified: true } as const
    const result = await commitTakeover(this.ctx, source, op, signal, async () => {
      record = await this.saveOwnership(record, verified)
    })
    if (result.ok) await this.saveOwnership(record, { ...verified, phase: 'complete' })
    return result
  }

  /** A durable transition must not go through the best-effort transcript writer. */
  private async saveOwnership(record: ConversationRecord, takeover: AcpTakeover | undefined): Promise<ConversationRecord> {
    const { id } = record
    this.clearCheckpoint(id)
    await this.writes.get(id)
    const table = this.table
    if (!table || this.records.get(id) !== record) throw new Error('ACP storage unavailable')
    const next = { ...record, revision: record.revision + 1, takeover,
      ownerToken: takeover ? record.ownerToken : record.takeover?.operationId }
    await table.put(id, next)
    this.records.set(id, next)
    this.catalogRevision++
    this.emit({ kind: 'conversation', id, immediate: true })
    return next
  }

  /** Stop every starting or live child and flush pending transcript writes. */
  dispose(): Promise<void> {
    if (!this.disposal) {
      for (const id of this.checkpoints.keys()) void this.persist(id)
    }
    this.disposal ??= Promise.resolve().then(async () => {
      this.settingsUnsub?.()
      this.settingsUnsub = undefined
      for (const timer of this.idleTimers.values()) clearTimeout(timer)
      this.idleTimers.clear()
      for (const turn of this.autonomousTurns.values()) {
        if (turn.quietTimer !== undefined) clearTimeout(turn.quietTimer)
      }
      this.autonomousTurns.clear()
      this.extensionListeners.clear()
      await Promise.allSettled([...this.transfers.values()])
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
    const canSteer = runtime?.canSteer ?? record.canSteer
    const pendingPermissions: Pick<PermissionEntry, 'requestId' | 'title' | 'at'>[] = []
    for (const entry of record.entries) {
      if (entry.kind !== 'permission' || entry.status !== 'pending') continue
      // The catalog goes to every session subscriber. Never spread transcript entries here.
      const heading = entry.title.trim().split(/[\r\n]/u, 1)[0] ?? ''
      const command = entry.command?.trim().split(/[\r\n]/u, 1)[0]
      const title = command && heading.includes(command) ? '' : truncateSafe(heading, TITLE_LIMIT - 1).replace('\n', '')
      pendingPermissions.push({ requestId: entry.requestId, title, at: entry.at })
    }
    return {
      id: record.id,
      title: record.title,
      profileId: record.profileId,
      profileLabel: record.profileLabel,
      cwd: record.cwd,
      ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      ...(record.ownerToken ? { ownerToken: record.ownerToken } : {}),
      ...(record.takeover ? { takeover: { ...record.takeover } } : {}),
      status: record.status,
      live: runtime !== undefined,
      hasSession: record.acpSessionId !== undefined,
      ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
      ...canLoadSession === undefined ? {} : { canLoadSession },
      ...canSteer === undefined ? {} : { canSteer },
      pendingPermission: pendingPermissions.length > 0,
      ...pendingPermissions.length === 0 ? {} : { pendingPermissions },
      cancelling: this.cancelling.has(record.id),
      ...(record.stopReason === 'cancelled' ? { stopReason: record.stopReason } : {}),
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

  private clearAutonomousTurn(id: string): void {
    const turn = this.autonomousTurns.get(id)
    if (turn === undefined) return
    if (turn.quietTimer !== undefined) {
      clearTimeout(turn.quietTimer)
      turn.quietTimer = undefined
    }
    this.autonomousTurns.delete(id)
  }

  private idleTimeoutMsOf(profileId: string): number {
    const profile = this.profiles.get(profileId)
    if (this.runtimeSettings !== undefined) {
      return profile !== undefined
        ? this.runtimeSettings.idleTimeoutMsOf(profile)
        : this.runtimeSettings.sessionIdleTimeoutMs()
    }
    return profile?.idleTimeoutMs ?? this.config.sessionIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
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
      else this.clearIdleTimer(record.id)
    }
    if (this.staged !== undefined) this.scheduleStagedIdleTimer(this.staged)
    this.catalogRevision += 1
    this.emit({ kind: 'state', immediate: true })
  }

  private isTurnActive(record: ConversationRecord, process?: AcpSessionProcess): boolean {
    return (
      record.status === 'running'
      || this.autonomousTurns.has(record.id)
      || (process ?? this.runtimes.get(record.id))?.isRunning === true
    )
  }

  private settleIdleOrHibernate(record: ConversationRecord): void {
    const id = record.id
    if (record.status !== 'idle' || !this.runtimes.has(id)) return
    if (
      this.runtimeSettings !== undefined
      && !this.runtimeSettings.sessionsEnabled()
      && record.canLoadSession === true
      && !this.starts.has(id)
      && !this.waking.has(id)
      && !record.entries.some(entry => entry.kind === 'permission' && entry.status === 'pending')
    ) {
      this.clearIdleTimer(id)
      void this.hibernateRuntime(id, record)
      return
    }
    this.scheduleIdleTimer(record)
  }

  private scheduleIdleTimer(record: ConversationRecord): void {
    this.clearIdleTimer(record.id)
    const timeoutMs = this.idleTimeoutMsOf(record.profileId)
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

  private emitExtension(profileId: string, event: AcpExtensionEvent): void {
    const bucket = this.extensionListeners.get(profileId)
    if (bucket === undefined || bucket.size === 0) return
    for (const listener of [...bucket]) {
      try {
        const result = listener(event) as unknown
        if (result instanceof Promise) {
          void result.catch(error => {
            this.ctx.logger?.warn?.(
              `acp-agents[${profileId}]: async extension observer failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          })
        }
      } catch (error) {
        this.ctx.logger?.warn?.(
          `acp-agents[${profileId}]: extension observer threw: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  private assertOpen(): void {
    if (this.disposal !== undefined) throw new AcpError('session', 'the ACP session manager is closed')
  }

  private assertSessionsEnabled(): void {
    this.assertOpen()
    if (this.runtimeSettings !== undefined && !this.runtimeSettings.sessionsEnabled()) {
      throw new AcpError('session', 'interactive ACP sessions are disabled')
    }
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
    this.assertAcpOwner(id)
    const record = this.records.get(id)
    if (record === undefined) throw new AcpError('session', 'conversation not found')
    return record
  }

  private assertAcpOwner(id: string): void {
    if (this.transfers.has(id) || this.records.get(id)?.takeover) {
      throw new AcpOwnershipError()
    }
  }

  private spawnTracked(spec: SubprocessSpawnSpec, id: string, profile: ProfileConfig, cwd: string,
    conversationId?: string): SubprocessHandle {
    const handle = this.spawn(spec)
    this.children.set(id, { id, profileId: profile.id, profileLabel: profile.label, cwd, conversationId,
      startedAt: Date.now(), stopping: false })
    const remove = () => {
      if (!this.children.delete(id)) return
      this.catalogRevision++
      this.emit({ kind: 'state', immediate: true })
    }
    void handle.done.then(remove, remove)
    this.catalogRevision++
    this.emit({ kind: 'state', immediate: true })
    return handle
  }

  private processView(child: ManagedChild): AcpProcessView {
    const { stopping, ...view } = child
    const status = view.conversationId === undefined ? this.staged?.status : this.records.get(view.conversationId)?.status
    return { ...view, status: stopping ? 'stopping' : status === 'running' || status === 'starting' ? status : 'idle' }
  }

  private markStopping(id: string): void {
    for (const child of this.children.values()) {
      if (child.conversationId === id) child.stopping = true
    }
    this.catalogRevision++
    this.emit({ kind: 'state', immediate: true })
  }

  private async stopChild(id: string): Promise<void> {
    const child = this.children.get(id)
    if (!child || child.stopping) throw new AcpError('session', 'this ACP process is no longer active')
    if (!child.conversationId) return this.unstage(id)
    this.assertAcpOwner(child.conversationId)
    return this.disconnect(child.conversationId)
  }

  private clearStagedIdleTimer(target: StagedRuntime): void {
    if (target.idleTimer !== undefined) {
      clearTimeout(target.idleTimer)
      target.idleTimer = undefined
    }
  }

  private scheduleStagedIdleTimer(target: StagedRuntime): void {
    this.clearStagedIdleTimer(target)
    const timeoutMs = this.idleTimeoutMsOf(target.profileId)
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
    const child = this.children.get(target.id)
    if (child) child.stopping = true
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
          ...profile.teardownMode === undefined ? {} : { teardownMode: profile.teardownMode },
          spawn: spec => this.spawnTracked(spec, staged.id, profile, cwd, sink.record?.id),
          ...profile.model === undefined ? {} : { model: profile.model },
          ...profile.effort === undefined ? {} : { effort: profile.effort },
          ...profile.modelConfigId === undefined ? {} : { modelConfigId: profile.modelConfigId },
          ...profile.effortConfigId === undefined ? {} : { effortConfigId: profile.effortConfigId },
          sessionOptions: profile.sessionOptions,
          onDiagnostic: (message) => {
            this.ctx.logger.warn(`acp-agents[${profile.id}]: ${message}`)
          },
        }, {
          onUpdate: (update, meta) => {
            const record = sink.record
            if (record !== undefined) {
              if (process !== undefined && this.runtimes.get(record.id) === process) {
                this.handleLiveUpdate(record, process, update, meta)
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
          onNotification: (method, params) => {
            const record = sink.record
            if (record === undefined || process === undefined || this.runtimes.get(record.id) !== process) return
            this.handleLiveNotification(record, process, method, params)
          },
          onPermission: request => {
            const record = sink.record
            if (record === undefined || process === undefined || this.runtimes.get(record.id) !== process) return false
            return this.handleLivePermission(record, process, profile, request)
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
    workspaceId?: string,
  ): Promise<string> {
    const profile = this.profileOf(profileId)
    if (!isAbsolute(cwd)) throw new AcpError('configuration', 'the working directory must be absolute')
    if (workspaceId !== undefined) {
      const registry = this.ctx.get('workspaceRegistry')
      if (!registry || registry.get(workspaceId as Parameters<typeof registry.get>[0])?.path !== cwd) {
        throw new AcpError('configuration', 'the selected workspace no longer matches this directory')
      }
    }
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
      ...(workspaceId ? { workspaceId } : {}),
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
      const child = this.children.get(claimedStaged.id)
      if (child) child.conversationId = record.id
      this.records.set(record.id, record)
      if (claimedStaged.status === 'ready' && claimedStaged.process !== undefined) {
        const process = claimedStaged.process
        claimedStaged.process = undefined
        this.runtimes.set(record.id, process)
        record.acpSessionId = process.sessionId
        record.canLoadSession = process.canLoadSession
        record.canSteer = process.canSteer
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
      record.canSteer = process.canSteer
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
          ...profile.teardownMode === undefined ? {} : { teardownMode: profile.teardownMode },
          spawn: spec => this.spawnTracked(spec, newId(), profile, record.cwd, id),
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
          onUpdate: (update, meta) => {
            if (live() && process !== undefined) this.handleLiveUpdate(record, process, update, meta)
          },
          onNotification: (method, params) => {
            if (live() && process !== undefined) this.handleLiveNotification(record, process, method, params)
          },
          onPermission: request => (
            live() && process !== undefined ? this.handleLivePermission(record, process, profile, request) : false
          ),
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
        record.canSteer = process.canSteer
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
      return await this.startRuntime(record, profile, { announceFresh: resumeId === undefined, resumeSessionId: resumeId })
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

  private stopRuntime(id: string, options?: { readonly forceKill?: boolean }): Promise<void> {
    this.clearIdleTimer(id)
    const stopping = this.stops.get(id)
    const start = this.starts.get(id)
    const runtime = this.runtimes.get(id)
    this.runtimes.delete(id)
    this.cancelling.delete(id)
    if (start === undefined && runtime === undefined) return stopping ?? Promise.resolve()
    this.markStopping(id)
    start?.controller.abort(new AcpError('session', 'ACP session startup was cancelled'))
    const stopped = Promise.allSettled([stopping, start?.ready, this.disposeProcess(runtime, options, id)]).then(() => {
      if (this.stops.get(id) === stopped) this.stops.delete(id)
    })
    this.stops.set(id, stopped)
    return stopped
  }

  private async disposeProcess(
    process: AcpSessionProcess | undefined,
    options?: { readonly forceKill?: boolean },
    id?: string,
  ): Promise<void> {
    try {
      await process?.dispose(options)
    } catch (error) {
      if (process && id && this.records.has(id)) this.unverifiedStops.set(process, id)
      this.ctx.logger.warn(`acp-agents: interactive child cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private validateWakeMeta(meta: AcpWakeMeta): { readonly source: string; readonly trigger?: string; readonly summary: string } {
    if (!isRecord(meta)) throw new AcpError('configuration', 'wake metadata must be an object')
    const source = typeof meta.source === 'string' ? meta.source.trim() : ''
    if (source === '') throw new AcpError('configuration', 'wake metadata requires a non-empty source')
    const summary = typeof meta.summary === 'string' ? meta.summary.trim() : ''
    if (summary === '') throw new AcpError('configuration', 'wake metadata requires a non-empty summary')
    const trigger = typeof meta.trigger === 'string' && meta.trigger.trim() !== '' ? meta.trigger.trim() : undefined
    return {
      source,
      ...trigger === undefined ? {} : { trigger },
      summary,
    }
  }

  /** Wake a sleeping/idle resumable session if needed and run one ACP prompt anchored to a `kind: 'wake'` entry. */
  async triggerWakePrompt(id: string, prompt: string, meta: AcpWakeMeta): Promise<void> {
    this.assertOpen()
    const record = this.recordOf(id)
    const validatedMeta = this.validateWakeMeta(meta)
    const trimmed = typeof prompt === 'string' ? prompt.trim() : ''
    if (trimmed === '') throw new AcpError('prompt', 'the prompt is empty')
    if (
      record.status === 'running'
      || record.status === 'starting'
      || this.starts.has(id)
      || this.waking.has(id)
      || this.autonomousTurns.has(id)
      || this.runtimes.get(id)?.isRunning === true
    ) {
      throw new AcpError('session', 'cannot trigger wake prompt while this conversation is running or starting')
    }
    const process = await this.ensureLiveRuntime(record)
    this.assertAcpOwner(id)
    if (
      this.disposal !== undefined
      || this.records.get(id) !== record
      || this.runtimes.get(id) !== process
      || process.isRunning
      || this.autonomousTurns.has(id)
    ) {
      throw new AcpError('session', 'the ACP session became unavailable before sending the wake prompt')
    }
    record.entries.push({
      id: newId(),
      at: Date.now(),
      kind: 'wake',
      source: validatedMeta.source,
      ...validatedMeta.trigger === undefined ? {} : { trigger: validatedMeta.trigger },
      summary: validatedMeta.summary,
    })
    await this.beginPromptTurn(record, process, trimmed)
  }

  /** Open a companion-driven autonomous `kind: 'wake'` turn and return its `turnId`. */
  beginAutonomousTurn(id: string, meta: AcpAutonomousTurnOptions): string {
    this.assertOpen()
    const record = this.recordOf(id)
    const validatedMeta = this.validateWakeMeta(meta)
    if (
      record.status === 'running'
      || record.status === 'starting'
      || this.starts.has(id)
      || this.waking.has(id)
      || this.autonomousTurns.has(id)
      || this.runtimes.get(id)?.isRunning === true
    ) {
      throw new AcpError('session', 'cannot begin an autonomous turn while this conversation is running or starting')
    }
    this.clearIdleTimer(id)
    const turnId = newId()
    record.entries.push({
      id: turnId,
      at: Date.now(),
      kind: 'wake',
      source: validatedMeta.source,
      ...validatedMeta.trigger === undefined ? {} : { trigger: validatedMeta.trigger },
      summary: validatedMeta.summary,
    })
    record.status = 'running'
    record.lastError = undefined
    record.stopReason = undefined
    this.cancelling.delete(id)
    this.autonomousTurns.set(id, {
      turnId,
      origin: 'companion',
      ...typeof meta.onCancel === 'function' ? { onCancel: meta.onCancel } : {},
    })
    this.bump(record, { touchTime: true, immediate: true })
    void this.persist(id)
    return turnId
  }

  /** Push one ACP-shaped `session/update` payload into an active companion autonomous turn. */
  pushAutonomousUpdate(id: string, turnId: string, update: Record<string, unknown>): void {
    this.assertOpen()
    const record = this.recordOf(id)
    const active = this.autonomousTurns.get(id)
    if (
      active === undefined
      || active.origin !== 'companion'
      || active.turnId !== turnId
      || record.status !== 'running'
    ) {
      throw new AcpError('session', 'autonomous turn is not active or turnId does not match')
    }
    if (!isRecord(update) || typeof update.sessionUpdate !== 'string') {
      throw new AcpError('prompt', 'autonomous update must include a string sessionUpdate kind')
    }
    this.applyUpdate(record, update)
  }

  /** Settle an active companion autonomous turn back to `idle` (or `error`) and persist. */
  async finishAutonomousTurn(id: string, turnId: string, outcome?: AcpAutonomousTurnOutcome): Promise<void> {
    this.assertOpen()
    const record = this.recordOf(id)
    const active = this.autonomousTurns.get(id)
    if (active === undefined || active.origin !== 'companion' || active.turnId !== turnId) {
      throw new AcpError('session', 'autonomous turn is not active or turnId does not match')
    }
    await this.settleAutonomousTurn(record, outcome ?? {})
  }

  private settleAutonomousTurn(record: ConversationRecord, outcome: AcpAutonomousTurnOutcome | 'quiet'): Promise<void> {
    const id = record.id
    this.clearAutonomousTurn(id)
    const cancelled = this.cancelling.delete(id)
    this.cancelPendingPermissions(record)
    this.finishStreaming(record)
    if (outcome !== 'quiet' && outcome.error !== undefined) {
      record.status = 'error'
      record.lastError = outcome.error
      record.entries.push(this.errorEntry(record.lastError, outcome.errorCode))
      this.finishTurn(record)
    } else {
      record.status = 'idle'
      record.stopReason = cancelled ? 'cancelled' : outcome === 'quiet' ? undefined : outcome.stopReason
      this.finishTurn(record, outcome === 'quiet' && !cancelled ? 'quiet' : record.stopReason)
      // Preserve the queue's fallback without inventing an agent confirmation on the anchor.
      record.stopReason ??= 'end_turn'
    }
    this.bump(record, { touchTime: true, immediate: true })
    this.settleIdleOrHibernate(record)
    return this.persist(id)
  }

  private async prompt(id: string, text: string): Promise<void> {
    const record = this.recordOf(id)
    if (this.isTurnActive(record)) {
      throw new AcpError('prompt', 'this conversation is already running')
    }
    const trimmed = text.trim()
    if (trimmed === '') throw new AcpError('prompt', 'the prompt is empty')

    const process = await this.ensureLiveRuntime(record)
    this.assertAcpOwner(id)
    if (this.disposal !== undefined || this.records.get(id) !== record || this.runtimes.get(id) !== process) {
      throw new AcpError('session', 'the ACP session disconnected before sending the prompt')
    }
    if (this.isTurnActive(record, process)) {
      throw new AcpError('prompt', 'this conversation is already running')
    }
    const hadUser = record.entries.some(entry => entry.kind === 'user')
    record.entries.push({ id: newId(), at: Date.now(), kind: 'user', text: trimmed })
    if (!hadUser && !record.titlePinned) record.title = firstLine(trimmed)
    await this.beginPromptTurn(record, process, trimmed)
  }

  private serializeSteer<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.steerQueues.get(id) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(work)
    const tail = run.then(() => undefined, () => undefined)
    this.steerQueues.set(id, tail)
    void tail.finally(() => {
      if (this.steerQueues.get(id) === tail) this.steerQueues.delete(id)
    })
    return run
  }

  private steer(id: string, text: string): Promise<void> {
    return this.serializeSteer(id, async () => {
      this.assertOpen()
      const record = this.recordOf(id)
      const trimmed = text.trim()
      if (trimmed === '') throw new AcpError('prompt', 'the prompt is empty')

      if (record.status === 'starting' || this.starts.has(id) || this.waking.has(id)) {
        throw new AcpError('session', 'cannot steer while this conversation is starting')
      }
      if (this.cancelling.has(id)) {
        throw new AcpError('session', 'cannot steer while this turn is cancelling')
      }
      if (hasPendingPermission(record)) {
        throw new AcpError('session', 'answer the pending permission request before steering')
      }
      if (this.autonomousTurns.has(id)) {
        throw new AcpError('session', 'cannot steer an autonomous turn without an active prompt')
      }

      const process = this.runtimes.get(id)
      const supportsSteer = process?.canSteer ?? record.canSteer
      if (supportsSteer !== true) {
        throw new AcpError('prompt', 'this ACP agent does not support mid-turn steering')
      }

      if (!this.isTurnActive(record, process)) {
        if (record.status === 'idle') {
          await this.prompt(id, trimmed)
          return
        }
        throw new AcpError('session', 'no active turn to steer')
      }

      if (process === undefined || !process.isRunning) {
        const settlement = this.promptSettlements.get(id)
        if (settlement !== undefined) await settlement
        if (
          this.disposal === undefined
          && this.records.get(id) === record
          && !this.isTurnActive(record, this.runtimes.get(id))
          && record.status === 'idle'
          && !this.cancelling.has(id)
          && !hasPendingPermission(record)
        ) {
          await this.prompt(id, trimmed)
          return
        }
        throw new AcpError('session', 'no active ACP prompt to steer')
      }

      const result = await process.steer(trimmed)
      if (this.disposal !== undefined || this.records.get(id) !== record || this.runtimes.get(id) !== process) {
        throw new AcpError('session', 'the ACP session disconnected while steering')
      }

      if (result.outcome === 'injected') {
        this.finishStreaming(record)
        record.entries.push({ id: newId(), at: Date.now(), kind: 'user', text: trimmed, steered: true })
        this.bump(record, { touchTime: true, immediate: true })
        await this.persist(id)
        return
      }

      if (result.outcome === 'promptRequired') {
        if (process.isRunning) {
          // Allow a prompt response from the same stdout chunk to settle its microtask.
          await Promise.resolve()
        }
        if (!process.isRunning) {
          const settlement = this.promptSettlements.get(id)
          if (settlement !== undefined) await settlement
        }
        if (
          this.disposal === undefined
          && this.records.get(id) === record
          && this.runtimes.get(id) === process
          && !this.isTurnActive(record, process)
          && record.status === 'idle'
          && !this.cancelling.has(id)
          && !hasPendingPermission(record)
        ) {
          await this.prompt(id, trimmed)
          return
        }
        const detail = result.reason !== undefined ? ` (${result.reason})` : ''
        throw new AcpError('session', `ACP agent cannot accept steering right now${detail}`)
      }

      if (result.outcome === 'startedNewTurn') {
        if (process.isRunning) {
          this.finishStreaming(record)
          record.entries.push({ id: newId(), at: Date.now(), kind: 'user', text: trimmed, steered: true })
          this.bump(record, { touchTime: true, immediate: true })
          await this.persist(id)
          return
        }
        const settlement = this.promptSettlements.get(id)
        if (settlement !== undefined) await settlement
        if (this.disposal !== undefined || this.records.get(id) !== record || this.runtimes.get(id) !== process) {
          return
        }
        this.clearIdleTimer(id)
        const turnId = newId()
        record.entries.push({ id: turnId, at: Date.now(), kind: 'user', text: trimmed })
        record.status = 'running'
        record.lastError = undefined
        record.stopReason = undefined
        this.cancelling.delete(id)
        this.autonomousTurns.set(id, { turnId, origin: 'acp' })
        this.bump(record, { touchTime: true, immediate: true })
        this.scheduleAutonomousQuietSettle(record)
        await this.persist(id)
        return
      }

      throw new AcpError('prompt', result.reason ?? 'ACP steering failed')
    })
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

    const settlement = process.prompt(trimmed, timeoutMs).then(async stopReason => {
      if (this.runtimes.get(id) !== process) return
      const cancelled = this.cancelling.delete(id)
      process.cancelPermissions()
      this.cancelPendingPermissions(record)
      record.stopReason = cancelled ? 'cancelled' : stopReason
      record.status = 'idle'
      this.finishStreaming(record)
      this.finishTurn(record)
      this.bump(record, { touchTime: true, immediate: true })
      this.settleIdleOrHibernate(record)
      await this.persist(id)
    }).catch(async error => {
      if (this.runtimes.get(id) !== process) return
      this.cancelling.delete(id)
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
    }).finally(() => {
      if (this.promptSettlements.get(id) === settlement) this.promptSettlements.delete(id)
    })
    this.promptSettlements.set(id, settlement)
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
    const auto = this.autonomousTurns.get(id)
    if (auto !== undefined && record.status === 'running') {
      try {
        auto.onCancel?.()
      } catch {
        // Companion cancellation hook must not break turn cancellation.
      }
      if (auto.origin === 'companion') {
        if (auto.onCancel !== undefined && !force && !this.cancelling.has(id)) {
          this.cancelling.add(id)
          this.cancelPendingPermissions(record)
          this.bump(record, { touchTime: false, immediate: true })
          void this.persist(id)
          return
        }
        this.clearAutonomousTurn(id)
        this.cancelling.delete(id)
        this.clearIdleTimer(id)
        this.cancelPendingPermissions(record)
        record.stopReason = 'cancelled'
        record.status = 'idle'
        this.finishStreaming(record)
        this.finishTurn(record)
        this.bump(record, { touchTime: true, immediate: true })
        if (force) void this.stopRuntime(id, { forceKill: true })
        else this.settleIdleOrHibernate(record)
        void this.persist(id)
        return
      }
      // Active unsolicited `acp:autonomous` turn on a live ACP child process.
      if (force || this.cancelling.has(id)) {
        this.clearAutonomousTurn(id)
        this.cancelling.delete(id)
        this.clearIdleTimer(id)
        this.cancelPendingPermissions(record)
        record.stopReason = 'cancelled'
        record.status = 'idle'
        this.finishStreaming(record)
        this.finishTurn(record)
        this.bump(record, { touchTime: true, immediate: true })
        void this.stopRuntime(id, { forceKill: true })
        void this.persist(id)
        return
      }
      this.cancelling.add(id)
      process?.cancel(true)
      this.cancelPendingPermissions(record)
      this.bump(record, { touchTime: false, immediate: true })
      void this.persist(id)
      if (auto.quietTimer !== undefined) clearTimeout(auto.quietTimer)
      const cancelGraceMs = Math.min(this.autonomousQuietMs, 250)
      auto.quietTimer = setTimeout(() => {
        auto.quietTimer = undefined
        this.settleAcpAutonomousTurn(record, { stopReason: 'cancelled' })
      }, cancelGraceMs)
      auto.quietTimer.unref?.()
      return
    }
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
      void this.stopRuntime(id, { forceKill: true })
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
    if (this.isTurnActive(record)) {
      throw new AcpError('configuration', 'cannot change configuration while a turn is running')
    }
    const process = await this.ensureLiveRuntime(record)
    if (this.disposal !== undefined || this.records.get(id) !== record || this.runtimes.get(id) !== process) {
      throw new AcpError('session', 'the ACP session disconnected while applying configuration')
    }
    if (this.isTurnActive(record, process)) {
      throw new AcpError('configuration', 'cannot change configuration while a turn is running')
    }
    const option = process.configOptions.find(candidate => candidate.id === optionId)
    if (option === undefined) {
      if (!this.isTurnActive(record, process)) record.status = 'idle'
      this.bump(record, { touchTime: false, immediate: true })
      this.settleIdleOrHibernate(record)
      throw new AcpError('configuration', `unknown configuration option "${optionId}"`)
    }
    try {
      await process.setConfigOption(optionId, value)
      if (this.runtimes.get(id) !== process) {
        throw new AcpError('session', 'the ACP session disconnected while applying configuration')
      }
      record.configOptions = cloneConfigOptions(process.configOptions)
      if (!this.isTurnActive(record, process)) record.status = 'idle'
      this.bump(record, { touchTime: false, immediate: true })
      this.settleIdleOrHibernate(record)
      await this.persist(id)
    } catch (error) {
      if (this.runtimes.get(id) === process && record.status === 'starting') {
        record.status = 'idle'
        this.bump(record, { touchTime: false, immediate: true })
        this.settleIdleOrHibernate(record)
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
    if (this.autonomousTurns.get(id)?.origin === 'acp') {
      this.scheduleAutonomousQuietSettle(record)
    }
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
    const hadAutonomous = this.autonomousTurns.has(id)
    this.clearAutonomousTurn(id)
    const hadStart = this.starts.has(id)
    const hadRuntime = this.runtimes.has(id)
    if (!hadStart && !hadRuntime && !hadAutonomous) return
    if (hadStart) this.startCancelled.add(id)
    this.cancelPendingPermissions(record)
    this.finishStreaming(record)
    if (record.status === 'running' || (hadStart && openTurn(record) !== undefined)) {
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
    record.canSteer = undefined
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
    this.clearCheckpoint(id)
    for (const [process, sourceId] of this.unverifiedStops) {
      if (sourceId === id) this.unverifiedStops.delete(process)
    }
    this.clearAutonomousTurn(id)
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
    this.clearAutonomousTurn(record.id)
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

  private openAcpAutonomousTurn(
    record: ConversationRecord,
    meta: { readonly source: string; readonly trigger?: string; readonly summary: string },
  ): void {
    const id = record.id
    if (this.autonomousTurns.has(id) || record.status === 'running' || record.status === 'starting') return
    this.clearIdleTimer(id)
    const turnId = newId()
    record.entries.push({
      id: turnId,
      at: Date.now(),
      kind: 'wake',
      source: meta.source,
      ...meta.trigger === undefined ? {} : { trigger: meta.trigger },
      summary: meta.summary,
    })
    record.status = 'running'
    record.lastError = undefined
    record.stopReason = undefined
    this.cancelling.delete(id)
    this.autonomousTurns.set(id, { turnId, origin: 'acp' })
    this.bump(record, { touchTime: true, immediate: true })
    void this.persist(id)
  }

  private settleAcpAutonomousTurn(
    record: ConversationRecord,
    outcome: AcpAutonomousTurnOutcome | 'quiet',
  ): void {
    const id = record.id
    const active = this.autonomousTurns.get(id)
    if (active === undefined || active.origin !== 'acp' || this.records.get(id) !== record) return
    void this.settleAutonomousTurn(record, outcome)
  }

  private scheduleAutonomousQuietSettle(record: ConversationRecord): void {
    const id = record.id
    const active = this.autonomousTurns.get(id)
    if (active === undefined || active.origin !== 'acp' || this.disposal !== undefined || record.status !== 'running') {
      return
    }
    if (active.quietTimer !== undefined) {
      clearTimeout(active.quietTimer)
      active.quietTimer = undefined
    }
    if (record.entries.some(entry => entry.kind === 'permission' && entry.status === 'pending')) {
      return
    }
    const anchorIdx = record.entries.findIndex(entry => entry.id === active.turnId)
    if (anchorIdx >= 0) {
      for (let i = anchorIdx + 1; i < record.entries.length; i += 1) {
        const entry = record.entries[i]!
        if (entry.kind === 'tool' && (entry.status === 'pending' || entry.status === 'in_progress')) {
          return
        }
      }
    }
    const delayMs = this.cancelling.has(id) ? Math.min(this.autonomousQuietMs, 250) : this.autonomousQuietMs
    active.quietTimer = setTimeout(() => {
      active.quietTimer = undefined
      if (this.disposal !== undefined || this.records.get(id) !== record) return
      this.settleAcpAutonomousTurn(record, 'quiet')
    }, delayMs)
    active.quietTimer.unref?.()
  }

  private isAutonomousContentUpdate(kind: string, update: Record<string, unknown>): boolean {
    switch (kind) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const text = textOf(update.content, false)
        return text !== undefined && text !== ''
      }
      case 'tool_call':
      case 'tool_call_update':
        return typeof update.toolCallId === 'string' && update.toolCallId !== ''
      case 'plan':
        return true
      default:
        return false
    }
  }

  private handleLiveNotification(
    record: ConversationRecord,
    process: AcpSessionProcess,
    method: string,
    params: unknown,
  ): void {
    if (method === 'session/autonomous_start' || method === 'session/wake') {
      if (!process.isRunning && !this.autonomousTurns.has(record.id) && record.status !== 'running' && record.status !== 'starting') {
        const data = isRecord(params) ? params : undefined
        const source = typeof data?.source === 'string' && data.source.trim() !== '' ? data.source.trim() : 'acp:autonomous'
        const trigger = typeof data?.trigger === 'string' && data.trigger.trim() !== '' ? data.trigger.trim() : undefined
        const summary = typeof data?.summary === 'string' ? data.summary.trim() : ''
        this.openAcpAutonomousTurn(record, { source, ...trigger === undefined ? {} : { trigger }, summary })
        this.scheduleAutonomousQuietSettle(record)
      }
    } else if (method === 'session/autonomous_end') {
      if (this.autonomousTurns.get(record.id)?.origin === 'acp') {
        const data = isRecord(params) ? params : undefined
        const stopReason = typeof data?.stopReason === 'string' ? data.stopReason : undefined
        const error = typeof data?.error === 'string' ? data.error : undefined
        const errorCode = typeof data?.errorCode === 'string' ? data.errorCode : undefined
        this.settleAcpAutonomousTurn(record, {
          stopReason,
          ...error === undefined ? {} : { error },
          ...errorCode === undefined ? {} : { errorCode },
        })
      }
    }
    this.emitExtension(record.profileId, {
      kind: 'notification',
      conversationId: record.id,
      profileId: record.profileId,
      cwd: record.cwd,
      ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
      method,
      params,
    })
  }

  private handleLivePermission(
    record: ConversationRecord,
    process: AcpSessionProcess,
    profile: ProfileConfig,
    request: AcpPermissionRequest,
  ): boolean {
    if (process.isRunning) {
      this.addPermission(record, process, request, this.sessionPermissionOf(profile))
      return true
    }
    const existingAuto = this.autonomousTurns.get(record.id)
    if (existingAuto?.origin === 'acp') {
      if (existingAuto.quietTimer !== undefined) {
        clearTimeout(existingAuto.quietTimer)
        existingAuto.quietTimer = undefined
      }
      this.addPermission(record, process, request, this.sessionPermissionOf(profile))
      this.scheduleAutonomousQuietSettle(record)
      return true
    }
    if (
      record.status === 'idle'
      && !this.starts.has(record.id)
      && !this.waking.has(record.id)
      && existingAuto === undefined
    ) {
      this.openAcpAutonomousTurn(record, { source: 'acp:autonomous', summary: '' })
      this.addPermission(record, process, request, this.sessionPermissionOf(profile))
      this.scheduleAutonomousQuietSettle(record)
      return true
    }
    return false
  }

  private handleLiveUpdate(
    record: ConversationRecord,
    process: AcpSessionProcess,
    update: Record<string, unknown>,
    topMeta?: Record<string, unknown>,
  ): void {
    const kind = update.sessionUpdate
    if (typeof kind !== 'string') return
    const extMeta = isRecord(update._meta) ? update._meta : topMeta

    if (kind === 'autonomous_turn_start' || kind === 'wake_turn_start') {
      if (!process.isRunning && !this.autonomousTurns.has(record.id) && record.status !== 'running' && record.status !== 'starting') {
        const source = typeof update.source === 'string' && update.source.trim() !== '' ? update.source.trim() : 'acp:autonomous'
        const trigger = typeof update.trigger === 'string' && update.trigger.trim() !== '' ? update.trigger.trim() : undefined
        const summary = typeof update.summary === 'string' ? update.summary.trim() : ''
        this.openAcpAutonomousTurn(record, { source, ...trigger === undefined ? {} : { trigger }, summary })
        this.scheduleAutonomousQuietSettle(record)
      }
      this.emitExtension(record.profileId, {
        kind: 'session_update',
        conversationId: record.id,
        profileId: record.profileId,
        cwd: record.cwd,
        ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
        unhandled: true,
        sessionUpdate: kind,
        update,
        ...extMeta === undefined ? {} : { meta: extMeta },
      })
      return
    }

    if (kind === 'autonomous_turn_end' || kind === 'wake_turn_end') {
      if (this.autonomousTurns.get(record.id)?.origin === 'acp') {
        const stopReason = typeof update.stopReason === 'string' ? update.stopReason : undefined
        const error = typeof update.error === 'string' ? update.error : undefined
        const errorCode = typeof update.errorCode === 'string' ? update.errorCode : undefined
        this.settleAcpAutonomousTurn(record, {
          stopReason,
          ...error === undefined ? {} : { error },
          ...errorCode === undefined ? {} : { errorCode },
        })
      }
      this.emitExtension(record.profileId, {
        kind: 'session_update',
        conversationId: record.id,
        profileId: record.profileId,
        cwd: record.cwd,
        ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
        unhandled: true,
        sessionUpdate: kind,
        update,
        ...extMeta === undefined ? {} : { meta: extMeta },
      })
      return
    }

    if (
      !process.isRunning
      && !this.autonomousTurns.has(record.id)
      && record.status !== 'running'
      && record.status !== 'starting'
      && this.isAutonomousContentUpdate(kind, update)
    ) {
      const trigger = typeof extMeta?.trigger === 'string' && extMeta.trigger.trim() !== ''
        ? extMeta.trigger.trim()
        : undefined
      const summary = typeof extMeta?.summary === 'string' ? extMeta.summary.trim() : ''
      this.openAcpAutonomousTurn(record, {
        source: 'acp:autonomous',
        ...trigger === undefined ? {} : { trigger },
        summary,
      })
    }

    const handled = this.applyUpdate(record, update)
    if (this.autonomousTurns.get(record.id)?.origin === 'acp') {
      this.scheduleAutonomousQuietSettle(record)
    }

    if (!handled) {
      this.emitExtension(record.profileId, {
        kind: 'session_update',
        conversationId: record.id,
        profileId: record.profileId,
        cwd: record.cwd,
        ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
        unhandled: true,
        sessionUpdate: kind,
        update,
        ...extMeta === undefined ? {} : { meta: extMeta },
      })
    } else if (extMeta !== undefined) {
      this.emitExtension(record.profileId, {
        kind: 'session_update',
        conversationId: record.id,
        profileId: record.profileId,
        cwd: record.cwd,
        ...record.acpSessionId === undefined ? {} : { acpSessionId: record.acpSessionId },
        unhandled: false,
        sessionUpdate: kind,
        update,
        meta: extMeta,
      })
    }
  }

  private applyUpdate(record: ConversationRecord, update: Record<string, unknown>): boolean {
    const kind = update.sessionUpdate
    if (typeof kind !== 'string') return false
    switch (kind) {
      case 'agent_message_chunk': {
        const text = textOf(update.content, false)
        if (text === undefined || text === '') return true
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
            ...text.length > TEXT_LIMIT ? { truncated: true } : {},
            ...messageId === undefined ? {} : { messageId },
            streaming: true,
          }
          record.entries.push(created)
          this.bumpEntries(record, [...sealed, created.id], { immediate: false })
        }
        return true
      }
      case 'agent_thought_chunk': {
        const text = textOf(update.content, false)
        if (text === undefined || text === '') return true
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
            ...text.length > TEXT_LIMIT ? { truncated: true } : {},
            streaming: true,
          }
          record.entries.push(created)
          this.bumpEntries(record, [...sealed, created.id], { immediate: false })
        }
        return true
      }
      case 'tool_call':
      case 'tool_call_update': {
        const toolCallId = typeof update.toolCallId === 'string' && update.toolCallId !== '' ? update.toolCallId : undefined
        if (toolCallId === undefined) return true
        const fields = extractToolFields(update)
        const nextStatus = toolStatus(update.status)
        const index = findTurnEntryIndex(record, entry => entry.kind === 'tool' && entry.toolCallId === toolCallId)
        const existing = record.entries[index]
        if (existing !== undefined && existing.kind === 'tool') {
          if (fields.truncated) existing.truncated = true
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
            ...fields.truncated ? { truncated: true } : {},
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
        return true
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
        const index = findTurnEntryIndex(record, entry => entry.kind === 'plan')
        const plan = { id: record.entries[index]?.id ?? newId(), at: Date.now(), kind: 'plan' as const, entries }
        if (index >= 0 && index !== record.entries.length - 1) {
          // A delta replaces entries in place. Publish the new order when a snapshot moves.
          record.entries.splice(index, 1)
          record.entries.push(plan)
          this.bump(record, { touchTime: false, immediate: true, catalog: false })
        } else {
          if (index < 0) record.entries.push(plan)
          else record.entries[index] = plan
          this.bumpEntries(record, [plan.id], { immediate: true })
        }
        return true
      }
      case 'config_option_update': {
        const options = parseConfigOptions(update.configOptions)
        if (options.length > 0) {
          record.configOptions = cloneConfigOptions(options)
          this.bump(record, { touchTime: false, immediate: true, catalog: false })
          void this.persist(record.id)
        }
        return true
      }
      case 'current_mode_update': {
        const mode = typeof update.currentModeId === 'string' ? update.currentModeId : undefined
        if (mode === undefined) return true
        record.configOptions = record.configOptions.map(option =>
          option.id === 'mode' || option.category === 'mode' ? { ...option, currentValue: mode } : option)
        this.bump(record, { touchTime: false, immediate: true, catalog: false })
        void this.persist(record.id)
        return true
      }
      case 'usage_update': {
        const parsed = readUsage(update)
        if (parsed !== undefined) {
          record.usage = parsed
          this.bump(record, { touchTime: false, immediate: true, catalog: false })
        }
        return true
      }
      case 'session_info_update': {
        if (!record.titlePinned && typeof update.title === 'string' && update.title.trim() !== '') {
          record.title = truncateSafe(update.title.trim(), TITLE_LIMIT)
          this.bump(record, { touchTime: false, immediate: true, catalog: true })
        }
        return true
      }
      default:
        return false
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

  private finishTurn(record: ConversationRecord, reason = record.status === 'error' ? 'error' : record.stopReason): void {
    const anchor = openTurn(record)
    if (!anchor) return
    anchor.endedAt = Date.now()
    if (reason) anchor.stopReason = reason
    if (record.usage !== undefined) {
      anchor.turnUsage = {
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
    this.checkpoint(record)
    this.emit({ kind: 'conversation', id: record.id, immediate: options.immediate })
  }

  private bumpEntries(
    record: ConversationRecord,
    entryIds: readonly string[],
    options: { readonly immediate: boolean },
  ): void {
    record.revision += 1
    this.checkpoint(record)
    this.emit({ kind: 'entries', id: record.id, entryIds, immediate: options.immediate })
  }

  // Bound lost work on interrupted long turns without writing every token to the transcript table.
  private checkpoint(record: ConversationRecord): void {
    const { id } = record
    if (this.disposal || !this.table || this.checkpoints.has(id) || record.takeover) return
    const timer = setTimeout(() => { void this.persist(id) }, 1_000)
    timer.unref?.()
    this.checkpoints.set(id, timer)
  }

  private clearCheckpoint(id: string): void {
    clearTimeout(this.checkpoints.get(id))
    this.checkpoints.delete(id)
  }

  private persist(id: string): Promise<void> {
    this.clearCheckpoint(id)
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
