/**
 * Shared status labels, native `ctx.contextMenus` contributions, and unified
 * session dialogs for interactive ACP sessions and managed processes.
 *
 * Registers ACP actions into DSH's native `contextMenus` service:
 * - `sessionHeader` (`order: 350`): takeover, wake/disconnect, rename, delete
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
  IconTrashOutlineRegular,
  Input,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { AcpConversationSummary, AcpProcessView } from '../lib/session-protocol.js'
import type { ConversationT, SessionT } from './locale.js'
import { ReleaseDialog } from './release-dialog.js'
import { currentConversation, type AcpSessionStore } from './session-store.js'

export function summaryDotState(conv: AcpConversationSummary): 'done' | 'warning' | 'ongoing' | 'error' | 'idle' {
  if (conv.released) return 'done'
  if (conv.pendingPermission || conv.pendingQuestion) return 'warning'
  if (conv.status === 'running' || conv.status === 'starting') return 'ongoing'
  if (conv.status === 'error') return 'error'
  return 'idle'
}

export function runtimeSummaryText(conv: AcpConversationSummary, t: SessionT): string {
  if (conv.released) return t('takeover.complete')
  if (conv.status === 'starting') return conv.hasSession ? t('resuming') : t('creating')
  if (conv.live) return conv.canLoadSession === false ? t('runtimeLiveMemoryOnly') : t('runtimeLive')
  if (conv.hasSession) return conv.canLoadSession === false ? t('runtimeEnded') : t('runtimeSleeping')
  return t('runtimeUnstarted')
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
  readonly kind: 'release' | 'rename' | 'delete'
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
  readonly danger?: boolean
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
  'acp.delete': () => <IconTrashOutlineRegular size={14} />,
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
      readonly profileMissing: boolean
      readonly includeRenameDelete: boolean
      readonly leadingSeparator: boolean
      readonly disconnectProcessId?: string
    },
  ): readonly ContextMenuAction[] => {
    if (conversation.released) return []
    const starting = conversation.status === 'starting'
    const canWake = !process && !conversation.live && !starting && !opts.profileMissing
      && conversation.hasSession && conversation.canLoadSession !== false
    const canDisconnect = !!process || conversation.live || starting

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
        run: () => { void store.restart(false, conversation.id) },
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
    if (opts.includeRenameDelete) {
      actions.push(
        {
          id: 'rename',
          label: t('rename'),
          icon: { key: 'acp.rename' },
          separatorBefore: true,
          run: () => { dialogs.open({ kind: 'rename', sessionId: conversation.id }) },
        },
        {
          id: 'delete',
          label: t('deleteConversation'),
          icon: { key: 'acp.delete' },
          danger: true,
          run: () => { dialogs.open({ kind: 'delete', sessionId: conversation.id }) },
        },
      )
    }
    return actions
  }

  const resolveForSession = (sessionId: string, includeRenameDelete: boolean): readonly ContextMenuAction[] => {
    const snapshot = store.getSnapshot()
    const conversation = snapshot.state?.conversations.find(item => item.id === sessionId)
    if (conversation === undefined || conversation.released) return []
    const profiles = snapshot.state?.profiles ?? []
    return buildActions(
      conversation,
      snapshot.state?.processes.find(item => item.conversationId === sessionId),
      {
        profileMissing: snapshot.state !== undefined && !profiles.some(profile => profile.id === conversation.profileId),
        busy: snapshot.busyIds.includes(sessionId),
        sending: snapshot.sendingIds.includes(sessionId),
        includeRenameDelete,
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
          : snapshot.state?.conversations.find(item => item.id === process.conversationId)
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
        const profiles = snapshot.state?.profiles ?? []
        return buildActions(conversation, process, {
          profileMissing: profiles.length > 0 && !profiles.some(profile => profile.id === conversation.profileId),
          busy: processBusy || snapshot.busyIds.includes(conversation.id),
          sending: snapshot.sendingIds.includes(conversation.id),
          includeRenameDelete: true,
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

function SessionRenameDeleteModal({
  kind,
  sessionId,
  initialTitle,
  store,
  onClose,
  t,
  tConv,
}: {
  readonly kind: 'rename' | 'delete'
  readonly sessionId: string
  readonly initialTitle: string
  readonly store: AcpSessionStore
  readonly onClose: () => void
  readonly t: SessionT
  readonly tConv: ConversationT
}) {
  const deleting = kind === 'delete'
  const [draft, setDraft] = useState(initialTitle)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!deleting) inputRef.current?.select()
  }, [deleting])

  const commit = (): void => {
    const trimmed = draft.trim()
    if (!deleting && trimmed === '') return
    const latest = store.getSnapshot().state?.conversations.find(item => item.id === sessionId)
    onClose()
    if (latest === undefined || latest.released) return
    if (deleting) void store.remove(sessionId)
    else if (trimmed !== latest.title.trim()) void store.rename(trimmed, sessionId)
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={deleting ? t('deleteConversation') : t('rename')}
      closeLabel={tConv('close')}
      tone={deleting ? 'warning' : undefined}
      footer={(
        <div className="acp-modal-footer">
          <Button variant="outline" size="sm" onClick={onClose}>{tConv('cancel')}</Button>
          <Button
            variant={deleting ? 'outline' : 'primary'}
            size="sm"
            className={deleting ? 'acp-danger' : undefined}
            disabled={!deleting && draft.trim() === ''}
            onClick={commit}
          >
            {deleting ? t('deleteConversation') : tConv('save')}
          </Button>
        </div>
      )}
    >
      {deleting ? (
        <div>{t('deleteConfirm')} <bdi>{initialTitle}</bdi></div>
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
              if (event.key === 'Escape') { event.preventDefault(); onClose() }
            }}
          />
        </div>
      )}
    </Modal>
  )
}

function SessionReleaseModal({
  sessionId,
  conversation,
  queuedPrompts,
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
  readonly queuedPrompts: number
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
  const activeRef = useRef(true)

  useEffect(() => {
    activeRef.current = true
    return () => { activeRef.current = false }
  }, [])

  return (
    <ReleaseDialog
      conversation={conversation}
      queuedPrompts={queuedPrompts}
      submitting={submitting}
      requestInFlight={(!submitting && busy) || sending || steering}
      error={releaseError}
      onClose={onClose}
      onConfirm={force => {
        if (submitting) return
        setSubmitting(true)
        setReleaseError(undefined)
        let failureMessage: string | undefined
        void store.release(sessionId, force, { onError: message => { failureMessage = message } }).then(ok => {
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

/** Single shared dialog host for ACP takeover confirmation, rename, and delete. */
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
        queuedPrompts={snapshot.queues[sessionId]?.length ?? 0}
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
    <SessionRenameDeleteModal
      key={`${request.kind}:${sessionId}`}
      kind={request.kind}
      sessionId={sessionId}
      initialTitle={conversation.title}
      store={store}
      onClose={close}
      t={t}
      tConv={tConv}
    />
  )
}
