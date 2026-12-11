/**
 * Persistent live runtime settings overrides for `dsh-acp-agents`.
 *
 * Stores graphical detail-page overrides in a dedicated `acp_settings` storage
 * domain (`layout: 'single'`, key `'overrides'`) layered over the read-only
 * `cordis.patch.yml` baseline config. All updates validate strictly and apply
 * live in memory without restarting the Host or killing active ACP children.
 *
 * @module @miorin/dsh-acp-agents/runtime-settings
 */

import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { Domain, DomainFacility, DomainSpec, DomainTableSpec, KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { AcpAgentsConfig, PermissionPolicy, ProfileConfig, SessionPermissionPolicy } from './config.js'
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_IDLE_TIMEOUT_MS,
  type AcpEffectiveSettingsView,
  type AcpProfileSettingsView,
} from './session-protocol.js'

const OVERRIDES_KEY = 'overrides'
const ALLOWED_TOP_KEYS = new Set(['reset', 'sessions', 'collapsedNewButton', 'sessionIdleTimeoutMs', 'profiles'])
const ALLOWED_PROFILE_KEYS = new Set(['permission', 'sessionPermission', 'idleTimeoutMs'])

const storedProfileOverridesSchema = z.object({
  permission: z.enum(['reject', 'allow']).optional(),
  sessionPermission: z.enum(['ask', 'allow', 'reject']).optional(),
  idleTimeoutMs: z.number().int().min(0).max(MAX_IDLE_TIMEOUT_MS).optional(),
})

const storedOverridesSchema = z.object({
  sessions: z.boolean().optional(),
  collapsedNewButton: z.boolean().optional(),
  sessionIdleTimeoutMs: z.number().int().min(0).max(MAX_IDLE_TIMEOUT_MS).optional(),
  profiles: z.record(z.string(), storedProfileOverridesSchema).optional(),
})

/** Persisted per-profile permission overrides. */
export type StoredProfileOverrides = z.infer<typeof storedProfileOverridesSchema>

/** Persisted settings overrides stored under key `'overrides'`. */
export type StoredSettingsOverrides = z.infer<typeof storedOverridesSchema>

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

function cloneOverrides(source: StoredSettingsOverrides): StoredSettingsOverrides {
  const profiles: Record<string, StoredProfileOverrides> = {}
  if (source.profiles !== undefined) {
    for (const [id, entry] of Object.entries(source.profiles)) {
      profiles[id] = { ...entry }
    }
  }
  return {
    ...source.sessions === undefined ? {} : { sessions: source.sessions },
    ...source.collapsedNewButton === undefined ? {} : { collapsedNewButton: source.collapsedNewButton },
    ...source.sessionIdleTimeoutMs === undefined ? {} : { sessionIdleTimeoutMs: source.sessionIdleTimeoutMs },
    ...Object.keys(profiles).length === 0 ? {} : { profiles },
  }
}

function hasAnyOverride(overrides: StoredSettingsOverrides): boolean {
  if (overrides.sessions !== undefined) return true
  if (overrides.collapsedNewButton !== undefined) return true
  if (overrides.sessionIdleTimeoutMs !== undefined) return true
  if (overrides.profiles !== undefined) {
    for (const entry of Object.values(overrides.profiles)) {
      if (
        entry.permission !== undefined
        || entry.sessionPermission !== undefined
        || entry.idleTimeoutMs !== undefined
      ) {
        return true
      }
    }
  }
  return false
}

function commandSummaryOf(profile: ProfileConfig): string {
  return profile.args.length === 0 ? profile.command : `${profile.command} ${profile.args.join(' ')}`
}

/** Owns live runtime overrides layered over `cordis.patch.yml` config. */
export class AcpRuntimeSettingsStore {
  private readonly profilesById: ReadonlyMap<string, ProfileConfig>
  private readonly listeners = new Set<() => void>()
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

  private get defaultSessionIdleTimeoutMs(): number {
    return this.config.sessionIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  }

  /** Whether interactive multi-turn sessions are currently enabled. */
  sessionsEnabled(): boolean {
    return this.overrides.sessions ?? this.defaultSessions
  }

  /** Whether the collapsed-sidebar top-left "New ACP session" button is enabled. */
  collapsedNewButtonEnabled(): boolean {
    return this.overrides.collapsedNewButton ?? this.defaultCollapsedNewButton
  }

  /** Effective idle hibernation timeout in milliseconds (`0` disables hibernation). */
  sessionIdleTimeoutMs(): number {
    return this.overrides.sessionIdleTimeoutMs ?? this.defaultSessionIdleTimeoutMs
  }

  /** Effective delegation permission policy for `profile`. */
  delegationPermissionOf(profile: ProfileConfig): PermissionPolicy {
    return this.overrides.profiles?.[profile.id]?.permission ?? profile.permission
  }

  /** Effective interactive session permission policy for `profile`. */
  sessionPermissionOf(profile: ProfileConfig): SessionPermissionPolicy {
    return this.overrides.profiles?.[profile.id]?.sessionPermission ?? profile.sessionPermission ?? 'ask'
  }

  /** Effective idle hibernation timeout in milliseconds for `profile` (`0` disables hibernation). */
  idleTimeoutMsOf(profile: ProfileConfig): number {
    return this.overrides.profiles?.[profile.id]?.idleTimeoutMs
      ?? profile.idleTimeoutMs
      ?? this.sessionIdleTimeoutMs()
  }

