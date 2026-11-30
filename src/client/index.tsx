/**
 * Client half of `dsh-acp-agents`.
 *
 * Contributes:
 * 1. ACP delegation run-details cards in the root session's subagent footer
 *    (`conversation.session.header.actions.subagent.footer`).
 * 2. Scheme B interactive ACP sessions inside DSH's native shell:
 *    - left-sidebar global navigation entry (`sidebar.panellist`)
 *    - full-stage main panel (`main`)
 *    - left-sidebar footer quick session list (`sidebar.footer.action`)
 *
 * @module @miorin/dsh-acp-agents/client
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-subagent/client'
import { createActivityFeed } from './activity-feed.js'
import { ActivityView } from './activity-view.js'
import { labels, NS, SESSION_NS, sessionLabels } from './locale.js'
import { AcpMainPage } from './session-page.js'
import { AcpPanelIcon, AcpSidebarSection } from './session-sidebar.js'
import { SESSION_STYLES } from './session-styles.js'

const FOOTER = 'conversation.session.header.actions.subagent.footer'
export const ACP_PANEL_ID = 'acp-sessions'
const ACP_MAIN_KEY = ACP_PANEL_ID as MainPanelId

export const inject = ['locale', 'slots']

function resolveDirectoryPicker(ctx: Context): (() => Promise<string | null>) | undefined {
  const desktop = (globalThis as typeof globalThis & {
    __DSH_DIRECTORY_PICKER__?: { pick?: () => Promise<string | null> }
  }).__DSH_DIRECTORY_PICKER__
  if (typeof desktop?.pick === 'function') {
    return () => desktop.pick!()
  }
  const get = (ctx as { get?: (name: string) => unknown }).get
  if (typeof get !== 'function') return undefined
  return () => {
    const workspace = get.call(ctx, 'uiWorkspace') as { pickDirectory?: () => Promise<string | null> } | undefined
    return workspace?.pickDirectory?.() ?? Promise.resolve(null)
  }
}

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
  const pickDirectory = resolveDirectoryPicker(ctx)

  ctx.inject(['layout'], scope => {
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
    }, (props: PropsRuntime<'main'> & PropsLocale<typeof SESSION_NS>) => (
      <AcpMainPage t={props.t} pickDirectory={pickDirectory} />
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
        ? <AcpSidebarSection t={props.t} usePanelInfo={props.usePanelInfo} onOpenPanel={openMainPanel} />
        : null
    ))), 'acp-agents: sidebar session list')
  })
}
