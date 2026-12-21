/**
 * Global collapsed-sidebar top-left "New ACP session" button registered into
 * DSH's `shell.overlay` slot and portalled beside the native collapsed-sidebar
 * controls across macOS Desktop, narrow drawers, Windows Desktop captions, and
 * the 56 px Web rail.
 *
 * @module @miorin/dsh-acp-agents/client/collapsed-new-session
 */

import { useEffect, useRef, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  IconAgentPresetOutlineRegular,
  IconNewChatOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { useCollapsedAnchor } from '@miorin/dsh-sidebar-anchors'
import type { SessionT } from './locale.js'
import type { AcpSessionStore } from './session-store.js'
import type { ShortcutHintStore } from './shortcut.js'

/**
 * Native New Chat glyph with a bottom-right Agent Preset corner badge punched
 * cleanly through a concentric radial alpha cutout.
 */
export function AcpNewConversationIcon({ rail = false }: { readonly rail?: boolean }) {
  return (
    <span className="acp-new-chat-icon" data-size={rail ? 'rail' : undefined} aria-hidden="true">
      <span className="acp-new-chat-icon-base">
        <IconNewChatOutlineRegular size={rail ? 18 : 16} />
      </span>
      <span className="acp-new-chat-icon-badge">
        <IconAgentPresetOutlineRegular size={rail ? 11 : 10} />
      </span>
    </span>
  )
}

interface CollapsedNewButtonProps {
  readonly store: AcpSessionStore
  readonly shortcutHints?: ShortcutHintStore | undefined
  readonly t: SessionT
  readonly onOpenPanel: () => void
}

const EMPTY_SHORTCUT_HINT_STORE: Pick<ShortcutHintStore, 'getSnapshot' | 'subscribe'> = {
  getSnapshot: () => undefined,
  subscribe: () => () => {},
}

/**
 * Renders a top-left "New ACP session" button whenever the left sidebar is
 * collapsed and interactive ACP sessions are available.
 */
export function AcpCollapsedNewButton({
  store,
  shortcutHints,
  t,
  onOpenPanel,
}: CollapsedNewButtonProps) {
  const hostRef = useRef<HTMLSpanElement>(null)
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const hintStore = shortcutHints ?? EMPTY_SHORTCUT_HINT_STORE
  const shortcut = useSyncExternalStore(hintStore.subscribe, hintStore.getSnapshot)

  useEffect(() => store.start(false), [store])

  const active = !snapshot.unavailable && snapshot.state?.collapsedNewButton !== false
  const anchor = useCollapsedAnchor(hostRef, active, {
    order: 10,
    windowsOrder: 30,
    mountAttr: 'data-dsh-acp-collapsed-new-mount',
    windowsAttr: 'data-dsh-acp-collapsed-new-windows',
    railAttr: 'data-dsh-acp-collapsed-new-rail',
    extraExcludeSelector: '.acp-body',
  })
  const label = t('newConversation')

  return (
    <>
      <span ref={hostRef} hidden data-dsh-acp-collapsed-new-host="" />
      {anchor !== null && active
        ? createPortal(
            <Tooltip
              label={label}
              shortcutKeys={shortcut?.keys}
              side={anchor.mode === 'rail' ? 'right' : 'bottom'}
              delayMs={500}
              portal
            >
              <button
                type="button"
                className="acp-collapsed-new-btn"
                data-acp-collapsed-new=""
                data-layout={anchor.mode}
                aria-label={label}
                aria-keyshortcuts={shortcut?.aria}
                onClick={() => {
                  onOpenPanel()
                }}
              >
                <AcpNewConversationIcon rail={anchor.mode === 'rail'} />
              </button>
            </Tooltip>,
            anchor.target,
          )
        : null}
    </>
  )
}
