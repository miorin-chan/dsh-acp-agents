/**
 * Pure-plugin integration embedding interactive ACP controls directly inside
 * DSH's native `InputBar` and Lexical `DraftEditor`.
 *
 * Contributes:
 * 1. Dynamic `conversation.input.placeholder` chain entries for ACP Hero and
 *    active ACP sessions.
 * 2. `conversation.input.left` (`id: 'acp-controls'`, `order: -10`):
 *    DOM marker `<span data-acp-composer="hero" | "active" hidden />`, Hero
 *    preload chip, Mode + extra ACP config selectors, and conditional inline
 *    `"由 DSH 接管"` action when idle with zero release blockers.
 * 3. `conversation.input.right` (`id: 'acp-model-primary'`, `order: 100`):
 *    combined `AcpModelEffortSelector` plus a `createPortal` primary
 *    Send/Queue/Steer/Resume-Queue/Stop button stack mounted into `.trailing`
 *    so it stays pinned to the rightmost edge even when native Voice Input
 *    expands.
 * 4. `conversation.hero.frame` HOC (`id: 'acp-input-keymap'`): capture-phase
 *    `Enter` / `Cmd+Enter` interception with CJK IME 10ms `compositionend`
 *    guard, trigger-menu highlight bypass, and claimed leading `/` command
 *    bypass.
 * 5. Thin `ctx.conversation` wrapper routing programmatic `sendSession`,
 *    `send`, and `cancel` targeting ACP-owned sessions through `AcpSessionStore`
 *    (restored cleanly on disposal).
 * 6. Native `conversation.blocks` lock sync for read-only and failed resume
 *    states without overwriting blocks owned by other plugins.
 *
 * @module @miorin/dsh-acp-agents/client/input-integration
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import { createPortal } from '@miorin/workbench-ui/portal'
import { isComposingEvent, isExclusiveModifier } from '@miorin/workbench-ui/keyboard'
import type { Context } from '@deepseek-ai/cordis'
import type {
  ComposerAttachment,
  DraftFileUploads,
  DraftSnapshot,
  SessionInput,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  Button,
  formatQuoteText,
  IconLoadingOutlineRegular,
  IconPlayOutlineRegular,
  IconSendOutlineRegular,
  IconSettingsOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconTriangleRightFillRegular,
  Menu,
  Tooltip,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { modelOptions } from '@miorin/acp-client/core'
import {
  MAX_IMAGE_BASE64_LENGTH,
  type AcpConfigOption,
  type AcpConfigValue,
  type AcpConversationView,
  type AcpObservedCatalog,
  type AcpProfilePreference,
  type AcpProfileView,
  type AcpPromptAttachment,
} from '../lib/session-protocol.js'
import { OWNED_COMPOSER, useAncestorFlag } from './ancestor-flag.js'
import { SESSION_NS, type ConversationT, type SessionT } from './locale.js'
import {
  MESSAGE_MOTION_SERVICE,
  readFirstMessageMotion,
  type FirstMessageMotionLike,
} from './message-motion.js'
import {
  createSubmissionRuntime,
  resolveBusySubmitMode,
  type BusyEnterBehavior,
  type SubmissionRuntime,
} from './presentation-policy.js'
import { releaseBlockersForConversation } from './session-actions.js'
import type { SessionDialogRequest } from './session-actions.js'
import {
  AcpModelEffortSelector,
  currentDisplayName,
  isModeOption,
  menuEntriesForOption,
  OPTION_VALUE_SEP,
  optionLabel,
  ToolbarSelector,
} from './session-composer.js'
import {
  canSteerConversation,
  hasPendingInteraction,
  readConversationState,
  resolveHeroModeForBlank,
  resolveHeroSelectionSeq,
  type AcpSessionStore,
  type SessionStoreSnapshot,
} from './session-store.js'

const COMPOSER_CARD_SELECTOR = '[data-composer-card]'
const COMPOSER_EDITOR_SELECTOR = '[data-composer-input][contenteditable="true"]'
const HIGHLIGHTED_CANDIDATE_SELECTOR = '[data-trigger-menu] [role="listbox"][aria-activedescendant]'
const QUOTE_SEPARATOR = '\n\n'
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

type ImageMediaType = Extract<AcpPromptAttachment, { readonly type: 'image' }>['mediaType']

type DraftToken = { readonly kind: 'text'; text: string } | { readonly kind: 'quote'; readonly text: string }

interface DraftSpan {
  readonly offset: number
  readonly length: number
  readonly token: DraftToken
}

interface SessionSummaryLike {
  readonly id?: string
  readonly blank?: boolean
  readonly cwd?: string
}

interface WorkspaceItemLike {
  readonly workspaceId?: string
  readonly path?: string
  readonly sessionIds?: readonly string[]
}

interface InputStateLike {
  readonly draft: string
  readonly attachmentIds: readonly string[]
  readonly phase: 'plain' | 'adjudicating' | 'claimed' | 'submitting' | 'sending'
}

interface SemanticInputLike extends SessionInput {
  readonly draftSnapshot?: DraftSnapshot
  setDraft(draft: string): void
}

interface FileUploadsStoreLike {
  getSnapshot(): DraftFileUploads
}

interface ComposerBlockStoreLike {
  getSnapshot(): { readonly reason: string } | undefined
}

interface ComposerBlocksLike {
  set(sessionId: SessionId, block: { readonly reason: string } | undefined): void
  storeFor(sessionId: SessionId): ComposerBlockStoreLike
}

interface ConversationServiceLike {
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

interface SessionsServiceLike {
  binding?(sessionId: SessionId): { readonly sessionId: SessionId; readonly ctx: Context } | undefined
  scopeOf?(ctx: Pick<Context, 'get'>): SessionId | undefined
}

interface InputTriggersServiceLike {
  sessionOf?(ctx: Context): {
    serializeReference(source: string, ref: string, signal: AbortSignal): Promise<string>
  } | undefined
}

interface DynamicSlotHost {
  inject(slot: string, callback: () => () => void): () => void
  register(
    options: {
      readonly name: string
      readonly id?: string
      readonly order?: number
      readonly priority?: number
      readonly locale?: string
      readonly select?: (owner: Record<string, unknown>) => unknown
    },
    component: (props: Record<string, unknown>) => unknown,
  ): () => void
}

interface ComposerEnterHandler {
  readonly anchor: HTMLElement
  handleEnter(accelerated: boolean, editor: HTMLElement, card: HTMLElement): boolean
}

type AttachEnterHandler = (card: HTMLElement, handler: ComposerEnterHandler) => () => void
const ComposerEnterContext = createContext<AttachEnterHandler | null>(null)

function pushTokenText(tokens: DraftToken[], text: string): void {
  if (text === '') return
  const last = tokens.at(-1)
  if (last?.kind === 'text') last.text += text
  else tokens.push({ kind: 'text', text })
}

function lineBreaks(whitespace: string): string {
  return whitespace.replace(/[^\n]/gu, '')
}

function joinQuoteBoundaries(tokens: readonly DraftToken[]): string {
  return tokens.map((token, index) => {
    const afterQuote = tokens[index - 1]?.kind === 'quote'
    if (token.kind === 'quote') return (afterQuote ? QUOTE_SEPARATOR : '') + formatQuoteText(token.text)
    const beforeQuote = tokens[index + 1]?.kind === 'quote'
    const start = afterQuote ? token.text.length - token.text.trimStart().length : 0
    const end = beforeQuote ? token.text.trimEnd().length : token.text.length
    if (start >= end) return afterQuote && beforeQuote ? QUOTE_SEPARATOR + lineBreaks(token.text) : ''
    return (afterQuote ? QUOTE_SEPARATOR + lineBreaks(token.text.slice(0, start)) : '')
      + token.text.slice(start, end)
      + (beforeQuote ? lineBreaks(token.text.slice(end)) + QUOTE_SEPARATOR : '')
  }).join('')
}

function serializeDraftSnapshot(
  draft: Pick<DraftSnapshot, 'text' | 'references' | 'quotes'>,
  serializeReference: (source: string, ref: string) => Promise<string>,
): string | Promise<string> {
  const build = (references: readonly DraftSpan[]): string => {
    const spans = [
      ...references,
      ...(draft.quotes ?? []).map(quote => ({
        offset: quote.offset,
        length: quote.length,
        token: { kind: 'quote' as const, text: quote.text },
      })),
    ].sort((a, b) => a.offset - b.offset)
    const tokens: DraftToken[] = []
    let cursor = 0
    for (const span of spans) {
      pushTokenText(tokens, draft.text.slice(cursor, span.offset))
      if (span.token.kind === 'text') pushTokenText(tokens, span.token.text)
      else tokens.push(span.token)
      cursor = span.offset + span.length
    }
    pushTokenText(tokens, draft.text.slice(cursor))
    const first = tokens[0]
    if (first?.kind === 'text') first.text = first.text.trimStart()
    const last = tokens.at(-1)
    if (last?.kind === 'text') last.text = last.text.trimEnd()
    return joinQuoteBoundaries(tokens)
  }
  if (draft.references.length === 0) return build([])
  return Promise.all(draft.references.map(async reference => ({
    offset: reference.offset,
    length: reference.length,
    token: { kind: 'text' as const, text: await serializeReference(reference.source, reference.ref) },
  }))).then(build)
}

function readOnlyMessage(state: ReturnType<typeof readConversationState>, t: SessionT): string | undefined {
  if (state?.readOnlyHint === 'resumeFailedHint') return state.view.lastError ?? t('resumeFailedHint')
  return state?.readOnlyHint === undefined ? undefined : t(state.readOnlyHint, { profile: state.view.profileLabel })
}

function base64OfFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      if (typeof result !== 'string') {
        reject(new Error('Image read produced unexpected result'))
        return
      }
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => {
      reject(reader.error ?? new Error('Failed to read image attachment'))
    }
    reader.readAsDataURL(file)
  })
}

async function encodeAttachments(
  attachments: readonly ComposerAttachment[],
  uploads: DraftFileUploads,
  t: SessionT,
): Promise<readonly AcpPromptAttachment[]> {
  if (attachments.length === 0) return []
  // Base64 turns every 3 bytes into 4 characters. Check before reading, since the Host refuses a larger image.
  if (attachments.some(({ kind, file }) => kind === 'image' && Math.ceil(file.size / 3) * 4 > MAX_IMAGE_BASE64_LENGTH)) {
    throw new Error(t('imageTooLarge', { size: Math.floor(MAX_IMAGE_BASE64_LENGTH / 4 * 3 / 1_000_000) }))
  }
  return Promise.all(attachments.map(async (attachment): Promise<AcpPromptAttachment> => {
    if (attachment.kind === 'image') {
      if (!IMAGE_MEDIA_TYPES.has(attachment.file.type)) {
        throw new Error(t('imageUnsupported'))
      }
      const data = await base64OfFile(attachment.file)
      return {
        type: 'image',
        mediaType: attachment.file.type as ImageMediaType,
        data,
        ...(attachment.file.name !== '' ? { name: attachment.file.name } : {}),
      }
    }
    const upload = uploads[attachment.id]
    const uploadFile = upload !== undefined && 'file' in upload
      ? (upload.file as { readonly path?: unknown; readonly uri?: unknown; readonly name?: unknown; readonly mimeType?: unknown })
      : undefined
    const filePath = typeof (attachment.file as File & { readonly path?: unknown }).path === 'string'
      && (attachment.file as File & { readonly path: string }).path !== ''
      ? (attachment.file as File & { readonly path: string }).path
      : (typeof uploadFile?.path === 'string' && uploadFile.path !== '' ? uploadFile.path : undefined)
    const fileUri = typeof uploadFile?.uri === 'string' && uploadFile.uri !== '' ? uploadFile.uri : undefined
    const fileName = attachment.file.name !== ''
      ? attachment.file.name
      : (typeof uploadFile?.name === 'string' && uploadFile.name !== '' ? uploadFile.name : 'file')
    const mimeType = attachment.file.type !== ''
      ? attachment.file.type
      : (typeof uploadFile?.mimeType === 'string' && uploadFile.mimeType !== '' ? uploadFile.mimeType : undefined)
    return {
      type: 'file',
      name: fileName,
      ...(filePath !== undefined ? { path: filePath } : {}),
      ...(fileUri !== undefined ? { uri: fileUri } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
    }
  }))
}

function uploadsPendingText(
  attachments: readonly ComposerAttachment[],
  uploads: DraftFileUploads,
  tConv: ConversationT,
): string | undefined {
  // ACP image attachments are encoded locally from `attachment.file` as base64
  // and do not depend on Host file-upload receipts.
  const fileAttachments = attachments.filter(attachment => attachment.kind === 'file')
  const pending = fileAttachments.some(attachment => uploads[attachment.id]?.status !== 'ready')
  if (!pending) return undefined
  const failed = fileAttachments
    .map(attachment => uploads[attachment.id])
    .find(upload => upload?.status === 'error')
  if (failed?.status === 'error') {
    return failed.message !== '' ? failed.message : tConv('file.uploadFailed')
  }
  return tConv('file.stillUploading')
}

type SubmittedDraft = Pick<DraftSnapshot, 'text' | 'references' | 'quotes'>

function draftOf(shell: SemanticInputLike): SubmittedDraft {
  return shell.draftSnapshot ?? { text: shell.state.getSnapshot().draft, references: [] }
}

function sameAttachments(ids: readonly string[], attachments: readonly ComposerAttachment[]): boolean {
  return ids.length === attachments.length && ids.every((id, index) => attachments[index]?.id === id)
}

function clearSubmittedDraft(
  shell: SemanticInputLike,
  conversation: ConversationServiceLike,
  submitted: SubmittedDraft,
  attachments: readonly ComposerAttachment[],
  card?: HTMLElement | null,
): void {
  // A slow receipt must not erase newer edits, including references with unchanged display text.
  const current = draftOf(shell)
  if (JSON.stringify(submitted.references) === JSON.stringify(current.references)
    && JSON.stringify(submitted.quotes) === JSON.stringify(current.quotes)) {
    if (submitted.text === current.text) {
      shell.setDraft('')
      if (card?.hasAttribute('data-composer-expanded')) {
        card.querySelector<HTMLButtonElement>('button[aria-controls][aria-expanded="true"]')?.click()
      }
    } else if (submitted.text !== '' && current.text.startsWith(submitted.text)) {
      shell.setDraft(current.text.slice(submitted.text.length))
    }
  }
  if (attachments.length) {
    const remaining = new Set<string>(shell.state.getSnapshot().attachmentIds)
    const accepted = attachments.filter(a => remaining.has(a.id))
    for (const attachment of accepted) shell.removeAttachment(attachment.id)
    if (accepted.length) conversation.releaseDraftAttachments?.(accepted)
  }
}

function sameBinding(before: AcpConversationView, after: AcpConversationView | undefined): boolean {
  return after !== undefined && before.profileId === after.profileId && before.id === after.id
    && (before.acpSessionId === after.acpSessionId || (before.status === 'starting' && !before.hasSession))
}

function isNormalIdle(view: AcpConversationView, cancelling = false): boolean {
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

type ResolvedTarget =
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

function resolveComposerTarget(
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

function readScopeServices(scope: Pick<Context, 'get'>) {
  const getter = (scope as { get?(name: string): unknown }).get
  return {
    sessions: getter?.call(scope, 'sessions') as SessionsServiceLike | undefined,
    conversation: getter?.call(scope, 'conversation') as ConversationServiceLike | undefined,
    inputTriggers: getter?.call(scope, 'inputTriggers') as InputTriggersServiceLike | undefined,
  }
}

function AcpExtraConfigControls({
  scopeKey,
  profile,
  configOptions,
  modeFallback,
  disabled,
  onSelectValue,
  t,
}: {
  readonly scopeKey: string
  readonly profile: AcpProfileView | undefined
  readonly configOptions: readonly AcpConfigOption[]
  readonly modeFallback: AcpConversationView['modeFallback']
  readonly disabled: boolean
  readonly onSelectValue: (optionId: string, value: AcpConfigValue) => void
  readonly t: SessionT
}) {
  const [extraOpen, setExtraOpen] = useState(false)
  useEffect(() => { setExtraOpen(false) }, [scopeKey])

  const { model: rawModelOpt, effort: rawEffortOpt } = modelOptions(configOptions, profile)
  const modeOpt = configOptions.find(isModeOption)
  const primaryIds = new Set(
    [rawModelOpt?.id, rawEffortOpt?.id, modeOpt?.id].filter((id): id is string => id !== undefined),
  )
  const extraOptions = configOptions.filter(option => !primaryIds.has(option.id))

  const extraItems: MenuEntry[] = extraOptions.map(option => {
    const label = optionLabel(option, t)
    const valueText = currentDisplayName(option, t)
    if (option.type === 'boolean') {
      return {
        id: `${option.id}${OPTION_VALUE_SEP}toggle`,
        label: `${label}: ${valueText}`,
        icon: <IconSlidersTwoOutlineRegular size={14} />,
      }
    }
    return {
      id: `${option.id}${OPTION_VALUE_SEP}current`,
      label: `${label}: ${valueText}`,
      icon: <IconSlidersTwoOutlineRegular size={14} />,
      submenu: menuEntriesForOption(option, t),
    }
  })

  return (
    <>
      {modeOpt !== undefined ? (
        <ToolbarSelector
          key={scopeKey}
          option={modeOpt}
          modeFallback={modeFallback}
          disabled={disabled}
          onSelectValue={onSelectValue}
          t={t}
        />
      ) : null}
      {extraItems.length > 0 ? (
        <Menu
          open={extraOpen}
          onClose={() => setExtraOpen(false)}
          portal
          align="start"
          side="top"
          items={extraItems}
          onSelect={id => {
            setExtraOpen(false)
            const split = id.indexOf(OPTION_VALUE_SEP)
            if (split < 0) return
            const optionId = id.slice(0, split)
            const rawValue = id.slice(split + 1)
            const option = configOptions.find(candidate => candidate.id === optionId)
            if (option === undefined) return
            if (option.type === 'boolean') onSelectValue(option.id, option.currentValue !== true)
            else onSelectValue(option.id, rawValue)
          }}
          anchor={(
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              aria-label={t('configuration')}
              title={t('configuration')}
              aria-haspopup="menu"
              aria-expanded={extraOpen}
              icon={<IconSettingsOutlineRegular size={14} />}
              onClick={() => setExtraOpen(prev => !prev)}
            />
          )}
        />
      ) : null}
    </>
  )
}

function SendArrowIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path
        d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z"
        fill="currentColor"
      />
    </svg>
  )
}

function StopSquareIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
    </svg>
  )
}

function SpinnerIcon() {
  return (
    <svg className="acp-spin-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="2" />
      <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

function AcpPrimaryActionButtons({
  target,
  sessionId,
  empty,
  plainMessageDraft,
  sending,
  steering,
  creating,
  cancelling,
  busyEnter,
  queuedCount,
  onSendClick,
  onResumeQueue,
  onStop,
  t,
  tConv,
}: {
  readonly target: Exclude<ResolvedTarget, { readonly kind: 'native' }>
  readonly sessionId: string
  readonly empty: boolean
  readonly plainMessageDraft: boolean
  readonly sending: boolean
  readonly steering: boolean
  readonly creating: boolean
  readonly cancelling: boolean
  readonly busyEnter: BusyEnterBehavior
  readonly queuedCount: number
  readonly onSendClick: (mode: 'prompt' | 'queue' | 'steer') => void
  readonly onResumeQueue: () => void
  readonly onStop: (force: boolean) => void
  readonly t: SessionT
  readonly tConv: ConversationT
}) {
  const keepFocus = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    event.preventDefault()
  }

  if (target.kind === 'hero') {
    const disabled = target.cwd === '' || empty || creating
    const label = creating ? t('creating') : tConv('input.send')
    return (
      <Tooltip label={label} side="top" delayMs={500} disabled={disabled} portal>
        <button
          type="button"
          className="acp-primary-btn"
          data-acp-primary=""
          data-sending={creating ? '' : undefined}
          aria-busy={creating}
          aria-label={label}
          disabled={disabled}
          onMouseDown={keepFocus}
          onClick={() => onSendClick('prompt')}
        >
          {creating ? <SpinnerIcon /> : <SendArrowIcon />}
        </button>
      </Tooltip>
    )
  }

  const { view, readOnly } = target
  const running = view.status === 'running' || view.status === 'starting'
  const forceStop = cancelling && view.status === 'running'
  const canSteerNow = !readOnly && canSteerConversation(view, cancelling)
  const canResumeQueue = !running && !cancelling && !readOnly && empty && queuedCount > 0 && !hasPendingInteraction(view)
  const busyMode = resolveBusySubmitMode(busyEnter, running, false, canSteerNow)
  const stopLabel = forceStop ? t('forceStop') : cancelling ? t('cancelling') : tConv('input.stop')
  const stopDisabled = cancelling && !forceStop

  if (running) {
    const followUpMode: 'queue' | 'steer' = busyMode === 'steer' ? 'steer' : 'queue'
    const followUpSending = sending || steering
    const primaryStops = !followUpSending && (empty || readOnly || cancelling)
    const interruptible = followUpSending && !cancelling
    const followUpDisabled = readOnly || followUpSending
    const followUpLabel = followUpSending ? tConv('input.sending')
      : !plainMessageDraft ? tConv('input.send')
      : followUpMode === 'steer' ? tConv('input.send.steer') : tConv('input.send.queue')

    if (primaryStops) {
      return (
        <Tooltip label={stopLabel} side="top" delayMs={500} disabled={stopDisabled} portal>
          <button
            type="button"
            className="acp-primary-btn"
            data-acp-primary=""
            data-acp-primary-stop=""
            data-force-stop={forceStop ? '' : undefined}
            aria-label={stopLabel}
            disabled={stopDisabled}
            onMouseDown={keepFocus}
            onClick={() => onStop(forceStop)}
          >
            <StopSquareIcon />
          </button>
        </Tooltip>
      )
    }

    return (
      <>
        {interruptible ? (
          <Tooltip label={stopLabel} side="top" delayMs={500} disabled={stopDisabled} portal>
            <button
              type="button"
              className="acp-primary-btn"
              data-acp-primary=""
              data-acp-primary-stop=""
              data-force-stop={forceStop ? '' : undefined}
              aria-label={stopLabel}
              disabled={stopDisabled}
              onMouseDown={keepFocus}
              onClick={() => onStop(forceStop)}
            >
              <StopSquareIcon />
            </button>
          </Tooltip>
        ) : null}
        <Tooltip label={followUpLabel} side="top" delayMs={500} disabled={followUpDisabled} portal>
          <button
            type="button"
            className="acp-primary-btn"
            data-acp-primary=""
            data-submit-mode={followUpMode}
            data-sending={followUpSending ? '' : undefined}
            aria-busy={followUpSending ? true : (canSteerNow && plainMessageDraft ? false : undefined)}
            aria-label={followUpLabel}
            disabled={followUpDisabled}
            onMouseDown={keepFocus}
            onClick={event => {
              const clickMode = resolveBusySubmitMode(busyEnter, running, isExclusiveModifier(event.nativeEvent), canSteerNow)
              onSendClick(clickMode)
            }}
          >
            {followUpSending ? <SpinnerIcon /> : <SendArrowIcon />}
          </button>
        </Tooltip>
      </>
    )
  }

  if (canResumeQueue) {
    const label = tConv('queue.resume')
    return (
      <Tooltip label={label} side="top" delayMs={500} disabled={sending} portal>
        <button
          type="button"
          className="acp-primary-btn"
          data-acp-primary=""
          data-acp-resume-queue={sessionId}
          aria-label={label}
          disabled={sending}
          onMouseDown={keepFocus}
          onClick={onResumeQueue}
        >
          <IconTriangleRightFillRegular size={16} className="acp-continue-icon" />
        </button>
      </Tooltip>
    )
  }

  const sendDisabled = readOnly || empty || sending
  const sendLabel = sending ? tConv('input.sending') : tConv('input.send')
  return (
    <Tooltip label={sendLabel} side="top" delayMs={500} disabled={sendDisabled} portal>
      <button
        type="button"
        className="acp-primary-btn"
        data-acp-primary=""
        data-sending={sending ? '' : undefined}
        aria-busy={sending}
        aria-label={sendLabel}
        disabled={sendDisabled}
        onMouseDown={keepFocus}
        onClick={() => onSendClick('prompt')}
      >
        {sending ? <SpinnerIcon /> : <SendArrowIcon />}
      </button>
    </Tooltip>
  )
}

export interface NativeInputIntegrationOptions {
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly openDialog: (request: SessionDialogRequest) => void
  readonly submissionRuntime?: SubmissionRuntime | undefined
  readonly getFirstMessageMotion?: (() => FirstMessageMotionLike | undefined) | undefined
  readonly openNativeSession?: ((sessionId: string) => void | Promise<unknown>) | undefined
}

/**
 * Attach native `InputBar` embedding, keyboard capture, `ctx.conversation`
 * routing wrapper, and `conversation.blocks` read-only lock synchronization.
 */
