/**
 * Client half of `dsh-acp-agents`.
 *
 * Contributes:
 * 1. ACP delegation run-details cards in the Session panel
 *    (`conversation.session.panel.section`), plus `sessionPanelActivities` and
 *    `conversation.session.panel.activity.icon` for the Session island.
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
import type { PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ActivityRow } from '../lib/activity.js'
import { ACP_ACTIVE_SESSION_SERVICE } from '../lib/companion.js'
import { createActivityFeed, type ActivityFeed } from './activity-feed.js'
import { ActivityView } from './activity-view.js'
import { AcpCollapsedNewButton } from './collapsed-new-session.js'
import { labels, NS, SESSION_NS, sessionLabels, type ChatT, type ConversationT } from './locale.js'
import {
  CHAT_SETTINGS_NAMESPACE,
  createPresentationRuntime,
  isChatSettingsForm,
  type ChatSettingsFormLike,
} from './presentation-policy.js'
import { AcpMainPage } from './session-page.js'
import { AcpPanelIcon, AcpSidebarSection } from './session-sidebar.js'
import { AcpSessionStore } from './session-store.js'
import { SESSION_STYLES } from './session-styles.js'
import { AcpSettingsPanel } from './settings.js'
import { SETTINGS_NS, settingsLabels } from './settings-locales.js'
import { Recording, createVoiceRuntime, type SpeechRemote } from '@miorin/dsh-voice-dictation'

const PACKAGE_NAME = '@miorin/dsh-acp-agents'
const CONFIG_SLOT = 'plugins.bundle.config'
const SESSION_PANEL_SECTION = 'conversation.session.panel.section'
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

function toSessionActivityStatus(state: ActivityRow['state']): SessionPanelActivityItemStatus {
  if (state === 'starting' || state === 'running') return 'running'
  if (state === 'completed') return 'done'
  if (state === 'cancelled') return 'canceled'
  return 'failed'
}

const EMPTY_ACTIVITIES: readonly SessionPanelActivityItem[] = []

function observeSessionActivities(
  feed: ActivityFeed,
  sessionId: string,
  sessions: SessionsListLike | undefined,
): ObservableSnapshot<readonly SessionPanelActivityItem[]> {
  let cachedRows: readonly ActivityRow[] | undefined
  let cachedActivities: readonly SessionPanelActivityItem[] = EMPTY_ACTIVITIES
  return {
    getSnapshot() {
      const rows = feed.get(sessionId)
      if (rows === cachedRows) return cachedActivities
      cachedRows = rows
      cachedActivities = rows.length === 0
        ? EMPTY_ACTIVITIES
        : rows.map(row => ({
            id: row.id,
            status: toSessionActivityStatus(row.state),
            text: row.title || row.profile || row.id,
            time: row.endedAt ?? row.startedAt,
          }))
      return cachedActivities
    },
    subscribe(listener) {
      const offFeed = feed.subscribe(sessionId, listener)
      const syncRunning = (): void => {
        if (sessions === undefined) return
        const running = Boolean(sessions.list.getSnapshot().byId[sessionId]?.running)
        feed.setRunning(sessionId, running)
      }
      syncRunning()
      const offSessions = sessions?.list.subscribe(syncRunning)
      return () => {
        offSessions?.()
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

  ctx.effect(() => ctx.slots.inject(SESSION_PANEL_SECTION, () => ctx.slots.register({
    name: SESSION_PANEL_SECTION, id: ACP_ACTIVITY_ID, order: 210, locale: NS, label: activityHeading,
  }, ({ sessionId, useSession, t }) => {
    const running = useSession(s => s.running)
    return <ActivityView key={sessionId} feed={feed} sessionId={sessionId} running={running} t={t} />
  })), 'acp-agents: session panel activity section')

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
      observe: sessionId => observeSessionActivities(feed, sessionId, sessions),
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
