/**
 * Persistent live runtime settings and ACP agent registry for `dsh-acp-agents`.
 *
 * Stores graphical detail-page overrides, enabled/disabled toggles, custom or
 * edited ACP agent definitions, and baseline tombstones in the dedicated
 * `acp_settings` storage domain (`version: 1`, `layout: 'single'`, key
 * `'overrides'`) layered over the read-only `cordis.patch.yml` baseline config.
 * All updates validate strictly and apply live in memory without restarting
 * the Host or killing active ACP children.
 *
 * @module @miorin/dsh-acp-agents/runtime-settings
 */

import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { Domain, DomainFacility, DomainSpec, DomainTableSpec, KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  MAX_TIMER_DELAY_MS,
  PROFILE_ID_PATTERN,
  parseMcpServers,
  parseProfileConfig,
  type AcpAgentsConfig,
  type PermissionPolicy,
  type ProfileConfig,
  type SessionPermissionPolicy,
} from './config.js'
import { ACP_PRESETS } from './presets.js'
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_IDLE_TIMEOUT_MS,
  type AcpConfigValue,
  type AcpEffectiveSettingsView,
  type AcpMcpServerConfig,
  type AcpPresetView,
  type AcpProfileDefinitionView,
  type AcpProfileSettingsView,
} from './session-protocol.js'

const OVERRIDES_KEY = 'overrides'
const ALLOWED_TOP_KEYS = new Set([
  'reset',
  'sessions',
  'collapsedNewButton',
  'deleteRemoteOnReleaseOrArchive',
  'sessionIdleTimeoutMs',
  'mcpServers',
  'profiles',
  'upsertProfile',
  'deleteProfile',
  'restoreProfile',
])
const ALLOWED_PROFILE_KEYS = new Set(['enabled', 'permission', 'sessionPermission', 'idleTimeoutMs'])

const storedConfigValueSchema = z.union([z.string().min(1), z.boolean()])

const storedMcpServerSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('stdio'),
    name: z.string().min(1),
    command: z.string().min(1),
    args: z.array(z.string()),
    env: z.record(z.string(), z.string()),
  }),
  z.object({
    type: z.literal('http'),
    name: z.string().min(1),
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()),
  }),
  z.object({
    type: z.literal('sse'),
    name: z.string().min(1),
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()),
  }),
])

const storedProfileOverridesSchema = z.object({
  enabled: z.boolean().optional(),
  permission: z.enum(['reject', 'allow']).optional(),
  sessionPermission: z.enum(['ask', 'allow', 'reject']).optional(),
  idleTimeoutMs: z.number().int().min(0).max(MAX_IDLE_TIMEOUT_MS).optional(),
})

const storedProfileDefinitionSchema = z.object({
  id: z.string().regex(PROFILE_ID_PATTERN),
  label: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()),
  sessionOptions: z.record(z.string(), storedConfigValueSchema),
  mcpServers: z.array(storedMcpServerSchema).optional(),
  permission: z.enum(['reject', 'allow']),
  sessionPermission: z.enum(['ask', 'allow', 'reject']).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  modelConfigId: z.string().min(1).optional(),
  effortConfigId: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(0).optional(),
  idleTimeoutMs: z.number().int().min(0).max(MAX_TIMER_DELAY_MS).optional(),
  teardownMode: z.enum(['kill', 'detach']).optional(),
  enabled: z.boolean().optional(),
  presetId: z.string().min(1).optional(),
})

const storedOverridesSchema = z.object({
  sessions: z.boolean().optional(),
  collapsedNewButton: z.boolean().optional(),
  deleteRemoteOnReleaseOrArchive: z.boolean().optional(),
  sessionIdleTimeoutMs: z.number().int().min(0).max(MAX_IDLE_TIMEOUT_MS).optional(),
  mcpServers: z.array(storedMcpServerSchema).optional(),
  profiles: z.record(z.string(), storedProfileOverridesSchema).optional(),
  customProfiles: z.record(z.string(), storedProfileDefinitionSchema).optional(),
  removedProfiles: z.array(z.string().regex(PROFILE_ID_PATTERN)).optional(),
})

/** Persisted lightweight per-profile runtime overrides. */
export type StoredProfileOverrides = z.infer<typeof storedProfileOverridesSchema>

/** Persisted full user-created or UI-edited ACP agent definition. */
export type StoredProfileDefinition = z.infer<typeof storedProfileDefinitionSchema>

/** Persisted settings overrides stored under key `'overrides'`. */
export type StoredSettingsOverrides = z.infer<typeof storedOverridesSchema>

/** Effective managed profile entry combining baseline config and persisted overrides. */
export interface ManagedProfileEntry {
  readonly profile: ProfileConfig
  readonly enabled: boolean
  readonly source: 'baseline' | 'custom'
  readonly edited: boolean
  readonly presetId?: string
  readonly baseline?: ProfileConfig
}

const settingsTable: DomainTableSpec<string, StoredSettingsOverrides> = {
  valueSchema: storedOverridesSchema,
}

/** Storage domain owned by `dsh-acp-agents` runtime detail-page settings. */
export const acpSettingsDomain = {
  name: 'acp_settings',
  version: 1,
  layout: 'single',
  tables: {
    settings: settingsTable,
  },
} as const satisfies DomainSpec

/** Raised when a `POST /api/acp-agents/settings` payload fails validation. */
export class AcpSettingsValidationError extends Error {
  readonly code = 'invalid-settings'

