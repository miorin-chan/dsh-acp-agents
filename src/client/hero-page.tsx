/**
 * Pure ACP Hero launcher page registered into DSH's `main` slot.
 *
 * Lets the user pick a workspace, ACP profile, optional client pre-load &
 * config options, and enter the opening prompt (with optional voice dictation).
 * Once the Host creates the native DSH `Session` (`session-<uuid>`), this page
 * navigates straight into DSH's native `main.conversation` view.
 *
 * @module @miorin/dsh-acp-agents/client/hero-page
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import {
  FishLogo,
  IconAgentPresetOutlineRegular,
  IconChevronDownOutlineRegular,
  IconFolderCloseRegular,
  IconFolderOpenRegular,
  IconLoadingOutlineRegular,
  IconPlayOutlineRegular,
  IconRefreshOutlineRegular,
  IconSendOutlineRegular,
  isBehindModal,
  Menu,
  Toast,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { EmptyWorkspaceOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsRuntime, RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { AcpConfigValue, AcpProfileView, AcpStagedSessionView } from '../lib/session-protocol.js'
import type { VoiceRuntime } from '@miorin/dsh-voice-dictation'
import type { ConversationT, SessionT } from './locale.js'
import type { FlyFirstMessage } from './message-motion.js'
import { AcpComposerRow } from './session-composer.js'
import type { AcpSessionStore } from './session-store.js'
import type { HeroFocusController } from './shortcut.js'
import { useComposerDraft } from './composer-draft.js'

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
const NOOP_SUBSCRIBE = () => () => {}
const ZERO_SNAPSHOT = () => 0

const CONVERSATION_WIDTH_PREF_KEY = 'dsh.conversation.contentWidth'

function readSavedContentWidth(storage?: Pick<Storage, 'getItem'> | null): number | null {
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

function useSavedContentWidth(): number | null {
  const [width, setWidth] = useState<number | null>(() => readSavedContentWidth())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onStorage = (event: StorageEvent): void => {
      if (event.key === null || event.key === CONVERSATION_WIDTH_PREF_KEY) {
        setWidth(readSavedContentWidth())
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])
  return width
}

export function workspaceLabel(cwd: string): string {
  let clean = cwd.trim()
  while (clean.length > 1 && (clean.endsWith('/') || clean.endsWith('\\'))) {
    if (clean.length === 3 && /^[A-Za-z]:\\$/.test(clean)) break
    clean = clean.slice(0, -1)
  }
  if (/^[A-Za-z]:[\\/]?$/.test(clean)) return clean
  const parts = clean.split(/[/\\]/).filter(part => part !== '')
  const last = parts[parts.length - 1]
  return last !== undefined && last !== '' ? last : clean
}

function initialWorkspace(items: readonly WorkspaceItemView[], cwd: string) {
  const matches = items.filter(item => item.path === cwd)
  return matches.length === 1 ? matches[0] : undefined
}

function WorkspacePicker({ open, setOpen, selected, cwd, disabled, renderFactorySlot, onPick, tConv }: {
  readonly open: boolean
  readonly setOpen: (open: boolean) => void
  readonly selected?: WorkspaceItemView
  readonly cwd: string
  readonly disabled: boolean
  readonly renderFactorySlot?: RenderFactorySlot
  readonly onPick: (id: WorkspacePickId) => void
  readonly tConv: ConversationT
}) {
  const anchorRef = useRef<HTMLButtonElement>(null)
  const label = selected?.title === 'default-workspace' ? tConv('workspace.defaultName')
    : selected?.title.trim() || (cwd ? workspaceLabel(cwd) : tConv('hero.chooseWorkspace'))
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className="acp-hero-workspace"
        disabled={disabled || !renderFactorySlot}
        aria-label={tConv('hero.chooseWorkspace')}
        aria-haspopup="menu"
        aria-expanded={open}
        title={cwd || tConv('hero.chooseWorkspace')}
        onClick={() => setOpen(!open)}
      >
        {cwd ? <IconFolderOpenRegular className="acp-hero-folder" size={16} />
          : <IconFolderCloseRegular className="acp-hero-folder" size={16} />}
        <span className="acp-hero-workspace-label">{label}</span>
        <IconChevronDownOutlineRegular className="acp-hero-chevron" size={12} />
      </button>
      {renderFactorySlot?.('workspace.picker', {
        open,
        anchorRef,
        selectedId: selected?.workspaceId,
        onPick: id => { onPick(id); setOpen(false) },
        onClose: () => setOpen(false),
      }, { fallback: null })}
    </>
  )
}

interface HeroPageProps {
  readonly locale: string
  readonly store: AcpSessionStore
  readonly heroFocus?: HeroFocusController | undefined
  readonly openNativeSession: (id: SessionId, signal: AbortSignal) => Promise<boolean>
  readonly flyFirstMessage?: FlyFirstMessage | undefined
  readonly voiceRuntime?: VoiceRuntime | undefined
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly useWorkspaces?: UseWorkspacesHook
  readonly renderFactorySlot?: RenderFactorySlot
}

/** Main-stage launcher that starts a fresh ACP-backed native DSH `Session`. */
export function AcpHeroPage({
  locale,
  store,
  heroFocus,
  openNativeSession,
  flyFirstMessage,
  voiceRuntime,
  t,
  tConv,
  useWorkspaces,
  renderFactorySlot,
}: HeroPageProps) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [toastSeq, setToastSeq] = useState(0)
  const navigation = useRef<AbortController | null>(null)
  const savedWidth = useSavedContentWidth()
  const scrollStyle = savedWidth === null
    ? undefined
    : { '--dsh-chat-user-width': `clamp(640px, ${savedWidth}px, max(640px, calc(100cqw - 176px)))` } as CSSProperties
  const syncHeroContext = useCallback((profileId: string | undefined, cwd: string | undefined) => {
    store.setHeroResolvedContext(profileId, cwd)
  }, [store])

  useEffect(() => store.start(true), [store])
  useEffect(() => () => { navigation.current?.abort() }, [])

  useEffect(() => {
    if (snapshot.errorSeq > 0 && snapshot.error !== undefined && snapshot.error !== '') {
      setToastSeq(snapshot.errorSeq)
    }
  }, [snapshot.error, snapshot.errorSeq])

  const profiles = snapshot.state?.profiles ?? []
  const defaultCwd = snapshot.state?.defaultCwd ?? ''

  useEffect(() => {
    if (snapshot.unavailable || (snapshot.loaded && profiles.length === 0)) {
      heroFocus?.clear()
    }
  }, [heroFocus, profiles.length, snapshot.loaded, snapshot.unavailable])

  const handleCreate = (
    profileId: string,
    cwd: string,
    initialPrompt: string,
    stagedId?: string,
    workspaceId?: string,
    card?: HTMLElement | null,
  ): void => {
    navigation.current?.abort()
    const controller = new AbortController()
    navigation.current = controller
    let cancelMotion: (() => void) | undefined
    // The motion copies the card, so it starts before the accepted draft is cleared.
    const onAccepted = (id: string): void => {
      if (card && !controller.signal.aborted) cancelMotion = flyFirstMessage?.(card, id)
    }
    void store.create(profileId, cwd, initialPrompt, undefined, stagedId, workspaceId, onAccepted).then(async id => {
      let opened = false
      try {
        if (id === undefined || controller.signal.aborted) return
        opened = await openNativeSession(id as SessionId, controller.signal)
      } finally {
        if (!opened) cancelMotion?.()
      }
    })
  }

  return (
    <div className="acp-main" data-phase="hero">
      <header className="acp-hero-header" data-window-drag="" />
      <div className="acp-body">
        {snapshot.error !== undefined && toastSeq > 0 ? (
          <Toast
            key={toastSeq}
            text={snapshot.error}
            onDone={() => {
              setToastSeq(0)
              store.clearError()
            }}
          />
        ) : null}

        <div className="acp-scroll-body" style={scrollStyle}>
          {snapshot.unavailable ? (
            <div className="acp-hero">
              <div className="acp-loading-row">{t('sessionsDisabled')}</div>
            </div>
          ) : !snapshot.loaded ? (
            <div className="acp-hero">
              <div className="acp-loading-row">{t('loading')}</div>
            </div>
          ) : (
            <HeroForm
              locale={locale}
              profiles={profiles}
              defaultCwd={defaultCwd}
              selectedProfileId={snapshot.heroProfileId}
              stagedFocus={snapshot.stagedFocus}
              lastWorkspaceId={snapshot.lastWorkspaceId}
              staged={snapshot.state?.staged}
              staging={snapshot.heroStageBusy}
              configuringStaged={snapshot.heroConfigBusy}
              draft={snapshot.heroDraft}
              creating={snapshot.heroBusy}
              heroFocus={heroFocus}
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
              onCreate={handleCreate}
            />
          )}
        </div>
      </div>
    </div>
  )
}

