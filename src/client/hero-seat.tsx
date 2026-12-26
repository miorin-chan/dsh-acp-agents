/**
 * Unified Hero executor selector shadowing DSH's native `AgentPresetSeat`
 * (`conversation.hero.agentPreset`) at `priority: -1` while interactive ACP
 * sessions are enabled and at least one ACP profile exists.
 *
 * Groups DSH native presets and enabled ACP profiles in a single native-styled
 * dropdown menu, and exposes the compact preload refresh/close button in
 * `conversation.hero.options` when the current blank session has a ready staged
 * ACP client.
 *
 * @module @miorin/dsh-acp-agents/client/hero-seat
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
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
  Toast,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { SESSION_NS, type SessionT } from './locale.js'
import { effectiveHeroMode, type AcpSessionStore } from './session-store.js'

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

/**
 * Unified Hero chip letting users pick either a DSH native preset or an enabled
 * ACP profile from one grouped dropdown.
 */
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
  const [open, setOpen] = useState(false)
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
    if (sessionId === undefined || recordedPresetId !== undefined || typeof agentPresets?.composed !== 'function') {
      setComposedPresetId(undefined)
      return undefined
    }
    let active = true
    void agentPresets.composed(sessionId as SessionId).then(result => {
      if (!active || !result.ok) return
      setComposedPresetId(typeof result.value === 'string' ? result.value : undefined)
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

  const closeMenu = useCallback((): void => { setOpen(false) }, [])

  const selectNativePreset = useCallback(async (preset: PresetRow): Promise<void> => {
    closeMenu()
    store.setHeroMode({ kind: 'native' })
    if (sessionId === undefined || typeof agentPresets?.select !== 'function') return
    setBusy(true)
    try {
      const result = await agentPresets.select(sessionId as SessionId, preset.id)
      if (!result.ok) {
        const reason = result.error?.details?.reason ?? result.error?.message ?? 'Failed to switch preset'
        const name = presetDisplayText(preset, tPreset).name
        showToast(
          translatePresetKey(tPreset, 'switchRefused', `Could not switch to {name}: {reason}`)
            .replace('{name}', name)
            .replace('{reason}', reason),
        )
        return
      }
      setComposedPresetId(typeof result.value === 'string' ? result.value : preset.id)
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }, [agentPresets, closeMenu, sessionId, showToast, store, tPreset])

  const selectAcpProfile = useCallback((profileId: string): void => {
    closeMenu()
    store.setHeroMode({ kind: 'acp', profileId })
  }, [closeMenu, store])

  if (!isMain || snapshot.unavailable || profiles.length === 0) return null

  const menuOpen = open && (visiblePresets.length > 0 || profiles.length > 0)
  const noDescription = translatePresetKey(tPreset, 'noDescription', '')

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
            onClick={() => setOpen(prev => !prev)}
          >
            <IconAgentPresetOutlineRegular className="acp-hero-seat-icon" size={16} />
            <span className="acp-hero-seat-label">{triggerLabel}</span>
            <IconChevronDownOutlineRegular className="acp-hero-seat-chevron" size={12} />
          </button>
        )}
      >
        <div data-acp-hero-menu="">
          {visiblePresets.length > 0 ? (
            <>
              <div className="acp-hero-menu-group" data-acp-menu-group="dsh">
                {t('dshPresetsGroup')}
              </div>
              {visiblePresets.map(preset => {
                const text = presetDisplayText(preset, tPreset)
                const selected = activeMode.kind === 'native' && preset.id === currentPresetId
                const description = text.description ?? noDescription
                return (
                  <MenuItemButton
                    key={`dsh:${preset.id}`}
                    current={selected}
                    disabled={busy}
                    onSelect={() => { void selectNativePreset(preset) }}
                  >
                    <span className="acp-hero-menu-item">
                      <span className="acp-hero-menu-item-body">
                        <span className="acp-hero-menu-item-name">{text.name}</span>
                        {description !== '' ? (
                          <span className="acp-hero-menu-item-desc">{description}</span>
                        ) : null}
                      </span>
                      {selected ? (
                        <IconCheckOutlineRegular size={14} className="acp-hero-menu-check" />
                      ) : null}
                    </span>
                  </MenuItemButton>
                )
              })}
            </>
          ) : null}

          <div className="acp-hero-menu-group" data-acp-menu-group="acp">
            {t('acpAgentsGroup')}
          </div>
          {profiles.map(profile => {
            const selected = activeMode.kind === 'acp' && selectedProfile?.id === profile.id
            return (
              <MenuItemButton
                key={`acp:${profile.id}`}
                current={selected}
                disabled={busy || snapshot.heroBusy}
                onSelect={() => selectAcpProfile(profile.id)}
              >
                <span className="acp-hero-menu-item">
                  <span className="acp-hero-menu-item-body">
                    <span className="acp-hero-menu-item-name">{profile.label}</span>
                  </span>
                  {selected ? (
                    <IconCheckOutlineRegular size={14} className="acp-hero-menu-check" />
                  ) : null}
                </span>
              </MenuItemButton>
            )
          })}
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
