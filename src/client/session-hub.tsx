import { useSyncExternalStore } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  isActivityHubV1,
  type ActivityItem,
  type ActivityOverlayContext,
  type ActivitySource,
} from '@miorin/dsh-activity-bus'
import type { AcpConversationSummary, AcpProcessView } from '../lib/session-protocol.js'
import { LazyPanel, type LazyPart } from '@miorin/dsh-client-micro-ui/lazy-panel'
import { bindQuestionLocale, type ConversationT, type QuestionT, type SessionT } from './locale.js'
import { processStatusText } from './session-actions.js'
import type { AcpSessionStore } from './session-store.js'

type InteractionsChunk = typeof import('./interactions-chunk.js')

type AttentionOwner =
  | { readonly kind: 'none' }
  | { readonly kind: 'permission'; readonly pending: NonNullable<AcpConversationSummary['pendingPermissions']> }
  | { readonly kind: 'question'; readonly pending: NonNullable<AcpConversationSummary['pendingQuestions']> }

type Owner =
  | { readonly kind: 'process'; readonly process: AcpProcessView }
  | {
      readonly kind: 'conversation'
      readonly process: AcpProcessView
      readonly conversation: AcpConversationSummary
      readonly attention: AttentionOwner
    }

interface Review {
  kind: 'permission' | 'question'
  processId: string
  conversation: AcpConversationSummary
  requestId: string
  anchor: HTMLButtonElement
  trigger: MouseEvent
}

