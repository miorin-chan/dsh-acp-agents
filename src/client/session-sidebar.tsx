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

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import type { MainPanelId, UsePanelInfo } from '@deepseek-ai/dsh-client-ui-layout/client'
import {
  Button,
  IconAgentPresetOutlineRegular,
  IconPlusOutlineRegular,
  IconTriangleRightFillRegular,
  Input,
  Menu,
  Modal,
  StateDot,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConversationT, SessionT } from './locale.js'
import { buildConversationActionItems, summaryDotState } from './session-page.js'
import type { AcpSessionStore } from './session-store.js'
import { observeSidebarFooterSpace } from '@miorin/dsh-sidebar-anchors'

const PANEL_ID = 'acp-sessions' as MainPanelId
const REPEAT_GESTURE_RADIUS_PX = 4

const fallbackPanelInfo: UsePanelInfo = selector => selector({ activePanelId: PANEL_ID })
const fallbackTConv: ConversationT = ((key: string) => key) as ConversationT

interface SidebarContextMenuState {
  readonly conversationId: string
  readonly x: number
  readonly y: number
  readonly occurrence: number
}

interface SidebarDialogTarget {
  readonly id: string
  readonly title: string
}

/**
 * Direct SVG icon returned for `sidebar.panellist`. Must not wrap in an inline
 * `<span>`, matching DSH's own `TaskManagerIcon` so vertical alignment holds.
 */
export function AcpPanelIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return <IconAgentPresetOutlineRegular size={size} />
}

interface SidebarSectionProps {
  readonly store: AcpSessionStore
  readonly initialExpanded: boolean
  readonly onExpandedChange: (expanded: boolean) => void
  readonly t: SessionT
  readonly tConv?: ConversationT
  readonly usePanelInfo?: UsePanelInfo
  readonly onOpenPanel: () => void
  readonly onDismissOtherMenus?: () => void
}