export function attachNativeInputIntegration(
  scope: Pick<Context, 'get' | 'inject' | 'slots'>,
  store: AcpSessionStore,
  options: NativeInputIntegrationOptions,
): () => void {
  const { t, tConv, openDialog } = options
  const fallbackSubmission = createSubmissionRuntime()
  const activeSubmission = options.submissionRuntime ?? fallbackSubmission
  const slots = scope.slots as unknown as DynamicSlotHost
  const stopStore = store.start(false)
  let disposed = false
  const localSubmitting = new Set<string>()
  const pendingHeroSubmit = new Map<string, {
    readonly card: HTMLElement | null
    readonly editorEl: HTMLElement | null
    readonly target: Extract<ResolvedTarget, { readonly kind: 'hero' }>
  }>()

  const runHeroCreate = async (
    sessionId: string,
    heroTarget: {
      readonly profileId: string
      readonly cwd: string
      readonly stagedId?: string | undefined
      readonly workspaceId?: string | undefined
      readonly draftOptions?: Readonly<Record<string, AcpConfigValue>> | undefined
    },
    text: string,
    encoded: readonly AcpPromptAttachment[],
    card: HTMLElement | null,
    editorEl: HTMLElement | null,
    onAcceptedCommit: () => void,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error?: string }> => {
    let cancelMotion: (() => void) | undefined
    let openPromise: Promise<unknown> | undefined
    const motion = options.getFirstMessageMotion !== undefined
      ? options.getFirstMessageMotion()
      : readFirstMessageMotion((scope as { get?(name: string): unknown }).get?.(MESSAGE_MOTION_SERVICE))
    const id = await store.create(heroTarget.profileId, heroTarget.cwd, text, {
      sessionId,
      stagedId: heroTarget.stagedId,
      workspaceId: heroTarget.workspaceId,
      attachments: encoded,
      preferredOptions: heroTarget.draftOptions,
      onAccepted: acceptedId => {
        if (card !== null && editorEl !== null && motion !== undefined) {
          cancelMotion = motion.fly({ card, field: editorEl, sessionId: acceptedId })
        }
        onAcceptedCommit()
        if (acceptedId !== sessionId) {
          if (options.openNativeSession === undefined) {
            cancelMotion?.()
          } else {
            try {
              openPromise = Promise.resolve(options.openNativeSession(acceptedId))
            } catch {
              cancelMotion?.()
            }
          }
        }
      },
    })
    if (id === undefined) {
      cancelMotion?.()
      const errorMessage = store.getSnapshot().error
      return { ok: false, ...(errorMessage !== undefined && errorMessage !== '' ? { error: errorMessage } : {}) }
    }
    if (openPromise !== undefined) {
      try {
        const opened = await openPromise
        if (opened === false) cancelMotion?.()
      } catch {
        cancelMotion?.()
      }
    }
    return { ok: true }
  }

  const submitSession = async (
    sessionId: string,
    target: Exclude<ResolvedTarget, { readonly kind: 'native' }>,
    mode: 'prompt' | 'queue' | 'steer',
    card: HTMLElement | null,
    editorEl: HTMLElement | null,
    source: 'enter' | 'click',
  ): Promise<void> => {
    if (localSubmitting.has(sessionId) || (target.kind === 'active' && target.readOnly)) return
    const { sessions, conversation, inputTriggers } = readScopeServices(scope)
    const binding = sessions?.binding?.(sessionId as SessionId)
    if (binding === undefined || conversation?.input?.for === undefined) return
    const shell = conversation.input.for(binding.ctx)
    const inputState = shell.state.getSnapshot()
    if (inputState.phase !== 'plain') {
      if (typeof (shell as Partial<SessionInput>).submit === 'function') {
        shell.submit(mode === 'steer' ? 'steer' : 'queue', source)
      }
      return
    }
    const attachmentIds = inputState.attachmentIds
    const attachmentsMeta = conversation.resolveDraftAttachments?.(attachmentIds) ?? []
    if (!sameAttachments(attachmentIds, attachmentsMeta)) {
      shell.notify('error', t('attachmentMissing'))
      return
    }
    const uploads = conversation.fileUploads?.getSnapshot?.() ?? {}
    const pendingMessage = uploadsPendingText(attachmentsMeta, uploads, tConv)
    if (pendingMessage !== undefined) {
      shell.notify('error', pendingMessage)
      return
    }
    if (target.kind === 'active') {
      const liveSnapshot = store.getSnapshot()
      const latestActive = readConversationState(liveSnapshot, sessionId)
      const conflict = latestActive !== undefined
        ? latestActive.view.modelConfigConflict
        : target.view.modelConfigConflict
      if (conflict || liveSnapshot.busyIds.includes(sessionId)) {
        shell.notify('error', conflict
          ? t('modelConfigConflict', { reason: conflict })
          : t('modelConfigPending'))
        return
      }
      if (typeof (shell as Partial<SessionInput>).submit === 'function') {
        shell.submit(mode === 'steer' ? 'steer' : 'queue', source)
        return
      }
    } else if (typeof (shell as Partial<SessionInput>).submit === 'function') {
      const liveSnapshot = store.getSnapshot()
      const hero = store.resolveHeroMode(sessionId, target.workspaceId)
      if (readConversationState(liveSnapshot, sessionId) !== undefined || hero.kind !== 'acp' || hero.profileId !== target.profileId) {
        shell.notify('error', t('queueChanged'))
        return
      }
      if (target.cwd === '') return
      const staged = liveSnapshot.state?.staged
      const conflict = staged?.profileId === hero.profileId && staged.cwd === target.cwd ? staged.modelConfigConflict : undefined
      if (conflict || liveSnapshot.heroBusy || liveSnapshot.heroConfigBusy || liveSnapshot.heroStageBusy) {
        shell.notify('error', conflict ? t('modelConfigConflict', { reason: conflict }) : t('modelConfigPending'))
        return
      }
      if (draftOf(shell).text.trim() === '' && attachmentIds.length === 0) return
      pendingHeroSubmit.set(sessionId, { card, editorEl, target })
      try {
        shell.submit('queue', source)
      } catch (error) {
        pendingHeroSubmit.delete(sessionId)
        throw error
      }
      return
    }

    const controller = new AbortController()
    const draftSnapshot = draftOf(shell)
    const triggerSession = inputTriggers?.sessionOf?.(binding.ctx)
    localSubmitting.add(sessionId)
    try {
      const text = await serializeDraftSnapshot(draftSnapshot, (source, ref) => {
        if (triggerSession === undefined) {
          throw new Error('Reference serializer is unavailable')
        }
        return triggerSession.serializeReference(source, ref, controller.signal)
      })
      const encoded = await encodeAttachments(attachmentsMeta, uploads, t)
      if (text.trim() === '' && encoded.length === 0) return
      if (disposed) return
      const bound = sessions?.binding?.(sessionId as SessionId)
      if (!bound || conversation.input.for(bound.ctx) !== shell || shell.state.getSnapshot().phase !== 'plain') return
      const snapshot = store.getSnapshot()
      const latest = readConversationState(snapshot, sessionId)
      const hero = target.kind === 'hero'
        ? store.resolveHeroMode(sessionId, target.workspaceId)
        : store.activeSessionService.getHeroTarget()
      if (target.kind === 'hero') {
        if (latest !== undefined || hero.kind !== 'acp' || hero.profileId !== target.profileId) {
          shell.notify('error', t('queueChanged'))
          return
        }
        if (target.cwd === '') return
        const result = await runHeroCreate(
          sessionId,
          {
            profileId: target.profileId,
            cwd: target.cwd,
            stagedId: target.staged?.id,
            workspaceId: target.workspaceId,
            draftOptions: target.draftOptions,
          },
          text,
          encoded,
          card,
          editorEl,
          () => clearSubmittedDraft(shell, conversation, draftSnapshot, attachmentsMeta, card),
        )
        if (!result.ok && result.error !== undefined) {
          shell.notify('error', result.error)
        }
        return
      }

      if (latest === undefined || !sameBinding(target.view, latest.view) || latest.readOnlyHint !== undefined) {
        shell.notify('error', t('queueChanged'))
        return
      }
      const wasRunning = target.view.status === 'running' || target.view.status === 'starting'
      const latestRunning = latest.view.status === 'running' || latest.view.status === 'starting'
      let ok = false
      if (mode === 'steer') {
        ok = await store.steer(text, sessionId, encoded)
      } else if (mode === 'queue') {
        if (latestRunning) {
          ok = await store.enqueue(text, sessionId, encoded)
        } else if (wasRunning && isNormalIdle(latest.view, snapshot.cancellingIds.includes(sessionId))) {
          ok = await store.send(text, sessionId, encoded)
        } else {
          shell.notify('error', t('queueChanged'))
          return
        }
      } else {
        ok = await store.send(text, sessionId, encoded)
      }
      if (ok) clearSubmittedDraft(shell, conversation, draftSnapshot, attachmentsMeta, card)
    } catch (error) {
      shell.notify('error', error instanceof Error ? error.message : String(error))
    } finally {
      controller.abort()
      localSubmitting.delete(sessionId)
    }
  }

  function AcpInputLeft(props: Record<string, unknown>) {
    const sessionId = props.sessionId as string
    const useSessions = props.useSessions as (<T>(selector: (state: { readonly byId: Readonly<Record<string, SessionSummaryLike | undefined>> }) => T) => T) | undefined
    const useWorkspaces = props.useWorkspaces as (<T>(selector: (state: { readonly items: readonly WorkspaceItemLike[] }) => T) => T) | undefined
    const useSessionRetainInfo = props.useSessionRetainInfo as (<T>(selector: (info: { readonly retainedBy?: { readonly mainView?: number } } | undefined) => T) => T) | undefined
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const busyEnter = useSyncExternalStore(activeSubmission.subscribe, activeSubmission.getSnapshot)
    const session = typeof useSessions === 'function' ? useSessions(state => state.byId[sessionId]) : undefined
    const workspaces = typeof useWorkspaces === 'function' ? useWorkspaces(state => state.items) : []
    const isMain = typeof useSessionRetainInfo === 'function'
      ? useSessionRetainInfo(info => (info?.retainedBy?.mainView ?? 0) > 0)
      : true
    const attachEnter = useContext(ComposerEnterContext)
    const markerRef = useRef<HTMLSpanElement>(null)

    const workspace = workspaces.find(item => item.sessionIds?.includes(sessionId) === true)
      ?? workspaces.find(item => session?.cwd?.trim() && item.path === session.cwd.trim())
    const target = resolveComposerTarget(snapshot, sessionId, session, workspaces, store.isWorkspaceDefaultsReady(workspace?.workspaceId))
    const isActive = target.kind === 'active'

    useEffect(() => {
      if (!isActive) return undefined
      return store.watchConversation(sessionId)
    }, [isActive, sessionId])

    const activeCwd = isActive ? target.view.cwd : undefined
    const activeWorkspaceId = isActive ? target.view.workspaceId : undefined
    useEffect(() => {
      if (!isActive || !isMain) return
      store.setMainSessionContext({ sessionId, isBlank: false, cwd: activeCwd, workspaceId: activeWorkspaceId })
    }, [activeCwd, activeWorkspaceId, isActive, isMain, sessionId])

    const heroSelectionSeq = resolveHeroSelectionSeq(snapshot, sessionId)
    const heroAutoLoadEligible = isMain
      && target.kind === 'hero'
      && target.workspaceDefaultsReady
      && target.cwd !== ''
      && target.autoLoad
      && snapshot.loaded
      && !snapshot.unavailable
      && !snapshot.heroBusy
    const heroAutoLoadKey = heroAutoLoadEligible
      ? `${sessionId}\0${String(heroSelectionSeq)}\0${target.profileId}\0${target.cwd}`
      : undefined
    const heroHasMatchingStaged = target.kind === 'hero' && target.staged !== undefined
    const heroProfileId = target.kind === 'hero' ? target.profileId : undefined
    const heroCwd = target.kind === 'hero' ? target.cwd : undefined
    const heroWorkspaceId = target.kind === 'hero' ? target.workspaceId : undefined
    const heroDraftOptions = target.kind === 'hero' ? target.draftOptions : undefined

    useEffect(() => {
      if (heroAutoLoadKey === undefined || heroProfileId === undefined || heroCwd === undefined) return
      const liveSnapshot = store.getSnapshot()
      const liveMode = resolveHeroModeForBlank(liveSnapshot, sessionId, heroWorkspaceId)
      if (
        !liveSnapshot.loaded
        || liveSnapshot.unavailable
        || liveSnapshot.heroBusy
        || resolveHeroSelectionSeq(liveSnapshot, sessionId) !== heroSelectionSeq
        || liveMode.kind !== 'acp'
        || liveMode.profileId !== heroProfileId
      ) {
        return
      }
      const liveStaged = liveSnapshot.state?.staged
      if (liveStaged !== undefined && liveStaged.profileId === heroProfileId && liveStaged.cwd === heroCwd) {
        store.claimHeroAutoLoad(heroAutoLoadKey)
        return
      }
      if (liveSnapshot.heroStageBusy) return
      if (!store.claimHeroAutoLoad(heroAutoLoadKey)) return
      void store.stageHero(heroProfileId, heroCwd, heroDraftOptions)
    }, [heroAutoLoadKey, heroCwd, heroDraftOptions, heroHasMatchingStaged, heroProfileId, heroSelectionSeq, heroWorkspaceId, sessionId, snapshot.heroStageBusy])

    const handleEnter = useCallback((accelerated: boolean, editor: HTMLElement, card: HTMLElement): boolean => {
      if (card.hasAttribute('data-composer-expanded') && !accelerated) return false
      const latestSnapshot = store.getSnapshot()
      const latestWs = workspaces.find(item => item.sessionIds?.includes(sessionId) === true)
        ?? workspaces.find(item => session?.cwd?.trim() && item.path === session.cwd.trim())
      const latestTarget = resolveComposerTarget(latestSnapshot, sessionId, session, workspaces, store.isWorkspaceDefaultsReady(latestWs?.workspaceId))
      if (latestTarget.kind === 'native') return false
      if (latestTarget.kind === 'active' && latestTarget.readOnly) return true

      const { sessions, conversation } = readScopeServices(scope)
      const binding = sessions?.binding?.(sessionId as SessionId)
      if (binding === undefined || conversation?.input?.for === undefined) return false
      const shell = conversation.input.for(binding.ctx)
      const inputState = shell.state.getSnapshot()
      if (inputState.phase !== 'plain') return false

      const empty = inputState.draft.trim() === '' && inputState.attachmentIds.length === 0
      if (latestTarget.kind === 'hero') {
        if (!empty) void submitSession(sessionId, latestTarget, 'prompt', card, editor, 'enter')
        return true
      }

      const { view } = latestTarget
      const running = view.status === 'running' || view.status === 'starting'
      const cancelling = view.cancelling || latestSnapshot.cancellingIds.includes(sessionId)
      const queuedItems = view.queuedPrompts ?? []
      const canSteerNow = canSteerConversation(view, cancelling)
      if (empty) {
        if (accelerated && canSteerNow && queuedItems.length && queuedItems.every(item => item.state === 'pending')) {
          void store.steerAllQueued(sessionId)
        }
        return true
      }
      const mode = running
        ? resolveBusySubmitMode(busyEnter, running, accelerated, canSteerNow)
        : 'prompt'
      void submitSession(sessionId, latestTarget, mode, card, editor, 'enter')
      return true
    }, [busyEnter, session, sessionId, workspaces])

    useLayoutEffect(() => {
      const anchor = markerRef.current
      if (target.kind === 'native' || attachEnter === null || anchor === null) return undefined
      const card = anchor.closest<HTMLElement>(COMPOSER_CARD_SELECTOR)
      if (card === null) return undefined
      return attachEnter(card, { anchor, handleEnter })
    }, [attachEnter, handleEnter, target.kind])
    useAncestorFlag(markerRef, COMPOSER_CARD_SELECTOR, OWNED_COMPOSER, target.kind !== 'native')

    if (target.kind === 'native') return null

    if (target.kind === 'hero') {
      const stagedReady = target.staged?.status === 'ready'
      const stagedLoading = target.staged?.status === 'starting' || (snapshot.heroStageBusy && !stagedReady)
      const stageButtonLabel = stagedLoading ? t('cancelLoadingClient') : t('loadClient')
      const profile = snapshot.state?.profiles.find(p => p.id === target.profileId)
      return (
        <>
          <span ref={markerRef} data-acp-composer="hero" hidden />
          {!stagedReady ? (
            <>
              <Tooltip label={stageButtonLabel} side="top" portal>
                <button
                  type="button"
                  className="acp-chip-btn"
                  data-acp-hero-stage={stagedLoading ? 'loading' : 'idle'}
                  disabled={snapshot.heroBusy || target.cwd === ''}
                  aria-label={stageButtonLabel}
                  onClick={() => {
                    if (stagedLoading) void store.unstageHero(target.staged?.id)
                    else if (target.cwd !== '') void store.stageHero(target.profileId, target.cwd, target.draftOptions)
                  }}
                >
                  <span className="acp-chip-icon" aria-hidden="true">
                    {stagedLoading
                      ? <IconLoadingOutlineRegular size={14} className="acp-spin-icon" />
                      : <IconPlayOutlineRegular size={14} />}
                  </span>
                  <span className="acp-chip-label">{stageButtonLabel}</span>
                </button>
              </Tooltip>
              {target.offlineOptions.length > 0 ? (
                <AcpExtraConfigControls
                  scopeKey={`offline:${sessionId}:${target.profileId}`}
                  profile={profile}
                  configOptions={target.offlineOptions}
                  modeFallback={undefined}
                  disabled={snapshot.heroBusy || snapshot.heroConfigBusy || stagedLoading}
                  onSelectValue={(optionId, value) => {
                    store.setHeroDraftOption(sessionId, target.profileId, optionId, value)
                  }}
                  t={t}
                />
              ) : null}
            </>
          ) : target.staged !== undefined ? (
            <AcpExtraConfigControls
              scopeKey={`staged:${target.staged.id}`}
              profile={profile}
              configOptions={target.staged.configOptions}
              modeFallback={target.staged.modeFallback}
              disabled={snapshot.heroBusy || snapshot.heroConfigBusy}
              onSelectValue={(optionId, value) => {
                if (target.staged !== undefined) {
                  void store.setHeroConfig(target.staged.id, optionId, value, { sessionId, profileId: target.profileId })
                }
              }}
              t={t}
            />
          ) : null}
        </>
      )
    }

    const { view, readOnly } = target
    const convBusy = snapshot.busyIds.includes(sessionId)
    const sending = snapshot.sendingIds.includes(sessionId)
    const steering = snapshot.steeringIds.includes(sessionId)
    const running = view.status === 'running' || view.status === 'starting'
    const canInlineRelease = !readOnly
      && view.hasSession
      && releaseBlockersForConversation(view, {
        requestInFlight: convBusy || sending || steering,
      }).length === 0

    return (
      <>
        <span ref={markerRef} data-acp-composer="active" hidden />
        <AcpExtraConfigControls
          scopeKey={sessionId}
          profile={snapshot.state?.profiles.find(p => p.id === view.profileId)}
          configOptions={view.configOptions}
          modeFallback={view.modeFallback}
          disabled={readOnly || running || convBusy || sending || steering}
          onSelectValue={(optionId, value) => { void store.setConfig(optionId, value, sessionId) }}
          t={t}
        />
        {canInlineRelease ? (
          <button
            type="button"
            className="acp-chip-btn"
            data-acp-release="composer"
            title={t('takeover.action')}
            aria-label={t('takeover.action')}
            onClick={() => openDialog({ kind: 'release', sessionId })}
          >
            <span className="acp-chip-icon" aria-hidden="true">
              <IconSendOutlineRegular size={12} />
            </span>
            <span className="acp-chip-label">{t('takeover.action')}</span>
          </button>
        ) : null}
      </>
    )
  }

  function AcpInputRight(props: Record<string, unknown>) {
    const sessionId = props.sessionId as string
    const useSessions = props.useSessions as (<T>(selector: (state: { readonly byId: Readonly<Record<string, SessionSummaryLike | undefined>> }) => T) => T) | undefined
    const useWorkspaces = props.useWorkspaces as (<T>(selector: (state: { readonly items: readonly WorkspaceItemLike[] }) => T) => T) | undefined
    const useInput = props.useInput as (<T>(selector: (state: InputStateLike) => T) => T) | undefined
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const busyEnter = useSyncExternalStore(activeSubmission.subscribe, activeSubmission.getSnapshot)
    const session = typeof useSessions === 'function' ? useSessions(state => state.byId[sessionId]) : undefined
    const workspaces = typeof useWorkspaces === 'function' ? useWorkspaces(state => state.items) : []
    const inputDraft = typeof useInput === 'function' ? useInput(state => state.draft) : ''
    const attachmentCount = typeof useInput === 'function' ? useInput(state => state.attachmentIds.length) : 0
    const inputPhase = typeof useInput === 'function' ? useInput(state => state.phase) : 'plain'
    const anchorRef = useRef<HTMLSpanElement>(null)
    const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null)

    const workspace = workspaces.find(item => item.sessionIds?.includes(sessionId) === true)
      ?? workspaces.find(item => session?.cwd?.trim() && item.path === session.cwd.trim())
    const target = resolveComposerTarget(snapshot, sessionId, session, workspaces, store.isWorkspaceDefaultsReady(workspace?.workspaceId))

    useLayoutEffect(() => {
      const anchor = anchorRef.current
      if (target.kind === 'native' || anchor === null) {
        setPortalTarget(null)
        return
      }
      const slotHost = anchor.closest('[data-slot="conversation.input.right"]')
      const trailing = slotHost?.parentElement?.parentElement ?? null
      setPortalTarget(trailing instanceof HTMLElement ? trailing : null)
    }, [target.kind])

    if (target.kind === 'native') return null

    const heroStagedReady = target.kind === 'hero' && target.staged?.status === 'ready'
    const heroStagedLoading = target.kind === 'hero'
      && (target.staged?.status === 'starting' || (snapshot.heroStageBusy && !heroStagedReady))
    const configOptions = target.kind === 'hero'
      ? (heroStagedReady && target.staged !== undefined ? target.staged.configOptions : target.offlineOptions)
      : target.view.configOptions
    const profileId = target.kind === 'hero' ? target.profileId : target.view.profileId
    const profileLabel = target.kind === 'hero' ? target.profileLabel : target.view.profileLabel
    const bindingId = target.kind === 'hero'
      ? (heroStagedReady && target.staged !== undefined ? target.staged.id : `offline:${target.profileId}`)
      : target.view.id
    const bindingConflict = target.kind === 'hero'
      ? (heroStagedReady ? target.staged?.modelConfigConflict : undefined)
      : target.view.modelConfigConflict
    const hasSelectorBinding = target.kind === 'active' || heroStagedReady || configOptions.length > 0
    const profile = snapshot.state?.profiles.find(p => p.id === profileId)
    const { model: rawModelOpt, effort: rawEffortOpt } = modelOptions(configOptions, profile)
    const modelSelectOpt = rawModelOpt?.type === 'select' ? rawModelOpt : undefined
    const effortSelectOpt = rawEffortOpt?.type === 'select' ? rawEffortOpt : undefined
    const modelBoolOpt = rawModelOpt?.type === 'boolean' ? rawModelOpt : undefined
    const effortBoolOpt = rawEffortOpt?.type === 'boolean' ? rawEffortOpt : undefined
    const pending = target.kind === 'hero' ? snapshot.heroConfigBusy : snapshot.busyIds.includes(sessionId)
    const controlsDisabled = pending || (target.kind === 'hero'
      ? (snapshot.heroBusy || (!heroStagedReady && heroStagedLoading))
      : target.readOnly || target.view.status === 'running' || target.view.status === 'starting'
        || snapshot.sendingIds.includes(sessionId) || snapshot.steeringIds.includes(sessionId))
    const onSelectConfig = (optionId: string, value: AcpConfigValue): void => {
      if (target.kind === 'hero') {
        if (heroStagedReady && target.staged !== undefined) {
          void store.setHeroConfig(target.staged.id, optionId, value, { sessionId, profileId: target.profileId })
        } else if (optionId === rawModelOpt?.id || optionId === rawEffortOpt?.id) {
          void store.setOfflineProfileConfig(target.profileId, optionId, value)
        } else {
          store.setHeroDraftOption(sessionId, target.profileId, optionId, value)
        }
      } else {
        void store.setConfig(optionId, value, sessionId)
      }
    }

    const empty = inputDraft.trim() === '' && attachmentCount === 0
    const plainMessageDraft = !empty && inputPhase === 'plain' && !inputDraft.trimStart().startsWith('/')
    const queuedItems = target.kind === 'active' ? target.view.queuedPrompts ?? [] : []
    const sending = snapshot.sendingIds.includes(sessionId) || snapshot.busyIds.includes(sessionId) || inputPhase === 'sending'
    const steering = snapshot.steeringIds.includes(sessionId)
    const cancelling = target.kind === 'active'
      && (target.view.cancelling || snapshot.cancellingIds.includes(sessionId))

    const onSendClick = (mode: 'prompt' | 'queue' | 'steer'): void => {
      const card = anchorRef.current?.closest<HTMLElement>(COMPOSER_CARD_SELECTOR) ?? null
      const editorEl = card?.querySelector<HTMLElement>(COMPOSER_EDITOR_SELECTOR) ?? null
      void submitSession(sessionId, target, mode, card, editorEl, 'click')
    }

    return (
      <>
        <span ref={anchorRef} hidden />
        {effortBoolOpt !== undefined ? (
          <ToolbarSelector option={effortBoolOpt} disabled={controlsDisabled} onSelectValue={onSelectConfig} t={t} />
        ) : null}
        {modelBoolOpt !== undefined ? (
          <ToolbarSelector option={modelBoolOpt} disabled={controlsDisabled} onSelectValue={onSelectConfig} t={t} />
        ) : null}
        {hasSelectorBinding && <AcpModelEffortSelector
          key={bindingId}
          modelOption={modelSelectOpt}
          effortOption={effortSelectOpt}
          conflict={bindingConflict}
          pending={pending}
          confirm={() => {
            const toggle = modelBoolOpt ?? effortBoolOpt
            if (toggle) onSelectConfig(toggle.id, toggle.currentValue)
            else if (target.kind === 'hero' && heroStagedReady && target.staged !== undefined) {
              void store.confirmConfig('stage_config_confirm', target.staged.id)
            } else if (target.kind === 'active') {
              void store.confirmConfig('config_confirm', target.view.id)
            }
          }}
          presets={snapshot.modelPresets && modelSelectOpt ? {
            service: snapshot.modelPresets,
            profileId,
            profileLabel,
            profile,
            configOptions,
            catalog: snapshot.state?.observedCatalogs?.[profileId],
            lastUsed: target.kind === 'active' ? target.view.lastUsed : undefined,
            apply: choice => target.kind === 'hero'
              ? (heroStagedReady && target.staged !== undefined
                  ? store.applyModel('stage_config_model', target.staged.id, choice)
                  : store.applyOfflineModel(target.profileId, choice))
              : store.applyModel('config_model', target.view.id, choice),
          } : undefined}
          disabled={controlsDisabled}
          onSelectValue={onSelectConfig}
          t={t}
        />}
        {portalTarget !== null
          ? createPortal(
              <AcpPrimaryActionButtons
                target={target}
                sessionId={sessionId}
                empty={empty}
                plainMessageDraft={plainMessageDraft}
                sending={sending}
                steering={steering}
                creating={snapshot.heroBusy}
                cancelling={cancelling}
                busyEnter={busyEnter}
                queuedCount={queuedItems[0]?.state === 'pending' ? queuedItems.length : 0}
                onSendClick={onSendClick}
                onResumeQueue={() => {
                  const first = queuedItems[0]
                  if (first?.state === 'pending') void store.sendQueuedNow(first, sessionId)
                }}
                onStop={force => { void store.cancel(sessionId, force) }}
                t={t}
                tConv={tConv}
              />,
              portalTarget,
            )
          : null}
      </>
    )
  }

  function AcpHeroInputFrame({ children }: { readonly children?: ReactNode }) {
    const [handlers] = useState(() => new WeakMap<Element, ComposerEnterHandler>())
    const compositionEnd = useRef<{ readonly target: EventTarget; readonly time: number } | null>(null)
    const attach = useCallback<AttachEnterHandler>((card, handler) => {
      handlers.set(card, handler)
      return () => {
        if (handlers.get(card) === handler) handlers.delete(card)
      }
    }, [handlers])

    const onKeyDownCapture = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (
        event.key !== 'Enter'
        || (event.metaKey && event.ctrlKey)
        || event.altKey
        || event.shiftKey
        || event.getModifierState('AltGraph')
        || event.repeat
        || event.defaultPrevented
        || isComposingEvent(event)
      ) {
        return
      }
      const editor = event.target
      if (
        !(editor instanceof HTMLElement)
        || editor !== editor.ownerDocument.activeElement
        || !editor.matches(COMPOSER_EDITOR_SELECTOR)
        || !event.currentTarget.contains(editor)
        || editor.hasAttribute('data-composer-composing')
      ) {
        return
      }
      const ended = compositionEnd.current
      if (ended?.target === editor && Date.now() - ended.time < 10) return
      const card = editor.closest<HTMLElement>(COMPOSER_CARD_SELECTOR)
      if (
        card === null
        || card.querySelector('[data-acp-composer]') === null
        || card.querySelector(HIGHLIGHTED_CANDIDATE_SELECTOR) !== null
      ) {
        return
      }
      const handler = handlers.get(card)
      if (handler === undefined || !card.contains(handler.anchor)) return
      const accelerated = Boolean(event.metaKey || event.ctrlKey)
      if (card.hasAttribute('data-composer-expanded') && !accelerated) return
      if (handler.handleEnter(accelerated, editor, card)) {
        event.preventDefault()
        event.stopPropagation()
      }
    }

    return (
      <ComposerEnterContext.Provider value={attach}>
        <div
          style={{ display: 'contents' }}
          data-acp-input-frame=""
          onCompositionEndCapture={event => {
            compositionEnd.current = { target: event.target, time: Date.now() }
          }}
          onKeyDownCapture={onKeyDownCapture}
        >
          {children}
        </div>
      </ComposerEnterContext.Provider>
    )
  }

  function AcpInputPlaceholder(props: Record<string, unknown>) {
    const sessionId = props.matched as string
    const useSessions = props.useSessions as (<T>(selector: (state: { readonly byId: Readonly<Record<string, SessionSummaryLike | undefined>> }) => T) => T) | undefined
    const useWorkspaces = props.useWorkspaces as (<T>(selector: (state: { readonly items: readonly WorkspaceItemLike[] }) => T) => T) | undefined
    const useInput = props.useInput as (<T>(selector: (state: InputStateLike) => T) => T) | undefined
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const session = typeof useSessions === 'function' ? useSessions(state => state.byId[sessionId]) : undefined
    const workspaces = typeof useWorkspaces === 'function' ? useWorkspaces(state => state.items) : []
    const inputDraft = typeof useInput === 'function' ? useInput(state => state.draft) : ''
    const attachmentCount = typeof useInput === 'function' ? useInput(state => state.attachmentIds.length) : 0

    const workspace = workspaces.find(item => item.sessionIds?.includes(sessionId) === true)
      ?? workspaces.find(item => session?.cwd?.trim() && item.path === session.cwd.trim())
    const target = resolveComposerTarget(snapshot, sessionId, session, workspaces, store.isWorkspaceDefaultsReady(workspace?.workspaceId))
    if (target.kind === 'hero') {
      return t('heroPlaceholder', { agent: target.profileLabel })
    }
    if (target.kind === 'active') {
      const { view, readOnly } = target
      const cancelling = view.cancelling || snapshot.cancellingIds.includes(sessionId)
      const queuedItems = view.queuedPrompts ?? []
      const canSteerQueue = !readOnly && canSteerConversation(view, cancelling)
        && inputDraft.trim() === ''
        && attachmentCount === 0
        && queuedItems.length > 0 && queuedItems.every(item => item.state === 'pending')
      return canSteerQueue
        ? tConv('placeholder.steerQueue')
        : t('placeholder', { agent: view.profileLabel })
    }
    return null
  }

  // Dynamic placeholder chain registrations (so native sessions fall through cleanly).
  let placeholderSlotReady = false
  const placeholderRegs = new Map<string, () => void>()
  const clearPlaceholders = (): void => {
    for (const stop of placeholderRegs.values()) stop()
    placeholderRegs.clear()
  }
  const syncPlaceholders = (): void => {
    if (disposed || !placeholderSlotReady) return
    const snapshot = store.getSnapshot()
    const desired = new Set<string>()
    if (!snapshot.unavailable) {
      for (const conv of snapshot.state?.conversations ?? []) {
        if (!conv.released) desired.add(conv.id)
      }
      const mainCtx = store.getMainSessionContext()
      const heroMode = resolveHeroModeForBlank(snapshot, mainCtx.sessionId, mainCtx.workspaceId)
      if (
        mainCtx.isBlank
        && mainCtx.sessionId !== undefined
        && heroMode.kind === 'acp'
        && (snapshot.state?.profiles.some(profile => profile.id === heroMode.profileId) ?? false)
      ) {
        desired.add(mainCtx.sessionId)
      }
    }
    for (const [id, stop] of [...placeholderRegs]) {
      if (!desired.has(id)) {
        placeholderRegs.delete(id)
        stop()
      }
    }
    for (const id of desired) {
      if (placeholderRegs.has(id)) continue
      placeholderRegs.set(
        id,
        slots.register({
          name: 'conversation.input.placeholder',
          priority: -10,
          select: owner => (owner.sessionId === id ? id : null),
        }, AcpInputPlaceholder),
      )
    }
  }

  // Native `conversation.blocks` lock sync (tracks only reasons written by this plugin).
  const ownedBlocks = new Map<string, string>()
  const clearOwnedBlock = (blocks: ComposerBlocksLike | undefined, sessionId: string): void => {
    const ownedReason = ownedBlocks.get(sessionId)
    if (ownedReason === undefined) return
    ownedBlocks.delete(sessionId)
    if (blocks === undefined) return
    if (blocks.storeFor(sessionId as SessionId).getSnapshot()?.reason === ownedReason) {
      blocks.set(sessionId as SessionId, undefined)
    }
  }
  const syncBlocks = (): void => {
    if (disposed) return
    const { conversation } = readScopeServices(scope)
    const blocks = conversation?.blocks
    if (blocks === undefined) return
    const snapshot = store.getSnapshot()
    const seen = new Set<string>()
    if (!snapshot.unavailable) {
      for (const conv of snapshot.state?.conversations ?? []) {
        seen.add(conv.id)
        const state = readConversationState(snapshot, conv)
        const desired = readOnlyMessage(state, t)
        if (desired === undefined) {
          clearOwnedBlock(blocks, conv.id)
          continue
        }
        const current = blocks.storeFor(conv.id as SessionId).getSnapshot()?.reason
        if (current === undefined || ownedBlocks.get(conv.id) === current) {
          ownedBlocks.set(conv.id, desired)
          if (current !== desired) blocks.set(conv.id as SessionId, { reason: desired })
        }
      }
    }
    for (const id of [...ownedBlocks.keys()]) {
      if (!seen.has(id)) clearOwnedBlock(blocks, id)
    }
  }

  // Layout can mount before the conversation controller. Route calls for each controller's lifetime.
  scope.inject(['conversation', 'sessions'], (ctx: Pick<Context, 'effect' | 'get'>) => {
    const { conversation, sessions } = readScopeServices(ctx)
    if (!conversation || !Object.isExtensible(conversation)) return

    const restores: (() => void)[] = []
    let detached = false
    const patchMethod = (
      key: 'sendSession' | 'send' | 'cancel',
      create: (original: (...args: never[]) => unknown) => unknown,
    ): void => {
      const own = Object.getOwnPropertyDescriptor(conversation, key)
      const current = conversation[key]
      if (typeof current !== 'function') return
      const wrapped = create(current as (...args: never[]) => unknown)
      try {
        Object.defineProperty(conversation, key, {
          value: wrapped,
          configurable: true,
          writable: true,
        })
        restores.push(() => {
          if (own !== undefined) Object.defineProperty(conversation, key, own)
          else delete (conversation as Record<string, unknown>)[key]
        })
      } catch {
        // Leave non-configurable service methods untouched.
      }
    }

    // Native programmatic submit can target a blank Hero before its ACP binding exists.
    const heroModelBlock = (sessionId: SessionId): string | undefined => {
      const main = store.getMainSessionContext()
      if (!main.isBlank || main.sessionId !== sessionId) return undefined
      const snapshot = store.getSnapshot()
      const hero = store.resolveHeroMode(sessionId, main.workspaceId)
      if (hero.kind !== 'acp') return undefined
      const staged = snapshot.state?.staged
      const cwd = snapshot.stagedFocus?.cwd ?? main.cwd ?? snapshot.state?.defaultCwd
      if (staged?.profileId === hero.profileId && staged.cwd === cwd && staged.modelConfigConflict) {
        return t('modelConfigConflict', { reason: staged.modelConfigConflict })
      }
      return snapshot.heroBusy || snapshot.heroConfigBusy || snapshot.heroStageBusy ? t('modelConfigPending') : undefined
    }

    patchMethod('sendSession', original => async function wrappedSendSession(
      this: ConversationServiceLike,
      session: { readonly sessionId: SessionId },
      text: string,
      attachmentIds: readonly string[],
      mode: 'queue' | 'steer',
      signal?: AbortSignal,
      accept?: () => void,
    ) {
      const sessionId = session.sessionId
      const pendingHero = pendingHeroSubmit.get(sessionId)
      pendingHeroSubmit.delete(sessionId)
      const snapshot = store.getSnapshot()
      const initial = readConversationState(snapshot, sessionId)
      if (!initial) {
        // An outstanding or failed initial lookup cannot authorize a native send.
        if (!snapshot.state && !snapshot.unavailable) return { kind: 'error' as const }
        const main = store.getMainSessionContext()
        const isBlankHero = pendingHero !== undefined || (main.isBlank && main.sessionId === sessionId)
        const heroWorkspaceId = pendingHero?.target.workspaceId ?? (isBlankHero ? main.workspaceId : undefined)
        const hero = !snapshot.unavailable && isBlankHero
          ? store.resolveHeroMode(sessionId, heroWorkspaceId)
          : undefined
        if (hero?.kind === 'acp') {
          const block = heroModelBlock(sessionId)
          if (block) return { kind: 'error' as const, text: block }
          if (pendingHero !== undefined && hero.profileId !== pendingHero.target.profileId) {
            return { kind: 'error' as const, text: t('queueChanged') }
          }
          if (signal?.aborted) return { kind: 'error' as const }
          const attachmentsMeta = this.resolveDraftAttachments?.(attachmentIds) ?? []
          if (!sameAttachments(attachmentIds, attachmentsMeta)) return { kind: 'error' as const, text: t('attachmentMissing') }
          const uploads = this.fileUploads?.getSnapshot?.() ?? {}
          const pendingMessage = uploadsPendingText(attachmentsMeta, uploads, tConv)
          if (pendingMessage !== undefined) return { kind: 'error' as const, text: pendingMessage }
          const encoded = await encodeAttachments(attachmentsMeta, uploads, t)
          if (detached || disposed || signal?.aborted) return { kind: 'error' as const }
          const latestSnapshot = store.getSnapshot()
          const latestHero = store.resolveHeroMode(sessionId, heroWorkspaceId)
          if (readConversationState(latestSnapshot, sessionId) !== undefined
            || latestHero.kind !== 'acp'
            || latestHero.profileId !== hero.profileId) {
            return { kind: 'error' as const, text: t('queueChanged') }
          }
          const cwd = pendingHero?.target.cwd
            ?? latestSnapshot.stagedFocus?.cwd
            ?? main.cwd
            ?? latestSnapshot.state?.defaultCwd
            ?? ''
          if (cwd === '') return { kind: 'error' as const }
          const staged = latestSnapshot.state?.staged
          const stagedId = pendingHero?.target.staged?.id
            ?? (staged?.profileId === hero.profileId && staged.cwd === cwd ? staged.id : undefined)
          const draftOptions = pendingHero?.target.draftOptions
            ?? latestSnapshot.blankSessions[sessionId]?.draftOptions[hero.profileId]
          const result = await runHeroCreate(
            sessionId,
            {
              profileId: hero.profileId,
              cwd,
              stagedId,
              workspaceId: heroWorkspaceId,
              draftOptions,
            },
            text,
            encoded,
            pendingHero?.card ?? null,
            pendingHero?.editorEl ?? null,
            () => {
              accept?.()
              if (attachmentsMeta.length > 0) this.releaseDraftAttachments?.(attachmentsMeta)
            },
          )
          if (!result.ok) {
            const bound = sessions?.binding?.(sessionId as SessionId)
            const shell = bound !== undefined ? this.input?.for?.(bound.ctx) : undefined
            if (result.error !== undefined && shell?.state?.getSnapshot?.().phase === 'sending') {
              store.clearError()
            }
            return { kind: 'error' as const, ...(result.error !== undefined ? { text: result.error } : {}) }
          }
          return { kind: 'success' as const }
        }
        const block = heroModelBlock(sessionId)
        if (block) return { kind: 'error' as const, text: block }
        return original.call(this, session as never, text as never, attachmentIds as never, mode as never, signal as never, accept as never)
      }
      const reason = readOnlyMessage(initial, t)
      if (reason !== undefined) return { kind: 'error' as const, text: reason }
      if (signal?.aborted) return { kind: 'error' as const }
      const attachmentsMeta = this.resolveDraftAttachments?.(attachmentIds) ?? []
      if (!sameAttachments(attachmentIds, attachmentsMeta)) return { kind: 'error' as const, text: t('attachmentMissing') }
      const uploads = this.fileUploads?.getSnapshot?.() ?? {}
      const pendingMessage = uploadsPendingText(attachmentsMeta, uploads, tConv)
      if (pendingMessage !== undefined) {
        return { kind: 'error' as const, text: pendingMessage }
      }
      const encoded = await encodeAttachments(attachmentsMeta, uploads, t)
      if (detached || disposed || signal?.aborted) return { kind: 'error' as const }
      const latestSnapshot = store.getSnapshot()
      const latest = readConversationState(latestSnapshot, sessionId)
      if (!latest || !sameBinding(initial.view, latest.view) || latest.readOnlyHint !== undefined) {
        return { kind: 'error' as const, text: t('queueChanged') }
      }
      const wasRunning = initial.view.status === 'running' || initial.view.status === 'starting'
      const latestRunning = latest.view.status === 'running' || latest.view.status === 'starting'
      let ok = false
      if (mode === 'steer') {
        ok = await store.steer(text, sessionId, encoded)
      } else if (latestRunning) {
        ok = await store.enqueue(text, sessionId, encoded)
      } else if (wasRunning) {
        if (!isNormalIdle(latest.view, latestSnapshot.cancellingIds.includes(sessionId))) {
          return { kind: 'error' as const, text: t('queueChanged') }
        }
        ok = await store.send(text, sessionId, encoded)
      } else {
        ok = await store.send(text, sessionId, encoded)
      }
      if (!ok) {
        const error = store.getSnapshot().error
        const bound = sessions?.binding?.(sessionId as SessionId)
        const shell = bound !== undefined ? this.input?.for?.(bound.ctx) : undefined
        if (error !== undefined && shell?.state?.getSnapshot?.().phase === 'sending') {
          store.clearError()
        }
        return { kind: 'error' as const, ...error ? { text: error } : {} }
      }
      accept?.()
      if (attachmentsMeta.length > 0) this.releaseDraftAttachments?.(attachmentsMeta)
      return { kind: 'success' as const }
    })

    patchMethod('send', original => async function wrappedSend(
      this: ConversationServiceLike,
      text: string,
    ) {
      const targetCtx = this.ctx ?? scope
      const sessionId = sessions?.scopeOf?.(targetCtx)
      if (sessionId === undefined || !store.isAcpOwned(sessionId)) {
        const block = sessionId && heroModelBlock(sessionId)
        if (block) throw new Error(block)
        return original.call(this, text as never)
      }
      const reason = readOnlyMessage(readConversationState(store.getSnapshot(), sessionId), t)
      if (reason !== undefined) throw new Error(reason)
      const ok = await store.send(text, sessionId)
      if (!ok) throw new Error(store.getSnapshot().error ?? 'ACP send failed')
    })

    patchMethod('cancel', original => async function wrappedCancel(
      this: ConversationServiceLike,
    ) {
      const targetCtx = this.ctx ?? scope
      const sessionId = sessions?.scopeOf?.(targetCtx)
      if (!store.isAcpOwned(sessionId)) {
        return original.call(this)
      }
      await store.cancel(sessionId, false)
    })

    ctx.effect(() => () => {
      detached = true
      for (const restore of restores.splice(0).reverse()) restore()
    }, 'acp-agents: conversation routing')
  })

  const stopPlaceholderSlot = slots.inject('conversation.input.placeholder', () => {
    placeholderSlotReady = true
    syncPlaceholders()
    return () => {
      placeholderSlotReady = false
      clearPlaceholders()
    }
  })

  const stopLeftSlot = slots.inject('conversation.input.left', () => slots.register({
    name: 'conversation.input.left',
    id: 'acp-controls',
    order: -10,
    locale: SESSION_NS,
  }, AcpInputLeft))

  const stopRightSlot = slots.inject('conversation.input.right', () => slots.register({
    name: 'conversation.input.right',
    id: 'acp-model-primary',
    order: 100,
    locale: SESSION_NS,
  }, AcpInputRight))

  const stopFrameSlot = slots.inject('conversation.hero.frame', () => slots.register({
    name: 'conversation.hero.frame',
    id: 'acp-input-keymap',
  }, AcpHeroInputFrame))

  syncBlocks()
  const offStore = store.subscribe(() => {
    syncPlaceholders()
    syncBlocks()
  })

  return () => {
    if (disposed) return
    disposed = true
    offStore()
    const { conversation } = readScopeServices(scope)
    for (const id of [...ownedBlocks.keys()]) clearOwnedBlock(conversation?.blocks, id)
    stopFrameSlot()
    stopRightSlot()
    stopLeftSlot()
    stopPlaceholderSlot()
    clearPlaceholders()
    stopStore()
    pendingHeroSubmit.clear()
  }
}
