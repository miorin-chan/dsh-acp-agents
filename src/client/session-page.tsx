/**
 * Main-stage ACP Sessions page registered into DSH's `main` slot.
 *
 * Provides a native-feeling full-stage experience: macOS-safe draggable header,
 * collapsible inner conversation drawer with search, centered Hero view for
 * starting new conversations directly with a prompt, full-width transcript with
 * native tool/diff/terminal cards, read-only resume/restart controls, rename &
 * delete modals, and floating rounded composer.
 *
 * @module @miorin/dsh-acp-agents/client/session-page
 */

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  Button,
  FishLogo,
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconEllipsisOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconNewChatOutlineRegular,
  IconPanelLeftOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  IconSendOutlineRegular,
  IconWarningOutlineRegular,
  Input,
  Menu,
  Modal,
  PathLabel,
  SegmentedControl,
  StateDot,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  AcpConversationSummary,
  AcpConversationView,
  AcpProfileView,
  AcpUsage,
} from '../lib/session-protocol.js'
import { AcpComposer } from './session-composer.js'
import { sessionStore } from './session-store.js'
import { AcpTranscript, type SessionT } from './session-transcript.js'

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
  const [drawerOpen, setDrawerOpen] = useState(true)
  const [query, setQuery] = useState('')
  const [actionsOpen, setActionsOpen] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameText, setRenameText] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)

  useEffect(() => sessionStore.start(true), [])

  const active = snapshot.active
  const conversations = snapshot.state?.conversations ?? []
  const profiles = snapshot.state?.profiles ?? []
  const defaultCwd = snapshot.state?.defaultCwd ?? ''
  const running = active?.status === 'running' || active?.status === 'starting'
  const cancelling = active !== undefined && (active.cancelling || snapshot.cancellingIds.includes(active.id))
  const readOnly = active !== undefined && !active.live

  const filteredConversations = useMemo(() => {
    const clean = query.trim().toLowerCase()
    if (clean === '') return conversations
    return conversations.filter(conv =>
      conv.title.toLowerCase().includes(clean)
      || conv.profileLabel.toLowerCase().includes(clean)
      || conv.cwd.toLowerCase().includes(clean),
    )
  }, [conversations, query])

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

  const usageText = formatUsage(active?.usage, t)

  return (
    <div className="acp-main">
      <header className="acp-main-header" data-window-drag="">
        <button
          type="button"
          className="acp-chip-btn"
          aria-label={t('toggleList')}
          title={t('toggleList')}
          aria-pressed={drawerOpen}
          onClick={() => setDrawerOpen(open => !open)}
        >
          <IconPanelLeftOutlineRegular size={16} />
        </button>

        <div className="acp-main-header-cluster">
          {active !== undefined ? <StateDot state={summaryDotState(active)} size={8} /> : null}
          <h1 className="acp-main-title" title={titleOf(active, t)}>{titleOf(active, t)}</h1>
          {active !== undefined ? <Tag tone="neutral">{active.profileLabel}</Tag> : null}
          {active !== undefined ? (
            <span className="acp-main-cwd">
              <PathLabel path={active.cwd} />
            </span>
          ) : null}
          {usageText !== undefined ? <span className="acp-main-usage">{usageText}</span> : null}
        </div>

        <div className="acp-main-header-actions">
          <Button
            variant="ghost"
            size="sm"
            aria-label={t('newConversation')}
            title={t('newConversation')}
            icon={<IconNewChatOutlineRegular size={15} />}
            onClick={() => { void sessionStore.select(undefined) }}
          >
            {t('newShort')}
          </Button>
          {active !== undefined ? (
            <Menu
              open={actionsOpen}
              onClose={() => setActionsOpen(false)}
              portal
              align="end"
              items={actionItems}
              onSelect={id => {
                setActionsOpen(false)
                if (id === 'rename') {
                  setRenameText(active.title)
                  setRenameOpen(true)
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
                  aria-label={t('more')}
                  title={t('more')}
                  aria-haspopup="menu"
                  aria-expanded={actionsOpen}
                  icon={<IconEllipsisOutlineRegular size={16} />}
                  onClick={() => setActionsOpen(open => !open)}
                />
              )}
            />
          ) : null}
        </div>
      </header>

      <div className="acp-main-body">
        {drawerOpen ? (
          <aside className="acp-drawer" aria-label={t('sidebarHeading')}>
            <div className="acp-drawer-top">
              <Button
                variant="outline"
                size="sm"
                icon={<IconNewChatOutlineRegular size={14} />}
                onClick={() => { void sessionStore.select(undefined) }}
              >
                {t('newConversation')}
              </Button>
              <Input
                value={query}
                onChange={event => setQuery(event.target.value)}
                placeholder={t('searchPlaceholder')}
                aria-label={t('searchPlaceholder')}
                icon={<IconSearchOutlineRegular size={14} />}
              />
            </div>
            <div className="acp-drawer-list">
              {filteredConversations.length === 0 ? (
                <div className="acp-drawer-empty">
                  {conversations.length === 0 ? t('noConversations') : t('noMatches')}
                </div>
              ) : filteredConversations.map(conv => (
                <button
                  key={conv.id}
                  type="button"
                  className="acp-drawer-row"
                  data-active={conv.id === snapshot.activeId}
                  onClick={() => { void sessionStore.select(conv.id) }}
                >
                  <span className="acp-drawer-slot" aria-hidden="true">
                    <StateDot state={summaryDotState(conv)} size={6} />
                  </span>
                  <span className="acp-drawer-row-body">
                    <span className="acp-drawer-row-title">{titleOf(conv, t)}</span>
                    <span className="acp-drawer-row-meta">{conv.profileLabel}</span>
                  </span>
                </button>
              ))}
            </div>
          </aside>
        ) : null}

        <main className="acp-stage">
          {snapshot.error !== undefined ? (
            <div className="acp-error-banner" role="alert">
              <IconWarningOutlineRegular size={15} />
              <span className="acp-grow">{snapshot.error}</span>
              <Button
                variant="ghost"
                size="sm"
                aria-label={t('dismiss')}
                title={t('dismiss')}
                icon={<IconCloseOutlineRegular size={12} />}
                onClick={() => sessionStore.clearError()}
              />
            </div>
          ) : null}

          {!snapshot.loaded ? (
            <div className="acp-loading-row">
              <span className="acp-spinner" />
              <span>{t('loading')}</span>
            </div>
          ) : snapshot.activeId === undefined ? (
            <HeroNewSession
              profiles={profiles}
              defaultCwd={defaultCwd}
              draft={snapshot.heroDraft}
              creating={snapshot.busy}
              pickDirectory={pickDirectory}
              t={t}
              onDraftChange={text => sessionStore.setHeroDraft(text)}
              onCreate={(profileId, cwd, title, initialPrompt) => {
                void sessionStore.create(profileId, cwd, title, initialPrompt)
              }}
            />
          ) : active === undefined ? (
            <div className="acp-loading-row">
              <span className="acp-spinner" />
              <span>{t('loading')}</span>
            </div>
          ) : (
            <>
              <AcpTranscript
                conversation={active}
                t={t}
                answeringPermissions={snapshot.answeringPermissions}
                onPermission={(requestId, optionId) => {
                  void sessionStore.answerPermission(requestId, optionId)
                }}
              />
              {active.status === 'starting' || snapshot.busy ? (
                <div className="acp-loading-row" role="status">
                  <span className="acp-spinner" />
                  <span>{t('creating')}</span>
                </div>
              ) : readOnly ? (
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
                  t={t}
                />
              )}
            </>
          )}
        </main>
      </div>

      <Modal
        open={renameOpen}
        onClose={() => setRenameOpen(false)}
        title={t('renameTitle')}
        closeLabel={t('close')}
        footer={(
          <div className="acp-modal-footer">
            <Button variant="outline" size="sm" onClick={() => setRenameOpen(false)}>{t('cancel')}</Button>
            <Button
              variant="primary"
              size="sm"
              disabled={renameText.trim() === ''}
              onClick={() => {
                setRenameOpen(false)
                void sessionStore.rename(renameText)
              }}
            >
              {t('save')}
            </Button>
          </div>
        )}
      >
        <div className="acp-form">
          <Input
            value={renameText}
            onChange={event => setRenameText(event.target.value)}
            maxLength={200}
            data-modal-autofocus
            onKeyDown={event => {
              if (event.key === 'Enter' && renameText.trim() !== '') {
                event.preventDefault()
                setRenameOpen(false)
                void sessionStore.rename(renameText)
              }
            }}
          />
        </div>
      </Modal>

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
  profiles,
  defaultCwd,
  draft,
  creating,
  pickDirectory,
  t,
  onDraftChange,
  onCreate,
}: {
  readonly profiles: readonly AcpProfileView[]
  readonly defaultCwd: string
  readonly draft: string
  readonly creating: boolean
  readonly pickDirectory?: () => Promise<string | null>
  readonly t: SessionT
  readonly onDraftChange: (text: string) => void
  readonly onCreate: (profileId: string, cwd: string, title?: string, initialPrompt?: string) => void
}) {
  const id = useId()
  const [profileId, setProfileId] = useState(profiles[0]?.id ?? '')
  const [cwd, setCwd] = useState(defaultCwd)
  const [title, setTitle] = useState('')
  const [picking, setPicking] = useState(false)
  const [profileMenuOpen, setProfileMenuOpen] = useState(false)
  const areaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (profileId === '' || !profiles.some(p => p.id === profileId)) {
      setProfileId(profiles[0]?.id ?? '')
    }
  }, [profiles, profileId])

  useEffect(() => {
    if (cwd === '' && defaultCwd !== '') setCwd(defaultCwd)
  }, [defaultCwd, cwd])

  useEffect(() => {
    const element = areaRef.current
    if (element === null) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 180)}px`
  }, [draft])

  const selectedProfile = profiles.find(p => p.id === profileId) ?? profiles[0]
  const canSubmit = selectedProfile !== undefined && cwd.trim() !== '' && !creating

  const launch = (withPrompt: boolean): void => {
    if (!canSubmit || selectedProfile === undefined) return
    if (withPrompt && draft.trim() === '') return
    onCreate(selectedProfile.id, cwd.trim(), title, withPrompt ? draft.trim() : undefined)
  }

  return (
    <div className="acp-hero">
      <div className="acp-hero-stack">
        <div className="acp-hero-headline">
          <FishLogo size={26} />
          <span>{t('heroTitle')}</span>
        </div>
        <div className="acp-hero-subtitle">{t('heroHint')}</div>

        {profiles.length === 0 ? (
          <div className="acp-loading-row">{t('noProfiles')}</div>
        ) : (
          <>
            <div className="acp-hero-controls">
              {profiles.length === 1 ? (
                <Tag tone="neutral">{profiles[0]!.label}</Tag>
              ) : profiles.length <= 3 ? (
                <SegmentedControl
                  id={`${id}-profile`}
                  label={t('profile')}
                  value={selectedProfile?.id ?? ''}
                  options={profiles.map(p => ({ value: p.id, label: p.label }))}
                  onChange={setProfileId}
                  disabled={creating}
                />
              ) : (
                <Menu
                  open={profileMenuOpen}
                  onClose={() => setProfileMenuOpen(false)}
                  portal
                  selectedId={selectedProfile?.id}
                  items={profiles.map(p => ({ id: p.id, label: p.label }))}
                  onSelect={next => {
                    setProfileMenuOpen(false)
                    setProfileId(next)
                  }}
                  anchor={(
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={creating}
                      onClick={() => setProfileMenuOpen(open => !open)}
                    >
                      {selectedProfile?.label ?? t('profile')}
                      <IconChevronDownOutlineRegular size={12} />
                    </Button>
                  )}
                />
              )}
            </div>

            <div className="acp-hero-cwd-row">
              <div className="acp-hero-cwd-input">
                <Input
                  value={cwd}
                  disabled={creating || picking}
                  placeholder={t('workingDirectory')}
                  aria-label={t('workingDirectory')}
                  icon={<IconFolderOpenOutlineRegular size={14} />}
                  onChange={event => setCwd(event.target.value)}
                  spellCheck={false}
                />
              </div>
              {pickDirectory !== undefined ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={creating || picking}
                  onClick={() => {
                    setPicking(true)
                    void pickDirectory().then(next => {
                      if (next !== null) setCwd(next)
                    }).catch(() => {}).finally(() => setPicking(false))
                  }}
                >
                  {t('chooseDirectory')}
                </Button>
              ) : null}
              <div className="acp-hero-title-input">
                <Input
                  value={title}
                  disabled={creating}
                  placeholder={t('conversationTitle')}
                  aria-label={t('conversationTitle')}
                  onChange={event => setTitle(event.target.value)}
                  maxLength={200}
                />
              </div>
            </div>

            <div className="acp-composer-card">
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
              <div className="acp-composer-row">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!canSubmit}
                  onClick={() => launch(false)}
                >
                  {t('startBlank')}
                </Button>
                <span className="acp-grow" />
                {creating ? (
                  <div className="acp-loading-row">
                    <span className="acp-spinner" />
                    <span>{t('creating')}</span>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="acp-send"
                    aria-label={t('send')}
                    title={t('send')}
                    disabled={!canSubmit || draft.trim() === ''}
                    onClick={() => launch(true)}
                  >
                    <IconSendOutlineRegular size={14} />
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