/** Compact ACP sessions section rendered above Settings in the expanded left sidebar. */
export function AcpSidebarSection({
  store,
  initialExpanded,
  onExpandedChange,
  t,
  tConv = fallbackTConv,
  usePanelInfo,
  onOpenPanel,
  onDismissOtherMenus,
}: SidebarSectionProps) {
  const id = useId()
  const paneId = useId()
  const section = useRef<HTMLElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const [listClipped, setListClipped] = useState(false)
  const [expanded, setExpanded] = useState(initialExpanded)
  const [contextMenu, setContextMenu] = useState<SidebarContextMenuState | null>(null)
  const [renameTarget, setRenameTarget] = useState<SidebarDialogTarget | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<SidebarDialogTarget | null>(null)
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const panelActive = (usePanelInfo ?? fallbackPanelInfo)(info => info.activePanelId === PANEL_ID)
  const listExpanded = expanded && !listClipped

  useLayoutEffect(() => {
    if (snapshot.unavailable) return undefined
    if (section.current !== null) {
      return observeSidebarFooterSpace(section.current, setListClipped, {
        limitProperty: '--acp-sidebar-list-limit',
        headerSelector: '.acp-sidebar-header',
        listSelector: '.acp-sidebar-list',
        rowHeight: 32,
        labelBottom: 23,
      })
    }
    return undefined
  }, [snapshot.unavailable])

  useEffect(() => store.start(false), [store])

  const conversations = snapshot.state?.conversations ?? []
  const profiles = snapshot.state?.profiles ?? []
  const menuConv = contextMenu === null
    ? undefined
    : conversations.find(conv => conv.id === contextMenu.conversationId)

  useEffect(() => {
    if (contextMenu !== null && (!listExpanded || menuConv === undefined)) {
      setContextMenu(null)
    }
  }, [contextMenu, listExpanded, menuConv])

  useEffect(() => {
    if (contextMenu === null || typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
      return undefined
    }
    const onOutsideContextMenu = (event: MouseEvent): void => {
      const target = event.target
      if (typeof Node !== 'undefined' && target instanceof Node) {
        if (listRef.current?.contains(target) === true) return
        if (typeof Element !== 'undefined' && target instanceof Element && target.closest('[data-context-menu]') !== null) return
      }
      setContextMenu(null)
    }
    document.addEventListener('contextmenu', onOutsideContextMenu, true)
    return () => {
      document.removeEventListener('contextmenu', onOutsideContextMenu, true)
    }
  }, [contextMenu !== null])

  useEffect(() => {
    if (renameTarget === null) return
    const input = renameInputRef.current
    if (input !== null) {
      input.focus?.()
      input.select?.()
    }
  }, [renameTarget])

  if (snapshot.unavailable) return null

  const count = conversations.length
  const hasLiveActivity = conversations.some(conv =>
    conv.status === 'running' || conv.status === 'starting' || conv.pendingPermission,
  )
  const title = t('sidebarHeading')

  const openContextMenu = (
    conversationId: string,
    x: number,
    y: number,
    trigger: HTMLButtonElement | null,
  ): void => {
    onDismissOtherMenus?.()
    trigger?.focus?.({ preventScroll: true })
    menuTriggerRef.current = trigger
    setContextMenu(prev => {
      if (
        prev !== null
        && prev.conversationId === conversationId
        && Math.hypot(prev.x - x, prev.y - y) <= REPEAT_GESTURE_RADIUS_PX
      ) {
        return null
      }
      return {
        conversationId,
        x,
        y,
        occurrence: (prev?.occurrence ?? 0) + 1,
      }
    })
  }

  const handleRowContextMenu = (conversationId: string, event: ReactMouseEvent<HTMLButtonElement>): void => {
    if (event.defaultPrevented) return
    event.preventDefault()
    event.stopPropagation()
    const target = event.currentTarget
    const isKeyboardOrigin = event.clientX === 0 && event.clientY === 0
    const rect = isKeyboardOrigin ? target?.getBoundingClientRect?.() : undefined
    const x = rect?.left ?? event.clientX
    const y = rect?.bottom ?? event.clientY
    openContextMenu(conversationId, x, y, target ?? null)
  }

  const handleRowKeyDown = (conversationId: string, event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (
      event.defaultPrevented
      || event.repeat
      || event.nativeEvent?.isComposing
      || event.ctrlKey
      || event.altKey
      || event.metaKey
      || !(event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))
    ) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    const target = event.currentTarget
    const rect = target?.getBoundingClientRect?.()
    openContextMenu(conversationId, rect?.left ?? 0, rect?.bottom ?? 0, target ?? null)
  }

  const menuItems = menuConv === undefined
    ? []
    : buildConversationActionItems({
        conversation: menuConv,
        profileMissing: profiles.length > 0 && !profiles.some(profile => profile.id === menuConv.profileId),
        busy: snapshot.busyIds.includes(menuConv.id),
        sending: snapshot.sendingIds.includes(menuConv.id),
        t,
      })

  const commitRename = (): void => {
    if (renameTarget === null) return
    const trimmed = renameDraft.trim()
    const target = renameTarget
    setRenameTarget(null)
    if (trimmed !== '' && trimmed !== target.title.trim()) {
      void store.rename(trimmed, target.id)
    }
  }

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
                if (listClipped) return
                onExpandedChange(!expanded)
                setExpanded(!expanded)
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
            <ul ref={listRef} className="acp-sidebar-list" aria-labelledby={id}>
              {conversations.map(conv => {
                const selected = panelActive && conv.id === snapshot.activeId
                const menuOpen = contextMenu !== null && contextMenu.conversationId === conv.id
                const rowTitle = conv.title.trim() === '' ? t('newConversation') : conv.title
                return (
                  <li key={conv.id}>
                    <button
                      type="button"
                      className="acp-sidebar-row"
                      data-active={selected ? 'true' : undefined}
                      data-menu-open={menuOpen ? 'true' : undefined}
                      aria-current={selected ? 'page' : undefined}
                      title={rowTitle}
                      onClick={() => {
                        void store.select(conv.id)
                        onOpenPanel()
                      }}
                      onContextMenu={event => handleRowContextMenu(conv.id, event)}
                      onKeyDown={event => handleRowKeyDown(conv.id, event)}
                    >
                      <span className="acp-sidebar-slot" aria-hidden="true">
                        <StateDot state={summaryDotState(conv)} />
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

      {contextMenu !== null && menuConv !== undefined ? (
        <Menu
          key={contextMenu.occurrence}
          open
          contextual
          portal
          autoFocus
          anchor={null}
          anchorPoint={{ x: contextMenu.x, y: contextMenu.y }}
          returnFocus={() => menuTriggerRef.current}
          items={menuItems}
          onClose={() => setContextMenu(null)}
          onSelect={actionId => {
            const target = menuConv
            setContextMenu(null)
            if (actionId === 'rename') {
              setRenameTarget({ id: target.id, title: target.title })
              setRenameDraft(target.title)
            } else if (actionId === 'newSame') {
              void store.openHeroWith(target.profileId, target.cwd)
              onOpenPanel()
            } else if (actionId === 'wake') {
              void store.restart(false, target.id)
            } else if (actionId === 'disconnect') {
              void store.disconnect(target.id)
            } else if (actionId === 'delete') {
              setDeleteTarget({ id: target.id, title: target.title })
            }
          }}
        />
      ) : null}

      <Modal
        open={renameTarget !== null}
        onClose={() => setRenameTarget(null)}
        title={t('rename')}
        closeLabel={tConv('close')}
        footer={(
          <div className="acp-modal-footer">
            <Button variant="outline" size="sm" onClick={() => setRenameTarget(null)}>
              {tConv('cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={renameDraft.trim() === ''}
              onClick={commitRename}
            >
              {tConv('save')}
            </Button>
          </div>
        )}
      >
        <div className="acp-rename-form">
          <Input
            ref={renameInputRef}
            autoFocus
            value={renameDraft}
            maxLength={200}
            aria-label={t('rename')}
            onChange={event => setRenameDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent?.isComposing) {
                event.preventDefault()
                commitRename()
              } else if (event.key === 'Escape') {
                event.preventDefault()
                setRenameTarget(null)
              }
            }}
          />
        </div>
      </Modal>

      <Modal
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title={t('deleteConversation')}
        closeLabel={tConv('close')}
        tone="warning"
        footer={(
          <div className="acp-modal-footer">
            <Button variant="outline" size="sm" onClick={() => setDeleteTarget(null)}>
              {tConv('cancel')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="acp-danger"
              onClick={() => {
                const target = deleteTarget
                setDeleteTarget(null)
                if (target !== null) void store.remove(target.id)
              }}
            >
              {t('deleteConversation')}
            </Button>
          </div>
        )}
      >
        <div>{t('deleteConfirm')}</div>
      </Modal>
    </section>
  )
}
