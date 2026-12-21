import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, IconCloseOutlineRegular, Input, Menu, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConversationT, SessionT } from './locale.js'
import { ReleaseDialog } from './release-dialog.js'
import { buildConversationActionItems, processStatusText } from './session-actions.js'
import type { AcpSessionStore } from './session-store.js'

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

/** Context menu and rename/delete dialogs for activity-hub process rows and headers. */
export function SessionMenu({ store, target, t, tConv, close, openConversation }: {
  store: AcpSessionStore
  target: SessionMenuTarget | ProcessMenuTarget
  t: SessionT
  tConv: ConversationT
  close(): void
  openConversation(id: string): void
}) {
  const { conversationId: id, anchor, x, y } = target
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const conversation = snapshot.state?.conversations.find(item => item.id === id)
  const processId = 'processId' in target ? target.processId : undefined
  const process = snapshot.state?.processes?.find(item => item.id === processId)
  const [dialog, setDialog] = useState<'rename' | 'delete' | 'release'>()
  const [draft, setDraft] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const current = () => target.isCurrent() && store.getSnapshot().state?.conversations.find(c => c.id === id)
  const released = Boolean(conversation?.released)
  const unavailable = (id !== undefined && !conversation) || (processId !== undefined && !process) || (!!dialog && released)

  useEffect(() => {
    if (unavailable) close()
    else if (dialog === 'rename') input.current?.select()
  }, [unavailable, dialog])

  useEffect(() => {
    if (dialog || typeof document === 'undefined') return
    const doc = anchor.ownerDocument ?? document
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
      conversation,
      process,
      t,
      profileMissing: profiles.length > 0 && !profiles.some(p => p.id === conversation.profileId),
      busy: busy || released || snapshot.busyIds.includes(conversation.id),
      sending: snapshot.sendingIds.includes(conversation.id),
    }) : process ? [
      { type: 'label' as const, id: 'meta-cwd', text: process.cwd },
      { type: 'label' as const, id: 'meta-runtime', text: processStatusText(process, t) },
      { id: 'disconnect', label: t('disconnectProcess'), icon: <IconCloseOutlineRegular size={14} />, disabled: busy || process.status === 'stopping' },
    ] : []
    if (!released && conversation?.pendingPermission) {
      items.splice(2, 0, { id: 'open', label: t('openConversation') })
    }
    const returnFocus = () => {
      if (anchor.isConnected && anchor.getClientRects().length) return anchor
      target.focusHeading()
      return null
    }
    return (
      <Menu
        open
        contextual
        portal
        autoFocus
        anchor={null}
        anchorPoint={{ x, y }}
        isExternalTrigger={node => anchor.contains(node)}
        returnFocus={returnFocus}
        items={items}
        onClose={close}
        onSelect={action => {
          if (action === 'disconnect' && processId !== undefined) {
            if (!target.isCurrent()) return
            close()
            void store.stopProcess(processId)
            return
          }
          const conv = current()
          if (!conv) return
          if (action === 'rename' || action === 'delete' || action === 'release') {
            returnFocus()?.focus({ preventScroll: true })
            setDraft(conv.title)
            setDialog(action)
            return
          }
          close()
          if (action === 'open') {
            openConversation(conv.id)
          } else if (action === 'wake') {
            void store.restart(false, conv.id)
          } else if (action === 'disconnect') {
            void store.disconnect(conv.id)
          }
        }}
      />
    )
  }

  if (!conversation) return null
  if (dialog === 'release') {
    return (
      <ReleaseDialog
        conversation={conversation}
        queuedPrompts={snapshot.queues[conversation.id]?.length ?? 0}
        requestInFlight={
          snapshot.busyIds.includes(conversation.id)
          || snapshot.sendingIds.includes(conversation.id)
          || snapshot.steeringIds.includes(conversation.id)
        }
        onClose={close}
        onConfirm={force => {
          close()
          void store.release(conversation.id, force)
        }}
        t={t}
        tConv={tConv}
      />
    )
  }
  const deleting = dialog === 'delete'
  function commit() {
    const conv = current()
    if (!conv || conv.released || (!deleting && !draft.trim())) return
    close()
    if (deleting) void store.remove(conv.id)
    else if (draft.trim() !== conv.title.trim()) void store.rename(draft.trim(), conv.id)
  }
  return (
    <Modal
      open
      onClose={close}
      title={deleting ? t('deleteConversation') : t('rename')}
      closeLabel={tConv('close')}
      tone={deleting ? 'warning' : undefined}
      footer={(
        <div className="acp-modal-footer">
          <Button variant="outline" size="sm" onClick={close}>{tConv('cancel')}</Button>
          <Button
            variant={deleting ? 'outline' : 'primary'}
            size="sm"
            className={deleting ? 'acp-danger' : undefined}
            disabled={!deleting && !draft.trim()}
            onClick={commit}
          >
            {deleting ? t('deleteConversation') : tConv('save')}
          </Button>
        </div>
      )}
    >
      {deleting ? <div>{t('deleteConfirm')} <bdi>{conversation.title}</bdi></div> : (
        <div className="acp-rename-form">
          <Input
            ref={input}
            data-modal-autofocus=""
            value={draft}
            maxLength={200}
            aria-label={t('rename')}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent?.isComposing || event.keyCode === 229) return
              if (event.key === 'Enter') { event.preventDefault(); commit() }
              if (event.key === 'Escape') { event.preventDefault(); close() }
            }}
          />
        </div>
      )}
    </Modal>
  )
}
