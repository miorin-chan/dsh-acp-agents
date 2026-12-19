import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Input, Menu, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConversationT, SessionT } from './locale.js'
import { buildConversationActionItems } from './session-page.js'
import type { AcpSessionStore } from './session-store.js'

export interface SessionMenuTarget {
  conversationId: string
  anchor: HTMLButtonElement
  x: number
  y: number
  focusHeading(): void
  isCurrent(): boolean
}

/** Keep dialogs bound to the original conversation across catalog reorderings. */
export function SessionMenu({ store, target, t, tConv, close, openPanel }: {
  store: AcpSessionStore
  target: SessionMenuTarget
  t: SessionT
  tConv: ConversationT
  close(): void
  openPanel(): void
}) {
  const { conversationId: id, anchor, x, y } = target
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const conversation = snapshot.state?.conversations.find(item => item.id === id)
  const [dialog, setDialog] = useState<'rename' | 'delete'>()
  const [draft, setDraft] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const current = () => target.isCurrent() && store.getSnapshot().state?.conversations.some(c => c.id === id)

  useEffect(() => {
    if (!conversation) close()
    if (dialog === 'rename') { input.current?.focus?.(); input.current?.select?.() }
  }, [!!conversation, dialog])

  useEffect(() => {
    if (dialog || typeof document === 'undefined') return
    const doc = anchor.ownerDocument ?? document
    function outside(event: MouseEvent) {
      const element = event.target as Element | null
      if (anchor.contains?.(element) || element?.closest?.('[data-context-menu]')) return
      close()
    }
    doc.addEventListener('contextmenu', outside, true)
    return () => doc.removeEventListener('contextmenu', outside, true)
  }, [anchor, dialog, close])

  if (!conversation) return null
  if (!dialog) {
    const profiles = snapshot.state?.profiles ?? []
    const items = buildConversationActionItems({
      conversation, t,
      profileMissing: profiles.length > 0 && !profiles.some(p => p.id === conversation.profileId),
      busy: snapshot.busyIds.includes(id), sending: snapshot.sendingIds.includes(id),
    })
    if (conversation.pendingPermission) items.splice(2, 0, { id: 'open', label: t('openConversation') })
    return <Menu open contextual portal autoFocus anchor={null} anchorPoint={{ x, y }}
      returnFocus={() => {
        if (anchor.isConnected && anchor.getClientRects().length) return anchor
        target.focusHeading()
        return null
      }} items={items} onClose={close} onSelect={action => {
        if (!current()) return
        if (action === 'rename' || action === 'delete') {
          setDraft(conversation.title)
          setDialog(action)
          return
        }
        close()
        if (action === 'open') {
          void store.select(id)
          openPanel()
        } else if (action === 'newSame') {
          void store.openHeroWith(conversation.profileId, conversation.cwd)
          openPanel()
        } else if (action === 'wake') void store.restart(false, id)
        else if (action === 'disconnect') void store.disconnect(id)
      }} />
  }

  const deleting = dialog === 'delete'
  function commit() {
    if (!current() || (!deleting && !draft.trim())) return
    close()
    if (deleting) void store.remove(id)
    else if (draft.trim() !== conversation?.title.trim()) void store.rename(draft.trim(), id)
  }
  return <Modal open onClose={close} title={deleting ? t('deleteConversation') : t('rename')}
    closeLabel={tConv('close')} tone={deleting ? 'warning' : undefined}
    footer={<div className="acp-modal-footer">
      <Button variant="outline" size="sm" onClick={close}>{tConv('cancel')}</Button>
      <Button variant={deleting ? 'outline' : 'primary'} size="sm" className={deleting ? 'acp-danger' : undefined}
        disabled={!deleting && !draft.trim()} onClick={commit}>{deleting ? t('deleteConversation') : tConv('save')}</Button>
    </div>}>
    {deleting ? <div>{t('deleteConfirm')} <bdi>{conversation.title}</bdi></div> : <div className="acp-rename-form">
      <Input ref={input} autoFocus value={draft} maxLength={200} aria-label={t('rename')}
        onChange={event => setDraft(event.target.value)} onKeyDown={event => {
          if (event.nativeEvent?.isComposing || event.keyCode === 229) return
          if (event.key === 'Enter') { event.preventDefault(); commit() }
          if (event.key === 'Escape') { event.preventDefault(); close() }
        }} />
    </div>}
  </Modal>
}
