/**
 * The model-facing `ask_acp` tool.
 *
 * One tool covers every configured profile. The model chooses a profile and
 * optionally a model or reasoning level. By default the call publishes the
 * child and returns at once, so the answer arrives later as a completion
 * notice; `wait: true` instead keeps the tool call open and returns the
 * child's final text inline.
 *
 * @module @miorin/dsh-acp-agents/tool
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SubagentActivation, SubagentStopReason } from '@deepseek-ai/dsh-subagent'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AcpAgentsConfig, ProfileConfig } from './config.js'
import type { AcpRunOverrides } from './provider.js'
import { startupCleanupDiagnostic } from './acp.js'
import { singleLineTitle, startActivity, type PublishActivity, type TerminalState } from './activity.js'
import { createAcpDeadline } from './deadline.js'

const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000

/**
 * Constraints appended to every delegated prompt. A child that requests an
 * unsandboxed bypass and then receives a denial may otherwise stop without a
 * final message; the report keeps the reason visible in the parent session.
 */
const DELEGATION_CONSTRAINTS = [
  'Delegation constraints:',
  '- Run git and build commands inside the workspace without requesting an unsandboxed bypass (for example Antigravity `BypassSandbox`).',
  '- If a permission request is denied, continue with the remaining steps you can complete and finish with a written report naming what was denied and what remains.',
].join('\n')

interface AskAcpCall {
  readonly profile: ProfileConfig
  readonly title: string
  readonly prompt: string
  readonly model?: string
  readonly effort?: string
  readonly cwd?: string
  readonly wait: boolean
  readonly timeoutMs: number
}

