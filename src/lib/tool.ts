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

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { singleLineTitle, type PublishActivity } from './activity.js'
import type { AcpAgentsConfig, ProfileConfig } from './config.js'
import { resolveTimeoutMs } from './deadline.js'
import {
  canDelegate,
  delegationDepth,
  runAcpDelegation,
  type AcpDelegationResult,
} from './delegation.js'
import type { AcpRunOverrides } from './provider.js'

export { canDelegate, delegationDepth }

interface AskAcpCall {
  readonly profile: ProfileConfig
  readonly title: string
  readonly prompt: string
  readonly model?: string
  readonly effort?: string
  readonly cwd?: string
  readonly additionalDirectories?: readonly string[]
  readonly wait: boolean
  readonly timeoutMs?: number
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

function optionalStringArray(value: unknown, name: string): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`${name} must be an array of non-empty strings`)
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error(`${name}[${String(index)}] must be a non-empty string`)
    }
    return entry
  })
}

function parseCall(args: unknown, config: AcpAgentsConfig, profiles: readonly ProfileConfig[]): AskAcpCall {
  if (!isRecord(args)) throw new Error(`${config.toolName} arguments must be an object`)
  if (typeof args.profile !== 'string') throw new Error('profile is required')
  const profile = profiles.find((entry) => entry.id === args.profile)
  if (profile === undefined) {
    const available = profiles.map((entry) => entry.id).join(', ')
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
  const additionalDirectories = optionalStringArray(args.additionalDirectories, 'additionalDirectories')
  const requestedTimeout = args.timeoutMs
  if (requestedTimeout !== undefined && (typeof requestedTimeout !== 'number'
    || !Number.isSafeInteger(requestedTimeout)
    || requestedTimeout < 0)) {
    throw new Error('timeoutMs must be a non-negative safe integer')
  }
  const timeoutMs = resolveTimeoutMs(requestedTimeout as number | undefined, profile.timeoutMs, config.timeoutMs)
  return {
    profile,
    title: title ?? `ACP ${profile.label}`,
    prompt: args.prompt,
    ...model === undefined ? {} : { model },
    ...effort === undefined ? {} : { effort },
    ...cwd === undefined ? {} : { cwd },
    ...additionalDirectories === undefined ? {} : { additionalDirectories },
    wait: optionalBoolean(args.wait, 'wait') ?? false,
    ...timeoutMs === undefined ? {} : { timeoutMs },
  }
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
  getProfiles?: () => readonly ProfileConfig[],
): ToolDefinition {
  const resolveProfiles = getProfiles ?? (() => config.profiles)
  const profileIds = resolveProfiles().map((profile) => profile.id)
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
        additionalDirectories: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional additional workspace directory roots passed when the agent supports sessionCapabilities.additionalDirectories. Relative paths resolve against cwd; omit to inherit workspace directories automatically.',
        },
        wait: {
          type: 'boolean',
          description: 'Wait for the child to finish and return its answer here. Defaults to false: the call returns at once and the answer arrives as a completion notice.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 0,
          description: 'Optional cancellation budget in milliseconds for this run; omit or pass 0 for no time limit (overrides any profile/plugin timeout).',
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
    async execute(args: unknown, exec: ToolRunContext): Promise<AcpDelegationResult> {
      const call = parseCall(args, config, resolveProfiles())
      const parent = exec.agent
      if (parent === undefined) throw new Error(`${config.toolName} requires an agent context`)
      const depth = delegationDepth(parent)
      if (depth >= config.maxDepth) {
        throw new Error(
          `${config.toolName} is unavailable at delegation depth ${String(depth)}; maxDepth is ${String(config.maxDepth)}`,
        )
      }
      return runAcpDelegation(ctx, {
        parent,
        profile: call.profile,
        activityId: exec.callId,
        title: call.title,
        prompt: call.prompt,
        ...call.timeoutMs === undefined ? {} : { timeoutMs: call.timeoutMs },
        signal: exec.signal,
        wait: call.wait,
        ...call.model === undefined ? {} : { model: call.model },
        ...call.effort === undefined ? {} : { effort: call.effort },
        ...call.cwd === undefined ? {} : { cwd: call.cwd },
        ...call.additionalDirectories === undefined ? {} : { additionalDirectories: call.additionalDirectories },
      }, { overrides, publish })
    },
  } as unknown as ToolDefinition
  return definition
}
