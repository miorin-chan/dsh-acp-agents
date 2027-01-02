/**
 * Pure composer target resolution, offline Hero option synthesis, and shared
 * host-service readers for native `InputBar` embedding.
 *
 * @module @miorin/dsh-acp-agents/client/composer-target
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  ComposerAttachment,
  DraftFileUploads,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { modelOptions } from '@miorin/acp-client/core'
import type {
  AcpConfigOption,
  AcpConfigValue,
  AcpConversationView,
  AcpObservedCatalog,
  AcpProfilePreference,
  AcpProfileView,
} from '../lib/session-protocol.js'
import type { SemanticInputLike } from './draft-serializer.js'
import type { SessionT } from './locale.js'
import { isModeOption } from './session-composer.js'
import {
  hasPendingInteraction,
  readConversationState,
  resolveHeroModeForBlank,
  type SessionStoreSnapshot,
} from './session-store.js'

export interface SessionSummaryLike {
  readonly id?: string
  readonly blank?: boolean
  readonly cwd?: string
}

export interface WorkspaceItemLike {
  readonly workspaceId?: string
  readonly path?: string
  readonly sessionIds?: readonly string[]
}

export interface InputStateLike {
  readonly draft: string
  readonly attachmentIds: readonly string[]
  readonly phase: 'plain' | 'adjudicating' | 'claimed' | 'submitting' | 'sending'
}

export interface FileUploadsStoreLike {
  getSnapshot(): DraftFileUploads
}

export interface ComposerBlockStoreLike {
  getSnapshot(): { readonly reason: string } | undefined
}

export interface ComposerBlocksLike {
  set(sessionId: SessionId, block: { readonly reason: string } | undefined): void
  storeFor(sessionId: SessionId): ComposerBlockStoreLike
}

export interface ConversationServiceLike {
  readonly input?: { for?(ctx: Context): SemanticInputLike }
  readonly blocks?: ComposerBlocksLike
  readonly fileUploads?: FileUploadsStoreLike
  resolveDraftAttachments?(ids: readonly string[]): readonly ComposerAttachment[]
  releaseDraftAttachments?(attachments: readonly ComposerAttachment[]): void
  sendSession?: (
    session: { readonly sessionId: SessionId },
    text: string,
    attachmentIds: readonly string[],
    mode: 'queue' | 'steer',
    signal?: AbortSignal,
    accept?: () => void,
  ) => Promise<{ readonly kind: 'success' | 'error'; readonly text?: string }>
  send?: (text: string) => Promise<void>
  cancel?: () => Promise<void>
  ctx?: Context
}

export interface SessionsServiceLike {
  binding?(sessionId: SessionId): { readonly sessionId: SessionId; readonly ctx: Context } | undefined
  scopeOf?(ctx: Pick<Context, 'get'>): SessionId | undefined
}

export interface InputTriggersServiceLike {
  sessionOf?(ctx: Context): {
    serializeReference(source: string, ref: string, signal: AbortSignal): Promise<string>
  } | undefined
}

export type ResolvedTarget =
  | { readonly kind: 'native' }
  | {
      readonly kind: 'hero'
      readonly profileId: string
      readonly profileLabel: string
      readonly autoLoad: boolean
      readonly cwd: string
      readonly workspaceId: string | undefined
      readonly staged: NonNullable<SessionStoreSnapshot['state']>['staged']
      readonly draftOptions: Readonly<Record<string, AcpConfigValue>> | undefined
      readonly offlineOptions: readonly AcpConfigOption[]
      readonly workspaceDefaultsReady: boolean
    }
  | {
      readonly kind: 'active'
      readonly view: AcpConversationView
      readonly readOnly: boolean
    }

export function readOnlyMessage(state: ReturnType<typeof readConversationState>, t: SessionT): string | undefined {
  if (state?.readOnlyHint === 'resumeFailedHint') return state.view.lastError ?? t('resumeFailedHint')
  return state?.readOnlyHint === undefined ? undefined : t(state.readOnlyHint, { profile: state.view.profileLabel })
}

export function sameBinding(before: AcpConversationView, after: AcpConversationView | undefined): boolean {
  return after !== undefined && before.profileId === after.profileId && before.id === after.id
    && (before.acpSessionId === after.acpSessionId || (before.status === 'starting' && !before.hasSession))
}

export function isNormalIdle(view: AcpConversationView, cancelling = false): boolean {
  return view.status === 'idle'
    && (!view.stopReason || view.stopReason === 'end_turn')
    && (view.queue?.count ?? 0) === 0
    && !hasPendingInteraction(view)
    && !view.cancelling
    && !cancelling
}

function optionChoicesOf(option: AcpConfigOption) {
  return [
    ...(option.options ?? []),
    ...(option.groups ?? []).flatMap(group => group.options),
  ]
}

function buildModelOptionFromCatalog(
  optionId: string,
  catalog: AcpObservedCatalog,
  currentValue: string,
): AcpConfigOption {
  const ungrouped: { value: string; name: string }[] = []
  const groupMap = new Map<string, { value: string; name: string }[]>()
  for (const item of catalog.models) {
    if (item.group !== undefined && item.group !== '') {
      let bucket = groupMap.get(item.group)
      if (bucket === undefined) {
        bucket = []
        groupMap.set(item.group, bucket)
      }
      bucket.push({ value: item.id, name: item.name })
    } else {
      ungrouped.push({ value: item.id, name: item.name })
    }
  }
  const groups = [...groupMap.entries()].map(([name, options]) => ({ name, options }))
  return {
    id: optionId,
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue,
    ...ungrouped.length === 0 ? {} : { options: ungrouped },
    ...groups.length === 0 ? {} : { groups },
  }
}

/** Synthesize offline Hero config options from cached schemas/catalogs, persisted preferences, and draft overrides. */
export function buildOfflineHeroOptions(
  profile: AcpProfileView,
  catalog: AcpObservedCatalog | undefined,
  observedOptions: readonly AcpConfigOption[] | undefined,
  preference: AcpProfilePreference | undefined,
  draftOptions: Readonly<Record<string, AcpConfigValue>> | undefined,
): readonly AcpConfigOption[] {
  const base = observedOptions !== undefined && observedOptions.length > 0
    ? observedOptions.map(option => ({ ...option }))
    : []

  if (base.length === 0 && catalog !== undefined && catalog.models.length > 0) {
    const preferredModel = preference?.model ?? profile.model
    const selectedModel = preferredModel !== undefined && catalog.models.some(item => item.id === preferredModel)
      ? preferredModel
      : catalog.models[0]!.id
    const modelId = profile.modelConfigId ?? 'model'
    base.push(buildModelOptionFromCatalog(modelId, catalog, selectedModel))
    const efforts = catalog.effortsByModel[selectedModel]
    if (efforts !== undefined && efforts.length > 0) {
      const preferredEffort = preference?.effort ?? profile.effort
      const selectedEffort = preferredEffort !== undefined && efforts.some(item => item.id === preferredEffort)
        ? preferredEffort
        : efforts[0]!.id
      base.push({
        id: profile.effortConfigId ?? 'reasoning_effort',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue: selectedEffort,
        options: efforts.map(item => ({ value: item.id, name: item.name })),
      })
    }
    return base
  }

  if (base.length === 0) return []
  const { model: modelOpt, effort: effortOpt } = modelOptions(base, profile)
  let selectedModel: string | undefined = typeof modelOpt?.currentValue === 'string' ? modelOpt.currentValue : undefined
  const modelId = modelOpt?.id
  const effortId = effortOpt?.id

  const result: AcpConfigOption[] = []
  for (const option of base) {
    if (option.id === modelId && option.type === 'select') {
      const choices = optionChoicesOf(option)
      const preferred = preference?.model ?? profile.model
      const nextValue = preferred !== undefined && (choices.length === 0 || choices.some(c => c.value === preferred))
        ? preferred
        : option.currentValue
      if (typeof nextValue === 'string') selectedModel = nextValue
      result.push(nextValue === option.currentValue ? option : { ...option, currentValue: nextValue })
      continue
    }
    if (option.id === effortId) {
      if (option.type !== 'select') {
        result.push(option)
        continue
      }
      const observedEfforts = selectedModel !== undefined && catalog !== undefined && Object.hasOwn(catalog.effortsByModel, selectedModel)
        ? catalog.effortsByModel[selectedModel]
        : undefined
      if (observedEfforts !== undefined && observedEfforts.length === 0) continue
      const nextOptions = observedEfforts !== undefined
        ? observedEfforts.map(item => ({ value: item.id, name: item.name }))
        : undefined
      const choices = nextOptions ?? optionChoicesOf(option)
      const preferred = preference?.effort ?? profile.effort
      const currentValid = typeof option.currentValue === 'string'
        && (choices.length === 0 || choices.some(c => c.value === option.currentValue))
      const nextValue = preferred !== undefined && (choices.length === 0 || choices.some(c => c.value === preferred))
        ? preferred
        : currentValid
          ? option.currentValue
          : (choices[0]?.value ?? option.currentValue)
      result.push({
        ...option,
        ...nextOptions !== undefined ? { options: nextOptions, groups: undefined } : {},
        currentValue: nextValue,
      })
      continue
    }

    const draftVal = draftOptions !== undefined && Object.hasOwn(draftOptions, option.id)
      ? draftOptions[option.id]
      : undefined
    const staticVal = profile.sessionOptions !== undefined && Object.hasOwn(profile.sessionOptions, option.id)
      ? profile.sessionOptions[option.id]
      : undefined
    const modeFallbackVal = isModeOption(option) ? profile.presetMode : undefined
    const candidate = draftVal ?? staticVal ?? modeFallbackVal
    if (candidate === undefined) {
      result.push(option)
      continue
    }
    if (option.type === 'boolean') {
      result.push(typeof candidate === 'boolean' ? { ...option, currentValue: candidate } : option)
      continue
    }
    const choices = optionChoicesOf(option)
    if (typeof candidate === 'string' && (choices.length === 0 || choices.some(c => c.value === candidate))) {
      result.push({ ...option, currentValue: candidate })
    } else {
      result.push(option)
    }
  }
  return result
}

