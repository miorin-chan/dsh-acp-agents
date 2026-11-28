/**
 * Minimal ACP v1 client used by the `dsh-acp-agents` provider.
 *
 * The official `@deepseek-ai/dsh-subagent-acp` backend deliberately drives only
 * `initialize`, `session/new`, `session/prompt`, and `session/cancel`. This
 * client adds the two capabilities the generic profile tool needs:
 *
 * - read `configOptions` from `session/new` and apply a requested model and
 *   reasoning level through `session/set_config_option`;
 * - keep the permission policy explicit while collecting the final text,
 *   usage, and safe failure facts.
 *
 * It advertises no client filesystem or terminal capabilities: the child
 * self-serves in its own process, as with the official backend.
 *
 * @module @miorin/dsh-acp-agents/acp
 */

import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {
  ResolvedSubagentStartRequest,
  SubagentResult,
  SubagentRun,
  SubagentStopReason,
} from '@deepseek-ai/dsh-subagent'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { PermissionPolicy } from './config.js'

/** Where an ACP run failed; safe to expose in a diagnostic. */
export type AcpFailureStage = 'spawn' | 'initialize' | 'session' | 'configuration' | 'prompt' | 'process'

/** A provider-owned ACP failure with a curated message. */
export class AcpError extends Error {
  constructor(readonly stage: AcpFailureStage, message: string) {
    super(message)
    this.name = 'AcpError'
  }
}

/** One ACP error response; only the code is safe to expose. */
class AcpRpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
    this.name = 'AcpRpcError'
  }
}

/** A select option advertised by `session/new` or `config_option_update`. */
export interface AcpConfigOption {
  readonly id: string
  readonly name?: string
  readonly category?: string
  readonly type?: string
  readonly currentValue?: unknown
  readonly options?: readonly unknown[]
}

/** Everything the provider needs to drive one child agent. */
export interface AcpRunSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  /** ACP session config options applied by exact id after model and effort. */
  readonly sessionOptions: Readonly<Record<string, string>>
  readonly permission: PermissionPolicy
  readonly model?: string
  readonly effort?: string
  readonly modelConfigId?: string
  readonly effortConfigId?: string
  readonly maxOutputChars: number
  /** How long a cooperative child gets to exit on stdin EOF before escalation. */
  readonly disposeEofGraceMs: number
  /** Bound for the terminal escalation and the managed-range exit wait. */
  readonly disposeGraceMs: number
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  readonly onDiagnostic?: (message: string) => void
}

interface AcpUsage {
  readonly used?: number
  readonly size?: number
  readonly cost?: { readonly amount: number; readonly currency: string }
}

interface Pending {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

interface RequestOutcome {
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value: unknown): string | undefined {
  return isRecord(value) && value.type === 'text' && typeof value.text === 'string' ? value.text : undefined
}

function readOptions(value: unknown): AcpConfigOption[] | undefined {
  if (!Array.isArray(value)) return undefined
  const options: AcpConfigOption[] = []
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.id !== 'string') continue
    options.push({
      id: entry.id,
      ...typeof entry.name === 'string' ? { name: entry.name } : {},
      ...typeof entry.category === 'string' ? { category: entry.category } : {},
      ...typeof entry.type === 'string' ? { type: entry.type } : {},
      ...entry.currentValue === undefined ? {} : { currentValue: entry.currentValue },
      ...Array.isArray(entry.options) ? { options: entry.options } : {},
    })
  }
  return options
}

function optionValues(option: AcpConfigOption): string[] {
  const values: string[] = []
  for (const entry of option.options ?? []) {
    if (!isRecord(entry)) continue
    if (typeof entry.value === 'string') {
      values.push(entry.value)
      continue
    }
    if (Array.isArray(entry.options)) {
      for (const child of entry.options) {
        if (isRecord(child) && typeof child.value === 'string') values.push(child.value)
      }
    }
  }
  return values
}