  /** Subscribe to live setting changes. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Snapshot effective settings alongside `cordis.patch.yml` defaults. */
  view(): AcpEffectiveSettingsView {
    const profiles: AcpProfileSettingsView[] = this.config.profiles.map(profile => {
      const defaultSessionPermission: SessionPermissionPolicy = profile.sessionPermission ?? 'ask'
      const defaultIdleTimeoutMs = profile.idleTimeoutMs ?? null
      const idleTimeoutMs = this.overrides.profiles?.[profile.id]?.idleTimeoutMs ?? defaultIdleTimeoutMs
      return {
        id: profile.id,
        label: profile.label,
        commandSummary: commandSummaryOf(profile),
        permission: this.delegationPermissionOf(profile),
        defaultPermission: profile.permission,
        sessionPermission: this.sessionPermissionOf(profile),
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
      sessionIdleTimeoutMs: this.sessionIdleTimeoutMs(),
      defaultSessionIdleTimeoutMs: this.defaultSessionIdleTimeoutMs,
      hasOverrides: hasAnyOverride(this.overrides),
      profiles,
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

  /** Validate, persist, and apply a partial settings patch atomically. */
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
    let nextIdleMs = base.sessionIdleTimeoutMs
    const nextProfiles: Record<string, StoredProfileOverrides> = {}
    if (base.profiles !== undefined) {
      for (const [id, entry] of Object.entries(base.profiles)) {
        nextProfiles[id] = { ...entry }
      }
    }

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

    if ('profiles' in raw) {
      if (!isPlainObject(raw.profiles)) {
        throw new AcpSettingsValidationError('profiles must be an object keyed by profile id')
      }
      for (const [profileId, rawProfilePatch] of Object.entries(raw.profiles)) {
        const profile = this.profilesById.get(profileId)
        if (profile === undefined) {
          throw new AcpSettingsValidationError(`unknown ACP profile "${profileId}"`)
        }
        if (rawProfilePatch === null) {
          delete nextProfiles[profileId]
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
        const current = nextProfiles[profileId] ?? {}
        let nextPerm = current.permission
        let nextSessionPerm = current.sessionPermission
        let nextProfileIdleMs = current.idleTimeoutMs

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
          ...nextPerm === undefined ? {} : { permission: nextPerm },
          ...nextSessionPerm === undefined ? {} : { sessionPermission: nextSessionPerm },
          ...nextProfileIdleMs === undefined ? {} : { idleTimeoutMs: nextProfileIdleMs },
        }
        if (
          pruned.permission === undefined
          && pruned.sessionPermission === undefined
          && pruned.idleTimeoutMs === undefined
        ) {
          delete nextProfiles[profileId]
        } else {
          nextProfiles[profileId] = pruned
        }
      }
    }

    const next = this.pruneOverrides({
      ...nextSessions === undefined ? {} : { sessions: nextSessions },
      ...nextCollapsedNew === undefined ? {} : { collapsedNewButton: nextCollapsedNew },
      ...nextIdleMs === undefined ? {} : { sessionIdleTimeoutMs: nextIdleMs },
      ...Object.keys(nextProfiles).length === 0 ? {} : { profiles: nextProfiles },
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
      this.notify()
    }
    return this.view()
  }

  private pruneOverrides(candidate: StoredSettingsOverrides): StoredSettingsOverrides {
    const sessions = candidate.sessions === this.defaultSessions ? undefined : candidate.sessions
    const collapsedNewButton = candidate.collapsedNewButton === this.defaultCollapsedNewButton
      ? undefined
      : candidate.collapsedNewButton
    const sessionIdleTimeoutMs = candidate.sessionIdleTimeoutMs === this.defaultSessionIdleTimeoutMs
      ? undefined
      : candidate.sessionIdleTimeoutMs

    const profiles: Record<string, StoredProfileOverrides> = {}
    if (candidate.profiles !== undefined) {
      for (const [profileId, entry] of Object.entries(candidate.profiles)) {
        const profile = this.profilesById.get(profileId)
        if (profile === undefined) continue
        const permission = entry.permission === profile.permission ? undefined : entry.permission
        const baselineSessionPerm: SessionPermissionPolicy = profile.sessionPermission ?? 'ask'
        const sessionPermission = entry.sessionPermission === baselineSessionPerm ? undefined : entry.sessionPermission
        const idleTimeoutMs = entry.idleTimeoutMs === profile.idleTimeoutMs ? undefined : entry.idleTimeoutMs
        if (permission !== undefined || sessionPermission !== undefined || idleTimeoutMs !== undefined) {
          profiles[profileId] = {
            ...permission === undefined ? {} : { permission },
            ...sessionPermission === undefined ? {} : { sessionPermission },
            ...idleTimeoutMs === undefined ? {} : { idleTimeoutMs },
          }
        }
      }
    }

    return {
      ...sessions === undefined ? {} : { sessions },
      ...collapsedNewButton === undefined ? {} : { collapsedNewButton },
      ...sessionIdleTimeoutMs === undefined ? {} : { sessionIdleTimeoutMs },
      ...Object.keys(profiles).length === 0 ? {} : { profiles },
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
        if (changed) this.notify()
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

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch {
        // Keep runtime settings observers isolated.
      }
    }
  }
}
