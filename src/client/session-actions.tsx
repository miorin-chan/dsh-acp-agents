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

import {
  IconAgentPresetOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconRefreshOutlineRegular,
  IconSendOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { releaseBlockers, type AcpReleaseBlocker } from '@miorin/acp-client/core'
import type { AcpConversationSummary, AcpProcessView } from '../lib/session-protocol.js'
import type { SessionT } from './locale.js'
import { canWakeConversation, currentConversation, type AcpSessionStore } from './session-store.js'

/** Blocker list derived from the same policy the Host release guard enforces. */
export function releaseBlockersForConversation(
  conversation: AcpConversationSummary,
  options: { readonly requestInFlight?: boolean } = {},
): AcpReleaseBlocker[] {
  return releaseBlockers({
    status: conversation.status,
    cancelling: conversation.cancelling,
    pendingPermissions: conversation.pendingPermissions?.length ?? (conversation.pendingPermission ? 1 : 0),
    pendingQuestions: conversation.pendingQuestions?.length ?? (conversation.pendingQuestion ? 1 : 0),
    queuedPrompts: conversation.queue?.count ?? 0,
    requestInFlight: options.requestInFlight ?? false,
  })
}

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
