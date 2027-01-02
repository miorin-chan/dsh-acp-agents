/**
 * Pure-plugin integration embedding interactive ACP controls directly inside
 * DSH's native `InputBar` and Lexical `DraftEditor`.
 *
 * Delegates draft serialization, attachment encoding, composer target
 * resolution, and `ctx.conversation` routing to focused helper modules while
 * keeping the four slot components hoisted as top-level `memo` components.
 *
 * @module @miorin/dsh-acp-agents/client/input-integration
 */

import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import type { Context } from '@deepseek-ai/cordis'
import {
  Button,
  IconLoadingOutlineRegular,
  IconPlayOutlineRegular,
  IconSendOutlineRegular,
  IconSettingsOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconTriangleRightFillRegular,
  Menu,
  Tooltip,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { modelOptions } from '@miorin/acp-client/core'
import { isComposingEvent, isExclusiveModifier } from '@miorin/workbench-ui/keyboard'
import { createPortal } from '@miorin/workbench-ui/portal'
import type {
  AcpConfigOption,
  AcpConfigValue,
  AcpConversationView,
  AcpProfileView,
} from '../lib/session-protocol.js'
import { OWNED_COMPOSER, useAncestorFlag } from './ancestor-flag.js'
import {
  buildOfflineHeroOptions,
  readScopeServices,
  resolveComposerTarget,
  type InputStateLike,
  type ResolvedTarget,
  type SessionSummaryLike,
  type WorkspaceItemLike,
} from './composer-target.js'
import { createConversationBridge, type SubmitSessionFn } from './conversation-bridge.js'
import { SESSION_NS, type ConversationT, type SessionT } from './locale.js'
import type { FirstMessageMotionLike } from './message-motion.js'
import {
  createSubmissionRuntime,
  resolveBusySubmitMode,
  type BusyEnterBehavior,
  type SubmissionRuntime,
} from './presentation-policy.js'
import { releaseBlockersForConversation, type SessionDialogRequest } from './session-actions.js'
import {
  AcpModelEffortSelector,
  currentDisplayName,
  isModeOption,
  menuEntriesForOption,
  OPTION_VALUE_SEP,
  optionLabel,
  ToolbarSelector,
} from './session-composer.js'
import {
  canSteerConversation,
  hasPendingInteraction,
  resolveHeroModeForBlank,
  resolveHeroSelectionSeq,
  type AcpSessionStore,
} from './session-store.js'

export { buildOfflineHeroOptions }

const COMPOSER_CARD_SELECTOR = '[data-composer-card]'
const COMPOSER_EDITOR_SELECTOR = '[data-composer-input][contenteditable="true"]'
const HIGHLIGHTED_CANDIDATE_SELECTOR = '[data-trigger-menu] [role="listbox"][aria-activedescendant]'

interface DynamicSlotHost {
  inject(slot: string, callback: () => () => void): () => void
  register(
    options: {
      readonly name: string
      readonly id?: string
      readonly order?: number
      readonly priority?: number
      readonly locale?: string
      readonly select?: (owner: Record<string, unknown>) => unknown
    },
    component: (props: Record<string, unknown>) => unknown,
  ): () => void
}

interface ComposerEnterHandler {
  readonly anchor: HTMLElement
  handleEnter(accelerated: boolean, editor: HTMLElement, card: HTMLElement): boolean
}

type AttachEnterHandler = (card: HTMLElement, handler: ComposerEnterHandler) => () => void
const ComposerEnterContext = createContext<AttachEnterHandler | null>(null)

interface InputBridgeEnv {
  readonly scope: Pick<Context, 'get'>
  readonly store: AcpSessionStore
  readonly activeSubmission: SubmissionRuntime
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly openDialog: (request: SessionDialogRequest) => void
  readonly submitSession: SubmitSessionFn
}

function AcpExtraConfigControls({
  scopeKey,
  profile,
  configOptions,
  modeFallback,
  disabled,
  onSelectValue,
  t,
}: {
  readonly scopeKey: string
  readonly profile: AcpProfileView | undefined
  readonly configOptions: readonly AcpConfigOption[]
  readonly modeFallback: AcpConversationView['modeFallback']
  readonly disabled: boolean
  readonly onSelectValue: (optionId: string, value: AcpConfigValue) => void
  readonly t: SessionT
}) {
  const [extraOpen, setExtraOpen] = useState(false)
  useEffect(() => { setExtraOpen(false) }, [scopeKey])

  const { model: rawModelOpt, effort: rawEffortOpt } = modelOptions(configOptions, profile)
  const modeOpt = configOptions.find(isModeOption)
  const primaryIds = new Set(
    [rawModelOpt?.id, rawEffortOpt?.id, modeOpt?.id].filter((id): id is string => id !== undefined),
  )
  const extraOptions = configOptions.filter(option => !primaryIds.has(option.id))

  const extraItems: MenuEntry[] = extraOptions.map(option => {
    const label = optionLabel(option, t)
    const valueText = currentDisplayName(option, t)
    if (option.type === 'boolean') {
      return {
        id: `${option.id}${OPTION_VALUE_SEP}toggle`,
        label: `${label}: ${valueText}`,
        icon: <IconSlidersTwoOutlineRegular size={14} />,
      }
    }
    return {
      id: `${option.id}${OPTION_VALUE_SEP}current`,
      label: `${label}: ${valueText}`,
      icon: <IconSlidersTwoOutlineRegular size={14} />,
      submenu: menuEntriesForOption(option, t),
    }
  })

  return (
    <>
      {modeOpt !== undefined ? (
        <ToolbarSelector
          key={scopeKey}
          option={modeOpt}
          modeFallback={modeFallback}
          disabled={disabled}
          onSelectValue={onSelectValue}
          t={t}
        />
      ) : null}
      {extraItems.length > 0 ? (
        <Menu
          open={extraOpen}
          onClose={() => setExtraOpen(false)}
          portal
          align="start"
          side="top"
          items={extraItems}
          onSelect={id => {
            setExtraOpen(false)
            const split = id.indexOf(OPTION_VALUE_SEP)
            if (split < 0) return
            const optionId = id.slice(0, split)
            const rawValue = id.slice(split + 1)
            const option = configOptions.find(candidate => candidate.id === optionId)
            if (option === undefined) return
            if (option.type === 'boolean') onSelectValue(option.id, option.currentValue !== true)
            else onSelectValue(option.id, rawValue)
          }}
          anchor={(
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              aria-label={t('configuration')}
              title={t('configuration')}
              aria-haspopup="menu"
              aria-expanded={extraOpen}
              icon={<IconSettingsOutlineRegular size={14} />}
              onClick={() => setExtraOpen(prev => !prev)}
            />
          )}
        />
      ) : null}
    </>
  )
}

function SendArrowIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path
        d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z"
        fill="currentColor"
      />
    </svg>
  )
}

function StopSquareIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
    </svg>
  )
}

function SpinnerIcon() {
  return (
    <svg className="acp-spin-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="2" />
      <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

function AcpPrimaryActionButtons({
  target,
  sessionId,
  empty,
  plainMessageDraft,
  sending,
  steering,
  creating,
  cancelling,
  busyEnter,
  queuedCount,
  onSendClick,
  onResumeQueue,
  onStop,
  t,
  tConv,
}: {
  readonly target: Exclude<ResolvedTarget, { readonly kind: 'native' }>
  readonly sessionId: string
  readonly empty: boolean
  readonly plainMessageDraft: boolean
  readonly sending: boolean
  readonly steering: boolean
  readonly creating: boolean
  readonly cancelling: boolean
  readonly busyEnter: BusyEnterBehavior
  readonly queuedCount: number
  readonly onSendClick: (mode: 'prompt' | 'queue' | 'steer') => void
  readonly onResumeQueue: () => void
  readonly onStop: (force: boolean) => void
  readonly t: SessionT
  readonly tConv: ConversationT
}) {
  const keepFocus = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    event.preventDefault()
  }

  if (target.kind === 'hero') {
    const disabled = target.cwd === '' || empty || creating
    const label = creating ? t('creating') : tConv('input.send')
    return (
      <Tooltip label={label} side="top" delayMs={500} disabled={disabled} portal>
        <button
          type="button"
          className="acp-primary-btn"
          data-acp-primary=""
          data-sending={creating ? '' : undefined}
          aria-busy={creating}
          aria-label={label}
          disabled={disabled}
          onMouseDown={keepFocus}
          onClick={() => onSendClick('prompt')}
        >
          {creating ? <SpinnerIcon /> : <SendArrowIcon />}
        </button>
      </Tooltip>
    )
  }

  const { view, readOnly } = target
  const running = view.status === 'running' || view.status === 'starting'
  const forceStop = cancelling && view.status === 'running'
  const canSteerNow = !readOnly && canSteerConversation(view, cancelling)
  const canResumeQueue = !running && !cancelling && !readOnly && empty && queuedCount > 0 && !hasPendingInteraction(view)
  const busyMode = resolveBusySubmitMode(busyEnter, running, false, canSteerNow)
  const stopLabel = forceStop ? t('forceStop') : cancelling ? t('cancelling') : tConv('input.stop')
  const stopDisabled = cancelling && !forceStop

  if (running) {
    const followUpMode: 'queue' | 'steer' = busyMode === 'steer' ? 'steer' : 'queue'
    const followUpSending = sending || steering
    const primaryStops = !followUpSending && (empty || readOnly || cancelling)
    const interruptible = followUpSending && !cancelling
    const followUpDisabled = readOnly || followUpSending
    const followUpLabel = followUpSending ? tConv('input.sending')
      : !plainMessageDraft ? tConv('input.send')
      : followUpMode === 'steer' ? tConv('input.send.steer') : tConv('input.send.queue')

    if (primaryStops) {
      return (
        <Tooltip label={stopLabel} side="top" delayMs={500} disabled={stopDisabled} portal>
          <button
            type="button"
            className="acp-primary-btn"
            data-acp-primary=""
            data-acp-primary-stop=""
            data-force-stop={forceStop ? '' : undefined}
            aria-label={stopLabel}
            disabled={stopDisabled}
            onMouseDown={keepFocus}
            onClick={() => onStop(forceStop)}
          >
            <StopSquareIcon />
          </button>
        </Tooltip>
      )
    }

    return (
      <>
        {interruptible ? (
          <Tooltip label={stopLabel} side="top" delayMs={500} disabled={stopDisabled} portal>
            <button
              type="button"
              className="acp-primary-btn"
              data-acp-primary=""
              data-acp-primary-stop=""
              data-force-stop={forceStop ? '' : undefined}
              aria-label={stopLabel}
              disabled={stopDisabled}
              onMouseDown={keepFocus}
              onClick={() => onStop(forceStop)}
            >
              <StopSquareIcon />
            </button>
          </Tooltip>
        ) : null}
        <Tooltip label={followUpLabel} side="top" delayMs={500} disabled={followUpDisabled} portal>
          <button
            type="button"
            className="acp-primary-btn"
            data-acp-primary=""
            data-submit-mode={followUpMode}
            data-sending={followUpSending ? '' : undefined}
            aria-busy={followUpSending ? true : (canSteerNow && plainMessageDraft ? false : undefined)}
            aria-label={followUpLabel}
            disabled={followUpDisabled}
            onMouseDown={keepFocus}
            onClick={event => {
              const clickMode = resolveBusySubmitMode(busyEnter, running, isExclusiveModifier(event.nativeEvent), canSteerNow)
              onSendClick(clickMode)
            }}
          >
            {followUpSending ? <SpinnerIcon /> : <SendArrowIcon />}
          </button>
        </Tooltip>
      </>
    )
  }

  if (canResumeQueue) {
    const label = tConv('queue.resume')
    return (
      <Tooltip label={label} side="top" delayMs={500} disabled={sending} portal>
        <button
          type="button"
          className="acp-primary-btn"
          data-acp-primary=""
          data-acp-resume-queue={sessionId}
          aria-label={label}
          disabled={sending}
          onMouseDown={keepFocus}
          onClick={onResumeQueue}
        >
          <IconTriangleRightFillRegular size={16} className="acp-continue-icon" />
        </button>
      </Tooltip>
    )
  }

  const sendDisabled = readOnly || empty || sending
  const sendLabel = sending ? tConv('input.sending') : tConv('input.send')
  return (
    <Tooltip label={sendLabel} side="top" delayMs={500} disabled={sendDisabled} portal>
      <button
        type="button"
        className="acp-primary-btn"
        data-acp-primary=""
        data-sending={sending ? '' : undefined}
        aria-busy={sending}
        aria-label={sendLabel}
        disabled={sendDisabled}
        onMouseDown={keepFocus}
        onClick={() => onSendClick('prompt')}
      >
        {sending ? <SpinnerIcon /> : <SendArrowIcon />}
      </button>
    </Tooltip>
  )
}

interface SlotInputProps extends Record<string, unknown> {
  readonly env: InputBridgeEnv
}

const AcpInputLeft = function AcpInputLeft({ env, ...props }: SlotInputProps) {
  const { scope, store, activeSubmission, t, openDialog, submitSession } = env
  const sessionId = props.sessionId as string
  const useSessions = props.useSessions as (<T>(selector: (state: { readonly byId: Readonly<Record<string, SessionSummaryLike | undefined>> }) => T) => T) | undefined
  const useWorkspaces = props.useWorkspaces as (<T>(selector: (state: { readonly items: readonly WorkspaceItemLike[] }) => T) => T) | undefined
  const useSessionRetainInfo = props.useSessionRetainInfo as (<T>(selector: (info: { readonly retainedBy?: { readonly mainView?: number } } | undefined) => T) => T) | undefined
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const busyEnter = useSyncExternalStore(activeSubmission.subscribe, activeSubmission.getSnapshot)
  const session = typeof useSessions === 'function' ? useSessions(state => state.byId[sessionId]) : undefined
  const workspaces = typeof useWorkspaces === 'function' ? useWorkspaces(state => state.items) : []
  const isMain = typeof useSessionRetainInfo === 'function'
    ? useSessionRetainInfo(info => (info?.retainedBy?.mainView ?? 0) > 0)
    : true
  const attachEnter = useContext(ComposerEnterContext)
  const markerRef = useRef<HTMLSpanElement>(null)

  const workspace = workspaces.find(item => item.sessionIds?.includes(sessionId) === true)
    ?? workspaces.find(item => session?.cwd?.trim() && item.path === session.cwd.trim())
  const target = resolveComposerTarget(snapshot, sessionId, session, workspaces, store.isWorkspaceDefaultsReady(workspace?.workspaceId))
  const isActive = target.kind === 'active'

  useEffect(() => {
    if (!isActive) return undefined
    return store.watchConversation(sessionId)
  }, [isActive, sessionId, store])

  const activeCwd = isActive ? target.view.cwd : undefined
  const activeWorkspaceId = isActive ? target.view.workspaceId : undefined
  useEffect(() => {
    if (!isActive || !isMain) return
    store.setMainSessionContext({ sessionId, isBlank: false, cwd: activeCwd, workspaceId: activeWorkspaceId })
  }, [activeCwd, activeWorkspaceId, isActive, isMain, sessionId, store])

  const heroSelectionSeq = resolveHeroSelectionSeq(snapshot, sessionId)
  const heroAutoLoadEligible = isMain
    && target.kind === 'hero'
    && target.workspaceDefaultsReady
    && target.cwd !== ''
    && target.autoLoad
    && snapshot.loaded
    && !snapshot.unavailable
    && !snapshot.heroBusy
  const heroAutoLoadKey = heroAutoLoadEligible
    ? `${sessionId}\0${String(heroSelectionSeq)}\0${target.profileId}\0${target.cwd}`
    : undefined
  const heroHasMatchingStaged = target.kind === 'hero' && target.staged !== undefined
  const heroProfileId = target.kind === 'hero' ? target.profileId : undefined
  const heroCwd = target.kind === 'hero' ? target.cwd : undefined
  const heroWorkspaceId = target.kind === 'hero' ? target.workspaceId : undefined
  const heroDraftOptions = target.kind === 'hero' ? target.draftOptions : undefined

  useEffect(() => {
    if (heroAutoLoadKey === undefined || heroProfileId === undefined || heroCwd === undefined) return
    const liveSnapshot = store.getSnapshot()
    const liveMode = resolveHeroModeForBlank(liveSnapshot, sessionId, heroWorkspaceId)
    if (
      !liveSnapshot.loaded
      || liveSnapshot.unavailable
      || liveSnapshot.heroBusy
      || resolveHeroSelectionSeq(liveSnapshot, sessionId) !== heroSelectionSeq
      || liveMode.kind !== 'acp'
      || liveMode.profileId !== heroProfileId
    ) {
      return
    }
    const liveStaged = liveSnapshot.state?.staged
    if (liveStaged !== undefined && liveStaged.profileId === heroProfileId && liveStaged.cwd === heroCwd) {
      store.claimHeroAutoLoad(heroAutoLoadKey)
      return
    }
    if (liveSnapshot.heroStageBusy) return
    if (!store.claimHeroAutoLoad(heroAutoLoadKey)) return
    void store.stageHero(heroProfileId, heroCwd, heroDraftOptions)
  }, [heroAutoLoadKey, heroCwd, heroDraftOptions, heroHasMatchingStaged, heroProfileId, heroSelectionSeq, heroWorkspaceId, sessionId, snapshot.heroStageBusy, store])

  const handleEnter = useCallback((accelerated: boolean, editor: HTMLElement, card: HTMLElement): boolean => {
    if (card.hasAttribute('data-composer-expanded') && !accelerated) return false
    const latestSnapshot = store.getSnapshot()
    const latestWs = workspaces.find(item => item.sessionIds?.includes(sessionId) === true)
      ?? workspaces.find(item => session?.cwd?.trim() && item.path === session.cwd.trim())
    const latestTarget = resolveComposerTarget(latestSnapshot, sessionId, session, workspaces, store.isWorkspaceDefaultsReady(latestWs?.workspaceId))
    if (latestTarget.kind === 'native') return false
    if (latestTarget.kind === 'active' && latestTarget.readOnly) return true

    const { sessions, conversation } = readScopeServices(scope)
    const binding = sessions?.binding?.(sessionId as SessionId)
    if (binding === undefined || conversation?.input?.for === undefined) return false
    const shell = conversation.input.for(binding.ctx)
    const inputState = shell.state.getSnapshot()
    if (inputState.phase !== 'plain') return false

    const empty = inputState.draft.trim() === '' && inputState.attachmentIds.length === 0
    if (latestTarget.kind === 'hero') {
      if (!empty) void submitSession(sessionId, latestTarget, 'prompt', card, editor, 'enter')
      return true
    }

    const { view } = latestTarget
    const running = view.status === 'running' || view.status === 'starting'
    const cancelling = view.cancelling || latestSnapshot.cancellingIds.includes(sessionId)
    const queuedItems = view.queuedPrompts ?? []
    const canSteerNow = canSteerConversation(view, cancelling)
    if (empty) {
      if (accelerated && canSteerNow && queuedItems.length && queuedItems.every(item => item.state === 'pending')) {
        void store.steerAllQueued(sessionId)
      }
      return true
    }
    const mode = running
      ? resolveBusySubmitMode(busyEnter, running, accelerated, canSteerNow)
      : 'prompt'
    void submitSession(sessionId, latestTarget, mode, card, editor, 'enter')
    return true
  }, [busyEnter, scope, session, sessionId, store, submitSession, workspaces])

  useLayoutEffect(() => {
    const anchor = markerRef.current
    if (target.kind === 'native' || attachEnter === null || anchor === null) return undefined
    const card = anchor.closest<HTMLElement>(COMPOSER_CARD_SELECTOR)
    if (card === null) return undefined
    return attachEnter(card, { anchor, handleEnter })
  }, [attachEnter, handleEnter, target.kind])
  useAncestorFlag(markerRef, COMPOSER_CARD_SELECTOR, OWNED_COMPOSER, target.kind !== 'native')

  if (target.kind === 'native') return null

  if (target.kind === 'hero') {
    const stagedReady = target.staged?.status === 'ready'
    const stagedLoading = target.staged?.status === 'starting' || (snapshot.heroStageBusy && !stagedReady)
    const stageButtonLabel = stagedLoading ? t('cancelLoadingClient') : t('loadClient')
    const profile = snapshot.state?.profiles.find(p => p.id === target.profileId)
    return (
      <>
        <span ref={markerRef} data-acp-composer="hero" hidden />
        {!stagedReady ? (
          <>
            <Tooltip label={stageButtonLabel} side="top" portal>
              <button
                type="button"
                className="acp-chip-btn"
                data-acp-hero-stage={stagedLoading ? 'loading' : 'idle'}
                disabled={snapshot.heroBusy || target.cwd === ''}
                aria-label={stageButtonLabel}
                onClick={() => {
                  if (stagedLoading) void store.unstageHero(target.staged?.id)
                  else if (target.cwd !== '') void store.stageHero(target.profileId, target.cwd, target.draftOptions)
                }}
              >
                <span className="acp-chip-icon" aria-hidden="true">
                  {stagedLoading
                    ? <IconLoadingOutlineRegular size={14} className="acp-spin-icon" />
                    : <IconPlayOutlineRegular size={14} />}
                </span>
                <span className="acp-chip-label">{stageButtonLabel}</span>
              </button>
            </Tooltip>
            {target.offlineOptions.length > 0 ? (
              <AcpExtraConfigControls
                scopeKey={`offline:${sessionId}:${target.profileId}`}
                profile={profile}
                configOptions={target.offlineOptions}
                modeFallback={undefined}
                disabled={snapshot.heroBusy || snapshot.heroConfigBusy || stagedLoading}
                onSelectValue={(optionId, value) => {
                  store.setHeroDraftOption(sessionId, target.profileId, optionId, value)
                }}
                t={t}
              />
            ) : null}
          </>
        ) : target.staged !== undefined ? (
          <AcpExtraConfigControls
            scopeKey={`staged:${target.staged.id}`}
            profile={profile}
            configOptions={target.staged.configOptions}
            modeFallback={target.staged.modeFallback}
            disabled={snapshot.heroBusy || snapshot.heroConfigBusy}
            onSelectValue={(optionId, value) => {
              if (target.staged !== undefined) {
                void store.setHeroConfig(target.staged.id, optionId, value, { sessionId, profileId: target.profileId })
              }
            }}
            t={t}
          />
        ) : null}
      </>
    )
  }

  const { view, readOnly } = target
  const convBusy = snapshot.busyIds.includes(sessionId)
  const sending = snapshot.sendingIds.includes(sessionId)
  const steering = snapshot.steeringIds.includes(sessionId)
  const running = view.status === 'running' || view.status === 'starting'
  const canInlineRelease = !readOnly
    && view.hasSession
    && releaseBlockersForConversation(view, {
      requestInFlight: convBusy || sending || steering,
    }).length === 0

  return (
    <>
      <span ref={markerRef} data-acp-composer="active" hidden />
      <AcpExtraConfigControls
        scopeKey={sessionId}
        profile={snapshot.state?.profiles.find(p => p.id === view.profileId)}
        configOptions={view.configOptions}
        modeFallback={view.modeFallback}
        disabled={readOnly || running || convBusy || sending || steering}
        onSelectValue={(optionId, value) => { void store.setConfig(optionId, value, sessionId) }}
        t={t}
      />
      {canInlineRelease ? (
        <button
          type="button"
          className="acp-chip-btn"
          data-acp-release="composer"
          title={t('takeover.action')}
          aria-label={t('takeover.action')}
          onClick={() => openDialog({ kind: 'release', sessionId })}
        >
          <span className="acp-chip-icon" aria-hidden="true">
            <IconSendOutlineRegular size={12} />
          </span>
          <span className="acp-chip-label">{t('takeover.action')}</span>
        </button>
      ) : null}
    </>
  )
}

const AcpInputRight = function AcpInputRight({ env, ...props }: SlotInputProps) {
  const { store, activeSubmission, t, tConv, submitSession } = env
  const sessionId = props.sessionId as string
  const useSessions = props.useSessions as (<T>(selector: (state: { readonly byId: Readonly<Record<string, SessionSummaryLike | undefined>> }) => T) => T) | undefined
  const useWorkspaces = props.useWorkspaces as (<T>(selector: (state: { readonly items: readonly WorkspaceItemLike[] }) => T) => T) | undefined
  const useInput = props.useInput as (<T>(selector: (state: InputStateLike) => T) => T) | undefined
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const busyEnter = useSyncExternalStore(activeSubmission.subscribe, activeSubmission.getSnapshot)
  const session = typeof useSessions === 'function' ? useSessions(state => state.byId[sessionId]) : undefined
  const workspaces = typeof useWorkspaces === 'function' ? useWorkspaces(state => state.items) : []
  const inputDraft = typeof useInput === 'function' ? useInput(state => state.draft) : ''
  const attachmentCount = typeof useInput === 'function' ? useInput(state => state.attachmentIds.length) : 0
  const inputPhase = typeof useInput === 'function' ? useInput(state => state.phase) : 'plain'
  const anchorRef = useRef<HTMLSpanElement>(null)
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null)

  const workspace = workspaces.find(item => item.sessionIds?.includes(sessionId) === true)
    ?? workspaces.find(item => session?.cwd?.trim() && item.path === session.cwd.trim())
  const target = resolveComposerTarget(snapshot, sessionId, session, workspaces, store.isWorkspaceDefaultsReady(workspace?.workspaceId))

  useLayoutEffect(() => {
    const anchor = anchorRef.current
    if (target.kind === 'native' || anchor === null) {
      setPortalTarget(null)
      return
    }
    const slotHost = anchor.closest('[data-slot="conversation.input.right"]')
    const trailing = slotHost?.parentElement?.parentElement ?? null
    setPortalTarget(trailing instanceof HTMLElement ? trailing : null)
  }, [target.kind])

  if (target.kind === 'native') return null

  const heroStagedReady = target.kind === 'hero' && target.staged?.status === 'ready'
  const heroStagedLoading = target.kind === 'hero'
    && (target.staged?.status === 'starting' || (snapshot.heroStageBusy && !heroStagedReady))
  const configOptions = target.kind === 'hero'
    ? (heroStagedReady && target.staged !== undefined ? target.staged.configOptions : target.offlineOptions)
    : target.view.configOptions
  const profileId = target.kind === 'hero' ? target.profileId : target.view.profileId
  const profileLabel = target.kind === 'hero' ? target.profileLabel : target.view.profileLabel
  const bindingId = target.kind === 'hero'
    ? (heroStagedReady && target.staged !== undefined ? target.staged.id : `offline:${target.profileId}`)
    : target.view.id
  const bindingConflict = target.kind === 'hero'
    ? (heroStagedReady ? target.staged?.modelConfigConflict : undefined)
    : target.view.modelConfigConflict
  const hasSelectorBinding = target.kind === 'active' || heroStagedReady || configOptions.length > 0
  const profile = snapshot.state?.profiles.find(p => p.id === profileId)
  const { model: rawModelOpt, effort: rawEffortOpt } = modelOptions(configOptions, profile)
  const modelSelectOpt = rawModelOpt?.type === 'select' ? rawModelOpt : undefined
  const effortSelectOpt = rawEffortOpt?.type === 'select' ? rawEffortOpt : undefined
  const modelBoolOpt = rawModelOpt?.type === 'boolean' ? rawModelOpt : undefined
  const effortBoolOpt = rawEffortOpt?.type === 'boolean' ? rawEffortOpt : undefined
  const pending = target.kind === 'hero' ? snapshot.heroConfigBusy : snapshot.busyIds.includes(sessionId)
  const controlsDisabled = pending || (target.kind === 'hero'
    ? (snapshot.heroBusy || (!heroStagedReady && heroStagedLoading))
    : target.readOnly || target.view.status === 'running' || target.view.status === 'starting'
      || snapshot.sendingIds.includes(sessionId) || snapshot.steeringIds.includes(sessionId))
  const onSelectConfig = (optionId: string, value: AcpConfigValue): void => {
    if (target.kind === 'hero') {
      if (heroStagedReady && target.staged !== undefined) {
        void store.setHeroConfig(target.staged.id, optionId, value, { sessionId, profileId: target.profileId })
      } else if (optionId === rawModelOpt?.id || optionId === rawEffortOpt?.id) {
        void store.setOfflineProfileConfig(target.profileId, optionId, value)
      } else {
        store.setHeroDraftOption(sessionId, target.profileId, optionId, value)
      }
    } else {
      void store.setConfig(optionId, value, sessionId)
    }
  }

  const empty = inputDraft.trim() === '' && attachmentCount === 0
  const plainMessageDraft = !empty && inputPhase === 'plain' && !inputDraft.trimStart().startsWith('/')
  const queuedItems = target.kind === 'active' ? target.view.queuedPrompts ?? [] : []
  const sending = snapshot.sendingIds.includes(sessionId) || snapshot.busyIds.includes(sessionId) || inputPhase === 'sending'
  const steering = snapshot.steeringIds.includes(sessionId)
  const cancelling = target.kind === 'active'
    && (target.view.cancelling || snapshot.cancellingIds.includes(sessionId))

  const onSendClick = (mode: 'prompt' | 'queue' | 'steer'): void => {
    const card = anchorRef.current?.closest<HTMLElement>(COMPOSER_CARD_SELECTOR) ?? null
    const editorEl = card?.querySelector<HTMLElement>(COMPOSER_EDITOR_SELECTOR) ?? null
    void submitSession(sessionId, target, mode, card, editorEl, 'click')
  }

  return (
    <>
      <span ref={anchorRef} hidden />
      {effortBoolOpt !== undefined ? (
        <ToolbarSelector option={effortBoolOpt} disabled={controlsDisabled} onSelectValue={onSelectConfig} t={t} />
      ) : null}
      {modelBoolOpt !== undefined ? (
        <ToolbarSelector option={modelBoolOpt} disabled={controlsDisabled} onSelectValue={onSelectConfig} t={t} />
      ) : null}
      {hasSelectorBinding && <AcpModelEffortSelector
        key={bindingId}
        modelOption={modelSelectOpt}
        effortOption={effortSelectOpt}
        conflict={bindingConflict}
        pending={pending}
        confirm={() => {
          const toggle = modelBoolOpt ?? effortBoolOpt
          if (toggle) onSelectConfig(toggle.id, toggle.currentValue)
          else if (target.kind === 'hero' && heroStagedReady && target.staged !== undefined) {
            void store.confirmConfig('stage_config_confirm', target.staged.id)
          } else if (target.kind === 'active') {
            void store.confirmConfig('config_confirm', target.view.id)
          }
        }}
        presets={snapshot.modelPresets && modelSelectOpt ? {
          service: snapshot.modelPresets,
          profileId,
          profileLabel,
          profile,
          configOptions,
          catalog: snapshot.state?.observedCatalogs?.[profileId],
          lastUsed: target.kind === 'active' ? target.view.lastUsed : undefined,
          apply: choice => target.kind === 'hero'
            ? (heroStagedReady && target.staged !== undefined
                ? store.applyModel('stage_config_model', target.staged.id, choice)
                : store.applyOfflineModel(target.profileId, choice))
            : store.applyModel('config_model', target.view.id, choice),
        } : undefined}
        disabled={controlsDisabled}
        onSelectValue={onSelectConfig}
        t={t}
      />}
      {portalTarget !== null
        ? createPortal(
            <AcpPrimaryActionButtons
              target={target}
              sessionId={sessionId}
              empty={empty}
              plainMessageDraft={plainMessageDraft}
              sending={sending}
              steering={steering}
              creating={snapshot.heroBusy}
              cancelling={cancelling}
              busyEnter={busyEnter}
              queuedCount={queuedItems[0]?.state === 'pending' ? queuedItems.length : 0}
              onSendClick={onSendClick}
              onResumeQueue={() => {
                const first = queuedItems[0]
                if (first?.state === 'pending') void store.sendQueuedNow(first, sessionId)
              }}
              onStop={force => { void store.cancel(sessionId, force) }}
              t={t}
              tConv={tConv}
            />,
            portalTarget,
          )
        : null}
    </>
  )
}