interface AskAcpValue {
  readonly profile: string
  readonly state: 'started' | 'completed'
  readonly name: string
  readonly text?: string
  readonly stopReason?: SubagentStopReason
  readonly model?: string
  readonly effort?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function optionalText(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${name} must be a non-empty string`)
  return value
}

function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`${name} must be a boolean`)
  return value
}

function parseCall(args: unknown, config: AcpAgentsConfig): AskAcpCall {
  if (!isRecord(args)) throw new Error(`${config.toolName} arguments must be an object`)
  if (typeof args.profile !== 'string') throw new Error('profile is required')
  const profile = config.profiles.find((entry) => entry.id === args.profile)
  if (profile === undefined) {
    const available = config.profiles.map((entry) => entry.id).join(', ')
    throw new Error(`unknown profile "${args.profile}"; available profiles: ${available}`)
  }
  if (typeof args.prompt !== 'string' || args.prompt.trim() === '') throw new Error('prompt is required')
  const suppliedTitle = optionalText(args.title, 'title')
  const title = suppliedTitle === undefined ? undefined : singleLineTitle(suppliedTitle)
  if (title !== undefined && (title === '' || Array.from(title).length > 80)) {
    throw new Error('title must contain 1 to 80 characters')
  }
  const model = optionalText(args.model, 'model')
  const effort = optionalText(args.effort, 'effort')
  const cwd = optionalText(args.cwd, 'cwd')
  const requestedTimeout = args.timeoutMs
  if (requestedTimeout !== undefined && (typeof requestedTimeout !== 'number'
    || !Number.isSafeInteger(requestedTimeout)
    || requestedTimeout <= 0
    || requestedTimeout > MAX_TIMEOUT_MS)) {
    throw new Error(`timeoutMs must be a positive integer no greater than ${String(MAX_TIMEOUT_MS)}`)
  }
  return {
    profile,
    title: title ?? `ACP ${profile.label}`,
    prompt: args.prompt,
    ...model === undefined ? {} : { model },
    ...effort === undefined ? {} : { effort },
    ...cwd === undefined ? {} : { cwd },
    wait: optionalBoolean(args.wait, 'wait') ?? false,
    timeoutMs: (requestedTimeout as number | undefined) ?? profile.timeoutMs ?? config.timeoutMs,
  }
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
 * Build the configured ACP delegation tool definition.
 * @param ctx - Host context supplying the subagent service.
 * @param config - normalized plugin configuration.
 * @param overrides - optional private override store shared with this bundle's providers.
 * @returns the tool definition to register.
 */
export function createTool(
  ctx: Context,
  config: AcpAgentsConfig,
  overrides?: AcpRunOverrides,
  publish?: PublishActivity,
): ToolDefinition {
  const profileIds = config.profiles.map((profile) => profile.id)
  const definition = {
    name: config.toolName,
    description: [
      'Delegate one self-contained task to a configured external ACP agent.',
      'Give the task a short title in the user’s language so they can identify it in the subagent menu.',
      'The child has its own tools, model, and context; it does not see this conversation.',
      'By default the call returns as soon as the child starts, and its answer arrives later as a completion notice;',
      'pass `wait: true` to hold this call open and get the final answer inline.',
      'Choose `profile` for the vendor; `model` and `effort` override its defaults only when the agent exposes ACP model or thought-level options.',
      'The child runs once and cannot be continued.',
      'Every prompt carries delegation constraints: no unsandboxed bypass for workspace git or build commands, and a written report after a denied permission request.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['profile', 'prompt'],
      properties: {
        profile: {
          type: 'string',
          enum: profileIds,
          description: 'Configured ACP profile to run.',
        },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 80,
          description: 'Short task title in the user’s language for the subagent list, e.g. “Check Unicode framing”.',
        },
        prompt: {
          type: 'string',
          description: 'Standalone task for the external agent. It receives no parent conversation.',
        },
        model: {
          type: 'string',
          description: 'Model id offered by the selected agent; omit to use the profile default.',
        },
        effort: {
          type: 'string',
          description: 'Reasoning level offered by the selected agent (for example low, medium, high); omit to use the profile default.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory for the child. Relative paths resolve against the current session directory; omit to inherit it.',
        },
        wait: {
          type: 'boolean',
          description: 'Wait for the child to finish and return its answer here. Defaults to false: the call returns at once and the answer arrives as a completion notice.',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Cancellation budget for this run; the plugin default applies when omitted.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['profile', 'state', 'name'],
        properties: {
          profile: { type: 'string' },
          state: {
            type: 'string',
            enum: ['started', 'completed'],
            description: 'started means the answer arrives as a completion notice; completed carries the text.',
          },
          name: { type: 'string' },
          text: { type: 'string' },
          stopReason: {
            type: 'string',
            enum: ['completed', 'aborted', 'error', 'max-tokens', 'refusal'],
          },
          model: { type: 'string' },
          effort: { type: 'string' },
        },
      },
      render: (_args: unknown, value: unknown): ContentBlock[] => {
        if (!isRecord(value)) return [{ type: 'text', text: '(The ACP agent returned no text.)' }]
        if (value.state === 'started') {
          const profile = typeof value.profile === 'string' ? value.profile : 'agent'
          const name = typeof value.name === 'string' ? value.name : 'the child'
          return [{ type: 'text', text: `Started ACP ${profile} as ${name}. Its answer arrives as a completion notice.` }]
        }
        const text = typeof value.text === 'string' ? value.text : ''
        return [{ type: 'text', text: text === '' ? '(The ACP agent returned no text.)' : text }]
      },
    },
    // Every delegation allocates its own prompt, startup controller, timeout,
    // and subprocess with no shared parent mutation, matching DSH's parallel
    // tool-call contract.
    isConcurrencySafe: () => true,
    async execute(args: unknown, exec: ToolRunContext): Promise<AskAcpValue> {
      const call = parseCall(args, config)
      const parent = exec.agent
      if (parent === undefined) throw new Error(`${config.toolName} requires an agent context`)
      const depth = delegationDepth(parent)
      if (depth >= config.maxDepth) {
        throw new Error(
          `${config.toolName} is unavailable at delegation depth ${String(depth)}; maxDepth is ${String(config.maxDepth)}`,
        )
      }
      if (exec.signal.aborted) {
        throw abortError(`ACP ${call.profile.id} was cancelled before it started`)
      }

      const model = call.model ?? call.profile.model
      const effort = call.effort ?? call.profile.effort

      // `startActivation`'s signal only owns cancellation before publication;
      // after publication the manager unbinds it and callers cancel through
      // `activation.dispose()`. One timer enforces `timeoutMs` across both
      // phases so background runs keep their budget and never leak timers.
      let cancelCause: 'timeout' | 'caller' | undefined
      let activation: SubagentActivation | undefined
      const activity = startActivity({ id: exec.callId, title: call.title, profile: call.profile.id },
        row => publish?.(parent.session.id, row))
      const terminalState = (reason: SubagentStopReason): TerminalState => {
        if (reason !== 'aborted') return reason
        return cancelCause === 'timeout' ? 'timeout' : 'cancelled'
      }
      const rejectCancelledStartup = (cleanup?: string): never => {
        const detail = cleanup ? `\n${cleanup}` : ''
        if (cancelCause === 'timeout') {
          activity.finish('timeout')
          throw new Error(`ACP ${call.profile.id} did not start within ${String(call.timeoutMs)} ms${detail}`)
        }
        activity.finish('cancelled')
        throw abortError(`ACP ${call.profile.id} was cancelled before it started${detail}`)
      }
      const startupController = new AbortController()
      const stopActivation = (target: SubagentActivation): void => {
        void target.dispose().catch(() => {
          // Teardown failures are reported by the activation/provider diagnostics.
        })
      }

      const deadline = createAcpDeadline(call.profile.id, call.timeoutMs, reason => {
        if (cancelCause !== undefined) return
        cancelCause = 'timeout'
        if (activation !== undefined) stopActivation(activation)
        else startupController.abort(reason)
      })

      const onCallerStartupAbort = (): void => {
        cancelCause ??= 'caller'
        deadline.clear()
        startupController.abort(exec.signal.reason)
      }
      exec.signal.addEventListener('abort', onCallerStartupAbort, { once: true })

      const prompt: ContentBlock[] = [{ type: 'text', text: `${call.prompt}\n\n${DELEGATION_CONSTRAINTS}` }]
      overrides?.set(prompt, {
        deadline,
        deadlineIncludesCleanup: call.wait,
        onActivity: activity.running,
        ...call.model === undefined ? {} : { model: call.model },
        ...call.effort === undefined ? {} : { effort: call.effort },
      })

      try {
        activation = await ctx.subagents.startActivation({
          provider: `acp:${call.profile.id}`,
          label: call.title,
          prompt,
          parent,
          signal: startupController.signal,
          delivery: call.wait ? 'caller' : 'parent',
          ...call.cwd === undefined ? {} : { cwd: call.cwd },
        })
      } catch (error) {
        exec.signal.removeEventListener('abort', onCallerStartupAbort)
        deadline.clear()
        if (startupController.signal.aborted) rejectCancelledStartup(startupCleanupDiagnostic(error))
        activity.finish('error')
        throw new Error(`ACP ${call.profile.id} could not start: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        overrides?.delete(prompt)
      }

