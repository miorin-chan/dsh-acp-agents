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
import { isRecord } from './acp-core.js'
import {
  MAX_TIMER_DELAY_MS,
  PERMISSION_POLICIES,
  PRESET_MODES,
  PROFILE_ID_PATTERN,
  parseMcpServers,
  parseProfileConfig,
  type AcpAgentsConfig,
  type PermissionPolicy,
  type ProfileConfig,
} from './config.js'
import { ACP_PRESETS } from './presets.js'
import {
  ACP_DEFAULT_MODES,
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_IDLE_TIMEOUT_MS,
  type AcpDefaultMode,
  type AcpEffectiveSettingsView,
  type AcpMcpServerConfig,
  type AcpPresetView,
  type AcpProfileDefinitionView,
  type AcpProfileSettingsView,
} from './session-protocol.js'

const OVERRIDES_KEY = 'overrides'
const ALLOWED_TOP_KEYS = new Set([
  'reset',
  'delegation',
  'sessions',
  'defaultMode',
  'defaultProfileId',
  'sessionIdleTimeoutMs',
  'mcpServers',
  'profiles',
  'upsertProfile',
  'deleteProfile',
  'restoreProfile',
])
const ALLOWED_PROFILE_KEYS = new Set(['enabled', 'permission', 'sessionPermission', 'idleTimeoutMs', 'autoLoad'])

const storedConfigValueSchema = z.union([z.string().min(1), z.boolean()])

const remoteMcpServerSchema = <T extends 'http' | 'sse'>(type: T) => z.object({
  type: z.literal(type),
  name: z.string().min(1),
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()),
})

const storedMcpServerSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('stdio'),
    name: z.string().min(1),
    command: z.string().min(1),
    args: z.array(z.string()),
    env: z.record(z.string(), z.string()),
  }),
  remoteMcpServerSchema('http'),
  remoteMcpServerSchema('sse'),
])

const permissionSchema = z.enum(PERMISSION_POLICIES)

const storedProfileOverridesSchema = z.object({
  enabled: z.boolean().optional(),
  permission: permissionSchema.optional(),
  sessionPermission: permissionSchema.optional(),
  idleTimeoutMs: z.number().int().min(0).max(MAX_TIMER_DELAY_MS).optional(),
  autoLoad: z.boolean().optional(),
})

const storedProfileDefinitionSchema = z.object({
  id: z.string().regex(PROFILE_ID_PATTERN),
  label: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()),
  sessionOptions: z.record(z.string(), storedConfigValueSchema),
  presetMode: z.enum(PRESET_MODES).optional(),
  mcpServers: z.array(storedMcpServerSchema).optional(),
  permission: permissionSchema,
  sessionPermission: permissionSchema.optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  modelConfigId: z.string().min(1).optional(),
  effortConfigId: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(0).optional(),
  idleTimeoutMs: z.number().int().min(0).max(MAX_TIMER_DELAY_MS).optional(),
  teardownMode: z.enum(['kill', 'detach']).optional(),
  autoLoad: z.boolean().optional(),
  enabled: z.boolean().optional(),
  presetId: z.string().min(1).optional(),
})

const storedOverridesSchema = z.object({
  delegation: z.boolean().optional(),
  sessions: z.boolean().optional(),
  defaultMode: z.enum(ACP_DEFAULT_MODES).optional(),
  defaultProfileId: z.string().regex(PROFILE_ID_PATTERN).optional(),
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
        && sameRecord(left.env, right.env)
    }
    if (left.type !== 'stdio' && right.type !== 'stdio') {
      return left.url === right.url && sameRecord(left.headers, right.headers)
    }
    return false
  })
}

type MutableProfileCore = Omit<StoredProfileDefinition, 'enabled' | 'presetId'>

function cloneProfileCore(source: ProfileConfig): MutableProfileCore {
  return {
    id: source.id,
    label: source.label,
    command: source.command,
    args: [...source.args],
    env: { ...source.env },
    sessionOptions: { ...source.sessionOptions },
    ...source.presetMode === undefined ? {} : { presetMode: source.presetMode },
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
    ...source.autoLoad === undefined ? {} : { autoLoad: source.autoLoad },
  }
}

