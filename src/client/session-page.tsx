/**
 * Main-stage ACP Sessions page registered into DSH's `main` slot.
 *
 * Mirrors DeepSeek Harness's native `ConversationRoot`, `ConversationHeader`,
 * `HeroShell`, `InputBar`, `ApprovalPanel`, and `TodoPanel` structure:
 * - Single-column layout without a duplicate inner sidebar (conversation list
 *   lives in `AcpSidebarSection` plus a lightweight breadcrumb switcher for
 *   collapsed-sidebar use)
 * - Borderless header on the blank Hero phase, breadcrumb + click-to-edit
 *   `InlineEditor` title on active conversations
 * - Native `Toast` banners anchored to the composer card for transient errors
 * - Sticky composer stack holding `AcpApprovalDock`, `AcpPlanDock`, and the
 *   floating rounded `AcpComposer`
 *
 * @module @miorin/dsh-acp-agents/client/session-page
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import {
  Button,
  FishLogo,
  IconAgentPresetOutlineRegular,
  IconChevronDownOutlineRegular,
  IconEllipsisOutlineRegular,
  IconFlatListOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconLoadingOutlineRegular,
  IconNewChatOutlineRegular,
  IconRefreshOutlineRegular,
  IconSendOutlineRegular,
  IconWarningOutlineRegular,
  InlineEditor,
  Menu,
  Modal,
  PathLabel,
  StateDot,
  Tag,
  TextShimmer,
  Toast,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  AcpConversationSummary,
  AcpConversationView,
  AcpPermissionEntry,
  AcpPlanEntry,
  AcpProfileView,
  AcpUsage,
} from '../lib/session-protocol.js'
import { AcpComposer } from './session-composer.js'
import { AcpApprovalDock, AcpPlanDock } from './session-docks.js'
import { sessionStore } from './session-store.js'
import { workspaceLabel } from './session-tool-view.js'
import { AcpTranscript, buildDiffLabels, type SessionT } from './session-transcript.js'

interface PageProps {
  readonly t: SessionT
  readonly pickDirectory?: () => Promise<string | null>
}

export function summaryDotState(conv: AcpConversationSummary): 'done' | 'warning' | 'ongoing' | 'error' | 'idle' {
  if (conv.pendingPermission) return 'warning'
  if (conv.status === 'running' || conv.status === 'starting') return 'ongoing'
  if (conv.status === 'error') return 'error'
  if (conv.live && conv.status === 'idle') return 'done'
  return 'idle'
}

function titleOf(conv: AcpConversationSummary | AcpConversationView | undefined, t: SessionT): string {
  if (conv === undefined) return t('title')
  return conv.title.trim() === '' ? t('newConversation') : conv.title
}

function formatUsage(usage: AcpUsage | undefined, t: SessionT): string | undefined {
  if (usage === undefined || usage.used === undefined) return undefined
  const base = usage.size !== undefined
    ? t('tokensLimit', { used: usage.used, size: usage.size })
    : t('tokens', { used: usage.used })
  if (usage.cost !== undefined) {
    return `${base} · ${usage.cost.amount.toFixed(4)} ${usage.cost.currency}`
  }
  return base
}

/** Main-stage global panel for interactive ACP sessions. */
export function AcpMainPage({ t, pickDirectory }: PageProps) {
  const snapshot = useSyncExternalStore(sessionStore.subscribe, sessionStore.getSnapshot)
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [actionsOpen, setActionsOpen] = useState(false)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [atBottom, setAtBottom] = useState(true)

  const bodyRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const composerCardRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const titleEditDoneRef = useRef(false)

  useEffect(() => sessionStore.start(true), [])

  const active = snapshot.active
  const conversations = snapshot.state?.conversations ?? []
  const profiles = snapshot.state?.profiles ?? []
  const defaultCwd = snapshot.state?.defaultCwd ?? ''
  const phase: 'loading' | 'hero' | 'active' = !snapshot.loaded
    ? 'loading'
    : snapshot.activeId === undefined
      ? 'hero'
      : active === undefined
        ? 'loading'
        : 'active'

  const running = active?.status === 'running' || active?.status === 'starting'
  const cancelling = active !== undefined && (active.cancelling || snapshot.cancellingIds.includes(active.id))
  const readOnly = active !== undefined && !active.live

  useEffect(() => {
    setEditingTitle(false)
    setActionsOpen(false)
    setSwitcherOpen(false)
  }, [snapshot.activeId])

  useEffect(() => {
    stickRef.current = true
    setAtBottom(true)
    const element = scrollRef.current
    if (element !== null && active !== undefined) {
      element.scrollTop = element.scrollHeight
    }
  }, [active?.id])

  useEffect(() => {
    const element = scrollRef.current
    if (element === null || active === undefined || !stickRef.current) return
    element.scrollTop = element.scrollHeight
  }, [active?.revision, active?.id])

  const diffLabels = useMemo(() => buildDiffLabels(t), [t])

  const pendingPermissions = useMemo<readonly AcpPermissionEntry[]>(() => (
    active?.entries.filter((entry): entry is AcpPermissionEntry =>
      entry.kind === 'permission' && entry.status === 'pending',
    ) ?? []
  ), [active])

  const latestPlan = useMemo<AcpPlanEntry | undefined>(() => {
    if (active === undefined) return undefined
    for (let index = active.entries.length - 1; index >= 0; index -= 1) {
      const entry = active.entries[index]
      if (entry?.kind === 'plan') return entry
    }
    return undefined
  }, [active])

  const switcherItems = useMemo<MenuEntry[]>(() => {
    const items: MenuEntry[] = conversations.map(conv => ({
      id: conv.id,
      label: `${titleOf(conv, t)} · ${conv.profileLabel}`,
    }))
    if (phase === 'active') {
      if (items.length > 0) items.push({ type: 'separator', id: 'sep-switch-new' })
      items.push({ id: '__new__', label: t('newConversation') })
    }
    return items
  }, [conversations, phase, t])

  const actionItems: MenuEntry[] = active === undefined
    ? []
    : [
        { id: 'rename', label: t('rename') },
        { type: 'separator', id: 'sep-1' },
        { id: 'resume', label: t('resume'), disabled: running || snapshot.busy },
        { id: 'fresh', label: t('restartFresh'), disabled: running || snapshot.busy },
        { id: 'close', label: t('close'), disabled: !active.live },
        { type: 'separator', id: 'sep-2' },
        { id: 'delete', label: t('deleteConversation'), danger: true },
      ]

  const beginRename = (): void => {
    if (active === undefined) return
    titleEditDoneRef.current = false
    setTitleDraft(active.title)
    setEditingTitle(true)
  }

  const cancelRename = (): void => {
    titleEditDoneRef.current = true
    setEditingTitle(false)
  }

  const commitTitle = (): void => {
    if (titleEditDoneRef.current || !editingTitle || active === undefined) return
    titleEditDoneRef.current = true
    setEditingTitle(false)
    const trimmed = titleDraft.trim()
    if (trimmed !== '' && trimmed !== active.title.trim()) {
      void sessionStore.rename(trimmed, active.id)
    }
  }

  const scrollToBottom = (): void => {
    const element = scrollRef.current
    if (element === null) return
    stickRef.current = true
    setAtBottom(true)
    element.scrollTop = element.scrollHeight
  }

  const usageText = formatUsage(active?.usage, t)

  return (
    <div className="acp-main" data-phase={phase}>
      <header
        className={phase === 'hero' ? 'acp-main-header acp-main-header-blank' : 'acp-main-header'}
        data-window-drag=""
      >
        <div className="acp-title-row">
          {phase === 'active' && active !== undefined ? (
            <>
              <div className="acp-title-cluster">
                <div className="acp-crumbs">
                  <Menu
                    open={switcherOpen}
                    onClose={() => setSwitcherOpen(false)}
                    portal
                    align="start"
                    selectedId={active.id}
                    items={switcherItems}
                    onSelect={next => {
                      setSwitcherOpen(false)
                      void sessionStore.select(next === '__new__' ? undefined : next)
                    }}
                    anchor={(
                      <button
                        type="button"
                        className="acp-crumb"
                        aria-haspopup="menu"
                        aria-expanded={switcherOpen}
                        onClick={() => setSwitcherOpen(open => !open)}
                      >
                        {t('title')}
                      </button>
                    )}
                  />
                  <span className="acp-crumb-sep" aria-hidden="true">/</span>
                  {editingTitle ? (
                    <div className="acp-title-editor" onBlur={commitTitle}>
                      <InlineEditor
                        value={titleDraft}
                        label={t('rename')}
                        onChange={setTitleDraft}
                        onSave={commitTitle}
                        onCancel={cancelRename}
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="acp-crumb acp-crumb-current acp-main-title"
                      title={titleOf(active, t)}
                      onClick={beginRename}
                    >
                      <StateDot state={summaryDotState(active)} size={7} />
                      <span className="acp-main-title-text">{titleOf(active, t)}</span>
                    </button>
                  )}
                </div>
                <Tag tone="neutral">{active.profileLabel}</Tag>
                <span className="acp-main-cwd">
                  <PathLabel path={active.cwd} />
                </span>
                {usageText !== undefined ? <span className="acp-main-usage">{usageText}</span> : null}
              </div>

              <div className="acp-header-utilities">
                <Button
                  variant="ghost"
                  size="sm"
                  className="acp-header-menu-btn"
                  aria-label={t('newConversation')}
                  title={t('newConversation')}
                  icon={<IconNewChatOutlineRegular size={15} />}
                  onClick={() => { void sessionStore.select(undefined) }}
                />
                <Menu
                  open={actionsOpen}
                  onClose={() => setActionsOpen(false)}
                  portal
                  align="end"
                  items={actionItems}
                  onSelect={id => {
                    setActionsOpen(false)
                    if (id === 'rename') {
                      beginRename()
                    } else if (id === 'resume') {
                      void sessionStore.restart(false)
                    } else if (id === 'fresh') {
                      void sessionStore.restart(true)
                    } else if (id === 'close') {
                      void sessionStore.close()
                    } else if (id === 'delete') {
                      setConfirmDelete(true)
                    }
                  }}
                  anchor={(
                    <Button
                      variant="ghost"
                      size="sm"
                      className="acp-header-menu-btn"
                      aria-label={t('more')}
                      title={t('more')}
                      aria-haspopup="menu"
                      aria-expanded={actionsOpen}
                      icon={<IconEllipsisOutlineRegular size={15} />}
                      onClick={() => setActionsOpen(open => !open)}
                    />
                  )}
                />
              </div>
            </>
          ) : (
            <div className="acp-header-utilities acp-header-corner-only">
              {conversations.length > 0 ? (
                <Menu
                  open={switcherOpen}
                  onClose={() => setSwitcherOpen(false)}
                  portal
                  align="end"
                  items={switcherItems}
                  onSelect={next => {
                    setSwitcherOpen(false)
                    void sessionStore.select(next === '__new__' ? undefined : next)
                  }}
                  anchor={(
                    <Button
                      variant="ghost"
                      size="sm"
                      className="acp-header-menu-btn"
                      aria-label={t('switchSession')}
                      title={t('switchSession')}
                      aria-haspopup="menu"
                      aria-expanded={switcherOpen}
                      icon={<IconFlatListOutlineRegular size={15} />}
                      onClick={() => setSwitcherOpen(open => !open)}
                    />
                  )}
                />
              ) : null}
            </div>
          )}
        </div>
      </header>

      {snapshot.error !== undefined && snapshot.error !== '' ? (
        <Toast
          key={snapshot.errorSeq}
          text={snapshot.error}
          icon={<IconWarningOutlineRegular size={15} />}
          anchor={composerCardRef.current ?? bodyRef.current}
          holdMs={5000}
          actions={snapshot.state === undefined ? [{
            label: t('retry'),
            onClick: () => {
              sessionStore.clearError()
              void sessionStore.refresh()
            },
          }] : undefined}
          onDone={() => sessionStore.clearError()}
        />
      ) : null}

      <div className="acp-body" ref={bodyRef}>
        <div
          className="acp-scroll-body"
          ref={scrollRef}
          onScroll={() => {
            const element = scrollRef.current
            if (element === null || phase !== 'active') return
            const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 80
            stickRef.current = nearBottom
            setAtBottom(nearBottom)
          }}
        >
          {phase === 'loading' ? (
            <div className="acp-loading-stage" role="status">
              <div className="acp-loading-row">
                <IconLoadingOutlineRegular size={15} className="acp-spin-icon" />
                <TextShimmer active>{t('loading')}</TextShimmer>
              </div>
            </div>
          ) : phase === 'hero' ? (
            <HeroNewSession
              conversations={conversations}
              profiles={profiles}
              defaultCwd={defaultCwd}
              draft={snapshot.heroDraft}
              creating={snapshot.busy}
              cardRef={composerCardRef}
              pickDirectory={pickDirectory}
              t={t}
              onDraftChange={text => sessionStore.setHeroDraft(text)}
              onCreate={(profileId, cwd, initialPrompt) => {
                void sessionStore.create(profileId, cwd, undefined, initialPrompt)
              }}
            />
          ) : active !== undefined ? (
            <>
              <div className="acp-view-area">
                <AcpTranscript
                  conversation={active}
                  t={t}
                  hasPendingPermission={pendingPermissions.length > 0}
                />
              </div>

              <div className="acp-composer-seat">
                {!atBottom ? (
                  <div className="acp-to-bottom-slot">
                    <button
                      type="button"
                      className="acp-to-bottom"
                      aria-label={t('scrollToBottom')}
                      title={t('scrollToBottom')}
                      onClick={scrollToBottom}
                    >
                      <IconChevronDownOutlineRegular size={16} />
                    </button>
                  </div>
                ) : null}

                <div className="acp-composer-stack">
                  {pendingPermissions.length > 0 ? (
                    <AcpApprovalDock
                      pending={pendingPermissions}
                      answeringPermissions={snapshot.answeringPermissions}
                      labels={{ diff: diffLabels, copy: t('copy'), copied: t('copied') }}
                      onAnswer={(requestId, optionId) => {
                        void sessionStore.answerPermission(requestId, optionId)
                      }}
                      t={t}
                    />
                  ) : null}

                  {latestPlan !== undefined && latestPlan.entries.length > 0 ? (
                    <AcpPlanDock conversationId={active.id} plan={latestPlan} t={t} />
                  ) : null}

                  {active.status === 'starting' || snapshot.busy ? (
                    <div className="acp-readonly-wrap">
                      <div className="acp-readonly-banner" role="status">
                        <span className="acp-loading-row">
                          <IconLoadingOutlineRegular size={14} className="acp-spin-icon" />
                          <TextShimmer active>{t('creating')}</TextShimmer>
                        </span>
                      </div>
                    </div>
                  ) : readOnly ? (
                    <div className="acp-readonly-wrap">
                      <div className="acp-readonly-banner">
                        <span>{active.status === 'closed' ? t('closedHint') : t('restartHint')}</span>
                        <div className="acp-readonly-actions">
                          <Button
                            variant="primary"
                            size="sm"
                            icon={<IconRefreshOutlineRegular size={13} />}
                            onClick={() => { void sessionStore.restart(false) }}
                          >
                            {t('resume')}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => { void sessionStore.restart(true) }}
                          >
                            {t('restartFresh')}
                          </Button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <AcpComposer
                      conversation={active}
                      draft={snapshot.drafts[active.id] ?? ''}
                      onDraftChange={text => sessionStore.setDraft(active.id, text)}
                      sending={snapshot.sending}
                      cancelling={cancelling}
                      onSend={text => { void sessionStore.send(text) }}
                      onStop={() => { void sessionStore.cancel() }}
                      onConfig={(optionId, value) => { void sessionStore.setConfig(optionId, value) }}
                      cardRef={composerCardRef}
                      t={t}
                    />
                  )}
                </div>
              </div>
            </>
          ) : null}
        </div>
      </div>

      <Modal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={t('deleteConversation')}
        closeLabel={t('close')}
        tone="warning"
        footer={(
          <div className="acp-modal-footer">
            <Button variant="outline" size="sm" onClick={() => setConfirmDelete(false)}>{t('cancel')}</Button>
            <Button
              variant="outline"
              size="sm"
              className="acp-danger"
              onClick={() => {
                setConfirmDelete(false)
                void sessionStore.remove()
              }}
            >
              {t('deleteConversation')}
            </Button>
          </div>
        )}
      >
        <div>{t('deleteConfirm')}</div>
      </Modal>
    </div>
  )
}