  constructor(message: string) {
    super(message)
    this.name = 'AcpSettingsValidationError'
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type MutableMcpServer = z.infer<typeof storedMcpServerSchema>

function cloneMcpServer(server: AcpMcpServerConfig): MutableMcpServer {
  if (server.type === 'stdio') {
    return {
      type: 'stdio',
      name: server.name,
      command: server.command,
      args: [...server.args],
      env: { ...server.env },
    }
  }
  return {
    type: server.type,
    name: server.name,
    url: server.url,
    headers: { ...server.headers },
  }
}

/** Whether two MCP server lists match in order and every field. */
export function sameMcpServers(
  a: readonly AcpMcpServerConfig[] | undefined,
  b: readonly AcpMcpServerConfig[] | undefined,
): boolean {
  const listA = a ?? []
  const listB = b ?? []
  if (listA.length !== listB.length) return false
  return listA.every((left, index) => {
    const right = listB[index]
    if (right === undefined || left.type !== right.type || left.name !== right.name) return false
    if (left.type === 'stdio' && right.type === 'stdio') {
      return left.command === right.command
        && left.args.length === right.args.length
        && left.args.every((arg, argIdx) => arg === right.args[argIdx])
        && sameStringRecord(left.env, right.env)
    }
    if (left.type !== 'stdio' && right.type !== 'stdio') {
      return left.url === right.url && sameStringRecord(left.headers, right.headers)
    }
    return false
  })
}

function cloneProfileDefinition(source: StoredProfileDefinition): StoredProfileDefinition {
  return {
    id: source.id,
    label: source.label,
    command: source.command,
    args: [...source.args],
    env: { ...source.env },
    sessionOptions: { ...source.sessionOptions },
    ...source.mcpServers === undefined ? {} : { mcpServers: source.mcpServers.map(cloneMcpServer) },
    permission: source.permission,
    ...source.sessionPermission === undefined ? {} : { sessionPermission: source.sessionPermission },
    ...source.model === undefined ? {} : { model: source.model },
    ...source.effort === undefined ? {} : { effort: source.effort },
    ...source.modelConfigId === undefined ? {} : { modelConfigId: source.modelConfigId },
    ...source.effortConfigId === undefined ? {} : { effortConfigId: source.effortConfigId },
    ...source.timeoutMs === undefined ? {} : { timeoutMs: source.timeoutMs },
    ...source.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: source.idleTimeoutMs },
    ...source.teardownMode === undefined ? {} : { teardownMode: source.teardownMode },
    ...source.enabled === undefined ? {} : { enabled: source.enabled },
    ...source.presetId === undefined ? {} : { presetId: source.presetId },
  }
}

function profileConfigToView(profile: ProfileConfig): AcpProfileDefinitionView {
  return {
    id: profile.id,
    label: profile.label,
    command: profile.command,
    args: [...profile.args],
    env: { ...profile.env },
    sessionOptions: { ...profile.sessionOptions },
    ...profile.mcpServers === undefined ? {} : { mcpServers: profile.mcpServers.map(cloneMcpServer) },
    permission: profile.permission,
    ...profile.sessionPermission === undefined ? {} : { sessionPermission: profile.sessionPermission },
    ...profile.model === undefined ? {} : { model: profile.model },
    ...profile.effort === undefined ? {} : { effort: profile.effort },
    ...profile.modelConfigId === undefined ? {} : { modelConfigId: profile.modelConfigId },
    ...profile.effortConfigId === undefined ? {} : { effortConfigId: profile.effortConfigId },
    ...profile.timeoutMs === undefined ? {} : { timeoutMs: profile.timeoutMs },
    ...profile.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: profile.idleTimeoutMs },
    ...profile.teardownMode === undefined ? {} : { teardownMode: profile.teardownMode },
  }
}

function storedToProfileConfig(stored: StoredProfileDefinition): ProfileConfig {
  return {
    id: stored.id,
    label: stored.label,
    command: stored.command,
    args: [...stored.args],
    env: { ...stored.env },
    sessionOptions: { ...stored.sessionOptions },
    ...stored.mcpServers === undefined ? {} : { mcpServers: stored.mcpServers.map(cloneMcpServer) },
    permission: stored.permission,
    ...stored.sessionPermission === undefined ? {} : { sessionPermission: stored.sessionPermission },
    ...stored.model === undefined ? {} : { model: stored.model },
    ...stored.effort === undefined ? {} : { effort: stored.effort },
    ...stored.modelConfigId === undefined ? {} : { modelConfigId: stored.modelConfigId },
    ...stored.effortConfigId === undefined ? {} : { effortConfigId: stored.effortConfigId },
    ...stored.timeoutMs === undefined ? {} : { timeoutMs: stored.timeoutMs },
    ...stored.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: stored.idleTimeoutMs },
    ...stored.teardownMode === undefined ? {} : { teardownMode: stored.teardownMode },
  }
}

function sameStringRecord(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  return keysA.every(key => Object.prototype.hasOwnProperty.call(b, key) && a[key] === b[key])
}

function sameConfigValueRecord(
  a: Readonly<Record<string, AcpConfigValue>>,
  b: Readonly<Record<string, AcpConfigValue>>,
): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  return keysA.every(key => Object.prototype.hasOwnProperty.call(b, key) && a[key] === b[key])
}

function sameCoreProfileFields(a: ProfileConfig, b: ProfileConfig): boolean {
  return a.id === b.id
    && a.label === b.label
    && a.command === b.command
    && a.args.length === b.args.length
    && a.args.every((arg, index) => arg === b.args[index])
    && sameStringRecord(a.env, b.env)
    && sameConfigValueRecord(a.sessionOptions, b.sessionOptions)
    && sameMcpServers(a.mcpServers, b.mcpServers)
    && a.model === b.model
    && a.effort === b.effort
    && a.modelConfigId === b.modelConfigId
    && a.effortConfigId === b.effortConfigId
    && a.timeoutMs === b.timeoutMs
    && a.teardownMode === b.teardownMode
}

/** Whether two resolved profile configs have identical launch/execution fields. */
export function sameProfileLaunchConfig(a: ProfileConfig, b: ProfileConfig): boolean {
  return sameCoreProfileFields(a, b)
}

