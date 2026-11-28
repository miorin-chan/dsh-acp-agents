/**
 * `ctx.subagents` provider for one ACP profile.
 *
 * Each profile registers its own provider under `acp:<id>`. Because an
 * external ACP child does not implement DSH host-Agent LLM routes or
 * `maxTokens`, the provider advertises `agentOptions: false` so external
 * callers are never accepted-then-ignored. Per-call ACP `model` and `effort`
 * overrides from the bundle's own tool ride a private prompt-keyed WeakMap.
 *
 * @module @miorin/dsh-acp-agents/provider
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SubagentProvider } from '@deepseek-ai/dsh-subagent'
import type { AcpAgentsConfig, ProfileConfig } from './config.js'
import { startAcpRun } from './acp.js'

/** Per-invocation ACP model and effort overrides passed from this bundle's tool. */
export interface AcpRunOverride {
  readonly model?: string
  readonly effort?: string
}

/** Private per-bundle handoff from `createTool` to `createProvider`, keyed by the fresh prompt array. */
export interface AcpRunOverrides {
  set(prompt: readonly ContentBlock[], override: AcpRunOverride): void
  take(prompt: readonly ContentBlock[]): AcpRunOverride | undefined
  delete(prompt: readonly ContentBlock[]): void
}

/** Create an isolated override store shared by one bundle instance's tool and providers. */
export function createRunOverrides(): AcpRunOverrides {
  const entries = new WeakMap<readonly ContentBlock[], AcpRunOverride>()
  return {
    set(prompt, override) {
      entries.set(prompt, override)
    },
    take(prompt) {
      const value = entries.get(prompt)
      if (value !== undefined) entries.delete(prompt)
      return value
    },
    delete(prompt) {
      entries.delete(prompt)
    },
  }
}

/**
 * Build the provider for one profile.
 * @param ctx - Host context supplying the subprocess seam.
 * @param profile - launch and default model data.
 * @param config - plugin-wide output and timeout defaults.
 * @param overrides - optional private override store shared with this bundle's tool.
 * @returns a one-shot ACP provider.
 */
export function createProvider(
  ctx: Context,
  profile: ProfileConfig,
  config: AcpAgentsConfig,
  overrides?: AcpRunOverrides,
): SubagentProvider {
  return {
    name: `acp:${profile.id}`,
    capabilities: {
      agentOptions: false,
      agentPreset: false,
      outputSchema: false,
      depthLimit: false,
    },
    inheritsParentContext: false,
    start(request) {
      const override = overrides?.take(request.prompt)
      const model = override?.model ?? profile.model
      const effort = override?.effort ?? profile.effort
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
