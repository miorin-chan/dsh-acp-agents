/**
 * Shared status labels, native `ctx.contextMenus` contributions, and unified
 * session dialogs for interactive ACP sessions and managed processes.
 *
 * Registers ACP actions into DSH's native `contextMenus` service:
 * - `sessionHeader` (`order: 350`): takeover, wake/disconnect, rename
 * - `session` (`order: 350`): ACP-only lifecycle actions (takeover, wake/disconnect)
 *   without duplicating native Pin/Rename/Fork/Archive entries
 * - `acpProcess` (`order: 100`): Activity Hub process rows (conversation-bound
 *   or staged/retiring child processes)
 *
 * @module @miorin/dsh-acp-agents/client/session-actions
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  Button,
  IconAgentPresetOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconRefreshOutlineRegular,
  IconSendOutlineRegular,
  Input,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { isComposingEvent } from '@miorin/workbench-ui/keyboard'
import type { AcpConversationSummary, AcpProcessView } from '../lib/session-protocol.js'
import type { ConversationT, SessionT } from './locale.js'
import { ReleaseDialog } from './release-dialog.js'
import { canWakeConversation, currentConversation, type AcpSessionStore } from './session-store.js'

export function runtimeSummaryText(conv: AcpConversationSummary, t: SessionT): string {
  if (conv.released) return t('takeover.complete')
  if (conv.handoffPending) return t('handoffStorageHint')
  if (conv.status === 'starting') return conv.hasSession ? t('resuming') : t('creating')
  if (conv.live) return conv.canLoadSession === false ? t('runtimeLiveMemoryOnly') : t('runtimeLive')
  if (!conv.hasSession) return t('runtimeMissingSession')
  if (conv.canLoadSession === false) return t('runtimeEnded')
  return conv.status === 'error' ? t('runtimeResumeFailed') : t('runtimeSleeping')
}

export function processStatusText(process: AcpProcessView, t: SessionT): string {
  switch (process.status) {
    case 'starting': return t('creating')
    case 'running': return t('working')
    case 'idle': return t('processIdle')
    case 'stopping': return t('processStopping')
  }
}

export interface SessionDialogRequest {
  readonly kind: 'release' | 'rename'
  readonly sessionId: string
}

export interface SessionDialogController extends ObservableSnapshot<SessionDialogRequest | null> {
  open(request: SessionDialogRequest): void
  close(): void
}

/** Lightweight reactive dialog coordinator shared by native menus and composer notices. */
export function createSessionDialogController(): SessionDialogController {
  let current: SessionDialogRequest | null = null
  const listeners = new Set<() => void>()
  const emit = (): void => {
    for (const listener of [...listeners]) listener()
  }
  return {
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    open(request) {
      current = request
      emit()
    },
    close() {
      if (current === null) return
      current = null
      emit()
    },
  }
}

interface ContextMenuAction {
  readonly id: string
  readonly label: string
  readonly icon?: { readonly key: string }
  readonly disabled?: boolean
  readonly separatorBefore?: boolean
  readonly run?: () => void | Promise<void>
}

interface ContextMenusService {
  register<T = Record<string, unknown>>(contribution: {
    readonly id: string
    readonly target: string
    readonly order: number
    observe?(target: T): readonly ObservableSnapshot<unknown>[]
    resolve(target: T, signal: AbortSignal): readonly ContextMenuAction[]
  }): () => void
  open?(
    target: { readonly kind: string; readonly value: Record<string, unknown> },
    point: { readonly x: number; readonly y: number },
  ): void
}

export function readContextMenus(candidate: unknown): ContextMenusService | undefined {
  return typeof candidate === 'object'
    && candidate !== null
    && typeof (candidate as Partial<ContextMenusService>).register === 'function'
    ? candidate as ContextMenusService
    : undefined
}

const MENU_ICONS = {
  'acp.release': () => <IconSendOutlineRegular size={14} />,
  'acp.wake': () => <IconRefreshOutlineRegular size={14} />,
  'acp.disconnect': () => <IconCloseOutlineRegular size={14} />,
  'acp.rename': () => <IconEditOutlineRegular size={14} />,
  'acp.open': () => <IconAgentPresetOutlineRegular size={14} />,
} as const

