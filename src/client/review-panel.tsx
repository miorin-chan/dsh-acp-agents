/**
 * Shared state-loading hook and presentation helpers for anchored ACP
 * Activity Hub review panels (`PermissionReview` and `QuestionReview`).
 *
 * @module @miorin/dsh-acp-agents/client/review-panel
 */

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { InteractionSource } from '@miorin/dsh-interaction-ui'
import type { AcpConversationSummary, AcpConversationView } from '../lib/session-protocol.js'
import type { SessionT } from './locale.js'
import { loadConversation } from './session-api.js'
import type { AcpSessionStore } from './session-store.js'

export interface ReviewQueueItem {
  readonly requestId: string
  readonly title?: string
}

type ReviewEntryState<T> =
  | { readonly phase: 'loading'; readonly key: string; readonly attempt: number }
  | { readonly phase: 'error'; readonly key: string; readonly attempt: number; readonly error: string }
  | { readonly phase: 'ready'; readonly key: string; readonly entry: T; readonly error?: string | undefined }
  | { readonly phase: 'missing'; readonly key: string; readonly entry?: T | undefined }
  | { readonly phase: 'closing'; readonly key: string; readonly entry?: T | undefined }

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
  return initial !== undefined
    ? { phase: 'ready', key, entry: initial }
    : { phase: 'loading', key, attempt: 0 }
}

function entryOfState<T>(state: ReviewEntryState<T>): T | undefined {
  switch (state.phase) {
    case 'ready':
    case 'missing':
    case 'closing':
      return state.entry
    case 'loading':
    case 'error':
      return undefined
  }
}

function errorOfState<T>(state: ReviewEntryState<T>): string | undefined {
  switch (state.phase) {
    case 'error':
    case 'ready':
      return state.error
    case 'loading':
    case 'missing':
    case 'closing':
      return undefined
  }
}

function attemptOfState<T>(state: ReviewEntryState<T>): number {
  switch (state.phase) {
    case 'loading':
    case 'error':
      return state.attempt
    case 'ready':
    case 'missing':
    case 'closing':
      return 0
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
  const expired = current.phase === 'missing'
    || !snapshot.activityHub
    || !ownerPresent()
    || !isStillPending(store, conversationId, requestId)

  const updateState = (updater: (base: ReviewEntryState<T>) => ReviewEntryState<T>): void => {
    setState(prev => updater(prev.key === key ? prev : initialEntryState(key, initial)))
  }

  useLayoutEffect(() => {
    setState(prev => {
      const base = prev.key === key ? prev : initialEntryState(key, initial)
      if (!expired || base.phase === 'missing' || base.phase === 'closing') return prev.key === key ? prev : base
      const entry = entryOfState(base)
      return { phase: 'missing', key, ...entry === undefined ? {} : { entry } }
    })
  }, [key, initial, expired])

  const attempt = attemptOfState(current)
  useEffect(() => {
    if (initial !== undefined || expired || current.phase === 'closing') return
    const controller = new AbortController()
    void loadConversation(conversationId, controller.signal).then(detail => {
      if (controller.signal.aborted) return
      const match = detail?.id === conversationId && !detail.released && !detail.cancelling
        ? pickEntryRef.current(detail, requestId)
        : undefined
      updateState(base => {
        if (base.phase === 'closing') return base
        if (match !== undefined) return { phase: 'ready', key, entry: match }
        const entry = entryOfState(base)
        return { phase: 'missing', key, ...entry === undefined ? {} : { entry } }
      })
    }).catch(reason => {
      if (controller.signal.aborted) return
      const message = String(reason)
      updateState(base => {
        switch (base.phase) {
          case 'ready':
            return { ...base, error: message }
          case 'loading':
          case 'error':
            return { phase: 'error', key, attempt: base.attempt, error: message }
          case 'missing':
          case 'closing':
            return base
        }
      })
    })
    return () => controller.abort()
  }, [key, conversationId, requestId, initial, expired, current.phase, attempt])

  const setError = (error: string | undefined): void => updateState(base => {
    switch (base.phase) {
      case 'ready':
        return { ...base, error }
      case 'loading':
        return error === undefined ? base : { phase: 'error', key, attempt: base.attempt, error }
      case 'error':
        return error === undefined ? { phase: 'loading', key, attempt: base.attempt } : { ...base, error }
      case 'missing':
      case 'closing':
        return base
    }
  })
  const retry = (): void => updateState(base => {
    switch (base.phase) {
      case 'error':
      case 'loading':
        return { phase: 'loading', key, attempt: base.attempt + 1 }
      case 'ready':
        return { ...base, error: undefined }
      case 'missing':
      case 'closing':
        return base
    }
  })
  const close = (): void => updateState(base => {
    const entry = entryOfState(base)
    return { phase: 'closing', key, ...entry === undefined ? {} : { entry } }
  })

  return {
    snapshot,
    entry: entryOfState(current),
    error: errorOfState(current),
    setError,
    retry,
    closing: current.phase === 'closing',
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

/** Shared navigation, focus-restoration, and source-header wiring for anchored review panels. */
export function useReviewPanelChrome({
  anchor,
  conversation,
  sourceDisabled,
  t,
  close,
  onClose,
  openSource,
  focusHeading,
}: {
  readonly anchor: HTMLButtonElement
  readonly conversation: AcpConversationSummary
  readonly sourceDisabled: boolean
  readonly t: SessionT
  readonly close: () => void
  readonly onClose: () => void
  readonly openSource?: () => void
  readonly focusHeading?: () => void
}) {
  const navigate = useRef(false)
  const title = conversation.title.trim() || t('newConversation')
  const source = (
    <ReviewSourceHeader
      profileLabel={conversation.profileLabel}
      title={title}
      workspace={conversation.cwd}
      openLabel={t('openConversation')}
      disabled={sourceDisabled}
      onOpen={openSource ? () => { navigate.current = true; close() } : undefined}
    />
  )
  return {
    source,
    afterClose: () => {
      onClose()
      if (navigate.current) openSource?.()
    },
    restoreFocus: () => restoreReviewFocus(anchor, navigate.current, focusHeading),
  }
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
