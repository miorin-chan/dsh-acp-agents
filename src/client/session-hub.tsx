import { useSyncExternalStore, type ReactNode } from 'react'
import type { AcpConversationSummary } from '../lib/session-protocol.js'
import type { ConversationT, SessionT } from './locale.js'
import { PermissionReview } from './permission-review.js'
import type { AcpSessionStore } from './session-store.js'

interface Row {
  id: string
  title: string
  kindLabel: string
  subtitle: string
  meta: string
  timestamp: number
  urgency: 'attention' | 'active' | 'warning'
  interactive: true
  ariaHasPopup?: 'dialog'
  active?: boolean
}

interface Overlay {
  closePopover(): void
  focusHeading(): void
}

/** The optional v1 contract is structural, so standalone installations have no dependency on the hub. */
interface ActivityHub {
  version: 1
  registerSource(source: {
    id: string
    items: { getSnapshot(): readonly Row[]; subscribe(listener: () => void): () => void }
    onActivate(id: string, context: Overlay & { rowElement: HTMLButtonElement; event: MouseEvent }): void
    renderOverlay(context: Overlay): ReactNode
  }): () => void
}

export function attachActivityHub(candidate: unknown, store: AcpSessionStore, t: SessionT, tConv: ConversationT,
  openPanel: () => void, onLocale: (listener: () => void) => (() => void) | undefined) {
  const hub = candidate as Partial<ActivityHub> | undefined
  if (hub?.version !== 1 || typeof hub.registerSource !== 'function') return () => {}

  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  let disposed = false
  let rows: Row[] = []
  let selected: { conversation: AcpConversationSummary; requestId: string; anchor: HTMLButtonElement; trigger: MouseEvent } | undefined
  let catalog = store.getSnapshot().state
  function publish() {
    if (disposed) return
    catalog = store.getSnapshot().state
    rows = []
    for (const conv of catalog?.conversations ?? []) {
      const title = conv.title.trim() || t('newConversation')
      if (conv.live && conv.pendingPermission && !conv.cancelling && conv.pendingPermissions?.length) {
        for (const p of conv.pendingPermissions) {
          rows.push({ id: p.requestId, title: p.title || t('permission'), kindLabel: t('permissionTag'),
            subtitle: title, meta: conv.profileLabel, timestamp: p.at, urgency: 'attention',
            interactive: true, ariaHasPopup: 'dialog', active: selected?.requestId === p.requestId })
        }
      } else if (conv.status === 'running' || conv.status === 'starting' || (conv.live && conv.pendingPermission)) {
        const pending = conv.live && conv.pendingPermission && !conv.cancelling
        rows.push({ id: `session-${conv.id}`, title, kindLabel: pending ? t('permissionTag') : t('navLabel'),
          subtitle: conv.profileLabel, meta: conv.cancelling ? t('cancelling') : pending ? t('permission') : t('working'),
          timestamp: conv.updatedAt, urgency: conv.cancelling ? 'warning' : pending ? 'attention' : 'active', interactive: true })
      }
    }
    for (const listener of listeners) listener()
  }
  function navigate(id: string, overlay: Overlay) {
    if (disposed || !store.getSnapshot().state?.conversations.some(item => item.id === id)) return
    overlay.closePopover()
    void store.select(id)
    openPanel()
  }
  const stop = store.start(false)
  const unsubscribe = store.subscribe(() => { if (catalog !== store.getSnapshot().state) publish() })
  const unbind = onLocale(publish)
  let unregister: (() => void) | undefined
  function dispose() {
    if (disposed) return
    disposed = true
    selected = undefined
    rows = []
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
      onActivate(id, context) {
        if (disposed || selected || !rows.some(row => row.id === id)) return
        const conversations = store.getSnapshot().state?.conversations ?? []
        const session = conversations.find(c => `session-${c.id}` === id)
        if (session) return navigate(session.id, context)
        const conversation = conversations.find(c => c.pendingPermissions?.some(p => p.requestId === id))
        if (!conversation || !store.isPending(conversation.id, id)) return
        selected = { conversation, requestId: id, anchor: context.rowElement, trigger: context.event }
        publish()
      },
      renderOverlay(overlay) {
        const current = useSyncExternalStore(subscribe, () => selected)
        if (!current) return null
        return <PermissionReview key={current.requestId} {...current} store={store} t={t} tConv={tConv}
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
