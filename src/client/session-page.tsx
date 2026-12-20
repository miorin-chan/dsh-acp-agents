/**
 * Main-stage ACP Sessions page registered into DSH's `main` slot.
 *
 * Mirrors DeepSeek Harness's native `ConversationRoot`, `ConversationHeader`,
 * `HeroShell`, `InputBar`, `ApprovalPanel`, `TodoPanel`, and `QueueDock`
 * structure while directly reusing DSH's built-in `'conversation'`/`'chat'`
 * copy, `workspace.picker` and `conversation.chat.reasoning.content` Component
 * Factories, optional `remote.speech` voice dictation, and the shared
 * `dsh.conversation.contentWidth` column-width preference.
 *
 * @module @miorin/dsh-acp-agents/client/session-page
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type Ref } from 'react'
import {
  Button,
  FishLogo,
  IconAgentPresetOutlineRegular,
  IconChevronDownOutlineRegular,
  IconCloseOutlineRegular,
  IconCopyOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineRegular,
  IconFlatListOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconInfoOutlineRegular,
  IconLoadingOutlineRegular,
  IconNewChatOutlineRegular,
  IconPlayOutlineRegular,
  IconRefreshOutlineRegular,
  IconSendOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningOutlineRegular,
  InlineEditor,
  Menu,
  Modal,
  SegmentedControl,
  StateDot,
  TextShimmer,
  Toast,
  Tooltip,
  writeClipboard,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { EmptyWorkspaceOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsRuntime, RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  AcpConfigValue,
  AcpConversationSummary,
  AcpConversationView,
  AcpPermissionEntry,
  AcpPlanEntry,
  AcpProfileView,
  AcpStagedSessionView,
} from '../lib/session-protocol.js'
import type { ChatT, ConversationT, SessionT } from './locale.js'
import {
  createPresentationRuntime,
  createSubmissionRuntime,
  type PresentationRuntime,
  type SubmissionRuntime,
} from './presentation-policy.js'
import { AcpComposer, AcpComposerRow } from './session-composer.js'
import { AcpApprovalDock, AcpPlanDock, AcpQueueDock } from './session-docks.js'
import { PermissionNotice } from './permission-review.js'
import { buildHandoff, type HandoffLevel } from '../lib/session-handoff.js'
import { SessionTabs, type SessionTab } from './session-tabs.js'
import type { AcpSessionStore, HandoffState } from './session-store.js'
import { workspaceLabel } from './session-tool-view.js'
import { AcpTranscript, buildDiffLabels } from './session-transcript.js'
import type { VoiceRuntime } from '@miorin/dsh-voice-dictation'
import { useVoiceInput } from './voice/voice-control.js'

/** Shared native localStorage key published by DSH `ConversationWidthControls`. */
const WIDTH_PREF_KEY = 'dsh.conversation.contentWidth'

type WorkspacePickId = NonNullable<EmptyWorkspaceOwnerProps['selectedId']>
type UseWorkspacesHook = PropsRuntime<'main'>['useWorkspaces']

interface WorkspaceItemView {
  readonly workspaceId: WorkspacePickId
  readonly title: string
  readonly path: string
}

interface WorkspaceListSnapshot {
  readonly items: readonly WorkspaceItemView[]
  readonly phase: 'pending' | 'ready'
}

const EMPTY_WORKSPACES: readonly WorkspaceItemView[] = []
const EMPTY_WORKSPACES_SNAPSHOT = {
  items: EMPTY_WORKSPACES,
  phase: 'ready',
} as unknown as Parameters<Parameters<UseWorkspacesHook>[0]>[0]
const fallbackWorkspaces: UseWorkspacesHook = selector => selector(EMPTY_WORKSPACES_SNAPSHOT)

