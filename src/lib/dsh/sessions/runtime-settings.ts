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
 * @module @miorin/dsh-acp-agents/dsh/sessions/runtime-settings
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Domain, DomainFacility, KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  createSerialWriteQueue,
  softAttachStorageDomainTracked,
  type StorageDomainAttachment,
  type StorageDomainSoftAttachContext,
} from '../../knobs-host.js'
import {
  isRecord,
  parseMcpServers,
  parseProfileConfig,
  type AcpAgentsConfig,
  type PermissionPolicy,
  type ProfileConfig,
} from '../../acp-client.js'
import {
  ACP_DEFAULT_MODES,
  DEFAULT_IDLE_TIMEOUT_MS,
  type AcpDefaultMode,
  type AcpEffectiveSettingsView,
  type AcpMcpServerConfig,
  type AcpProfileSettingsView,
} from '../../session-protocol.js'
import {
  ALLOWED_PROFILE_KEYS,
  ALLOWED_TOP_KEYS,
  AcpSettingsValidationError,
  OVERRIDES_KEY,
  PRESET_VIEWS,
  acpSettingsDomain,
  applyProfileOverridePatch,
  cloneMcpServer,
  cloneOverrides,
  cloneProfileCore,
  cloneProfileDefinition,
  commandSummaryOf,
  foldBaselineProfileOverrides,
  hasAnyOverride,
  profileConfigToView,
  readIdleTimeoutOverride,
  requireProfileId,
  sameCoreProfileFields,
  sameMcpServers,
  sameProfileLaunchConfig,
  storedToProfileConfig,
  withCustomProfileRuntime,
  type ManagedProfileEntry,
  type StoredProfileDefinition,
  type StoredProfileOverrides,
  type StoredSettingsOverrides,
} from './settings-overrides.js'

export {
  AcpSettingsValidationError,
  acpSettingsDomain,
  sameMcpServers,
  sameProfileLaunchConfig,
  type ManagedProfileEntry,
  type StoredProfileDefinition,
  type StoredProfileOverrides,
  type StoredSettingsOverrides,
}

export type SettingsChangeSource = 'hydrate' | 'patch'

/** Owns live runtime overrides and the dynamic ACP agent registry layered over `cordis.patch.yml`. */
export class AcpRuntimeSettingsStore {
  private readonly profilesById: ReadonlyMap<string, ProfileConfig>
  private readonly listeners = new Set<(source: SettingsChangeSource) => void>()
  private overrides: StoredSettingsOverrides = {}
  /** Raw patches applied while `acp_settings` was closed, replayed in order over the stored overrides. */
  private preStoragePatches: unknown[] = []
  private domain: Domain<typeof acpSettingsDomain> | undefined
  private table: KvTable<string, StoredSettingsOverrides> | undefined
  private storage: StorageDomainAttachment | undefined
  private opening: Promise<void> | undefined
  private patchChain: Promise<void> = Promise.resolve()
  private readonly writes = createSerialWriteQueue()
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

  /**
   * Attach `acp_settings` softly. Resolves after the stored overrides hydrate when `storageDomain`
   * is available now, otherwise immediately: settings then live in memory until storage attaches.
   */
  open(): Promise<void> {
    this.opening ??= this.startStorage()
    return this.opening
  }

  private startStorage(): Promise<void> {
    if (this.disposal !== undefined) return Promise.resolve()
    const ctx = this.ctx as unknown as StorageDomainSoftAttachContext<DomainFacility>
    if (ctx.get?.('storageDomain') === undefined) {
      ;(this.ctx.logger as { debug?: (message: string) => void } | undefined)?.debug?.(
        'acp-agents: storageDomain is unavailable; runtime settings live in memory until it attaches',
      )
    }
    const { attachment, ready } = softAttachStorageDomainTracked<DomainFacility>(ctx, {
      label: 'acp-agents: runtime settings storage',
      attach: facility => this.attachStorage(facility),
      onError: error => this.logStorageError(error),
    })
    this.storage = attachment
    return ready
  }

  /** Flush pending persistence, detach storage idempotently, and close the storage domain. */
  dispose(): Promise<void> {
    this.disposal ??= Promise.resolve().then(async () => {
      // Awaits any in-flight attach first, then runs its detach cleanup.
      await this.storage?.dispose()
      this.storage = undefined
      await this.patchChain
      await this.writes.flush()
      await this.closeDomain()
      this.listeners.clear()
    })
    return this.disposal
  }

  /** Validate, persist, and apply a partial settings or agent-registry patch atomically. */
  applyPatch(raw: unknown): Promise<AcpEffectiveSettingsView> {
    // Inline rather than via `serialize` so `allowJs` consumers of the emitted JS still infer the view type.
    const run = this.patchChain.then(() => this.applyPatchSerial(raw))
    this.patchChain = run.then(() => undefined, () => undefined)
    return run
  }