      exec.signal.removeEventListener('abort', onCallerStartupAbort)

      activity.published(activation.name)

      // Handle a timeout or caller abort that raced with publication after the
      // activation manager detached `startupController.signal`.
      if (startupController.signal.aborted) {
        deadline.clear()
        const cleanup = await activation.dispose().then(() => undefined, () => 'ACP activation cleanup failed.')
        rejectCancelledStartup(cleanup)
      }

      if (!call.wait) {
        // The manager sends the provider's result to the parent after cleanup.
        // Use that result for history as well.
        void activation.result.then(result => {
          deadline.clear()
          activity.finish(terminalState(result.stopReason))
        }, () => {
          deadline.clear()
          activity.finish('error')
        })
        return {
          profile: call.profile.id,
          state: 'started',
          name: activation.name,
          ...model === undefined ? {} : { model },
          ...effort === undefined ? {} : { effort },
        }
      }

      const published = activation
      const onCallerRunAbort = (): void => {
        cancelCause ??= 'caller'
        deadline.clear()
        stopActivation(published)
      }
      exec.signal.addEventListener('abort', onCallerRunAbort, { once: true })

      const checkWaitCancellation = (detail = '', output = ''): void => {
        if (cancelCause === 'timeout') {
          activity.finish('timeout')
          const limit = detail === '' ? ` after ${String(call.timeoutMs)} ms` : ''
          throw new Error(`ACP ${call.profile.id} did not complete (timed out)${limit}.${detail}${output}`)
        }
        if (cancelCause === 'caller' || exec.signal.aborted) {
          activity.finish('cancelled')
          throw abortError(`ACP ${call.profile.id} was cancelled.${detail}${output}`)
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
          if (cleanupDetail) throw new Error(`ACP ${call.profile.id} result failed.${cleanupDetail}`, { cause: error })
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
          throw new Error(`ACP ${call.profile.id} did not complete (${reason}).${detail}${output}`)
        }
        return {
          profile: call.profile.id,
          state: 'completed',
          name: published.name,
          text,
          stopReason: result.stopReason,
          ...model === undefined ? {} : { model },
          ...effort === undefined ? {} : { effort },
        }
      } finally {
        deadline.clear()
        exec.signal.removeEventListener('abort', onCallerRunAbort)
      }
    },
  } as unknown as ToolDefinition
  return definition
}
