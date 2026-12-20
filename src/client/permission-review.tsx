import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ComposerNotice, InteractionPanel, InteractionSource, type PanelTrigger } from '@miorin/dsh-interaction-ui'
import type { AcpConversationSummary, AcpPermissionEntry } from '../lib/session-protocol.js'
import type { ConversationT, SessionT } from './locale.js'
import { loadConversation } from './session-api.js'
import { PermissionActions, PermissionDetails } from './session-docks.js'
import type { AcpSessionStore } from './session-store.js'
import { buildDiffLabels } from './session-transcript.js'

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
  entry?: AcpPermissionEntry
}

export function PermissionNotice({ pending, ...props }: Props & { pending: readonly AcpPermissionEntry[] }) {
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
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [entry, setEntry] = useState(initial)
  const [attempt, retry] = useState(0)
  const [error, setError] = useState<string>()
  const [missing, setMissing] = useState(false)
  const [closing, close] = useState(false)
  const [sending, setSending] = useState(false)
  const navigate = useRef(false)
  const { id, profileLabel, cwd } = conversation
  const ownerPresent = () => processId === undefined || store.getSnapshot().state?.processes?.some(
    process => process.id === processId && process.conversationId === id && process.status !== 'stopping',
  )
  const expired = missing || !snapshot.activityHub || !ownerPresent() || !store.isPending(id, requestId)
  const busy = sending || snapshot.answeringPermissions.includes(requestId)
  const queue = snapshot.state?.conversations.find(c => c.id === id)?.pendingPermissions ?? []
  const index = queue.findIndex(item => item.requestId === requestId)
  useLayoutEffect(() => { if (expired) setMissing(true) }, [expired])

  useEffect(() => {
    if (initial || expired || closing) return
    const controller = new AbortController()
    void loadConversation(id, controller.signal).then(detail => {
      if (controller.signal.aborted) return
      const match = detail?.id === id && !detail.takeover && !detail.cancelling && detail.entries.find(
        (p): p is AcpPermissionEntry => p.kind === 'permission' && p.requestId === requestId && p.status === 'pending',
      )
      if (match) setEntry(match)
      else setMissing(true)
    }).catch(reason => { if (!controller.signal.aborted) setError(String(reason)) })
    return () => controller.abort()
  }, [id, requestId, initial, expired, closing, attempt])

  async function answer(key: string, optionId?: string) {
    if (!entry || key !== requestId || expired || busy || closing || !ownerPresent()) return
    setError(undefined)
    setSending(true)
    try {
      if (await store.answerPermission(id, entry, optionId, true)) close(true)
    } catch (reason) { setError(String(reason)) }
    finally { setSending(false) }
  }

  const title = conversation.title.trim() || t('newConversation')
  // Only an unambiguous one-time decision can use the separate, safer-first action bar.
  const deny = entry?.options.find(option => option.kind === 'reject_once')
  const allow = entry?.options.find(option => option.kind === 'allow_once')
  const pair = entry?.options.length === 2 && deny && allow ? [deny, allow] : undefined
  const stale = expired && !sending && !closing
  function step(offset: -1 | 1) {
    const next = queue[index + offset]
    const label = next && `${t('approvalQueue', { current: index + offset + 1, total: queue.length })} · ${next.title || t('permission')}`
    const disabled = !next || busy || closing
    return <button type="button" style={{ width: 30, fontSize: 20, opacity: disabled ? 0.4 : 1 }}
      disabled={disabled} title={label} aria-label={label} aria-hidden={!next}
      onClick={() => { if (!disabled) onReview?.(next.requestId) }}>{offset < 0 ? '‹' : '›'}</button>
  }
  return <InteractionPanel anchor={anchor} trigger={trigger} title={t('permissionTag')} closeLabel={t('closeReview')}
    layout={pair ? 'detached-pair' : 'inline'}
    bodyLabel={t('permission')} phase={closing ? 'closing' : stale ? 'expired' : busy ? 'submitting' : 'ready'}
    allowCloseWhileSubmitting onRequestClose={() => close(true)} onAfterClose={() => {
      onClose()
      if (navigate.current) openSource?.()
    }} restoreFocus={() => {
      if (navigate.current) return true
      if (anchor.isConnected && anchor.getClientRects().length) return false
      focusHeading?.()
      return true
    }}
    source={openSource
      ? <InteractionSource name={`${profileLabel} · ${title}`} workspace={cwd} label={t('openConversation')}
          disabled={busy || !snapshot.state?.conversations.some(c => c.id === id)}
          onOpen={() => { navigate.current = true; close(true) }} />
      : <div className="diu-source"><bdi>{profileLabel}</bdi> · <bdi>{cwd}</bdi></div>}
    feedback={stale ? t('permissionExpired') : error}
    footer={onReview && !expired && queue.length > 1 && index >= 0 && <>
      {step(-1)}<span>{t('approvalQueue', { current: index + 1, total: queue.length })}</span>{step(1)}
    </>}
    actions={stale ? <button type="button" onClick={() => close(true)}>{t('closeReview')}</button> : entry
      ? <PermissionActions panel entry={pair ? { ...entry, options: pair } : entry} tConv={tConv} answering={busy} onAnswer={answer} />
      : error && <button type="button" onClick={() => { setError(undefined); retry(n => n + 1) }}>{t('permissionRetry')}</button>}>
    {entry ? <div className="acp-review-details"><PermissionDetails entry={entry} tConv={tConv} diffLabels={buildDiffLabels(tConv)} /></div>
      : !expired && !error && <span role="status">{t('permissionLoading')}</span>}
  </InteractionPanel>
}
