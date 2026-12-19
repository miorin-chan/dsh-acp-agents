/**
 * Client half of `dsh-acp-agents`.
 *
 * Contributes:
 * 1. ACP delegation activities in the Session panel (`sessionPanelActivities`,
 *    `conversation.session.panel.activity.icon`, and
 *    `conversation.session.panel.activity.item.content`) for the Session island
 *    and native expandable run-details drawer.
 * 2. Scheme B interactive ACP sessions inside DSH's native shell:
 *    - left-sidebar global navigation entry (`sidebar.panellist`)
 *    - full-stage main panel (`main`) reusing DSH's `'conversation'` locale,
 *      `workspace.picker` Component Factory (reading only `workspace.path`),
 *      and optional `remote.speech` / `pluginNavigation` voice dictation
 *    - left-sidebar footer quick session list (`sidebar.footer.action`)
 *    - collapsed-sidebar top-left quick "New ACP session" action (`shell.overlay`)
 *
 * @module @miorin/dsh-acp-agents/client
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { IconAgentPresetOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionPanelActivityItem, SessionPanelActivityItemStatus } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { PropsLocale, PropsRenderFactories, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ActivityRow } from '../lib/activity.js'
import { ACP_ACTIVE_SESSION_SERVICE } from '../lib/companion.js'
import { createActivityFeed, isActive, type ActivityFeed } from './activity-feed.js'
import { AcpActivityItemContent } from './activity-view.js'
import { AcpCollapsedNewButton } from './collapsed-new-session.js'
import { labels, NS, SESSION_NS, sessionLabels, type ChatT, type ConversationT } from './locale.js'
import {
  CHAT_SETTINGS_NAMESPACE,
  createPresentationRuntime,
  isChatSettingsForm,
  type ChatSettingsFormLike,
} from './presentation-policy.js'
import { AcpMainPage } from './session-page.js'
import { attachActivityHub } from './session-hub.js'
import { AcpPanelIcon, AcpSidebarSection } from './session-sidebar.js'
import { AcpSessionStore } from './session-store.js'
import { SESSION_STYLES } from './session-styles.js'
import { AcpSettingsPanel, readDefaultExpanded } from './settings.js'
import { SETTINGS_NS, settingsLabels } from './settings-locales.js'
import { Recording, createVoiceRuntime, type SpeechRemote } from '@miorin/dsh-voice-dictation'

const PACKAGE_NAME = '@miorin/dsh-acp-agents'
const CONFIG_SLOT = 'plugins.bundle.config'
const SESSION_ACTIVITY_CONTENT = 'conversation.session.panel.activity.item.content'
const SESSION_ACTIVITY_ICON = 'conversation.session.panel.activity.icon'
const ACP_ACTIVITY_ID = 'acp-activity'
const VOICE_BUNDLE_ID = '@deepseek-ai/dsh-experimental-voice-input-bundle'
export const ACP_PANEL_ID = 'acp-sessions'
const ACP_MAIN_KEY = ACP_PANEL_ID as MainPanelId

interface SessionsListLike {
  readonly list: ObservableSnapshot<{ readonly byId: Readonly<Record<string, { readonly running?: boolean } | undefined>> }>
}

function readSessionsService(scope: OptionalServiceScope): SessionsListLike | undefined {
  const candidate = scope.get?.('sessions') as { readonly list?: { getSnapshot?: unknown; subscribe?: unknown } } | undefined
  if (typeof candidate?.list?.getSnapshot === 'function' && typeof candidate.list.subscribe === 'function') {
    return candidate as unknown as SessionsListLike
  }
  return undefined
}

interface ActivityLocaleLike {
  bind?(ns: typeof NS): TranslateNS<typeof NS>
  getSnapshot?(): { readonly revision?: number }
  subscribe?(listener: () => void): () => void
}

function toSessionActivityStatus(state: ActivityRow['state']): SessionPanelActivityItemStatus {
  if (state === 'starting' || state === 'running') return 'running'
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
    statusText: tActivity ? tActivity(row.state) : row.state,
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
            return {
              id: row.id,
              status: toSessionActivityStatus(row.state),
              text: identity ? `${baseTitle} · ${identity}` : baseTitle,
              time: row.endedAt ?? row.startedAt,
              ...(active ? {} : { weight: 0 }),
              action: { kind: 'expand' as const },
              details: buildActivityDetails(row, baseTitle, identity, tActivity),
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

function isSpeechRemote(value: unknown): value is SpeechRemote {
  return typeof value === 'object'
    && value !== null
    && typeof (value as SpeechRemote).catalog === 'function'
    && typeof (value as SpeechRemote).transcribe === 'function'
}

function readSpeechRemote(scope: OptionalServiceScope): SpeechRemote | undefined {
  // Read via `scope.get('remote.speech')` because top-level `inject` omits
  // `remote` and direct property access on `scope` throws in Cordis.
  const direct = scope.get?.('remote.speech')
  if (isSpeechRemote(direct)) return direct
  const viaRemote = (scope.get?.('remote') as { readonly speech?: unknown } | undefined)?.speech
  return isSpeechRemote(viaRemote) ? viaRemote : undefined
}

function readPluginNavigation(scope: OptionalServiceScope): { openBundle(packageName: string): void } | undefined {
  const nav = scope.get?.('pluginNavigation') as
    | { openBundle?: (packageName: string) => void }
    | undefined
  return typeof nav?.openBundle === 'function'
    ? { openBundle: pkg => nav.openBundle!(pkg) }
    : undefined
}

function readChatSettingsForm(scope: OptionalServiceScope): ChatSettingsFormLike | undefined {
  const configForms = scope.get?.('configForms') as
    | { get?: (namespace: string) => unknown }
    | undefined
  if (typeof configForms?.get !== 'function') return undefined
  const candidate = configForms.get(CHAT_SETTINGS_NAMESPACE)
  return isChatSettingsForm(candidate) ? candidate : undefined
}

function readContextMenusClose(scope: OptionalServiceScope): (() => void) | undefined {
  const menus = scope.get?.('contextMenus') as { close?: () => void } | undefined
  return typeof menus?.close === 'function' ? () => { menus.close!() } : undefined
}

export const inject = ['locale', 'slots']

export function apply(ctx: Context): void {
  const feed = createActivityFeed()
  // Sample the default once. Sidebar remounts reuse this page's last manual choice.
  let sidebarExpanded = readDefaultExpanded()
  let activeStore: AcpSessionStore | undefined
  ctx.effect(() => ctx.locale.register(NS, labels), 'acp-agents: activity translations')
  ctx.effect(() => ctx.locale.register(SESSION_NS, sessionLabels), 'acp-agents: session translations')
  ctx.effect(() => ctx.locale.register(SETTINGS_NS, settingsLabels), 'acp-agents: settings translations')

  ctx.effect(() => ctx.slots.inject(CONFIG_SLOT, () => ctx.slots.register({
    name: CONFIG_SLOT,
    key: PACKAGE_NAME,
    locale: SETTINGS_NS,
  }, (props: PropsRuntime<typeof CONFIG_SLOT> & PropsLocale<typeof SETTINGS_NS>) => (
    <AcpSettingsPanel
      {...props}
      onSettingsSaved={next => { activeStore?.notifySettingsChanged(next.sessions) }}
    />
  ))), 'acp-agents: detail-page settings')

  const tActivity = ctx.locale.bind?.(NS)
  const activityHeading = (): string => (tActivity ? tActivity('heading') : 'ACP run details')

  ctx.effect(() => ctx.slots.inject(SESSION_ACTIVITY_CONTENT, () => ctx.slots.register({
    name: SESSION_ACTIVITY_CONTENT, key: ACP_ACTIVITY_ID, locale: NS,
  }, ({ sessionId, itemId, t }) => (
    <AcpActivityItemContent key={`${sessionId}:${itemId}`} feed={feed} sessionId={sessionId} itemId={itemId} t={t} />
  ))), 'acp-agents: session panel activity item content')

  ctx.effect(() => ctx.slots.inject(SESSION_ACTIVITY_ICON, () => ctx.slots.register({
    name: SESSION_ACTIVITY_ICON, key: ACP_ACTIVITY_ID,
  }, AcpActivityIcon)), 'acp-agents: session panel activity icon')

  ctx.effect(() => {
    if (typeof document === 'undefined' || !document.head) return () => {}
    const style = document.createElement('style')
    style.dataset.dshAcpAgentsSessions = 'true'
    style.textContent = SESSION_STYLES
    document.head.appendChild(style)
    return () => { style.remove() }
  }, 'acp-agents: session styles')

  if (typeof ctx.inject !== 'function') return

  ctx.inject(['sessionPanelActivities'], activityScope => {
    const typed = activityScope as unknown as OptionalServiceScope
    const sessions = readSessionsService(typed)
    activityScope.effect(() => activityScope.sessionPanelActivities.register({
      id: ACP_ACTIVITY_ID,
      title: activityHeading,
      order: 210,
      observe: sessionId => observeSessionActivities(feed, sessionId, sessions, ctx.locale),
    }), 'acp-agents: session panel activities source')
  })

  const tSession = ctx.locale.bind?.(SESSION_NS)
  const tConv: ConversationT = ctx.locale.bind
    ? ctx.locale.bind('conversation')
    : ((key: string) => key) as ConversationT
  const tChat: ChatT = ctx.locale.bind
    ? ctx.locale.bind('chat')
    : ((key: string) => key) as ChatT

  ctx.inject(['layout'], scope => {
    const store = new AcpSessionStore()
    activeStore = store
    const provide = (scope as { provide?: (name: string, value: unknown) => unknown }).provide
    if (typeof provide === 'function') {
      provide.call(scope, ACP_ACTIVE_SESSION_SERVICE, store.activeSessionService)
    }
    const presentationRuntime = createPresentationRuntime()
    const voiceRuntime = createVoiceRuntime(() => new Recording())
    scope.effect(() => () => {
      if (activeStore === store) activeStore = undefined
      store.dispose()
    }, 'acp-agents: session store')

    const injectOptional = typeof scope.inject === 'function'
      ? scope.inject.bind(scope)
      : ctx.inject.bind(ctx)

    injectOptional(['configForms'], settingsScope => {
      const typed = settingsScope as unknown as OptionalServiceScope
      const form = readChatSettingsForm(typed)
      if (form === undefined) return
      presentationRuntime.attach(form)
      typed.effect(() => () => presentationRuntime.detach(form), 'acp-agents: chat presentation settings')
    })

    injectOptional(['remote.speech'], speechScope => {
      const typed = speechScope as unknown as OptionalServiceScope
      const speech = readSpeechRemote(typed)
      if (speech === undefined) return
      voiceRuntime.attach(speech)
      typed.effect(() => () => voiceRuntime.detach(speech), 'acp-agents: speech remote')
    })

    injectOptional(['pluginNavigation'], navScope => {
      const typed = navScope as unknown as OptionalServiceScope
      const navigation = readPluginNavigation(typed)
      if (navigation === undefined) return
      const open = (): void => { navigation.openBundle(VOICE_BUNDLE_ID) }
      voiceRuntime.setOpenSettings(open)
      typed.effect(() => () => voiceRuntime.clearOpenSettings(open), 'acp-agents: speech settings navigation')
    })

    let closeNativeContextMenu: (() => void) | undefined
    injectOptional(['contextMenus'], menuScope => {
      const typed = menuScope as unknown as OptionalServiceScope
      const dismiss = readContextMenusClose(typed)
      if (dismiss === undefined) return
      closeNativeContextMenu = dismiss
      typed.effect(() => () => {
        if (closeNativeContextMenu === dismiss) closeNativeContextMenu = undefined
      }, 'acp-agents: context menu coordination')
    })

    const openMainPanel = (): void => {
      try {
        scope.layout.selectPanel(ACP_MAIN_KEY)
      } catch {
        // Panel registration may be tearing down concurrently.
      }
    }

    injectOptional(['sidebarActivityHub'], hubScope => {
      const typed = hubScope as unknown as OptionalServiceScope
      if (!tSession) return
      typed.effect(() => attachActivityHub(typed.get?.('sidebarActivityHub'), store, tSession, tConv,
        openMainPanel, listener => ctx.locale.subscribe?.(listener)), 'acp-agents: interactive session activities')
    })

    scope.effect(() => scope.slots.inject('main', () => scope.slots.register({
      name: 'main',
      key: ACP_MAIN_KEY,
      locale: SESSION_NS,
    }, (props: PropsRuntime<'main'> & PropsLocale<typeof SESSION_NS> & PropsRenderFactories) => (
      <AcpMainPage
        store={store}
        presentationRuntime={presentationRuntime}
        voiceRuntime={voiceRuntime}
        t={props.t}
        tConv={tConv}
        tChat={tChat}
        useWorkspaces={props.useWorkspaces}
        renderFactorySlot={props.renderFactorySlot}
      />
    ))), 'acp-agents: main session panel')

    scope.effect(() => scope.slots.inject('sidebar.panellist', () => scope.slots.register({
      name: 'sidebar.panellist',
      id: ACP_PANEL_ID,
      order: 25,
      locale: SESSION_NS,
      label: () => tSession ? tSession('navLabel') : 'ACP',
    }, AcpPanelIcon)), 'acp-agents: sidebar nav entry')

    scope.effect(() => scope.slots.inject('sidebar.footer.action', () => scope.slots.register({
      name: 'sidebar.footer.action',
      id: `${ACP_PANEL_ID}-sidebar`,
      order: 90,
      locale: SESSION_NS,
    }, (props: PropsRuntime<'sidebar.footer.action'> & PropsLocale<typeof SESSION_NS>) => (
      props.wide
        ? (
            <AcpSidebarSection
              store={store}
              initialExpanded={sidebarExpanded}
              onExpandedChange={next => { sidebarExpanded = next }}
              t={props.t}
              tConv={tConv}
              usePanelInfo={props.usePanelInfo}
              onOpenPanel={openMainPanel}
              onDismissOtherMenus={() => { closeNativeContextMenu?.() }}
            />
          )
        : null
    ))), 'acp-agents: sidebar session list')

    scope.effect(() => scope.slots.inject('shell.overlay', () => scope.slots.register({
      name: 'shell.overlay',
      id: `${ACP_PANEL_ID}-collapsed-new`,
      locale: SESSION_NS,
    }, (props: PropsRuntime<'shell.overlay'> & PropsLocale<typeof SESSION_NS>) => (
      <AcpCollapsedNewButton
        store={store}
        t={props.t}
        onOpenPanel={openMainPanel}
      />
    ))), 'acp-agents: collapsed sidebar new session button')
  })
}