function cloneProfileDefinition(source: StoredProfileDefinition): StoredProfileDefinition {
  return {
    ...cloneProfileCore(source),
    ...source.enabled === undefined ? {} : { enabled: source.enabled },
    ...source.presetId === undefined ? {} : { presetId: source.presetId },
  }
}

function profileConfigToView(profile: ProfileConfig): AcpProfileDefinitionView {
  return cloneProfileCore(profile)
}

function storedToProfileConfig(stored: StoredProfileDefinition): ProfileConfig {
  return cloneProfileCore(stored)
}

function sameRecord<T>(a: Readonly<Record<string, T>>, b: Readonly<Record<string, T>>): boolean {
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
    && sameRecord(a.env, b.env)
    && sameRecord(a.sessionOptions, b.sessionOptions)
    && a.presetMode === b.presetMode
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
    ...source.delegation === undefined ? {} : { delegation: source.delegation },
    ...source.sessions === undefined ? {} : { sessions: source.sessions },
    ...source.defaultMode === undefined ? {} : { defaultMode: source.defaultMode },
    ...source.defaultProfileId === undefined ? {} : { defaultProfileId: source.defaultProfileId },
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
    || entry.autoLoad !== undefined
}

function foldBaselineProfileOverrides(
  baseline: ProfileConfig,
  candidate: {
    readonly enabled?: boolean
    readonly permission?: PermissionPolicy
    readonly sessionPermission?: PermissionPolicy
    readonly idleTimeoutMs?: number
    readonly autoLoad?: boolean
  },
): StoredProfileOverrides | undefined {
  const enabled = candidate.enabled === false ? false : undefined
  const permission = candidate.permission === baseline.permission ? undefined : candidate.permission
  const baselineSessionPerm = baseline.sessionPermission ?? 'ask'
  const sessionPermission = candidate.sessionPermission === baselineSessionPerm ? undefined : candidate.sessionPermission
  const idleTimeoutMs = candidate.idleTimeoutMs === baseline.idleTimeoutMs ? undefined : candidate.idleTimeoutMs
  const baselineAutoLoad = baseline.autoLoad === true
  const autoLoad = candidate.autoLoad === undefined || candidate.autoLoad === baselineAutoLoad
    ? undefined
    : candidate.autoLoad
  const folded: StoredProfileOverrides = {
    ...enabled === undefined ? {} : { enabled },
    ...permission === undefined ? {} : { permission },
    ...sessionPermission === undefined ? {} : { sessionPermission },
    ...idleTimeoutMs === undefined ? {} : { idleTimeoutMs },
    ...autoLoad === undefined ? {} : { autoLoad },
  }
  return hasAnyProfileOverride(folded) ? folded : undefined
}

function readIdleTimeoutOverride(value: unknown, label: string, resetValue: number | undefined): number | undefined {
  if (value === null) return resetValue
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_IDLE_TIMEOUT_MS) {
    return value
  }
  throw new AcpSettingsValidationError(
    `${label} must be an integer between 0 and ${String(MAX_IDLE_TIMEOUT_MS)} or null`,
  )
}

function requireProfileId(raw: Record<string, unknown>, key: string): string {
  const value = raw[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AcpSettingsValidationError(`${key} must be a non-empty profile id`)
  }
  return value
}

function readPermissionOverride(value: unknown, label: string): PermissionPolicy {
  const result = permissionSchema.safeParse(value)
  if (result.success) return result.data
  throw new AcpSettingsValidationError(`${label} must be "reject", "ask", "allow", or null`)
}

