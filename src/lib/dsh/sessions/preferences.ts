/**
 * Per-profile model/effort preference, observed catalog, observed options,
 * and last-executor persistence helpers.
 *
 * @module @miorin/dsh-acp-agents/dsh/sessions/preferences
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  AcpError,
  modelOptions,
  observeCatalog,
  optionValues,
  validateConfigOptionValue,
  type AcpConfigOption,
  type AcpConfigValue,
  type AcpObservedCatalog,
  type ProfileConfig,
} from '../../acp-client.js'
import type {
  ConversationRecord,
  HeroPreferenceRecord,
  ObservedCatalogRecord,
  ProfilePreference,
  conversationDomain,
} from './schema.js'

export function cloneObservedCatalog(catalog: AcpObservedCatalog): ObservedCatalogRecord {
  return {
    models: catalog.models.map(entry => ({ ...entry })),
    effortsByModel: Object.fromEntries(
      Object.entries(catalog.effortsByModel).map(([modelId, efforts]) => [
        modelId,
        efforts.map(effort => ({ ...effort })),
      ]),
    ),
  }
}

export function cloneConfigOptions(options: readonly AcpConfigOption[]): ConversationRecord['configOptions'] {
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


export interface PreferencesState {
  readonly ctx: Pick<Context, 'logger'>
  readonly preferences: Map<string, ProfilePreference>
  readonly catalogs: Map<string, ObservedCatalogRecord>
  readonly observedOptions: Map<string, ConversationRecord['configOptions']>
  readonly mutatedObservedOptions: Set<string>
  readonly mutatedPreferences: Set<string>
  readonly profileWrites: Map<string, Promise<void>>
  lastExecutor: HeroPreferenceRecord | undefined
  mutatedLastExecutor: boolean
  readonly domain: Domain<typeof conversationDomain> | undefined
  readonly preferencesTable: KvTable<string, ProfilePreference> | undefined
  readonly isDisposed: boolean
  knownProfile(profileId: string): ProfileConfig | undefined
  profileOf(profileId: string): ProfileConfig
  notifyCatalogChanged(): void
}

export function setProfilePreference(
  state: PreferencesState,
  profileId: string,
  model: string | undefined,
  effort: string | undefined,
): void {
  const prev = state.preferences.get(profileId)
  if (model === prev?.model && effort === prev?.effort) return
  if (model === undefined && effort === undefined) {
    state.preferences.delete(profileId)
  } else {
    state.preferences.set(profileId, {
      ...model === undefined ? {} : { model },
      ...effort === undefined ? {} : { effort },
    })
  }
  void persistProfilePreference(state, profileId)
}

export function launchPreferenceArgsOf(state: PreferencesState, profileId: string): {
  readonly preferredModel?: string
  readonly preferredEffort?: string
  readonly onStalePreference?: (field: 'model' | 'effort', value: string, reason: string) => void
} {
  const pref = state.preferences.get(profileId)
  if (pref === undefined || (pref.model === undefined && pref.effort === undefined)) return {}
  return {
    ...pref.model === undefined ? {} : { preferredModel: pref.model },
    ...pref.effort === undefined ? {} : { preferredEffort: pref.effort },
    onStalePreference: (field, value) => {
      const current = state.preferences.get(profileId)
      if (current?.[field] !== value) return
      setProfilePreference(state, profileId, field === 'model' ? undefined : current.model, field === 'effort' ? undefined : current.effort)
    },
  }
}

export function rememberProfileSelection(
  state: PreferencesState,
  profileId: string,
  optionId: string,
  requestedValue: AcpConfigValue,
  beforeOptions: readonly AcpConfigOption[],
  afterOptions: readonly AcpConfigOption[],
): void {
  if (typeof requestedValue !== 'string') return
  const profile = state.knownProfile(profileId)
  const { model: beforeModel, effort: beforeEffort } = modelOptions(beforeOptions, profile)
  const { model: afterModel, effort: afterEffort } = modelOptions(afterOptions, profile)

  const isModel = optionId === beforeModel?.id || optionId === afterModel?.id
  const isEffort = !isModel && (optionId === beforeEffort?.id || optionId === afterEffort?.id)
  if (!isModel && !isEffort) return

  const afterEffortChoices = afterEffort !== undefined ? optionValues(afterEffort) : []
  const effortChoices = afterEffortChoices.length > 0
    ? afterEffortChoices
    : (beforeEffort !== undefined ? optionValues(beforeEffort) : [])
  if (requestedValue === '') {
    if (!isEffort || !effortChoices.includes('')) return
  } else if (requestedValue.trim() === '') {
    return
  }

  const prev = state.preferences.get(profileId)
  let nextModel = prev?.model
  let nextEffort = prev?.effort
  if (isModel) {
    nextModel = typeof afterModel?.currentValue === 'string' && afterModel.currentValue.trim() !== ''
      ? afterModel.currentValue
      : requestedValue
    if (nextEffort !== undefined && afterEffort !== undefined) {
      if (afterEffortChoices.length > 0 && !afterEffortChoices.includes(nextEffort)) nextEffort = undefined
    }
  } else {
    nextEffort = typeof afterEffort?.currentValue === 'string'
      && (afterEffort.currentValue.trim() !== '' || (afterEffort.currentValue === '' && effortChoices.includes('')))
      ? afterEffort.currentValue
      : requestedValue
  }
  setProfilePreference(state, profileId, nextModel, nextEffort)
}

export function setLastExecutorPreference(state: PreferencesState, target: HeroPreferenceRecord | undefined): void {
  if (
    state.lastExecutor?.kind === target?.kind
    && (state.lastExecutor?.kind !== 'acp' || (target?.kind === 'acp' && state.lastExecutor.profileId === target.profileId))
  ) {
    return
  }
  state.lastExecutor = target
  void persistLastExecutorPreference(state)
}

export function persistLastExecutorPreference(state: PreferencesState): Promise<void> {
  if (state.isDisposed) return Promise.resolve()
  const table = state.domain?.table('ui_state')
  if (table === undefined) {
    state.mutatedLastExecutor = true
    return Promise.resolve()
  }
  const snapshot = state.lastExecutor
  return writeProfileQueue(state, '__ui_state__', async () => {
    if (state.lastExecutor !== snapshot) return
    if (snapshot === undefined) await table.delete('hero')
    else await table.put('hero', snapshot)
  })
}

export function recordObservedProfileOptions(
  state: PreferencesState,
  profileId: string,
  options: readonly AcpConfigOption[],
  isInitialBaseline: boolean,
): void {
  if (options.length === 0) return
  const prev = state.observedOptions.get(profileId)
  const cloned = cloneConfigOptions(options)
  const next = isInitialBaseline || prev === undefined
    ? cloned
    : cloned.map(opt => {
        const prior = prev.find(candidate => candidate.id === opt.id && candidate.type === opt.type)
        if (prior === undefined) return opt
        if (opt.type === 'boolean') return { ...opt, currentValue: prior.currentValue }
        const values = optionValues(opt)
        if (typeof prior.currentValue === 'string' && (values.length === 0 || values.includes(prior.currentValue))) {
          return { ...opt, currentValue: prior.currentValue }
        }
        return opt
      })
  if (prev !== undefined && JSON.stringify(prev) === JSON.stringify(next)) return
  state.observedOptions.set(profileId, next)
  void persistObservedProfileOptions(state, profileId)
}

export function persistObservedProfileOptions(state: PreferencesState, profileId: string): Promise<void> {
  if (state.isDisposed) return Promise.resolve()
  const table = state.domain?.table('observed_options')
  if (table === undefined) {
    state.mutatedObservedOptions.add(profileId)
    return Promise.resolve()
  }
  const snapshot = state.observedOptions.get(profileId)
  return writeProfileQueue(state, profileId, async () => {
    if (state.observedOptions.get(profileId) !== snapshot) return
    if (snapshot === undefined || snapshot.length === 0) await table.delete(profileId)
    else await table.put(profileId, snapshot)
  })
}

export function applyOfflineProfileConfigValue(
  state: PreferencesState,
  profileId: string,
  optionId: string,
  value: AcpConfigValue,
): void {
  const profile = state.profileOf(profileId)
  if (typeof value !== 'string') {
    throw new AcpError('configuration', `option "${optionId}" is not a persisted profile model/effort preference`)
  }
  const baseOptions = state.observedOptions.get(profile.id) ?? []
  const catalog = state.catalogs.get(profile.id)
  const { model: modelOpt, effort: effortOpt } = modelOptions(baseOptions, profile)
  const modelId = modelOpt?.id ?? profile.modelConfigId ?? 'model'
  const effortId = effortOpt?.id ?? profile.effortConfigId ?? 'effort'
  const isModel = optionId === modelId
  const isEffort = !isModel && optionId === effortId
  if (!isModel && !isEffort) {
    throw new AcpError('configuration', `option "${optionId}" is not a persisted profile model/effort preference`)
  }

  const prev = state.preferences.get(profile.id)
  if (isModel) {
    if (value.trim() === '') throw new AcpError('configuration', `Model "${value}" is unavailable`)
    if (catalog !== undefined && catalog.models.length > 0 && !catalog.models.some(item => item.id === value)) {
      throw new AcpError('configuration', `Model "${value}" is unavailable`)
    }
    if ((catalog === undefined || catalog.models.length === 0) && modelOpt?.type === 'select') {
      validateConfigOptionValue(modelOpt, value)
    }
    let nextEffort = prev?.effort
    const knownEfforts = catalog !== undefined && Object.hasOwn(catalog.effortsByModel, value)
      ? catalog.effortsByModel[value]
      : undefined
    if (nextEffort !== undefined && knownEfforts !== undefined && !knownEfforts.some(item => item.id === nextEffort)) {
      nextEffort = undefined
    }
    setProfilePreference(state, profile.id, value, nextEffort)
  } else {
    const currentModel = prev?.model
      ?? profile.model
      ?? (typeof modelOpt?.currentValue === 'string' && modelOpt.currentValue.trim() !== '' ? modelOpt.currentValue : undefined)
    const knownEfforts = currentModel !== undefined && catalog !== undefined && Object.hasOwn(catalog.effortsByModel, currentModel)
      ? catalog.effortsByModel[currentModel]
      : undefined
    const fallbackChoices = effortOpt?.type === 'select' ? optionValues(effortOpt) : []
    if (knownEfforts !== undefined) {
      if (!knownEfforts.some(item => item.id === value)) {
        throw new AcpError('configuration', `Model "${currentModel}" offers no reasoning effort "${value}"`)
      }
    } else if (fallbackChoices.length > 0) {
      if (!fallbackChoices.includes(value)) {
        throw new AcpError('configuration', `Reasoning effort "${value}" is unavailable`)
      }
    } else if (value.trim() === '') {
      throw new AcpError('configuration', `Reasoning effort "${value}" is unavailable`)
    }
    setProfilePreference(state, profile.id, prev?.model, value)
  }
  state.notifyCatalogChanged()
}

export function applyOfflineProfileModelValue(
  state: PreferencesState,
  profileId: string,
  model: string,
  effort: string | undefined,
): void {
  const profile = state.profileOf(profileId)
  const catalog = state.catalogs.get(profile.id)
  if (catalog !== undefined && catalog.models.length > 0 && !catalog.models.some(item => item.id === model)) {
    throw new AcpError('configuration', `Model "${model}" is unavailable`)
  }
  if (effort !== undefined) {
    const knownEfforts = catalog !== undefined && Object.hasOwn(catalog.effortsByModel, model)
      ? catalog.effortsByModel[model]
      : undefined
    if (knownEfforts !== undefined && !knownEfforts.some(item => item.id === effort)) {
      throw new AcpError('configuration', `Model "${model}" offers no reasoning effort "${effort}"`)
    }
  }
  setProfilePreference(state, profile.id, model, effort)
  state.notifyCatalogChanged()
}

export function persistProfilePreference(state: PreferencesState, profileId: string): Promise<void> {
  if (state.isDisposed) return Promise.resolve()
  const table = state.preferencesTable
  if (table === undefined) {
    state.mutatedPreferences.add(profileId)
    return Promise.resolve()
  }
  const snapshot = state.preferences.get(profileId)
  return writeProfileQueue(state, profileId, async () => {
    if (state.preferences.get(profileId) !== snapshot) return
    if (snapshot === undefined || (snapshot.model === undefined && snapshot.effort === undefined)) {
      await table.delete(profileId)
    } else {
      await table.put(profileId, snapshot)
    }
  })
}

export function persistProfileCatalog(state: PreferencesState, profileId: string, catalog: ObservedCatalogRecord): void {
  const table = state.domain?.table('observed_catalog')
  if (table === undefined || state.isDisposed) return
  void writeProfileQueue(state, profileId, async () => {
    if (state.catalogs.get(profileId) === catalog) await table.put(profileId, catalog)
  })
}

export function writeProfileQueue(state: PreferencesState, profileId: string, write: () => Promise<void>): Promise<void> {
  const previous = state.profileWrites.get(profileId) ?? Promise.resolve()
  const next = previous.then(write).catch(error => {
    state.ctx.logger.warn(`acp-agents: interactive profile write failed: ${error instanceof Error ? error.message : String(error)}`)
  })
  state.profileWrites.set(profileId, next)
  return next
}