function cloneOverrides(source: StoredSettingsOverrides): StoredSettingsOverrides {
  const profiles: Record<string, StoredProfileOverrides> = {}
  if (source.profiles !== undefined) {
    for (const [id, entry] of Object.entries(source.profiles)) {
      profiles[id] = { ...entry }
    }
  }
  const customProfiles: Record<string, StoredProfileDefinition> = {}
  if (source.customProfiles !== undefined) {
    for (const [id, entry] of Object.entries(source.customProfiles)) {
      customProfiles[id] = cloneProfileDefinition(entry)
    }
  }
  const removedProfiles = source.removedProfiles !== undefined ? [...source.removedProfiles] : undefined
  return {
    ...source.sessions === undefined ? {} : { sessions: source.sessions },
    ...source.collapsedNewButton === undefined ? {} : { collapsedNewButton: source.collapsedNewButton },
    ...source.deleteRemoteOnReleaseOrArchive === undefined ? {} : { deleteRemoteOnReleaseOrArchive: source.deleteRemoteOnReleaseOrArchive },
    ...source.sessionIdleTimeoutMs === undefined ? {} : { sessionIdleTimeoutMs: source.sessionIdleTimeoutMs },
    ...source.mcpServers === undefined ? {} : { mcpServers: source.mcpServers.map(cloneMcpServer) },
    ...Object.keys(profiles).length === 0 ? {} : { profiles },
    ...Object.keys(customProfiles).length === 0 ? {} : { customProfiles },
    ...removedProfiles === undefined || removedProfiles.length === 0 ? {} : { removedProfiles },
  }
}

function hasAnyProfileOverride(entry: StoredProfileOverrides): boolean {
  return entry.enabled !== undefined
    || entry.permission !== undefined
    || entry.sessionPermission !== undefined
    || entry.idleTimeoutMs !== undefined
}

function hasAnyOverride(overrides: StoredSettingsOverrides): boolean {
  if (overrides.sessions !== undefined) return true
  if (overrides.collapsedNewButton !== undefined) return true
  if (overrides.deleteRemoteOnReleaseOrArchive !== undefined) return true
  if (overrides.sessionIdleTimeoutMs !== undefined) return true
  if (overrides.mcpServers !== undefined) return true
  if (overrides.customProfiles !== undefined && Object.keys(overrides.customProfiles).length > 0) return true
  if (overrides.removedProfiles !== undefined && overrides.removedProfiles.length > 0) return true
  if (overrides.profiles !== undefined) {
    for (const entry of Object.values(overrides.profiles)) {
      if (hasAnyProfileOverride(entry)) return true
    }
  }
  return false
}

function commandSummaryOf(profile: Pick<ProfileConfig, 'command' | 'args'>): string {
  return profile.args.length === 0 ? profile.command : `${profile.command} ${profile.args.join(' ')}`
}

const PRESET_VIEWS: readonly AcpPresetView[] = Object.freeze(
  ACP_PRESETS.map(preset => Object.freeze({
    id: preset.id,
    label: preset.label,
    command: preset.command,
    args: [...preset.args],
    env: { ...preset.env },
    sessionOptions: { ...preset.sessionOptions },
    permission: preset.permission,
    ...preset.sessionPermission === undefined ? {} : { sessionPermission: preset.sessionPermission },
    ...preset.model === undefined ? {} : { model: preset.model },
    ...preset.effort === undefined ? {} : { effort: preset.effort },
    ...preset.modelConfigId === undefined ? {} : { modelConfigId: preset.modelConfigId },
    ...preset.effortConfigId === undefined ? {} : { effortConfigId: preset.effortConfigId },
    ...preset.timeoutMs === undefined ? {} : { timeoutMs: preset.timeoutMs },
    ...preset.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: preset.idleTimeoutMs },
    ...preset.teardownMode === undefined ? {} : { teardownMode: preset.teardownMode },
    loginHintKey: preset.loginHintKey,
  })),
)

/** Whether a runtime settings change came from initial storage hydration or an explicit patch. */
export type SettingsChangeSource = 'hydrate' | 'patch'

/** Owns live runtime overrides and the dynamic ACP agent registry layered over `cordis.patch.yml`. */
export class AcpRuntimeSettingsStore {
  private readonly profilesById: ReadonlyMap<string, ProfileConfig>
  private readonly listeners = new Set<(source: SettingsChangeSource) => void>()
  private overrides: StoredSettingsOverrides = {}
  private mutatedBeforeStorage = false
  private domain: Domain<typeof acpSettingsDomain> | undefined
  private table: KvTable<string, StoredSettingsOverrides> | undefined
  private storageFork: { dispose(): Promise<void> } | undefined
  private writeChain: Promise<void> = Promise.resolve()
  private disposal: Promise<void> | undefined

  constructor(
    private readonly ctx: Context,
    private readonly config: AcpAgentsConfig,
  ) {
    this.profilesById = new Map(config.profiles.map(profile => [profile.id, profile]))
  }

  private get defaultSessions(): boolean {
    return this.config.sessions !== false
  }

  private get defaultCollapsedNewButton(): boolean {
    return true
  }

  private get defaultDeleteRemoteOnReleaseOrArchive(): boolean {
    return this.config.deleteRemoteOnReleaseOrArchive !== false
  }

  private get defaultSessionIdleTimeoutMs(): number {
    return this.config.sessionIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  }

  private get defaultMcpServers(): readonly AcpMcpServerConfig[] {
    return this.config.mcpServers
  }

  /** Whether interactive multi-turn sessions are currently enabled. */
  sessionsEnabled(): boolean {
    return this.overrides.sessions ?? this.defaultSessions
  }

  /** Whether the collapsed-sidebar top-left "New ACP session" button is enabled. */
  collapsedNewButtonEnabled(): boolean {
    return this.overrides.collapsedNewButton ?? this.defaultCollapsedNewButton
  }

  /** Whether remote ACP sessions should be deleted via `session/delete` after DSH takeover or archive. */
  deleteRemoteOnReleaseOrArchiveEnabled(): boolean {
    return this.overrides.deleteRemoteOnReleaseOrArchive ?? this.defaultDeleteRemoteOnReleaseOrArchive
  }

  /** Effective plugin-level MCP servers forwarded to external ACP agents. */
  globalMcpServers(): readonly AcpMcpServerConfig[] {
    return this.overrides.mcpServers ?? this.defaultMcpServers
  }

  /** Effective idle hibernation timeout in milliseconds (`0` disables hibernation). */
  sessionIdleTimeoutMs(): number {
    return this.overrides.sessionIdleTimeoutMs ?? this.defaultSessionIdleTimeoutMs
  }