const AcpHeroInputFrame = memo(function AcpHeroInputFrame({ children }: { readonly children?: ReactNode }) {
  const [handlers] = useState(() => new WeakMap<Element, ComposerEnterHandler>())
  const compositionEnd = useRef<{ readonly target: EventTarget; readonly time: number } | null>(null)
  const attach = useCallback<AttachEnterHandler>((card, handler) => {
    handlers.set(card, handler)
    return () => {
      if (handlers.get(card) === handler) handlers.delete(card)
    }
  }, [handlers])

  const onKeyDownCapture = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (
      event.key !== 'Enter'
      || (event.metaKey && event.ctrlKey)
      || event.altKey
      || event.shiftKey
      || event.getModifierState('AltGraph')
      || event.repeat
      || event.defaultPrevented
      || isComposingEvent(event)
    ) {
      return
    }
    const editor = event.target
    if (
      !(editor instanceof HTMLElement)
      || editor !== editor.ownerDocument.activeElement
      || !editor.matches(COMPOSER_EDITOR_SELECTOR)
      || !event.currentTarget.contains(editor)
      || editor.hasAttribute('data-composer-composing')
    ) {
      return
    }
    const ended = compositionEnd.current
    if (ended?.target === editor && Date.now() - ended.time < 10) return
    const card = editor.closest<HTMLElement>(COMPOSER_CARD_SELECTOR)
    if (
      card === null
      || card.querySelector('[data-acp-composer]') === null
      || card.querySelector(HIGHLIGHTED_CANDIDATE_SELECTOR) !== null
    ) {
      return
    }
    const handler = handlers.get(card)
    if (handler === undefined || !card.contains(handler.anchor)) return
    const accelerated = Boolean(event.metaKey || event.ctrlKey)
    if (card.hasAttribute('data-composer-expanded') && !accelerated) return
    if (handler.handleEnter(accelerated, editor, card)) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  return (
    <ComposerEnterContext.Provider value={attach}>
      <div
        style={{ display: 'contents' }}
        data-acp-input-frame=""
        onCompositionEndCapture={event => {
          compositionEnd.current = { target: event.target, time: Date.now() }
        }}
        onKeyDownCapture={onKeyDownCapture}
      >
        {children}
      </div>
    </ComposerEnterContext.Provider>
  )
})