/**
 * Register ACP icons into `contextMenu.icon` and ACP session/process menu
 * contributions into DSH's native `contextMenus` service.
 */
export function registerSessionContextMenus({
  slots,
  contextMenus,
  store,
  dialogs,
  localeSource,
  openConversation,
  t,
}: {
  readonly slots: unknown
  readonly contextMenus: ContextMenusService
  readonly store: AcpSessionStore
  readonly dialogs: SessionDialogController
  readonly localeSource?: ObservableSnapshot<unknown>
  readonly openConversation: (id: string) => void
  readonly t: SessionT
}): () => void {
  const disposers: (() => void)[] = []
  const iconSlots = slots as {
    inject?(slot: string, callback: () => () => void): () => void
    register?(options: { readonly name: string; readonly key: string }, component: () => unknown): () => void
  } | undefined
  if (typeof iconSlots?.inject === 'function' && typeof iconSlots.register === 'function') {
    disposers.push(iconSlots.inject('contextMenu.icon', () => {
      const stops = Object.entries(MENU_ICONS).map(([key, Icon]) =>
        iconSlots.register!({ name: 'contextMenu.icon', key }, Icon),
      )
      return () => { for (const stop of stops) stop() }
    }))
  }

  const sources: readonly ObservableSnapshot<unknown>[] = localeSource !== undefined ? [store, localeSource] : [store]

  const buildActions = (
    conversation: AcpConversationSummary,
    process: AcpProcessView | undefined,
    opts: {
      readonly busy: boolean
      readonly sending: boolean
      readonly includeRename: boolean
      readonly leadingSeparator: boolean
      readonly disconnectProcessId?: string
    },
  ): readonly ContextMenuAction[] => {
    if (conversation.released) return []
    const canDisconnect = !conversation.handoffPending && (!!process || conversation.live || conversation.status === 'starting')
    const canWake = !canDisconnect && canWakeConversation(store.getSnapshot(), conversation)

    const actions: ContextMenuAction[] = []
    let needsSep = opts.leadingSeparator
    const push = (action: ContextMenuAction): void => {
      actions.push(needsSep ? { ...action, separatorBefore: true } : action)
      needsSep = false
    }

    if (opts.disconnectProcessId !== undefined && conversation.pendingPermission) {
      push({
        id: 'open',
        label: t('openConversation'),
        icon: { key: 'acp.open' },
        run: () => { openConversation(conversation.id) },
      })
    }
    push({
      id: 'release',
      label: t('takeover.reviewAction'),
      icon: { key: 'acp.release' },
      disabled: opts.busy || opts.sending,
      run: () => { dialogs.open({ kind: 'release', sessionId: conversation.id }) },
    })
    if (canWake) {
      push({
        id: 'wake',
        label: t('wakeProcess'),
        icon: { key: 'acp.wake' },
        disabled: opts.busy || opts.sending,
        run: () => { void store.restart(conversation.id) },
      })
    }
    if (canDisconnect) {
      push({
        id: 'disconnect',
        label: t('disconnectProcess'),
        icon: { key: 'acp.disconnect' },
        disabled: opts.busy || process?.status === 'stopping',
        run: () => {
          if (opts.disconnectProcessId !== undefined) void store.stopProcess(opts.disconnectProcessId)
          else void store.disconnect(conversation.id)
        },
      })
    }
    if (opts.includeRename) {
      actions.push({
        id: 'rename',
        label: t('rename'),
        icon: { key: 'acp.rename' },
        separatorBefore: true,
        run: () => { dialogs.open({ kind: 'rename', sessionId: conversation.id }) },
      })
    }
    return actions
  }

  const resolveForSession = (sessionId: string, includeRename: boolean): readonly ContextMenuAction[] => {
    const snapshot = store.getSnapshot()
    const conversation = currentConversation(snapshot, sessionId)
    if (conversation === undefined || conversation.released) return []
    return buildActions(
      conversation,
      snapshot.state?.processes.find(item => item.conversationId === sessionId),
      {
        busy: snapshot.busyIds.includes(sessionId),
        sending: snapshot.sendingIds.includes(sessionId),
        includeRename,
        leadingSeparator: true,
      },
    )
  }

  disposers.push(
    contextMenus.register<{ readonly sessionId: string }>({
      id: 'acp.sessionHeader',
      target: 'sessionHeader',
      order: 350,
      observe: () => sources,
      resolve: ({ sessionId }) => resolveForSession(sessionId, true),
    }),
    contextMenus.register<{ readonly sessionId: string }>({
      id: 'acp.session',
      target: 'session',
      order: 350,
      observe: () => sources,
      resolve: ({ sessionId }) => resolveForSession(sessionId, false),
    }),
    contextMenus.register<{ readonly processId: string }>({
      id: 'acp.process',
      target: 'acpProcess',
      order: 100,
      observe: () => sources,
      resolve: ({ processId }) => {
        const snapshot = store.getSnapshot()
        const process = snapshot.state?.processes.find(item => item.id === processId)
        if (process === undefined) return []
        const conversation = process.conversationId === undefined
          ? undefined
          : currentConversation(snapshot, process.conversationId)
        const processBusy = snapshot.busyIds.includes(processId)
        if (conversation === undefined) {
          return [{
            id: 'disconnect',
            label: t('disconnectProcess'),
            icon: { key: 'acp.disconnect' },
            disabled: processBusy || process.status === 'stopping',
            run: () => { void store.stopProcess(processId) },
          }]
        }
        return buildActions(conversation, process, {
          busy: processBusy || snapshot.busyIds.includes(conversation.id),
          sending: snapshot.sendingIds.includes(conversation.id),
          includeRename: true,
          leadingSeparator: false,
          disconnectProcessId: processId,
        })
      },
    }),
  )

  return () => {
    for (const stop of disposers.splice(0).reverse()) stop()
  }
}