  /** Effective delegation permission policy for `profile`. */
  delegationPermissionOf(profile: ProfileConfig): PermissionPolicy {
    const custom = this.overrides.customProfiles?.[profile.id]
    if (custom !== undefined) return custom.permission
    return this.overrides.profiles?.[profile.id]?.permission ?? profile.permission
  }

  /** Effective interactive session permission policy for `profile`. */
  sessionPermissionOf(profile: ProfileConfig): SessionPermissionPolicy {
    const custom = this.overrides.customProfiles?.[profile.id]
    if (custom !== undefined) return custom.sessionPermission ?? 'ask'
    return this.overrides.profiles?.[profile.id]?.sessionPermission ?? profile.sessionPermission ?? 'ask'
  }

  /** Effective idle hibernation timeout in milliseconds for `profile` (`0` disables hibernation). */
  idleTimeoutMsOf(profile: ProfileConfig): number {
    const custom = this.overrides.customProfiles?.[profile.id]
    if (custom !== undefined) return custom.idleTimeoutMs ?? this.sessionIdleTimeoutMs()
    return this.overrides.profiles?.[profile.id]?.idleTimeoutMs
      ?? profile.idleTimeoutMs
      ?? this.sessionIdleTimeoutMs()
  }

  /** All configured ACP profiles (including disabled entries), ordered baseline-first then custom. */
  allProfiles(): readonly ManagedProfileEntry[] {
    return this.resolveManagedProfiles(this.overrides)
  }

  /** Currently enabled ACP profiles driving providers, `ask_acp`, slash commands, and interactive sessions. */
  activeProfiles(): readonly ProfileConfig[] {
    return this.resolveManagedProfiles(this.overrides)
      .filter(entry => entry.enabled)
      .map(entry => entry.profile)
  }

  /** Look up one currently enabled ACP profile by id. */
  activeProfile(id: string): ProfileConfig | undefined {
    const entry = this.resolveManagedProfiles(this.overrides).find(item => item.profile.id === id)
    return entry?.enabled ? entry.profile : undefined
  }

  /** Look up one configured ACP profile entry (enabled or disabled) by id. */
  managedProfile(id: string): ManagedProfileEntry | undefined {
    return this.resolveManagedProfiles(this.overrides).find(item => item.profile.id === id)
  }