export function attachActivityHub(
  candidate: unknown,
  store: AcpSessionStore,
  t: SessionT,
  tConv: ConversationT,
  openHeroForStaged: (profileId: string, cwd: string) => void,
  openConversation: (id: string) => void,
  onLocale: (listener: () => void) => (() => void) | undefined,
  openProcessMenu: (processId: string, point: { readonly x: number; readonly y: number }) => void,
  interactionsPart: LazyPart<InteractionsChunk>,
  tQuestion: QuestionT = bindQuestionLocale(undefined),
) {
  const tLazy = (key: 'loading' | 'load.failed' | 'retry'): string => t(key as Parameters<SessionT>[0])
  if (!isActivityHubV1(candidate)) return () => {}
  const hub = candidate

  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  let disposed = false
  let rows: ActivityItem[] = []
  let selected: Review | undefined
  let catalog = store.getSnapshot().state
  const owners = new Map<string, Owner>()
  function publish() {
    if (disposed) return
    catalog = store.getSnapshot().state
    rows = []
    owners.clear()
    const active = store.activeSessionService.getSnapshot()
    const processes = catalog?.processes ?? []
    const conversations = new Map(processes.length ? catalog?.conversations.map(c => [c.id, c]) : [])
    // A staged child keeps its key when promoted. A retiring child can outlive its conversation.
    for (const process of processes) {
      const { id, conversationId, status, profileLabel } = process
      const conversation = conversationId === undefined ? undefined : conversations.get(conversationId)
      const stopping = status === 'stopping'
      const cancelling = !stopping && conversation?.cancelling
      const pendingPermissions = stopping || cancelling || conversation?.released ? undefined : conversation?.pendingPermissions
      const pendingQuestions = stopping || cancelling || conversation?.released ? undefined : conversation?.pendingQuestions
      const firstPerm = pendingPermissions?.[0]
      const firstQuestion = pendingQuestions?.[0]
      const attention: AttentionOwner = firstPerm !== undefined && (firstQuestion === undefined || firstPerm.at <= firstQuestion.at)
        ? { kind: 'permission', pending: pendingPermissions! }
        : firstQuestion !== undefined
          ? { kind: 'question', pending: pendingQuestions! }
          : { kind: 'none' }
      const hasAttention = attention.kind !== 'none'
      const title = conversationId === undefined ? t('processPreload')
        : conversation ? conversation.title.trim() || t('newConversation') : profileLabel
      const isPerm = attention.kind === 'permission'
      const isQ = attention.kind === 'question'
      const front = isPerm ? firstPerm : isQ ? firstQuestion : undefined
      const meta = isPerm
        ? t('processPending', { count: attention.pending.length })
        : isQ
          ? t('processPendingQuestions', { count: attention.pending.length })
          : cancelling ? t('cancelling') : processStatusText(process, t)
      owners.set(
        id,
        conversation !== undefined
          ? { kind: 'conversation', process, conversation, attention }
          : { kind: 'process', process },
      )
      rows.push({
        id,
        title,
        meta,
        kindLabel: t(isPerm ? 'permissionTag' : isQ ? 'questionTag' : 'navLabel'),
        subtitle: conversationId !== undefined && !conversation ? process.cwd : profileLabel,
        tooltip: [title, `${profileLabel} · ${process.cwd}`, meta, front?.title].filter(Boolean).join('\n'),
        timestamp: front?.at ?? process.startedAt,
        urgency: hasAttention ? 'attention' : stopping || cancelling ? 'warning' : status === 'idle' ? 'info' : 'active',
        tone: isQ
          ? 'brand'
          : !hasAttention && !cancelling && status === 'idle' && conversation?.status === 'error'
            ? 'error'
            : undefined,
        current: conversationId !== undefined ? conversationId === active.conversationId
          : active.view === 'hero' && catalog?.staged?.id === id && active.profileId === process.profileId && active.cwd === process.cwd,
        interactive: !!conversation || (conversationId === undefined && !stopping),
        ariaHasPopup: hasAttention ? 'dialog' : undefined,
        active: selected?.processId === id,
      })
    }
    for (const listener of listeners) listener()
  }
  function navigate(id: string, overlay: Pick<ActivityOverlayContext, 'closePopover'>) {
    if (disposed || !store.getSnapshot().state?.conversations.some(item => item.id === id)) return
    overlay.closePopover()
    openConversation(id)
  }
  const stop = store.start(false)
  const unsubscribe = store.subscribe(() => {
    if (catalog !== store.getSnapshot().state) publish()
  })
  const unwatchActive = store.activeSessionService.subscribe(publish)
  const unbind = onLocale(publish)
  let unregister: (() => void) | undefined
  function dispose() {
    if (disposed) return
    disposed = true
    selected = undefined
    owners.clear()
    rows = []
    unwatchActive()
    unsubscribe()
    unbind?.()
    stop()
    listeners.clear()
    if (typeof unregister === 'function') {
      store.setActivityHub(false)
      unregister()
    }
  }
  try {
    publish()
    const source: ActivitySource = {
      id: 'acp-sessions',
      items: { subscribe, getSnapshot: () => rows },
      keepMounted: { subscribe, getSnapshot: () => !!selected },
      onContextMenu(id, { rowElement, event, closePopover }) {
        const owner = owners.get(id)
        if (disposed || selected || !owner) return
        const rect = !event.clientX && !event.clientY ? rowElement.getBoundingClientRect() : undefined
        const x = rect?.left ?? event.clientX
        const y = rect?.bottom ?? event.clientY
        rowElement.focus({ preventScroll: true })
        closePopover()
        openProcessMenu(id, { x, y })
      },
      onActivate(id, context) {
        const owner = owners.get(id)
        if (disposed || selected || !owner) return
        if (owner.kind === 'process') {
          const { process } = owner
          if (process.conversationId !== undefined || process.status === 'stopping' || (catalog?.staged && catalog.staged.id !== id)) return
          context.closePopover()
          store.focusStagedHero(process.profileId, process.cwd)
          openHeroForStaged(process.profileId, process.cwd)
          return
        }
        const { conversation, attention } = owner
        if (attention.kind === 'none') return navigate(conversation.id, context)
        const requestId = attention.pending[0]?.requestId
        if (!requestId) return navigate(conversation.id, context)
        const isPending = attention.kind === 'permission'
          ? store.isPending(conversation.id, requestId)
          : store.isQuestionPending(conversation.id, requestId)
        if (!isPending) return
        selected = { kind: attention.kind, processId: id, conversation, requestId, anchor: context.rowElement, trigger: context.event }
        publish()
      },
      renderOverlay(overlay) {
        const current = useSyncExternalStore(subscribe, () => selected)
        if (!current) return null
        const shared = {
          ...current,
          store,
          t,
          tConv,
          onReview: (requestId: string) => {
            const owner = owners.get(current.processId)
            if (selected !== current || owner?.kind !== 'conversation'
              || owner.conversation.id !== current.conversation.id
              || owner.attention.kind !== current.kind
              || !owner.attention.pending.some(item => item.requestId === requestId)) return
            selected = { ...current, requestId }
            publish()
          },
          onClose: () => { if (selected === current) { selected = undefined; publish() } },
          openSource: () => navigate(current.conversation.id, overlay),
          focusHeading: overlay.focusHeading,
        }
        return (
          <LazyPanel part={interactionsPart} t={tLazy} Button={Button}>
            {mod => current.kind === 'question'
              ? <mod.QuestionReview key={current.requestId} {...shared} tQuestion={tQuestion} />
              : <mod.PermissionReview key={current.requestId} {...shared} />}
          </LazyPanel>
        )
      },
    }
    unregister = hub.registerSource(source)
    if (typeof unregister !== 'function') throw new Error('Invalid activity hub subscription')
    store.setActivityHub(true)
    return dispose
  } catch {
    dispose()
    return () => {}
  }
}
