import type { AcpConfigOption, AcpModelChoice, AcpObservedCatalog, AcpProfileView } from './session-protocol.js'
import type { ObservedCatalogRecord } from './session-schema.js'

type Profile = Pick<AcpProfileView, 'modelConfigId' | 'effortConfigId'> | undefined

export function findOption<T extends { readonly id: string; readonly category?: string }>(
  options: readonly T[],
  explicitId: string | undefined,
  category: string,
  fallbackIds: readonly string[],
): T | undefined {
  if (explicitId !== undefined) return options.find((option) => option.id === explicitId)
  return options.find((option) => option.category === category)
    ?? fallbackIds.map((id) => options.find((option) => option.id === id)).find((option) => option !== undefined)
}

/** Resolve the same options in the selector, the persisted catalog and live ACP negotiation. */
export function modelOptions(options: readonly AcpConfigOption[], profile: Profile) {
  return {
    model: findOption(options, profile?.modelConfigId, 'model', ['model']),
    effort: findOption(options, profile?.effortConfigId, 'thought_level', ['reasoning_effort', 'effort', 'thought_level']),
  }
}

export function modelChoice(options: readonly AcpConfigOption[], profile: Profile): AcpModelChoice | undefined {
  const { model, effort } = modelOptions(options, profile)
  if (typeof model?.currentValue !== 'string' || !model.currentValue.trim()) return undefined
  return {
    model: model.currentValue,
    ...typeof effort?.currentValue === 'string' ? { effort: effort.currentValue } : {},
  }
}

function choices(option: AcpConfigOption) {
  return [
    ...(option.options ?? []).map(({ value, name }) => ({ id: value, name })),
    ...(option.groups ?? []).flatMap(group => group.options.map(({ value, name }) => ({
      id: value, name, group: group.name || group.group,
    }))),
  ]
}

/** Check the live values independently of any cached choices or outstanding selection failure. */
export function modelConflict(options: readonly AcpConfigOption[], profile: Profile): string | undefined {
  const { model, effort } = modelOptions(options, profile)
  for (const option of [model, effort]) {
    if (option?.type !== 'select') continue
    const offered = choices(option)
    if (offered.length && !offered.some(({ id }) => id === option.currentValue)) {
      return `"${String(option.currentValue)}" is not offered by "${option.id}"`
    }
  }
  return undefined
}

/** Only the selected model owns the advertised effort list. Never infer options for its siblings. */
export function observeCatalog(
  options: readonly AcpConfigOption[], profile: Profile, previous?: AcpObservedCatalog,
): ObservedCatalogRecord | undefined {
  const { model, effort } = modelOptions(options, profile)
  if (model?.type !== 'select') return undefined
  const models = choices(model)
  const current = model.currentValue
  const efforts = effort?.type === 'select' ? choices(effort).map(({ id, name }) => ({ id, name })) : []
  const prior = previous?.effortsByModel
  const observed = typeof current === 'string' && models.some(({ id }) => id === current)
  if (previous && JSON.stringify(models) === JSON.stringify(previous.models)
    && (!observed || JSON.stringify(efforts) === JSON.stringify(previous.effortsByModel[current]))) return undefined
  const effortsByModel = Object.fromEntries(models.flatMap<[string, typeof efforts]>(({ id }) => {
    if (id === current) return [[id, efforts]]
    return prior && Object.hasOwn(prior, id) ? [[id, [...prior[id]]]] : []
  }))
  return { models, effortsByModel }
}