function applyProfileOverridePatch(
  profileId: string,
  rawPatch: Record<string, unknown>,
  base: {
    readonly enabled: boolean
    readonly permission: PermissionPolicy
    readonly sessionPermission: PermissionPolicy | undefined
    readonly idleTimeoutMs: number | undefined
    readonly autoLoad: boolean | undefined
  },
  resetDefaults: {
    readonly permission: PermissionPolicy
    readonly sessionPermission: PermissionPolicy | undefined
    readonly idleTimeoutMs: number | undefined
    readonly autoLoad: boolean | undefined
  },
): {
  readonly enabled: boolean
  readonly permission: PermissionPolicy
  readonly sessionPermission: PermissionPolicy | undefined
  readonly idleTimeoutMs: number | undefined
  readonly autoLoad: boolean | undefined
} {
  let enabled = base.enabled
  let permission = base.permission
  let sessionPermission = base.sessionPermission
  let idleTimeoutMs = base.idleTimeoutMs
  let autoLoad = base.autoLoad

  if ('enabled' in rawPatch) {
    const val = rawPatch.enabled
    if (val === null) enabled = true
    else if (typeof val === 'boolean') enabled = val
    else throw new AcpSettingsValidationError(`profiles.${profileId}.enabled must be a boolean or null`)
  }
  if ('permission' in rawPatch) {
    permission = rawPatch.permission === null
      ? resetDefaults.permission
      : readPermissionOverride(rawPatch.permission, `profiles.${profileId}.permission`)
  }
  if ('sessionPermission' in rawPatch) {
    sessionPermission = rawPatch.sessionPermission === null
      ? resetDefaults.sessionPermission
      : readPermissionOverride(rawPatch.sessionPermission, `profiles.${profileId}.sessionPermission`)
  }
  if ('idleTimeoutMs' in rawPatch) {
    idleTimeoutMs = readIdleTimeoutOverride(
      rawPatch.idleTimeoutMs,
      `profiles.${profileId}.idleTimeoutMs`,
      resetDefaults.idleTimeoutMs,
    )
  }
  if ('autoLoad' in rawPatch) {
    const val = rawPatch.autoLoad
    if (val === null) autoLoad = resetDefaults.autoLoad
    else if (typeof val === 'boolean') autoLoad = val
    else throw new AcpSettingsValidationError(`profiles.${profileId}.autoLoad must be a boolean or null`)
  }
  return { enabled, permission, sessionPermission, idleTimeoutMs, autoLoad }
}

function readBooleanOverride(
  raw: Record<string, unknown>,
  key: string,
  current: boolean | undefined,
  defaultValue: boolean,
): boolean | undefined {
  if (!(key in raw)) return current
  const value = raw[key]
  if (value === null) return undefined
  if (typeof value === 'boolean') return value === defaultValue ? undefined : value
  throw new AcpSettingsValidationError(`${key} must be a boolean or null`)
}

function withCustomProfileRuntime(
  entry: StoredProfileDefinition,
  resolved: {
    readonly enabled: boolean
    readonly permission: PermissionPolicy
    readonly sessionPermission: PermissionPolicy | undefined
    readonly idleTimeoutMs: number | undefined
    readonly autoLoad: boolean | undefined
  },
): StoredProfileDefinition {
  const updated: StoredProfileDefinition = {
    ...cloneProfileDefinition(entry),
    enabled: resolved.enabled,
    permission: resolved.permission,
  }
  if (resolved.sessionPermission !== undefined) updated.sessionPermission = resolved.sessionPermission
  else delete updated.sessionPermission
  if (resolved.idleTimeoutMs !== undefined) updated.idleTimeoutMs = resolved.idleTimeoutMs
  else delete updated.idleTimeoutMs
  if (resolved.autoLoad !== undefined) updated.autoLoad = resolved.autoLoad
  else delete updated.autoLoad
  return updated
}

