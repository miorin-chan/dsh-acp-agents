/**
 * Client half of `dsh-acp-agents`.
 *
 * Contributes:
 * 1. ACP delegation activities in the Session panel (`sessionPanelActivities`,
 *    `conversation.session.panel.activity.icon`, and
 *    `conversation.session.panel.activity.item.content`) for the Session island
 *    and native expandable run-details drawer.
 * 2. Interactive ACP sessions running live inside DSH's native `main.conversation`:
 *    - unified Hero executor selector (`conversation.hero.agentPreset` and
 *      `conversation.hero.options`) shadowing native presets when ACP is enabled
 *    - embedded native `InputBar` / Lexical `DraftEditor` controls via
 *      `conversation.input.{placeholder,left,right}` and `conversation.hero.frame`
 *    - dynamic `conversation.input.dock`, `conversation.composer.dock`, and
 *      temporary `conversation.composer` overlays for approvals, questions,
 *      queues, notices, and zero-copy `"由 DSH 接管"` release
 *    - `conversation.session.header.actions` menu/provenance badge
 *    - `conversation.chat.user.before` autonomous wake banner
 *    - live child processes in the activity hub and native context menus
 *
 * @module @miorin/dsh-acp-agents/client
 */

import { useEffect, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { Button, IconAgentPresetOutlineRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionPanelActivityItem, SessionPanelActivityItemStatus } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { mountPluginStyle } from '@miorin/workbench-ui/style'
import { ACTIVITY_HUB_SERVICE } from '@miorin/dsh-activity-bus'
import type { ActivityRow } from '../lib/activity.js'
import { ACP_ACTIVE_SESSION_SERVICE } from '../lib/companion.js'
import { createActivityFeed, isActive, type ActivityFeed } from './activity-feed.js'
import { AcpActivityItemContent } from './activity-view.js'
import { attachUnifiedHeroSeat } from './hero-seat.js'
import { attachNativeInputIntegration } from './input-integration.js'
import { bindLazyLocale, bindQuestionLocale, labels, NS, SESSION_NS, sessionLabels, type ConversationT } from './locale.js'
import { MESSAGE_MOTION_SERVICE, readFirstMessageMotion, type FirstMessageMotionLike } from './message-motion.js'
import { connectModelPresets, MODEL_PRESETS_SERVICE } from './model-presets.js'
import { attachNativeTakeover, InlineLazy, syncNativeDraft } from './native-takeover.js'
import {
  CONVERSATION_SETTINGS_NAMESPACE,
  createSubmissionRuntime,
  isChatSettingsForm,
  type ChatSettingsFormLike,
} from './presentation-policy.js'
import {
  createSessionDialogController,
  readContextMenus,
  registerSessionContextMenus,
  type SessionDialogController,
} from './session-actions.js'
import { attachActivityHub } from './session-hub.js'
import { AcpSessionStore, type WorkspacePresetDefaultsLike } from './session-store.js'
import type { AcpSettingsPanelProps } from './settings.js'
import type { SETTINGS_NS as SettingsNsType } from './settings-locales.js'
import { attachAcpStopShortcut } from './shortcut.js'
import { createLazyPart, LazyPanel, type PanelFile } from '@miorin/dsh-client-micro-ui/lazy-panel'
import activityCss from './styles/activity.css'
import composerCss from './styles/composer.css'
import docksCss from './styles/docks.css'
import heroCss from './styles/hero.css'

type SettingsChunk = typeof import('./settings-chunk.js')
type InteractionsChunk = typeof import('./interactions-chunk.js')
type ToolRowChunk = typeof import('./tool-row-chunk.js')
type LocaleChunk = typeof import('./locales/ja-chunk.js')

declare const __DSH_LOAD_SETTINGS__: PanelFile<SettingsChunk>
declare const __DSH_LOAD_INTERACTIONS__: PanelFile<InteractionsChunk>
declare const __DSH_LOAD_TOOL_ROW__: PanelFile<ToolRowChunk>
declare const __DSH_LOAD_LOCALE_DE__: () => Promise<LocaleChunk>
declare const __DSH_LOAD_LOCALE_ES__: () => Promise<LocaleChunk>
declare const __DSH_LOAD_LOCALE_FR__: () => Promise<LocaleChunk>
declare const __DSH_LOAD_LOCALE_JA__: () => Promise<LocaleChunk>
declare const __DSH_LOAD_LOCALE_PT__: () => Promise<LocaleChunk>
declare const __DSH_LOAD_LOCALE_RU__: () => Promise<LocaleChunk>

const EXTRA_LOCALES = {
  de: () => __DSH_LOAD_LOCALE_DE__(),
  es: () => __DSH_LOAD_LOCALE_ES__(),
  fr: () => __DSH_LOAD_LOCALE_FR__(),
  ja: () => __DSH_LOAD_LOCALE_JA__(),
  pt: () => __DSH_LOAD_LOCALE_PT__(),
  ru: () => __DSH_LOAD_LOCALE_RU__(),
} as const
type ExtraLocale = keyof typeof EXTRA_LOCALES

const CORE_STYLES = `${composerCss}\n${heroCss}\n${docksCss}\n${activityCss}\n`

function normalizeExtraLocale(raw: string | undefined): ExtraLocale | undefined {
  const base = raw?.toLowerCase().split(/[-_]/u)[0]
  return base !== undefined && Object.prototype.hasOwnProperty.call(EXTRA_LOCALES, base)
    ? base as ExtraLocale
    : undefined
}

const PACKAGE_NAME = '@miorin/dsh-acp-agents'
const CONFIG_SLOT = 'plugins.bundle.config'
const SETTINGS_NS: typeof SettingsNsType = 'acpSettings'
const SESSION_ACTIVITY_CONTENT = 'conversation.session.panel.activity.item.content'
const SESSION_ACTIVITY_ICON = 'conversation.session.panel.activity.icon'
const ACP_ACTIVITY_ID = 'acp-activity'

interface SessionsListLike {
  readonly list: ObservableSnapshot<{ readonly byId: Readonly<Record<string, { readonly running?: boolean } | undefined>> }>
}

function isSessionsListLike(candidate: unknown): candidate is SessionsListLike {
  if (typeof candidate !== 'object' || candidate === null || !('list' in candidate)) return false
  const list = candidate.list as { readonly getSnapshot?: unknown; readonly subscribe?: unknown } | null | undefined
  return typeof list?.getSnapshot === 'function' && typeof list.subscribe === 'function'
}

function readSessionsService(scope: OptionalServiceScope): SessionsListLike | undefined {
  const candidate = scope.get?.('sessions')
  return isSessionsListLike(candidate) ? candidate : undefined
}

interface ActivityLocaleLike {
  bind?(ns: typeof NS): TranslateNS<typeof NS>
  getSnapshot?(): { readonly active?: string; readonly revision?: number }
  subscribe?(listener: () => void): () => void
}

function toSessionActivityStatus(state: ActivityRow['state']): SessionPanelActivityItemStatus {
  if (state === 'starting' || state === 'running') return 'running'
  if (state === 'awaitingApproval') return 'waiting'
  if (state === 'completed') return 'done'
  if (state === 'cancelled') return 'canceled'
  return 'failed'
}

const EMPTY_ACTIVITIES: readonly SessionPanelActivityItem[] = []

function buildActivityDetails(
  row: ActivityRow,
  baseTitle: string,
  identity: string | undefined,
  tActivity: TranslateNS<typeof NS> | undefined,
): NonNullable<SessionPanelActivityItem['details']> {
  const meta = [identity, row.profile, row.model].filter((part): part is string => Boolean(part)).join(' · ')
  const description: string[] = []
  if (meta) description.push(meta)
  if (isActive(row) && row.currentTool) {
    description.push(`${tActivity ? tActivity('currentTool') : 'Current tool'}: ${row.currentTool}`)
  }
  const promptPreview = row.prompt?.trim()
  if (promptPreview) description.push(promptPreview)
  const usage = !isActive(row) && row.endedAt !== undefined
    ? { durationMs: Math.max(0, row.endedAt - row.startedAt) }
    : undefined
  return {
    title: baseTitle,
    statusText: tActivity ? tActivity(row.state) : labels.en[row.state],
    ...(description.length > 0 ? { description } : {}),
    ...(usage !== undefined ? { usage } : {}),
  }
}

function observeSessionActivities(
  feed: ActivityFeed,
  sessionId: string,
  sessions: SessionsListLike | undefined,
  locale: ActivityLocaleLike | undefined,
): ObservableSnapshot<readonly SessionPanelActivityItem[]> {
  const tActivity = locale?.bind?.(NS)
  let cachedRows: readonly ActivityRow[] | undefined
  let cachedLocaleRev = -1
  let cachedActivities: readonly SessionPanelActivityItem[] = EMPTY_ACTIVITIES
  return {
    getSnapshot() {
      const rows = feed.get(sessionId)
      const localeRev = locale?.getSnapshot?.().revision ?? 0
      if (rows === cachedRows && localeRev === cachedLocaleRev) return cachedActivities
      cachedRows = rows
      cachedLocaleRev = localeRev
      cachedActivities = rows.length === 0
        ? EMPTY_ACTIVITIES
        : rows.map(row => {
            const baseTitle = row.title || row.profile || row.id
            const unnamedDuplicate = !row.agentName && rows.some(other => other.id !== row.id && other.title === row.title)
            const identity = row.agentName || (unnamedDuplicate ? row.id : undefined)
            const active = isActive(row)
            const details = buildActivityDetails(row, baseTitle, identity, tActivity)
            return {
              id: row.id,
              status: toSessionActivityStatus(row.state),
              text: [row.state === 'awaitingApproval' && details.statusText, baseTitle, identity].filter(Boolean).join(' · '),
              time: row.endedAt ?? row.startedAt,
              ...(active ? {} : { weight: 0 }),
              action: { kind: 'expand' as const },
              details,
            }
          })
      return cachedActivities
    },
    subscribe(listener) {
      const offFeed = feed.subscribe(sessionId, listener)
      const offLocale = locale?.subscribe?.(listener)
      const syncRunning = (): void => {
        if (sessions === undefined) return
        const running = Boolean(sessions.list.getSnapshot().byId[sessionId]?.running)
        feed.setRunning(sessionId, running)
      }
      syncRunning()
      const offSessions = sessions?.list.subscribe(syncRunning)
      return () => {
        offSessions?.()
        offLocale?.()
        offFeed()
      }
    },
  }
}

function AcpActivityIcon() {
  return <IconAgentPresetOutlineRegular size={16} />
}

interface OptionalServiceScope {
  get?(name: string): unknown
  effect(callback: () => () => void, description?: string): void
}

function readSettingsForm(scope: OptionalServiceScope, namespace: string): ChatSettingsFormLike | undefined {
  const configForms = scope.get?.('configForms') as
    | { get?: (namespace: string) => unknown }
    | undefined
  if (typeof configForms?.get !== 'function') return undefined
  const candidate = configForms.get(namespace)
  return isChatSettingsForm(candidate) ? candidate : undefined
}

function readLocaleSnapshot(locale: ActivityLocaleLike | undefined): ObservableSnapshot<unknown> | undefined {
  if (typeof locale?.getSnapshot === 'function' && typeof locale.subscribe === 'function') {
    return locale as ObservableSnapshot<unknown>
  }
  return undefined
}

export const inject = ['locale', 'slots'] satisfies (keyof Context)[]
type PluginContext = Pick<Context, (typeof inject)[number] | 'effect' | 'inject'>

export function apply(ctx: PluginContext): void {
  const feed = createActivityFeed()
  let activeStore: AcpSessionStore | undefined
  ctx.effect(() => ctx.locale.register(NS, labels), 'acp-agents: activity translations')
  ctx.effect(() => ctx.locale.register(SESSION_NS, sessionLabels), 'acp-agents: session translations')

  let disposed = false
  const loadedLocales = new Set<ExtraLocale>()
  const inflightLocales = new Map<ExtraLocale, Promise<void>>()
  const localeWaitListeners = new Set<() => void>()
  const localeDisposers: (() => void)[] = []
  const notifyLocaleWaiters = (): void => {
    for (const listener of [...localeWaitListeners]) listener()
  }

  const ensureLocale = (raw: string | undefined): void => {
    const lang = normalizeExtraLocale(raw)
    if (disposed || lang === undefined || loadedLocales.has(lang) || inflightLocales.has(lang)) return
    const task = EXTRA_LOCALES[lang]().then(mod => {
      inflightLocales.delete(lang)
      if (disposed || loadedLocales.has(lang)) {
        notifyLocaleWaiters()
        return
      }
      loadedLocales.add(lang)
      localeDisposers.push(
        ctx.locale.register(NS, lang, mod.ACTIVITY_LOCALE_DICT),
        ctx.locale.register(SESSION_NS, lang, mod.SESSION_LOCALE_DICT),
        ctx.locale.register(SETTINGS_NS, lang, mod.SETTINGS_LOCALE_DICT),
      )
      notifyLocaleWaiters()
    }, error => {
      inflightLocales.delete(lang)
      console.warn(`[dsh-acp-agents] Failed to load locale chunk "${lang}"`, error)
      notifyLocaleWaiters()
    })
    inflightLocales.set(lang, task)
  }

  const localeLike = ctx.locale as ActivityLocaleLike
  ensureLocale(localeLike.getSnapshot?.().active)
  const offLocale = localeLike.subscribe?.(() => {
    ensureLocale(localeLike.getSnapshot?.().active)
  })

  const rawSettingsPart = createLazyPart(__DSH_LOAD_SETTINGS__, mod => [
    mod,
    ctx.locale.register(SETTINGS_NS, mod.settingsLabels),
  ])
  const LOADING_LAZY = { status: 'loading' } as const
  const activeLocalePending = (): Promise<void> | undefined => {
    const active = normalizeExtraLocale(localeLike.getSnapshot?.().active)
    return active === undefined ? undefined : inflightLocales.get(active)
  }
  const settingsPart: typeof rawSettingsPart = {
    async load() {
      await Promise.all([activeLocalePending(), rawSettingsPart.load()])
    },
    getSnapshot: () => (activeLocalePending() !== undefined ? LOADING_LAZY : rawSettingsPart.getSnapshot()),
    subscribe(listener) {
      localeWaitListeners.add(listener)
      const offPart = rawSettingsPart.subscribe(listener)
      const offLoc = localeLike.subscribe?.(listener)
      return () => {
        localeWaitListeners.delete(listener)
        offLoc?.()
        offPart()
      }
    },
    dispose: () => rawSettingsPart.dispose(),
  }
  const interactionsPart = createLazyPart(__DSH_LOAD_INTERACTIONS__, mod => [
    mod,
    mountPluginStyle('dsh-acp-agents/interactions', mod.INTERACTIONS_STYLES, {
      attributes: { 'data-dsh-acp-agents-interactions': 'true' },
    }),
  ])
  const toolRowPart = createLazyPart(__DSH_LOAD_TOOL_ROW__, mod => [
    mod,
    mountPluginStyle('dsh-acp-agents/tool-row', mod.TOOL_ROW_STYLES, {
      attributes: { 'data-dsh-acp-agents-tool-row': 'true' },
    }),
  ])

  ctx.effect(() => () => {
    disposed = true
    offLocale?.()
    for (const stop of localeDisposers.splice(0).reverse()) stop()
    loadedLocales.clear()
    inflightLocales.clear()
    localeWaitListeners.clear()
    toolRowPart.dispose()
    interactionsPart.dispose()
    settingsPart.dispose()
  }, 'acp-agents: lazy chunks and extra locales')

  const tActivity = ctx.locale.bind?.(NS)
  const tSession = ctx.locale.bind?.(SESSION_NS)
  const tLazy = bindLazyLocale(ctx.locale)

  function LazyAcpSettingsPanel(props: PropsRuntime<typeof CONFIG_SLOT> & PropsLocale<typeof SETTINGS_NS>) {
    if (props.view !== 'page') return null
    return (
      <LazyPanel part={settingsPart} t={tLazy} Button={Button}>
        {mod => {
          const panelProps: AcpSettingsPanelProps = {
            ...props,
            onSettingsSaved: next => activeStore?.notifySettingsChanged(next.sessions),
          }
          return <mod.AcpSettingsPanel {...panelProps} />
        }}
      </LazyPanel>
    )
  }

  function LazyAcpToolRow(props: Parameters<ToolRowChunk['AcpToolRow']>[0]) {
    return (
      <InlineLazy part={toolRowPart} tLazy={tLazy}>
        {mod => <mod.AcpToolRow {...props} />}
      </InlineLazy>
    )
  }

  function LazyAcpSessionDialogs({ store, dialogs, t }: {
    readonly store: AcpSessionStore
    readonly dialogs: SessionDialogController
    readonly t: NonNullable<typeof tSession>
  }) {
    const request = useSyncExternalStore(dialogs.subscribe, dialogs.getSnapshot)
    const partState = useSyncExternalStore(interactionsPart.subscribe, interactionsPart.getSnapshot, interactionsPart.getSnapshot)
    useEffect(() => {
      if (request !== null) void interactionsPart.load()
    }, [request])
    if (request === null) return null
    if (partState.status === 'ready') {
      return <partState.part.AcpSessionDialogs store={store} dialogs={dialogs} t={t} tConv={tConv} />
    }
    const failed = partState.status === 'failed'
    return (
      <Modal
        open
        onClose={() => dialogs.close()}
        title={request.kind === 'rename' ? t('rename') : t('takeover.action')}
        closeLabel={tConv('cancel')}
        footer={failed ? (
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <Button variant="outline" size="sm" onClick={() => dialogs.close()}>{tConv('cancel')}</Button>
            <Button variant="outline" size="sm" onClick={() => { void interactionsPart.load() }}>{tLazy('retry')}</Button>
          </div>
        ) : undefined}
      >
        {failed ? (
          <div className="acp-lazy-error" role="alert">{tLazy('load.failed')}</div>
        ) : (
          <div className="acp-lazy-inline" role="status" aria-busy="true">{tLazy('loading')}</div>
        )}
      </Modal>
    )
  }

  ctx.effect(() => ctx.slots.inject(CONFIG_SLOT, () => ctx.slots.register({
    name: CONFIG_SLOT,
    key: PACKAGE_NAME,
    locale: SETTINGS_NS,
  }, LazyAcpSettingsPanel)), 'acp-agents: detail-page settings')

  const tConv: ConversationT = ctx.locale.bind
    ? ctx.locale.bind('conversation')
    : ((key: string) => key) as ConversationT
  const activityHeading = (): string => (tActivity ? tActivity('heading') : 'ACP run details')

  ctx.effect(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: 'acp_tool',
    locale: SESSION_NS,
  }, props => <LazyAcpToolRow {...props} tConv={tConv} />)), 'acp-agents: acp_tool view')

  ctx.effect(() => ctx.slots.inject(SESSION_ACTIVITY_CONTENT, () => ctx.slots.register({
    name: SESSION_ACTIVITY_CONTENT, key: ACP_ACTIVITY_ID, locale: NS,
  }, ({ sessionId, itemId, t }) => (
    <AcpActivityItemContent key={`${sessionId}:${itemId}`} feed={feed} sessionId={sessionId} itemId={itemId} t={t} />
  ))), 'acp-agents: session panel activity item content')

  ctx.effect(() => ctx.slots.inject(SESSION_ACTIVITY_ICON, () => ctx.slots.register({
    name: SESSION_ACTIVITY_ICON, key: ACP_ACTIVITY_ID,
  }, AcpActivityIcon)), 'acp-agents: session panel activity icon')

  ctx.effect(
    () => mountPluginStyle('dsh-acp-agents', CORE_STYLES, { attributes: { 'data-dsh-acp-agents-sessions': 'true' } }),
    'acp-agents: core styles',
  )

  if (typeof ctx.inject !== 'function') return

  ctx.inject(['sessionPanelActivities'], (activityScope: Pick<Context, 'effect' | 'get' | 'sessionPanelActivities'>) => {
    const sessions = readSessionsService(activityScope)
    activityScope.effect(() => activityScope.sessionPanelActivities.register({
      id: ACP_ACTIVITY_ID,
      title: activityHeading,
      order: 210,
      observe: sessionId => observeSessionActivities(feed, sessionId, sessions, ctx.locale),
    }), 'acp-agents: session panel activities source')
  })

  const tQuestion = bindQuestionLocale(ctx.locale as { bind?(ns: string): (key: string, vars?: Record<string, unknown>) => string })

  ctx.inject(['layout'], (scope: PluginContext & Pick<Context, 'layout' | 'get' | 'provide'>) => {
    const optScope: OptionalServiceScope = scope
    const nativeSessions = () => scope.get('sessions') as ISessions | undefined
    const store = new AcpSessionStore(
      async () => { await nativeSessions()?.refresh() },
      (id, text) => syncNativeDraft(scope, id, text),
      tSession,
    )
    activeStore = store
    const provide = (scope as { provide?: (name: string, value: unknown) => unknown }).provide
    if (typeof provide === 'function') {
      provide.call(scope, ACP_ACTIVE_SESSION_SERVICE, store.activeSessionService)
    }
    const submissionRuntime = createSubmissionRuntime()
    scope.effect(() => () => {
      sessionDialogs.close()
      if (activeStore === store) activeStore = undefined
      store.dispose()
    }, 'acp-agents: session store')

    const injectOptional = typeof scope.inject === 'function'
      ? scope.inject.bind(scope)
      : ctx.inject.bind(ctx)

    injectOptional(['configForms'], (typed: OptionalServiceScope) => {
      const convForm = readSettingsForm(typed, CONVERSATION_SETTINGS_NAMESPACE)
      if (convForm !== undefined) {
        submissionRuntime.attach(convForm)
        typed.effect(() => () => submissionRuntime.detach(convForm), 'acp-agents: conversation submission settings')
      }
    })

    const sessionDialogs = createSessionDialogController()
    injectOptional(['contextMenus'], (typed: OptionalServiceScope) => {
      const menus = readContextMenus(typed.get?.('contextMenus'))
      if (menus === undefined || !tSession) return
      typed.effect(() => registerSessionContextMenus({
        slots: scope.slots,
        contextMenus: menus,
        store,
        dialogs: sessionDialogs,
        localeSource: readLocaleSnapshot(ctx.locale),
        openConversation: id => { void openNativeSession(id as SessionId, new AbortController().signal) },
        t: tSession,
      }), 'acp-agents: native context menus')
    })

    injectOptional([MODEL_PRESETS_SERVICE], (typed: OptionalServiceScope) => {
      typed.effect(() => connectModelPresets(store, typed.get?.(MODEL_PRESETS_SERVICE)), 'acp-agents: model presets')
    })

    const initialDefaults = scope.get('workspacePresetDefaults') as WorkspacePresetDefaultsLike | undefined
    if (initialDefaults !== undefined) {
      scope.effect(() => store.bindWorkspaceDefaults(initialDefaults), 'acp-agents: initial workspace defaults')
    }
    injectOptional(['workspacePresetDefaults'], (typed: OptionalServiceScope) => {
      const defaults = typed.get?.('workspacePresetDefaults') as WorkspacePresetDefaultsLike | undefined
      if (defaults === undefined) return
      typed.effect(() => store.bindWorkspaceDefaults(defaults), 'acp-agents: workspace defaults')
    })

    injectOptional(['uiWorkspace'], (typed: OptionalServiceScope) => {
      const uiWorkspace = typed.get?.('uiWorkspace') as
        | {
            startSession?: (...args: unknown[]) => unknown
            openWorkspace?: (workspaceId: unknown, beforeOpen?: (sessionId: SessionId) => void, options?: unknown) => unknown
          }
        | undefined
      if (!uiWorkspace || !Object.isExtensible(uiWorkspace)) return
      const restores: (() => void)[] = []
      let startSessionDepth = 0
      const patch = (key: 'startSession' | 'openWorkspace', create: (orig: (...args: unknown[]) => unknown) => unknown): void => {
        const own = Object.getOwnPropertyDescriptor(uiWorkspace, key)
        const current = uiWorkspace[key]
        if (typeof current !== 'function') return
        const wrapped = create(current as (...args: unknown[]) => unknown)
        try {
          Object.defineProperty(uiWorkspace, key, { value: wrapped, configurable: true, writable: true })
          restores.push(() => {
            if (own !== undefined) Object.defineProperty(uiWorkspace, key, own)
            else delete (uiWorkspace as Record<string, unknown>)[key]
          })
        } catch {
          // Leave non-configurable service methods untouched.
        }
      }
      patch('startSession', original => function wrappedStartSession(this: unknown, ...args: unknown[]) {
        startSessionDepth += 1
        try {
          return original.apply(this, args)
        } finally {
          startSessionDepth -= 1
        }
      })
      patch('openWorkspace', original => function wrappedOpenWorkspace(
        this: unknown,
        workspaceId: unknown,
        beforeOpen?: unknown,
        options?: unknown,
      ) {
        if (startSessionDepth === 0 && typeof beforeOpen === 'function') {
          const main = store.getMainSessionContext()
          if (main.isBlank && main.sessionId !== undefined) {
            const fromSessionId = main.sessionId
            const fromWorkspaceId = main.workspaceId
            const wrappedBeforeOpen = (nextId: SessionId): void => {
              store.transferHeroSession(fromSessionId, nextId, fromWorkspaceId)
              ;(beforeOpen as (sessionId: SessionId) => void)(nextId)
            }
            return original.call(this, workspaceId, wrappedBeforeOpen, options)
          }
        }
        return original.call(this, workspaceId, beforeOpen, options)
      })
      typed.effect(() => () => {
        for (const restore of restores.splice(0).reverse()) restore()
      }, 'acp-agents: hero workspace transfer')
    })

    let activeFirstMessageMotion: FirstMessageMotionLike | undefined
    injectOptional([MESSAGE_MOTION_SERVICE], (typed: OptionalServiceScope) => {
      const motion = readFirstMessageMotion(typed.get?.(MESSAGE_MOTION_SERVICE))
      if (motion === undefined) return
      activeFirstMessageMotion = motion
      typed.effect(() => () => {
        if (activeFirstMessageMotion === motion) activeFirstMessageMotion = undefined
      }, 'acp-agents: optional first-message motion')
    })

    const selectNativeMain = (): void => {
      try {
        scope.layout.selectPanel(null)
      } catch {
        // Layout may be tearing down concurrently.
      }
    }

    const openNativeSession = async (id: SessionId, signal: AbortSignal): Promise<boolean> => {
      const sessions = nativeSessions()
      if (sessions && !sessions.list.getSnapshot().byId[id]) {
        await sessions.refresh()
        if (!signal.aborted && !sessions.list.getSnapshot().byId[id]) await sessions.refresh()
      }
      if (signal.aborted) return false
      const workspace = optScope.get?.('uiWorkspace') as
        | { openSession?(target: SessionId): void } | undefined
      if (!workspace?.openSession) return false
      workspace.openSession(id)
      selectNativeMain()
      return true
    }

    const openHeroForStaged = (_profileId: string, cwd: string): void => {
      const workspaces = optScope.get?.('workspaces') as
        | { readonly list?: { getSnapshot?(): { readonly items?: readonly { readonly workspaceId?: string; readonly path?: string }[] } } }
        | undefined
      const items = workspaces?.list?.getSnapshot?.()?.items
      const targetCwd = cwd.trim()
      const matchedWorkspaceId = items?.find(item => item.path?.trim() === targetCwd)?.workspaceId
      const uiWorkspace = optScope.get?.('uiWorkspace') as
        | { startSession?(workspaceId?: never): unknown }
        | undefined
      if (matchedWorkspaceId !== undefined && matchedWorkspaceId !== '') {
        uiWorkspace?.startSession?.(matchedWorkspaceId as never)
      } else {
        uiWorkspace?.startSession?.()
      }
      selectNativeMain()
    }

    scope.effect(() => attachAcpStopShortcut(
      store,
      () => (scope.get?.('shortcuts') as { readonly stopSequenceMs?: number } | undefined)?.stopSequenceMs,
    ), 'acp-agents: stop shortcut')

    if (tSession) {
      scope.effect(() => attachUnifiedHeroSeat(scope, store, { t: tSession }), 'acp-agents: unified hero seat')
      scope.effect(() => attachNativeInputIntegration(scope, store, {
        t: tSession,
        tConv,
        openDialog: request => { sessionDialogs.open(request) },
        submissionRuntime,
        getFirstMessageMotion: () => activeFirstMessageMotion,
        openNativeSession: id => openNativeSession(id as SessionId, new AbortController().signal),
      }), 'acp-agents: native input integration')
      scope.effect(() => attachNativeTakeover(scope, store, {
        t: tSession,
        tConv,
        tQuestion,
        tLazy,
        openDialog: request => { sessionDialogs.open(request) },
        interactionsPart,
      }), 'acp-agents: native conversation takeover')
    }

    scope.effect(() => scope.slots.inject('shell.overlay', () => scope.slots.register({
      name: 'shell.overlay', id: 'acp-session-dialogs', locale: SESSION_NS,
    }, ({ t }) => (
      <LazyAcpSessionDialogs store={store} dialogs={sessionDialogs} t={t} />
    ))), 'acp-agents: session dialogs')

    injectOptional([ACTIVITY_HUB_SERVICE], (typed: OptionalServiceScope) => {
      if (!tSession) return
      typed.effect(() => attachActivityHub(
        typed.get?.(ACTIVITY_HUB_SERVICE),
        store,
        tSession,
        tConv,
        openHeroForStaged,
        id => { void openNativeSession(id as SessionId, new AbortController().signal) },
        listener => ctx.locale.subscribe?.(listener),
        (processId, point) => {
          readContextMenus(optScope.get?.('contextMenus'))?.open?.(
            { kind: 'acpProcess', value: { processId } },
            point,
          )
        },
        interactionsPart,
        tQuestion,
        tLazy,
      ), 'acp-agents: interactive session activities')
    })
  })
}