function HeroNewSession({
  conversations,
  profiles,
  defaultCwd,
  draft,
  creating,
  cardRef,
  pickDirectory,
  t,
  onDraftChange,
  onCreate,
}: {
  readonly conversations: readonly AcpConversationSummary[]
  readonly profiles: readonly AcpProfileView[]
  readonly defaultCwd: string
  readonly draft: string
  readonly creating: boolean
  readonly cardRef: RefObject<HTMLDivElement>
  readonly pickDirectory?: () => Promise<string | null>
  readonly t: SessionT
  readonly onDraftChange: (text: string) => void
  readonly onCreate: (profileId: string, cwd: string, initialPrompt?: string) => void
}) {
  const [profileId, setProfileId] = useState(profiles[0]?.id ?? '')
  const [cwd, setCwd] = useState(defaultCwd)
  const [picking, setPicking] = useState(false)
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false)
  const [profileMenuOpen, setProfileMenuOpen] = useState(false)
  const [pathModalOpen, setPathModalOpen] = useState(false)
  const [pathDraft, setPathDraft] = useState('')
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const cwdEditedRef = useRef(false)

  useEffect(() => {
    if (profileId === '' || !profiles.some(p => p.id === profileId)) {
      setProfileId(profiles[0]?.id ?? '')
    }
  }, [profiles, profileId])

  useEffect(() => {
    if (!cwdEditedRef.current && defaultCwd !== '' && cwd !== defaultCwd) {
      setCwd(defaultCwd)
    }
  }, [defaultCwd, cwd])

  useEffect(() => {
    const element = areaRef.current
    if (element === null) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 336)}px`
  }, [draft])

  const selectedProfile = profiles.find(p => p.id === profileId) ?? profiles[0]
  const cleanCwd = cwd.trim()
  const canSubmit = selectedProfile !== undefined && cleanCwd !== '' && !creating

  const workspaceItems = useMemo<MenuEntry[]>(() => {
    const recent = [...new Set([defaultCwd, ...conversations.map(c => c.cwd), cwd]
      .map(value => value.trim())
      .filter(value => value !== ''))]
    const items: MenuEntry[] = []
    if (recent.length > 0) {
      items.push({ type: 'label', id: 'ws-recent-label', text: t('recentWorkspaces') })
      for (const path of recent) {
        items.push({ id: `path:${path}`, label: path })
      }
      items.push({ type: 'separator', id: 'ws-sep' })
    }
    if (pickDirectory !== undefined) {
      items.push({ id: '__choose__', label: t('chooseDirectory') })
    }
    items.push({ id: '__enter__', label: t('enterPath') })
    return items
  }, [conversations, cwd, defaultCwd, pickDirectory, t])

  const launch = (withPrompt: boolean): void => {
    if (!canSubmit || selectedProfile === undefined) return
    if (withPrompt && draft.trim() === '') return
    onCreate(selectedProfile.id, cleanCwd, withPrompt ? draft.trim() : undefined)
  }

  const applyCustomPath = (): void => {
    const next = pathDraft.trim()
    if (next !== '') {
      cwdEditedRef.current = true
      setCwd(next)
    }
    setPathModalOpen(false)
  }

  return (
    <div className="acp-hero">
      <div className="acp-composer-hero-stack">
        <div className="acp-hero-headline">
          <span className="acp-fish-hitbox">
            <FishLogo size={32} className="acp-fish" />
          </span>
          <span className="acp-hero-title-group">
            <span>{t('heroTitle')}</span>
            <span className="acp-hero-badge">ACP</span>
          </span>
        </div>

        {profiles.length === 0 ? (
          <div className="acp-loading-row">{t('noProfiles')}</div>
        ) : (
          <div className="acp-hero-body">
            <div className="acp-hero-workspace-row">
              <Menu
                open={workspaceMenuOpen}
                onClose={() => setWorkspaceMenuOpen(false)}
                portal
                align="start"
                selectedId={cleanCwd !== '' ? `path:${cleanCwd}` : undefined}
                items={workspaceItems}
                onSelect={id => {
                  setWorkspaceMenuOpen(false)
                  if (id.startsWith('path:')) {
                    cwdEditedRef.current = true
                    setCwd(id.slice('path:'.length))
                  } else if (id === '__choose__' && pickDirectory !== undefined) {
                    setPicking(true)
                    void pickDirectory().then(next => {
                      if (next !== null && next.trim() !== '') {
                        cwdEditedRef.current = true
                        setCwd(next)
                      }
                    }).catch(() => {}).finally(() => setPicking(false))
                  } else if (id === '__enter__') {
                    setPathDraft(cwd)
                    setPathModalOpen(true)
                  }
                }}
                anchor={(
                  <button
                    type="button"
                    className="acp-hero-workspace"
                    disabled={creating || picking}
                    aria-label={t('chooseWorkspace')}
                    aria-haspopup="menu"
                    aria-expanded={workspaceMenuOpen}
                    title={cleanCwd !== '' ? cleanCwd : t('chooseWorkspace')}
                    onClick={() => setWorkspaceMenuOpen(open => !open)}
                  >
                    {cleanCwd === ''
                      ? <IconFolderCloseRegular className="acp-hero-folder" size={16} />
                      : <IconFolderOpenRegular className="acp-hero-folder" size={16} />}
                    <span className="acp-hero-workspace-label">
                      {cleanCwd !== '' ? workspaceLabel(cleanCwd) : t('chooseWorkspace')}
                    </span>
                    <IconChevronDownOutlineRegular className="acp-hero-chevron" size={12} />
                  </button>
                )}
              />

              <div className="acp-hero-options">
                {profiles.length === 1 ? (
                  <span className="acp-hero-profile-static" title={profiles[0]!.label}>
                    <IconAgentPresetOutlineRegular className="acp-hero-folder" size={15} />
                    <span className="acp-hero-workspace-label">{profiles[0]!.label}</span>
                  </span>
                ) : (
                  <Menu
                    open={profileMenuOpen}
                    onClose={() => setProfileMenuOpen(false)}
                    portal
                    align="end"
                    selectedId={selectedProfile?.id}
                    items={profiles.map(p => ({ id: p.id, label: p.label }))}
                    onSelect={next => {
                      setProfileMenuOpen(false)
                      setProfileId(next)
                    }}
                    anchor={(
                      <button
                        type="button"
                        className="acp-hero-workspace"
                        disabled={creating}
                        aria-label={t('profile')}
                        aria-haspopup="menu"
                        aria-expanded={profileMenuOpen}
                        onClick={() => setProfileMenuOpen(open => !open)}
                      >
                        <IconAgentPresetOutlineRegular className="acp-hero-folder" size={15} />
                        <span className="acp-hero-workspace-label">
                          {selectedProfile?.label ?? t('profile')}
                        </span>
                        <IconChevronDownOutlineRegular className="acp-hero-chevron" size={12} />
                      </button>
                    )}
                  />
                )}
              </div>
            </div>

            <div className="acp-composer-card acp-composer-hero" ref={cardRef}>
              <div className="acp-composer-scroll">
                <textarea
                  ref={areaRef}
                  rows={2}
                  value={draft}
                  disabled={creating}
                  placeholder={t('heroPlaceholder', { agent: selectedProfile?.label ?? t('agent') })}
                  aria-label={t('heroPlaceholder', { agent: selectedProfile?.label ?? t('agent') })}
                  onChange={event => onDraftChange(event.target.value)}
                  onKeyDown={event => {
                    if (event.key !== 'Enter' || event.shiftKey) return
                    if (event.nativeEvent.isComposing) return
                    event.preventDefault()
                    launch(true)
                  }}
                />
              </div>
              <div className="acp-composer-row">
                <button
                  type="button"
                  className="acp-chip-btn"
                  disabled={!canSubmit}
                  onClick={() => launch(false)}
                >
                  <span className="acp-chip-label">{t('startBlank')}</span>
                </button>
                <span className="acp-grow" />
                <button
                  type="button"
                  className="acp-send"
                  data-sending={creating ? '' : undefined}
                  aria-label={creating ? t('creating') : t('send')}
                  title={creating ? t('creating') : t('send')}
                  disabled={!canSubmit || draft.trim() === ''}
                  onClick={() => launch(true)}
                >
                  {creating
                    ? <IconLoadingOutlineRegular size={16} className="acp-spin-icon" />
                    : <IconSendOutlineRegular size={16} />}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <Modal
        open={pathModalOpen}
        onClose={() => setPathModalOpen(false)}
        title={t('workingDirectory')}
        closeLabel={t('close')}
        footer={(
          <div className="acp-modal-footer">
            <Button variant="outline" size="sm" onClick={() => setPathModalOpen(false)}>{t('cancel')}</Button>
            <Button
              variant="primary"
              size="sm"
              className="acp-modal-action"
              disabled={pathDraft.trim() === ''}
              onClick={applyCustomPath}
            >
              {t('save')}
            </Button>
          </div>
        )}
      >
        <input
          type="text"
          className="acp-modal-input"
          value={pathDraft}
          placeholder={t('workingDirectory')}
          aria-label={t('workingDirectory')}
          spellCheck={false}
          data-modal-autofocus
          onChange={event => setPathDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && pathDraft.trim() !== '') {
              event.preventDefault()
              applyCustomPath()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              setPathModalOpen(false)
            }
          }}
        />
      </Modal>
    </div>
  )
}
