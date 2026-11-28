/**
 * `ctx.subagents` provider for one ACP profile.
 *
 * Each profile registers its own provider under `acp:<id>`. The custom tool
 * selects that provider and passes `agentOptions.model` /
 * `agentOptions.reasoningEffort`; the provider applies them to the child's ACP
 * session before the prompt starts.
 *
 * @module @miorin/dsh-acp-agents/provider
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SubagentProvider } from '@deepseek-ai/dsh-subagent'
import type { AcpAgentsConfig, ProfileConfig } from './config.js'
import { startAcpRun } from './acp.js'

/**
 * Build the provider for one profile.
 * @param ctx - Host context supplying the subprocess seam.
 * @param profile - launch and default model data.
 * @param config - plugin-wide output and timeout defaults.
 * @returns a one-shot ACP provider.
 */
export function createProvider(ctx: Context, profile: ProfileConfig, config: AcpAgentsConfig): SubagentProvider {
  return {
    name: `acp:${profile.id}`,
    capabilities: {
      agentOptions: true,
      agentPreset: false,
      outputSchema: false,
      depthLimit: false,
    },
    inheritsParentContext: false,
    start(request) {
      const model = request.agentOptions?.model ?? profile.model
      const effort = request.agentOptions?.reasoningEffort ?? profile.effort
      return startAcpRun(request, {
        command: profile.command,
        args: profile.args,
        env: profile.env,
        sessionOptions: profile.sessionOptions,
        permission: profile.permission,
        ...model === undefined ? {} : { model },
        ...effort === undefined ? {} : { effort },
        ...profile.modelConfigId === undefined ? {} : { modelConfigId: profile.modelConfigId },
        ...profile.effortConfigId === undefined ? {} : { effortConfigId: profile.effortConfigId },
        maxOutputChars: config.maxOutputChars,
        disposeEofGraceMs: config.disposeEofGraceMs,
        disposeGraceMs: config.disposeGraceMs,
        spawn: (spec) => ctx.subprocess.spawn(spec),
        onDiagnostic: (message) => { ctx.logger.warn(`acp-agents[${profile.id}]: ${message}`) },
      })
    },
  }
}
