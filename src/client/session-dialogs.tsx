/**
 * Rename and takeover confirmation modals bundled inside `client.interactions.js`.
 *
 * @module @miorin/dsh-acp-agents/client/session-dialogs
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { isComposingEvent } from '@miorin/workbench-ui/keyboard'
import type { AcpConversationSummary } from '../lib/session-protocol.js'
import type { ConversationT, SessionT } from './locale.js'
import { ReleaseDialog } from './release-dialog.js'
import type { SessionDialogController } from './session-actions.js'
import { currentConversation, type AcpSessionStore } from './session-store.js'

function SessionRenameModal({
  sessionId,
  initialTitle,
  store,
  onClose,
  t,
  tConv,
}: {
  readonly sessionId: string
  readonly initialTitle: string
  readonly store: AcpSessionStore
  readonly onClose: () => void
  readonly t: SessionT
  readonly tConv: ConversationT
}) {
  const [draft, setDraft] = useState(initialTitle)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const inputRef = useRef<HTMLInputElement>(null)
  const activeRef = useRef(true)

  useEffect(() => {
    activeRef.current = true
    inputRef.current?.select()
    return () => { activeRef.current = false }
  }, [])

  const close = (): void => {
    if (!submitting) onClose()
  }

  const commit = async (): Promise<void> => {
    if (submitting) return
    const trimmed = draft.trim()
    if (trimmed === '') return
    const latest = currentConversation(store.getSnapshot(), sessionId)
    if (latest === undefined || latest.released || trimmed === latest.title.trim()) {
      onClose()
      return
    }
    setSubmitting(true)
    setError(undefined)
    const beforeErrorSeq = store.getSnapshot().errorSeq
    let ok = false
    try {
      ok = await store.rename(trimmed, sessionId)
    } catch (err) {
      if (!activeRef.current) return
      setSubmitting(false)
      setError(err instanceof Error ? err.message : String(err))
      return
    }
    if (!activeRef.current) return
    if (ok) {
      onClose()
      return
    }
    const snap = store.getSnapshot()
    const failure = snap.errorSeq !== beforeErrorSeq && snap.error ? snap.error : 'Rename failed'
    setSubmitting(false)
    setError(failure)
  }

  return (
    <Modal
      open
      onClose={close}
      title={t('rename')}
      closeLabel={tConv('close')}
      footer={(
        <div className="acp-modal-footer">
          <Button variant="outline" size="sm" disabled={submitting} onClick={close}>{tConv('cancel')}</Button>
          <Button variant="primary" size="sm" disabled={submitting || draft.trim() === ''} onClick={() => { void commit() }}>
            {submitting ? t('working') : tConv('save')}
          </Button>
        </div>
      )}
    >
      <div className="acp-rename-form">
        <Input
          ref={inputRef}
          data-modal-autofocus=""
          value={draft}
          maxLength={200}
          disabled={submitting}
          aria-label={t('rename')}
          aria-invalid={error !== undefined || undefined}
          onChange={event => {
            setDraft(event.target.value)
            if (error !== undefined) setError(undefined)
          }}
          onKeyDown={event => {
            if (isComposingEvent(event)) return
            if (event.key === 'Enter') { event.preventDefault(); void commit() }
            if (event.key === 'Escape') { event.preventDefault(); close() }
          }}
        />
        {error !== undefined && error !== '' ? (
          <div className="acp-release-error" role="alert">{error}</div>
        ) : null}
      </div>
    </Modal>
  )
}

function SessionReleaseModal({
  sessionId,
  conversation,
  showTitle,
  busy,
  sending,
  steering,
  store,
  dialogs,
  onClose,
  t,
  tConv,
}: {
  readonly sessionId: string
  readonly conversation: AcpConversationSummary
  readonly showTitle: boolean
  readonly busy: boolean
  readonly sending: boolean
  readonly steering: boolean
  readonly store: AcpSessionStore
  readonly dialogs: SessionDialogController
  readonly onClose: () => void
  readonly t: SessionT
  readonly tConv: ConversationT
}) {
  const [submitting, setSubmitting] = useState(false)
  const [releaseError, setReleaseError] = useState<string | undefined>(undefined)
  const reviewedQueue = useRef(conversation.queue?.revision)
  const activeRef = useRef(true)

  useEffect(() => {
    activeRef.current = true
    return () => { activeRef.current = false }
  }, [])

  return (
    <ReleaseDialog
      conversation={conversation}
      showTitle={showTitle}
      submitting={submitting}
      requestInFlight={(!submitting && busy) || sending || steering}
      error={releaseError}
      onClose={onClose}
      onConfirm={(confirmedDeleteId, force) => {
        if (submitting) return
        // Another window can replace a queued message without changing the visible blocker list.
        const confirmedQueue = conversation.queue?.revision
        if (force && confirmedQueue && reviewedQueue.current !== confirmedQueue) {
          reviewedQueue.current = confirmedQueue
          setReleaseError(t('queueChanged'))
          return
        }
        setSubmitting(true)
        setReleaseError(undefined)
        let failureMessage: string | undefined
        void store.release(sessionId, confirmedDeleteId, force, {
          confirmedQueue,
          onError: message => { failureMessage = message },
        }).then(ok => {
          const live = dialogs.getSnapshot()
          if (!activeRef.current || live?.kind !== 'release' || live.sessionId !== sessionId) return
          if (ok) {
            dialogs.close()
            return
          }
          setSubmitting(false)
          if (failureMessage !== undefined && failureMessage !== '') setReleaseError(failureMessage)
        })
      }}
      t={t}
      tConv={tConv}
    />
  )
}

/** Shared dialog host for ACP takeover confirmation and rename. */
export function AcpSessionDialogs({
  store,
  dialogs,
  t,
  tConv,
}: {
  readonly store: AcpSessionStore
  readonly dialogs: SessionDialogController
  readonly t: SessionT
  readonly tConv: ConversationT
}) {
  const request = useSyncExternalStore(dialogs.subscribe, dialogs.getSnapshot)
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const conversation = request === null
    ? undefined
    : currentConversation(snapshot, request.sessionId)
  const unavailable = request !== null && (conversation === undefined || Boolean(conversation.released))

  useEffect(() => {
    if (unavailable) dialogs.close()
  }, [unavailable, dialogs])

  if (request === null || conversation === undefined || conversation.released) return null

  const { sessionId } = request
  const close = (): void => {
    dialogs.close()
  }

  if (request.kind === 'release') {
    return (
      <SessionReleaseModal
        key={`release:${sessionId}`}
        sessionId={sessionId}
        conversation={conversation}
        showTitle={snapshot.activeId !== sessionId}
        busy={snapshot.busyIds.includes(sessionId)}
        sending={snapshot.sendingIds.includes(sessionId)}
        steering={snapshot.steeringIds.includes(sessionId)}
        store={store}
        dialogs={dialogs}
        onClose={close}
        t={t}
        tConv={tConv}
      />
    )
  }

  return (
    <SessionRenameModal
      key={sessionId}
      sessionId={sessionId}
      initialTitle={conversation.title}
      store={store}
      onClose={close}
      t={t}
      tConv={tConv}
    />
  )
}
