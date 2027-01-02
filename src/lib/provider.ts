/**
 * `ctx.subagents` provider for one ACP profile.
 *
 * Each profile registers its own provider under `acp:<id>`. Because an
 * external ACP child does not implement DSH host-Agent LLM routes or
 * `maxTokens`, the provider advertises `agentOptions: false` so external
 * callers are never accepted-then-ignored. A private prompt-keyed WeakMap
 * passes the tool's deadline, activity observer, and any `model` or `effort` selection to the provider.
 *
 * @module @miorin/dsh-acp-agents/provider
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SubagentProvider, SubagentResult, SubagentRun } from '@deepseek-ai/dsh-subagent'
import {
  AcpError,
  createAcpDeadline,
  resolveEffectiveMcpServers,
  resolveTimeoutMs,
  safeDiagnostic,
  type AcpActivity,
  type AcpAgentsConfig,
  type AcpDeadline,
  type PermissionPolicy,
  type ProfileConfig,
} from './acp-client.js'
import { startAcpRun } from './acp.js'
import { readWorkspaceAdditionalDirectories } from './dsh/context.js'
import type { DelegationPermissions } from './delegation-permissions.js'
import type { AcpMcpServerConfig } from './session-protocol.js'

/** The tool's running deadline and any per-invocation model or effort selection. */
export interface AcpRunOverride {
  readonly delegation: { readonly title: string; readonly permission: PermissionPolicy }
  readonly deadline?: AcpDeadline
  readonly deadlineIncludesCleanup: boolean
  readonly onActivity?: (activity: AcpActivity) => void
  readonly onModeFallback?: (message: string) => void
  readonly model?: string
  readonly effort?: string
  readonly additionalDirectories?: readonly string[]
  readonly additionalDirectoriesRequired?: boolean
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

/** DSH delivers the provider's result to the parent even if its later disposal fails. */
async function resultAfterCleanup(run: SubagentRun): Promise<SubagentResult> {
  const result = await run.result
  try {
    await run.dispose()
    return result
  } catch (error) {
    const cleanup = error instanceof AcpError ? error.message : 'ACP agent process cleanup failed'
    const diagnostic = result.diagnostic === undefined ? cleanup : `${cleanup}\n${result.diagnostic}`
    return { ...result, stopReason: 'error', diagnostic: safeDiagnostic(diagnostic) }
  }
}

/**
 * Build the provider for one profile.
 * @param ctx - Host context supplying the subprocess seam.
 * @param profile - launch and default model data.
 * @param config - plugin-wide output and timeout defaults.
 * @param overrides - optional private override store shared with this bundle's tool.
 * @param resolvePermission - optional live permission policy resolver for runtime settings overrides.
 * @returns a one-shot ACP provider.
 */
export function createProvider(
  ctx: Pick<Context, 'get' | 'logger' | 'subprocess'>,
  profile: ProfileConfig,
  config: AcpAgentsConfig,
  overrides?: AcpRunOverrides,
  resolvePermission?: (profile: ProfileConfig) => PermissionPolicy,
  resolveProfile?: () => ProfileConfig | undefined,
  resolveGlobalMcpServers?: () => readonly AcpMcpServerConfig[],
  permissions?: DelegationPermissions,
  settingsReady?: Promise<void>,
): SubagentProvider {
  return {
    name: `acp:${profile.id}`,
    capabilities: {
      agentOptions: false,
      agentPreset: false,
      depthLimit: false,
    },
    inheritsParentContext: false,
    async start(request) {
      if (settingsReady !== undefined) await settingsReady
      const active = resolveProfile ? resolveProfile() : profile
      if (active === undefined) {
        throw new AcpError('configuration', `ACP profile "${profile.id}" is disabled or removed`)
      }
      const override = overrides?.take(request.prompt)
      const model = override?.model ?? active.model
      const effort = override?.effort ?? active.effort
      const mcpServers = resolveEffectiveMcpServers(
        resolveGlobalMcpServers ? resolveGlobalMcpServers() : config.mcpServers,
        active.mcpServers,
      )
      const additionalDirectories = override?.additionalDirectories !== undefined
        ? override.additionalDirectories
        : readWorkspaceAdditionalDirectories(ctx, request.cwd)
      const additionalDirectoriesRequired = override?.additionalDirectories !== undefined
        ? override.additionalDirectoriesRequired === true
        : false
      const effectiveTimeoutMs = resolveTimeoutMs(active.timeoutMs, config.timeoutMs)
      const deadline = override !== undefined
        ? override.deadline
        : effectiveTimeoutMs === undefined
          ? undefined
          : createAcpDeadline(active.id, effectiveTimeoutMs)
      const signal = deadline === undefined
        ? request.signal
        : AbortSignal.any([request.signal, deadline.signal])
      const starting = startAcpRun({ ...request, signal }, {
        onActivity: override?.onActivity,
        command: active.command,
        args: active.args,
        env: active.env,
        sessionOptions: active.sessionOptions,
        presetMode: active.presetMode,
        onModeFallback: override?.onModeFallback,
        mcpServers,
        additionalDirectories,
        additionalDirectoriesRequired,
        permission: override?.delegation.permission ?? resolvePermission?.(active) ?? active.permission,
        ...permissions && override ? {
          onPermission: (entry, signal) => permissions.ask(request.parent, {
            profile: active.id, title: override.delegation.title, cwd: request.cwd,
          }, entry, signal),
        } : {},
        ...model === undefined ? {} : { model },
        ...effort === undefined ? {} : { effort },
        ...active.modelConfigId === undefined ? {} : { modelConfigId: active.modelConfigId },
        ...active.effortConfigId === undefined ? {} : { effortConfigId: active.effortConfigId },
        maxOutputChars: config.maxOutputChars,
        disposeEofGraceMs: config.disposeEofGraceMs,
        disposeGraceMs: config.disposeGraceMs,
        ...active.teardownMode === undefined ? {} : { teardownMode: active.teardownMode },
        spawn: (spec) => ctx.subprocess.spawn(spec),
        onDiagnostic: (message) => { ctx.logger.warn(`acp-agents[${active.id}]: ${message}`) },
      })
      return starting.then(run => {
        // Inline callers also time the wait for cleanup. Background and direct calls time the prompt.
        if (deadline !== undefined && !override?.deadlineIncludesCleanup) {
          void run.result.then(deadline.clear, deadline.clear)
        }
        return { ...run, result: resultAfterCleanup(run) }
      }, (error: unknown) => {
        if (override === undefined) deadline?.clear()
        throw error
      })
    },
  }
}
