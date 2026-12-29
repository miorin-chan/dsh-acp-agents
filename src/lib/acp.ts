/**
 * Minimal ACP v1 client used by the `dsh-acp-agents` provider.
 *
 * Delegates subprocess lifecycle, JSON-RPC transport, handshake, option
 * negotiation, prompt execution, cancellation, and EOF-first teardown to
 * {@link AcpSessionProcess}, focusing this module on one-shot subagent output
 * collection, activity reporting, permission policies, and safe failure
 * classification.
 *
 * @module @miorin/dsh-acp-agents/acp
 */

import { randomUUID } from 'node:crypto'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  ResolvedSubagentStartRequest,
  SubagentResult,
  SubagentRun,
  SubagentStopReason,
} from '@deepseek-ai/dsh-subagent'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import {
  AcpCleanupError,
  AcpError,
  BoundedText,
  contentBlockText,
  findOption,
  findPermissionOption,
  isRecord,
  readUsage,
  safeDiagnostic,
  textOf,
  type AcpConfigOption,
  type AcpConfigValue,
  type AcpFailureStage,
  type AcpUsage,
} from './acp-core.js'
import { AcpSessionProcess, modeFallbackMessage, type AcpPermissionRequest } from './acp-session.js'
import { singleLineTitle } from './activity.js'
import type { PermissionPolicy, PresetMode, TeardownMode } from './config.js'
import { AcpTimeoutError } from './deadline.js'
import type { AcpMcpServerConfig } from './session-protocol.js'

export { AcpError, safeDiagnostic }
export type { AcpConfigOption, AcpFailureStage }

const cleanupDiagnostics = new WeakMap<Error, string>()

/** Read the protocol client's safe rollback diagnostic through Host startup error wrappers. */
export function startupCleanupDiagnostic(error: unknown): string | undefined {
  const seen = new Set<Error>()
  while (error instanceof Error && !seen.has(error)) {
    const diagnostic = cleanupDiagnostics.get(error)
    if (diagnostic !== undefined) return diagnostic
    seen.add(error)
    error = error.cause
  }
  return undefined
}

/** Display metadata from this prompt's current ACP session. */
export interface AcpActivity {
  readonly model?: string
  readonly currentTool?: string
  readonly toolCalls: number
  readonly awaitingApproval?: true
}

/** Everything the provider needs to drive one child agent. */
export interface AcpRunSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  /** Additional options applied by exact id, with model and effort taking precedence. */
  readonly sessionOptions: Readonly<Record<string, AcpConfigValue>>
  readonly presetMode?: PresetMode
  readonly onModeFallback?: (message: string) => void
  /** Effective MCP servers passed on `session/new`. */
  readonly mcpServers?: readonly AcpMcpServerConfig[]
  /** Additional workspace directory roots passed on `session/new` when supported. */
  readonly additionalDirectories?: readonly string[]
  /** When true, fail startup if `additionalDirectories` are provided but unsupported by the agent. */
  readonly additionalDirectoriesRequired?: boolean
  readonly permission: PermissionPolicy
  /** Under `ask`, return an offered option id or cancel. The signal withdraws a pending review. */
  readonly onPermission?: (request: AcpPermissionRequest, signal: AbortSignal) => Promise<string | undefined>
  readonly model?: string
  readonly effort?: string
  readonly modelConfigId?: string
  readonly effortConfigId?: string
  readonly maxOutputChars: number
  /** Budget for a live turn's cancel reply and cooperative exit on stdin EOF. */
  readonly disposeEofGraceMs: number
  /** Bound for the terminal escalation and the managed-range exit wait. */
  readonly disposeGraceMs: number
  /** Child process teardown mode; defaults to `kill`. */
  readonly teardownMode?: TeardownMode
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  readonly onDiagnostic?: (message: string) => void
  /** Receives a full snapshot after negotiation and whenever the displayed activity changes. */
  readonly onActivity?: (activity: AcpActivity) => void
}

interface ToolActivity {
  title?: string
  finished: boolean
}

/** Keep the peer's display title on one line, including at the UTF-16 length limit. */
function activityTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return singleLineTitle(value).slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() || undefined
}

function stopReason(value: unknown): SubagentStopReason {
  switch (value) {
    case 'end_turn': return 'completed'
    case 'max_tokens': return 'max-tokens'
    case 'refusal': return 'refusal'
    case 'cancelled': return 'aborted'
    default: return 'error'
  }
}

/**
 * Start one child ACP agent and return its managed run.
 *
 * The handshake, session creation, and model/effort selection happen before
 * this promise resolves, so a configuration failure rejects startup instead of
 * surfacing later as an opaque prompt error. The prompt itself runs after
 * publication and settles {@link SubagentRun.result}.
 *
 * @param request - the service-resolved child request (absolute cwd, prompt, signal).
 * @param spec - profile launch data and the subprocess spawn function.
 * @returns a run whose `result` settles after the prompt turn.
 */
