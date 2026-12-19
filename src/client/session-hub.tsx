import { useSyncExternalStore, type ReactNode } from 'react'
import { IconPlusOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AcpConversationSummary } from '../lib/session-protocol.js'
import type { ConversationT, SessionT } from './locale.js'
import { PermissionReview } from './permission-review.js'
import { SessionMenu, type SessionMenuTarget } from './session-menu.js'
import { runtimeSummaryText } from './session-page.js'
import type { AcpSessionStore } from './session-store.js'

interface Row {
  id: string
  title: string
  kindLabel: string
  subtitle: string
  meta: string
  timestamp: number
  urgency: 'attention' | 'active' | 'warning' | 'info'
  navigation?: boolean
  current?: boolean
  tone?: 'error'
  interactive: true
  ariaHasPopup?: 'dialog'
  active?: boolean
}

interface Overlay {
  wide: boolean
  closePopover(): void
  focusHeading(): void
}

interface Trigger {
  rowElement: HTMLButtonElement
  event: MouseEvent
  closePopover(): void
  focusHeading(): void
}

/** The optional v1 contract is structural, so standalone installations have no dependency on the hub. */
interface ActivityHub {
  version: 1
  supportsNavigation?: true
  registerSource(source: {
    id: string
    items: { getSnapshot(): readonly Row[]; subscribe(listener: () => void): () => void }
    keepMounted: { getSnapshot(): boolean; subscribe(listener: () => void): () => void }
    onActivate(id: string, context: Trigger): void
    onContextMenu(id: string, context: Trigger): void
    renderHeaderAction(context: Overlay): ReactNode
    renderOverlay(context: Overlay): ReactNode
  }): () => void
}