  /** Subscribe to live setting and agent-registry changes. */
  subscribe(listener: (source: SettingsChangeSource) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Snapshot effective settings, agent definitions, and pure-data presets. */
  view(): AcpEffectiveSettingsView {
    const managed = this.resolveManagedProfiles(this.overrides)
    const profiles: AcpProfileSettingsView[] = managed.map(entry => {
      const { profile, baseline } = entry
      const defaultPermission: PermissionPolicy = baseline?.permission ?? 'reject'
      const defaultSessionPermission: SessionPermissionPolicy = baseline?.sessionPermission ?? 'ask'
      const defaultIdleTimeoutMs = baseline?.idleTimeoutMs ?? null
      const idleTimeoutMs = profile.idleTimeoutMs ?? null
      return {
        id: profile.id,
        label: profile.label,
        commandSummary: commandSummaryOf(profile),
        enabled: entry.enabled,
        source: entry.source,
        edited: entry.edited,
        ...entry.presetId === undefined ? {} : { presetId: entry.presetId },
        definition: profileConfigToView(profile),
        permission: profile.permission,
        defaultPermission,
        sessionPermission: profile.sessionPermission ?? 'ask',
        defaultSessionPermission,
        idleTimeoutMs,
        defaultIdleTimeoutMs,
      }
    })
    return {
      sessions: this.sessionsEnabled(),
      defaultSessions: this.defaultSessions,
      collapsedNewButton: this.collapsedNewButtonEnabled(),
      defaultCollapsedNewButton: this.defaultCollapsedNewButton,
      deleteRemoteOnReleaseOrArchive: this.deleteRemoteOnReleaseOrArchiveEnabled(),
      defaultDeleteRemoteOnReleaseOrArchive: this.defaultDeleteRemoteOnReleaseOrArchive,
      sessionIdleTimeoutMs: this.sessionIdleTimeoutMs(),
      defaultSessionIdleTimeoutMs: this.defaultSessionIdleTimeoutMs,
      mcpServers: this.globalMcpServers().map(cloneMcpServer),
      defaultMcpServers: this.defaultMcpServers.map(cloneMcpServer),
      hasOverrides: hasAnyOverride(this.overrides),
      profiles,
      presets: PRESET_VIEWS,
    }
  }

  /** Open `acp_settings` storage domain if available, otherwise attach lazily when mounted. */
  async open(): Promise<void> {
    const getService = (this.ctx as { get?: (name: string) => unknown }).get
    const facility = typeof getService === 'function'
      ? getService.call(this.ctx, 'storageDomain') as DomainFacility | undefined
      : undefined
    if (facility !== undefined) {
      await this.attachStorage(facility)
      return
    }
    ;(this.ctx.logger as { debug?: (message: string) => void } | undefined)?.debug?.(
      'acp-agents: storageDomain is unavailable; runtime settings live in memory until it attaches',
    )
    if (typeof this.ctx.inject === 'function') {
      this.storageFork = this.ctx.inject(['storageDomain'], scope => {
        const detach = async (): Promise<void> => {
          await this.writeChain.catch(() => {})
          const current = this.domain
          this.domain = undefined
          this.table = undefined
          await current?.close().catch(() => {})
        }
        if (typeof scope.effect === 'function') {
          scope.effect(() => {
            void this.attachStorage(scope.storageDomain)
            return detach
          }, 'acp-agents: runtime settings storage')
        } else {
          void this.attachStorage(scope.storageDomain)
        }
      })
    }
  }

  /** Flush pending persistence and close the storage domain. */
  dispose(): Promise<void> {
    this.disposal ??= Promise.resolve().then(async () => {
      await this.writeChain.catch(() => {})
      await this.storageFork?.dispose().catch(() => {})
      this.storageFork = undefined
      const current = this.domain
      this.domain = undefined
      this.table = undefined
      await current?.close().catch(() => {})
      this.listeners.clear()
    })
    return this.disposal
  }

  /** Validate, persist, and apply a partial settings or agent-registry patch atomically. */
  async applyPatch(raw: unknown): Promise<AcpEffectiveSettingsView> {
    if (!isPlainObject(raw)) {
      throw new AcpSettingsValidationError('settings payload must be a JSON object')
    }
    for (const key of Object.keys(raw)) {
      if (!ALLOWED_TOP_KEYS.has(key)) {
        throw new AcpSettingsValidationError(`unrecognized setting field "${key}"`)
      }
    }
    if ('reset' in raw && typeof raw.reset !== 'boolean') {
      throw new AcpSettingsValidationError('reset must be a boolean')
    }

    const base = raw.reset === true ? {} : cloneOverrides(this.overrides)
    let nextSessions = base.sessions
    let nextCollapsedNew = base.collapsedNewButton
    let nextDeleteRemote = base.deleteRemoteOnReleaseOrArchive
    let nextIdleMs = base.sessionIdleTimeoutMs
    let nextMcpServers = base.mcpServers
    const nextProfiles: Record<string, StoredProfileOverrides> = {}
    if (base.profiles !== undefined) {
      for (const [id, entry] of Object.entries(base.profiles)) {
        nextProfiles[id] = { ...entry }
      }
    }
    const nextCustom: Record<string, StoredProfileDefinition> = {}
    if (base.customProfiles !== undefined) {
      for (const [id, entry] of Object.entries(base.customProfiles)) {
        nextCustom[id] = cloneProfileDefinition(entry)
      }
    }
    const nextRemoved = new Set<string>(base.removedProfiles ?? [])

    if ('sessions' in raw) {
      if (raw.sessions === null) {
        nextSessions = undefined
      } else if (typeof raw.sessions === 'boolean') {
        nextSessions = raw.sessions === this.defaultSessions ? undefined : raw.sessions
      } else {
        throw new AcpSettingsValidationError('sessions must be a boolean or null')
      }
    }

    if ('collapsedNewButton' in raw) {
      if (raw.collapsedNewButton === null) {
        nextCollapsedNew = undefined
      } else if (typeof raw.collapsedNewButton === 'boolean') {
        nextCollapsedNew = raw.collapsedNewButton === this.defaultCollapsedNewButton ? undefined : raw.collapsedNewButton
      } else {
        throw new AcpSettingsValidationError('collapsedNewButton must be a boolean or null')
      }
    }

    if ('deleteRemoteOnReleaseOrArchive' in raw) {
      if (raw.deleteRemoteOnReleaseOrArchive === null) {
        nextDeleteRemote = undefined
      } else if (typeof raw.deleteRemoteOnReleaseOrArchive === 'boolean') {
        nextDeleteRemote = raw.deleteRemoteOnReleaseOrArchive === this.defaultDeleteRemoteOnReleaseOrArchive
          ? undefined
          : raw.deleteRemoteOnReleaseOrArchive
      } else {
        throw new AcpSettingsValidationError('deleteRemoteOnReleaseOrArchive must be a boolean or null')
      }
    }

    if ('mcpServers' in raw) {
      if (raw.mcpServers === null) {
        nextMcpServers = undefined
      } else {
        let parsed: readonly AcpMcpServerConfig[]
        try {
          parsed = parseMcpServers(raw.mcpServers, 'mcpServers')
        } catch (error) {
          throw new AcpSettingsValidationError(error instanceof Error ? error.message : String(error))
        }
        nextMcpServers = sameMcpServers(parsed, this.defaultMcpServers) ? undefined : parsed.map(cloneMcpServer)
      }
    }

    if ('sessionIdleTimeoutMs' in raw) {
      if (raw.sessionIdleTimeoutMs === null) {
        nextIdleMs = undefined
      } else if (
        typeof raw.sessionIdleTimeoutMs === 'number'
        && Number.isSafeInteger(raw.sessionIdleTimeoutMs)
        && raw.sessionIdleTimeoutMs >= 0
        && raw.sessionIdleTimeoutMs <= MAX_IDLE_TIMEOUT_MS
      ) {
        nextIdleMs = raw.sessionIdleTimeoutMs === this.defaultSessionIdleTimeoutMs ? undefined : raw.sessionIdleTimeoutMs
      } else {
        throw new AcpSettingsValidationError(
          `sessionIdleTimeoutMs must be an integer between 0 and ${String(MAX_IDLE_TIMEOUT_MS)} or null`,
        )
      }
    }

    if ('restoreProfile' in raw) {
      if (typeof raw.restoreProfile !== 'string' || raw.restoreProfile.trim() === '') {
        throw new AcpSettingsValidationError('restoreProfile must be a non-empty profile id')
      }
      if (!this.profilesById.has(raw.restoreProfile)) {
        throw new AcpSettingsValidationError(`cannot restore non-baseline ACP profile "${raw.restoreProfile}"`)
      }
      nextRemoved.delete(raw.restoreProfile)
      delete nextCustom[raw.restoreProfile]
      delete nextProfiles[raw.restoreProfile]
    }

    if ('upsertProfile' in raw) {
      const upserted = this.parseUpsertProfile(raw.upsertProfile, nextCustom, nextProfiles)
      nextRemoved.delete(upserted.id)
      nextCustom[upserted.id] = upserted
      delete nextProfiles[upserted.id]
    }

    if ('deleteProfile' in raw) {
      if (typeof raw.deleteProfile !== 'string' || raw.deleteProfile.trim() === '') {
        throw new AcpSettingsValidationError('deleteProfile must be a non-empty profile id')
      }
      const targetId = raw.deleteProfile
      const hasCustom = Object.prototype.hasOwnProperty.call(nextCustom, targetId)
      const hasBaseline = this.profilesById.has(targetId) && !nextRemoved.has(targetId)
      if (!hasCustom && !hasBaseline) {
        throw new AcpSettingsValidationError(`unknown ACP profile "${targetId}"`)
      }
      delete nextCustom[targetId]
      delete nextProfiles[targetId]
      if (this.profilesById.has(targetId)) {
        nextRemoved.add(targetId)
      }
    }

    if ('profiles' in raw) {
      if (!isPlainObject(raw.profiles)) {
        throw new AcpSettingsValidationError('profiles must be an object keyed by profile id')
      }
      for (const [profileId, rawProfilePatch] of Object.entries(raw.profiles)) {
        const customEntry = nextCustom[profileId]
        const baseline = this.profilesById.get(profileId)
        const activeBaseline = baseline !== undefined && !nextRemoved.has(profileId) ? baseline : undefined
        if (customEntry === undefined && activeBaseline === undefined) {
          throw new AcpSettingsValidationError(`unknown ACP profile "${profileId}"`)
        }
        if (rawProfilePatch === null) {
          if (customEntry !== undefined) {
            const resetBase = activeBaseline
            const updated: StoredProfileDefinition = {
              ...cloneProfileDefinition(customEntry),
              enabled: true,
              permission: resetBase?.permission ?? 'reject',
            }
            if (resetBase?.sessionPermission !== undefined) {
              updated.sessionPermission = resetBase.sessionPermission
            } else {
              delete updated.sessionPermission
            }
            if (resetBase?.idleTimeoutMs !== undefined) {
              updated.idleTimeoutMs = resetBase.idleTimeoutMs
            } else {
              delete updated.idleTimeoutMs
            }
            nextCustom[profileId] = updated
          } else {
            delete nextProfiles[profileId]
          }
          continue
        }
        if (!isPlainObject(rawProfilePatch)) {
          throw new AcpSettingsValidationError(`profiles.${profileId} must be an object or null`)
        }
        for (const key of Object.keys(rawProfilePatch)) {
          if (!ALLOWED_PROFILE_KEYS.has(key)) {
            throw new AcpSettingsValidationError(`unrecognized field "profiles.${profileId}.${key}"`)
          }
        }

        if (customEntry !== undefined) {
          const updated = cloneProfileDefinition(customEntry)
          if ('enabled' in rawProfilePatch) {
            const val = rawProfilePatch.enabled
            if (val === null) updated.enabled = true
            else if (typeof val === 'boolean') updated.enabled = val
            else throw new AcpSettingsValidationError(`profiles.${profileId}.enabled must be a boolean or null`)
          }
          if ('permission' in rawProfilePatch) {
            const val = rawProfilePatch.permission
            if (val === null) updated.permission = activeBaseline?.permission ?? 'reject'
            else if (val === 'reject' || val === 'allow') updated.permission = val
            else throw new AcpSettingsValidationError(`profiles.${profileId}.permission must be "reject", "allow", or null`)
          }
          if ('sessionPermission' in rawProfilePatch) {
            const val = rawProfilePatch.sessionPermission
            if (val === null) {
              if (activeBaseline?.sessionPermission !== undefined) updated.sessionPermission = activeBaseline.sessionPermission
              else delete updated.sessionPermission
            } else if (val === 'ask' || val === 'allow' || val === 'reject') {
              updated.sessionPermission = val
            } else {
              throw new AcpSettingsValidationError(
                `profiles.${profileId}.sessionPermission must be "ask", "allow", "reject", or null`,
              )
            }
          }
          if ('idleTimeoutMs' in rawProfilePatch) {
            const val = rawProfilePatch.idleTimeoutMs
            if (val === null) {
              if (activeBaseline?.idleTimeoutMs !== undefined) updated.idleTimeoutMs = activeBaseline.idleTimeoutMs
              else delete updated.idleTimeoutMs
            } else if (
              typeof val === 'number'
              && Number.isSafeInteger(val)
              && val >= 0
              && val <= MAX_IDLE_TIMEOUT_MS
            ) {
              updated.idleTimeoutMs = val
            } else {
              throw new AcpSettingsValidationError(
                `profiles.${profileId}.idleTimeoutMs must be an integer between 0 and ${String(MAX_IDLE_TIMEOUT_MS)} or null`,
              )
            }
          }
          nextCustom[profileId] = updated
          continue
        }

        const profile = activeBaseline!
        const current = nextProfiles[profileId] ?? {}
        let nextEnabled = current.enabled
        let nextPerm = current.permission
        let nextSessionPerm = current.sessionPermission
        let nextProfileIdleMs = current.idleTimeoutMs

        if ('enabled' in rawProfilePatch) {
          const val = rawProfilePatch.enabled
          if (val === null || val === true) {
            nextEnabled = undefined
          } else if (val === false) {
            nextEnabled = false
          } else {
            throw new AcpSettingsValidationError(`profiles.${profileId}.enabled must be a boolean or null`)
          }
        }

        if ('permission' in rawProfilePatch) {
          const val = rawProfilePatch.permission
          if (val === null) {
            nextPerm = undefined
          } else if (val === 'reject' || val === 'allow') {
            nextPerm = val === profile.permission ? undefined : val
          } else {
            throw new AcpSettingsValidationError(`profiles.${profileId}.permission must be "reject", "allow", or null`)
          }
        }

        if ('sessionPermission' in rawProfilePatch) {
          const val = rawProfilePatch.sessionPermission
          const baselineSessionPerm: SessionPermissionPolicy = profile.sessionPermission ?? 'ask'
          if (val === null) {
            nextSessionPerm = undefined
          } else if (val === 'ask' || val === 'allow' || val === 'reject') {
            nextSessionPerm = val === baselineSessionPerm ? undefined : val
          } else {
            throw new AcpSettingsValidationError(
              `profiles.${profileId}.sessionPermission must be "ask", "allow", "reject", or null`,
            )
          }
        }

        if ('idleTimeoutMs' in rawProfilePatch) {
          const val = rawProfilePatch.idleTimeoutMs
          if (val === null) {
            nextProfileIdleMs = undefined
          } else if (
            typeof val === 'number'
            && Number.isSafeInteger(val)
            && val >= 0
            && val <= MAX_IDLE_TIMEOUT_MS
          ) {
            nextProfileIdleMs = val === profile.idleTimeoutMs ? undefined : val
          } else {
            throw new AcpSettingsValidationError(
              `profiles.${profileId}.idleTimeoutMs must be an integer between 0 and ${String(MAX_IDLE_TIMEOUT_MS)} or null`,
            )
          }
        }

        const pruned: StoredProfileOverrides = {
          ...nextEnabled === undefined ? {} : { enabled: nextEnabled },
          ...nextPerm === undefined ? {} : { permission: nextPerm },
          ...nextSessionPerm === undefined ? {} : { sessionPermission: nextSessionPerm },
          ...nextProfileIdleMs === undefined ? {} : { idleTimeoutMs: nextProfileIdleMs },
        }
        if (!hasAnyProfileOverride(pruned)) {
          delete nextProfiles[profileId]
        } else {
          nextProfiles[profileId] = pruned
        }
      }
    }

    const next = this.pruneOverrides({
      ...nextSessions === undefined ? {} : { sessions: nextSessions },
      ...nextCollapsedNew === undefined ? {} : { collapsedNewButton: nextCollapsedNew },
      ...nextDeleteRemote === undefined ? {} : { deleteRemoteOnReleaseOrArchive: nextDeleteRemote },
      ...nextIdleMs === undefined ? {} : { sessionIdleTimeoutMs: nextIdleMs },
      ...nextMcpServers === undefined ? {} : { mcpServers: nextMcpServers },
      ...Object.keys(nextProfiles).length === 0 ? {} : { profiles: nextProfiles },
      ...Object.keys(nextCustom).length === 0 ? {} : { customProfiles: nextCustom },
      ...nextRemoved.size === 0 ? {} : { removedProfiles: [...nextRemoved] },
    })

    const beforeJson = JSON.stringify(this.overrides)
    const afterJson = JSON.stringify(next)
    this.overrides = next
    if (this.table === undefined) {
      this.mutatedBeforeStorage = true
    } else {
      await this.persist(next)
    }
    if (beforeJson !== afterJson) {
      this.notify('patch')
    }
    return this.view()
  }

  private parseUpsertProfile(
    raw: unknown,
    existingCustom: Readonly<Record<string, StoredProfileDefinition>>,
    existingOverrides: Readonly<Record<string, StoredProfileOverrides>>,
  ): StoredProfileDefinition {
    if (!isPlainObject(raw)) {
      throw new AcpSettingsValidationError('upsertProfile must be a JSON object')
    }
    let enabled: boolean | undefined
    if ('enabled' in raw && raw.enabled !== undefined) {
      if (typeof raw.enabled !== 'boolean') {
        throw new AcpSettingsValidationError('upsertProfile.enabled must be a boolean')
      }
      enabled = raw.enabled
    }
    let presetId: string | undefined
    if ('presetId' in raw && raw.presetId !== undefined) {
      if (typeof raw.presetId !== 'string' || raw.presetId.trim() === '') {
        throw new AcpSettingsValidationError('upsertProfile.presetId must be a non-empty string')
      }
      presetId = raw.presetId.trim()
    }
    const coreInput: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(raw)) {
      if (key === 'enabled' || key === 'presetId') continue
      if (value !== undefined) coreInput[key] = value
    }
    let parsed: ProfileConfig
    try {
      parsed = parseProfileConfig(coreInput, 'upsertProfile')
    } catch (error) {
      throw new AcpSettingsValidationError(error instanceof Error ? error.message : String(error))
    }
    const { mcpServers: parsedMcpServers, ...parsedRest } = parsed
    const priorCustom = existingCustom[parsed.id]
    const priorOverride = existingOverrides[parsed.id]
    const effectiveEnabled = enabled ?? priorCustom?.enabled ?? priorOverride?.enabled ?? true
    const effectivePresetId = presetId ?? priorCustom?.presetId
    return {
      ...parsedRest,
      args: [...parsed.args],
      env: { ...parsed.env },
      sessionOptions: { ...parsed.sessionOptions },
      ...parsedMcpServers === undefined ? {} : { mcpServers: parsedMcpServers.map(cloneMcpServer) },
      ...effectiveEnabled === false ? { enabled: false } : {},
      ...effectivePresetId === undefined ? {} : { presetId: effectivePresetId },
    }
  }

