/**
 * Shared state-loading hook and presentation helpers for anchored ACP
 * Activity Hub review panels (`PermissionReview` and `QuestionReview`).
 *
 * @module @miorin/dsh-acp-agents/client/review-panel
 */

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { InteractionSource } from '@miorin/dsh-interaction-ui'
import type { AcpConversationView } from '../lib/session-protocol.js'
import type { SessionT } from './locale.js'
import { loadConversation } from './session-api.js'
import type { AcpSessionStore } from './session-store.js'

export interface ReviewQueueItem {
  readonly requestId: string
  readonly title?: string
}

interface ReviewEntryState<T> {
  readonly key: string
  readonly entry: T | undefined
  readonly attempt: number
  readonly error: string | undefined
  readonly missing: boolean
  readonly closing: boolean
}

export interface ReviewConversationEntryOptions<T> {
  readonly store: AcpSessionStore
  readonly conversationId: string
  readonly requestId: string
  readonly processId?: string
  readonly initial?: T
  readonly isStillPending: (store: AcpSessionStore, conversationId: string, requestId: string) => boolean
  readonly pickEntry: (detail: AcpConversationView, requestId: string) => T | undefined
}

function initialEntryState<T>(key: string, initial: T | undefined): ReviewEntryState<T> {
  return {
    key,
    entry: initial,
    attempt: 0,
    error: undefined,
    missing: false,
    closing: false,
  }
}

/**
 * Load and monitor a single pending permission or question entry from the
 * conversation detail endpoint, latching expiration if the owning process
 * exits or the request disappears before closing.
 */
export function useReviewConversationEntry<T>({
  store,
  conversationId,
  requestId,
  processId,
  initial,
  isStillPending,
  pickEntry,
}: ReviewConversationEntryOptions<T>) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const key = `${conversationId}:${requestId}`
  const [state, setState] = useState<ReviewEntryState<T>>(() => initialEntryState(key, initial))
  const current = state.key === key ? state : initialEntryState(key, initial)
  const pickEntryRef = useRef(pickEntry)
  pickEntryRef.current = pickEntry

  const ownerPresent = (): boolean => processId === undefined || Boolean(store.getSnapshot().state?.processes?.some(
    process => process.id === processId && process.conversationId === conversationId && process.status !== 'stopping',
  ))
  const expired = current.missing || !snapshot.activityHub || !ownerPresent() || !isStillPending(store, conversationId, requestId)

  useLayoutEffect(() => {
    setState(prev => {
      const base = prev.key === key ? prev : initialEntryState(key, initial)
      if (!expired || base.missing) return prev.key === key ? prev : base
      return { ...base, missing: true }
    })
  }, [key, initial, expired])

  useEffect(() => {
    if (initial !== undefined || expired || current.closing) return
    const controller = new AbortController()
    void loadConversation(conversationId, controller.signal).then(detail => {
      if (controller.signal.aborted) return
      const match = detail?.id === conversationId && !detail.released && !detail.cancelling
        ? pickEntryRef.current(detail, requestId)
        : undefined
      setState(prev => {
        const base = prev.key === key ? prev : initialEntryState(key, initial)
        return match !== undefined ? { ...base, entry: match } : { ...base, missing: true }
      })
    }).catch(reason => {
      if (controller.signal.aborted) return
      setState(prev => {
        const base = prev.key === key ? prev : initialEntryState(key, initial)
        return { ...base, error: String(reason) }
      })
    })
    return () => controller.abort()
  }, [key, conversationId, requestId, initial, expired, current.closing, current.attempt])

  const setError = (error: string | undefined): void => {
    setState(prev => {
      const base = prev.key === key ? prev : initialEntryState(key, initial)
      return { ...base, error }
    })
  }
  const retry = (): void => {
    setState(prev => {
      const base = prev.key === key ? prev : initialEntryState(key, initial)
      return { ...base, error: undefined, attempt: base.attempt + 1 }
    })
  }
  const close = (): void => {
    setState(prev => {
      const base = prev.key === key ? prev : initialEntryState(key, initial)
      return { ...base, closing: true }
    })
  }

  return {
    snapshot,
    entry: current.entry,
    error: current.error,
    setError,
    retry,
    closing: current.closing,
    close,
    expired,
    ownerPresent,
  }
}

/** Return focus to the originating heading when the panel closes without navigating and the anchor is gone. */
export function restoreReviewFocus(
  anchor: HTMLButtonElement,
  navigating: boolean,
  focusHeading?: () => void,
): boolean {
  if (navigating) return true
  if (anchor.isConnected && anchor.getClientRects().length) return false
  focusHeading?.()
  return true
}

/** Previous / position / next controls rendered inside `InteractionPanel`'s footer. */
export function ReviewQueueStepper({
  queue,
  index,
  fallbackLabel,
  disabled,
  t,
  onReview,
}: {
  readonly queue: readonly ReviewQueueItem[]
  readonly index: number
  readonly fallbackLabel: string
  readonly disabled: boolean
  readonly t: SessionT
  readonly onReview?: (requestId: string) => void
}) {
  if (!onReview || queue.length <= 1 || index < 0) return null
  const step = (offset: -1 | 1) => {
    const next = queue[index + offset]
    const label = next && `${t('approvalQueue', { current: index + offset + 1, total: queue.length })} · ${next.title || fallbackLabel}`
    const inactive = !next || disabled
    return (
      <button
        type="button"
        className="acp-review__stepper-btn"
        style={{ width: 30, fontSize: 20, opacity: inactive ? 0.4 : 1 }}
        disabled={inactive}
        title={label}
        aria-label={label}
        aria-hidden={!next}
        onClick={() => { if (!inactive) onReview(next.requestId) }}
      >
        {offset < 0 ? '‹' : '›'}
      </button>
    )
  }
  return (
    <>
      {step(-1)}
      <span className="acp-review__stepper-pos">{t('approvalQueue', { current: index + 1, total: queue.length })}</span>
      {step(1)}
    </>
  )
}

/** Source attribution header shared by `PermissionReview` and `QuestionReview`. */
export function ReviewSourceHeader({
  profileLabel,
  title,
  workspace,
  openLabel,
  disabled,
  onOpen,
}: {
  readonly profileLabel: string
  readonly title: string
  readonly workspace: string
  readonly openLabel: string
  readonly disabled: boolean
  readonly onOpen?: () => void
}) {
  if (!onOpen) {
    return <div className="diu-source"><bdi>{profileLabel}</bdi> · <bdi>{workspace}</bdi></div>
  }
  return (
    <InteractionSource
      name={`${profileLabel} · ${title}`}
      workspace={workspace}
      label={openLabel}
      disabled={disabled}
      onOpen={onOpen}
    />
  )
}
