/**
 * Native DSH conversation takeover registrations for interactive ACP sessions.
 *
 * Contributes three lightweight slot integrations directly inside DSH's native
 * `main.conversation` view:
 * 1. Dynamic per-session `conversation.composer` chain entries replacing only
 *    ACP-owned sessions with the ACP composer stack (approval, plan, queue,
 *    notices, composer card, and `"由 DSH 接管"` zero-copy release).
 * 2. `conversation.session.header.actions` entry offering the `ACP · <profile>`
 *    action menu while owned and a subtle provenance badge after release.
 * 3. `conversation.chat.user.before` chain entry rendering autonomous wake
 *    banners from `source.acpWake`.
 *
 * @module @miorin/dsh-acp-agents/client/native-takeover
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import {
  Button,
  IconAgentPresetOutlineRegular,
  IconChevronDownOutlineRegular,
  IconInfoOutlineRegular,
  IconWarningOutlineRegular,
  Input,
  Menu,
  Modal,
  StateDot,
  Toast,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime, RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { VoiceRuntime } from '@miorin/dsh-voice-dictation'
import type {
  AcpConversationSummary,
  AcpConversationView,
  AcpWakeMeta,
} from '../lib/session-protocol.js'
import type { ConversationT, SessionT } from './locale.js'
import { PermissionNotice } from './permission-review.js'
import { createSubmissionRuntime, type SubmissionRuntime } from './presentation-policy.js'
import { ReleaseDialog } from './release-dialog.js'
import { buildConversationActionItems, summaryDotState } from './session-actions.js'
import { AcpComposer } from './session-composer.js'
import { AcpApprovalDock, AcpPlanDock, AcpQueueDock, buildDiffLabels } from './session-docks.js'
import { currentConversation, type AcpSessionStore } from './session-store.js'

/**
 * Write `text` into the retained native `SessionInput` for `id`, or drop the
 * persisted draft key when clearing an unretained conversation.
 */