  private resolveManagedProfiles(source: StoredSettingsOverrides): ManagedProfileEntry[] {
    const removed = new Set(source.removedProfiles ?? [])
    const customMap = source.customProfiles ?? {}
    const overrideMap = source.profiles ?? {}
    const entries: ManagedProfileEntry[] = []

    for (const baseline of this.config.profiles) {
      if (removed.has(baseline.id)) continue
      const custom = customMap[baseline.id]
      if (custom !== undefined) {
        const profile = storedToProfileConfig(custom)
        entries.push({
          profile,
          enabled: custom.enabled !== false,
          source: 'baseline',
          edited: !sameCoreProfileFields(profile, baseline),
          ...custom.presetId === undefined ? {} : { presetId: custom.presetId },
          baseline,
        })
        continue
      }
      const ov = overrideMap[baseline.id]
      const permission = ov?.permission ?? baseline.permission
      const sessionPermission = ov?.sessionPermission ?? baseline.sessionPermission
      const idleTimeoutMs = ov?.idleTimeoutMs ?? baseline.idleTimeoutMs
      const profile: ProfileConfig = {
        ...baseline,
        permission,
        ...sessionPermission === undefined ? {} : { sessionPermission },
        ...idleTimeoutMs === undefined ? {} : { idleTimeoutMs },
      }
      entries.push({
        profile,
        enabled: ov?.enabled !== false,
        source: 'baseline',
        edited: false,
        baseline,
      })
    }

    for (const [id, custom] of Object.entries(customMap)) {
      if (this.profilesById.has(id)) continue
      entries.push({
        profile: storedToProfileConfig(custom),
        enabled: custom.enabled !== false,
        source: 'custom',
        edited: false,
        ...custom.presetId === undefined ? {} : { presetId: custom.presetId },
      })
    }

    return entries
  }

