/**
 * Host half of `dsh-acp-agents`.
 *
 * Registers one subagent provider per configured ACP profile, one model-facing
 * `ask_acp` tool, optional per-profile `/acp-<profile>` slash commands, and (when
 * `connection` is present and `sessions !== false`) interactive multi-turn ACP
 * sessions served over authenticated SSE/HTTP routes. Each resource is bound to
 * Cordis effect scope so disabling the bundle removes everything cleanly.
 *
 * @module @miorin/dsh-acp-agents
 */

import type { Context } from '@deepseek-ai/cordis'
import { openActivityStore } from '../lib/activity-store.js'
import { registerProfileCommands } from '../lib/command.js'
import { normalizeConfig } from '../lib/config.js'
import { createProvider, createRunOverrides } from '../lib/provider.js'
import { AcpSessionManager } from '../lib/session-manager.js'
import { registerSessionRoutes } from '../lib/session-routes.js'
import { canDelegate, createTool } from '../lib/tool.js'

export const name = 'acp-agents'
export const inject = ['subagents', 'subprocess', 'tools']

/**
 * Register the configured profiles, interactive session routes, delegation
 * tool, and optional slash commands.
 * @param ctx - Host context with the subagent, subprocess, and tool services.
 * @param rawConfig - the bundle row's `config` mapping.
 */
export function apply(ctx: Context, rawConfig: unknown): void {
  const config = normalizeConfig(rawConfig)

  if (config.sessions !== false) {
    ctx.inject(['connection'], scope => {
      const manager = new AcpSessionManager(scope, config, spec => ctx.subprocess.spawn(spec))
      const ready = manager.open()
      registerSessionRoutes(scope, manager, ready)
      scope.effect(() => () => manager.dispose(), 'acp-agents: interactive sessions')
    })
  }

  if (config.profiles.length === 0) {
    ctx.logger.warn(`acp-agents: no profiles configured; the ${config.toolName} tool is not registered`)
    return
  }
  const overrides = createRunOverrides()
  for (const profile of config.profiles) {
    ctx.subagents.registerProvider(createProvider(ctx, profile, config, overrides))
  }
  if (config.maxDepth === 0) {
    ctx.logger.warn(`acp-agents: maxDepth is 0; the ${config.toolName} tool is not registered`)
    return
  }
  const store = openActivityStore(ctx, config.toolName)
  ctx.tools.register(createTool(ctx, config, overrides, store.publish), {
    when: ({ agent }) => canDelegate(agent, config.maxDepth),
  })
  registerProfileCommands(ctx, config, overrides, store.publish)
}