function readWidthPreference(): number | null {
  try {
    const raw = localStorage.getItem(WIDTH_PREF_KEY)
    if (raw === null) return null
    const value = Number(raw)
    return Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

interface PageProps {
  readonly store: AcpSessionStore
  readonly openNativeSession: (id: SessionId, signal: AbortSignal) => Promise<boolean>
  readonly presentationRuntime?: PresentationRuntime | undefined
  readonly submissionRuntime?: SubmissionRuntime | undefined
  readonly voiceRuntime?: VoiceRuntime | undefined
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly tChat: ChatT
  readonly useWorkspaces?: UseWorkspacesHook
  readonly renderFactorySlot?: RenderFactorySlot
}

export function summaryDotState(conv: AcpConversationSummary): 'done' | 'warning' | 'ongoing' | 'error' | 'idle' {
  if (conv.pendingPermission) return 'warning'
  if (conv.status === 'running' || conv.status === 'starting') return 'ongoing'
  if (conv.status === 'error') return 'error'
  return 'idle'
}

export function runtimeSummaryText(conv: AcpConversationSummary, t: SessionT): string {
  if (conv.status === 'starting') return conv.hasSession ? t('resuming') : t('creating')
  if (conv.live) return conv.canLoadSession === false ? t('runtimeLiveMemoryOnly') : t('runtimeLive')
  if (conv.hasSession) return conv.canLoadSession === false ? t('runtimeEnded') : t('runtimeSleeping')
  return t('runtimeUnstarted')
}

export interface ConversationActionMenuOptions {
  readonly conversation: AcpConversationSummary
  readonly hasTranscript?: boolean
  readonly profileMissing: boolean
  readonly busy: boolean
  readonly sending: boolean
  readonly t: SessionT
}

/** Shared action menu entries for the conversation header and the activity hub. */
export function buildConversationActionItems({
  conversation,
  hasTranscript,
  profileMissing,
  busy,
  sending,
  t,
}: ConversationActionMenuOptions): MenuEntry[] {
  const starting = conversation.status === 'starting'
  const canWake = !conversation.live
    && !starting
    && !profileMissing
    && conversation.hasSession
    && conversation.canLoadSession !== false
  const canDisconnect = conversation.live || starting
  const hasProcessActions = canWake || canDisconnect

  return [
    { type: 'label', id: 'meta-cwd', text: conversation.cwd },
    { type: 'label', id: 'meta-runtime', text: runtimeSummaryText(conversation, t) },
    { id: 'rename', label: t('rename'), icon: <IconEditOutlineRegular size={14} /> },
    ...hasTranscript ? [{ id: 'handoff', label: t('handoffTitle'), icon: <IconCopyOutlineRegular size={14} /> }] : [],
    ...!profileMissing ? [{
      id: 'newSame',
      label: t('newSameConfig'),
      icon: <IconNewChatOutlineRegular size={14} />,
    }] : [],
    ...hasProcessActions ? [{ type: 'separator' as const, id: 'sep-1' }] : [],
    ...canWake ? [{
      id: 'wake',
      label: t('wakeProcess'),
      icon: <IconRefreshOutlineRegular size={14} />,
      disabled: busy || sending,
    }] : [],
    ...canDisconnect ? [{
      id: 'disconnect',
      label: t('disconnectProcess'),
      icon: <IconCloseOutlineRegular size={14} />,
      disabled: busy,
    }] : [],
    { type: 'separator', id: 'sep-2' },
    {
      id: 'delete',
      label: t('deleteConversation'),
      icon: <IconTrashOutlineRegular size={14} />,
      danger: true,
    },
  ]
}

function titleOf(conv: AcpConversationSummary | AcpConversationView | undefined, t: SessionT): string {
  if (conv === undefined) return t('title')
  return conv.title.trim() === '' ? t('newConversation') : conv.title
}

/** Main-stage global panel for interactive ACP sessions. */
export function AcpMainPage({
  store,
  openNativeSession,
  presentationRuntime,
  submissionRuntime,
  voiceRuntime,
  t,
  tConv,
  tChat,
  useWorkspaces,
  renderFactorySlot,
}: PageProps) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const fallbackPresentation = useMemo(() => createPresentationRuntime(), [])
  const activePresentation = presentationRuntime ?? fallbackPresentation
  const presentationPolicy = useSyncExternalStore(activePresentation.subscribe, activePresentation.getSnapshot)
  const fallbackSubmission = useMemo(() => createSubmissionRuntime(), [])
  const activeSubmission = submissionRuntime ?? fallbackSubmission
  const busyEnter = useSyncExternalStore(activeSubmission.subscribe, activeSubmission.getSnapshot)
  const panelId = useId()
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [actionsOpen, setActionsOpen] = useState(false)
  const actionsButton = useRef<HTMLButtonElement>(null)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [handoff, setHandoff] = useState<AcpConversationView>()
  const [atBottom, setAtBottom] = useState(true)
  const [widthPref, setWidthPref] = useState<number | null>(readWidthPreference)

  const bodyRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const composerCardRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const scrollPositions = useRef(new Map<string, number>())
  const titleEditDoneRef = useRef(false)

  useEffect(() => store.start(true), [store])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const syncWidth = (): void => { setWidthPref(readWidthPreference()) }
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === WIDTH_PREF_KEY) syncWidth()
    }
    const onVisibility = (): void => {
      if (typeof document === 'undefined' || !document.hidden) syncWidth()
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener('focus', syncWidth)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('focus', syncWidth)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  const active = snapshot.active
  const conversations = snapshot.state?.conversations ?? []
  const profiles = snapshot.state?.profiles ?? []
  const defaultCwd = snapshot.state?.defaultCwd ?? ''
  const phase: 'loading' | 'unavailable' | 'hero' | 'active' = !snapshot.loaded
    ? 'loading'
    : snapshot.unavailable
      ? 'unavailable'
      : snapshot.activeId === undefined
        ? 'hero'
        : active === undefined
          ? 'loading'
          : 'active'

  const starting = active?.status === 'starting'
  const running = active?.status === 'running' || starting
  const sending = active !== undefined && snapshot.sendingIds.includes(active.id)
  const steering = active !== undefined && snapshot.steeringIds.includes(active.id)
  const convBusy = active !== undefined && snapshot.busyIds.includes(active.id)
  const cancelling = active !== undefined && (active.cancelling || snapshot.cancellingIds.includes(active.id))
  const profileMissing = active !== undefined && profiles.length > 0 && !profiles.some(p => p.id === active.profileId)
  const cannotResume = active !== undefined && !active.live && !starting && active.hasSession && active.canLoadSession === false
  const readOnly = profileMissing || cannotResume
  const resumeFailed = active !== undefined
    && !active.live
    && !starting
    && active.status === 'error'
    && active.hasSession
    && active.canLoadSession !== false
    && !profileMissing
  const queuedItems = active !== undefined ? (snapshot.queues[active.id] ?? []) : []

  useEffect(() => {
    setEditingTitle(false)
    setActionsOpen(false)
    setConfirmDelete(false)
    setHandoff(undefined)
    setSwitcherOpen(false)
    setWidthPref(readWidthPreference())
  }, [snapshot.activeId])

  useLayoutEffect(() => {
    const position = active && scrollPositions.current.get(active.id)
    stickRef.current = position === undefined
    setAtBottom(stickRef.current)
    const element = scrollRef.current
    if (element !== null && active !== undefined) {
      element.scrollTop = position ?? element.scrollHeight
    }
  }, [active?.id])

  useEffect(() => {
    const element = scrollRef.current
    if (element === null || active === undefined || !stickRef.current) return
    element.scrollTop = element.scrollHeight
  }, [active?.revision, active?.id])

  const diffLabels = useMemo(() => buildDiffLabels(tConv), [tConv])

  const pendingPermissions = useMemo<readonly AcpPermissionEntry[]>(() => (
    active?.entries.filter((entry): entry is AcpPermissionEntry =>
      entry.kind === 'permission' && entry.status === 'pending',
    ) ?? []
  ), [active])
  const canSteerNow = active !== undefined
    && !readOnly
    && active.live
    && active.canSteer === true
    && active.status === 'running'
    && !cancelling
    && pendingPermissions.length === 0

  const latestPlan = useMemo<AcpPlanEntry | undefined>(() => {
    if (active === undefined) return undefined
    for (let index = active.entries.length - 1; index >= 0; index -= 1) {
      const entry = active.entries[index]
      if (entry?.kind === 'plan') return entry
    }
    return undefined
  }, [active])

  const switcherItems = useMemo<MenuEntry[]>(() => conversations.map(conv => ({
    id: conv.id,
    label: `${titleOf(conv, t)} · ${conv.profileLabel}`,
    icon: <StateDot state={summaryDotState(conv)} />,
  })), [conversations, t])

  const tabs = useMemo(() => {
    const catalog = new Map(conversations.map(conv => [conv.id, conv]))
    const entries: SessionTab[] = snapshot.tabs.map(id => {
      const conv = active?.id === id ? active : catalog.get(id)
      if (!conv) return { id, title: t('title') }
      return { id, title: titleOf(conv, t), description: `${conv.profileLabel} · ${conv.cwd}`,
        icon: <StateDot state={summaryDotState(conv)} /> }
    })
    if (entries.length && !snapshot.activeId) entries.push({ id: undefined, title: t('newConversation') })
    return entries
  }, [snapshot.tabs, snapshot.activeId, conversations, active, t])
  const selected = tabs.findIndex(tab => tab.id === snapshot.activeId)

  const actionItems: MenuEntry[] = active === undefined
    ? []
    : buildConversationActionItems({
        conversation: active,
        hasTranscript: true,
        profileMissing,
        busy: convBusy,
        sending,
        t,
      })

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
      void store.rename(trimmed, active.id)
    }
  }

  const scrollToBottom = (): void => {
    const element = scrollRef.current
    if (element === null) return
    stickRef.current = true
    if (active) scrollPositions.current.delete(active.id)
    setAtBottom(true)
    element.scrollTop = element.scrollHeight
  }

  const bodyStyle = useMemo<CSSProperties | undefined>(() => {
    if (widthPref === null) return undefined
    return {
      '--dsh-chat-user-width': `max(640px, min(${String(widthPref)}px, calc(100cqw - 176px)))`,
    } as CSSProperties
  }, [widthPref])

  const syncHeroContext = useCallback(
    (profileId: string | undefined, cwd: string | undefined) => {
      store.setHeroResolvedContext(profileId, cwd)
    },
    [store],
  )

  return (
    <div className="acp-main" data-phase={phase} onKeyDown={event => {
      if (phase !== 'hero' || !tabs.length || event.key !== 'Escape' || event.defaultPrevented
        || event.nativeEvent.isComposing || switcherOpen || event.repeat) return
      event.preventDefault()
      event.stopPropagation()
      store.closeTab(undefined)
    }}>
      <header className="acp-main-header" data-window-drag="">
        {snapshot.loaded && !snapshot.unavailable && <>
          <SessionTabs store={store} tabs={tabs} selected={selected} panelId={panelId} t={t} tConv={tConv}
            rename={beginRename} editor={editingTitle && active && (
              <div className="acp-title-editor" id={`${panelId}-${selected}`} onBlur={commitTitle}>
                <InlineEditor value={titleDraft} label={t('rename')} onChange={setTitleDraft}
                  onSave={commitTitle} onCancel={cancelRename} />
              </div>
            )} />
          <div className="acp-header-utilities">
            {switcherItems.length > 0 && <Menu open={switcherOpen} onClose={() => setSwitcherOpen(false)}
              portal align="end" items={switcherItems} selectedId={snapshot.activeId}
              onSelect={next => { setSwitcherOpen(false); void store.select(next) }}
              anchor={<Button variant="ghost" size="sm" className="acp-header-menu-btn"
                aria-label={t('switchSession')} title={t('switchSession')} aria-haspopup="menu" aria-expanded={switcherOpen}
                icon={<IconFlatListOutlineRegular size={15} />} onClick={() => setSwitcherOpen(open => !open)} />} />}
            {active && (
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
                  } else if (id === 'handoff') {
                    // Give the native modal a stable return target before the menu row unmounts.
                    actionsButton.current?.focus({ preventScroll: true })
                    setHandoff(active)
                  } else if (id === 'newSame') {
                    void store.openHeroWith(active.profileId, active.cwd)
                  } else if (id === 'wake') {
                    void store.restart(false)
                  } else if (id === 'disconnect') {
                    void store.disconnect()
                  } else if (id === 'delete') {
                    setConfirmDelete(true)
                  }
                }}
                anchor={(
                  <Button
                    ref={actionsButton}
                    variant="ghost"
                    size="sm"
                    className="acp-header-menu-btn"
                    aria-label={tConv('header.more')}
                    title={tConv('header.more')}
                    aria-haspopup="menu"
                    aria-expanded={actionsOpen}
                    icon={<IconEllipsisOutlineRegular size={15} />}
                    onClick={() => setActionsOpen(open => !open)}
                  />
                )}
              />
            )}
          </div>
        </>}
      </header>

      {snapshot.error !== undefined && snapshot.error !== '' ? (
        <Toast
          key={snapshot.errorSeq}
          text={snapshot.error}
          icon={<IconWarningOutlineRegular size={15} />}
          anchor={composerCardRef.current ?? bodyRef.current}
          holdMs={5000}
          actions={snapshot.state === undefined ? [{
            label: tConv('retry'),
            onClick: () => {
              store.clearError()
              void store.refresh()
            },
          }] : undefined}
          onDone={() => store.clearError()}
        />
      ) : null}

      <div className="acp-body" ref={bodyRef} style={bodyStyle} id={panelId}
        role={selected >= 0 && !snapshot.unavailable ? 'tabpanel' : undefined}
        aria-labelledby={selected >= 0 && !snapshot.unavailable ? `${panelId}-${selected}` : undefined}>
        <div
          className="acp-scroll-body"
          ref={scrollRef}
          onScroll={() => {
            const element = scrollRef.current
            if (element === null || phase !== 'active') return
            const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 80
            if (active) {
              if (nearBottom) scrollPositions.current.delete(active.id)
              else scrollPositions.current.set(active.id, element.scrollTop)
            }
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
          ) : phase === 'unavailable' ? (
            <div className="acp-loading-stage" role="status">
              <div className="acp-loading-row">{t('sessionsDisabled')}</div>
            </div>
          ) : phase === 'hero' ? (
            <HeroNewSession
              profiles={profiles}
              defaultCwd={defaultCwd}
              selectedProfileId={snapshot.heroProfileId}
              prefilledCwd={snapshot.heroCwd}
              lastWorkspaceId={snapshot.lastWorkspaceId}
              staged={snapshot.state?.staged}
              staging={snapshot.heroStageBusy}
              configuringStaged={snapshot.heroConfigBusy}
              draft={snapshot.heroDraft}
              creating={snapshot.heroBusy}
              cardRef={composerCardRef}
              voiceRuntime={voiceRuntime}
              useWorkspaces={useWorkspaces}
              renderFactorySlot={renderFactorySlot}
              t={t}
              tConv={tConv}
              onProfileChange={profileId => store.setHeroProfile(profileId)}
              onWorkspacePick={(id, nextCwd) => store.pickHeroWorkspace(id, nextCwd)}
              onResolvedContext={syncHeroContext}
              onStage={(profileId, cwd) => { void store.stageHero(profileId, cwd) }}
              onUnstage={id => { void store.unstageHero(id) }}
              onStageConfig={(id, optionId, value) => { void store.setHeroConfig(id, optionId, value) }}
              onDraftChange={text => store.setHeroDraft(text)}
              onCreate={(profileId, cwd, initialPrompt, stagedId) => {
                void store.create(profileId, cwd, initialPrompt, undefined, stagedId)
              }}
            />
          ) : active !== undefined ? (
            <>
              <div className="acp-view-area">
                <AcpTranscript
                  conversation={active}
                  policy={presentationPolicy}
                  sending={sending}
                  t={t}
                  tConv={tConv}
                  tChat={tChat}
                  renderFactorySlot={renderFactorySlot}
                  hasPendingPermission={pendingPermissions.length > 0}
                />
              </div>

              <div className="acp-composer-seat">
                {!atBottom ? (
                  <div className="acp-to-bottom-slot">
                    <button
                      type="button"
                      className="acp-to-bottom"
                      aria-label={tChat('chat.toBottom')}
                      title={tChat('chat.toBottom')}
                      onClick={scrollToBottom}
                    >
                      <IconChevronDownOutlineRegular size={16} />
                    </button>
                  </div>
                ) : null}

                <div className="acp-composer-stack">
                  {!snapshot.activityHub && pendingPermissions.length > 0 ? (
                    <AcpApprovalDock
                      pending={pendingPermissions}
                      answeringPermissions={snapshot.answeringPermissions}
                      diffLabels={diffLabels}
                      onAnswer={(requestId, optionId) => {
                        const entry = pendingPermissions[0]
                        if (entry?.requestId === requestId) void store.answerPermission(active.id, entry, optionId)
                      }}
                      t={t}
                      tConv={tConv}
                    />
                  ) : null}

                  {latestPlan !== undefined && latestPlan.entries.length > 0 ? (
                    <AcpPlanDock conversationId={active.id} plan={latestPlan} tConv={tConv} />
                  ) : null}

                  {queuedItems.length > 0 && !readOnly ? (
                    <AcpQueueDock
                      items={queuedItems}
                      canSendNow={!running && pendingPermissions.length === 0}
                      canSteerNow={canSteerNow}
                      sending={sending}
                      steering={steering}
                      onEdit={(itemId, text) => store.updateQueued(itemId, text, active.id)}
                      onRemove={itemId => store.removeQueued(itemId, active.id)}
                      onSendNow={itemId => { void store.sendQueuedNow(itemId, active.id) }}
                      onSteerNow={itemId => { void store.steerQueued(itemId, active.id) }}
                      tConv={tConv}
                    />
                  ) : null}

                  {resumeFailed ? (
                    <div className="acp-readonly-wrap">
                      <div className="acp-resume-error-strip" role="status">
                        <span className="acp-readonly-lead">
                          <IconWarningOutlineRegular size={15} />
                          <span>{active.lastError ?? t('resumeFailedHint')}</span>
                        </span>
                        <div className="acp-readonly-actions">
                          <Button
                            variant="outline"
                            size="sm"
                            icon={<IconNewChatOutlineRegular size={13} />}
                            onClick={() => { void store.openHeroWith(active.profileId, active.cwd) }}
                          >
                            {t('newSameConfig')}
                          </Button>
                        </div>
                      </div>
                    </div>
                  ) : null}

                  {readOnly ? (
                    <div className="acp-readonly-wrap">
                      <div className="acp-readonly-banner">
                        <span className="acp-readonly-lead">
                          <IconInfoOutlineRegular size={15} />
                          <span>
                            {profileMissing
                              ? t('profileMissingHint', { profile: active.profileLabel })
                              : t('noLoadSessionHint')}
                          </span>
                        </span>
                        {!profileMissing ? (
                          <div className="acp-readonly-actions">
                            <Button
                              variant="primary"
                              size="sm"
                              icon={<IconNewChatOutlineRegular size={13} />}
                              onClick={() => { void store.openHeroWith(active.profileId, active.cwd) }}
                            >
                              {t('newSameConfig')}
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : (
                    <AcpComposer
                      conversation={active}
                      draft={snapshot.drafts[active.id] ?? ''}
                      onDraftChange={text => store.setDraft(active.id, text)}
                      sending={sending || convBusy}
                      steering={steering}
                      cancelling={cancelling}
                      busyEnter={busyEnter}
                      canSteer={canSteerNow}
                      queuedCount={queuedItems.length}
                      onSend={text => { void store.send(text, active.id) }}
                      onQueue={text => { store.enqueue(text, active.id) }}
                      onSteer={text => { void store.steer(text, active.id) }}
                      onSteerQueue={() => { void store.steerAllQueued(active.id) }}
                      onStop={force => { void store.cancel(active.id, force) }}
                      onConfig={(optionId, value) => { void store.setConfig(optionId, value) }}
                      voiceRuntime={voiceRuntime}
                      cardRef={composerCardRef}
                      t={t}
                      tConv={tConv}
                    />
                  )}
                  {snapshot.activityHub && <PermissionNotice key={active.id} store={store} conversation={active}
                    pending={pendingPermissions} t={t} tConv={tConv} />}
                </div>
              </div>
            </>
          ) : null}
        </div>
      </div>

      {handoff && handoff.id === active?.id && (
        <HandoffPreview snapshot={handoff} store={store} submission={snapshot.handoffs.get(handoff.id)}
          stale={handoff.revision !== active.revision} openNativeSession={openNativeSession}
          useWorkspaces={useWorkspaces} renderFactorySlot={renderFactorySlot} t={t} tConv={tConv}
          close={() => { store.dismissHandoff(handoff.id); setHandoff(undefined) }} />
      )}
      <Modal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={t('deleteConversation')}
        closeLabel={tConv('close')}
        tone="warning"
        footer={(
          <div className="acp-modal-footer">
            <Button variant="outline" size="sm" onClick={() => setConfirmDelete(false)}>{tConv('cancel')}</Button>
            <Button
              variant="outline"
              size="sm"
              className="acp-danger"
              onClick={() => {
                setConfirmDelete(false)
                void store.remove()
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

function WorkspacePicker({ open, setOpen, selected, cwd, disabled, renderFactorySlot, onPick, tConv, focusOnMount }: {
  open: boolean
  setOpen(open: boolean): void
  selected?: WorkspaceItemView
  cwd: string
  disabled: boolean
  focusOnMount?: boolean
  renderFactorySlot?: RenderFactorySlot
  onPick(id: WorkspacePickId): void
  tConv: ConversationT
}) {
  const anchorRef = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (focusOnMount) anchorRef.current?.focus()
  }, [focusOnMount])
  const label = selected?.title === 'default-workspace' ? tConv('workspace.defaultName')
    : selected?.title.trim() || (cwd ? workspaceLabel(cwd) : tConv('hero.chooseWorkspace'))
  return <>
    <button ref={anchorRef} type="button" className="acp-hero-workspace"
      disabled={disabled || !renderFactorySlot} aria-label={tConv('hero.chooseWorkspace')}
      aria-haspopup="menu" aria-expanded={open} title={cwd || tConv('hero.chooseWorkspace')}
      onClick={() => setOpen(!open)}>
      {cwd ? <IconFolderOpenRegular className="acp-hero-folder" size={16} />
        : <IconFolderCloseRegular className="acp-hero-folder" size={16} />}
      <span className="acp-hero-workspace-label">{label}</span>
      <IconChevronDownOutlineRegular className="acp-hero-chevron" size={12} />
    </button>
    {renderFactorySlot?.('workspace.picker', {
      open, anchorRef, selectedId: selected?.workspaceId,
      onPick: id => { onPick(id); setOpen(false) },
      onClose: () => setOpen(false),
    }, { fallback: null })}
  </>
}

function HandoffStructure({ preview, t }: { preview: ReturnType<typeof buildHandoff>; t: SessionT }) {
  const clock = new Intl.DateTimeFormat(typeof document === 'undefined' ? undefined : document.documentElement?.lang || undefined,
    { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  return <div className="acp-handoff-structure" role="region" tabIndex={0} aria-label={t('handoffStructure')}>
    <div className="acp-handoff-overview">
      {t('handoffOverview', { turns: preview.turns.length, tools: preview.tools, problems: preview.problems })}
      <span>{t('handoffDisplayOnly')}</span>
    </div>
    <div className="acp-handoff-notice">{preview.notice}</div>
    {preview.turns.map(({ heading, at, endedAt, rows, usage }, index) => {
      const start = new Date(at)
      const end = endedAt === undefined ? undefined : new Date(endedAt)
      return <section key={index}>
        <div className="acp-handoff-heading">
          <h3>{heading}{usage?.used !== undefined && ` · ${usage.size === undefined
            ? t('tokens', { used: usage.used }) : t('tokensLimit', { used: usage.used, size: usage.size })}`}
            {usage?.cost && ` · ${usage.cost.amount} ${usage.cost.currency}`}</h3>
          {Number.isFinite(start.getTime()) && <time dateTime={start.toISOString()}>
            {end && end > start ? clock.formatRange(start, end) : clock.format(start)}
          </time>}
        </div>
        <div>{rows.map(({ role, label, text, tool }, i) => (
          <div className="acp-handoff-row" key={i} data-role={role} data-tool={tool ? true : undefined}>
            <span>{label}</span>
            {text && <div>{text}</div>}
          </div>
        ))}</div>
      </section>
    })}
  </div>
}

function HandoffPreview({ snapshot, store, submission, stale, openNativeSession,
  useWorkspaces, renderFactorySlot, t, tConv, close }: Pick<PageProps,
    'store' | 'openNativeSession' | 'useWorkspaces' | 'renderFactorySlot' | 't' | 'tConv'> & {
  snapshot: AcpConversationView
  submission?: HandoffState
  stale: boolean
  close(): void
}) {
  const id = useId()
  const [level, setLevel] = useState<HandoffLevel>('summary')
  const [plain, setPlain] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [target, setTarget] = useState<{ id: WorkspacePickId; path?: string }>()
  const [openFailed, setOpenFailed] = useState(false)
  const [opening, setOpening] = useState(false)
  const navigation = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => navigation.current?.abort(), [])
  const { items, phase } = (useWorkspaces ?? fallbackWorkspaces)(state => state as unknown as WorkspaceListSnapshot)
  const workspace = phase === 'ready' && target
    ? items.find(item => item.workspaceId === target.id && item.path.trim()
      && (target.path === undefined || target.path === item.path)) : undefined
  const code = submission?.phase === 'failed' ? submission.code : undefined
  const expired = stale || code === 'stale-preview'
  const invalid = code === 'invalid-workspace' || (target !== undefined && phase === 'ready' && !workspace)
  const unavailable = !useWorkspaces || !renderFactorySlot || code === 'handoff-unavailable'
  // A lost receipt can mean the import already exists, even if ACP has since moved on.
  const uncertain = code !== undefined && !['invalid-workspace', 'stale-preview', 'handoff-unavailable'].includes(code)
  const feedback = uncertain ? t('handoffFailed') : expired ? t('handoffStale')
    : unavailable ? t('handoffUnavailable') : invalid ? t('handoffWorkspaceInvalid') : undefined
  const status = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (submission) status.current?.focus()
  }, [submission])
  const [copy, setCopy] = useState<'idle' | 'writing' | 'copied' | 'failed'>('idle')
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (copy === 'failed') {
      field.current?.focus?.()
      field.current?.select?.()
    }
    if (copy !== 'copied') return
    const timer = setTimeout(() => setCopy('idle'), 1000)
    return () => clearTimeout(timer)
  }, [copy])
  // The bound translator can keep its identity when the interface language changes.
  const sourceLabel = t('handoffSource')
  const preview = useMemo(() => buildHandoff(snapshot, level, t), [snapshot, level, t, sourceLabel])
  const options = [
    { value: 'brief', label: t('handoffBrief'), title: t('handoffBriefHint') },
    { value: 'summary', label: t('handoffSummary'), title: t('handoffSummaryHint') },
    { value: 'detailed', label: t('handoffDetailed'), title: t('handoffDetailedHint') },
  ] as const
  const current = options.find(option => option.value === level)!
  async function copyPreview() {
    if (!preview.text || copy === 'writing') return
    setCopy('writing')
    try {
      if (await writeClipboard(preview.text)) return setCopy('copied')
    } catch { /* Offer manual selection below. */ }
    setPlain(true)
    setCopy('failed')
  }
  if (submission && submission.phase !== 'failed') {
    const receipt = submission.phase === 'saved' ? submission.receipt : undefined
    return <Modal open title={t('handoffTitle')} closeLabel={tConv('close')} onClose={close}
      className="acp-handoff" contentClassName="acp-handoff-content"
      footer={<div className="acp-modal-footer acp-handoff-footer">
        <Button variant="outline" size="sm" onClick={close}>{tConv('close')}</Button>
        {receipt && <Button variant="primary" size="sm" disabled={opening} aria-busy={opening} onClick={async () => {
          if (navigation.current) return
          const controller = new AbortController()
          navigation.current = controller
          setOpening(true)
          setOpenFailed(false)
          try {
            if (await openNativeSession(receipt.id, controller.signal)) return close()
          } catch { /* The native session list or workspace service may be unavailable. */ }
          if (controller.signal.aborted) return
          navigation.current = null
          setOpening(false)
          setOpenFailed(true)
        }}>{t('handoffOpen')}</Button>}
      </div>}>
      <div className="acp-handoff-body">
        <div ref={status} tabIndex={-1} role="status">{receipt ? t('handoffSaved') : t('handoffSaving')}</div>
        {submission.phase === 'saved' && <div>{t('handoffOverview', submission.overview)}</div>}
        {!receipt && <progress aria-label={t('handoffSaving')} />}
        {receipt && !receipt.attached && <div role="alert" className="acp-danger">{t('handoffDetached')}</div>}
        <div className="acp-handoff-path">{submission.path}</div>
        {receipt && <code className="acp-handoff-path">{receipt.id}</code>}
        {openFailed && <div role="alert" className="acp-danger">{t('handoffOpenFailed')}</div>}
      </div>
    </Modal>
  }
  const canCreate = Boolean(preview.turns.length && workspace && !expired && !invalid && !unavailable)
  return (
    <Modal open title={t('handoffTitle')} closeLabel={tConv('close')} onClose={close}
      className="acp-handoff" contentClassName="acp-handoff-content"
      footer={<div className="acp-modal-footer acp-handoff-footer">
        <Button variant="outline" size="sm" onClick={close}>{tConv('close')}</Button>
        <Button variant="outline" size="sm" disabled={!preview.text || copy === 'writing'} onClick={copyPreview}>
          <span aria-live="polite">{copy === 'copied' ? tConv('copied') : t('handoffCopy')}</span>
        </Button>
        {confirming ? <Button variant="primary" size="sm" disabled={!canCreate} onClick={() => {
          if (!canCreate || !workspace) return
          void store.handoff({ id: snapshot.id, revision: snapshot.revision, level, turns: preview.turns, notice: preview.notice,
            workspaceId: workspace.workspaceId, workspacePath: workspace.path, confirmed: true }, preview.tools, preview.problems)
        }}>{t('handoffConfirm')}</Button> : <Button variant="primary" size="sm"
          disabled={!preview.turns.length || expired || unavailable} onClick={() => setConfirming(true)}>
          {t('handoffCreate')}
        </Button>}
      </div>}>
      <div className="acp-handoff-body">
        {confirming && <>
          <div className="acp-handoff-path">ACP · {snapshot.title} · {snapshot.profileId} · {snapshot.id}</div>
          <div>{t('handoffSafety')}</div>
          <div className="acp-handoff-target">
            {phase === 'pending' && <span role="status">{t('loading')}</span>}
            <WorkspacePicker focusOnMount={!submission && phase === 'ready'} open={pickerOpen} setOpen={setPickerOpen} selected={workspace}
              cwd={workspace?.path ?? ''} disabled={!useWorkspaces || phase !== 'ready'}
              renderFactorySlot={renderFactorySlot} tConv={tConv}
              onPick={next => {
                setTarget({ id: next, path: items.find(item => item.workspaceId === next)?.path })
                if (code === 'invalid-workspace') store.dismissHandoff(snapshot.id)
              }} />
            {workspace && <div className="acp-handoff-path" role="status">{workspace.path}</div>}
          </div>
        </>}
        <SegmentedControl id={id} value={level} label={t('handoffTitle')} options={options}
          disabled={copy === 'writing'} onChange={next => { setCopy('idle'); setLevel(next) }} />
        <div role="tabpanel" id={`${id}-${level}-panel`} aria-labelledby={`${id}-${level}`}>
          <div className="acp-handoff-meta">
            <span>{current.title}</span>
            <span role="status">{t('handoffSize', { count: preview.count, limit: preview.limit })}</span>
            {preview.text && <Button className="acp-handoff-toggle" variant="ghost" size="sm"
              onClick={() => { setPlain(!plain); setCopy('idle') }} disabled={copy === 'writing'}>
              {plain ? t('handoffStructure') : t('handoffPlain')}
            </Button>}
          </div>
          {!preview.text ? <div>{t('handoffEmpty')}</div> : plain
            ? <textarea key={level} ref={field} readOnly aria-label={t('handoffPlain')} value={preview.text} />
            : <HandoffStructure key={level} preview={preview} t={t} />}
        </div>
        {copy === 'failed' && <div role="alert" className="acp-danger">{t('handoffCopyFailed')}</div>}
        {!confirming && <div>{t('handoffScope')}</div>}
        {preview.text && feedback && <div ref={status} tabIndex={-1} role={code ? 'alert' : 'status'} className="acp-danger">
          {feedback}
          {uncertain && expired && <div>{t('handoffStale')}</div>}
        </div>}
      </div>
    </Modal>
  )
}

function HeroNewSession({
  profiles,
  defaultCwd,
  selectedProfileId,
  prefilledCwd,
  lastWorkspaceId,
  staged,
  staging,
  configuringStaged,
  draft,
  creating,
  cardRef,
  voiceRuntime,
  useWorkspaces,
  renderFactorySlot,
  t,
  tConv,
  onProfileChange,
  onWorkspacePick,
  onResolvedContext,
  onStage,
  onUnstage,
  onStageConfig,
  onDraftChange,
  onCreate,
}: {
  readonly profiles: readonly AcpProfileView[]
  readonly defaultCwd: string
  readonly selectedProfileId: string | undefined
  readonly prefilledCwd: string | undefined
  readonly lastWorkspaceId: string | undefined
  readonly staged: AcpStagedSessionView | undefined
  readonly staging: boolean
  readonly configuringStaged: boolean
  readonly draft: string
  readonly creating: boolean
  readonly cardRef: Ref<HTMLDivElement>
  readonly voiceRuntime?: VoiceRuntime | undefined
  readonly useWorkspaces?: UseWorkspacesHook
  readonly renderFactorySlot?: RenderFactorySlot
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly onProfileChange: (profileId: string) => void
  readonly onWorkspacePick: (id: WorkspacePickId, nextCwd: string | undefined) => void
  readonly onResolvedContext?: (profileId: string | undefined, cwd: string | undefined) => void
  readonly onStage: (profileId: string, cwd: string) => void
  readonly onUnstage: (id: string | undefined) => void
  readonly onStageConfig: (id: string, optionId: string, value: AcpConfigValue) => void
  readonly onDraftChange: (text: string) => void
  readonly onCreate: (profileId: string, cwd: string, initialPrompt: string, stagedId?: string) => void
}) {
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false)
  const [profileMenuOpen, setProfileMenuOpen] = useState(false)
  const areaRef = useRef<HTMLTextAreaElement>(null)

  const { items: workspaces, phase: workspacePhase } = (useWorkspaces ?? fallbackWorkspaces)(
    state => state as unknown as WorkspaceListSnapshot,
  )

  useEffect(() => {
    const element = areaRef.current
    if (element === null) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 336)}px`
  }, [draft])

  const rememberedWorkspace = prefilledCwd === undefined && lastWorkspaceId !== undefined
    ? workspaces.find(w => w.workspaceId === lastWorkspaceId)
    : undefined
  // Do not launch in the default directory before the workspace baseline can resolve a remembered pick.
  const awaitingWorkspace = prefilledCwd === undefined && lastWorkspaceId !== undefined
    && rememberedWorkspace === undefined && workspacePhase === 'pending'
  // Adopt only the current workspace path; ACP sessions own their own lifecycle.
  const effectiveCwd = awaitingWorkspace ? '' : (prefilledCwd ?? rememberedWorkspace?.path ?? defaultCwd.trim())
  const selectedWorkspace = rememberedWorkspace ?? workspaces.find(w => w.path === effectiveCwd)
  const stagedMatchingCwdProfile = selectedProfileId === undefined && staged !== undefined && staged.cwd === effectiveCwd
    ? profiles.find(p => p.id === staged.profileId)
    : undefined
  const selectedProfile = (selectedProfileId !== undefined
    ? profiles.find(p => p.id === selectedProfileId)
    : undefined) ?? stagedMatchingCwdProfile ?? profiles[0]
  const activeStaged = staged !== undefined
    && selectedProfile !== undefined
    && staged.profileId === selectedProfile.id
    && staged.cwd === effectiveCwd
    ? staged
    : undefined
  const stagedReady = activeStaged?.status === 'ready'
  const stagedLoading = activeStaged?.status === 'starting' || (staging && !stagedReady)
  const stageButtonLabel = stagedReady
    ? t('closeLoadedClient')
    : stagedLoading
      ? t('cancelLoadingClient')
      : t('loadClient')
  const canSubmit = selectedProfile !== undefined && effectiveCwd !== '' && !creating

  useEffect(() => {
    onResolvedContext?.(selectedProfile?.id, effectiveCwd !== '' ? effectiveCwd : undefined)
  }, [effectiveCwd, onResolvedContext, selectedProfile?.id])

  const voice = useVoiceInput({
    runtime: voiceRuntime,
    draft,
    onDraftChange,
    textareaRef: areaRef,
    locked: creating || selectedProfile === undefined,
    sessionKey: `${selectedProfile?.id ?? ''}:${effectiveCwd}`,
    t,
  })

  const launch = (): void => {
    const prompt = draft.trim()
    if (!canSubmit || selectedProfile === undefined || voice.busy || prompt === '') return
    voice.clearAction()
    onCreate(selectedProfile.id, effectiveCwd, prompt, activeStaged?.id)
  }

  return (
    <div className="acp-hero" onKeyDown={event => {
      if (event.key === 'Escape' && (workspacePickerOpen || profileMenuOpen || voice.expanded)) event.stopPropagation()
    }}>
      <div className="acp-composer-hero-stack">
        <div className="acp-hero-headline">
          <span className="acp-fish-hitbox">
            <FishLogo size={34} className="acp-fish" />
          </span>
          <span className="acp-hero-title-group">
            <span>{tConv('hero.headline')}</span>
            <span className="acp-hero-badge">{tConv('hero.preview')}</span>
          </span>
        </div>

        {profiles.length === 0 ? (
          <div className="acp-loading-row">{t('noProfiles')}</div>
        ) : (
          <div className="acp-hero-body">
            <div className="acp-hero-workspace-row">
              <WorkspacePicker open={workspacePickerOpen} setOpen={setWorkspacePickerOpen}
                selected={selectedWorkspace} cwd={effectiveCwd} disabled={creating}
                renderFactorySlot={renderFactorySlot} tConv={tConv}
                onPick={id => onWorkspacePick(id, workspaces.find(w => w.workspaceId === id)?.path)} />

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
                    items={profiles.map(p => ({
                      id: p.id,
                      label: p.label,
                      icon: <IconAgentPresetOutlineRegular size={14} />,
                    }))}
                    onSelect={next => {
                      setProfileMenuOpen(false)
                      onProfileChange(next)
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
                <Tooltip label={stageButtonLabel} side="top" portal>
                  <button
                    type="button"
                    className={stagedReady ? 'acp-hero-stage-btn acp-hero-stage-btn-loaded' : 'acp-hero-stage-btn'}
                    data-acp-hero-stage={stagedReady ? 'loaded' : stagedLoading ? 'loading' : 'idle'}
                    disabled={creating || selectedProfile === undefined || effectiveCwd === ''}
                    aria-label={stageButtonLabel}
                    title={stageButtonLabel}
                    onClick={() => {
                      if (stagedReady || stagedLoading) {
                        onUnstage(activeStaged?.id)
                      } else if (selectedProfile !== undefined && effectiveCwd !== '') {
                        onStage(selectedProfile.id, effectiveCwd)
                      }
                    }}
                  >
                    {stagedLoading ? (
                      <IconLoadingOutlineRegular size={14} className="acp-spin-icon" />
                    ) : stagedReady ? (
                      <IconRefreshOutlineRegular size={14} />
                    ) : (
                      <IconPlayOutlineRegular size={14} />
                    )}
                  </button>
                </Tooltip>
              </div>
            </div>

            <div className="acp-composer-card acp-composer-hero" ref={cardRef} data-composer-card="">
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
                    if (event.nativeEvent.isComposing || voice.busy) return
                    event.preventDefault()
                    launch()
                  }}
                />
              </div>
              <AcpComposerRow
                controls={stagedReady && activeStaged !== undefined ? {
                  scopeKey: `staged:${activeStaged.id}`,
                  configOptions: activeStaged.configOptions,
                  disabled: creating || configuringStaged,
                  onSelectValue: (optionId, value) => onStageConfig(activeStaged.id, optionId, value),
                } : undefined}
                voice={voice} voiceDisabled={creating || selectedProfile === undefined} t={t}
              >
                <Tooltip label={creating ? t('creating') : tConv('input.send')} side="top" portal>
                  <button
                    type="button"
                    className="acp-send"
                    data-sending={creating ? '' : undefined}
                    aria-label={creating ? t('creating') : tConv('input.send')}
                    disabled={!canSubmit || draft.trim() === '' || voice.busy}
                    onClick={launch}
                  >
                    {creating
                      ? <IconLoadingOutlineRegular size={16} className="acp-spin-icon" />
                      : <IconSendOutlineRegular size={16} />}
                  </button>
                </Tooltip>
              </AcpComposerRow>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
