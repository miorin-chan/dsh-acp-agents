/**
 * Host half of `dsh-acp-agents`.
 *
 * Registers one subagent provider per configured ACP profile and one
 * model-facing `ask_acp` tool. Each provider is independent; disabling the
 * bundle removes both the providers and the tool through Cordis effect scope.
 *
 * @module @miorin/dsh-acp-agents
 */

import type { Context } from '@deepseek-ai/cordis'
import { normalizeConfig } from '../lib/config.js'
import { createProvider } from '../lib/provider.js'
import { createTool, isRootAgent } from '../lib/tool.js'

export const name = 'acp-agents'
export const inject = ['subagents', 'subprocess', 'tools']

/**
 * Register the configured profiles and their tool.
 * @param ctx - Host context with the subagent, subprocess, and tool services.
 * @param rawConfig - the bundle row's `config` mapping.
 */
export function apply(ctx: Context, rawConfig: unknown): void {
  const config = normalizeConfig(rawConfig)
  if (config.profiles.length === 0) {
    ctx.logger.warn('acp-agents: no profiles configured; the ask_acp tool is not registered')
    return
  }
  for (const profile of config.profiles) {
    ctx.subagents.registerProvider(createProvider(ctx, profile, config))
  }
  const tool = createTool(ctx, config)
  if (config.rootOnly) {
    ctx.tools.register(tool, { when: ({ agent }) => isRootAgent(agent) })
  } else {
    ctx.tools.register(tool)
  }
}