function hasAnyOverride(overrides: StoredSettingsOverrides): boolean {
  if (overrides.delegation !== undefined) return true
  if (overrides.sessions !== undefined) return true
  if (overrides.defaultMode !== undefined) return true
  if (overrides.defaultProfileId !== undefined) return true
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
    ...cloneProfileCore(preset),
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
  private patchChain: Promise<void> = Promise.resolve()
  private writeChain: Promise<void> = Promise.resolve()
  private disposal: Promise<void> | undefined

  constructor(
    private readonly ctx: Pick<Context, 'get' | 'inject' | 'logger'>,
    private readonly config: AcpAgentsConfig,
  ) {
    this.profilesById = new Map(config.profiles.map(profile => [profile.id, profile]))
  }

  private get defaultDelegation(): boolean {
    return this.config.delegation === true
  }

  private get defaultSessions(): boolean {
    return this.config.sessions !== false
  }

  private get defaultSessionIdleTimeoutMs(): number {
    return this.config.sessionIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  }

  private get defaultMcpServers(): readonly AcpMcpServerConfig[] {
    return this.config.mcpServers
  }

  /** Whether the model-facing `ask_acp` delegation tool is currently enabled. */
  delegationEnabled(): boolean {
    return this.overrides.delegation ?? this.defaultDelegation
  }

  /** Whether interactive multi-turn sessions are currently enabled. */
  sessionsEnabled(): boolean {
    return this.overrides.sessions ?? this.defaultSessions
  }

  /** Effective global default new-session executor mode. */
  get defaultMode(): AcpDefaultMode {
    return this.overrides.defaultMode ?? 'native'
  }

  /** Unset means the first enabled profile in catalog order. */
  get defaultProfileId(): string | undefined {
    return this.overrides.defaultProfileId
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
  sessionPermissionOf(profile: ProfileConfig): PermissionPolicy {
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

  /** Whether the ACP client should auto-preload when `profile` is selected on the New Session Hero. */
  autoLoadOf(profile: ProfileConfig): boolean {
    const custom = this.overrides.customProfiles?.[profile.id]
    if (custom !== undefined) return custom.autoLoad === true
    return this.overrides.profiles?.[profile.id]?.autoLoad ?? (profile.autoLoad === true)
  }

  /** All configured ACP profiles (including disabled entries), ordered baseline-first then custom. */
  allProfiles(): readonly ManagedProfileEntry[] {
    return this.resolveManagedProfiles(this.overrides)
  }

  /** Currently enabled ACP profiles driving providers, `ask_acp` and interactive sessions. */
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
      const defaultSessionPermission: PermissionPolicy = baseline?.sessionPermission ?? 'ask'
      const defaultIdleTimeoutMs = baseline?.idleTimeoutMs ?? null
      const idleTimeoutMs = profile.idleTimeoutMs ?? null
      const defaultAutoLoad = baseline?.autoLoad === true
      const autoLoad = profile.autoLoad === true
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
        autoLoad,
        defaultAutoLoad,
      }
    })
    return {
      delegation: this.delegationEnabled(),
      defaultDelegation: this.defaultDelegation,
      sessions: this.sessionsEnabled(),
      defaultSessions: this.defaultSessions,
      defaultMode: this.defaultMode,
      defaultDefaultMode: 'native',
      defaultProfileId: this.defaultProfileId,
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
      this.storageFork = this.ctx.inject(['storageDomain'], (scope: Pick<Context, 'effect' | 'storageDomain'>) => {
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
      await this.patchChain.catch(() => {})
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
  applyPatch(raw: unknown): Promise<AcpEffectiveSettingsView> {
    const run = this.patchChain.then(() => this.applyPatchSerial(raw))
    this.patchChain = run.then(() => undefined, () => undefined)
    return run
  }

  private async applyPatchSerial(raw: unknown): Promise<AcpEffectiveSettingsView> {
    if (!isRecord(raw)) {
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
    const nextDelegation = readBooleanOverride(raw, 'delegation', base.delegation, this.defaultDelegation)
    const nextSessions = readBooleanOverride(raw, 'sessions', base.sessions, this.defaultSessions)
    let nextIdleMs = base.sessionIdleTimeoutMs
    let nextMcpServers = base.mcpServers
    const nextProfiles: Record<string, StoredProfileOverrides> = base.profiles ?? {}
    const nextCustom: Record<string, StoredProfileDefinition> = base.customProfiles ?? {}
    const nextRemoved = new Set<string>(base.removedProfiles ?? [])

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
      const parsed = readIdleTimeoutOverride(raw.sessionIdleTimeoutMs, 'sessionIdleTimeoutMs', undefined)
      nextIdleMs = parsed === this.defaultSessionIdleTimeoutMs ? undefined : parsed
    }

    if ('restoreProfile' in raw) {
      const targetId = requireProfileId(raw, 'restoreProfile')
      if (!this.profilesById.has(targetId)) {
        throw new AcpSettingsValidationError(`cannot restore non-baseline ACP profile "${targetId}"`)
      }
      nextRemoved.delete(targetId)
      delete nextCustom[targetId]
      delete nextProfiles[targetId]
    }

    if ('upsertProfile' in raw) {
      const upserted = this.parseUpsertProfile(raw.upsertProfile, nextCustom, nextProfiles)
      nextRemoved.delete(upserted.id)
      nextCustom[upserted.id] = upserted
      delete nextProfiles[upserted.id]
    }

    if ('deleteProfile' in raw) {
      const targetId = requireProfileId(raw, 'deleteProfile')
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
      if (!isRecord(raw.profiles)) {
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
            nextCustom[profileId] = withCustomProfileRuntime(customEntry, {
              enabled: true,
              permission: activeBaseline?.permission ?? 'reject',
              sessionPermission: activeBaseline?.sessionPermission,
              idleTimeoutMs: activeBaseline?.idleTimeoutMs,
              autoLoad: activeBaseline?.autoLoad,
            })
          } else {
            delete nextProfiles[profileId]
          }
          continue
        }
        if (!isRecord(rawProfilePatch)) {
          throw new AcpSettingsValidationError(`profiles.${profileId} must be an object or null`)
        }
        for (const key of Object.keys(rawProfilePatch)) {
          if (!ALLOWED_PROFILE_KEYS.has(key)) {
            throw new AcpSettingsValidationError(`unrecognized field "profiles.${profileId}.${key}"`)
          }
        }

        if (customEntry !== undefined) {
          const resolved = applyProfileOverridePatch(
            profileId,
            rawProfilePatch,
            {
              enabled: customEntry.enabled !== false,
              permission: customEntry.permission,
              sessionPermission: customEntry.sessionPermission,
              idleTimeoutMs: customEntry.idleTimeoutMs,
              autoLoad: customEntry.autoLoad,
            },
            {
              permission: activeBaseline?.permission ?? 'reject',
              sessionPermission: activeBaseline?.sessionPermission,
              idleTimeoutMs: activeBaseline?.idleTimeoutMs,
              autoLoad: activeBaseline?.autoLoad,
            },
          )
          nextCustom[profileId] = withCustomProfileRuntime(customEntry, resolved)
          continue
        }

        const profile = activeBaseline!
        const current = nextProfiles[profileId] ?? {}
        const resolved = applyProfileOverridePatch(
          profileId,
          rawProfilePatch,
          {
            enabled: current.enabled !== false,
            permission: current.permission ?? profile.permission,
            sessionPermission: current.sessionPermission ?? profile.sessionPermission,
            idleTimeoutMs: current.idleTimeoutMs ?? profile.idleTimeoutMs,
            autoLoad: current.autoLoad ?? profile.autoLoad,
          },
          {
            permission: profile.permission,
            sessionPermission: profile.sessionPermission,
            idleTimeoutMs: profile.idleTimeoutMs,
            autoLoad: profile.autoLoad,
          },
        )
        const pruned = foldBaselineProfileOverrides(profile, resolved)
        if (pruned === undefined) {
          delete nextProfiles[profileId]
        } else {
          nextProfiles[profileId] = pruned
        }
      }
    }

    let nextDefaultMode = base.defaultMode
    if ('defaultMode' in raw) {
      if (raw.defaultMode === null) {
        nextDefaultMode = undefined
      } else if (typeof raw.defaultMode === 'string' && (ACP_DEFAULT_MODES as readonly string[]).includes(raw.defaultMode)) {
        nextDefaultMode = raw.defaultMode as AcpDefaultMode
      } else {
        throw new AcpSettingsValidationError('defaultMode must be "native", "acp", "last", or null')
      }
    }

    const next = this.pruneOverrides({
      ...nextDelegation === undefined ? {} : { delegation: nextDelegation },
      ...nextSessions === undefined ? {} : { sessions: nextSessions },
      ...nextDefaultMode === undefined ? {} : { defaultMode: nextDefaultMode },
      defaultProfileId: 'defaultProfileId' in raw
        ? raw.defaultProfileId === null ? undefined : requireProfileId(raw, 'defaultProfileId')
        : base.defaultProfileId,
      ...nextIdleMs === undefined ? {} : { sessionIdleTimeoutMs: nextIdleMs },
      ...nextMcpServers === undefined ? {} : { mcpServers: nextMcpServers },
      ...Object.keys(nextProfiles).length === 0 ? {} : { profiles: nextProfiles },
      ...Object.keys(nextCustom).length === 0 ? {} : { customProfiles: nextCustom },
      ...nextRemoved.size === 0 ? {} : { removedProfiles: [...nextRemoved] },
    })
    if (raw.defaultProfileId != null && next.defaultProfileId === undefined) {
      throw new AcpSettingsValidationError('defaultProfileId must reference an enabled ACP profile')
    }

    const beforeJson = JSON.stringify(this.overrides)
    const afterJson = JSON.stringify(next)
    if (this.table === undefined) {
      this.overrides = next
      this.mutatedBeforeStorage = true
    } else {
      await this.persist(next)
      this.overrides = next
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
    if (!isRecord(raw)) {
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
    const priorCustom = existingCustom[parsed.id]
    const priorOverride = existingOverrides[parsed.id]
    const effectiveEnabled = enabled ?? priorCustom?.enabled ?? priorOverride?.enabled ?? true
    const effectivePresetId = presetId ?? priorCustom?.presetId
    return {
      ...cloneProfileCore(parsed),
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
      const autoLoad = ov?.autoLoad ?? baseline.autoLoad
      const profile: ProfileConfig = {
        ...baseline,
        permission,
        ...sessionPermission === undefined ? {} : { sessionPermission },
        ...idleTimeoutMs === undefined ? {} : { idleTimeoutMs },
        ...autoLoad === undefined ? {} : { autoLoad },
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
    const delegation = candidate.delegation === this.defaultDelegation ? undefined : candidate.delegation
    const sessions = candidate.sessions === this.defaultSessions ? undefined : candidate.sessions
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
          const folded = foldBaselineProfileOverrides(baseline, {
            enabled: rawEntry.enabled,
            permission: asConfig.permission,
            sessionPermission: asConfig.sessionPermission ?? 'ask',
            idleTimeoutMs: asConfig.idleTimeoutMs,
            autoLoad: asConfig.autoLoad ?? false,
          })
          if (folded !== undefined) profiles[id] = folded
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
        const prunedEntry = foldBaselineProfileOverrides(profile, entry)
        if (prunedEntry !== undefined) profiles[profileId] = prunedEntry
      }
    }

    const removedProfiles = [...removed].sort()
    const defaultMode = candidate.defaultMode === 'acp' || candidate.defaultMode === 'last'
      ? candidate.defaultMode
      : undefined
    const { defaultProfileId } = candidate
    const validDefault = defaultProfileId !== undefined && this.resolveManagedProfiles(candidate)
      .some(entry => entry.enabled && entry.profile.id === defaultProfileId)
    return {
      ...delegation === undefined ? {} : { delegation },
      ...sessions === undefined ? {} : { sessions },
      ...defaultMode === undefined ? {} : { defaultMode },
      ...validDefault ? { defaultProfileId } : {},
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
      const message = `acp-agents: failed to open runtime settings storage; persisted restrictions could not be loaded: ${error instanceof Error ? error.message : String(error)}`
      const logger = this.ctx.logger as { error?: (msg: string) => void; warn?: (msg: string) => void } | undefined
      if (typeof logger?.error === 'function') logger.error(message)
      else logger?.warn?.(message)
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