  private pruneOverrides(candidate: StoredSettingsOverrides): StoredSettingsOverrides {
    const sessions = candidate.sessions === this.defaultSessions ? undefined : candidate.sessions
    const collapsedNewButton = candidate.collapsedNewButton === this.defaultCollapsedNewButton
      ? undefined
      : candidate.collapsedNewButton
    const deleteRemoteOnReleaseOrArchive = candidate.deleteRemoteOnReleaseOrArchive === this.defaultDeleteRemoteOnReleaseOrArchive
      ? undefined
      : candidate.deleteRemoteOnReleaseOrArchive
    const sessionIdleTimeoutMs = candidate.sessionIdleTimeoutMs === this.defaultSessionIdleTimeoutMs
      ? undefined
      : candidate.sessionIdleTimeoutMs
    const mcpServers = candidate.mcpServers !== undefined && sameMcpServers(candidate.mcpServers, this.defaultMcpServers)
      ? undefined
      : candidate.mcpServers?.map(cloneMcpServer)

    const removed = new Set<string>()
    if (candidate.removedProfiles !== undefined) {
      for (const id of candidate.removedProfiles) {
        if (this.profilesById.has(id)) removed.add(id)
      }
    }

    const profiles: Record<string, StoredProfileOverrides> = {}
    const customProfiles: Record<string, StoredProfileDefinition> = {}

    if (candidate.customProfiles !== undefined) {
      for (const [id, rawEntry] of Object.entries(candidate.customProfiles)) {
        if (rawEntry.id !== id) continue
        removed.delete(id)
        const baseline = this.profilesById.get(id)
        const asConfig = storedToProfileConfig(rawEntry)
        if (baseline !== undefined && sameCoreProfileFields(asConfig, baseline)) {
          // Collapse back to lightweight baseline overrides when launch fields match baseline.
          const enabled = rawEntry.enabled === false ? false : undefined
          const permission = asConfig.permission === baseline.permission ? undefined : asConfig.permission
          const baselineSessionPerm: SessionPermissionPolicy = baseline.sessionPermission ?? 'ask'
          const currentSessionPerm: SessionPermissionPolicy = asConfig.sessionPermission ?? 'ask'
          const sessionPermission = currentSessionPerm === baselineSessionPerm ? undefined : currentSessionPerm
          const idleTimeoutMs = asConfig.idleTimeoutMs === baseline.idleTimeoutMs ? undefined : asConfig.idleTimeoutMs
          const folded: StoredProfileOverrides = {
            ...enabled === undefined ? {} : { enabled },
            ...permission === undefined ? {} : { permission },
            ...sessionPermission === undefined ? {} : { sessionPermission },
            ...idleTimeoutMs === undefined ? {} : { idleTimeoutMs },
          }
          if (hasAnyProfileOverride(folded)) {
            profiles[id] = folded
          }
        } else {
          const normalized = cloneProfileDefinition(rawEntry)
          if (normalized.enabled === true) delete normalized.enabled
          customProfiles[id] = normalized
        }
      }
    }

    if (candidate.profiles !== undefined) {
      for (const [profileId, entry] of Object.entries(candidate.profiles)) {
        if (profileId in customProfiles || removed.has(profileId)) continue
        const profile = this.profilesById.get(profileId)
        if (profile === undefined) continue
        const enabled = entry.enabled === false ? false : undefined
        const permission = entry.permission === profile.permission ? undefined : entry.permission
        const baselineSessionPerm: SessionPermissionPolicy = profile.sessionPermission ?? 'ask'
        const sessionPermission = entry.sessionPermission === baselineSessionPerm ? undefined : entry.sessionPermission
        const idleTimeoutMs = entry.idleTimeoutMs === profile.idleTimeoutMs ? undefined : entry.idleTimeoutMs
        const prunedEntry: StoredProfileOverrides = {
          ...enabled === undefined ? {} : { enabled },
          ...permission === undefined ? {} : { permission },
          ...sessionPermission === undefined ? {} : { sessionPermission },
          ...idleTimeoutMs === undefined ? {} : { idleTimeoutMs },
        }
        if (hasAnyProfileOverride(prunedEntry)) {
          profiles[profileId] = prunedEntry
        }
      }
    }

    const removedProfiles = [...removed].sort()
    return {
      ...sessions === undefined ? {} : { sessions },
      ...collapsedNewButton === undefined ? {} : { collapsedNewButton },
      ...deleteRemoteOnReleaseOrArchive === undefined ? {} : { deleteRemoteOnReleaseOrArchive },
      ...sessionIdleTimeoutMs === undefined ? {} : { sessionIdleTimeoutMs },
      ...mcpServers === undefined ? {} : { mcpServers },
      ...Object.keys(profiles).length === 0 ? {} : { profiles },
      ...Object.keys(customProfiles).length === 0 ? {} : { customProfiles },
      ...removedProfiles.length === 0 ? {} : { removedProfiles },
    }
  }