function HeroForm({
  locale,
  profiles,
  defaultCwd,
  selectedProfileId,
  stagedFocus,
  lastWorkspaceId,
  staged,
  staging,
  configuringStaged,
  draft,
  creating,
  heroFocus,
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
  readonly locale: string
  readonly profiles: readonly AcpProfileView[]
  readonly defaultCwd: string
  readonly selectedProfileId: string | undefined
  readonly stagedFocus: { readonly profileId: string; readonly cwd: string } | undefined
  readonly lastWorkspaceId: string | undefined
  readonly staged: AcpStagedSessionView | undefined
  readonly staging: boolean
  readonly configuringStaged: boolean
  readonly draft: string
  readonly creating: boolean
  readonly heroFocus?: HeroFocusController | undefined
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
  readonly onCreate: (
    profileId: string,
    cwd: string,
    initialPrompt: string,
    stagedId?: string,
    workspaceId?: string,
    card?: HTMLElement | null,
  ) => void
}) {
  const cardRef = useRef<HTMLDivElement>(null)
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false)
  const [profileMenuOpen, setProfileMenuOpen] = useState(false)
  const { items: workspaces, phase: workspacePhase } = (useWorkspaces ?? fallbackWorkspaces)(
    state => state as unknown as WorkspaceListSnapshot,
  )

  const rememberedWorkspace = stagedFocus === undefined && lastWorkspaceId !== undefined
    ? workspaces.find(w => w.workspaceId === lastWorkspaceId)
    : undefined
  const awaitingWorkspace = stagedFocus === undefined && lastWorkspaceId !== undefined
    && rememberedWorkspace === undefined && workspacePhase === 'pending'
  const effectiveCwd = awaitingWorkspace ? '' : (stagedFocus?.cwd ?? rememberedWorkspace?.path ?? defaultCwd.trim())
  const selectedWorkspace = rememberedWorkspace ?? initialWorkspace(workspaces, effectiveCwd)
  const stagedMatchingCwdProfile = selectedProfileId === undefined && staged !== undefined && staged.cwd === effectiveCwd
    ? profiles.find(p => p.id === staged.profileId)
    : undefined
  const requestedProfileId = stagedFocus?.profileId ?? selectedProfileId
  const selectedProfile = (requestedProfileId !== undefined
    ? profiles.find(p => p.id === requestedProfileId)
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

  const { voice, review, fieldProps, blocksSubmit } = useComposerDraft({
    runtime: voiceRuntime, locale, draft, onDraftChange,
    renderFactorySlot: workspacePhase === 'pending' ? undefined : renderFactorySlot,
    locked: creating || selectedProfile === undefined || workspacePhase === 'pending',
    scopeKey: JSON.stringify(['hero', selectedProfile?.id, effectiveCwd, selectedWorkspace?.workspaceId]),
    workspaceId: selectedWorkspace?.workspaceId,
  })
  const focusSeq = useSyncExternalStore(
    heroFocus ? heroFocus.subscribe : NOOP_SUBSCRIBE,
    heroFocus ? heroFocus.getSnapshot : ZERO_SNAPSHOT,
  )

  useEffect(() => {
    if (!heroFocus?.isPending()) return
    const area = fieldProps.ref.current
    if (!area) return
    heroFocus.consume()
    if (creating || isBehindModal(area)) return
    if (typeof document === 'undefined' || document.activeElement !== area) {
      area.focus({ preventScroll: true })
      const end = area.value.length
      area.setSelectionRange(end, end)
    }
  }, [creating, fieldProps.ref, focusSeq, heroFocus])

  const launch = (): void => {
    const prompt = draft.trim()
    if (!canSubmit || selectedProfile === undefined || blocksSubmit || prompt === '') return
    voice.clearAction()
    onCreate(selectedProfile.id, effectiveCwd, prompt, activeStaged?.id, selectedWorkspace?.workspaceId, cardRef.current)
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
            <span className="acp-hero-badge">{t('navLabel')}</span>
          </span>
        </div>

        {profiles.length === 0 ? (
          <div className="acp-loading-row">{t('noProfiles')}</div>
        ) : (
          <>
            <div className="acp-hero-workspace-row">
              <WorkspacePicker
                open={workspacePickerOpen}
                setOpen={setWorkspacePickerOpen}
                selected={selectedWorkspace}
                cwd={effectiveCwd}
                disabled={creating}
                renderFactorySlot={renderFactorySlot}
                tConv={tConv}
                onPick={id => onWorkspacePick(id, workspaces.find(w => w.workspaceId === id)?.path)}
              />

              {profiles.length === 1 ? (
                <span className="acp-hero-agent acp-hero-profile-static" data-acp-hero-profile="" title={profiles[0]!.label}>
                  <IconAgentPresetOutlineRegular className="acp-hero-folder" size={16} />
                  <span className="acp-hero-workspace-label">{profiles[0]!.label}</span>
                </span>
              ) : (
                <span className="acp-hero-agent-anchor">
                  <Menu
                    open={profileMenuOpen}
                    onClose={() => setProfileMenuOpen(false)}
                    portal
                    align="start"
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
                        className="acp-hero-agent"
                        data-acp-hero-profile=""
                        disabled={creating}
                        aria-label={t('profile')}
                        aria-haspopup="menu"
                        aria-expanded={profileMenuOpen}
                        onClick={() => setProfileMenuOpen(open => !open)}
                      >
                        <IconAgentPresetOutlineRegular className="acp-hero-folder" size={16} />
                        <span className="acp-hero-workspace-label">
                          {selectedProfile?.label ?? t('profile')}
                        </span>
                        <IconChevronDownOutlineRegular className="acp-hero-chevron" />
                      </button>
                    )}
                  />
                </span>
              )}

              {stagedReady ? (
                <div className="acp-hero-options">
                  <Tooltip label={stageButtonLabel} side="top" portal>
                    <button
                      type="button"
                      className="acp-hero-stage-btn"
                      data-acp-hero-stage="loaded"
                      disabled={creating || selectedProfile === undefined || effectiveCwd === ''}
                      aria-label={stageButtonLabel}
                      title={stageButtonLabel}
                      onClick={() => onUnstage(activeStaged?.id)}
                    >
                      <IconRefreshOutlineRegular size={14} />
                    </button>
                  </Tooltip>
                </div>
              ) : null}
            </div>

            <div ref={cardRef} className="acp-composer-card acp-composer-hero" data-composer-card="">
              <div className="acp-composer-scroll">
                <textarea
                  {...fieldProps}
                  rows={2}
                  disabled={creating}
                  placeholder={t('heroPlaceholder', { agent: selectedProfile?.label ?? t('agent') })}
                  aria-label={t('heroPlaceholder', { agent: selectedProfile?.label ?? t('agent') })}
                  onKeyDown={event => {
                    if (event.key !== 'Enter' || event.shiftKey) return
                    if (event.nativeEvent.isComposing || event.keyCode === 229 || blocksSubmit) return
                    event.preventDefault()
                    launch()
                  }}
                />
              </div>
              <AcpComposerRow
                leading={!stagedReady ? (
                  <Tooltip label={stageButtonLabel} side="top" portal>
                    <button
                      type="button"
                      className="acp-chip-btn"
                      data-acp-hero-stage={stagedLoading ? 'loading' : 'idle'}
                      disabled={creating || selectedProfile === undefined || effectiveCwd === ''}
                      aria-label={stageButtonLabel}
                      onClick={() => {
                        if (stagedLoading) {
                          onUnstage(activeStaged?.id)
                        } else if (selectedProfile !== undefined && effectiveCwd !== '') {
                          onStage(selectedProfile.id, effectiveCwd)
                        }
                      }}
                    >
                      <span className="acp-chip-icon">
                        {stagedLoading
                          ? <IconLoadingOutlineRegular size={14} className="acp-spin-icon" />
                          : <IconPlayOutlineRegular size={14} />}
                      </span>
                      <span className="acp-chip-label">{stageButtonLabel}</span>
                    </button>
                  </Tooltip>
                ) : undefined}
                controls={stagedReady && activeStaged !== undefined ? {
                  scopeKey: `staged:${activeStaged.id}`,
                  configOptions: activeStaged.configOptions,
                  disabled: creating || configuringStaged,
                  onSelectValue: (optionId, value) => onStageConfig(activeStaged.id, optionId, value),
                } : undefined}
                voice={voice}
                review={review}
                t={t}
              >
                <Tooltip label={creating ? t('creating') : tConv('input.send')} side="top" portal>
                  <button
                    type="button"
                    className="acp-send"
                    data-sending={creating ? '' : undefined}
                    aria-label={creating ? t('creating') : tConv('input.send')}
                    disabled={!canSubmit || draft.trim() === '' || blocksSubmit}
                    onClick={launch}
                  >
                    {creating
                      ? <IconLoadingOutlineRegular size={16} className="acp-spin-icon" />
                      : <IconSendOutlineRegular size={16} />}
                  </button>
                </Tooltip>
              </AcpComposerRow>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
