/**
 * Collapsed-sidebar "New ACP session" button across DSH layouts:
 * - 56 px collapsed rail (Web & Linux Desktop): rendered natively inside DSH's
 *   official `sidebar.session.action` HOC slot (`AcpRailNewButton`), inheriting
 *   the rail's flex stack and `rail-in` animation with zero DOM observation.
 * - Desktop `header-seat` (macOS Desktop & narrow Desktop drawers) and
 *   `windows-caption` (Windows custom titlebar): portalled from `shell.overlay`
 *   via `@miorin/dsh-sidebar-anchors` (`AcpCollapsedNewButton`).
 *
 * @module @miorin/dsh-acp-agents/client/collapsed-new-session
 */

import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  IconAgentPresetOutlineRegular,
  IconNewChatOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { useCollapsedAnchor, type AnchorLayoutMode } from '@miorin/dsh-sidebar-anchors'
import type { SessionT } from './locale.js'
import type { AcpSessionStore } from './session-store.js'
import type { ShortcutHint } from './shortcut.js'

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

function AcpNewSessionButton({
  layout,
  label,
  shortcut,
  onOpenPanel,
}: {
  readonly layout: AnchorLayoutMode
  readonly label: string
  readonly shortcut: ShortcutHint | undefined
  readonly onOpenPanel: () => void
}) {
  const rail = layout === 'rail'
  return (
    <Tooltip
      label={label}
      shortcutKeys={shortcut?.keys}
      side={rail ? 'right' : 'bottom'}
      delayMs={500}
      portal
    >
      <button
        type="button"
        className="acp-collapsed-new-btn"
        data-acp-collapsed-new=""
        data-layout={layout}
        aria-label={label}
        aria-keyshortcuts={shortcut?.aria}
        onClick={onOpenPanel}
      >
        <AcpNewConversationIcon rail={rail} />
      </button>
    </Tooltip>
  )
}

interface CollapsedNewButtonProps {
  readonly store: AcpSessionStore
  readonly shortcutHint: ObservableSnapshot<ShortcutHint | undefined>
  readonly t: SessionT
  readonly onOpenPanel: () => void
}

function isButtonEnabled(snapshot: ReturnType<AcpSessionStore['getSnapshot']>): boolean {
  return !snapshot.unavailable && snapshot.state?.collapsedNewButton !== false
}

function usesNativeRailSlot(): boolean {
  if (typeof document === 'undefined') return false
  const root = document.documentElement
  return !root.hasAttribute('data-windows-titlebar') && root.getAttribute('data-platform') !== 'darwin'
}

function needsDesktopOverlayAnchor(): boolean {
  if (typeof document === 'undefined') return false
  const root = document.documentElement
  return root.hasAttribute('data-platform') || root.hasAttribute('data-windows-titlebar')
}

/**
 * Native `sidebar.session.action` HOC layer stacking the "New ACP session"
 * icon under the native New Session icon in the 56 px collapsed rail.
 */
export function AcpRailNewButton({
  wide,
  children,
  store,
  shortcutHint,
  t,
  onOpenPanel,
}: CollapsedNewButtonProps & {
  readonly wide: boolean
  readonly children: ReactNode
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const shortcut = useSyncExternalStore(shortcutHint.subscribe, shortcutHint.getSnapshot)

  useEffect(() => store.start(false), [store])

  if (wide || !isButtonEnabled(snapshot) || !usesNativeRailSlot()) {
    return <>{children}</>
  }

  return (
    <>
      {children}
      <AcpNewSessionButton
        layout="rail"
        label={t('newConversation')}
        shortcut={shortcut}
        onOpenPanel={onOpenPanel}
      />
    </>
  )
}

/**
 * Renders the collapsed-sidebar "New ACP session" button in Desktop
 * `header-seat` (macOS & narrow Desktop drawers) and `windows-caption` layouts.
 * Web 56 px rail rendering lives in `AcpRailNewButton` (`sidebar.session.action`).
 */
export function AcpCollapsedNewButton({
  store,
  shortcutHint,
  t,
  onOpenPanel,
}: CollapsedNewButtonProps) {
  const hostRef = useRef<HTMLSpanElement>(null)
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const shortcut = useSyncExternalStore(shortcutHint.subscribe, shortcutHint.getSnapshot)

  useEffect(() => store.start(false), [store])

  const active = isButtonEnabled(snapshot) && needsDesktopOverlayAnchor()
  const anchor = useCollapsedAnchor(hostRef, active, {
    order: 10,
    windowsOrder: 30,
    mountAttr: 'data-dsh-acp-collapsed-new-mount',
    windowsAttr: 'data-dsh-acp-collapsed-new-windows',
    railAttr: 'data-dsh-acp-collapsed-new-rail',
    extraExcludeSelector: '.acp-body',
  })

  return (
    <>
      <span ref={hostRef} hidden data-dsh-acp-collapsed-new-host="" />
      {anchor !== null && anchor.mode !== 'rail' && active
        ? createPortal(
            <AcpNewSessionButton
              layout={anchor.mode}
              label={t('newConversation')}
              shortcut={shortcut}
              onOpenPanel={onOpenPanel}
            />,
            anchor.target,
          )
        : null}
    </>
  )
}