  private async attachStorage(facility: DomainFacility): Promise<void> {
    if (this.disposal !== undefined || this.domain !== undefined) return
    try {
      const domain = await facility.open(acpSettingsDomain)
      if (this.disposal !== undefined || this.domain !== undefined) {
        await domain.close()
        return
      }
      this.domain = domain
      this.table = domain.table('settings')
      if (this.mutatedBeforeStorage) {
        this.mutatedBeforeStorage = false
        await this.persist(this.overrides)
        return
      }
      const saved = this.table.get(OVERRIDES_KEY)
      if (saved !== undefined) {
        const pruned = this.pruneOverrides(saved)
        const changed = JSON.stringify(this.overrides) !== JSON.stringify(pruned)
        this.overrides = pruned
        if (changed) this.notify('hydrate')
      }
    } catch (error) {
      this.ctx.logger?.warn?.(
        `acp-agents: failed to open runtime settings storage: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private persist(next: StoredSettingsOverrides): Promise<void> {
    const task = this.writeChain.then(async () => {
      const table = this.table
      if (table === undefined) return
      if (hasAnyOverride(next)) {
        await table.put(OVERRIDES_KEY, next)
      } else {
        await table.delete(OVERRIDES_KEY)
      }
    })
    this.writeChain = task.catch(error => {
      this.ctx.logger?.warn?.(
        `acp-agents: failed to persist runtime settings: ${error instanceof Error ? error.message : String(error)}`,
      )
    })
    return task
  }

  private notify(source: SettingsChangeSource): void {
    for (const listener of this.listeners) {
      try {
        listener(source)
      } catch {
        // Keep runtime settings observers isolated.
      }
    }
  }
}
