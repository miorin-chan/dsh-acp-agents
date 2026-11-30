/**
 * Left-sidebar panel icon (`sidebar.panellist`) and quick conversation list
 * (`sidebar.footer.action`) for Scheme B native-surface integration.
 *
 * The footer section aligns its typography, 36 px disclosure header, count
 * treatment, 32 px session rows, animated grid fold, and remaining-height
 * adaptation with `dsh-background-jobs-sidebar`, `dsh-watched-sessions`,
 * `dsh-preview-file-navigation`, and DSH's native workspace browser.
 *
 * @module @miorin/dsh-acp-agents/client/session-sidebar
 */

import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { MainPanelId, UsePanelInfo } from '@deepseek-ai/dsh-client-ui-layout/client'
import {
  IconAgentPresetOutlineRegular,
  IconPlusOutlineRegular,
  IconTriangleRightFillRegular,
  StateDot,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { summaryDotState } from './session-page.js'
import type { AcpSessionStore } from './session-store.js'
import type { SessionT } from './session-transcript.js'
import { observeSidebarSpace } from './sidebar-space.js'

const PANEL_ID = 'acp-sessions' as MainPanelId

const fallbackPanelInfo: UsePanelInfo = selector => selector({ activePanelId: PANEL_ID })

/**
 * Direct SVG icon returned for `sidebar.panellist`. Must not wrap in an inline
 * `<span>`, matching DSH's own `TaskManagerIcon` so vertical alignment holds.
 */
export function AcpPanelIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return <IconAgentPresetOutlineRegular size={size} />
}

interface SidebarSectionProps {
  readonly store: AcpSessionStore
  readonly t: SessionT
  readonly usePanelInfo?: UsePanelInfo
  readonly onOpenPanel: () => void
}

/** Compact ACP sessions section rendered above Settings in the expanded left sidebar. */
export function AcpSidebarSection({ store, t, usePanelInfo, onOpenPanel }: SidebarSectionProps) {
  const id = useId()
  const paneId = useId()
  const section = useRef<HTMLElement>(null)
  const [listClipped, setListClipped] = useState(false)
  const [expanded, setExpanded] = useState(true)
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const panelActive = (usePanelInfo ?? fallbackPanelInfo)(info => info.activePanelId === PANEL_ID)
  const listExpanded = expanded && !listClipped

  useLayoutEffect(() => {
    if (snapshot.unavailable) return undefined
    if (section.current !== null) return observeSidebarSpace(section.current, setListClipped)
    return undefined
  }, [snapshot.unavailable])

  useEffect(() => store.start(false), [store])

  if (snapshot.unavailable) return null

  const conversations = snapshot.state?.conversations ?? []
  const count = conversations.length
  const hasLiveActivity = conversations.some(conv =>
    conv.status === 'running' || conv.status === 'starting' || conv.pendingPermission,
  )
  const title = t('sidebarHeading')

  return (
    <section
      ref={section}
      className="acp-sidebar-section"
      aria-labelledby={id}
      data-list-clipped={listClipped ? '' : undefined}
    >
      <header className="acp-sidebar-header">
        <h2 id={id}>
          <Tooltip label={title} side="right" onlyWhenClipped portal>
            <button
              type="button"
              className="acp-sidebar-heading"
              aria-expanded={listExpanded}
              aria-controls={paneId}
              aria-disabled={listClipped || undefined}
              onClick={() => {
                if (!listClipped) setExpanded(prev => !prev)
              }}
            >
              <span className="acp-sidebar-label-group">
                <span className="acp-sidebar-title">{title}</span>
                <span
                  className="acp-sidebar-count"
                  data-active={hasLiveActivity ? '' : undefined}
                  aria-live="polite"
                >
                  {count > 0 ? count : ''}
                </span>
              </span>
              <span className="acp-sidebar-arrow" aria-hidden="true">
                <IconTriangleRightFillRegular size={16} />
              </span>
            </button>
          </Tooltip>
        </h2>
        <Tooltip label={t('newConversation')} side="right" delayMs={500} portal>
          <button
            type="button"
            className="acp-sidebar-action"
            aria-label={t('newConversation')}
            onClick={() => {
              void store.select(undefined)
              onOpenPanel()
            }}
          >
            <IconPlusOutlineRegular size={16} />
          </button>
        </Tooltip>
      </header>
      <div
        id={paneId}
        className="acp-sidebar-pane"
        ref={pane => { if (pane !== null) pane.inert = !listExpanded }}
      >
        <div className="acp-sidebar-clip">
          {conversations.length > 0 ? (
            <ul className="acp-sidebar-list" aria-labelledby={id}>
              {conversations.map(conv => {
                const selected = panelActive && conv.id === snapshot.activeId
                const rowTitle = conv.title.trim() === '' ? t('newConversation') : conv.title
                return (
                  <li key={conv.id}>
                    <button
                      type="button"
                      className="acp-sidebar-row"
                      data-active={selected ? 'true' : undefined}
                      aria-current={selected ? 'page' : undefined}
                      title={rowTitle}
                      onClick={() => {
                        void store.select(conv.id)
                        onOpenPanel()
                      }}
                    >
                      <span className="acp-sidebar-slot" aria-hidden="true">
                        <StateDot state={summaryDotState(conv)} size={6} />
                      </span>
                      <span className="acp-sidebar-row-title">{rowTitle}</span>
                      <span className="acp-sidebar-row-badge">{conv.profileLabel}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : null}
        </div>
      </div>
    </section>
  )
}
