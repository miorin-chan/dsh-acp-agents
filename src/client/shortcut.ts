/**
 * Double-Escape (`Esc Esc`) stop-shortcut interception for running ACP-owned
 * sessions.
 *
 * Intercepts `Esc Esc` in the `document` bubble phase so DSH's native
 * `stop-shortcut.ts` (listening on `window` bubble) does not dispatch a failing
 * `session/cancel` against a non-existent DSH `Agent`, and routes the gesture
 * cleanly to `store.cancel(sessionId, force)`.
 */

import { modalSelector, observeComposition } from '@deepseek-ai/dsh-client-ui-primitives'
import { isComposingEvent } from '@miorin/workbench-ui/keyboard'
import { currentConversation, type AcpSessionStore } from './session-store.js'

const DEFAULT_STOP_SEQUENCE_MS = 500
const BLOCKED_STOP_TARGET = '[data-approval-key], [data-question-key], iframe, .xterm, [inert]'
const STOP_RESET_EVENTS = ['compositionstart', 'compositionend', 'focusin', 'pointerdown'] as const

function runningAcpConversation(store: AcpSessionStore, sessionId: string) {
  const snapshot = store.getSnapshot()
  const conv = currentConversation(snapshot, sessionId)
  if (
    conv === undefined
    || conv.released
    || (conv.status !== 'running' && conv.status !== 'starting')
    || conv.pendingPermission
    || conv.pendingQuestion
  ) {
    return undefined
  }
  return { conv, snapshot }
}

/**
 * Intercepts double-Escape (`Esc Esc`) in `document` bubble phase for running
 * ACP-owned sessions and routes the gesture to `store.cancel(sessionId, force)`.
 */
export function attachAcpStopShortcut(
  store: AcpSessionStore,
  getStopSequenceMs: () => number | undefined,
): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}

  const composition = observeComposition(document)
  let pending: { readonly sessionId: string; readonly region: Element; readonly deadline: number } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const reset = (): void => {
    pending = undefined
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (
      event.code !== 'Escape' || event.repeat || event.defaultPrevented
      || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey
      || isComposingEvent(event) || composition.guards(event)
      || document.querySelector(modalSelector) !== null
      || document.querySelector('dialog[open]') !== null
    ) {
      reset()
      return
    }
    const target = event.composedPath?.().find((value): value is Element => value instanceof Element)
      ?? (event.target instanceof Element ? event.target : document.activeElement)
    const occurrence = target instanceof Element ? target.closest<HTMLElement>('[data-conversation-session]') : null
    const region = target instanceof Element ? target.closest('[data-conversation-region]') : null
    const sessionId = occurrence?.dataset.conversationSession
    if (
      occurrence === null || region === null || !occurrence.contains(region)
      || (target instanceof Element && target.closest(BLOCKED_STOP_TARGET) !== null)
      || !sessionId
    ) {
      reset()
      return
    }
    const active = runningAcpConversation(store, sessionId)
    if (active === undefined) {
      reset()
      return
    }

    // Consume before window-level `dsh-client-shortcuts` sees Escape, so DSH's
    // native stop shortcut resets instead of calling `session/cancel`.
    event.preventDefault()

    const first = pending
    reset()
    if (
      first !== undefined
      && performance.now() <= first.deadline
      && first.sessionId === sessionId
      && first.region === region
    ) {
      const cancelling = active.conv.cancelling || active.snapshot.cancellingIds.includes(sessionId)
      const forceStop = cancelling && active.conv.status === 'running'
      if (!cancelling || forceStop) void store.cancel(sessionId, forceStop)
      return
    }

    const raw = getStopSequenceMs()
    const intervalMs = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STOP_SEQUENCE_MS
    pending = { sessionId, region, deadline: performance.now() + intervalMs }
    timer = setTimeout(reset, intervalMs + 1)
  }

  const offStore = store.subscribe(() => {
    if (pending !== undefined && runningAcpConversation(store, pending.sessionId) === undefined) reset()
  })

  for (const type of STOP_RESET_EVENTS) document.addEventListener(type, reset, true)
  document.addEventListener('keydown', onKeyDown)
  window.addEventListener('blur', reset)

  return () => {
    reset()
    offStore()
    composition.dispose()
    for (const type of STOP_RESET_EVENTS) document.removeEventListener(type, reset, true)
    document.removeEventListener('keydown', onKeyDown)
    window.removeEventListener('blur', reset)
  }
}
