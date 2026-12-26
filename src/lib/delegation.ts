/**
 * Shared ACP delegation lifecycle used by both `ask_acp` and per-profile slash commands.
 *
 * Owns depth inspection, the delegation constraints suffix, deadline management,
 * activity publishing, `ctx.subagents.startActivation`, cancellation/timeout races,
 * background completion tracking, and inline wait/cleanup semantics.
 *
 * @module @miorin/dsh-acp-agents/delegation
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SubagentActivation, SubagentStopReason } from '@deepseek-ai/dsh-subagent'
import { startupCleanupDiagnostic } from './acp.js'
import { startActivity, type PublishActivity, type TerminalState } from './activity.js'
import type { ProfileConfig } from './config.js'
import { createAcpDeadline, resolveTimeoutMs } from './deadline.js'
import type { AcpRunOverrides } from './provider.js'

/**
 * Constraints appended to every delegated prompt. A child that requests an
 * unsandboxed bypass and then receives a denial may otherwise stop without a
 * final message; the report keeps the reason visible in the parent session.
 */
export const DELEGATION_CONSTRAINTS = [
  'Delegation constraints:',
  '- Run git and build commands inside the workspace without requesting an unsandboxed bypass (for example Antigravity `BypassSandbox`).',
  '- If a permission request is denied, continue with the remaining steps you can complete and finish with a written report naming what was denied and what remains.',
].join('\n')

export interface AcpDelegationRequest {
  readonly parent: Agent
  readonly profile: ProfileConfig
  readonly activityId: string
  readonly title: string
  readonly prompt: string
  readonly timeoutMs?: number
  readonly signal: AbortSignal
  readonly wait: boolean
  readonly model?: string
  readonly effort?: string
  readonly cwd?: string
  readonly additionalDirectories?: readonly string[]
}

export interface AcpDelegationDeps {
  readonly overrides?: AcpRunOverrides
  readonly publish?: PublishActivity
}

export interface StartedAcpDelegation {
  readonly profile: string
  readonly state: 'started'
  readonly name: string
  readonly model?: string
  readonly effort?: string
}

export interface CompletedAcpDelegation {
  readonly profile: string
  readonly state: 'completed'
  readonly name: string
  readonly text: string
  readonly stopReason: SubagentStopReason
  readonly model?: string
  readonly effort?: string
}

export type AcpDelegationResult = StartedAcpDelegation | CompletedAcpDelegation