function SessionRenameModal({
  sessionId,
  initialTitle,
  store,
  onClose,
  t,
  tConv,
}: {
  readonly sessionId: string
  readonly initialTitle: string
  readonly store: AcpSessionStore
  readonly onClose: () => void
  readonly t: SessionT
  readonly tConv: ConversationT
}) {
  const [draft, setDraft] = useState(initialTitle)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const inputRef = useRef<HTMLInputElement>(null)
  const activeRef = useRef(true)

  useEffect(() => {
    activeRef.current = true
    inputRef.current?.select()
    return () => { activeRef.current = false }
  }, [])

  const close = (): void => {
    if (!submitting) onClose()
  }

  const commit = async (): Promise<void> => {
    if (submitting) return
    const trimmed = draft.trim()
    if (trimmed === '') return
    const latest = currentConversation(store.getSnapshot(), sessionId)
    if (latest === undefined || latest.released || trimmed === latest.title.trim()) {
      onClose()
      return
    }
    setSubmitting(true)
    setError(undefined)
    const beforeErrorSeq = store.getSnapshot().errorSeq
    let ok = false
    try {
      ok = await store.rename(trimmed, sessionId)
    } catch (err) {
      if (!activeRef.current) return
      setSubmitting(false)
      setError(err instanceof Error ? err.message : String(err))
      return
    }
    if (!activeRef.current) return
    if (ok) {
      onClose()
      return
    }
    const snap = store.getSnapshot()
    const failure = snap.errorSeq !== beforeErrorSeq && snap.error ? snap.error : 'Rename failed'
    setSubmitting(false)
    setError(failure)
  }

  return (
    <Modal
      open
      onClose={close}
      title={t('rename')}
      closeLabel={tConv('close')}
      footer={(
        <div className="acp-modal-footer">
          <Button variant="outline" size="sm" disabled={submitting} onClick={close}>{tConv('cancel')}</Button>
          <Button variant="primary" size="sm" disabled={submitting || draft.trim() === ''} onClick={() => { void commit() }}>
            {submitting ? t('working') : tConv('save')}
          </Button>
        </div>
      )}
    >
      <div className="acp-rename-form">
        <Input
          ref={inputRef}
          data-modal-autofocus=""
          value={draft}
          maxLength={200}
          disabled={submitting}
          aria-label={t('rename')}
          aria-invalid={error !== undefined || undefined}
          onChange={event => {
            setDraft(event.target.value)
            if (error !== undefined) setError(undefined)
          }}
          onKeyDown={event => {
            if (isComposingEvent(event)) return
            if (event.key === 'Enter') { event.preventDefault(); void commit() }
            if (event.key === 'Escape') { event.preventDefault(); close() }
          }}
        />
        {error !== undefined && error !== '' ? (
          <div className="acp-release-error" role="alert">{error}</div>
        ) : null}
      </div>
    </Modal>
  )
}

