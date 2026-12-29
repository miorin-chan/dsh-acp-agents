/**
 * Unified Hero executor selector shadowing DSH's native `AgentPresetSeat`
 * (`conversation.hero.agentPreset`) at `priority: -1` while interactive ACP
 * sessions are enabled and at least one ACP profile exists.
 *
 * Shows DSH native presets and enabled ACP profiles in separate tabs of one
 * dropdown menu, and exposes the compact preload refresh/close button in
 * `conversation.hero.options` when the current blank session has a ready staged
 * ACP client.
 *
 * @module @miorin/dsh-acp-agents/client/hero-seat
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import {
  IconAgentPresetOutlineRegular,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconRefreshOutlineRegular,
  IconWarningOutlineRegular,
  Menu,
  MenuItemButton,
  SegmentedTabs,
  Toast,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { SESSION_NS, type SessionT } from './locale.js'
import { effectiveHeroMode, type AcpSessionStore, type HeroExecutorMode } from './session-store.js'

interface PresetRow {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly isDefault?: boolean
}

interface PresetRosterResult {
  readonly ok: boolean
  readonly value?: { readonly presets: readonly PresetRow[] }
  readonly error?: { readonly code?: string; readonly message: string }
}

interface PresetSelectResult {
  readonly ok: boolean
  readonly value?: string
  readonly error?: { readonly message: string; readonly details?: { readonly reason?: string } }
}

interface PresetComposedResult {
  readonly ok: boolean
  readonly value?: string | null
}

interface AgentPresetRemoteLike {
  readonly agentPresets?: {
    list?(): Promise<PresetRosterResult>
    composed?(sessionId: SessionId): Promise<PresetComposedResult>
    select?(sessionId: SessionId, presetId: string): Promise<PresetSelectResult>
  }
}

interface DynamicSlotHost {
  inject(slot: string, callback: () => () => void): () => void
  register(
    options: {
      readonly name: string
      readonly id?: string
      readonly order?: number
      readonly priority?: number
      readonly locale?: string
    },
    component: (props: Record<string, unknown>) => unknown,
  ): () => void
}

interface SessionSummaryLike {
  readonly id?: string
  readonly blank?: boolean
  readonly cwd?: string
  readonly projectionValues?: { readonly agentPreset?: unknown }
}

interface WorkspaceItemLike {
  readonly workspaceId?: string
  readonly path?: string
  readonly sessionIds?: readonly string[]
}

const BUILT_IN_PRESET_KEYS: Readonly<Record<string, { readonly name: string; readonly description: string }>> = {
  standard: { name: 'presetStandardName', description: 'presetStandardDescription' },
  chat: { name: 'presetChatName', description: 'presetChatDescription' },
  ptc: { name: 'presetPtcName', description: 'presetPtcDescription' },
  minimal: { name: 'presetMinimalName', description: 'presetMinimalDescription' },
  cordis: { name: 'presetCordisName', description: 'presetCordisDescription' },
}

const NOOP_SUBSCRIBE = (): (() => void) => () => {}

function isBuiltInPreset(preset: PresetRow): boolean {
  return preset.name === undefined && BUILT_IN_PRESET_KEYS[preset.id] !== undefined
}

function requiresCodingTools(preset: PresetRow): boolean {
  return isBuiltInPreset(preset) && (preset.id === 'ptc' || preset.id === 'minimal')
}

function translatePresetKey(
  tPreset: ((key: string) => string) | undefined,
  key: string,
  fallback: string,
): string {
  if (tPreset === undefined) return fallback
  const translated = tPreset(key)
  if (translated === '' || translated === key || translated === `settings.agentPreset.${key}`) {
    return fallback
  }
  return translated
}

function presetDisplayText(
  preset: PresetRow,
  tPreset: ((key: string) => string) | undefined,
): { readonly name: string; readonly description?: string } {
  const keys = isBuiltInPreset(preset) ? BUILT_IN_PRESET_KEYS[preset.id] : undefined
  if (keys !== undefined) {
    const name = translatePresetKey(tPreset, keys.name, preset.id)
    const description = translatePresetKey(tPreset, keys.description, '')
    return {
      name,
      ...(description === '' ? {} : { description }),
    }
  }
  return {
    name: preset.name ?? preset.id,
    ...(preset.description === undefined ? {} : { description: preset.description }),
  }
}

function readDeveloperToolsSource(scope: Context): ObservableSnapshot<boolean> | undefined {
  const configForms = (scope as { get?(name: string): unknown }).get?.('configForms') as
    | { readonly developerTools?: { readonly enabled?: ObservableSnapshot<boolean> } }
    | undefined
  const source = configForms?.developerTools?.enabled
  if (typeof source?.getSnapshot === 'function' && typeof source.subscribe === 'function') {
    return source
  }
  return undefined
}

function readPresetTranslator(scope: Context): ((key: string) => string) | undefined {
  const locale = (scope as { locale?: { bind?(ns: string): (key: string) => string } }).locale
  return typeof locale?.bind === 'function' ? locale.bind('settings.agentPreset') : undefined
}

function readInjectedAgentPresets(remoteScope: Context): AgentPresetRemoteLike['agentPresets'] | undefined {
  const remote = (remoteScope as { readonly remote?: AgentPresetRemoteLike }).remote
    ?? (remoteScope as { get?(name: string): unknown }).get?.('remote') as AgentPresetRemoteLike | undefined
  return remote?.agentPresets
}

const ABSENT_AGENT_PRESETS: ObservableSnapshot<AgentPresetRemoteLike['agentPresets'] | undefined> = {
  getSnapshot: () => undefined,
  subscribe: NOOP_SUBSCRIBE,
}

function disposeInjectHandle(handle: unknown): void {
  if (typeof handle === 'function') {
    ;(handle as () => void)()
  } else if (typeof handle === 'object' && handle !== null && typeof (handle as { dispose?: unknown }).dispose === 'function') {
    ;(handle as { dispose(): void }).dispose()
  }
}

function resolveSessionCwd(
  session: SessionSummaryLike | undefined,
  workspaces: readonly WorkspaceItemLike[],
  sessionId: string | undefined,
): string | undefined {
  const sessionCwd = session?.cwd?.trim()
  if (sessionCwd !== undefined && sessionCwd !== '') return sessionCwd
  if (sessionId !== undefined) {
    const workspace = workspaces.find(item => item.sessionIds?.includes(sessionId) === true)
    const workspacePath = workspace?.path?.trim()
    if (workspacePath !== undefined && workspacePath !== '') return workspacePath
  }
  return undefined
}

export interface UnifiedHeroSeatProps {
  readonly scope: Context
  readonly store: AcpSessionStore
  readonly agentPresetsSource?: ObservableSnapshot<AgentPresetRemoteLike['agentPresets'] | undefined> | undefined
  readonly sessionId?: string | undefined
  readonly useSessions?: (<T>(selector: (state: { readonly byId: Readonly<Record<string, SessionSummaryLike | undefined>> }) => T) => T) | undefined
  readonly useWorkspaces?: (<T>(selector: (state: { readonly items: readonly WorkspaceItemLike[] }) => T) => T) | undefined
  readonly useSessionRetainInfo?: (<T>(selector: (info: { readonly retainedBy?: { readonly mainView?: number } } | undefined) => T) => T) | undefined
  readonly t: SessionT
}

// Menu walks every button, including inactive tabs. Keep only the selected tab
// in the vertical walk, leaving horizontal navigation to SegmentedTabs.
function navigatePicker(event: KeyboardEvent, menu: HTMLDivElement | null) {
  if (!menu || event.defaultPrevented || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey
    || event.nativeEvent.isComposing || !['ArrowDown', 'ArrowUp', 'Tab', 'Home'].includes(event.key)) return
  const tab = menu.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
  if (!tab) return
  const rows = menu.querySelectorAll<HTMLElement>('[role="menuitem"]:enabled')
  const first = rows[0]
  const last = rows[rows.length - 1]
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  let next: HTMLElement | undefined
  if (!menu.contains(target)) next = event.key === 'ArrowUp' ? last : tab
  else if (target === tab) next = event.key === 'ArrowUp' ? last : first
  else if ((target === first && event.key === 'ArrowUp') || (target === last && event.key === 'ArrowDown')) next = tab
  else if (event.key === 'Home') next = first
  if (next) {
    event.preventDefault()
    next.focus()
  }
}

function PickerItem({ name, description, selected, disabled, onSelect }: {
  name: string
  description?: string
  selected: boolean
  disabled: boolean
  onSelect: () => void
}) {
  return (
    <MenuItemButton current={selected} disabled={disabled} onSelect={onSelect}>
      <span className="acp-hero-menu-item">
        <span className="acp-hero-menu-item-body">
          <span className="acp-hero-menu-item-name">{name}</span>
          {description && <span className="acp-hero-menu-item-desc">{description}</span>}
        </span>
        {selected && <IconCheckOutlineRegular size={14} className="acp-hero-menu-check" />}
      </span>
    </MenuItemButton>
  )
}

/** Unified Hero chip for choosing a native preset or an enabled ACP profile. */
export function AcpUnifiedHeroAgentSeat({
  scope,
  store,
  agentPresetsSource = ABSENT_AGENT_PRESETS,
  sessionId,
  useSessions,
  useWorkspaces,
  useSessionRetainInfo,
  t,
}: UnifiedHeroSeatProps) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const agentPresets = useSyncExternalStore(agentPresetsSource.subscribe, agentPresetsSource.getSnapshot)
  const devToolsSource = useMemo(() => readDeveloperToolsSource(scope), [scope])
  const developerTools = useSyncExternalStore(
    devToolsSource?.subscribe ?? NOOP_SUBSCRIBE,
    devToolsSource?.getSnapshot ?? (() => true),
  )
  const session = typeof useSessions === 'function'
    ? useSessions(state => (sessionId === undefined ? undefined : state.byId[sessionId]))
    : undefined
  const workspaces = typeof useWorkspaces === 'function'
    ? useWorkspaces(state => state.items)
    : []
  const isMain = typeof useSessionRetainInfo === 'function'
    ? useSessionRetainInfo(info => sessionId === undefined || (info?.retainedBy?.mainView ?? 0) > 0)
    : true

  const effectiveCwd = resolveSessionCwd(session, workspaces, sessionId)
  const isBlank = sessionId === undefined ? true : (session?.blank ?? true)

  useEffect(() => {
    if (!isMain) return
    store.setMainSessionContext({ sessionId, isBlank, cwd: effectiveCwd })
  }, [effectiveCwd, isBlank, isMain, sessionId, store])

  useEffect(() => () => {
    const current = store.getMainSessionContext()
    if (current.sessionId === sessionId && current.isBlank) {
      store.setMainSessionContext({ sessionId: undefined, isBlank: false, cwd: undefined })
    }
  }, [sessionId, store])

  const [presets, setPresets] = useState<readonly PresetRow[]>([])
  const [composedPresetId, setComposedPresetId] = useState<string | undefined>(undefined)
  // A tab can have no selection yet, e.g. the first visit to ACP.
  const [tab, setTab] = useState<HeroExecutorMode['kind'] | null>(null)
  const wantsNative = useRef(false)
  const menu = useRef<HTMLDivElement>(null)
  const id = useId()
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState<{ readonly seq: number; readonly text: string } | null>(null)
  const toastSeq = useRef(0)
  const tPreset = useMemo(() => readPresetTranslator(scope), [scope])

  const showToast = useCallback((text: string): void => {
    toastSeq.current += 1
    setToast({ seq: toastSeq.current, text })
  }, [])

  useEffect(() => {
    if (typeof agentPresets?.list !== 'function') {
      setPresets([])
      return undefined
    }
    let active = true
    void agentPresets.list().then(result => {
      if (!active || !result.ok) return
      setPresets(result.value?.presets ?? [])
    }, () => undefined)
    return () => { active = false }
  }, [agentPresets])

  const recordedPresetId = typeof session?.projectionValues?.agentPreset === 'string'
    ? session.projectionValues.agentPreset
    : undefined

  useEffect(() => {
    setComposedPresetId(undefined)
    if (sessionId === undefined || recordedPresetId !== undefined || typeof agentPresets?.composed !== 'function') {
      return undefined
    }
    let active = true
    void agentPresets.composed(sessionId as SessionId).then(result => {
      const initial = result.value
      if (!active || !result.ok || typeof initial !== 'string') return
      // A selection confirmed while the initial read was pending wins.
      setComposedPresetId(current => current ?? initial)
    }, () => undefined)
    return () => { active = false }
  }, [agentPresets, recordedPresetId, sessionId])

  const visiblePresets = useMemo(
    () => presets.filter(preset => developerTools || !requiresCodingTools(preset)),
    [developerTools, presets],
  )
  const profiles = snapshot.state?.profiles ?? []
  const rawMode = effectiveHeroMode(snapshot)
  const selectedProfile = rawMode.kind === 'acp'
    ? profiles.find(profile => profile.id === rawMode.profileId)
    : undefined
  const activeMode = selectedProfile !== undefined ? rawMode : { kind: 'native' as const }

  const fallbackPresetId = presets.find(preset => preset.isDefault)?.id ?? presets[0]?.id ?? ''
  const currentPresetId = recordedPresetId ?? composedPresetId ?? fallbackPresetId
  const currentPresetRow = presets.find(preset => preset.id === currentPresetId)
  const currentPresetLabel = currentPresetRow !== undefined
    ? presetDisplayText(currentPresetRow, tPreset).name
    : (currentPresetId !== '' ? currentPresetId : tPreset?.('nav') ?? 'DSH')

  const triggerLabel = activeMode.kind === 'acp' && selectedProfile !== undefined
    ? `${t('navLabel')} · ${selectedProfile.label}`
    : currentPresetLabel

  const closeMenu = useCallback((): void => { setTab(null) }, [])

  const selectNativePreset = useCallback(async (preset: PresetRow): Promise<void> => {
    if (sessionId === undefined || typeof agentPresets?.select !== 'function') {
      store.setHeroMode({ kind: 'native' })
      return
    }
    const before = store.getSnapshot()
    wantsNative.current = true
    setBusy(true)
    try {
      const result = await agentPresets.select(sessionId as SessionId, preset.id)
      const current = store.getSnapshot()
      if (store.getMainSessionContext().sessionId !== sessionId || current.heroMode !== before.heroMode
        || current.stagedFocus !== before.stagedFocus) return
      if (!result.ok) {
        if (!wantsNative.current) return
        const reason = result.error?.details?.reason ?? result.error?.message ?? 'Failed to switch preset'
        const name = presetDisplayText(preset, tPreset).name
        showToast(
          translatePresetKey(tPreset, 'switchRefused', `Could not switch to {name}: {reason}`)
            .replace('{name}', name)
            .replace('{reason}', reason),
        )
        return
      }
      const applied = result.value ?? preset.id
      setComposedPresetId(applied)
      // Keep the actual DSH composition, even if the user already returned to ACP.
      if (wantsNative.current) store.setHeroMode({ kind: 'native' }, applied)
    } catch (error) {
      if (wantsNative.current) showToast(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }, [agentPresets, sessionId, showToast, store, tPreset])

  function selectAcpProfile(profileId: string) {
    store.setHeroMode({ kind: 'acp', profileId }, activeMode.kind === 'native' ? currentPresetRow?.id : undefined)
  }

  function switchTab(next: HeroExecutorMode['kind']) {
    if (snapshot.heroBusy || next === tab) return
    setTab(next)
    // A slow DSH selection may finish after the user has already switched back.
    wantsNative.current = next === 'native'
    if (busy || next === activeMode.kind) return
    if (next === 'acp') {
      const profile = profiles.find(item => item.id === snapshot.heroProfileId)
      if (profile) selectAcpProfile(profile.id)
      return
    }
    const preset = visiblePresets.find(item => item.id === (snapshot.heroPresetId ?? currentPresetId))
    if (!preset) return
    // ACP leaves the blank session's native composition intact in the usual round trip.
    if (preset.id === (recordedPresetId ?? composedPresetId)) {
      store.setHeroMode({ kind: 'native' }, preset.id)
    } else if (sessionId !== undefined && agentPresets?.select) {
      void selectNativePreset(preset)
    }
  }

  const menuOpen = tab !== null
  const hasPresets = visiblePresets.length > 0
  const showingNative = hasPresets && tab === 'native'
  const noDescription = translatePresetKey(tPreset, 'noDescription', '')

  useLayoutEffect(() => {
    if (menuOpen) menu.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' })
  }, [menuOpen, showingNative, currentPresetId, selectedProfile?.id])

  if (!isMain || snapshot.unavailable || profiles.length === 0) return null

  return (
    <>
      <Menu
        open={menuOpen}
        onClose={closeMenu}
        portal
        align="start"
        side="bottom"
        className="acp-hero-seat-anchor"
        listClassName="acp-hero-menu"
        anchor={(
          <button
            type="button"
            className="acp-hero-seat"
            data-acp-hero-seat={activeMode.kind}
            disabled={busy || snapshot.heroBusy}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={triggerLabel}
            title={triggerLabel}
            onKeyDown={event => navigatePicker(event, menu.current)}
            onClick={() => setTab(menuOpen ? null : activeMode.kind)}
          >
            <IconAgentPresetOutlineRegular className="acp-hero-seat-icon" size={16} />
            <span className="acp-hero-seat-label">{triggerLabel}</span>
            <IconChevronDownOutlineRegular className="acp-hero-seat-chevron" size={12} />
          </button>
        )}
      >
        <div data-acp-hero-menu="" ref={menu} onKeyDown={event => navigatePicker(event, menu.current)}>
          {hasPresets && tab !== null && (
            <>
              <SegmentedTabs<HeroExecutorMode['kind']>
                label={t('profile')}
                items={[
                  { value: 'native', label: t('dshPresetsGroup'), id: `${id}-dsh-tab`, panelId: `${id}-dsh` },
                  { value: 'acp', label: t('acpAgentsGroup'), id: `${id}-acp-tab`, panelId: `${id}-acp` },
                ]}
                value={tab}
                onChange={switchTab}
              />
              <div role="tabpanel" id={`${id}-dsh`} aria-labelledby={`${id}-dsh-tab`} hidden={!showingNative}>
                {showingNative && visiblePresets.map(preset => {
                  const text = presetDisplayText(preset, tPreset)
                  return (
                    <PickerItem
                      key={preset.id}
                      name={text.name}
                      description={text.description ?? noDescription}
                      selected={activeMode.kind === 'native' && preset.id === currentPresetId}
                      disabled={busy || snapshot.heroBusy}
                      onSelect={() => { closeMenu(); void selectNativePreset(preset) }}
                    />
                  )
                })}
              </div>
            </>
          )}
          <div
            role={hasPresets ? 'tabpanel' : 'group'}
            id={`${id}-acp`}
            hidden={showingNative}
            aria-labelledby={hasPresets ? `${id}-acp-tab` : undefined}
            aria-label={hasPresets ? undefined : t('acpAgentsGroup')}
          >
            {!showingNative && profiles.map(profile => (
              <PickerItem
                key={profile.id}
                name={profile.label}
                selected={activeMode.kind === 'acp' && selectedProfile?.id === profile.id}
                disabled={busy || snapshot.heroBusy}
                onSelect={() => { closeMenu(); selectAcpProfile(profile.id) }}
              />
            ))}
          </div>
        </div>
      </Menu>

      {toast !== null ? (
        <Toast
          key={toast.seq}
          text={toast.text}
          icon={<IconWarningOutlineRegular />}
          onDone={() => setToast(null)}
        />
      ) : null}
    </>
  )
}

/**
 * Compact preload refresh/close button rendered in `conversation.hero.options`
 * when the current blank session has a `ready` staged ACP client.
 */
export function AcpHeroOptions({
  store,
  sessionId,
  useSessions,
  useWorkspaces,
  t,
}: {
  readonly store: AcpSessionStore
  readonly sessionId: string
  readonly useSessions?: UnifiedHeroSeatProps['useSessions']
  readonly useWorkspaces?: UnifiedHeroSeatProps['useWorkspaces']
  readonly t: SessionT
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const session = typeof useSessions === 'function'
    ? useSessions(state => state.byId[sessionId])
    : undefined
  const workspaces = typeof useWorkspaces === 'function'
    ? useWorkspaces(state => state.items)
    : []

  if (snapshot.unavailable) return null
  const mode = effectiveHeroMode(snapshot)
  if (mode.kind !== 'acp') return null

  const profiles = snapshot.state?.profiles ?? []
  if (!profiles.some(profile => profile.id === mode.profileId)) return null

  const cwd = snapshot.stagedFocus?.cwd
    ?? resolveSessionCwd(session, workspaces, sessionId)
    ?? snapshot.state?.defaultCwd?.trim()
  const staged = snapshot.state?.staged
  const activeStaged = staged !== undefined
    && staged.status === 'ready'
    && staged.profileId === mode.profileId
    && cwd !== undefined
    && cwd !== ''
    && staged.cwd === cwd
    ? staged
    : undefined
  if (activeStaged === undefined) return null

  const label = t('closeLoadedClient')
  return (
    <Tooltip label={label} side="top" portal>
      <button
        type="button"
        className="acp-hero-stage-btn"
        data-acp-hero-stage="loaded"
        disabled={snapshot.heroBusy}
        aria-label={label}
        title={label}
        onClick={() => { void store.unstageHero(activeStaged.id) }}
      >
        <IconRefreshOutlineRegular size={14} />
      </button>
    </Tooltip>
  )
}

export interface UnifiedHeroSeatOptions {
  readonly t: SessionT
}

/**
 * Dynamically register the unified Hero executor seat (`priority: -1`) and
 * preload options control only while interactive ACP sessions are enabled and
 * at least one ACP profile exists. Unloading or disabling cleanly restores the
 * native `AgentPresetSeat` (`priority: 0`).
 */
export function attachUnifiedHeroSeat(
  scope: Context,
  store: AcpSessionStore,
  options: UnifiedHeroSeatOptions,
): () => void {
  const slots = scope.slots as unknown as DynamicSlotHost
  const stopStore = store.start(false)
  let disposed = false
  let stopSeat: (() => void) | undefined
  let stopHeroOptions: (() => void) | undefined

  let currentAgentPresets: AgentPresetRemoteLike['agentPresets'] | undefined
  const presetRemoteListeners = new Set<() => void>()
  const setAgentPresets = (next: AgentPresetRemoteLike['agentPresets'] | undefined): void => {
    if (currentAgentPresets === next) return
    currentAgentPresets = next
    for (const listener of [...presetRemoteListeners]) listener()
  }
  const agentPresetsSource: ObservableSnapshot<AgentPresetRemoteLike['agentPresets'] | undefined> = {
    getSnapshot: () => currentAgentPresets,
    subscribe: listener => {
      presetRemoteListeners.add(listener)
      return () => { presetRemoteListeners.delete(listener) }
    },
  }

  let remoteInjectHandle: unknown
  const injectFn = (scope as { inject?: (names: readonly string[], callback: (ctx: Context) => void) => unknown }).inject
  if (typeof injectFn === 'function') {
    remoteInjectHandle = injectFn.call(scope, ['remote', 'remote:agentPresets'], (remoteScope: Context) => {
      const presets = readInjectedAgentPresets(remoteScope)
      if (presets === undefined) return
      setAgentPresets(presets)
      remoteScope.effect(() => () => {
        if (currentAgentPresets === presets) setAgentPresets(undefined)
      }, 'acp-agents: hero agentPresets remote')
    })
  }

  const unregister = (): void => {
    stopHeroOptions?.()
    stopHeroOptions = undefined
    stopSeat?.()
    stopSeat = undefined
  }

  const sync = (): void => {
    if (disposed) return
    const snapshot = store.getSnapshot()
    const enabled = !snapshot.unavailable && (snapshot.state?.profiles.length ?? 0) > 0
    if (!enabled) {
      unregister()
      return
    }
    if (stopSeat === undefined) {
      stopSeat = slots.inject('conversation.hero.agentPreset', () => slots.register({
        name: 'conversation.hero.agentPreset',
        priority: -1,
        locale: SESSION_NS,
      }, props => (
        <AcpUnifiedHeroAgentSeat
          scope={scope}
          store={store}
          agentPresetsSource={agentPresetsSource}
          sessionId={props.sessionId as string | undefined}
          useSessions={props.useSessions as UnifiedHeroSeatProps['useSessions']}
          useWorkspaces={props.useWorkspaces as UnifiedHeroSeatProps['useWorkspaces']}
          useSessionRetainInfo={props.useSessionRetainInfo as UnifiedHeroSeatProps['useSessionRetainInfo']}
          t={(props.t as SessionT | undefined) ?? options.t}
        />
      )))
    }
    if (stopHeroOptions === undefined) {
      stopHeroOptions = slots.inject('conversation.hero.options', () => slots.register({
        name: 'conversation.hero.options',
        id: 'acp-hero-preload',
        order: 20,
        locale: SESSION_NS,
      }, props => (
        <AcpHeroOptions
          store={store}
          sessionId={props.sessionId as string}
          useSessions={props.useSessions as UnifiedHeroSeatProps['useSessions']}
          useWorkspaces={props.useWorkspaces as UnifiedHeroSeatProps['useWorkspaces']}
          t={(props.t as SessionT | undefined) ?? options.t}
        />
      )))
    }
  }

  sync()
  const offStore = store.subscribe(sync)

  return () => {
    if (disposed) return
    disposed = true
    offStore()
    unregister()
    disposeInjectHandle(remoteInjectHandle)
    setAgentPresets(undefined)
    presetRemoteListeners.clear()
    stopStore()
  }
}
