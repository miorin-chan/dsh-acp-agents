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

const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000

interface AskAcpCall {
  readonly profile: ProfileConfig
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
): ToolDefinition {
  const profileIds = config.profiles.map((profile) => profile.id)
  const definition = {
    name: config.toolName,
    description: [
      'Delegate one self-contained task to an external ACP agent (Claude Code, Codex, OpenCode, Gemini, and others).',
      'The child has its own tools, model, and context; it does not see this conversation.',
      'By default the call returns as soon as the child starts, and its answer arrives later as a completion notice;',
      'pass `wait: true` to hold this call open and get the final answer inline.',
      'Choose `profile` for the vendor; `model` and `effort` override its defaults only when the agent exposes ACP model or thought-level options.',
      'The child runs once and cannot be continued.',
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
      const startupController = new AbortController()
      const stopActivation = (target: SubagentActivation): void => {
        void target.dispose().catch(() => {
          // Teardown failures are reported by the activation/provider diagnostics.
        })
      }

      let timeoutTimer: NodeJS.Timeout | undefined = setTimeout(() => {
        timeoutTimer = undefined
        cancelCause ??= 'timeout'
        if (activation !== undefined) {
          stopActivation(activation)
        } else {
          startupController.abort(new Error(`ACP ${call.profile.id} timed out after ${String(call.timeoutMs)} ms`))
        }
      }, call.timeoutMs)

      const clearTimer = (): void => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer)
          timeoutTimer = undefined
        }
      }

      const onCallerStartupAbort = (): void => {
        cancelCause ??= 'caller'
        startupController.abort(exec.signal.reason)
      }
      exec.signal.addEventListener('abort', onCallerStartupAbort, { once: true })

      const prompt: ContentBlock[] = [{ type: 'text', text: call.prompt }]
      if (overrides !== undefined && (call.model !== undefined || call.effort !== undefined)) {
        overrides.set(prompt, {
          ...call.model === undefined ? {} : { model: call.model },
          ...call.effort === undefined ? {} : { effort: call.effort },
        })
      }

      try {
        activation = await ctx.subagents.startActivation({
          provider: `acp:${call.profile.id}`,
          label: `ACP ${call.profile.label}`,
          prompt,
          parent,
          signal: startupController.signal,
          delivery: call.wait ? 'caller' : 'parent',
          ...call.cwd === undefined ? {} : { cwd: call.cwd },
        })
      } catch (error) {
        exec.signal.removeEventListener('abort', onCallerStartupAbort)
        clearTimer()
        if (cancelCause === 'timeout') {
          throw new Error(`ACP ${call.profile.id} did not start within ${String(call.timeoutMs)} ms`)
        }
        if (cancelCause === 'caller' || exec.signal.aborted) {
          throw abortError(`ACP ${call.profile.id} was cancelled before it started`)
        }
        throw new Error(`ACP ${call.profile.id} could not start: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        overrides?.delete(prompt)
      }

      exec.signal.removeEventListener('abort', onCallerStartupAbort)

      // Handle a timeout or caller abort that raced with publication after the
      // activation manager detached `startupController.signal`.
      if (cancelCause === 'timeout') {
        clearTimer()
        await activation.dispose().catch(() => {})
        throw new Error(`ACP ${call.profile.id} did not start within ${String(call.timeoutMs)} ms`)
      }
      if (cancelCause === 'caller' || exec.signal.aborted) {
        clearTimer()
        await activation.dispose().catch(() => {})
        throw abortError(`ACP ${call.profile.id} was cancelled before it started`)
      }

      if (!call.wait) {
        // The activation manager owns the published run from here, including
        // its completion notice and disposal; this call only keeps the timeout
        // timer until the run settles, and unbinds the caller's tool signal.
        void activation.result.then(clearTimer, clearTimer)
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
        stopActivation(published)
      }
      exec.signal.addEventListener('abort', onCallerRunAbort, { once: true })

      try {
        let result
        try {
          result = await published.result
        } catch (error) {
          if (cancelCause === 'timeout') {
            throw new Error(`ACP ${call.profile.id} did not complete (timed out).`)
          }
          if (cancelCause === 'caller' || exec.signal.aborted) {
            throw abortError(`ACP ${call.profile.id} was cancelled.`)
          }
          throw error
        }
        const text = outputText(result.output)
        if (result.stopReason !== 'completed') {
          const detail = result.diagnostic === undefined ? '' : ` ${result.diagnostic}`
          const partial = text === '' ? '' : `\n\n${text}`
          if (result.stopReason === 'aborted') {
            if (cancelCause === 'timeout') {
              throw new Error(`ACP ${call.profile.id} did not complete (timed out).${detail}${partial}`)
            }
            if (cancelCause === 'caller' || exec.signal.aborted) {
              throw abortError(`ACP ${call.profile.id} was cancelled.${detail}${partial}`)
            }
          }
          throw new Error(`ACP ${call.profile.id} did not complete (${result.stopReason}).${detail}${partial}`)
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
        clearTimer()
        exec.signal.removeEventListener('abort', onCallerRunAbort)
        await published.dispose().catch(() => {
          // The run already settled; disposal problems are reported by the
          // provider's own diagnostics and must not replace the answer.
        })
      }
    },
  } as unknown as ToolDefinition
  return definition
}