export function resolveComposerTarget(
  snapshot: SessionStoreSnapshot,
  sessionId: string,
  session: SessionSummaryLike | undefined,
  workspaces: readonly WorkspaceItemLike[],
  workspaceDefaultsReady: boolean,
): ResolvedTarget {
  if (snapshot.unavailable) return { kind: 'native' }
  const state = readConversationState(snapshot, sessionId)
  if (state !== undefined) {
    return { kind: 'active', view: state.view, readOnly: state.readOnlyHint !== undefined }
  }
  const isBlank = session?.blank === true
  if (!isBlank) return { kind: 'native' }
  const sessionCwd = session?.cwd?.trim()
  const workspace = workspaces.find(item => item.sessionIds?.includes(sessionId) === true)
    ?? workspaces.find(item => sessionCwd !== undefined && sessionCwd !== '' && item.path === sessionCwd)
  const heroMode = resolveHeroModeForBlank(snapshot, sessionId, workspace?.workspaceId)
  if (heroMode.kind !== 'acp') return { kind: 'native' }
  const profile = snapshot.state?.profiles.find(item => item.id === heroMode.profileId)
  if (profile === undefined) return { kind: 'native' }
  const cwd = snapshot.stagedFocus?.cwd
    ?? (sessionCwd !== undefined && sessionCwd !== '' ? sessionCwd : undefined)
    ?? workspace?.path?.trim()
    ?? snapshot.state?.defaultCwd?.trim()
    ?? ''
  const candidateStaged = snapshot.state?.staged
  const activeStaged = candidateStaged !== undefined
    && candidateStaged.profileId === profile.id
    && cwd !== ''
    && candidateStaged.cwd === cwd
    ? candidateStaged
    : undefined
  const draftOptions = snapshot.blankSessions[sessionId]?.draftOptions[profile.id]
  const offlineOptions = buildOfflineHeroOptions(
    profile,
    snapshot.state?.observedCatalogs?.[profile.id],
    snapshot.state?.observedOptions?.[profile.id],
    snapshot.state?.preferences?.[profile.id],
    draftOptions,
  )
  return {
    kind: 'hero',
    profileId: profile.id,
    profileLabel: profile.label,
    autoLoad: profile.autoLoad === true,
    cwd,
    workspaceId: workspace?.workspaceId,
    staged: activeStaged,
    draftOptions,
    offlineOptions,
    workspaceDefaultsReady,
  }
}

export function readScopeServices(scope: Pick<Context, 'get'>) {
  const getter = (scope as { get?(name: string): unknown }).get
  return {
    sessions: getter?.call(scope, 'sessions') as SessionsServiceLike | undefined,
    conversation: getter?.call(scope, 'conversation') as ConversationServiceLike | undefined,
    inputTriggers: getter?.call(scope, 'inputTriggers') as InputTriggersServiceLike | undefined,
  }
}
