/**
 * Left-sidebar panel icon (`sidebar.panellist`) and quick conversation list
 * (`sidebar.footer.action`) for Scheme B native-surface integration.
 *
 * @module @miorin/dsh-acp-agents/client/session-sidebar
 */

import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import {
  Button,
  IconNewChatOutlineRegular,
  IconPlusOutlineRegular,
  IconTriangleRightFillRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { summaryDotState } from './session-page.js'
import { sessionStore } from './session-store.js'
import type { SessionT } from './session-transcript.js'

const MAX_SIDEBAR_ROWS = 8

/**
 * Direct SVG icon returned for `sidebar.panellist`. Must not wrap in an inline
 * `<span>`, matching DSH's own `TaskManagerIcon` so vertical alignment holds.
 */
export function AcpPanelIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return <IconNewChatOutlineRegular size={size} />
}

interface SidebarSectionProps {
  readonly wide: boolean
  readonly t: SessionT
  readonly onOpenPanel: () => void
}

/** Compact ACP sessions section rendered above Settings in the left sidebar. */
export function AcpSidebarSection({ wide, t, onOpenPanel }: SidebarSectionProps) {
  const id = useId()
  const listId = useId()
  const [expanded, setExpanded] = useState(true)
  const snapshot = useSyncExternalStore(sessionStore.subscribe, sessionStore.getSnapshot)

  useEffect(() => sessionStore.start(false), [])

  if (!wide) return null

  const conversations = snapshot.state?.conversations ?? []
  const liveCount = conversations.filter(conv =>
    conv.live || conv.status === 'running' || conv.status === 'starting',
  ).length

  return (
    <section className="acp-sidebar-section" aria-labelledby={id}>
      <header className="acp-sidebar-header">
        <button
          id={id}
          type="button"
          className="acp-sidebar-heading"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded(prev => !prev)}
        >
          <span className="acp-sidebar-arrow" aria-hidden="true">
            <IconTriangleRightFillRegular size={12} />
          </span>
          <span>{t('sidebarHeading')}</span>
          {conversations.length > 0 ? (
            <span className="acp-sidebar-count" data-active={liveCount > 0}>
              {liveCount > 0 ? liveCount : conversations.length}
            </span>
          ) : null}
        </button>
        <Button
          variant="ghost"
          size="sm"
          aria-label={t('newConversation')}
          title={t('newConversation')}
          icon={<IconPlusOutlineRegular size={13} />}
          onClick={() => {
            void sessionStore.select(undefined)
            onOpenPanel()
          }}
        />
      </header>
      {expanded && conversations.length > 0 ? (
        <ul id={listId} className="acp-sidebar-list">
          {conversations.slice(0, MAX_SIDEBAR_ROWS).map(conv => (
            <li key={conv.id}>
              <button
                type="button"
                className="acp-sidebar-row"
                data-active={conv.id === snapshot.activeId}
                onClick={() => {
                  void sessionStore.select(conv.id)
                  onOpenPanel()
                }}
              >
                <StateDot state={summaryDotState(conv)} size={7} />
                <span className="acp-sidebar-row-title">
                  {conv.title.trim() === '' ? t('newConversation') : conv.title}
                </span>
                <span className="acp-sidebar-row-badge">{conv.profileLabel}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}