export function syncNativeDraft(scope: Context, id: string, text: string): void {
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

interface NativeTakeoverOptions {
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly openNativeSession: (id: SessionId, signal: AbortSignal) => Promise<boolean>
  readonly submissionRuntime?: SubmissionRuntime | undefined
  readonly voiceRuntime?: VoiceRuntime | undefined
}

function viewFromSummary(summary: AcpConversationSummary): AcpConversationView {
  return {
    ...summary,
    createdAt: summary.updatedAt,
    configOptions: [],
    pendingPermissionRequests: [],
  }
}

function isWakeMeta(value: unknown): value is AcpWakeMeta {
  return typeof value === 'object'
    && value !== null
    && typeof (value as AcpWakeMeta).source === 'string'
    && (value as AcpWakeMeta).source.trim() !== ''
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

function readSessionsStatusHost(scope: Context): NativeSessionsStatusHost | undefined {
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

function readPendingInteractionHost(scope: Context): PendingInteractionHost | undefined {
  const candidate = (scope as { get?(name: string): unknown }).get?.('uiSession') as
    | { registerPendingInteraction?: unknown }
    | undefined
  return typeof candidate?.registerPendingInteraction === 'function'
    ? candidate as unknown as PendingInteractionHost
    : undefined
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
 * Attach all native-conversation takeover slots for ACP-backed sessions.
 * Returns a disposer that tears down every dynamic and static registration.
 */
export function attachNativeTakeover(
  scope: Context,
  store: AcpSessionStore,
  options: NativeTakeoverOptions,
): () => void {
  const { t, tConv, voiceRuntime } = options
  const fallbackSubmission = createSubmissionRuntime()
  const activeSubmission = options.submissionRuntime ?? fallbackSubmission
  const slots = scope.slots as unknown as DynamicSlotHost
  const stopStore = store.start(false)
  let disposed = false

  function AcpNativeComposer(props: Record<string, unknown>) {
    const sessionId = props.matched as string
    const useInput = props.useInput as (<T>(selector: (state: { readonly draft: string }) => T) => T) | undefined
    const nativeDraft = typeof useInput === 'function' ? useInput(s => s.draft) : undefined
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const busyEnter = useSyncExternalStore(activeSubmission.subscribe, activeSubmission.getSnapshot)
    const [toastSeq, setToastSeq] = useState(0)
    const [releaseOpen, setReleaseOpen] = useState(false)
    const diffLabels = useMemo(() => buildDiffLabels(tConv), [tConv])

    useEffect(() => store.watchConversation(sessionId), [sessionId])

    useEffect(() => {
      if (nativeDraft !== undefined && (store.getSnapshot().drafts[sessionId] ?? '') !== nativeDraft) {
        store.setDraft(sessionId, nativeDraft, false)
      }
    }, [nativeDraft, sessionId])

    useEffect(() => {
      if (snapshot.errorSeq > 0 && snapshot.error !== undefined && snapshot.error !== '') {
        setToastSeq(snapshot.errorSeq)
      }
    }, [snapshot.error, snapshot.errorSeq])

    const summary = currentConversation(snapshot, sessionId)
    if (summary === undefined || summary.released) return null
    const detail = snapshot.active?.id === sessionId ? snapshot.active : undefined
    const view = detail ?? viewFromSummary(summary)
    const profiles = snapshot.state?.profiles ?? []
    const profileMissing = snapshot.state !== undefined && !profiles.some(profile => profile.id === view.profileId)
    const noLoadStopped = !view.live && view.status !== 'starting' && view.hasSession && view.canLoadSession === false
    const readOnly = profileMissing || noLoadStopped
    const resumeFailed = !readOnly && !view.live && view.status === 'error' && view.hasSession && view.canLoadSession !== false
    const pending = view.pendingPermissionRequests
    const queuedItems = snapshot.queues[sessionId] ?? []
    const convBusy = snapshot.busyIds.includes(sessionId)
    const sending = snapshot.sendingIds.includes(sessionId)
    const steering = snapshot.steeringIds.includes(sessionId)
    const cancelling = view.cancelling || snapshot.cancellingIds.includes(sessionId)
    const canSteerNow = view.live && view.canSteer === true && view.status === 'running' && !cancelling && pending.length === 0

    const openRelease = (): void => { setReleaseOpen(true) }
    const requestInFlight = convBusy || sending || steering

    return (
      <div className="acp-composer-seat acp-native-composer-seat" data-acp-native-composer={sessionId}>
        <div className="acp-composer-stack">
          {snapshot.error !== undefined && toastSeq > 0 ? (
            <Toast
              key={toastSeq}
              text={snapshot.error}
              onDone={() => {
                setToastSeq(0)
                store.clearError()
              }}
            />
          ) : null}

          {!snapshot.activityHub && pending.length > 0 ? (
            <AcpApprovalDock
              pending={pending}
              answeringPermissions={snapshot.answeringPermissions}
              diffLabels={diffLabels}
              onAnswer={(requestId, optionId) => {
                const entry = pending[0]
                if (entry?.requestId === requestId) void store.answerPermission(sessionId, entry, optionId)
              }}
              t={t}
              tConv={tConv}
            />
          ) : null}

          {view.plan !== undefined && view.plan.entries.length > 0 ? (
            <AcpPlanDock conversationId={sessionId} plan={view.plan} tConv={tConv} />
          ) : null}

          {queuedItems.length > 0 && !readOnly ? (
            <AcpQueueDock
              items={queuedItems}
              canSendNow={view.status !== 'running' && view.status !== 'starting' && pending.length === 0}
              canSteerNow={canSteerNow}
              sending={sending}
              steering={steering}
              onEdit={(itemId, text) => store.updateQueued(itemId, text, sessionId)}
              onRemove={itemId => store.removeQueued(itemId, sessionId)}
              onSendNow={itemId => { void store.sendQueuedNow(itemId, sessionId) }}
              onSteerNow={itemId => { void store.steerQueued(itemId, sessionId) }}
              tConv={tConv}
            />
          ) : null}

          {resumeFailed ? (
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
          ) : null}

          {readOnly ? (
            <div className="acp-readonly-wrap">
              <div className="acp-readonly-banner">
                <span className="acp-readonly-lead">
                  <IconInfoOutlineRegular size={15} />
                  <span>
                    {profileMissing
                      ? t('profileMissingHint', { profile: view.profileLabel })
                      : t('noLoadSessionHint')}
                  </span>
                </span>
                <div className="acp-readonly-actions">
                  <Button variant="primary" size="sm" data-acp-release="" disabled={convBusy} onClick={openRelease}>
                    {t('takeover.action')}
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <AcpComposer
              conversation={view}
              draft={nativeDraft ?? snapshot.drafts[sessionId] ?? ''}
              onDraftChange={text => store.setDraft(sessionId, text)}
              sending={sending || convBusy}
              steering={steering}
              cancelling={cancelling}
              busyEnter={busyEnter}
              canSteer={canSteerNow}
              queuedCount={queuedItems.length}
              onSend={text => { void store.send(text, sessionId) }}
              onQueue={text => { store.enqueue(text, sessionId) }}
              onSteer={text => { void store.steer(text, sessionId) }}
              onSteerQueue={() => { void store.steerAllQueued(sessionId) }}
              onStop={force => { void store.cancel(sessionId, force) }}
              onConfig={(optionId, value) => { void store.setConfig(optionId, value, sessionId) }}
              voiceRuntime={voiceRuntime}
              locale={scope.locale.getLocale().active}
              renderFactorySlot={props.renderFactorySlot as RenderFactorySlot | undefined}
              t={t}
              tConv={tConv}
            />
          )}

          {snapshot.activityHub && pending.length > 0 ? (
            <PermissionNotice key={sessionId} store={store} conversation={view} pending={pending} t={t} tConv={tConv} />
          ) : null}
        </div>
        {releaseOpen ? (
          <ReleaseDialog
            conversation={view}
            queuedPrompts={queuedItems.length}
            requestInFlight={requestInFlight}
            onClose={() => { setReleaseOpen(false) }}
            onConfirm={force => {
              setReleaseOpen(false)
              void store.release(sessionId, force)
            }}
            t={t}
            tConv={tConv}
          />
        ) : null}
      </div>
    )
  }

  function AcpHeaderActions(props: Record<string, unknown>) {
    const { sessionId } = props as unknown as PropsRuntime<'conversation.session.header.actions'>
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const [menuOpen, setMenuOpen] = useState(false)
    const [dialog, setDialog] = useState<'rename' | 'delete' | 'release'>()
    const [draft, setDraft] = useState('')
    const inputRef = useRef<HTMLInputElement>(null)

    const conv = snapshot.state?.conversations.find(item => item.id === sessionId)
    useEffect(() => {
      if (dialog === 'rename') inputRef.current?.select()
    }, [dialog])

    if (conv === undefined) return null

    if (conv.released) {
      return (
        <span className="acp-header-badge" data-acp-provenance={conv.profileId} title={t('takeover.complete')}>
          <IconAgentPresetOutlineRegular size={13} />
          <span>{`${t('navLabel')} · ${conv.profileLabel}`}</span>
        </span>
      )
    }

    const profiles = snapshot.state?.profiles ?? []
    const process = snapshot.state?.processes.find(item => item.conversationId === sessionId)
    const items = buildConversationActionItems({
      conversation: conv,
      process,
      profileMissing: snapshot.state !== undefined && !profiles.some(profile => profile.id === conv.profileId),
      busy: snapshot.busyIds.includes(sessionId),
      sending: snapshot.sendingIds.includes(sessionId),
      t,
    })

    const commit = (): void => {
      const deleting = dialog === 'delete'
      if (!deleting && draft.trim() === '') return
      setDialog(undefined)
      if (deleting) {
        void store.remove(sessionId)
      } else if (draft.trim() !== conv.title.trim()) {
        void store.rename(draft.trim(), sessionId)
      }
    }

    return (
      <>
        <Menu
          open={menuOpen}
          onClose={() => setMenuOpen(false)}
          portal
          align="start"
          listClassName="acp-header-menu"
          items={items}
          onSelect={action => {
            setMenuOpen(false)
            if (action === 'rename' || action === 'delete' || action === 'release') {
              setDraft(conv.title)
              setDialog(action)
            } else if (action === 'wake') {
              void store.restart(false, sessionId)
            } else if (action === 'disconnect') {
              void store.disconnect(sessionId)
            }
          }}
          anchor={(
            <button
              type="button"
              className="acp-header-badge acp-header-menu-btn"
              data-acp-header-menu=""
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(open => !open)}
            >
              <StateDot state={summaryDotState(conv)} size={6} />
              <span>{`${t('navLabel')} · ${conv.profileLabel}`}</span>
              <IconChevronDownOutlineRegular
                size={11}
                className={menuOpen ? 'acp-chip-chevron acp-chip-chevron-open' : 'acp-chip-chevron'}
              />
            </button>
          )}
        />
        {dialog === 'release' ? (
          <ReleaseDialog
            conversation={conv}
            queuedPrompts={snapshot.queues[sessionId]?.length ?? 0}
            requestInFlight={
              snapshot.busyIds.includes(sessionId)
              || snapshot.sendingIds.includes(sessionId)
              || snapshot.steeringIds.includes(sessionId)
            }
            onClose={() => setDialog(undefined)}
            onConfirm={force => {
              setDialog(undefined)
              void store.release(sessionId, force)
            }}
            t={t}
            tConv={tConv}
          />
        ) : dialog !== undefined ? (
          <Modal
            open
            onClose={() => setDialog(undefined)}
            title={dialog === 'delete' ? t('deleteConversation') : t('rename')}
            closeLabel={tConv('close')}
            tone={dialog === 'delete' ? 'warning' : undefined}
            footer={(
              <div className="acp-modal-footer">
                <Button variant="outline" size="sm" onClick={() => setDialog(undefined)}>{tConv('cancel')}</Button>
                <Button
                  variant={dialog === 'delete' ? 'outline' : 'primary'}
                  size="sm"
                  className={dialog === 'delete' ? 'acp-danger' : undefined}
                  disabled={dialog !== 'delete' && draft.trim() === ''}
                  onClick={commit}
                >
                  {dialog === 'delete' ? t('deleteConversation') : tConv('save')}
                </Button>
              </div>
            )}
          >
            {dialog === 'delete' ? (
              <div>{t('deleteConfirm')} <bdi>{conv.title}</bdi></div>
            ) : (
              <div className="acp-rename-form">
                <Input
                  ref={inputRef}
                  data-modal-autofocus=""
                  value={draft}
                  maxLength={200}
                  aria-label={t('rename')}
                  onChange={event => setDraft(event.target.value)}
                  onKeyDown={event => {
                    if (event.nativeEvent?.isComposing || event.keyCode === 229) return
                    if (event.key === 'Enter') { event.preventDefault(); commit() }
                    if (event.key === 'Escape') { event.preventDefault(); setDialog(undefined) }
                  }}
                />
              </div>
            )}
          </Modal>
        ) : null}
      </>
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

  const syncComposers = (): void => {
    if (disposed) return
    const nextIds = new Set<string>()
    for (const conv of store.getSnapshot().state?.conversations ?? []) {
      if (!conv.released) nextIds.add(conv.id)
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
        priority: -10,
        select: owner => (owner.sessionId === id ? id : null),
      }, AcpNativeComposer)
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
  }
  syncNativeSessions()
  const stopRunningList = sessionsHost === undefined ? undefined : sessionsHost.list.subscribe(syncNativeSessions)

  const pendingHost = readPendingInteractionHost(scope)
  const publishPending = pendingHost?.registerPendingInteraction(() => 0)
  const publishedApprovals = new Map<string, { readonly key: string; readonly stop: () => void }>()
  const clearApprovals = (): void => {
    for (const entry of publishedApprovals.values()) entry.stop()
    publishedApprovals.clear()
  }
  const syncApprovals = (): void => {
    if (disposed || publishPending === undefined) return
    const snapshot = store.getSnapshot()
    const desired = new Map<string, string>()
    for (const raw of snapshot.state?.conversations ?? []) {
      const conv = currentConversation(snapshot, raw.id) ?? raw
      if (conv.released || conv.cancelling || snapshot.cancellingIds.includes(conv.id)) continue
      const pendingList = 'pendingPermissionRequests' in conv
        ? (conv as AcpConversationView).pendingPermissionRequests
        : conv.pendingPermissions
      const token = pendingList !== undefined
        ? pendingList[0]?.requestId
        : (conv.pendingPermission ? 'pending' : undefined)
      if (token !== undefined && token !== '') {
        desired.set(conv.id, `acp-permission:${conv.id}:${token}`)
      }
    }
    for (const [id, entry] of [...publishedApprovals]) {
      if (desired.get(id) !== entry.key) {
        publishedApprovals.delete(id)
        entry.stop()
      }
    }
    for (const [id, key] of desired) {
      if (publishedApprovals.has(id)) continue
      const stop = publishPending({ key, kind: 'approval', sessionId: id as SessionId }, async () => {})
      publishedApprovals.set(id, { key, stop })
    }
  }
  syncApprovals()
  const stopStatusStore = sessionsHost === undefined && publishPending === undefined
    ? undefined
    : store.subscribe(() => {
        syncNativeSessions()
        syncApprovals()
      })

  const stopComposerSlot = slots.inject('conversation.composer', () => {
    syncComposers()
    const unsubscribe = store.subscribe(syncComposers)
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
    clearApprovals()
    if (sessionsHost !== undefined) {
      const { byId } = sessionsHost.list.getSnapshot()
      for (const id of assertedRunning) {
        if (byId[id]?.running === true) sessionsHost.handleSessionStatus(id, false)
      }
      assertedRunning.clear()
      reconciledMissing.clear()
    }
    stopComposerSlot()
    stopHeaderSlot()
    stopWakeSlot()
    clearComposers()
    stopStore()
  }
}
