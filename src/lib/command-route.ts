import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import type { AcpAgentsConfig, ProfileConfig } from './config.js'
import { jsonResponse, readJsonBody } from './http-bridge.js'

const requestSchema = z.object({
  sessionId: z.string().trim().min(1),
  id: z.string(),
  task: z.string(),
  locale: z.string(),
}).strict()

/** Exact Fetch routes are restricted to the owner by Connection. */
export function mountCommandRoute(
  ctx: Context,
  { profiles, maxDepth }: AcpAgentsConfig,
  run: (profile: ProfileConfig, locale: string, input: Omit<CommandInvocation, 'commandId'>) => Promise<CommandResult>,
  getProfiles?: () => readonly ProfileConfig[],
) {
  const lifetime = new AbortController()
  const resolveProfiles = getProfiles ?? (() => profiles)
  const json = (value: unknown, status = 200) => jsonResponse(value, status)
  const unregister = ctx.connection.fetch.register({
    path: '/api/acp-agents/commands', methods: ['GET', 'POST'], requestBody: 'buffered',
    async fetch(request) {
      const signal = AbortSignal.any([request.signal, lifetime.signal])
      if (signal.aborted) return json(null, 503)
      const currentProfiles = resolveProfiles()
      if (request.method === 'GET') {
        const sessionId = new URL(request.url).searchParams.get('sessionId')
        if (!sessionId) return json(null, 400)
        // Browsing the menu must never resume a sleeping Agent.
        const agent = ctx.agents.get(sessionId as SessionId)
        const commands = ctx.get('commands')
        const catalog = currentProfiles.map(({ id, label }) => ({ id, label, enabled: maxDepth > 0 }))
        return json(agent && commands ? catalog.filter(({ id }) => !commands.find(agent, `acp-${id}`)) : catalog)
      }
      if (maxDepth === 0) return json(null, 403)
      if (request.method !== 'POST') return json(null, 400)
      const parsedBody = await readJsonBody(request, { formatError: () => json(null, 400) })
      if (!parsedBody.ok) return parsedBody.response
      const input = requestSchema.safeParse(parsedBody.value)
      if (!input.success || signal.aborted) return json(null, 400)
      const { id, locale, sessionId, task } = input.data
      const profile = currentProfiles.find(item => item.id === id)
      if (!profile) return json(null, 404)
      const resolved = await ctx.sessionController.resolveAgent(sessionId as SessionId)
      if (signal.aborted || !('agent' in resolved)) return json(null, 409)
      const { agent } = resolved
      if (agent.id !== sessionId || agent.session.id !== sessionId || ctx.agents.get(agent.id) !== agent
        || ctx.get('commands')?.find(agent, `acp-${id}`)) {
        return json(null, 409)
      }
      return json(await run(profile, locale, { agent, rawInput: task, signal, attachments: [] }))
    },
  })
  return () => {
    lifetime.abort()
    return unregister()
  }
}
