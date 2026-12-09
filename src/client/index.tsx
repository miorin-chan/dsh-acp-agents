/**
 * Client half of `dsh-acp-agents`.
 *
 * Contributes:
 * 1. ACP delegation run-details cards in the root session's subagent footer
 *    (`conversation.session.header.actions.subagent.footer`).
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
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-subagent/client'
import { createActivityFeed } from './activity-feed.js'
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
import { Recording } from './voice/capture.js'
import { createVoiceRuntime } from './voice/runtime.js'
import type { SpeechRemote } from './voice/types.js'

const FOOTER = 'conversation.session.header.actions.subagent.footer'
const VOICE_BUNDLE_ID = '@deepseek-ai/dsh-experimental-voice-input-bundle'
export const ACP_PANEL_ID = 'acp-sessions'
const ACP_MAIN_KEY = ACP_PANEL_ID as MainPanelId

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
  ctx.effect(() => ctx.locale.register(NS, labels), 'acp-agents: activity translations')
  ctx.effect(() => ctx.locale.register(SESSION_NS, sessionLabels), 'acp-agents: session translations')

  ctx.effect(() => ctx.slots.inject(FOOTER, () => ctx.slots.register({
    name: FOOTER, id: 'acp-activity', order: -10, locale: NS,
  }, ({ sessionId, useSession, t }) => {
    const running = useSession(s => s.running)
    return <ActivityView key={sessionId} feed={feed} sessionId={sessionId} running={running} t={t} />
  })), 'acp-agents: subagent catalog activity')

  ctx.effect(() => {
    if (typeof document === 'undefined' || !document.head) return () => {}
    const style = document.createElement('style')
    style.dataset.dshAcpAgentsSessions = 'true'
    style.textContent = SESSION_STYLES
    document.head.appendChild(style)
    return () => { style.remove() }
  }, 'acp-agents: session styles')

  if (typeof ctx.inject !== 'function') return

  const tSession = ctx.locale.bind?.(SESSION_NS)
  const tConv: ConversationT = ctx.locale.bind
    ? ctx.locale.bind('conversation')
    : ((key: string) => key) as ConversationT
  const tChat: ChatT = ctx.locale.bind
    ? ctx.locale.bind('chat')
    : ((key: string) => key) as ChatT

  ctx.inject(['layout'], scope => {
    const store = new AcpSessionStore()
    const presentationRuntime = createPresentationRuntime()
    const voiceRuntime = createVoiceRuntime(() => new Recording())
    scope.effect(() => () => store.dispose(), 'acp-agents: session store')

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