const AcpInputPlaceholder = function AcpInputPlaceholder({
  store,
  t,
  tConv,
  ...props
}: Record<string, unknown> & {
  readonly store: AcpSessionStore
  readonly t: SessionT
  readonly tConv: ConversationT
}) {
  const sessionId = props.matched as string
  const useSessions = props.useSessions as (<T>(selector: (state: { readonly byId: Readonly<Record<string, SessionSummaryLike | undefined>> }) => T) => T) | undefined
  const useWorkspaces = props.useWorkspaces as (<T>(selector: (state: { readonly items: readonly WorkspaceItemLike[] }) => T) => T) | undefined
  const useInput = props.useInput as (<T>(selector: (state: InputStateLike) => T) => T) | undefined
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const session = typeof useSessions === 'function' ? useSessions(state => state.byId[sessionId]) : undefined
  const workspaces = typeof useWorkspaces === 'function' ? useWorkspaces(state => state.items) : []
  const inputDraft = typeof useInput === 'function' ? useInput(state => state.draft) : ''
  const attachmentCount = typeof useInput === 'function' ? useInput(state => state.attachmentIds.length) : 0

  const workspace = workspaces.find(item => item.sessionIds?.includes(sessionId) === true)
    ?? workspaces.find(item => session?.cwd?.trim() && item.path === session.cwd.trim())
  const target = resolveComposerTarget(snapshot, sessionId, session, workspaces, store.isWorkspaceDefaultsReady(workspace?.workspaceId))
  if (target.kind === 'hero') {
    return t('heroPlaceholder', { agent: target.profileLabel })
  }
  if (target.kind === 'active') {
    const { view, readOnly } = target
    const cancelling = view.cancelling || snapshot.cancellingIds.includes(sessionId)
    const queuedItems = view.queuedPrompts ?? []
    const canSteerQueue = !readOnly && canSteerConversation(view, cancelling)
      && inputDraft.trim() === ''
      && attachmentCount === 0
      && queuedItems.length > 0 && queuedItems.every(item => item.state === 'pending')
    return canSteerQueue
      ? tConv('placeholder.steerQueue')
      : t('placeholder', { agent: view.profileLabel })
  }
  return null
}

