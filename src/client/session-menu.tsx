import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, IconCloseOutlineRegular, Input, Menu, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConversationT, SessionT } from './locale.js'
import { buildConversationActionItems, processStatusText } from './session-page.js'
import { takeoverLocked, type AcpSessionStore } from './session-store.js'

export interface SessionMenuTarget {
  conversationId: string
  anchor: HTMLButtonElement
  x: number
  y: number
  focusHeading(): void
  isCurrent(): boolean
}

export interface ProcessMenuTarget extends Omit<SessionMenuTarget, 'conversationId'> {
  processId: string
  conversationId?: string
}

/** Keep dialogs bound to the original conversation across catalog reorderings. */
export function SessionMenu({ store, target, t, tConv, close, openPanel }: {
  store: AcpSessionStore
  target: SessionMenuTarget | ProcessMenuTarget
  t: SessionT
  tConv: ConversationT
  close(): void
  openPanel(): void
}) {
  const { conversationId: id, anchor, x, y } = target
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const conversation = snapshot.state?.conversations.find(item => item.id === id)
  const processId = 'processId' in target ? target.processId : undefined
  const process = snapshot.state?.processes?.find(item => item.id === processId)
  const [dialog, setDialog] = useState<'rename' | 'delete'>()
  const [draft, setDraft] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const current = () => target.isCurrent() && store.getSnapshot().state?.conversations.find(c => c.id === id)
  const locked = id !== undefined && takeoverLocked(snapshot, id)
  const unavailable = (id !== undefined && !conversation) || (processId !== undefined && !process) || (!!dialog && locked)

  useEffect(() => {
    if (unavailable) close()
    else if (dialog === 'rename') input.current?.select()
  }, [unavailable, dialog])

  useEffect(() => {
    if (dialog || typeof document === 'undefined') return
    const doc = anchor.ownerDocument ?? document
    // The sidebar handles repeated right-clicks on the whole row, including its ellipsis button.
    const row = anchor.closest?.('[data-acp-conversation]') ?? anchor
    function outside(event: MouseEvent) {
      const element = event.target as Element | null
      if (row.contains?.(element) || element?.closest?.('[data-context-menu]')) return
      close()
    }
    const options = { capture: true }
    doc.addEventListener('contextmenu', outside, options)
    return () => doc.removeEventListener('contextmenu', outside, options)
  }, [anchor, dialog, close])

  if (unavailable) return null
  if (!dialog) {
    const profiles = snapshot.state?.profiles ?? []
    const busy = processId !== undefined && snapshot.busyIds.includes(processId)
    const items = conversation ? buildConversationActionItems({
      conversation, process, t,
      profileMissing: profiles.length > 0 && !profiles.some(p => p.id === conversation.profileId),
      busy: busy || locked || snapshot.busyIds.includes(conversation.id), sending: snapshot.sendingIds.includes(conversation.id),
    }) : process ? [
      { type: 'label' as const, id: 'meta-cwd', text: process.cwd },
      { type: 'label' as const, id: 'meta-runtime', text: processStatusText(process, t) },
      { id: 'disconnect', label: t('disconnectProcess'), icon: <IconCloseOutlineRegular size={14} />, disabled: busy || process.status === 'stopping' },
    ] : []
    if (locked) items.splice(2)
    else if (conversation?.pendingPermission) items.splice(2, 0, { id: 'open', label: t('openConversation') })
    const returnFocus = () => {
      if (anchor.isConnected && anchor.getClientRects().length) return anchor
      target.focusHeading()
      return null
    }
    return <Menu open contextual portal autoFocus anchor={null} anchorPoint={{ x, y }}
      isExternalTrigger={node => anchor.contains(node)}
      returnFocus={returnFocus} items={items} onClose={close} onSelect={action => {
        if (id !== undefined && takeoverLocked(store.getSnapshot(), id) && action !== 'open') return
        if (action === 'disconnect' && processId !== undefined) {
          if (!target.isCurrent()) return
          close()
          void store.stopProcess(processId)
          return
        }
        const conversation = current()
        if (!conversation) return
        if (action === 'rename' || action === 'delete') {
          // Modal captures the current focus before Menu's deferred restoration can run.
          returnFocus()?.focus({ preventScroll: true })
          setDraft(conversation.title)
          setDialog(action)
          return
        }
        close()
        if (action === 'open') {
          void store.select(conversation.id)
          openPanel()
        } else if (action === 'newSame') {
          void store.openHeroWith(conversation.profileId, conversation.cwd, conversation.workspaceId)
          openPanel()
        } else if (action === 'wake') void store.restart(false, conversation.id)
        else if (action === 'disconnect') void store.disconnect(conversation.id)
      }} />
  }

  if (!conversation) return null
  const deleting = dialog === 'delete'
  function commit() {
    const conversation = current()
    if (!conversation || takeoverLocked(store.getSnapshot(), conversation.id) || (!deleting && !draft.trim())) return
    close()
    if (deleting) void store.remove(conversation.id)
    else if (draft.trim() !== conversation.title.trim()) void store.rename(draft.trim(), conversation.id)
  }
  return <Modal open onClose={close} title={deleting ? t('deleteConversation') : t('rename')}
    closeLabel={tConv('close')} tone={deleting ? 'warning' : undefined}
    footer={<div className="acp-modal-footer">
      <Button variant="outline" size="sm" onClick={close}>{tConv('cancel')}</Button>
      <Button variant={deleting ? 'outline' : 'primary'} size="sm" className={deleting ? 'acp-danger' : undefined}
        disabled={!deleting && !draft.trim()} onClick={commit}>{deleting ? t('deleteConversation') : tConv('save')}</Button>
    </div>}>
    {deleting ? <div>{t('deleteConfirm')} <bdi>{conversation.title}</bdi></div> : <div className="acp-rename-form">
      <Input ref={input} data-modal-autofocus="" value={draft} maxLength={200} aria-label={t('rename')}
        onChange={event => setDraft(event.target.value)} onKeyDown={event => {
          if (event.nativeEvent?.isComposing || event.keyCode === 229) return
          if (event.key === 'Enter') { event.preventDefault(); commit() }
          if (event.key === 'Escape') { event.preventDefault(); close() }
        }} />
    </div>}
  </Modal>
}