  /** Run `work` after every queued patch or hydration. */
  private serialize(work: () => Promise<void>): Promise<void> {
    const run = this.patchChain.then(work)
    this.patchChain = run.then(() => undefined, () => undefined)
    return run
  }

  private async applyPatchSerial(raw: unknown): Promise<AcpEffectiveSettingsView> {
    const next = this.resolvePatch(this.overrides, raw)
    const beforeJson = JSON.stringify(this.overrides)
    const afterJson = JSON.stringify(next)
    if (this.table === undefined) {
      this.preStoragePatches.push(structuredClone(raw))
      this.overrides = next
    } else {
      await this.persist(next)
      this.overrides = next
    }
    if (beforeJson !== afterJson) {
      this.notify('patch')
    }
    return this.view()
  }

  /** Pure validation and folding of one raw patch over `current`. Throws `AcpSettingsValidationError`. */
  private resolvePatch(current: StoredSettingsOverrides, raw: unknown): StoredSettingsOverrides {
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

    const base = raw.reset === true ? {} : cloneOverrides(current)
    const readBooleanOverride = (
      source: Record<string, unknown>,
      key: string,
      current: boolean | undefined,
      baseline: boolean,
    ): boolean | undefined => {
      if (!(key in source)) return current
      const val = source[key]
      if (val === null) return undefined
      if (typeof val !== 'boolean') throw new AcpSettingsValidationError(`${key} must be a boolean or null`)
      return val === baseline ? undefined : val
    }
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
    return next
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

  /**
   * Open `acp_settings` and hydrate it inside the patch chain: stored overrides become the base,
   * and patches applied before storage attached replay on top of them in their original order.
   */
  private async attachStorage(facility: DomainFacility): Promise<(() => Promise<void>) | void> {
    if (this.disposal !== undefined || this.domain !== undefined) return
    let domain: Domain<typeof acpSettingsDomain>
    try {
      domain = await facility.open(acpSettingsDomain)
    } catch (error) {
      this.logStorageError(error)
      return
    }
    if (this.disposal !== undefined || this.domain !== undefined) {
      await domain.close().catch(() => {})
      return
    }
    this.domain = domain
    await this.serialize(() => this.hydrate(domain))
    return () => this.closeDomain(domain)
  }

  private async hydrate(domain: Domain<typeof acpSettingsDomain>): Promise<void> {
    if (this.disposal !== undefined || this.domain !== domain) return
    const table = domain.table('settings')
    const saved = table.get(OVERRIDES_KEY)
    const base = saved === undefined ? {} : this.pruneOverrides(saved)
    const replay = this.preStoragePatches
    this.preStoragePatches = []
    const next = replay.reduce<StoredSettingsOverrides>((current, raw) => {
      try {
        return this.resolvePatch(current, raw)
      } catch (error) {
        this.ctx.logger?.warn?.(
          `acp-agents: dropped a runtime settings change made before storage attached: ${error instanceof Error ? error.message : String(error)}`,
        )
        return current
      }
    }, base)
    this.table = table
    if (JSON.stringify(next) !== JSON.stringify(base)) {
      // Keep the merged result in memory even if this write fails; persist already logged it.
      await this.persist(next).catch(() => {})
    }
    const changed = JSON.stringify(this.overrides) !== JSON.stringify(next)
    this.overrides = next
    if (changed) this.notify('hydrate')
  }

  /** Close `expected` (or whichever domain is open) after pending writes drain. Idempotent. */
  private async closeDomain(expected?: Domain<typeof acpSettingsDomain>): Promise<void> {
    await this.writes.flush()
    const current = this.domain
    if (current === undefined || (expected !== undefined && current !== expected)) return
    this.domain = undefined
    this.table = undefined
    await current.close().catch(() => {})
  }

  private logStorageError(error: unknown): void {
    const message = `acp-agents: failed to open runtime settings storage; persisted restrictions could not be loaded: ${error instanceof Error ? error.message : String(error)}`
    const logger = this.ctx.logger as { error?: (msg: string) => void; warn?: (msg: string) => void } | undefined
    if (typeof logger?.error === 'function') logger.error(message)
    else logger?.warn?.(message)
  }

  private persist(next: StoredSettingsOverrides): Promise<void> {
    return this.writes.enqueue(async () => {
      const table = this.table
      if (table === undefined) return
      if (hasAnyOverride(next)) {
        await table.put(OVERRIDES_KEY, next)
      } else {
        await table.delete(OVERRIDES_KEY)
      }
    }).catch((error: unknown) => {
      this.ctx.logger?.warn?.(
        `acp-agents: failed to persist runtime settings: ${error instanceof Error ? error.message : String(error)}`,
      )
      throw error
    })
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
