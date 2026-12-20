import { useSyncExternalStore, type ReactNode } from 'react'
import type { AcpConversationSummary, AcpProcessView } from '../lib/session-protocol.js'
import type { ConversationT, SessionT } from './locale.js'
import { PermissionReview } from './permission-review.js'
import { SessionMenu, type ProcessMenuTarget } from './session-menu.js'
import { processStatusText } from './session-actions.js'
import type { AcpSessionStore } from './session-store.js'

interface Row {
  id: string
  title: string
  kindLabel: string
  subtitle: string
  meta: string
  tooltip: string
  timestamp: number
  urgency: 'attention' | 'active' | 'warning' | 'info'
  current?: boolean
  tone?: 'error'
  interactive: boolean
  ariaHasPopup?: 'dialog'
  active?: boolean
}

interface Overlay {
  closePopover(): void
  focusHeading(): void
}

interface Trigger extends Overlay {
  rowElement: HTMLButtonElement
  event: MouseEvent
}

interface Owner {
  process: AcpProcessView
  conversation?: AcpConversationSummary
  pending?: AcpConversationSummary['pendingPermissions']
}

interface Review {
  processId: string
  conversation: AcpConversationSummary
  requestId: string
  anchor: HTMLButtonElement
  trigger: MouseEvent
}

/** The optional v1 contract is structural, so standalone installations have no dependency on the hub. */
interface ActivityHub {
  version: 1
  registerSource(source: {
    id: string
    items: { getSnapshot(): readonly Row[]; subscribe(listener: () => void): () => void }
    keepMounted: { getSnapshot(): boolean; subscribe(listener: () => void): () => void }
    onActivate(id: string, context: Trigger): void
    onContextMenu(id: string, context: Trigger): void
    renderOverlay(context: Overlay): ReactNode
  }): () => void
}

export function attachActivityHub(candidate: unknown, store: AcpSessionStore, t: SessionT, tConv: ConversationT,
  openPanel: () => void, openConversation: (id: string) => void,
  onLocale: (listener: () => void) => (() => void) | undefined,
  dismissMenus: () => void) {
  const hub = candidate as Partial<ActivityHub> | undefined
  if (hub?.version !== 1 || typeof hub.registerSource !== 'function') return () => {}

  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  let disposed = false
  let menu: ProcessMenuTarget | undefined
  let rows: Row[] = []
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
      const pending = stopping || cancelling || conversation?.released ? undefined : conversation?.pendingPermissions
      const first = pending?.[0]
      const attention = !!first
      const title = conversationId === undefined ? t('processPreload')
        : conversation ? conversation.title.trim() || t('newConversation') : profileLabel
      const meta = first ? t('processPending', { count: pending.length })
        : cancelling ? t('cancelling') : processStatusText(process, t)
      owners.set(id, { process, conversation, pending })
      rows.push({
        id, title, meta, kindLabel: attention ? t('permissionTag') : t('navLabel'),
        subtitle: conversationId !== undefined && !conversation ? process.cwd : profileLabel,
        tooltip: [title, `${profileLabel} · ${process.cwd}`, meta, first?.title].filter(Boolean).join('\n'),
        timestamp: first?.at ?? process.startedAt,
        urgency: attention ? 'attention' : stopping || cancelling ? 'warning' : status === 'idle' ? 'info' : 'active',
        tone: !attention && !cancelling && status === 'idle' && conversation?.status === 'error' ? 'error' : undefined,
        current: conversationId !== undefined ? conversationId === active.conversationId
          : active.view === 'hero' && catalog?.staged?.id === id && active.profileId === process.profileId && active.cwd === process.cwd,
        interactive: !!conversation || (conversationId === undefined && !stopping),
        ariaHasPopup: first ? 'dialog' : undefined, active: selected?.processId === id,
      })
    }
    if (menu) {
      const owner = owners.get(menu.processId)
      if (!owner || owner.conversation?.id !== menu.conversationId) menu = undefined
    }
    for (const listener of listeners) listener()
  }
  function navigate(id: string, overlay: Pick<Overlay, 'closePopover'>) {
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
    menu = undefined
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
    unregister = hub.registerSource({
      id: 'acp-sessions',
      items: { subscribe, getSnapshot: () => rows },
      keepMounted: { subscribe, getSnapshot: () => !!selected || !!menu },
      onContextMenu(id, { rowElement, event, closePopover, focusHeading }) {
        const owner = owners.get(id)
        if (disposed || selected || !owner) return
        const rect = !event.clientX && !event.clientY ? rowElement.getBoundingClientRect() : undefined
        const x = rect?.left ?? event.clientX
        const y = rect?.bottom ?? event.clientY
        dismissMenus()
        rowElement.focus({ preventScroll: true })
        closePopover()
        const target: ProcessMenuTarget = { processId: id, conversationId: owner.conversation?.id, anchor: rowElement, x, y,
          focusHeading, isCurrent: () => menu === target }
        menu = menu?.processId === id && menu.anchor === rowElement && Math.hypot(menu.x - x, menu.y - y) <= 4 ? undefined : target
        publish()
      },
      onActivate(id, context) {
        const owner = owners.get(id)
        if (disposed || selected || !owner) return
        if (menu) { menu = undefined; publish() }
        const { process, conversation, pending } = owner
        if (!conversation) {
          if (process.conversationId !== undefined || process.status === 'stopping' || (catalog?.staged && catalog.staged.id !== id)) return
          context.closePopover()
          const { heroCwd, heroWorkspaceId } = store.getSnapshot()
          void store.openHeroWith(process.profileId, process.cwd, heroCwd === process.cwd ? heroWorkspaceId : undefined)
          openPanel()
          return
        }
        const requestId = pending?.[0]?.requestId
        if (!requestId) return navigate(conversation.id, context)
        if (!store.isPending(conversation.id, requestId)) return
        selected = { processId: id, conversation, requestId, anchor: context.rowElement, trigger: context.event }
        publish()
      },
      renderOverlay(overlay) {
        const current = useSyncExternalStore(subscribe, () => selected)
        const target = useSyncExternalStore(subscribe, () => menu)
        if (target) return <SessionMenu key={target.processId} store={store} t={t} tConv={tConv}
          target={target} openPanel={openPanel} openConversation={openConversation}
          close={() => { if (menu === target) { menu = undefined; publish() } }} />
        if (!current) return null
        return <PermissionReview key={current.requestId} {...current} store={store} t={t} tConv={tConv}
          onReview={requestId => {
            const owner = owners.get(current.processId)
            if (selected !== current || owner?.conversation?.id !== current.conversation.id
              || !owner.pending?.some(item => item.requestId === requestId)) return
            selected = { ...current, requestId }
            publish()
          }}
          onClose={() => { if (selected === current) { selected = undefined; publish() } }}
          openSource={() => navigate(current.conversation.id, overlay)} focusHeading={overlay.focusHeading} />
      },
    })
    if (typeof unregister !== 'function') throw new Error('Invalid activity hub subscription')
    store.setActivityHub(true)
    return dispose
  } catch {
    dispose()
    return () => {}
  }
}