function SessionReleaseModal({
  sessionId,
  conversation,
  showTitle,
  busy,
  sending,
  steering,
  store,
  dialogs,
  onClose,
  t,
  tConv,
}: {
  readonly sessionId: string
  readonly conversation: AcpConversationSummary
  readonly showTitle: boolean
  readonly busy: boolean
  readonly sending: boolean
  readonly steering: boolean
  readonly store: AcpSessionStore
  readonly dialogs: SessionDialogController
  readonly onClose: () => void
  readonly t: SessionT
  readonly tConv: ConversationT
}) {
  const [submitting, setSubmitting] = useState(false)
  const [releaseError, setReleaseError] = useState<string | undefined>(undefined)
  const reviewedQueue = useRef(conversation.queue?.revision)
  const activeRef = useRef(true)

  useEffect(() => {
    activeRef.current = true
    return () => { activeRef.current = false }
  }, [])

  return (
    <ReleaseDialog
      conversation={conversation}
      showTitle={showTitle}
      submitting={submitting}
      requestInFlight={(!submitting && busy) || sending || steering}
      error={releaseError}
      onClose={onClose}
      onConfirm={(confirmedDeleteId, force) => {
        if (submitting) return
        // Another window can replace a queued message without changing the visible blocker list.
        const confirmedQueue = conversation.queue?.revision
        if (force && confirmedQueue && reviewedQueue.current !== confirmedQueue) {
          reviewedQueue.current = confirmedQueue
          setReleaseError(t('queueChanged'))
          return
        }
        setSubmitting(true)
        setReleaseError(undefined)
        let failureMessage: string | undefined
        void store.release(sessionId, confirmedDeleteId, force, {
          confirmedQueue,
          onError: message => { failureMessage = message },
        }).then(ok => {
          const live = dialogs.getSnapshot()
          if (!activeRef.current || live?.kind !== 'release' || live.sessionId !== sessionId) return
          if (ok) {
            dialogs.close()
            return
          }
          setSubmitting(false)
          if (failureMessage !== undefined && failureMessage !== '') setReleaseError(failureMessage)
        })
      }}
      t={t}
      tConv={tConv}
    />
  )
}

/** Shared dialog host for ACP takeover confirmation and rename. */
export function AcpSessionDialogs({
  store,
  dialogs,
  t,
  tConv,
}: {
  readonly store: AcpSessionStore
  readonly dialogs: SessionDialogController
  readonly t: SessionT
  readonly tConv: ConversationT
}) {
  const request = useSyncExternalStore(dialogs.subscribe, dialogs.getSnapshot)
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const conversation = request === null
    ? undefined
    : currentConversation(snapshot, request.sessionId)
  const unavailable = request !== null && (conversation === undefined || Boolean(conversation.released))

  useEffect(() => {
    if (unavailable) dialogs.close()
  }, [unavailable, dialogs])

  if (request === null || conversation === undefined || conversation.released) return null

  const { sessionId } = request
  const close = (): void => {
    dialogs.close()
  }

  if (request.kind === 'release') {
    return (
      <SessionReleaseModal
        key={`release:${sessionId}`}
        sessionId={sessionId}
        conversation={conversation}
        showTitle={snapshot.activeId !== sessionId}
        busy={snapshot.busyIds.includes(sessionId)}
        sending={snapshot.sendingIds.includes(sessionId)}
        steering={snapshot.steeringIds.includes(sessionId)}
        store={store}
        dialogs={dialogs}
        onClose={close}
        t={t}
        tConv={tConv}
      />
    )
  }

  return (
    <SessionRenameModal
      key={sessionId}
      sessionId={sessionId}
      initialTitle={conversation.title}
      store={store}
      onClose={close}
      t={t}
      tConv={tConv}
    />
  )
}