export async function startAcpRun(
  request: ResolvedSubagentStartRequest,
  spec: AcpRunSpec,
): Promise<SubagentRun> {
  if (request.signal.aborted) {
    if (request.signal.reason instanceof AcpTimeoutError) throw request.signal.reason
    throw new AcpError('spawn', 'the ACP run was cancelled before it started')
  }

  const promptText = request.prompt.map((block) => {
    const text = textOf(block)
    if (text === undefined) throw new AcpError('prompt', 'only text prompt blocks are supported')
    return text
  }).join('\n\n')
  if (promptText.trim() === '') throw new AcpError('prompt', 'the prompt is empty')

  let session: AcpSessionProcess | undefined
  let currentMessageId: string | undefined
  let toolCallSinceMessage = false
  const toolsById = new Map<string, ToolActivity>()
  const toolOrder: ToolActivity[] = []
  let sessionModel: string | undefined
  let model: string | undefined
  let lastActivity: AcpActivity | undefined
  let currentMessage = new BoundedText(spec.maxOutputChars)
  let lastNonEmptyMessage = currentMessage
  let usage: AcpUsage | undefined
  let toolCalls = 0
  let permissionsDenied = 0
  let cancelled = false
  let timeoutError: AcpTimeoutError | undefined
  let disposed = false
  let settled = false
  let disposal: Promise<void> | undefined
  const cancelController = new AbortController()
  const reviews = new Map<string, AbortController>()

  function withdrawReviews(): void {
    for (const controller of reviews.values()) controller.abort()
    reviews.clear()
  }

  async function reviewPermission(process: AcpSessionProcess, entry: AcpPermissionRequest): Promise<void> {
    const { requestId, options } = entry
    const controller = new AbortController()
    reviews.set(requestId, controller)
    let answer: string | undefined
    try {
      const review = spec.onPermission?.(entry, controller.signal)
      if (review) reportActivity()
      answer = await review
    } catch {
      // An unavailable reviewer cannot grant permission.
    }
    if (controller.signal.aborted || !process.isPromptPending) return
    reviews.delete(requestId)
    reportActivity()
    const selected = options.find(option => option.optionId === answer)
    if (process.resolvePermission(requestId, selected?.optionId)
      && (!selected || selected.kind === 'reject_once' || selected.kind === 'reject_always')) {
      permissionsDenied += 1
    }
  }

  function reportModel(): void {
    if (!spec.onActivity || session === undefined) return
    const option = findOption(session.rawConfigOptions, spec.modelConfigId, 'model', ['model'])
    // A negotiated option supersedes the legacy model reported by session/new.
    if (option !== undefined) sessionModel = undefined
    const value = option?.currentValue ?? sessionModel
    model = typeof value === 'string' && value.trim() !== '' ? value : undefined
    reportActivity()
  }

  function reportActivity(): void {
    if (!spec.onActivity) return
    const currentTool = toolOrder.at(-1)?.title
    const awaitingApproval = reviews.size > 0
    if (lastActivity?.toolCalls === toolCalls && lastActivity.model === model && lastActivity.currentTool === currentTool
      && Boolean(lastActivity.awaitingApproval) === awaitingApproval) {
      return
    }
    lastActivity = Object.freeze({
      toolCalls,
      ...awaitingApproval ? { awaitingApproval: true as const } : {},
      ...model === undefined ? {} : { model },
      ...currentTool === undefined ? {} : { currentTool },
    })
    try {
      void Promise.resolve(spec.onActivity(lastActivity)).catch(() => {})
    } catch {
      // An observer must not interrupt the prompt or its teardown.
    }
  }

  session = await AcpSessionProcess.start(
    {
      command: spec.command,
      args: spec.args,
      env: spec.env,
      cwd: request.cwd,
      disposeEofGraceMs: spec.disposeEofGraceMs,
      disposeGraceMs: spec.disposeGraceMs,
      ...spec.teardownMode === undefined ? {} : { teardownMode: spec.teardownMode },
      startupTimeoutMs: null,
      spawn: spec.spawn,
      ...spec.model === undefined ? {} : { model: spec.model },
      ...spec.effort === undefined ? {} : { effort: spec.effort },
      ...spec.modelConfigId === undefined ? {} : { modelConfigId: spec.modelConfigId },
      ...spec.effortConfigId === undefined ? {} : { effortConfigId: spec.effortConfigId },
      sessionOptions: spec.sessionOptions,
      presetMode: spec.presetMode,
      ...spec.mcpServers === undefined ? {} : { mcpServers: spec.mcpServers },
      ...spec.additionalDirectories === undefined ? {} : { additionalDirectories: spec.additionalDirectories },
      ...spec.additionalDirectoriesRequired === undefined ? {} : { additionalDirectoriesRequired: spec.additionalDirectoriesRequired },
      strictConfigReceipt: true,
      authHintOnSessionStageOnly: true,
      deferPermissionMicrotask: true,
      classifyStartupAbort: () =>
        request.signal.reason instanceof AcpTimeoutError
          ? request.signal.reason
          : new AcpError('spawn', 'the ACP run was cancelled before it started'),
      wrapStartupError: (primary, cleanupError) => {
        const detail = cleanupError instanceof AcpCleanupError
          ? cleanupError.message
          : 'could not verify ACP agent process exit'
        const cleanup = `ACP startup cleanup failed: ${detail}`
        spec.onDiagnostic?.(cleanup)
        const failure = primary instanceof AcpTimeoutError
          ? new AcpTimeoutError(primary, cleanup)
          : new AcpError(
              primary instanceof AcpError ? primary.stage : 'session',
              `${primary.message}\n${cleanup}`,
              { cause: primary },
            )
        cleanupDiagnostics.set(failure, cleanup)
        return failure
      },
      ...spec.onDiagnostic === undefined ? {} : { onDiagnostic: spec.onDiagnostic },
    },
    {
      onUpdate(update) {
        if (update.sessionUpdate === 'config_option_update') {
          if (!cancelled && session?.isPromptPending) reportModel()
          return
        }
        if (cancelled || !session?.isPromptPending) return
        switch (update.sessionUpdate) {
          case 'agent_message_chunk': {
            const chunk = contentBlockText(update.content)
            const messageId = typeof update.messageId === 'string' && update.messageId !== ''
              ? update.messageId
              : undefined
            // A new tool call separates anonymous messages. Later tool status
            // updates can interleave with chunks of the same answer.
            const startsMessage = messageId === undefined ? toolCallSinceMessage : messageId !== currentMessageId
            if (startsMessage) {
              if (!currentMessage.empty) lastNonEmptyMessage = currentMessage
              currentMessageId = messageId
              currentMessage = new BoundedText(spec.maxOutputChars)
            }
            toolCallSinceMessage = false
            if (chunk !== undefined) currentMessage.append(chunk)
            return
          }
          case 'usage_update': {
            usage = readUsage(update) ?? usage
            return
          }
          case 'tool_call':
          case 'tool_call_update': {
            const id = update.toolCallId
            const identified = typeof id === 'string' && id !== ''
            if (!identified && update.sessionUpdate === 'tool_call_update') return
            let tool = identified ? toolsById.get(id) : undefined
            if (tool === undefined) {
              toolCallSinceMessage = true
              toolCalls += 1
              // An anonymous start counts but cannot be matched to a later status.
              if (identified) {
                tool = { finished: false }
                toolsById.set(id, tool)
                if (spec.onActivity) toolOrder.push(tool)
              }
            }
            if (spec.onActivity && tool && !tool.finished) {
              if (update.status === 'completed' || update.status === 'failed') {
                tool.finished = true
                delete tool.title
                while (toolOrder.at(-1)?.finished) toolOrder.pop()
              } else {
                tool.title = activityTitle(update.title) ?? tool.title
              }
            }
            reportActivity()
            return
          }
          default:
            return
        }
      },
      onPermission(permRequest) {
        // ACP prompt-turn cancellation requires answering permission requests
        // with `cancelled` once cancellation starts, regardless of profile policy.
        if (cancelled || disposed || request.signal.aborted || session === undefined) {
          return false
        }
        if (spec.permission === 'ask') {
          if (!session.isPromptPending) return false
          const ids = new Set(permRequest.options.map(option => option.optionId))
          if (ids.size === 0 || ids.size !== permRequest.options.length) {
            permissionsDenied += 1
            return false
          }
          void reviewPermission(session, permRequest)
          return true
        }
        if (spec.permission === 'allow') {
          const allow = findPermissionOption(permRequest.options, 'allow_once', 'allow_always')
          if (allow !== undefined) {
            session.resolvePermission(permRequest.requestId, allow)
            return true
          }
          permissionsDenied += 1
          return false
        }
        permissionsDenied += 1
        const reject = findPermissionOption(permRequest.options, 'reject_once', 'reject_always')
        if (reject !== undefined) {
          session.resolvePermission(permRequest.requestId, reject)
          return true
        }
        return false
      },
      onPermissionCancelled(requestId) {
        reviews.get(requestId)?.abort()
        if (reviews.delete(requestId)) reportActivity()
      },
      onExit() {
        withdrawReviews()
      },
      onUnexpectedProcessExit(info) {
        if (disposed || settled) return
        if (info.error !== undefined) {
          spec.onDiagnostic?.(`ACP agent process failed: ${info.error instanceof Error ? info.error.message : String(info.error)}`)
        } else {
          spec.onDiagnostic?.(`ACP agent exited before the prompt settled (code ${String(info.exitCode ?? 'none')})`)
        }
      },
    },
    request.signal,
  )

  sessionModel = session.legacyModelId
  if (session.modeFallback) spec.onModeFallback?.(modeFallbackMessage(session.modeFallback))
  const activeSession = session

  /** Settle local cancellation once and notify the child if a prompt is live. */
  const requestCancel = (reason?: unknown): void => {
    if (cancelled) return
    cancelled = true
    if (reason instanceof AcpTimeoutError) timeoutError = reason
    if (!settled) activeSession.cancel()
    withdrawReviews()
    cancelController.abort()
  }

  const dispose = (): Promise<void> => (disposal ??= (async () => {
    disposed = true
    request.signal.removeEventListener('abort', onAbort)
    requestCancel()
    const forceKill = timeoutError !== undefined || request.signal.reason instanceof AcpTimeoutError
    await activeSession.dispose({ forceKill })
  })())

  const onAbort = (): void => {
    if (disposed) return
    requestCancel(request.signal.reason)
    if (timeoutError !== undefined) void dispose().catch(() => { /* teardown reports its own diagnostics */ })
  }
  if (request.signal.aborted) onAbort()
  else request.signal.addEventListener('abort', onAbort, { once: true })

  const result = (async (): Promise<SubagentResult> => {
    reportModel()
    if (cancelled || cancelController.signal.aborted) return settle('aborted')
    const pendingPrompt = activeSession.promptRaw(promptText)
    void pendingPrompt.catch(() => {})
    let releaseAbort: (() => void) | undefined
    const aborted = new Promise<'aborted'>((resolve) => {
      if (cancelled || cancelController.signal.aborted) {
        resolve('aborted')
        return
      }
      releaseAbort = () => { resolve('aborted') }
      cancelController.signal.addEventListener('abort', releaseAbort, { once: true })
    })
    let outcome: { kind: 'response', value: unknown } | { kind: 'failure', error: unknown } | { kind: 'aborted' }
    try {
      outcome = await Promise.race([
        pendingPrompt.then(
          (value) => ({ kind: 'response' as const, value }),
          (error: unknown) => ({ kind: 'failure' as const, error }),
        ),
        aborted.then(() => ({ kind: 'aborted' as const })),
      ])
    } finally {
      if (releaseAbort !== undefined) cancelController.signal.removeEventListener('abort', releaseAbort)
    }
    if (outcome.kind === 'aborted' || cancelled) return settle('aborted')
    if (outcome.kind === 'failure') {
      const error = outcome.error
      if (error instanceof AcpError) {
        return settle('error', `${error.message}${permissionNote()}`)
      }
      return settle('error', `ACP prompt failed${permissionNote()}`)
    }
    const rawReason = isRecord(outcome.value) ? outcome.value.stopReason : undefined
    if (rawReason === 'max_turn_requests') {
      return settle('error', `ACP run reached the agent's maximum turn requests limit (max_turn_requests)${permissionNote()}`)
    }
    return settle(stopReason(rawReason))
  })()

  function permissionNote(): string {
    const parts: string[] = []
    if (permissionsDenied > 0) parts.push(`${String(permissionsDenied)} permission request(s) denied`)
    if (toolCalls > 0) parts.push(`${String(toolCalls)} tool call(s) observed`)
    if (usage?.used !== undefined) parts.push(`${String(usage.used)} tokens used`)
    if (usage?.cost !== undefined) parts.push(`${String(usage.cost.amount)} ${usage.cost.currency} reported`)
    return parts.length === 0 ? '' : `; ${parts.join('; ')}`
  }

  function settle(reason: SubagentStopReason, detail?: string): SubagentResult {
    settled = true
    // A peer may finish the prompt before receiving all permission answers.
    activeSession.cancelPermissions()
    withdrawReviews()
    toolOrder.length = 0
    reportActivity()
    const finalMessage = currentMessage.empty ? lastNonEmptyMessage : currentMessage
    const output: ContentBlock[] = finalMessage.empty
      ? []
      : [{ type: 'text', text: finalMessage.format() }]
    const summary = reason === 'aborted' && timeoutError !== undefined ? timeoutError.message : `ACP run ended with ${reason}`
    // A denied permission request can end the child's turn without a final message; keep the
    // denial visible instead of returning a silent empty completion.
    const diagnostic = reason === 'completed'
      ? output.length === 0 && permissionsDenied > 0
        ? safeDiagnostic(`ACP run completed without a final message${permissionNote()}`)
        : undefined
      : safeDiagnostic(detail ?? `${summary}${permissionNote()}`)
    return {
      output,
      ...diagnostic === undefined ? {} : { diagnostic },
      stopReason: reason,
    }
  }

  return {
    id: randomUUID() as SessionId,
    result,
    dispose,
  }
}