/** Keep the tool diagnostic and let command adapters localize the failure without parsing it. */
export class DelegationStartError extends Error {
  constructor(
    message: string,
    readonly reason: 'cancelled' | 'timeout' | 'failed',
    cause: unknown,
    readonly cleanup?: string,
  ) {
    super(cleanup ? `${message}\n${cleanup}` : message, { cause })
    if (reason === 'cancelled') this.name = 'AbortError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Read the caller's delegation depth.
 *
 * Mirrors the published contract of `delegationDepthOf` in
 * `@deepseek-ai/dsh-subagent` 0.2.2-rc.5 (`lib/types/depth.js`): the persisted
 * session header is authoritative and monotone, and the runtime option may
 * only deepen it. The fields are read structurally so this bundle keeps no
 * runtime dependency on `@deepseek-ai/*`; an unreadable value falls back to
 * depth zero, which keeps the tool visible rather than silently hiding it.
 *
 * @param agent - the calling agent, or `undefined` outside an agent run.
 * @returns its non-negative delegation depth.
 */
export function delegationDepth(agent: Agent | undefined): number {
  if (agent === undefined) return 0
  try {
    const header = (agent as unknown as { session?: { header?: unknown } }).session?.header
    const options = (agent as unknown as { options?: { subagentDepth?: unknown } }).options
    const persisted = isRecord(header) && Number.isSafeInteger(header.delegationDepth)
      ? header.delegationDepth as number
      : 0
    const runtime = Number.isSafeInteger(options?.subagentDepth) ? options?.subagentDepth as number : 0
    return Math.max(Math.max(persisted, 0), Math.max(runtime, 0))
  } catch {
    return 0
  }
}

/**
 * Whether this caller may start another delegation.
 * @param agent - the calling agent.
 * @param maxDepth - configured recursion cap; `0` forbids every delegation.
 */
export function canDelegate(agent: Agent | undefined, maxDepth: number): boolean {
  return delegationDepth(agent) < maxDepth
}

function abortError(message: string): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function outputText(output: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of output) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('')
}

/**
 * Start one ACP subagent activation and drive its deadline, activity updates,
 * cancellation handling, and optional inline wait.
 */
export function runAcpDelegation(
  ctx: Context,
  request: AcpDelegationRequest & { readonly wait: false },
  deps?: AcpDelegationDeps,
): Promise<StartedAcpDelegation>
export function runAcpDelegation(
  ctx: Context,
  request: AcpDelegationRequest & { readonly wait: true },
  deps?: AcpDelegationDeps,
): Promise<CompletedAcpDelegation>
export function runAcpDelegation(
  ctx: Context,
  request: AcpDelegationRequest,
  deps?: AcpDelegationDeps,
): Promise<AcpDelegationResult>
export async function runAcpDelegation(
  ctx: Context,
  request: AcpDelegationRequest,
  deps?: AcpDelegationDeps,
): Promise<AcpDelegationResult> {
  if (request.signal.aborted) {
    throw new DelegationStartError(`ACP ${request.profile.id} was cancelled before it started`,
      'cancelled', request.signal.reason)
  }

  const model = request.model ?? request.profile.model
  const effort = request.effort ?? request.profile.effort
  const timeoutMs = resolveTimeoutMs(request.timeoutMs)

  // `startActivation`'s signal only owns cancellation before publication;
  // after publication the manager unbinds it and callers cancel through
  // `activation.dispose()`. When an explicit `timeoutMs` is set, one timer
  // enforces it across both phases so background runs keep their budget and
  // never leak timers.
  let cancelCause: 'timeout' | 'caller' | undefined
  let activation: SubagentActivation | undefined
  const activity = startActivity(
    { id: request.activityId, title: request.title, profile: request.profile.id, prompt: request.prompt },
    row => deps?.publish?.(request.parent.session.id, row),
  )
  const terminalState = (reason: SubagentStopReason): TerminalState => {
    if (reason !== 'aborted') return reason
    return cancelCause === 'timeout' ? 'timeout' : 'cancelled'
  }
  const startupController = new AbortController()
  const rejectCancelledStartup = (cleanup?: string): never => {
    if (cancelCause === 'timeout') {
      activity.finish('timeout')
      throw new DelegationStartError(`ACP ${request.profile.id} did not start within ${String(timeoutMs)} ms`,
        'timeout', startupController.signal.reason, cleanup)
    }
    activity.finish('cancelled')
    throw new DelegationStartError(`ACP ${request.profile.id} was cancelled before it started`,
      'cancelled', startupController.signal.reason, cleanup)
  }
  const stopActivation = (target: SubagentActivation): void => {
    void target.dispose().catch(() => {
      // Teardown failures are reported by the activation/provider diagnostics.
    })
  }

  const deadline = timeoutMs === undefined
    ? undefined
    : createAcpDeadline(request.profile.id, timeoutMs, reason => {
      if (cancelCause !== undefined) return
      cancelCause = 'timeout'
      if (activation !== undefined) stopActivation(activation)
      else startupController.abort(reason)
    })

  const onCallerStartupAbort = (): void => {
    cancelCause ??= 'caller'
    deadline?.clear()
    startupController.abort(request.signal.reason)
  }
  request.signal.addEventListener('abort', onCallerStartupAbort, { once: true })

  const prompt: ContentBlock[] = [{ type: 'text', text: `${request.prompt}\n\n${DELEGATION_CONSTRAINTS}` }]
  deps?.overrides?.set(prompt, {
    ...deadline === undefined ? {} : { deadline },
    deadlineIncludesCleanup: request.wait,
    onActivity: activity.running,
    ...request.model === undefined ? {} : { model: request.model },
    ...request.effort === undefined ? {} : { effort: request.effort },
    ...request.additionalDirectories === undefined ? {} : {
      additionalDirectories: request.additionalDirectories,
      additionalDirectoriesRequired: request.additionalDirectories.length > 0,
    },
  })

  try {
    activation = await ctx.subagents.startActivation({
      provider: `acp:${request.profile.id}`,
      label: request.title,
      prompt,
      parent: request.parent,
      signal: startupController.signal,
      delivery: request.wait ? 'caller' : 'parent',
      ...request.cwd === undefined ? {} : { cwd: request.cwd },
    })
  } catch (error) {
    request.signal.removeEventListener('abort', onCallerStartupAbort)
    deadline?.clear()
    if (startupController.signal.aborted) rejectCancelledStartup(startupCleanupDiagnostic(error))
    activity.finish('error')
    const detail = error instanceof Error ? error.message : String(error)
    throw new DelegationStartError(`ACP ${request.profile.id} could not start: ${detail}`, 'failed', error)
  } finally {
    deps?.overrides?.delete(prompt)
  }

  request.signal.removeEventListener('abort', onCallerStartupAbort)

  activity.published(activation.name)

  // Handle a timeout or caller abort that raced with publication after the
  // activation manager detached `startupController.signal`.
  if (startupController.signal.aborted) {
    deadline?.clear()
    const cleanup = await activation.dispose().then(() => undefined, () => 'ACP activation cleanup failed.')
    rejectCancelledStartup(cleanup)
  }

  if (!request.wait) {
    // The manager sends the provider's result to the parent after cleanup.
    // Use that result for history as well.
    void activation.result.then(result => {
      deadline?.clear()
      activity.finish(terminalState(result.stopReason))
    }, () => {
      deadline?.clear()
      activity.finish('error')
    })
    return {
      profile: request.profile.id,
      state: 'started',
      name: activation.name,
      ...model === undefined ? {} : { model },
      ...effort === undefined ? {} : { effort },
    }
  }

  const published = activation
  const onCallerRunAbort = (): void => {
    cancelCause ??= 'caller'
    deadline?.clear()
    stopActivation(published)
  }
  request.signal.addEventListener('abort', onCallerRunAbort, { once: true })

  const checkWaitCancellation = (detail = '', output = ''): void => {
    if (cancelCause === 'timeout') {
      activity.finish('timeout')
      const limit = detail === '' ? ` after ${String(timeoutMs)} ms` : ''
      throw new Error(`ACP ${request.profile.id} did not complete (timed out)${limit}.${detail}${output}`)
    }
    if (cancelCause === 'caller' || request.signal.aborted) {
      activity.finish('cancelled')
      throw abortError(`ACP ${request.profile.id} was cancelled.${detail}${output}`)
    }
  }

  try {
    let result
    let cleanupDetail = ''
    try {
      result = await published.result.finally(() => published.dispose().catch(() => {
        cleanupDetail = ' ACP activation cleanup failed.'
      }))
    } catch (error) {
      checkWaitCancellation(cleanupDetail)
      activity.finish('error')
      if (cleanupDetail) throw new Error(`ACP ${request.profile.id} result failed.${cleanupDetail}`, { cause: error })
      throw error
    }
    const text = outputText(result.output)
    const detail = cleanupDetail + (result.diagnostic === undefined ? '' : ` ${result.diagnostic}`)
    const output = text === '' ? '' : `\n\n${text}`
    if (result.stopReason === 'completed' || result.stopReason === 'aborted') {
      checkWaitCancellation(detail, output)
    }
    activity.finish(cleanupDetail ? 'error' : terminalState(result.stopReason))
    if (result.stopReason !== 'completed' || cleanupDetail) {
      const reason = cleanupDetail ? 'error' : result.stopReason
      throw new Error(`ACP ${request.profile.id} did not complete (${reason}).${detail}${output}`)
    }
    return {
      profile: request.profile.id,
      state: 'completed',
      name: published.name,
      text,
      stopReason: result.stopReason,
      ...model === undefined ? {} : { model },
      ...effort === undefined ? {} : { effort },
    }
  } finally {
    deadline?.clear()
    request.signal.removeEventListener('abort', onCallerRunAbort)
  }
}
