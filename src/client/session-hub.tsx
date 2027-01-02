import { useSyncExternalStore } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  isActivityHubV1,
  type ActivityItem,
  type ActivityOverlayContext,
  type ActivitySource,
} from '@miorin/dsh-activity-bus'
import type { AcpConversationSummary, AcpProcessView } from '../lib/session-protocol.js'
import { useLazyChunk, type LazyChunkLoader } from './lazy-chunk.js'
import { bindQuestionLocale, type ConversationT, type QuestionT, type SessionT } from './locale.js'
import { processStatusText } from './session-actions.js'
import type { AcpSessionStore } from './session-store.js'

type InteractionsChunk = typeof import('./interactions-chunk.js')

interface Owner {
  process: AcpProcessView
  conversation?: AcpConversationSummary
  pendingPermissions?: AcpConversationSummary['pendingPermissions']
  pendingQuestions?: AcpConversationSummary['pendingQuestions']
  frontmost?: 'permission' | 'question'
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
  interactionsLoader: LazyChunkLoader<InteractionsChunk>,
  tQuestion: QuestionT = bindQuestionLocale(undefined),
) {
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
      const frontmost: Owner['frontmost'] = firstPerm !== undefined && (firstQuestion === undefined || firstPerm.at <= firstQuestion.at)
        ? 'permission'
        : firstQuestion !== undefined
          ? 'question'
          : undefined
      const attention = frontmost !== undefined
      const title = conversationId === undefined ? t('processPreload')
        : conversation ? conversation.title.trim() || t('newConversation') : profileLabel
      const meta = frontmost === 'permission' && pendingPermissions !== undefined
        ? t('processPending', { count: pendingPermissions.length })
        : frontmost === 'question' && pendingQuestions !== undefined
          ? t('processPendingQuestions', { count: pendingQuestions.length })
          : cancelling ? t('cancelling') : processStatusText(process, t)
      const frontTitle = frontmost === 'permission' ? firstPerm?.title : firstQuestion?.title
      const frontAt = frontmost === 'permission' ? firstPerm?.at : firstQuestion?.at
      owners.set(id, { process, conversation, pendingPermissions, pendingQuestions, frontmost })
      rows.push({
        id,
        title,
        meta,
        kindLabel: frontmost === 'permission'
          ? t('permissionTag')
          : frontmost === 'question'
            ? t('questionTag')
            : t('navLabel'),
        subtitle: conversationId !== undefined && !conversation ? process.cwd : profileLabel,
        tooltip: [title, `${profileLabel} · ${process.cwd}`, meta, frontTitle].filter(Boolean).join('\n'),
        timestamp: frontAt ?? process.startedAt,
        urgency: attention ? 'attention' : stopping || cancelling ? 'warning' : status === 'idle' ? 'info' : 'active',
        tone: frontmost === 'question'
          ? 'brand'
          : !attention && !cancelling && status === 'idle' && conversation?.status === 'error'
            ? 'error'
            : undefined,
        current: conversationId !== undefined ? conversationId === active.conversationId
          : active.view === 'hero' && catalog?.staged?.id === id && active.profileId === process.profileId && active.cwd === process.cwd,
        interactive: !!conversation || (conversationId === undefined && !stopping),
        ariaHasPopup: attention ? 'dialog' : undefined,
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
        const { process, conversation, pendingPermissions, pendingQuestions, frontmost } = owner
        if (!conversation) {
          if (process.conversationId !== undefined || process.status === 'stopping' || (catalog?.staged && catalog.staged.id !== id)) return
          context.closePopover()
          store.focusStagedHero(process.profileId, process.cwd)
          openHeroForStaged(process.profileId, process.cwd)
          return
        }
        if (frontmost === 'permission') {
          const requestId = pendingPermissions?.[0]?.requestId
          if (!requestId) return navigate(conversation.id, context)
          if (!store.isPending(conversation.id, requestId)) return
          selected = { kind: 'permission', processId: id, conversation, requestId, anchor: context.rowElement, trigger: context.event }
          publish()
          return
        }
        if (frontmost === 'question') {
          const requestId = pendingQuestions?.[0]?.requestId
          if (!requestId) return navigate(conversation.id, context)
          if (!store.isQuestionPending(conversation.id, requestId)) return
          selected = { kind: 'question', processId: id, conversation, requestId, anchor: context.rowElement, trigger: context.event }
          publish()
          return
        }
        return navigate(conversation.id, context)
      },
      renderOverlay(overlay) {
        const current = useSyncExternalStore(subscribe, () => selected)
        const interactions = useLazyChunk(interactionsLoader, current !== undefined)
        if (!current) return null
        if (interactions.mod === undefined) {
          if (interactions.error === undefined) return null
          return (
            <div className="acp-lazy-error" role="alert" data-acp-interactions-error="">
              <span>{interactions.error}</span>
              <Button variant="outline" size="sm" onClick={interactions.retry}>{t('permissionRetry')}</Button>
            </div>
          )
        }
        if (current.kind === 'question') {
          return (
            <interactions.mod.QuestionReview
              key={current.requestId}
              {...current}
              store={store}
              t={t}
              tConv={tConv}
              tQuestion={tQuestion}
              onReview={requestId => {
                const owner = owners.get(current.processId)
                if (selected !== current || owner?.conversation?.id !== current.conversation.id
                  || !owner.pendingQuestions?.some(item => item.requestId === requestId)) return
                selected = { ...current, requestId }
                publish()
              }}
              onClose={() => { if (selected === current) { selected = undefined; publish() } }}
              openSource={() => navigate(current.conversation.id, overlay)}
              focusHeading={overlay.focusHeading}
            />
          )
        }
        return <interactions.mod.PermissionReview key={current.requestId} {...current} store={store} t={t} tConv={tConv}
          onReview={requestId => {
            const owner = owners.get(current.processId)
            if (selected !== current || owner?.conversation?.id !== current.conversation.id
              || !owner.pendingPermissions?.some(item => item.requestId === requestId)) return
            selected = { ...current, requestId }
            publish()
          }}
          onClose={() => { if (selected === current) { selected = undefined; publish() } }}
          openSource={() => navigate(current.conversation.id, overlay)} focusHeading={overlay.focusHeading} />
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
