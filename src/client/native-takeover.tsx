/**
 * Native DSH conversation integrations for interactive ACP sessions.
 *
 * Embeds ACP state directly inside DSH's native `main.conversation` view
 * while leaving the native `InputBar` and Lexical `DraftEditor` live:
 * 1. `conversation.input.dock` (`id: 'acp-input-dock'`, `order: 20`):
 *    follow-up queue card, minimized-question reopen strip (standalone mode),
 *    and read-only / resume-failed banners with `"由 DSH 接管"`.
 * 2. `conversation.composer.dock` (`id: 'acp-composer-dock'`, `order: 10`):
 *    transient error `Toast` and Activity Hub `PermissionNotice` / `QuestionNotice`.
 *    Native `ContextMeter` receives live ACP `usage_update` (`used / size`)
 *    through a scoped, restorable `contextPressure` projection face bridge.
 * 3. Temporary `conversation.composer` chain entries (`priority: 1`):
 *    elected only in standalone mode while a permission request or non-minimized
 *    question awaits reply. Standard 2- or 4-option permissions reuse native
 *    `conversation.approval.card`; custom option sets fall back to
 *    `AcpApprovalDock`; questions render `AcpQuestionDock` with minimize.
 * 4. `conversation.session.header.actions`: compact `ACP · <profile>` badge
 *    while owned and provenance badge after release.
 * 5. `conversation.chat.user.before`: autonomous wake banner from `source.acpWake`.
 *
 * @module @miorin/dsh-acp-agents/client/native-takeover
 */

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import {
  Button,
  IconAgentPresetOutlineRegular,
  IconChevronUpOutlineRegular,
  IconInfoOutlineRegular,
  IconQuestionOutlineRegular,
  IconWarningOutlineRegular,
  Toast,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime, RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  AcpConversationView,
  AcpPendingPermission,
  AcpPermissionOption,
  AcpWakeMeta,
} from '../lib/session-protocol.js'
import { LIVE_HEADER, useAncestorFlag } from './ancestor-flag.js'
import { useLazyChunk, type LazyChunkLoader } from './lazy-chunk.js'
import type { ConversationT, QuestionT, SessionT } from './locale.js'
import { bindQuestionLocale } from './locale.js'
import { runtimeSummaryText, type SessionDialogRequest } from './session-actions.js'
import { AcpQueueDock } from './session-docks.js'
import { canSteerConversation, currentConversation, hasPendingInteraction, readConversationState, type AcpSessionStore } from './session-store.js'

type InteractionsChunk = typeof import('./interactions-chunk.js')

/**
 * Write `text` into the retained native `SessionInput` for `id`, or drop the
 * persisted draft key when clearing an unretained conversation.
 */
export function syncNativeDraft(scope: Pick<Context, 'get'>, id: string, text: string): void {
  const getter = (scope as { get?(name: string): unknown }).get
  const sessions = getter?.call(scope, 'sessions') as
    | {
      scope?(sessionId: SessionId): Context | undefined
      binding?(sessionId: SessionId): { readonly ctx: Context } | undefined
    }
    | undefined
  const actx = sessions?.scope?.(id as SessionId) ?? sessions?.binding?.(id as SessionId)?.ctx
  const conversation = getter?.call(scope, 'conversation') as
    | {
      readonly input?: {
        for?(ctx: Context): {
          readonly state: { getSnapshot(): { readonly draft: string } }
          setDraft(next: string): void
        }
      }
    }
    | undefined
  if (actx !== undefined && typeof conversation?.input?.for === 'function') {
    const input = conversation.input.for(actx)
    if (input.state.getSnapshot().draft !== text) input.setDraft(text)
    return
  }
  if (text === '' && typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(`dsh.conversation.${id}`)
    } catch {
      // Ignore blocked browser storage.
    }
  }
}

export interface NativeTakeoverOptions {
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly tQuestion?: QuestionT | undefined
  readonly openDialog: (request: SessionDialogRequest) => void
  readonly interactionsLoader: LazyChunkLoader<InteractionsChunk>
}

function LazyErrorRetry({ error, retry, label }: {
  readonly error: string
  readonly retry: () => void
  readonly label: string
}) {
  return (
    <div className="acp-lazy-error" role="alert" data-acp-interactions-error="">
      <span>{error}</span>
      <Button variant="outline" size="sm" onClick={retry}>{label}</Button>
    </div>
  )
}

function isWakeMeta(value: unknown): value is AcpWakeMeta {
  return typeof value === 'object'
    && value !== null
    && typeof (value as AcpWakeMeta).source === 'string'
    && (value as AcpWakeMeta).source.trim() !== ''
}

interface StandardPermissionOptions {
  readonly allowOnce: AcpPermissionOption
  readonly rejectOnce: AcpPermissionOption
  readonly allowAlways?: AcpPermissionOption
  readonly rejectAlways?: AcpPermissionOption
}

