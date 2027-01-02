/**
 * Zod schemas, cloning, equality checks, and override-folding helpers for
 * `dsh-acp-agents` runtime settings.
 *
 * @module @miorin/dsh-acp-agents/dsh/sessions/settings-overrides
 */

import { z } from 'zod'
import type { DomainSpec, DomainTableSpec } from '@deepseek-ai/dsh-storage-domain'
import {
  ACP_PRESETS,
  MAX_TIMER_DELAY_MS,
  PERMISSION_POLICIES,
  PRESET_MODES,
  PROFILE_ID_PATTERN,
  type PermissionPolicy,
  type ProfileConfig,
} from '../../acp-client.js'
import {
  ACP_DEFAULT_MODES,
  MAX_IDLE_TIMEOUT_MS,
  type AcpMcpServerConfig,
  type AcpPresetView,
  type AcpProfileDefinitionView,
} from '../../session-protocol.js'

export const OVERRIDES_KEY = 'overrides'
export const ALLOWED_TOP_KEYS = new Set([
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
export const ALLOWED_PROFILE_KEYS = new Set(['enabled', 'permission', 'sessionPermission', 'idleTimeoutMs', 'autoLoad'])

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

export function cloneMcpServer(server: AcpMcpServerConfig): MutableMcpServer {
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

export function cloneProfileCore(source: ProfileConfig): MutableProfileCore {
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

export function cloneProfileDefinition(source: StoredProfileDefinition): StoredProfileDefinition {
  return {
    ...cloneProfileCore(source),
    ...source.enabled === undefined ? {} : { enabled: source.enabled },
    ...source.presetId === undefined ? {} : { presetId: source.presetId },
  }
}

export function profileConfigToView(profile: ProfileConfig): AcpProfileDefinitionView {
  return cloneProfileCore(profile)
}

export function storedToProfileConfig(stored: StoredProfileDefinition): ProfileConfig {
  return cloneProfileCore(stored)
}

function sameRecord<T>(a: Readonly<Record<string, T>>, b: Readonly<Record<string, T>>): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  return keysA.every(key => Object.prototype.hasOwnProperty.call(b, key) && a[key] === b[key])
}

export function sameCoreProfileFields(a: ProfileConfig, b: ProfileConfig): boolean {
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

export function cloneOverrides(source: StoredSettingsOverrides): StoredSettingsOverrides {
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

export function hasAnyProfileOverride(entry: StoredProfileOverrides): boolean {
  return entry.enabled !== undefined
    || entry.permission !== undefined
    || entry.sessionPermission !== undefined
    || entry.idleTimeoutMs !== undefined
    || entry.autoLoad !== undefined
}

export function foldBaselineProfileOverrides(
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

export function readIdleTimeoutOverride(value: unknown, label: string, resetValue: number | undefined): number | undefined {
  if (value === null) return resetValue
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_IDLE_TIMEOUT_MS) {
    return value
  }
  throw new AcpSettingsValidationError(
    `${label} must be an integer between 0 and ${String(MAX_IDLE_TIMEOUT_MS)} or null`,
  )
}

export function requireProfileId(raw: Record<string, unknown>, key: string): string {
  const value = raw[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AcpSettingsValidationError(`${key} must be a non-empty profile id`)
  }
  return value
}

export function readPermissionOverride(value: unknown, label: string): PermissionPolicy {
  const result = permissionSchema.safeParse(value)
  if (result.success) return result.data
  throw new AcpSettingsValidationError(`${label} must be "reject", "ask", "allow", or null`)
}

export function applyProfileOverridePatch(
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

export function withCustomProfileRuntime(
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

export function hasAnyOverride(overrides: StoredSettingsOverrides): boolean {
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

export function commandSummaryOf(profile: Pick<ProfileConfig, 'command' | 'args'>): string {
  return profile.args.length === 0 ? profile.command : `${profile.command} ${profile.args.join(' ')}`
}

export const PRESET_VIEWS: readonly AcpPresetView[] = Object.freeze(
  ACP_PRESETS.map(preset => Object.freeze({
    ...cloneProfileCore(preset),
    loginHintKey: preset.loginHintKey,
  })),
)

