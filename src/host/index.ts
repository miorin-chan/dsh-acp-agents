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
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRegistry } from '@deepseek-ai/dsh-tools'
import { openActivityStore } from '../lib/activity-store.js'
import { registerProfileCommands } from '../lib/command.js'
import { ACP_SESSIONS_SERVICE } from '../lib/companion.js'
import { normalizeConfig } from '../lib/config.js'
import { createProvider, createRunOverrides } from '../lib/provider.js'
import { AcpRuntimeSettingsStore } from '../lib/runtime-settings.js'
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
  const settingsStore = new AcpRuntimeSettingsStore(ctx, config)
  const settingsReady = settingsStore.open()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => settingsStore.dispose(), 'acp-agents: runtime settings')
  }

  ctx.inject(['connection'], scope => {
    const manager = new AcpSessionManager(scope, config, spec => ctx.subprocess.spawn(spec), settingsStore)
    const ready = Promise.all([manager.open(), settingsReady]).then(() => undefined)
    registerSessionRoutes(scope, manager, ready, settingsStore)
    const provide = (scope as { provide?: (name: string, value: unknown) => unknown }).provide
    if (typeof provide === 'function') {
      provide.call(scope, ACP_SESSIONS_SERVICE, manager.createCompanionService(ready))
    }
    scope.effect(() => () => manager.dispose(), 'acp-agents: interactive sessions')
  })

  if (config.profiles.length === 0 || config.maxDepth === 0) {
    // Keep disabled command tokens recognizable in saved Web drafts.
    registerProfileCommands(ctx, config)
  }
  if (config.profiles.length === 0) {
    ctx.logger.warn(`acp-agents: no profiles configured; the ${config.toolName} tool is not registered`)
    return
  }
  const overrides = createRunOverrides()
  const resolvePermission = (profile: (typeof config.profiles)[number]) => settingsStore.delegationPermissionOf(profile)
  for (const profile of config.profiles) {
    ctx.subagents.registerProvider(createProvider(ctx, profile, config, overrides, resolvePermission))
  }
  if (config.maxDepth === 0) {
    ctx.logger.warn(`acp-agents: maxDepth is 0; the ${config.toolName} tool is not registered`)
    return
  }
  const store = openActivityStore(ctx, config.toolName)
  const tool = createTool(ctx, config, overrides, store.publish)
  const isDelegableAgent = (scope: unknown): boolean =>
    typeof scope === 'object'
    && scope !== null
    && 'session' in scope
    && canDelegate(scope as Agent, config.maxDepth)
  const registry: Pick<ToolRegistry, 'get' | 'getAll'> = {
    get: (name, scope) => (name === tool.name && (scope === undefined || isDelegableAgent(scope)) ? tool : undefined),
    getAll: (scope) => (scope === undefined || isDelegableAgent(scope) ? [tool] : []),
  }
  ctx.tools.include(registry)
  registerProfileCommands(ctx, config, overrides, store.publish)
}
