import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-subagent/client'
import { createActivityFeed } from './activity-feed.js'
import { ActivityView } from './activity-view.js'
import { labels, NS } from './locale.js'

const FOOTER = 'conversation.session.header.actions.subagent.footer'
const DOCK = 'conversation.input.dock'
export const inject = ['locale', 'slots']

export function apply(ctx: Context): void {
  const feed = createActivityFeed()
  ctx.effect(() => ctx.locale.register(NS, labels), 'acp-agents: activity translations')
  ctx.effect(() => ctx.slots.inject(FOOTER, () => ctx.slots.register({
    name: FOOTER, id: 'acp-activity', locale: NS,
  }, ({ sessionId, useSession, t }) => {
    const running = useSession(s => s.running)
    return <ActivityView feed={feed} sessionId={sessionId} running={running} t={t} />
  })), 'acp-agents: subagent catalog activity')
  ctx.effect(() => ctx.slots.inject(DOCK, () => ctx.slots.register({
    name: DOCK, id: 'acp-activity', locale: NS,
  }, ({ sessionId, useSession, useSessions, t }) => {
    const running = useSession(s => s.running)
    const blank = useSession(s => s.blank)
    if (blank && !running) return null
    return <ActivityView feed={feed} sessionId={sessionId} running={running} dock={{ sessionId, useSession, useSessions }} t={t} />
  })), 'acp-agents: composer activity')
}
