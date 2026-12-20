/**
 * Shared Conversation column-width axis mirrored from DSH's native
 * `ConversationWidthControls` so the ACP Hero card tracks the exact same
 * width and user-dragged `dsh.conversation.contentWidth` preference as DSH's
 * native blank-session Hero.
 *
 * @module @miorin/dsh-acp-agents/client/hero-width
 */

import { useLayoutEffect, type RefObject } from 'react'

/** localStorage key persisted by DSH's native `ConversationWidthControls`. */
export const CONVERSATION_WIDTH_PREF_KEY = 'dsh.conversation.contentWidth'
/** Minimum dragged content width (matches `ConversationWidthControls.CONTENT_MIN`). */
export const CONVERSATION_CONTENT_MIN = 640
/** Horizontal budget reserved for both drag handles and safe zones (`CONTENT_EDGE_BUDGET`). */
export const CONVERSATION_CONTENT_EDGE_BUDGET = 176
/** Adaptive width floor when no user preference is saved. */
export const CONVERSATION_ADAPTIVE_MIN = 680
/** Adaptive width ratio of the Conversation column width. */
export const CONVERSATION_ADAPTIVE_RATIO = 0.64
/** Adaptive width cap when no user preference is saved. */
export const CONVERSATION_ADAPTIVE_MAX = 880

type StorageReader = Pick<Storage, 'getItem'>

/** Read a valid persisted width preference in pixels, or `null` when absent or invalid. */
export function readConversationWidthPreference(storage?: StorageReader | null): number | null {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
    const raw = store?.getItem(CONVERSATION_WIDTH_PREF_KEY)
    if (raw === null || raw === undefined || raw.trim() === '') return null
    const value = Number(raw)
    return Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

/** Resolve the displayed content width for one measured Conversation column width. */
export function resolveConversationContentWidth(columnWidth: number, preference: number | null): number {
  const max = Math.max(CONVERSATION_CONTENT_MIN, columnWidth - CONVERSATION_CONTENT_EDGE_BUDGET)
  if (preference !== null) return Math.min(Math.max(preference, CONVERSATION_CONTENT_MIN), max)
  return Math.max(
    CONVERSATION_ADAPTIVE_MIN,
    Math.min(columnWidth * CONVERSATION_ADAPTIVE_RATIO, CONVERSATION_ADAPTIVE_MAX),
  )
}

/** Publish native Conversation width-axis CSS custom properties onto a Hero body container. */
export function publishConversationColumnWidth(
  container: HTMLElement,
  columnWidth: number,
  storage?: StorageReader | null,
): void {
  if (!Number.isFinite(columnWidth) || columnWidth <= 0) return
  container.style.setProperty('--dsh-conversation-column-width', `${columnWidth}px`)
  const preference = readConversationWidthPreference(storage)
  if (preference === null) {
    container.style.removeProperty('--dsh-chat-user-width')
  } else {
    container.style.setProperty(
      '--dsh-chat-user-width',
      `${resolveConversationContentWidth(columnWidth, preference)}px`,
    )
  }
}

/** Keep an ACP Hero body synchronized with DSH's column width axis and saved width preference. */
export function useConversationColumnWidth(containerRef: RefObject<HTMLDivElement | null>): void {
  useLayoutEffect(() => {
    const container = containerRef.current
    if (container === null) return

    const sync = (width?: number): void => {
      publishConversationColumnWidth(container, width ?? container.offsetWidth)
    }

    sync()

    const observer = typeof ResizeObserver === 'undefined'
      ? undefined
      : new ResizeObserver(entries => {
          for (const entry of entries) {
            const box = entry.borderBoxSize?.[0]
            if (box !== undefined) {
              sync(Math.round(box.inlineSize))
              return
            }
          }
          sync()
        })
    observer?.observe(container, { box: 'border-box' })

    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === CONVERSATION_WIDTH_PREF_KEY) sync()
    }
    const win = container.ownerDocument?.defaultView
    win?.addEventListener('storage', onStorage)

    return () => {
      observer?.disconnect()
      win?.removeEventListener('storage', onStorage)
    }
  }, [containerRef])
}