function findOption(
  options: readonly AcpConfigOption[],
  explicitId: string | undefined,
  category: string,
  fallbackIds: readonly string[],
): AcpConfigOption | undefined {
  if (explicitId !== undefined) return options.find((option) => option.id === explicitId)
  return options.find((option) => option.category === category)
    ?? fallbackIds.map((id) => options.find((option) => option.id === id)).find((option) => option !== undefined)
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

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}\n[truncated ${String(value.length - max)} characters]`
}

/**
 * Await a startup request, but stop waiting when the run is cancelled. A child
 * that never answers `initialize` must not block the tool call until its own
 * timeout, so the abort signal races the handshake itself.
 */
async function awaitStartup(
  pending: Promise<unknown>,
  signal: AbortSignal,
  stage: AcpFailureStage,
  message: string,
): Promise<unknown> {
  void pending.catch(() => {
    // The race below reports the cancellation, or the request failure.
  })
  let release: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    release = () => { reject(new AcpError(stage, message)) }
    signal.addEventListener('abort', release, { once: true })
  })
  try {
    return await Promise.race([pending, aborted])
  } finally {
    if (release !== undefined) signal.removeEventListener('abort', release)
  }
}

/** Await a promise at most `ms`, reporting whether it settled in time. */
async function waitWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => { resolve(false) }, ms)
  })
  try {
    return await Promise.race([promise.then(() => true, () => true), deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function safeDiagnostic(value: string): string {
  return value.length <= 4096 ? value : `${value.slice(0, 4095)}…`
}

/** NDJSON JSON-RPC connection over the child's stdio. */
class AcpConnection {
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly lines: ReturnType<typeof createInterface>
  private closed = false

  constructor(
    private readonly stdin: Writable,
    stdout: Readable,
    private readonly onNotification: (method: string, params: unknown) => void,
    private readonly onRequest: (method: string, params: unknown) => Promise<RequestOutcome>,
  ) {
    this.lines = createInterface({ input: stdout, crlfDelay: Infinity })
    this.lines.on('line', (line) => { this.handleLine(line) })
    this.lines.on('close', () => { this.failAll(new AcpError('process', 'the agent closed its ACP stream')) })
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(new AcpError('process', 'the ACP connection is closed'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (error) {
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return
    try {
      this.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    } catch {
      // A dead stdin is already reflected by the process outcome.
    }
  }

  closeInput(): void {
    try {
      this.stdin.end()
    } catch {
      // Already closed.
    }
  }

  close(): void {
    this.closed = true
    this.lines.close()
    this.failAll(new AcpError('process', 'the ACP connection was closed'))
  }

  private respond(id: unknown, outcome: RequestOutcome): void {
    if (typeof id !== 'number' || this.closed) return
    const message = outcome.error === undefined
      ? { jsonrpc: '2.0', id, result: outcome.result ?? {} }
      : { jsonrpc: '2.0', id, error: outcome.error }
    try {
      this.stdin.write(`${JSON.stringify(message)}\n`)
    } catch {
      // The process is gone; its pending requests are already failing.
    }
  }

  private handleLine(line: string): void {
    if (this.closed || line.trim() === '') return
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      this.failAll(new AcpError('process', 'the agent wrote a non-JSON line to stdout'))
      return
    }
    if (!isRecord(message)) {
      this.failAll(new AcpError('process', 'the agent wrote a non-object ACP message'))
      return
    }

    if (typeof message.method === 'string') {
      if (message.id === undefined) {
        try {
          this.onNotification(message.method, message.params)
        } catch {
          // Notifications are advisory; a handler bug must not corrupt the stream.
        }
        return
      }
      void this.onRequest(message.method, message.params).then(
        (outcome) => { this.respond(message.id, outcome) },
        () => { this.respond(message.id, { error: { code: -32603, message: 'client request handler failed' } }) },
      )
      return
    }

    if (typeof message.id !== 'number') return
    const pending = this.pending.get(message.id)
    if (pending === undefined) return
    this.pending.delete(message.id)
    if (isRecord(message.error) && typeof message.error.code === 'number') {
      pending.reject(new AcpRpcError(message.error.code, typeof message.error.message === 'string' ? message.error.message : 'ACP error'))
      return
    }
    pending.resolve(message.result)
  }

  private failAll(error: Error): void {
    this.closed = true
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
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
  if (request.signal.aborted) throw new AcpError('spawn', 'the ACP run was cancelled before it started')

  const promptText = request.prompt.map((block) => {
    const text = textOf(block)
    if (text === undefined) throw new AcpError('prompt', 'only text prompt blocks are supported')
    return text
  }).join('\n\n')
  if (promptText.trim() === '') throw new AcpError('prompt', 'the prompt is empty')

  let child: SubprocessHandle
  try {
    child = spec.spawn({
      argv: [spec.command, ...spec.args],
      cwd: request.cwd,
      stdio: {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: { maxBytes: 16_384 },
      },
      graceMs: spec.disposeGraceMs,
      env: { ...spec.env },
    })
  } catch (error) {
    throw new AcpError('spawn', 'could not start the ACP agent; check its command and installation')
  }

  const stdin = child.stdin
  const stdout = child.stdout
  if (stdin === undefined || stdout === undefined) {
    child.terminate()
    throw new AcpError('spawn', 'the ACP agent did not expose its stdio pipes')
  }

  let sessionId: string | undefined
  let authMethodNames: readonly string[] = []
  let text = ''
  let usage: AcpUsage | undefined
  let toolCalls = 0
  let permissionsDenied = 0
  let permissionsAllowed = 0
  let cancelled = false
  let disposed = false
  let settled = false
  let promptSent = false
  let cancelSent = false
  let escalated = false
  let disposal: Promise<void> | undefined

  const connection = new AcpConnection(
    stdin,
    stdout,
    (method, params) => {
      if (method !== 'session/update' || !isRecord(params) || !isRecord(params.update)) return
      const update = params.update
      switch (update.sessionUpdate) {
        case 'agent_message_chunk': {
          const chunk = textOf(update.content)
          if (chunk !== undefined) text += chunk
          return
        }
        case 'usage_update': {
          const cost = isRecord(update.cost)
            && typeof update.cost.amount === 'number'
            && typeof update.cost.currency === 'string'
            ? { amount: update.cost.amount, currency: update.cost.currency }
            : undefined
          usage = {
            ...typeof update.used === 'number' ? { used: update.used } : {},
            ...typeof update.size === 'number' ? { size: update.size } : {},
            ...cost === undefined ? {} : { cost },
          }
          return
        }
        case 'tool_call': {
          toolCalls += 1
          return
        }
        default:
          return
      }
    },
    async (method, params) => {
      if (method !== 'session/request_permission') {
        return { error: { code: -32601, message: `unsupported client method: ${method}` } }
      }
      const options = isRecord(params) && Array.isArray(params.options) ? params.options : []
      if (spec.permission === 'allow') {
        const allow = options.find((option) => isRecord(option)
          && (option.kind === 'allow_once' || option.kind === 'allow_always')
          && typeof option.optionId === 'string')
        if (isRecord(allow) && typeof allow.optionId === 'string') {
          permissionsAllowed += 1
          return { result: { outcome: { outcome: 'selected', optionId: allow.optionId } } }
        }
      }
      permissionsDenied += 1
      return { result: { outcome: { outcome: 'cancelled' } } }
    },
  )

  /** The direct command's exit, observed without failing this run's teardown. */
  const processExit = child.done.then(() => undefined, () => undefined)

  /** Start the subprocess seam's terminal escalation for the managed range. */
  const escalate = (): void => {
    if (escalated) return
    escalated = true
    child.terminate()
  }

  /**
   * The teardown ladder, following the stdin-EOF-first shape the subprocess
   * seam documents: cancel the turn, close stdin so a cooperative agent can
   * flush its own state and exit, hold the EOF grace, then escalate. Waiting
   * for the managed range afterwards keeps a surviving descendant observable
   * instead of reporting a false quiesce.
   */
  const dispose = (): Promise<void> => (disposal ??= (async () => {
    if (disposed) return
    disposed = true
    request.signal.removeEventListener('abort', onAbort)
    if (sessionId !== undefined && promptSent && !settled && !cancelSent) {
      cancelSent = true
      connection.notify('session/cancel', { sessionId })
    }
    connection.closeInput()
    if (!await waitWithin(processExit, spec.disposeEofGraceMs)) escalate()
    try {
      await child.waitForExit(AbortSignal.timeout(spec.disposeGraceMs))
    } catch {
      // The managed range may already be gone or unobservable.
    }
    connection.close()
  })())

  const onAbort = (): void => {
    if (cancelled || disposed) return
    cancelled = true
    if (sessionId !== undefined && promptSent && !cancelSent) {
      cancelSent = true
      connection.notify('session/cancel', { sessionId })
    }
  }
  if (request.signal.aborted) onAbort()
  else request.signal.addEventListener('abort', onAbort, { once: true })

  // A child that closes before the prompt response would otherwise leave the
  // request pending forever. `close` and `done` can race; both are idempotent.
  void child.done.then(
    (outcome) => {
      connection.close()
      if (!disposed && !settled) {
        spec.onDiagnostic?.(`ACP agent exited before the prompt settled (code ${String(outcome.exitCode ?? 'none')})`)
      }
    },
    (error: unknown) => {
      connection.close()
      if (!disposed && !settled) {
        spec.onDiagnostic?.(`ACP agent process failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  )

  try {
    const initialized = await awaitStartup(
      connection.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'dsh-acp-agents', title: 'DSH ACP agents', version: '0.1.2' },
      }),
      request.signal,
      'initialize',
      'the ACP run was cancelled during initialize',
    )
    if (!isRecord(initialized) || initialized.protocolVersion !== 1) {
      throw new AcpError('initialize', 'the agent does not support ACP protocol version 1')
    }
    authMethodNames = Array.isArray(initialized.authMethods)
      ? initialized.authMethods
        .filter((method) => isRecord(method) && typeof method.name === 'string')
        .map((method) => (method as Record<string, string>).name)
      : []

    const session = await awaitStartup(
      connection.request('session/new', { cwd: request.cwd, mcpServers: [] }),
      request.signal,
      'session',
      'the ACP run was cancelled while opening its session',
    )
    if (!isRecord(session) || typeof session.sessionId !== 'string') {
      throw new AcpError('session', 'the agent did not return an ACP session id')
    }
    sessionId = session.sessionId
    if (cancelled) throw new AcpError('session', 'the ACP run was cancelled before its session opened')

    let options = readOptions(session.configOptions) ?? []
    if (spec.model !== undefined) {
      const option = findOption(options, spec.modelConfigId, 'model', ['model'])
      if (option === undefined) {
        throw new AcpError('configuration', spec.modelConfigId === undefined
          ? 'profile does not expose a model option; pin the model in its command or args'
          : `configured modelConfigId "${spec.modelConfigId}" is not advertised by this agent`)
      }
      options = await selectOption(connection, sessionId, options, option, spec.model, request.signal)
    }
    if (spec.effort !== undefined) {
      const option = findOption(options, spec.effortConfigId, 'thought_level', ['reasoning_effort', 'effort', 'thought_level'])
      if (option === undefined) {
        throw new AcpError('configuration', spec.effortConfigId === undefined
          ? 'profile does not expose a reasoning-level option'
          : `configured effortConfigId "${spec.effortConfigId}" is not advertised by this agent`)
      }
      options = await selectOption(connection, sessionId, options, option, spec.effort, request.signal)
    }
    for (const [id, value] of Object.entries(spec.sessionOptions)) {
      const option = options.find((entry) => entry.id === id)
      if (option === undefined) {
        const available = options.map((entry) => entry.id).join(', ')
        throw new AcpError('configuration', `this agent does not advertise a "${id}" session option; available: ${available}`)
      }
      options = await selectOption(connection, sessionId, options, option, value, request.signal)
    }
  } catch (error) {
    await dispose()
    request.signal.removeEventListener('abort', onAbort)
    if (cancelled) throw new AcpError('spawn', 'the ACP run was cancelled before it started')
    if (error instanceof AcpRpcError) {
      const hint = authMethodNames.length === 0
        ? ''
        : `; sign in with the agent first (${authMethodNames.join(', ')})`
      throw new AcpError('session', `the agent rejected session setup (ACP code ${String(error.code)})${hint}`)
    }
    if (error instanceof AcpError) throw error
    throw new AcpError('session', 'the ACP session could not be established')
  }

  const result = (async (): Promise<SubagentResult> => {
    if (cancelled || request.signal.aborted) return settle('aborted')
    promptSent = true
    const pending = connection.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: promptText }],
    })
    void pending.catch(() => {
      // The race below reports the failure, or an abort already ended the run.
    })
    let releaseAbort: (() => void) | undefined
    const aborted = new Promise<'aborted'>((resolve) => {
      releaseAbort = () => { resolve('aborted') }
      request.signal.addEventListener('abort', releaseAbort, { once: true })
    })
    let outcome: { kind: 'response', value: unknown } | { kind: 'failure', error: unknown } | { kind: 'aborted' }
    try {
      outcome = await Promise.race([
        pending.then(
          (value) => ({ kind: 'response' as const, value }),
          (error: unknown) => ({ kind: 'failure' as const, error }),
        ),
        aborted.then(() => ({ kind: 'aborted' as const })),
      ])
    } finally {
      if (releaseAbort !== undefined) request.signal.removeEventListener('abort', releaseAbort)
    }
    if (outcome.kind === 'aborted') return settle('aborted')
    if (outcome.kind === 'failure') {
      const error = outcome.error
      if (error instanceof AcpRpcError) {
        return settle('error', `ACP prompt failed (code ${String(error.code)})${permissionNote()}`)
      }
      if (error instanceof AcpError) {
        return settle('error', `${error.message}${permissionNote()}`)
      }
      return settle('error', `ACP prompt failed${permissionNote()}`)
    }
    return settle(stopReason(isRecord(outcome.value) ? outcome.value.stopReason : undefined))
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
    const output: ContentBlock[] = text === ''
      ? []
      : [{ type: 'text', text: truncate(text, spec.maxOutputChars) }]
    const diagnostic = reason === 'completed'
      ? undefined
      : safeDiagnostic(detail ?? `ACP run ended with ${reason}${permissionNote()}`)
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

async function selectOption(
  connection: AcpConnection,
  sessionId: string,
  options: readonly AcpConfigOption[],
  option: AcpConfigOption,
  value: string,
  signal: AbortSignal,
): Promise<AcpConfigOption[]> {
  if (option.type !== undefined && option.type !== 'select') {
    throw new AcpError('configuration', `the agent exposes "${option.id}" as ${option.type}, not a select option`)
  }
  const values = optionValues(option)
  if (values.length > 0 && !values.includes(value)) {
    const shown = values.slice(0, 20).join(', ')
    const suffix = values.length > 20 ? `, … (${String(values.length)} total)` : ''
    throw new AcpError('configuration', `"${value}" is not offered by "${option.id}"; available values: ${shown}${suffix}`)
  }
  const response = await awaitStartup(
    connection.request('session/set_config_option', {
      sessionId,
      configId: option.id,
      value,
    }),
    signal,
    'configuration',
    'the ACP run was cancelled while applying its configuration',
  )
  return readOptions(isRecord(response) ? response.configOptions : undefined) ?? [...options]
}
