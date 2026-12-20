import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { Button, IconAgentPresetOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  mountSessionList, type ConversationCatalog, type ConversationItem, type ConversationMenuProps, type ConversationSnapshot,
} from '@miorin/dsh-session-list'
import { SESSION_NS, type ConversationT, type SessionT } from './locale.js'
import { SessionMenu } from './session-menu.js'
import { runtimeSummaryText } from './session-page.js'
import { currentConversation, type AcpSessionStore, type SessionStoreSnapshot } from './session-store.js'

declare const __SESSION_LIST_STYLES__: string

/** Only a complete binding can replace an ACP row. Pending ids and local receipts are not ownership. */
export function conversationItems(snapshot: SessionStoreSnapshot, t: SessionT): ConversationItem[] {
  if (snapshot.unavailable || !snapshot.state) return []
  return snapshot.state.conversations.map(summary => {
    const row = snapshot.active?.id === summary.id ? currentConversation(snapshot, summary.id) ?? summary : summary
    const { id, workspaceId, cwd, updatedAt, takeover } = row
    const handoff = snapshot.handoffs.get(id)
    const targetId = takeover?.phase === 'complete' ? takeover.targetId : undefined
    const pending = !targetId && (takeover?.phase === 'pending' || (handoff?.mode === 'takeover' && handoff.phase !== 'failed'))
    const label = targetId ? t('takeover.viewOriginal') : pending ? t('takeover.pending') : row.profileLabel
    const state = targetId ? 'idle' : pending ? 'running' : row.pendingPermission ? 'approval'
      : row.status === 'running' || row.status === 'starting' ? 'running' : row.status === 'error' ? 'error'
        : row.live ? 'idle' : 'disconnected'
    const runtime = runtimeSummaryText(row, t)
    const description = targetId || pending ? row.profileLabel : row.cancelling ? t('cancelling')
      : row.pendingPermission ? t('permissionTag') : row.status === 'running' ? t('working')
        : row.status === 'error' ? `${t('handoffError')} · ${runtime}` : runtime
    const draft = !targetId && (!!snapshot.drafts[id]?.trim() || !!snapshot.queues[id]?.length || !!snapshot.unsent[id]?.length)
    return { id, title: row.title.trim() || t('newConversation'), workspaceId, cwd, updatedAt,
      label, state, description, targetId, draft }
  })
}

/** Bind the menu to a live rendering of its original row, even while the list reorders. */
function MenuOwner({ store, t, tConv, openPanel, dismiss, ...row }: ConversationMenuProps & {
  store: AcpSessionStore; t: SessionT; tConv: ConversationT; openPanel(): void; dismiss(): void
}) {
  const mounted = useRef(false)
  useLayoutEffect(() => {
    dismiss()
    mounted.current = true
    return () => { mounted.current = false }
  }, [dismiss])
  return <SessionMenu store={store} t={t} tConv={tConv} openPanel={openPanel} close={row.close}
    target={{ ...row, conversationId: row.id, isCurrent: () => mounted.current }} />
}

function OriginalButton({ catalog, sessionId, label }: { catalog: ConversationCatalog; sessionId: string; label: string }) {
  const original = () => catalog.getSnapshot().items.find(item => item.targetId === sessionId)?.id
  const id = useSyncExternalStore(catalog.subscribe, original)
  if (!id) return null
  return <Tooltip portal label={label}>
    <Button variant="ghost" size="sm" aria-label={label} data-acp-original={id}
      icon={<IconAgentPresetOutlineRegular size={16} />} onClick={() => {
        if (original() === id) catalog.open(id, true)
      }} />
  </Tooltip>
}

export function attachSessionList(
  ctx: Context, store: AcpSessionStore, panel: MainPanelId, t: SessionT, tConv: ConversationT,
  openPanel: () => void, dismiss: () => void,
): () => void {
  // Headless compositions need neither a catalog stream nor the workspace browser.
  if (typeof ctx.slots.entries !== 'function' || !ctx.layout.panelInfo) return () => {}
  const panelInfo = ctx.layout.panelInfo
  const listeners = new Set<() => void>()
  let previous: SessionStoreSnapshot | undefined
  let snapshot: ConversationSnapshot = { items: [] }
  let disposed = false
  function publish(localeChanged = false) {
    if (disposed) return
    const next = store.getSnapshot()
    const currentId = panelInfo.getSnapshot().activePanelId === panel ? next.activeId : undefined
    if (!localeChanged && previous && next.state?.conversations === previous.state?.conversations
      && next.unavailable === previous.unavailable && next.active?.takeover === previous.active?.takeover
      && next.handoffs === previous.handoffs && next.queues === previous.queues && next.unsent === previous.unsent
      && next.drafts === previous.drafts && snapshot.currentId === currentId) return
    previous = next
    snapshot = { items: conversationItems(next, t), currentId }
    for (const listener of listeners) listener()
  }
  const catalog: ConversationCatalog = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    open(id, original) {
      if (disposed) return false
      const row = snapshot.items.find(item => item.id === id)
      if (!row || !!row.targetId !== original) return false
      void store.select(id)
      openPanel()
      return true
    },
    Menu: props => <MenuOwner {...props} {...{ store, t, tConv, openPanel, dismiss }} />,
  }
  const stops = [store.start(false)]
  function dispose() {
    if (disposed) return
    disposed = true
    listeners.clear()
    for (const stop of stops.reverse()) stop()
  }
  try {
    stops.push(store.subscribe(() => publish()))
    stops.push(panelInfo.subscribe(() => publish()))
    stops.push(ctx.locale.subscribe(() => publish(true)))
    publish()
    stops.push(mountSessionList(ctx, { role: 'acp', catalog, styles: __SESSION_LIST_STYLES__,
      searchTimedOut: () => t('searchTimedOut') }))
    const name = 'conversation.session.header.actions'
    stops.push(ctx.slots.inject(name, () => ctx.slots.register({ name, id: 'acp-original', order: 10, locale: SESSION_NS },
      ({ sessionId, t }) => <OriginalButton catalog={catalog} sessionId={sessionId} label={t('takeover.viewOriginal')} />)))
    return dispose
  } catch (error) {
    dispose()
    throw error
  }
}