function classifyStandardPermissionOptions(
  options: readonly AcpPermissionOption[],
): StandardPermissionOptions | undefined {
  if (options.length !== 2 && options.length !== 4) return undefined
  const seen = new Map<string, AcpPermissionOption>()
  for (const option of options) {
    if (
      option.kind !== 'allow_once'
      && option.kind !== 'reject_once'
      && option.kind !== 'allow_always'
      && option.kind !== 'reject_always'
    ) {
      return undefined
    }
    if (seen.has(option.kind)) return undefined
    seen.set(option.kind, option)
  }
  const allowOnce = seen.get('allow_once')
  const rejectOnce = seen.get('reject_once')
  if (allowOnce === undefined || rejectOnce === undefined) return undefined
  if (options.length === 2) return { allowOnce, rejectOnce }
  const allowAlways = seen.get('allow_always')
  const rejectAlways = seen.get('reject_always')
  if (allowAlways === undefined || rejectAlways === undefined) return undefined
  return { allowOnce, rejectOnce, allowAlways, rejectAlways }
}

function formatPermissionDescription(entry: AcpPendingPermission, hasToolDetail: boolean): string | undefined {
  const parts: string[] = []
  const command = entry.command?.trim()
  if (command && !hasToolDetail) {
    parts.push(command)
  }
  if (entry.diffs !== undefined && entry.diffs.length > 0) {
    const paths = entry.diffs.map(diff => diff.path).filter(Boolean)
    if (paths.length > 0) parts.push(paths.join('\n'))
  }
  const detail = entry.detail?.trim()
  if (detail && detail !== command && !parts.includes(detail)) {
    parts.push(detail)
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined
}

function readDshCallId(entry: AcpPendingPermission): string | undefined {
  const candidate = (entry as AcpPendingPermission & { readonly dshCallId?: unknown }).dshCallId
  return typeof candidate === 'string' && candidate !== '' ? candidate : undefined
}

interface NativeSessionsStatusHost {
  readonly list: {
    getSnapshot(): {
      readonly phase?: string
      readonly byId: Readonly<Record<string, { readonly running?: boolean } | undefined>>
    }
    subscribe(listener: () => void): () => void
  }
  handleSessionStatus(sessionId: SessionId, running: boolean): void
  refresh?(): Promise<void>
}

function readSessionsStatusHost(scope: Pick<Context, 'get'>): NativeSessionsStatusHost | undefined {
  const candidate = (scope as { get?(name: string): unknown }).get?.('sessions') as
    | {
      readonly list?: { getSnapshot?: unknown; subscribe?: unknown }
      handleSessionStatus?: unknown
    }
    | undefined
  if (
    typeof candidate?.list?.getSnapshot === 'function'
    && typeof candidate.list.subscribe === 'function'
    && typeof candidate.handleSessionStatus === 'function'
  ) {
    return candidate as unknown as NativeSessionsStatusHost
  }
  return undefined
}

interface PendingInteractionHost {
  registerPendingInteraction(
    precedence: (interaction: { readonly key: string; readonly kind: string; readonly sessionId: SessionId }) => number,
  ): (
    interaction: { readonly key: string; readonly kind: string; readonly sessionId: SessionId },
    delegate: () => Promise<void>,
  ) => () => void
}

function readPendingInteractionHost(scope: Pick<Context, 'get'>): PendingInteractionHost | undefined {
  const candidate = (scope as { get?(name: string): unknown }).get?.('uiSession') as
    | { registerPendingInteraction?: unknown }
    | undefined
  return typeof candidate?.registerPendingInteraction === 'function'
    ? candidate as unknown as PendingInteractionHost
    : undefined
}

interface ContextPressureSnapshot {
  readonly pressureTokens?: number
  readonly projectedTokens?: number
  readonly contextWindow?: number
}

interface ContextPressureFaceLike {
  getSnapshot(): ContextPressureSnapshot | undefined
  subscribe(listener: () => void): () => void
}

interface ProjectionStoreLike {
  faceOf?(key: string): ContextPressureFaceLike | undefined
  changed?(key: string): void
}

interface PatchedContextPressureFace {
  readonly sessionId: string
  readonly face: ContextPressureFaceLike
  readonly projections: ProjectionStoreLike
  readonly origGetSnapshot: () => ContextPressureSnapshot | undefined
  readonly origSubscribe: (listener: () => void) => () => void
  readonly listeners: Set<() => void>
  lastKey: string
  cached: ContextPressureSnapshot | undefined
}

function readProjectionStoreForSession(scope: Pick<Context, 'get'>, sessionId: string): ProjectionStoreLike | undefined {
  const sessions = (scope as { get?(name: string): unknown }).get?.('sessions') as
    | {
      binding?(id: SessionId): { readonly session?: { readonly projections?: ProjectionStoreLike } } | undefined
      readonly manager?: { projectionStore?(id: SessionId): ProjectionStoreLike | undefined }
    }
    | undefined
  const fromBinding = sessions?.binding?.(sessionId as SessionId)?.session?.projections
  if (fromBinding !== undefined && typeof fromBinding.faceOf === 'function') return fromBinding
  const fromManager = sessions?.manager?.projectionStore?.(sessionId as SessionId)
  return fromManager !== undefined && typeof fromManager.faceOf === 'function' ? fromManager : undefined
}

interface DynamicSlotHost {
  inject(slot: string, callback: () => () => void): () => void
  register(
    options: {
      readonly name: string
      readonly key?: string
      readonly id?: string
      readonly order?: number
      readonly priority?: number
      readonly select?: (owner: Record<string, unknown>) => unknown
    },
    component: (props: Record<string, unknown>) => unknown,
  ): () => void
}

/**
 * Attach native-conversation docks, notices, temporary interaction takeovers,
 * header badges, wake banners, and status/interaction sync for ACP sessions.
 * Returns a disposer that tears down every dynamic and static registration.
 */
export function attachNativeTakeover(
  scope: Pick<Context, 'get' | 'locale' | 'slots'>,
  store: AcpSessionStore,
  options: NativeTakeoverOptions,
): () => void {
  const { t, tConv, openDialog, interactionsLoader } = options
  const tQuestion = options.tQuestion ?? bindQuestionLocale(scope.locale)
  const slots = scope.slots as unknown as DynamicSlotHost
  const stopStore = store.start(false)
  let disposed = false

  // Tracks which frontmost question requestId is minimized per session so
  // minimizing restores the live native InputBar with a reopen strip in
  // conversation.input.dock, while a new or next request opens automatically.
  const minimizedQuestions = new Map<string, string>()
  let minimizedVersion = 0
  const minimizedListeners = new Set<() => void>()
  const subscribeMinimized = (listener: () => void): (() => void) => {
    minimizedListeners.add(listener)
    return () => { minimizedListeners.delete(listener) }
  }
  const emitMinimized = (): void => {
    minimizedVersion += 1
    for (const listener of [...minimizedListeners]) listener()
  }
  const isQuestionMinimized = (sessionId: string, requestId: string): boolean =>
    minimizedQuestions.get(sessionId) === requestId
  const setQuestionMinimized = (sessionId: string, requestId: string, minimized: boolean): void => {
    if (minimized) {
      if (minimizedQuestions.get(sessionId) === requestId) return
      minimizedQuestions.set(sessionId, requestId)
    } else {
      if (minimizedQuestions.get(sessionId) !== requestId) return
      minimizedQuestions.delete(sessionId)
    }
    emitMinimized()
    syncInteractionComposers()
  }
  const pruneMinimizedQuestions = (): void => {
    if (minimizedQuestions.size === 0) return
    const snapshot = store.getSnapshot()
    let changed = false
    for (const [sessionId, requestId] of [...minimizedQuestions]) {
      const state = readConversationState(snapshot, sessionId)
      const topId = state === undefined || state.view.cancelling || snapshot.cancellingIds.includes(sessionId)
        ? undefined
        : state.view.pendingQuestionRequests[0]?.requestId
          ?? snapshot.state?.conversations.find(conv => conv.id === sessionId)?.pendingQuestions?.[0]?.requestId
      if (snapshot.activityHub || topId !== requestId) {
        minimizedQuestions.delete(sessionId)
        changed = true
      }
    }
    if (changed) emitMinimized()
  }

  function AcpInputDock(props: Record<string, unknown>) {
    const sessionId = props.sessionId as string
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
    useSyncExternalStore(subscribeMinimized, () => minimizedVersion)
    const state = readConversationState(snapshot, sessionId)
    const acpOwned = state !== undefined

    useEffect(() => (acpOwned ? store.watchConversation(sessionId) : undefined), [acpOwned, sessionId])

    if (state === undefined) return null
    const { view, readOnlyHint } = state
    const pending = view.pendingPermissionRequests
    const pendingQuestions = view.pendingQuestionRequests
    const topQuestion = pendingQuestions[0]
    const queuedItems = view.queuedPrompts ?? []
    const optimisticItems = (snapshot.pendingEnqueues[sessionId] ?? [])
      .filter(opt => !queuedItems.some(row => row.id === opt.requestId))
    const readOnly = readOnlyHint !== undefined
    const convBusy = snapshot.busyIds.includes(sessionId)
    const sending = snapshot.sendingIds.includes(sessionId)
    const steering = snapshot.steeringIds.includes(sessionId)
    const cancelling = view.cancelling || snapshot.cancellingIds.includes(sessionId)
    const canSteerNow = !readOnly && canSteerConversation(view, cancelling)
    const steerUnavailableReason = readOnly
      ? undefined
      : hasPendingInteraction(view)
        ? t('steerBlockedInteraction')
        : view.status === 'running' && view.live && view.canSteer !== true && !cancelling
          ? t('steerUnsupported', { agent: view.profileLabel })
          : tConv('queue.steer.unavailable')
    const showReopen = !snapshot.activityHub
      && !cancelling
      && pending.length === 0
      && topQuestion !== undefined
      && isQuestionMinimized(sessionId, topQuestion.requestId)
    const openRelease = (): void => { openDialog({ kind: 'release', sessionId }) }

    return (
      <>
        <AcpQueueDock
          key={sessionId}
          items={queuedItems}
          optimisticItems={optimisticItems}
          count={view.queue?.count ?? queuedItems.length}
          locked={convBusy || !!view.handoffPending}
          readOnly={readOnly}
          recoverEdit={text => {
            try {
              const sessions = scope.get('sessions') as unknown as ISessions | undefined
              const binding = sessions?.binding(sessionId as SessionId)
              return binding !== undefined && scope.get('conversation')?.input.requestDraftInitialization(binding, {
                prompt: text, whenDraftExists: 'append',
              }) === 'applied'
            } catch {
              // A closing session may already have lost its input. Keep the copy in the dock.
              return false
            }
          }}
          canSendNow={
            !readOnly
            && view.status !== 'running'
            && view.status !== 'starting'
            && !cancelling
            && !hasPendingInteraction(view)
          }
          canSteerNow={canSteerNow}
          steerUnavailableReason={steerUnavailableReason}
          sending={sending}
          steering={steering}
          onEdit={(item, text) => store.updateQueued(item, text, sessionId)}
          onRemove={item => { void store.removeQueued(item, sessionId) }}
          onSendNow={item => { void store.sendQueuedNow(item, sessionId) }}
          onSteerNow={item => { void store.steerQueued(item, sessionId) }}
          renderFactorySlot={props.renderFactorySlot as RenderFactorySlot | undefined}
          t={t}
          tConv={tConv}
        />

        {showReopen ? (() => {
          const reopenTitle = topQuestion.title.trim() || t('questionReopen')
          const firstQuestionText = topQuestion.questions[0]?.question?.trim()
          const reopenPreview = firstQuestionText && firstQuestionText !== reopenTitle
            ? firstQuestionText
            : undefined
          return (
            <div className="acp-question-reopen-dock" data-acp-question-reopen={topQuestion.requestId}>
              <button
                type="button"
                className="acp-question-reopen-btn"
                aria-label={t('questionReopen')}
                onClick={() => setQuestionMinimized(sessionId, topQuestion.requestId, false)}
              >
                <span className="acp-question-reopen-lead" aria-hidden="true">
                  <IconQuestionOutlineRegular size={16} />
                </span>
                <span className="acp-question-reopen-title">
                  {reopenTitle}
                  {pendingQuestions.length > 1
                    ? ` · ${t('approvalQueue', { current: 1, total: pendingQuestions.length })}`
                    : ''}
                </span>
                {reopenPreview !== undefined ? (
                  <span className="acp-question-reopen-preview">{reopenPreview}</span>
                ) : null}
                <span className="acp-question-reopen-chevron" aria-hidden="true">
                  <IconChevronUpOutlineRegular size={14} />
                </span>
              </button>
            </div>
          )
        })() : null}

        {readOnlyHint === 'resumeFailedHint' ? (
          <div className="acp-readonly-wrap">
            <div className="acp-resume-error-strip" role="status">
              <span className="acp-readonly-lead">
                <IconWarningOutlineRegular size={15} />
                <span>{view.lastError ?? t('resumeFailedHint')}</span>
              </span>
              <div className="acp-readonly-actions">
                <Button variant="primary" size="sm" data-acp-release="" disabled={convBusy} onClick={openRelease}>
                  {t('takeover.action')}
                </Button>
              </div>
            </div>
          </div>
        ) : readOnlyHint !== undefined ? (
          <div className="acp-readonly-wrap">
            <div className="acp-readonly-banner">
              <span className="acp-readonly-lead">
                <IconInfoOutlineRegular size={15} />
                <span>{t(readOnlyHint, { profile: view.profileLabel })}</span>
              </span>
              <div className="acp-readonly-actions">
                <Button variant="primary" size="sm" data-acp-release="" disabled={convBusy} onClick={openRelease}>
                  {t('takeover.action')}
                </Button>
              </div>
            </div>
          </div>
        ) : null}
      </>
    )
  }

  const patchedFaces = new Map<ContextPressureFaceLike, PatchedContextPressureFace>()

  const resolveLiveContextPressure = (
    sessionId: string,
    orig: ContextPressureSnapshot | undefined,
  ): { readonly key: string; readonly value?: ContextPressureSnapshot } => {
    const snapshot = store.getSnapshot()
    const summary = currentConversation(snapshot, sessionId)
    if (summary === undefined) return { key: 'native' }
    const detail = snapshot.activeById[sessionId] ?? (snapshot.active?.id === sessionId ? snapshot.active : undefined)
    const usage = summary.usage ?? detail?.usage
    const usedRaw = usage?.used
    const sizeRaw = usage?.size
    if (
      typeof usedRaw !== 'number'
      || !Number.isFinite(usedRaw)
      || usedRaw < 0
      || typeof sizeRaw !== 'number'
      || !Number.isFinite(sizeRaw)
      || sizeRaw <= 0
    ) {
      return { key: 'native' }
    }
    const used = Math.round(usedRaw)
    const size = Math.round(sizeRaw)
    if (!summary.released) {
      return {
        key: `acp:${String(used)}:${String(size)}`,
        value: {
          pressureTokens: used,
          projectedTokens: used,
          contextWindow: size,
        },
      }
    }
    const effectiveWindow = orig?.contextWindow ?? size
    const nativeSettled = summary.releasedPressureTokens !== undefined
      ? orig?.pressureTokens !== undefined
        && orig.pressureTokens !== summary.releasedPressureTokens
        && orig.pressureTokens <= effectiveWindow
      : orig?.pressureTokens !== undefined && orig.pressureTokens <= effectiveWindow
    if (nativeSettled) return { key: 'native' }
    const surfaceDelta = orig?.pressureTokens !== undefined && orig?.projectedTokens !== undefined
      ? Math.max(0, orig.projectedTokens - orig.pressureTokens)
      : 0
    const projected = used + surfaceDelta
    return {
      key: `acp-released:${String(used)}:${String(projected)}:${String(effectiveWindow)}`,
      value: {
        pressureTokens: used,
        projectedTokens: projected,
        contextWindow: effectiveWindow,
      },
    }
  }

  const notifyContextPressureFace = (entry: PatchedContextPressureFace): void => {
    for (const listener of [...entry.listeners]) {
      try {
        listener()
      } catch {
        // Ignore subscriber errors so sibling observers stay updated.
      }
    }
    try {
      entry.projections.changed?.('contextPressure')
    } catch {
      // Ignore host projection store notification errors.
    }
  }

  const syncContextPressureEntry = (entry: PatchedContextPressureFace, notifyOnChange: boolean): void => {
    const next = resolveLiveContextPressure(entry.sessionId, entry.origGetSnapshot())
    if (next.key === entry.lastKey) return
    entry.lastKey = next.key
    entry.cached = next.value
    if (notifyOnChange) notifyContextPressureFace(entry)
  }

  const ensureContextPressureFace = (sessionId: string): void => {
    if (disposed) return
    const projections = readProjectionStoreForSession(scope, sessionId)
    const face = projections?.faceOf?.('contextPressure')
    if (
      projections === undefined
      || face === undefined
      || typeof face.getSnapshot !== 'function'
      || typeof face.subscribe !== 'function'
    ) {
      return
    }
    const existing = patchedFaces.get(face)
    if (existing !== undefined) {
      syncContextPressureEntry(existing, true)
      return
    }
    const origGetSnapshot = face.getSnapshot.bind(face)
    const origSubscribe = face.subscribe.bind(face)
    const initial = resolveLiveContextPressure(sessionId, origGetSnapshot())
    const entry: PatchedContextPressureFace = {
      sessionId,
      face,
      projections,
      origGetSnapshot,
      origSubscribe,
      listeners: new Set(),
      lastKey: initial.key,
      cached: initial.value,
    }
    try {
      face.getSnapshot = () => {
        syncContextPressureEntry(entry, false)
        return entry.cached !== undefined ? entry.cached : entry.origGetSnapshot()
      }
      face.subscribe = listener => {
        entry.listeners.add(listener)
        const offOrig = entry.origSubscribe(listener)
        return () => {
          entry.listeners.delete(listener)
          offOrig()
        }
      }
    } catch {
      return
    }
    patchedFaces.set(face, entry)
    if (initial.value !== undefined) notifyContextPressureFace(entry)
  }

  const syncContextPressureProjections = (): void => {
    if (disposed) return
    const snapshot = store.getSnapshot()
    const seen = new Set<string>()
    for (const raw of snapshot.state?.conversations ?? []) {
      seen.add(raw.id)
      if (!raw.released || raw.usage !== undefined) ensureContextPressureFace(raw.id)
    }
    for (const entry of patchedFaces.values()) {
      if (!seen.has(entry.sessionId)) {
        syncContextPressureEntry(entry, true)
      }
    }
  }

  const restoreContextPressureFaces = (): void => {
    const entries = [...patchedFaces.values()]
    patchedFaces.clear()
    for (const entry of entries) {
      try {
        entry.face.getSnapshot = entry.origGetSnapshot
        entry.face.subscribe = entry.origSubscribe
      } catch {
        // Ignore frozen faces during teardown.
      }
      notifyContextPressureFace(entry)
    }
  }

  function AcpComposerDock(props: Record<string, unknown>) {
    const sessionId = props.sessionId as string
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const [toastSeq, setToastSeq] = useState(0)
    const summary = currentConversation(snapshot, sessionId)
    const state = readConversationState(snapshot, sessionId)
    const acpOwned = state !== undefined
    const bridgeUsage = summary?.usage ?? state?.view.usage
    const pending = state?.view.pendingPermissionRequests ?? []
    const pendingQuestions = state?.view.pendingQuestionRequests ?? []
    const showPermNotice = state !== undefined && snapshot.activityHub && pending.length > 0
    const showQuestionNotice = state !== undefined && snapshot.activityHub && pendingQuestions.length > 0
    const interactions = useLazyChunk(interactionsLoader, showPermNotice || showQuestionNotice)

    useLayoutEffect(() => {
      if (summary !== undefined && (!summary.released || summary.usage !== undefined)) {
        ensureContextPressureFace(sessionId)
      }
    }, [
      sessionId,
      summary?.released,
      summary?.releasedPressureTokens,
      bridgeUsage?.used,
      bridgeUsage?.size,
    ])

    useEffect(() => (acpOwned ? store.watchConversation(sessionId) : undefined), [acpOwned, sessionId])

    useEffect(() => {
      if (acpOwned && snapshot.errorSeq > 0 && snapshot.error !== undefined && snapshot.error !== '') {
        setToastSeq(snapshot.errorSeq)
      }
    }, [acpOwned, snapshot.error, snapshot.errorSeq])

    if (state === undefined) return null
    const { view } = state
    const showToast = snapshot.error !== undefined && toastSeq > 0
    if (!showToast && !showPermNotice && !showQuestionNotice) return null

    return (
      <>
        {showToast ? (
          <Toast
            key={toastSeq}
            text={snapshot.error!}
            onDone={() => {
              setToastSeq(0)
              store.clearError()
            }}
          />
        ) : null}

        {showPermNotice || showQuestionNotice ? (
          <div className="acp-dock-notice">
            {interactions.mod === undefined ? (
              interactions.error !== undefined ? (
                <LazyErrorRetry error={interactions.error} retry={interactions.retry} label={t('permissionRetry')} />
              ) : null
            ) : (
              <>
                {showPermNotice ? (
                  <interactions.mod.PermissionNotice
                    key={`perm:${sessionId}`}
                    store={store}
                    conversation={view}
                    pending={pending}
                    t={t}
                    tConv={tConv}
                  />
                ) : null}
                {showQuestionNotice ? (
                  <interactions.mod.QuestionNotice
                    key={`q:${sessionId}`}
                    store={store}
                    conversation={view}
                    pending={pendingQuestions}
                    t={t}
                    tConv={tConv}
                    tQuestion={tQuestion}
                  />
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </>
    )
  }

  function AcpInteractionComposer(props: Record<string, unknown>) {
    const sessionId = props.matched as string
    const renderFactorySlot = props.renderFactorySlot as RenderFactorySlot | undefined
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
    useSyncExternalStore(subscribeMinimized, () => minimizedVersion)

    useEffect(() => store.watchConversation(sessionId), [sessionId])

    const state = snapshot.activityHub ? undefined : readConversationState(snapshot, sessionId)
    const activeView = state !== undefined && !state.view.cancelling && !snapshot.cancellingIds.includes(sessionId)
      ? state.view
      : undefined
    const pending = activeView?.pendingPermissionRequests ?? []
    const pendingQuestions = activeView?.pendingQuestionRequests ?? []
    const topQuestion = pendingQuestions[0]
    const needsFallbackApproval = pending.length > 0 && (
      classifyStandardPermissionOptions(pending[0]!.options) === undefined
      || typeof renderFactorySlot !== 'function'
    )
    const needsQuestionDock = pending.length === 0
      && topQuestion !== undefined
      && !isQuestionMinimized(sessionId, topQuestion.requestId)
    const interactions = useLazyChunk(interactionsLoader, needsFallbackApproval || needsQuestionDock)

    if (activeView === undefined) return null
    const view = activeView

    if (pending.length > 0) {
      const entry = pending[0]!
      const fallback = interactions.mod !== undefined ? (
        <interactions.mod.AcpApprovalDock
          pending={pending}
          answeringPermissions={snapshot.answeringPermissions}
          diffLabels={interactions.mod.buildDiffLabels(tConv)}
          onAnswer={(requestId, optionId) => {
            if (entry.requestId === requestId) void store.answerPermission(sessionId, entry, optionId)
          }}
          t={t}
          tConv={tConv}
        />
      ) : interactions.error !== undefined ? (
        <LazyErrorRetry error={interactions.error} retry={interactions.retry} label={t('permissionRetry')} />
      ) : null
      const standard = classifyStandardPermissionOptions(entry.options)
      if (standard === undefined || typeof renderFactorySlot !== 'function') {
        return fallback
      }
      const dshCallId = readDshCallId(entry)
      const answerOption = (optionId: string): Promise<void> =>
        store.answerPermission(sessionId, entry, optionId).then(ok => {
          if (!ok && store.isPending(sessionId, entry.requestId)) {
            throw new Error(t('permissionRetry'))
          }
        })
      const cardInput = {
        requestKey: `acp-perm:${sessionId}:${entry.requestId}`,
        title: entry.title || t('permission'),
        ...(() => {
          const description = formatPermissionDescription(entry, dshCallId !== undefined)
          return description === undefined ? {} : { description }
        })(),
        subject: { name: view.profileLabel },
        ...(dshCallId === undefined ? {} : { callId: dshCallId }),
        canAnswer: () => store.isPending(sessionId, entry.requestId),
        onAllow: () => answerOption(standard.allowOnce.optionId),
        onReject: () => answerOption(standard.rejectOnce.optionId),
        ...(standard.allowAlways !== undefined && standard.rejectAlways !== undefined
          ? {
              remember: {
                onAllow: () => answerOption(standard.allowAlways!.optionId),
                onReject: () => answerOption(standard.rejectAlways!.optionId),
              },
            }
          : {}),
      }
      return (renderFactorySlot as (
        name: string,
        input: Record<string, unknown>,
        opts: { readonly fallback: unknown },
      ) => unknown)('conversation.approval.card', cardInput, { fallback })
    }

    if (needsQuestionDock && topQuestion !== undefined) {
      if (interactions.mod === undefined) {
        return interactions.error !== undefined
          ? <LazyErrorRetry error={interactions.error} retry={interactions.retry} label={t('permissionRetry')} />
          : null
      }
      return (
        <interactions.mod.AcpQuestionDock
          store={store}
          conversationId={sessionId}
          pending={pendingQuestions}
          onMinimize={() => setQuestionMinimized(sessionId, topQuestion.requestId, true)}
          t={t}
          tConv={tConv}
          tQuestion={tQuestion}
        />
      )
    }

    return null
  }

  function AcpHeaderActions(props: Record<string, unknown>) {
    const { sessionId } = props as unknown as PropsRuntime<'conversation.session.header.actions'>
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const conv = currentConversation(snapshot, sessionId)
    const badgeRef = useRef<HTMLSpanElement>(null)
    useAncestorFlag(badgeRef, '[data-slot="conversation.session.header.actions"]', LIVE_HEADER,
      conv !== undefined && !conv.released)
    if (conv === undefined) return null

    const runtime = conv.released ? undefined : runtimeSummaryText(conv, t)
    const badge = (
      <span
        ref={badgeRef}
        className="acp-header-badge"
        data-acp-provenance={conv.released ? conv.profileId : undefined}
        data-acp-header-badge={conv.released ? undefined : conv.profileId}
        data-acp-runtime-summary={runtime}
        title={conv.released ? t('takeover.complete') : undefined}
      >
        <IconAgentPresetOutlineRegular size={14} className="acp-header-badge-icon" />
        <span className="acp-header-badge-text">{`${t('navLabel')} · ${conv.profileLabel}`}</span>
      </span>
    )
    return (
      <Tooltip label={`${conv.cwd} · ${runtimeSummaryText(conv, t)}`} side="bottom" delayMs={200} portal>
        {badge}
      </Tooltip>
    )
  }

  function AcpWakeBanner(props: Record<string, unknown>) {
    const wake = props.matched as AcpWakeMeta
    return (
      <div className="acp-wake-banner" data-acp-wake-banner={wake.source}>
        <IconAgentPresetOutlineRegular size={12} />
        <span>
          {`${t('autonomousWake')} · ${wake.source}${wake.summary ? ` · ${wake.summary}` : ''}`}
        </span>
      </div>
    )
  }

  const registrations = new Map<string, () => void>()
  const clearComposers = (): void => {
    for (const stop of registrations.values()) stop()
    registrations.clear()
  }

  const syncInteractionComposers = (): void => {
    if (disposed) return
    pruneMinimizedQuestions()
    const snapshot = store.getSnapshot()
    const nextIds = new Set<string>()
    if (!snapshot.activityHub) {
      for (const raw of snapshot.state?.conversations ?? []) {
        const state = readConversationState(snapshot, raw.id)
        if (state === undefined || state.view.cancelling || snapshot.cancellingIds.includes(raw.id)) continue
        const { view } = state
        if (view.pendingPermissionRequests.length > 0) {
          nextIds.add(raw.id)
          continue
        }
        const topQuestion = view.pendingQuestionRequests[0]
        if (topQuestion !== undefined && !isQuestionMinimized(raw.id, topQuestion.requestId)) {
          nextIds.add(raw.id)
        }
      }
    }
    for (const [id, stop] of [...registrations]) {
      if (!nextIds.has(id)) {
        registrations.delete(id)
        stop()
      }
    }
    for (const id of nextIds) {
      if (registrations.has(id)) continue
      const stop = slots.register({
        name: 'conversation.composer',
        priority: 1,
        select: owner => (owner.sessionId === id ? id : null),
      }, AcpInteractionComposer)
      registrations.set(id, stop)
    }
  }

  const sessionsHost = readSessionsStatusHost(scope)
  const assertedRunning = new Set<SessionId>()
  const syncRunning = (): void => {
    if (disposed || sessionsHost === undefined) return
    const snapshot = store.getSnapshot()
    const activeRunning = new Set<SessionId>()
    for (const raw of snapshot.state?.conversations ?? []) {
      const conv = currentConversation(snapshot, raw.id) ?? raw
      if (!conv.released && (conv.status === 'running' || conv.status === 'starting')) {
        activeRunning.add(conv.id as SessionId)
      }
    }
    const { byId } = sessionsHost.list.getSnapshot()
    for (const id of activeRunning) {
      assertedRunning.add(id)
      if (byId[id] !== undefined && byId[id].running !== true) {
        sessionsHost.handleSessionStatus(id, true)
      }
    }
    for (const id of [...assertedRunning]) {
      if (activeRunning.has(id)) continue
      assertedRunning.delete(id)
      if (byId[id]?.running === true) {
        sessionsHost.handleSessionStatus(id, false)
      }
    }
  }
  const reconciledMissing = new Set<string>()
  let reconcileInFlight = false
  const reconcileMissingSessions = (): void => {
    if (disposed || reconcileInFlight || typeof sessionsHost?.refresh !== 'function') return
    const list = sessionsHost.list.getSnapshot()
    if (list.phase !== 'ready') return
    const snapshot = store.getSnapshot()
    let needsRefresh = false
    for (const raw of snapshot.state?.conversations ?? []) {
      const conv = currentConversation(snapshot, raw.id) ?? raw
      if (conv.released) continue
      if (list.byId[conv.id] !== undefined) {
        reconciledMissing.delete(conv.id)
      } else if (!reconciledMissing.has(conv.id)) {
        reconciledMissing.add(conv.id)
        needsRefresh = true
      }
    }
    if (!needsRefresh) return
    reconcileInFlight = true
    void sessionsHost.refresh()
      .catch(() => {})
      .finally(() => {
        reconcileInFlight = false
        reconcileMissingSessions()
      })
  }
  const syncNativeSessions = (): void => {
    syncRunning()
    reconcileMissingSessions()
    syncContextPressureProjections()
  }
  syncNativeSessions()
  const stopRunningList = sessionsHost === undefined ? undefined : sessionsHost.list.subscribe(syncNativeSessions)

  const pendingHost = readPendingInteractionHost(scope)
  const publishPending = pendingHost?.registerPendingInteraction(() => 0)
  const publishedInteractions = new Map<string, { readonly key: string; readonly stop: () => void }>()
  const clearPendingInteractions = (): void => {
    for (const entry of publishedInteractions.values()) entry.stop()
    publishedInteractions.clear()
  }
  const syncPendingInteractions = (): void => {
    if (disposed || publishPending === undefined) return
    const snapshot = store.getSnapshot()
    const desired = new Map<string, { readonly key: string; readonly kind: 'approval' | 'question' }>()
    for (const raw of snapshot.state?.conversations ?? []) {
      const conv = currentConversation(snapshot, raw.id) ?? raw
      if (conv.released || conv.cancelling || snapshot.cancellingIds.includes(conv.id)) continue
      const pendingPerms = 'pendingPermissionRequests' in conv
        ? (conv as AcpConversationView).pendingPermissionRequests
        : conv.pendingPermissions
      const permToken = pendingPerms !== undefined
        ? pendingPerms[0]?.requestId
        : (conv.pendingPermission ? 'pending' : undefined)
      if (permToken !== undefined && permToken !== '') {
        desired.set(conv.id, { key: `acp-permission:${conv.id}:${permToken}`, kind: 'approval' })
        continue
      }
      const pendingQs = 'pendingQuestionRequests' in conv
        ? (conv as AcpConversationView).pendingQuestionRequests
        : conv.pendingQuestions
      const qToken = pendingQs !== undefined
        ? pendingQs[0]?.requestId
        : (conv.pendingQuestion ? 'pending' : undefined)
      if (qToken !== undefined && qToken !== '') {
        desired.set(conv.id, { key: `acp-question:${conv.id}:${qToken}`, kind: 'question' })
      }
    }
    for (const [id, entry] of [...publishedInteractions]) {
      if (desired.get(id)?.key !== entry.key) {
        publishedInteractions.delete(id)
        entry.stop()
      }
    }
    for (const [id, target] of desired) {
      if (publishedInteractions.has(id)) continue
      const stop = publishPending({ key: target.key, kind: target.kind, sessionId: id as SessionId }, async () => {})
      publishedInteractions.set(id, { key: target.key, stop })
    }
  }
  syncPendingInteractions()
  const stopStatusStore = store.subscribe(() => {
    syncNativeSessions()
    syncPendingInteractions()
  })

  const stopInputDockSlot = slots.inject('conversation.input.dock', () => slots.register({
    name: 'conversation.input.dock',
    id: 'acp-input-dock',
    order: 20,
  }, AcpInputDock))

  const stopComposerDockSlot = slots.inject('conversation.composer.dock', () => slots.register({
    name: 'conversation.composer.dock',
    id: 'acp-composer-dock',
    order: 10,
  }, AcpComposerDock))

  const stopComposerSlot = slots.inject('conversation.composer', () => {
    syncInteractionComposers()
    const unsubscribe = store.subscribe(syncInteractionComposers)
    return () => {
      unsubscribe()
      clearComposers()
    }
  })

  const stopHeaderSlot = slots.inject('conversation.session.header.actions', () => slots.register({
    name: 'conversation.session.header.actions',
    id: 'acp-session-header',
    order: 20,
  }, AcpHeaderActions))

  const stopWakeSlot = slots.inject('conversation.chat.user.before', () => slots.register({
    name: 'conversation.chat.user.before',
    priority: -10,
    select: owner => {
      const source = owner.source as Record<string, unknown> | undefined
      return isWakeMeta(source?.acpWake) ? source.acpWake : null
    },
  }, AcpWakeBanner))

  return () => {
    if (disposed) return
    disposed = true
    stopStatusStore?.()
    stopRunningList?.()
    restoreContextPressureFaces()
    clearPendingInteractions()
    minimizedQuestions.clear()
    minimizedListeners.clear()
    if (sessionsHost !== undefined) {
      const { byId } = sessionsHost.list.getSnapshot()
      for (const id of assertedRunning) {
        if (byId[id]?.running === true) sessionsHost.handleSessionStatus(id, false)
      }
      assertedRunning.clear()
      reconciledMissing.clear()
    }
    stopInputDockSlot()
    stopComposerDockSlot()
    stopComposerSlot()
    stopHeaderSlot()
    stopWakeSlot()
    clearComposers()
    stopStore()
  }
}
