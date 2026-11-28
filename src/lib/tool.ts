/**
 * The model-facing `ask_acp` tool.
 *
 * One tool covers every configured profile. The model chooses a profile and
 * optionally a model or reasoning level; this body resolves the profile,
 * starts the matching subagent activation, waits for its final answer, and
 * turns a non-completed run into an ordinary tool error with the child's
 * partial text.
 *
 * @module @miorin/dsh-acp-agents/tool
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/brand'
import type { SubagentActivation, SubagentStopReason } from '@deepseek-ai/dsh-subagent'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AcpAgentsConfig, ProfileConfig } from './config.js'

const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000

interface AskAcpCall {
  readonly profile: ProfileConfig
  readonly prompt: string
  readonly model?: string
  readonly effort?: string
  readonly cwd?: string
  readonly timeoutMs: number
}

interface AskAcpValue {
  readonly profile: string
  readonly text: string
  readonly stopReason: SubagentStopReason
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

function parseCall(args: unknown, config: AcpAgentsConfig): AskAcpCall {
  if (!isRecord(args)) throw new Error('ask_acp arguments must be an object')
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
    timeoutMs: (requestedTimeout as number | undefined) ?? profile.timeoutMs ?? config.timeoutMs,
  }
}

/**
 * Ordinary session agents only. Delegated agents carry the durable
 * `origin: 'subagent'` header. Fail open so a Harness change never silently
 * hides the tool; the root-only setting is a policy, not a security boundary.
 */
export function isRootAgent(agent: Agent | undefined): boolean {
  if (agent === undefined) return true
  try {
    const session = (agent as unknown as { session?: { header?: unknown } }).session
    const header = session?.header
    if (header === null || typeof header !== 'object') return true
    return ('origin' in header ? header.origin : undefined) !== 'subagent'
  } catch {
    return true
  }
}

function outputText(output: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of output) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('')
}

/**
 * Build the `ask_acp` tool definition.
 * @param ctx - Host context supplying the subagent service.
 * @param config - normalized plugin configuration.
 * @returns the tool definition to register.
 */
export function createTool(ctx: Context, config: AcpAgentsConfig): ToolDefinition {
  const profileIds = config.profiles.map((profile) => profile.id)
  const definition = {
    name: config.toolName,
    description: [
      'Delegate one self-contained task to an external ACP agent (Claude Code, Codex, OpenCode, Gemini, and others).',
      'The child has its own tools, model, and context; it does not see this conversation.',
      'Choose `profile` for the vendor; `model` and `effort` override its defaults only when the agent exposes ACP model or thought-level options.',
      'Returns the child\'s final answer. The child runs once and cannot be continued.',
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
        required: ['profile', 'text', 'stopReason'],
        properties: {
          profile: { type: 'string' },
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
        const text = isRecord(value) && typeof value.text === 'string' ? value.text : ''
        return [{ type: 'text', text: text === '' ? '(The ACP agent returned no text.)' : text }]
      },
    },
    async execute(args: unknown, exec: ToolRunContext): Promise<AskAcpValue> {
      const call = parseCall(args, config)
      const parent = exec.agent
      if (parent === undefined) throw new Error('ask_acp requires an agent context')
      if (config.rootOnly && !isRootAgent(parent)) {
        throw new Error('ask_acp is available only in a root session')
      }

      let timedOut = false
      const timeoutSignal = AbortSignal.timeout(call.timeoutMs)
      timeoutSignal.addEventListener('abort', () => { timedOut = true }, { once: true })
      const signal = AbortSignal.any([exec.signal, timeoutSignal])

      let activation: SubagentActivation
      try {
        activation = await ctx.subagents.startActivation({
          provider: `acp:${call.profile.id}`,
          label: `ACP ${call.profile.id}`,
          prompt: [{ type: 'text', text: call.prompt }],
          parent,
          signal,
          delivery: 'caller',
          ...call.cwd === undefined ? {} : { cwd: call.cwd },
          ...call.model === undefined && call.effort === undefined ? {} : {
            agentOptions: {
              ...call.model === undefined ? {} : { model: call.model },
              ...call.effort === undefined ? {} : { reasoningEffort: call.effort as ReasoningEffortId },
            },
          },
        })
      } catch (error) {
        if (timedOut) throw new Error(`ACP ${call.profile.id} did not start within ${String(call.timeoutMs)} ms`)
        if (exec.signal.aborted) throw new Error(`ACP ${call.profile.id} was cancelled before it started`)
        throw new Error(`ACP ${call.profile.id} could not start: ${error instanceof Error ? error.message : String(error)}`)
      }

      try {
        const result = await activation.result
        const text = outputText(result.output)
        if (result.stopReason !== 'completed') {
          const reason = timedOut && result.stopReason === 'aborted' ? 'timed out' : result.stopReason
          const detail = result.diagnostic === undefined ? '' : ` ${result.diagnostic}`
          const partial = text === '' ? '' : `\n\n${text}`
          throw new Error(`ACP ${call.profile.id} did not complete (${reason}).${detail}${partial}`)
        }
        const model = call.model ?? call.profile.model
        const effort = call.effort ?? call.profile.effort
        return {
          profile: call.profile.id,
          text,
          stopReason: result.stopReason,
          ...model === undefined ? {} : { model },
          ...effort === undefined ? {} : { effort },
        }
      } finally {
        await activation.dispose().catch(() => {
          // The run already settled; disposal problems are reported by the
          // provider's own diagnostics and must not replace the answer.
        })
      }
    },
  } as unknown as ToolDefinition
  return definition
}