export function attachActivityHub(candidate: unknown, store: AcpSessionStore, t: SessionT, tConv: ConversationT,
  openPanel: () => void, onLocale: (listener: () => void) => (() => void) | undefined,
  setNavigation: (connected: boolean) => void, dismissMenus: () => void) {
  const hub = candidate as Partial<ActivityHub> | undefined
  if (hub?.version !== 1 || typeof hub.registerSource !== 'function') return () => {}

  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  let disposed = false
  const navigation = hub.supportsNavigation === true
  let menu: SessionMenuTarget | undefined
  let rows: Row[] = []
  let selected: { conversation: AcpConversationSummary; requestId: string; anchor: HTMLButtonElement; trigger: MouseEvent } | undefined
  let catalog = store.getSnapshot().state
  let unavailable = store.getSnapshot().unavailable
  const owners = new Map<string, AcpConversationSummary>()
  function publish() {
    if (disposed) return
    catalog = store.getSnapshot().state
    unavailable = store.getSnapshot().unavailable
    rows = []
    owners.clear()
    const activeId = store.activeSessionService.getSnapshot().conversationId
    for (const conv of catalog?.conversations ?? []) {
      const title = conv.title.trim() || t('newConversation')
      const current = conv.id === activeId
      if (conv.live && conv.pendingPermission && !conv.cancelling && conv.pendingPermissions?.length) {
        for (const p of conv.pendingPermissions) {
          owners.set(p.requestId, conv)
          rows.push({ id: p.requestId, title: p.title || t('permission'), kindLabel: t('permissionTag'),
            subtitle: title, meta: conv.profileLabel, timestamp: p.at, urgency: 'attention',
            current, interactive: true, ariaHasPopup: 'dialog', active: selected?.requestId === p.requestId })
        }
      } else {
        const active = conv.status === 'running' || conv.status === 'starting' || conv.cancelling
        const pending = conv.live && conv.pendingPermission && !conv.cancelling
        if (!navigation && !active && !pending) continue
        const id = `session-${conv.id}`
        owners.set(id, conv)
        rows.push({ id, title, kindLabel: pending ? t('permissionTag') : t('navLabel'),
          subtitle: conv.profileLabel, meta: conv.cancelling ? t('cancelling') : pending ? t('permission')
            : conv.status === 'running' ? t('working') : runtimeSummaryText(conv, t),
          timestamp: conv.updatedAt, urgency: conv.cancelling ? 'warning' : pending ? 'attention' : active ? 'active' : 'info',
          tone: !active && conv.status === 'error' ? 'error' : undefined,
          current, navigation: !active && !pending, interactive: true })
      }
    }
    for (const listener of listeners) listener()
  }
  function navigate(id: string | undefined, overlay: Pick<Overlay, 'closePopover'>) {
    if (disposed || store.getSnapshot().unavailable || (id && !store.getSnapshot().state?.conversations.some(item => item.id === id))) return
    overlay.closePopover()
    void store.select(id)
    openPanel()
  }
  const stop = store.start(false)
  const unsubscribe = store.subscribe(() => {
    const snapshot = store.getSnapshot()
    if (catalog !== snapshot.state || unavailable !== snapshot.unavailable) publish()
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
      if (navigation) setNavigation(false)
    }
  }
  try {
    publish()
    unregister = hub.registerSource({
      id: 'acp-sessions',
      items: { subscribe, getSnapshot: () => rows },
      keepMounted: { subscribe, getSnapshot: () => !!selected || !!menu || (navigation && !unavailable) },
      renderHeaderAction(overlay) {
        const count = useSyncExternalStore(subscribe, () => unavailable ? null : catalog?.conversations.length)
        if (!navigation || count === null) return null
        return <button type="button" className="acp-hub-new" title={t('newConversation')}
          aria-label={t('newConversation')} onClick={() => navigate(undefined, overlay)}>
          <span>{t('navLabel')}</span>
          {count !== undefined && <span className="acp-hub-count" title={t('sidebarHeading')}>{count}</span>}
          <IconPlusOutlineRegular size={14} />
        </button>
      },
      onContextMenu(id, { rowElement, event, closePopover, focusHeading }) {
        const conversation = owners.get(id)
        if (!navigation || disposed || selected || !conversation) return
        const rect = !event.clientX && !event.clientY ? rowElement.getBoundingClientRect() : undefined
        const x = rect?.left ?? event.clientX
        const y = rect?.bottom ?? event.clientY
        dismissMenus()
        rowElement.focus({ preventScroll: true })
        closePopover()
        const target: SessionMenuTarget = { conversationId: conversation.id, anchor: rowElement, x, y,
          focusHeading, isCurrent: () => menu === target }
        menu = menu?.anchor === rowElement && Math.hypot(menu.x - x, menu.y - y) <= 4 ? undefined : target
        publish()
      },
      onActivate(id, context) {
        const conversation = owners.get(id)
        if (disposed || selected || !conversation) return
        if (menu) { menu = undefined; publish() }
        if (`session-${conversation.id}` === id) return navigate(conversation.id, context)
        if (!store.isPending(conversation.id, id)) return
        selected = { conversation, requestId: id, anchor: context.rowElement, trigger: context.event }
        publish()
      },
      renderOverlay(overlay) {
        const current = useSyncExternalStore(subscribe, () => selected)
        const target = useSyncExternalStore(subscribe, () => menu)
        if (target) return <SessionMenu key={target.conversationId} store={store} t={t} tConv={tConv}
          target={target} openPanel={openPanel} close={() => { if (menu === target) { menu = undefined; publish() } }} />
        if (!current) return null
        return <PermissionReview key={current.requestId} {...current} store={store} t={t} tConv={tConv}
          onClose={() => { if (selected === current) { selected = undefined; publish() } }}
          openSource={() => navigate(current.conversation.id, overlay)} focusHeading={overlay.focusHeading} />
      },
    })
    if (typeof unregister !== 'function') throw new Error('Invalid activity hub subscription')
    store.setActivityHub(true)
    if (navigation) setNavigation(true)
    return dispose
  } catch {
    dispose()
    return () => {}
  }
}
