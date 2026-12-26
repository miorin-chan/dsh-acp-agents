import { useRef, useState } from 'react'
import { ComposerNotice, InteractionPanel, type PanelTrigger } from '@miorin/dsh-interaction-ui'
import type { AcpConversationSummary, AcpPendingPermission } from '../lib/session-protocol.js'
import type { ConversationT, SessionT } from './locale.js'
import {
  restoreReviewFocus,
  ReviewQueueStepper,
  ReviewSourceHeader,
  useReviewConversationEntry,
} from './review-panel.js'
import { buildDiffLabels, PermissionActions, PermissionDetails } from './session-docks.js'
import type { AcpSessionStore } from './session-store.js'

interface Props {
  store: AcpSessionStore
  conversation: AcpConversationSummary
  t: SessionT
  tConv: ConversationT
}

interface Selection {
  requestId: string
  anchor: HTMLButtonElement
  trigger?: PanelTrigger
  entry?: AcpPendingPermission
}

export function PermissionNotice({ pending, ...props }: Props & { pending: readonly AcpPendingPermission[] }) {
  const [selected, select] = useState<Selection>()
  const { store, conversation, t } = props
  const current = pending.filter(p => store.isPending(conversation.id, p.requestId))
  const first = current[0]
  const label = current.length > 1 ? `${t('permissionTag')} · ${t('approvalQueue', { current: 1, total: current.length })}` : t('permissionTag')
  return <>
    {first && <ComposerNotice key={first.requestId} label={label} summary={first.title} expanded={selected?.requestId === first.requestId}
      onToggle={(open, anchor) => {
        if (open && store.isPending(conversation.id, first.requestId)) select({ requestId: first.requestId, anchor, entry: first })
      }} />}
    {selected && <PermissionReview {...props} {...selected} onClose={() => select(undefined)} />}
  </>
}

/** Only an explicit choice can switch requests. Reordering or withdrawal never retargets a decision. */
export function PermissionReview({ store, conversation, requestId, anchor, trigger, entry: initial, t, tConv,
  processId, onReview, onClose, openSource, focusHeading }: Props & Selection & {
    processId?: string
    onReview?(requestId: string): void
    onClose(): void
    openSource?(): void
    focusHeading?(): void
  }) {
  const [sending, setSending] = useState(false)
  const navigate = useRef(false)
  const { id, profileLabel, cwd } = conversation
  const {
    snapshot,
    entry,
    error,
    setError,
    retry,
    closing,
    close,
    expired,
    ownerPresent,
  } = useReviewConversationEntry({
    store,
    conversationId: id,
    requestId,
    processId,
    initial,
    isStillPending: (target, convId, reqId) => target.isPending(convId, reqId),
    pickEntry: (detail, reqId) => detail.pendingPermissionRequests.find(p => p.requestId === reqId),
  })
  const busy = sending || snapshot.answeringPermissions.includes(requestId)
  const queue = snapshot.state?.conversations.find(c => c.id === id)?.pendingPermissions ?? []
  const index = queue.findIndex(item => item.requestId === requestId)

  async function answer(key: string, optionId?: string) {
    if (!entry || key !== requestId || expired || busy || closing || !ownerPresent()) return
    setError(undefined)
    setSending(true)
    try {
      if (await store.answerPermission(id, entry, optionId, true)) close()
    } catch (reason) { setError(String(reason)) }
    finally { setSending(false) }
  }

  const title = conversation.title.trim() || t('newConversation')
  const deny = entry?.options.find(option => option.kind === 'reject_once')
  const allow = entry?.options.find(option => option.kind === 'allow_once')
  const pair = entry?.options.length === 2 && deny && allow ? [deny, allow] : undefined
  const stale = expired && !sending && !closing
  return <InteractionPanel anchor={anchor} trigger={trigger} title={t('permissionTag')} closeLabel={t('closeReview')}
    layout={pair ? 'detached-pair' : 'inline'}
    bodyLabel={t('permission')} phase={closing ? 'closing' : stale ? 'expired' : busy ? 'submitting' : 'ready'}
    allowCloseWhileSubmitting onRequestClose={close} onAfterClose={() => {
      onClose()
      if (navigate.current) openSource?.()
    }} restoreFocus={() => restoreReviewFocus(anchor, navigate.current, focusHeading)}
    source={<ReviewSourceHeader
      profileLabel={profileLabel}
      title={title}
      workspace={cwd}
      openLabel={t('openConversation')}
      disabled={busy || !snapshot.state?.conversations.some(c => c.id === id)}
      onOpen={openSource ? () => { navigate.current = true; close() } : undefined}
    />}
    feedback={stale ? t('permissionExpired') : error}
    footer={onReview && !expired && queue.length > 1 && index >= 0 && (
      <ReviewQueueStepper
        queue={queue}
        index={index}
        fallbackLabel={t('permission')}
        disabled={busy || closing}
        t={t}
        onReview={onReview}
      />
    )}
    actions={stale ? <button type="button" onClick={close}>{t('closeReview')}</button> : entry
      ? <PermissionActions panel entry={pair ? { ...entry, options: pair } : entry} tConv={tConv} answering={busy} onAnswer={answer} />
      : error && <button type="button" onClick={retry}>{t('permissionRetry')}</button>}>
    {entry ? <div className="acp-review-details"><PermissionDetails entry={entry} tConv={tConv} diffLabels={buildDiffLabels(tConv)} /></div>
      : !expired && !error && <span role="status">{t('permissionLoading')}</span>}
  </InteractionPanel>
}