export interface NativeInputIntegrationOptions {
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly openDialog: (request: SessionDialogRequest) => void
  readonly submissionRuntime?: SubmissionRuntime | undefined
  readonly getFirstMessageMotion?: (() => FirstMessageMotionLike | undefined) | undefined
  readonly openNativeSession?: ((sessionId: string) => void | Promise<unknown>) | undefined
}

/**
 * Attach native `InputBar` embedding, keyboard capture, `ctx.conversation`
 * routing wrapper, and `conversation.blocks` read-only lock synchronization.
 */
export function attachNativeInputIntegration(
  scope: Pick<Context, 'get' | 'inject' | 'slots'>,
  store: AcpSessionStore,
  options: NativeInputIntegrationOptions,
): () => void {
  const { t, tConv, openDialog } = options
  const fallbackSubmission = createSubmissionRuntime()
  const activeSubmission = options.submissionRuntime ?? fallbackSubmission
  const slots = scope.slots as unknown as DynamicSlotHost
  const stopStore = store.start(false)
  let disposed = false

  const bridge = createConversationBridge(scope, store, {
    t,
    tConv,
    getFirstMessageMotion: options.getFirstMessageMotion,
    openNativeSession: options.openNativeSession,
    isDisposed: () => disposed,
  })

  const env: InputBridgeEnv = {
    scope,
    store,
    activeSubmission,
    t,
    tConv,
    openDialog,
    submitSession: bridge.submitSession,
  }

  // Dynamic placeholder chain registrations (so native sessions fall through cleanly).
  let placeholderSlotReady = false
  const placeholderRegs = new Map<string, () => void>()
  const clearPlaceholders = (): void => {
    for (const stop of placeholderRegs.values()) stop()
    placeholderRegs.clear()
  }
  const renderPlaceholder = (props: Record<string, unknown>) => (
    <AcpInputPlaceholder {...props} store={store} t={t} tConv={tConv} />
  )
  const syncPlaceholders = (): void => {
    if (disposed || !placeholderSlotReady) return
    const snapshot = store.getSnapshot()
    const desired = new Set<string>()
    if (!snapshot.unavailable) {
      for (const conv of snapshot.state?.conversations ?? []) {
        if (!conv.released) desired.add(conv.id)
      }
      const mainCtx = store.getMainSessionContext()
      const heroMode = resolveHeroModeForBlank(snapshot, mainCtx.sessionId, mainCtx.workspaceId)
      if (
        mainCtx.isBlank
        && mainCtx.sessionId !== undefined
        && heroMode.kind === 'acp'
        && (snapshot.state?.profiles.some(profile => profile.id === heroMode.profileId) ?? false)
      ) {
        desired.add(mainCtx.sessionId)
      }
    }
    for (const [id, stop] of [...placeholderRegs]) {
      if (!desired.has(id)) {
        placeholderRegs.delete(id)
        stop()
      }
    }
    for (const id of desired) {
      if (placeholderRegs.has(id)) continue
      placeholderRegs.set(
        id,
        slots.register({
          name: 'conversation.input.placeholder',
          priority: -10,
          select: owner => (owner.sessionId === id ? id : null),
        }, renderPlaceholder),
      )
    }
  }

  const stopPlaceholderSlot = slots.inject('conversation.input.placeholder', () => {
    placeholderSlotReady = true
    syncPlaceholders()
    return () => {
      placeholderSlotReady = false
      clearPlaceholders()
    }
  })

  const stopLeftSlot = slots.inject('conversation.input.left', () => slots.register({
    name: 'conversation.input.left',
    id: 'acp-controls',
    order: -10,
    locale: SESSION_NS,
  }, props => <AcpInputLeft {...props} env={env} />))

  const stopRightSlot = slots.inject('conversation.input.right', () => slots.register({
    name: 'conversation.input.right',
    id: 'acp-model-primary',
    order: 100,
    locale: SESSION_NS,
  }, props => <AcpInputRight {...props} env={env} />))

  const stopFrameSlot = slots.inject('conversation.hero.frame', () => slots.register({
    name: 'conversation.hero.frame',
    id: 'acp-input-keymap',
  }, props => <AcpHeroInputFrame>{props.children as ReactNode}</AcpHeroInputFrame>))

  bridge.syncBlocks()
  const offStore = store.subscribe(() => {
    syncPlaceholders()
    bridge.syncBlocks()
  })

  return () => {
    if (disposed) return
    disposed = true
    offStore()
    bridge.dispose()
    stopFrameSlot()
    stopRightSlot()
    stopLeftSlot()
    stopPlaceholderSlot()
    clearPlaceholders()
    stopStore()
  }
}
