/**
 * DSH-typed adapter over `@miorin/acp-client`'s single-run ACP v1 runner.
 *
 * Preserves `lib/acp.js` for the provider, CLI validation, and tests while
 * delegating transport, session lifecycle, option negotiation, and EOF-first
 * teardown to the shared bundled `lib/acp-client.js` instance.
 *
 * @module @miorin/dsh-acp-agents/acp
 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ResolvedSubagentStartRequest, SubagentResult, SubagentRun } from '@deepseek-ai/dsh-subagent'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import {
  AcpError,
  DSH_ACP_CLIENT_INFO,
  safeDiagnostic,
  startAcpRun as startCoreAcpRun,
  startupCleanupDiagnostic,
  textOf,
  type AcpActivity,
  type AcpClientInfo,
  type AcpConfigOption,
  type AcpFailureStage,
  type AcpRunSpec as CoreAcpRunSpec,
} from './acp-client.js'

export { AcpError, safeDiagnostic, startupCleanupDiagnostic }
export type { AcpActivity, AcpConfigOption, AcpFailureStage }

/** Everything the DSH provider needs to drive one child ACP agent. */
export interface AcpRunSpec extends Omit<CoreAcpRunSpec, 'clientInfo' | 'spawn'> {
  readonly clientInfo?: AcpClientInfo
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
}

/**
 * Start one child ACP agent for a single prompt turn and return a DSH `SubagentRun`.
 * Defaults `clientInfo` to {@link DSH_ACP_CLIENT_INFO} when omitted.
 */
export async function startAcpRun(
  request: ResolvedSubagentStartRequest,
  spec: AcpRunSpec,
): Promise<SubagentRun> {
  const textPrompt = request.prompt.map(block => {
    const text = textOf(block)
    if (text === undefined) throw new AcpError('prompt', 'only text prompt blocks are supported')
    return { type: 'text' as const, text }
  })
  const run = await startCoreAcpRun(
    { cwd: request.cwd, prompt: textPrompt, signal: request.signal },
    {
      ...spec,
      clientInfo: spec.clientInfo ?? DSH_ACP_CLIENT_INFO,
      onNotificationError: spec.onNotificationError ?? ((error, method) => {
        spec.onDiagnostic?.(`ACP notification handler "${method}" failed: ${error instanceof Error ? error.message : String(error)}`)
      }),
      spawn: (childSpec) => {
        const handle = spec.spawn(childSpec)
        return {
          ...handle.stdin === undefined ? {} : { stdin: handle.stdin },
          ...handle.stdout === undefined ? {} : { stdout: handle.stdout },
          done: handle.done,
          terminate: () => handle.terminate(),
          waitForExit: (signal) => handle.waitForExit(signal),
        }
      },
    },
  )
  return {
    id: run.id as SessionId,
    result: run.result.then(({ output, stopReason, diagnostic }) => ({
      output: [...output],
      stopReason,
      ...diagnostic === undefined ? {} : { diagnostic },
    })) as Promise<SubagentResult>,
    dispose: () => run.dispose(),
  }
}
