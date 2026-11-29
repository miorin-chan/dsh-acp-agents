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
import { readFileSync } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import { singleLineTitle } from './activity.js'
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
import { AcpTimeoutError } from './deadline.js'

/** Where an ACP run failed; safe to expose in a diagnostic. */
export type AcpFailureStage = 'spawn' | 'initialize' | 'session' | 'configuration' | 'prompt' | 'process'

/** A provider-owned ACP failure with a curated message. */
export class AcpError extends Error {
  constructor(readonly stage: AcpFailureStage, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AcpError'
  }
}

class AcpCleanupError extends AcpError {
  constructor(message: string) { super('process', message) }
}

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

/** Display metadata from this prompt's current ACP session. */
export interface AcpActivity {
  readonly model?: string
  readonly currentTool?: string
  readonly toolCalls: number
}

/** Everything the provider needs to drive one child agent. */
export interface AcpRunSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  /** Additional options applied by exact id, with model and effort taking precedence. */
  readonly sessionOptions: Readonly<Record<string, string>>
  readonly permission: PermissionPolicy
  readonly model?: string
  readonly effort?: string
  readonly modelConfigId?: string
  readonly effortConfigId?: string
  readonly maxOutputChars: number
  /** Budget for a live turn's cancel reply and cooperative exit on stdin EOF. */
  readonly disposeEofGraceMs: number
  /** Bound for the terminal escalation and the managed-range exit wait. */
  readonly disposeGraceMs: number
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  readonly onDiagnostic?: (message: string) => void
  /** Receives a full snapshot after negotiation and whenever the displayed activity changes. */
  readonly onActivity?: (activity: AcpActivity) => void
}

interface ToolActivity {
  title?: string
  finished: boolean
}

interface AcpUsage {
  readonly used?: number
  readonly size?: number
  readonly cost?: { readonly amount: number; readonly currency: string }
}

interface Pending {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

interface RequestOutcome {
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

const ACP_AUTH_REQUIRED_CODE = -32000
const MAX_TIMER_DELAY_MS = 2_147_483_647
const MAX_CANCEL_REPLY_MS = 1_000
const MIN_SIGKILL_REAP_MS = 100
const MAX_SIGKILL_REAP_MS = 2_000
const MAX_DIAGNOSTIC_BYTES = 4_096
const DIAGNOSTIC_TRUNCATION_SUFFIX = '\n[diagnostic truncated]'
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

function packageVersion(): string {
  try {
    const raw = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as unknown
    return isRecord(raw) && typeof raw.version === 'string' && raw.version !== '' ? raw.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const CLIENT_VERSION = packageVersion()

type JsonRpcId = string | number

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

function errorCodeOf(value: unknown): string | undefined {
  if (isRecord(value) && typeof value.code === 'string') return value.code
  if (value instanceof Error && isRecord(value.cause) && typeof value.cause.code === 'string') {
    return value.cause.code
  }
  return undefined
}

function classifySpawnError(error: unknown, command: string): AcpError | undefined {
  const code = errorCodeOf(error)
  if (code === 'ENOENT' || code === 'SUBPROCESS_SPAWN_NOT_FOUND' || code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND') {
    return new AcpError('spawn', `could not start ACP agent "${command}": command or working directory not found (ENOENT)`)
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new AcpError('spawn', `could not start ACP agent "${command}": permission denied (${code})`)
  }
  if (code === 'ENOTDIR') {
    return new AcpError('spawn', `could not start ACP agent "${command}": working directory is not a directory (ENOTDIR)`)
  }
  if (code === 'SUBPROCESS_SPAWN_FAILED') {
    return new AcpError('spawn', `could not start ACP agent "${command}"; check its command and installation`)
  }
  return undefined
}

function findPermissionOption(
  options: readonly unknown[],
  preferredKind: string,
  fallbackKind: string,
): string | undefined {
  for (const kind of [preferredKind, fallbackKind]) {
    const match = options.find((option) => isRecord(option)
      && option.kind === kind
      && typeof option.optionId === 'string')
    if (isRecord(match) && typeof match.optionId === 'string') return match.optionId
  }
  return undefined
}

function withTimeoutSignal<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const delay = Math.min(Math.max(1, ms), MAX_TIMER_DELAY_MS)
  const timer = setTimeout(() => { controller.abort(new Error('timeout')) }, delay)
  return run(controller.signal).finally(() => { clearTimeout(timer) })
}

function escalationWaitMs(disposeGraceMs: number): number {
  const reapGraceMs = Math.min(MAX_SIGKILL_REAP_MS, Math.max(MIN_SIGKILL_REAP_MS, disposeGraceMs))
  return Math.min(MAX_TIMER_DELAY_MS, disposeGraceMs + reapGraceMs)
}

function textOf(value: unknown): string | undefined {
  return isRecord(value) && value.type === 'text' && typeof value.text === 'string' ? value.text : undefined
}

/** Keep the peer's display title on one line, including at the UTF-16 length limit. */
function activityTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return singleLineTitle(value).slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() || undefined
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

class BoundedText {
  private text = ''
  private codePoints = 0
  private endsWithHighSurrogate = false

  constructor(private readonly maxChars: number) {}

  get empty(): boolean { return this.codePoints === 0 }

  append(chunk: string): void {
    if (chunk === '') return
    // A peer may split a surrogate pair across two JSON strings. The high surrogate already
    // counted as one code point, whether it was kept in the prefix or dropped after the limit.
    const completesPair = this.endsWithHighSurrogate && /^[\uDC00-\uDFFF]/u.test(chunk)
    let prefixEnd = completesPair && this.codePoints <= this.maxChars ? 1 : 0
    for (const point of completesPair ? chunk.slice(1) : chunk) {
      this.codePoints++
      if (this.codePoints <= this.maxChars) prefixEnd += point.length
    }
    this.text += chunk.slice(0, prefixEnd)
    this.endsWithHighSurrogate = /[\uD800-\uDBFF]$/u.test(chunk)
  }

  format(): string {
    // A truncated or interrupted stream can also end with an unpaired surrogate from the peer.
    const text = this.text.replace(/\p{Cs}/gu, '\uFFFD')
    const dropped = this.codePoints - this.maxChars
    if (dropped <= 0) return text
    return `${text}\n[truncated ${String(dropped)} characters]`
  }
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
  if (signal.aborted) throw new AcpError(stage, message)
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

/**
 * Limit provider-authored diagnostics to 4096 UTF-8 bytes without splitting a
 * multibyte UTF-8 sequence, matching `@deepseek-ai/dsh-subagent`'s contract.
 */
export function safeDiagnostic(value: string): string {
  const bytes = utf8Encoder.encode(value)
  if (bytes.byteLength <= MAX_DIAGNOSTIC_BYTES) return value
  const suffixBytes = utf8Encoder.encode(DIAGNOSTIC_TRUNCATION_SUFFIX).byteLength
  let prefixBytes = MAX_DIAGNOSTIC_BYTES - suffixBytes
  while (prefixBytes > 0 && ((bytes[prefixBytes] as number) & 0b1100_0000) === 0b1000_0000) {
    prefixBytes -= 1
  }
  return utf8Decoder.decode(bytes.subarray(0, prefixBytes)) + DIAGNOSTIC_TRUNCATION_SUFFIX
}

/** NDJSON JSON-RPC connection over the child's stdio. */
class AcpConnection {
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private partialLine = ''
  private closed = false

  constructor(
    private readonly stdin: Writable,
    private readonly stdout: Readable,
    private readonly onNotification: (method: string, params: unknown) => void,
    private readonly onRequest: (method: string, params: unknown) => RequestOutcome,
  ) {
    // Always observe async stdin/stdout errors (for example EPIPE on a dead or
    // failed child) so they fail pending RPCs instead of crashing the host process.
    this.stdin.on('error', this.onStdinError)
    stdout.on('error', this.onStdoutError)
    stdout.once('end', this.onStdoutEnd)
    stdout.once('close', this.onStdoutClose)
    // The stream decoder carries incomplete UTF-8 sequences across byte chunks.
    stdout.setEncoding('utf8').on('data', this.onStdoutData)
  }

  private readonly onStdoutData = (chunk: string): void => {
    if (this.closed) return
    // ACP delimits messages with LF. U+2028 and U+2029 can occur inside JSON strings.
    let start = 0
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      const line = this.partialLine + chunk.slice(start, end)
      this.partialLine = ''
      this.handleLine(line)
      if (this.closed) return
      start = end + 1
    }
    this.partialLine += chunk.slice(start)
  }

  private readonly onStdoutEnd = (): void => {
    // Preserve the final unterminated line on orderly EOF.
    this.handleLine(this.partialLine)
    this.onStdoutClose()
  }

  private readonly onStdoutClose = (): void => {
    this.close(new AcpError('process', 'the agent closed its ACP stream'))
  }

  private readonly onStdinError = (error: unknown): void => {
    const code = errorCodeOf(error)
    const detail = code === undefined ? '' : ` (${code})`
    this.failAll(new AcpError('process', `could not write to the ACP agent stdin${detail}`))
  }

  private readonly onStdoutError = (error: unknown): void => {
    const code = errorCodeOf(error)
    const detail = code === undefined ? '' : ` (${code})`
    this.failAll(new AcpError('process', `could not read from the ACP agent stdout${detail}`))
  }

  // A response (including an RPC error) removes its request before the next line is handled.
  hasPendingRequest(method: string): boolean {
    for (const request of this.pending.values()) {
      if (request.method === method) return true
    }
    return false
  }

  // Apply response state before reading the next line, even when a notification
  // shares the same stdout chunk and will run before an awaiting caller resumes.
  request(method: string, params: unknown, onResult?: (result: unknown) => void): Promise<unknown> {
    if (this.closed || !this.stdin.writable) return Promise.reject(new AcpError('process', 'the ACP connection is closed'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        method,
        resolve(result) {
          try {
            onResult?.(result)
            resolve(result)
          } catch (error) {
            reject(error)
          }
        },
        reject,
      })
      try {
        this.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (error) {
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  notify(method: string, params: unknown): void {
    if (this.closed || !this.stdin.writable) return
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

  close(error?: Error): void {
    this.failAll(error ?? new AcpError('process', 'the ACP connection was closed'))
    this.partialLine = ''
    this.stdout.off('data', this.onStdoutData)
    this.stdout.off('end', this.onStdoutEnd)
    this.stdout.off('close', this.onStdoutClose)
    this.stdout.pause()
  }

  private respond(id: JsonRpcId, outcome: RequestOutcome): void {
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
      if (!isJsonRpcId(message.id)) return
      const { id, method, params } = message
      // Select the outcome when writing the queued reply: cancellation may
      // have started since the permission request arrived.
      queueMicrotask(() => {
        if (this.closed || !this.stdin.writable) return
        try {
          this.respond(id, this.onRequest(method, params))
        } catch {
          this.respond(id, { error: { code: -32603, message: 'client request handler failed' } })
        }
      })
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
    throw classifySpawnError(error, spec.command)
      ?? new AcpError('spawn', `could not start ACP agent "${spec.command}"; check its command and installation`)
  }

  const stdin = child.stdin
  const stdout = child.stdout
  if (stdin === undefined || stdout === undefined) {
    child.terminate()
    throw new AcpError('spawn', 'the ACP agent did not expose its stdio pipes')
  }

  let sessionId: string | undefined
  let options: AcpConfigOption[] = []
  let authMethodNames: readonly string[] = []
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
  let promptSent = false
  let promptResponse: Promise<unknown>
  let cancelSent = false
  let escalated = false
  let childFailure: unknown
  let disposal: Promise<void> | undefined
  const cancelController = new AbortController()

  const connection = new AcpConnection(
    stdin,
    stdout,
    (method, params) => {
      if (method !== 'session/update' || !isRecord(params) || !isRecord(params.update)) return
      if (sessionId === undefined || params.sessionId !== sessionId) return
      const update = params.update
      if (update.sessionUpdate === 'config_option_update') {
        options = readOptions(update.configOptions) ?? options
        if (!cancelled && connection.hasPendingRequest('session/prompt')) reportModel()
        return
      }
      if (cancelled || !connection.hasPendingRequest('session/prompt')) return
      switch (update.sessionUpdate) {
        case 'agent_message_chunk': {
          const chunk = textOf(update.content)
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
    (method, params) => {
      if (method !== 'session/request_permission') {
        return { error: { code: -32601, message: `unsupported client method: ${method}` } }
      }
      // ACP prompt-turn cancellation requires answering permission requests
      // with `cancelled` once cancellation starts, regardless of profile policy.
      if (cancelled || disposed || request.signal.aborted) {
        return { result: { outcome: { outcome: 'cancelled' } } }
      }
      const options = isRecord(params) && Array.isArray(params.options) ? params.options : []
      if (spec.permission === 'allow') {
        const allow = findPermissionOption(options, 'allow_once', 'allow_always')
        if (allow !== undefined) {
          return { result: { outcome: { outcome: 'selected', optionId: allow } } }
        }
        permissionsDenied += 1
        return { result: { outcome: { outcome: 'cancelled' } } }
      }
      permissionsDenied += 1
      const reject = findPermissionOption(options, 'reject_once', 'reject_always')
      if (reject !== undefined) {
        return { result: { outcome: { outcome: 'selected', optionId: reject } } }
      }
      return { result: { outcome: { outcome: 'cancelled' } } }
    },
  )

  /**
   * The direct command's settlement. Capturing `childFailure` in this single
   * handler guarantees `childFailure` is always populated before `processExit`
   * unblocks `dispose()` during startup rollback.
   */
  const processExit = child.done.then(
    (outcome) => {
      connection.close()
      if (!disposed && !settled) {
        spec.onDiagnostic?.(`ACP agent exited before the prompt settled (code ${String(outcome.exitCode ?? 'none')})`)
      }
    },
    (error: unknown) => {
      childFailure = error
      const classified = classifySpawnError(error, spec.command)
        ?? new AcpError('process', 'the ACP agent process failed')
      connection.close(classified)
      if (!disposed && !settled) {
        spec.onDiagnostic?.(`ACP agent process failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  )

  /** Start the subprocess seam's terminal escalation for the managed range. */
  const escalate = (): void => {
    if (escalated) return
    escalated = true
    child.terminate()
  }

  /** Settle local cancellation once and notify the child if a prompt is live. */
  const requestCancel = (reason?: unknown): void => {
    if (cancelled) return
    cancelled = true
    if (reason instanceof AcpTimeoutError) timeoutError = reason
    if (sessionId !== undefined && promptSent && !settled) {
      cancelSent = true
      connection.notify('session/cancel', { sessionId })
    }
    cancelController.abort()
  }

  /**
   * The teardown ladder, following the stdin-EOF-first shape the subprocess
   * seam documents: cancel any live turn, allow its final permission replies,
   * close stdin so a cooperative agent can flush and exit, verify the whole
   * managed process range is quiet within the grace, escalate if anything remains,
   * and wait through `disposeGraceMs` plus a SIGKILL reaping window. Failing
   * to observe quiescence rejects `dispose()` instead of claiming false quiet.
   */
  const dispose = (): Promise<void> => (disposal ??= (async () => {
    disposed = true
    request.signal.removeEventListener('abort', onAbort)
    const eofDeadline = Date.now() + spec.disposeEofGraceMs
    requestCancel()
    try {
      if (cancelSent) {
        // Flush replies already queued, even at the minimum 1 ms budget. A
        // reentrant abort during the prompt write also sees promptResponse assigned here.
        await Promise.resolve()
        const replyDeadline = eofDeadline - Math.ceil(spec.disposeEofGraceMs / 2)
        const replyGraceMs = Math.min(MAX_CANCEL_REPLY_MS, replyDeadline - Date.now())
        if (replyGraceMs > 0) await waitWithin(promptResponse, replyGraceMs)
      }
      connection.closeInput()
      const directExited = await waitWithin(processExit, Math.max(0, eofDeadline - Date.now()))
      let rangeQuiet = false
      if (directExited) {
        const remaining = Math.max(1, eofDeadline - Date.now())
        try {
          rangeQuiet = await withTimeoutSignal(remaining, (signal) => child.waitForExit(signal))
        } catch {
          rangeQuiet = false
        }
      }
      if (rangeQuiet) return

      escalate()
      let finalQuiet = false
      try {
        finalQuiet = await withTimeoutSignal(
          escalationWaitMs(spec.disposeGraceMs),
          (signal) => child.waitForExit(signal),
        )
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        spec.onDiagnostic?.(`ACP agent process range could not be observed during teardown: ${detail}`)
        throw new AcpCleanupError('could not verify ACP agent process range exited during teardown')
      }
      if (!finalQuiet) {
        spec.onDiagnostic?.('ACP agent process range did not exit within the teardown grace period')
        throw new AcpCleanupError('the ACP agent process range did not exit within the teardown grace period')
      }
    } finally {
      connection.close()
    }
  })())

  const onAbort = (): void => {
    if (disposed) return
    requestCancel(request.signal.reason)
    if (timeoutError !== undefined) void dispose().catch(() => { /* teardown reports its own diagnostics */ })
  }
  if (request.signal.aborted) onAbort()
  else request.signal.addEventListener('abort', onAbort, { once: true })

  let startupStage: AcpFailureStage = 'initialize'
  try {
    const initialized = await awaitStartup(
      connection.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'dsh-acp-agents', title: 'DSH ACP agents', version: CLIENT_VERSION },
      }),
      cancelController.signal,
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

    startupStage = 'session'
    if (cancelled || cancelController.signal.aborted) {
      throw new AcpError('session', 'the ACP run was cancelled while opening its session')
    }
    await awaitStartup(
      connection.request('session/new', { cwd: request.cwd, mcpServers: [] }, (session) => {
        if (!isRecord(session) || typeof session.sessionId !== 'string') {
          throw new AcpError('session', 'the agent did not return an ACP session id')
        }
        sessionId = session.sessionId
        options = readOptions(session.configOptions) ?? []
        if (isRecord(session.models) && typeof session.models.currentModelId === 'string') {
          sessionModel = session.models.currentModelId
        }
      }),
      cancelController.signal,
      'session',
      'the ACP run was cancelled while opening its session',
    )
    if (cancelled || cancelController.signal.aborted) {
      throw new AcpError('session', 'the ACP run was cancelled before its session opened')
    }

    startupStage = 'configuration'
    const selections: { id: string, value: string }[] = []
    const modelOption = findOption(options, spec.modelConfigId, 'model', ['model'])
    const effortOption = () => findOption(options, spec.effortConfigId, 'thought_level', ['reasoning_effort', 'effort', 'thought_level'])
    // Only promote an ordinary model setting when a dedicated effort depends on it.
    // The other ordinary settings keep their profile order. Dedicated fields still own their ids.
    const sessionOptions = new Map(Object.entries(spec.sessionOptions))
    const modelValue = spec.model ?? (spec.effort !== undefined && modelOption && modelOption.id !== effortOption()?.id
      ? sessionOptions.get(modelOption.id) : undefined)
    if (modelValue !== undefined) {
      if (modelOption === undefined) {
        throw new AcpError('configuration', spec.modelConfigId === undefined
          ? 'profile does not expose a model option; pin the model in its command or args'
          : `configured modelConfigId "${spec.modelConfigId}" is not advertised by this agent`)
      }
      selections.push({ id: modelOption.id, value: modelValue })
      await selectOption(modelOption, modelValue)
    }
    if (spec.effort !== undefined) {
      const option = effortOption()
      if (option === undefined) {
        throw new AcpError('configuration', spec.effortConfigId === undefined
          ? 'profile does not expose a reasoning-level option'
          : `configured effortConfigId "${spec.effortConfigId}" is not advertised by this agent`)
      }
      selections.push({ id: option.id, value: spec.effort })
      await selectOption(option, spec.effort)
    }
    for (const [id, value] of sessionOptions) {
      if (selections.some(selection => selection.id === id)) continue
      const option = options.find((entry) => entry.id === id)
      if (option === undefined) {
        const available = options.map((entry) => entry.id).join(', ')
        throw new AcpError(
          'configuration',
          available === ''
            ? `this agent does not advertise any session options (requested "${id}")`
            : `this agent does not advertise a "${id}" session option; available: ${available}`,
        )
      }
      selections.push({ id, value })
      await selectOption(option, value)
    }
    for (const { id, value } of selections) {
      const actual = options.find(option => option.id === id)
      if (actual?.currentValue === value) continue
      const reported = actual === undefined ? 'not advertised' : typeof actual.currentValue === 'string'
        ? `"${actual.currentValue}"` : 'no select value reported'
      throw new AcpError('configuration', `session option "${id}" requested "${value}", final state: ${reported}`)
    }
  } catch (error) {
    const wasCancelled = cancelled || request.signal.aborted
    let cleanup: string | undefined
    try {
      await dispose()
    } catch (cleanupError) {
      const detail = cleanupError instanceof AcpCleanupError ? cleanupError.message : 'could not verify ACP agent process exit'
      cleanup = `ACP startup cleanup failed: ${detail}`
      spec.onDiagnostic?.(cleanup)
    }
    const primary = classifyStartupFailure(error, wasCancelled)
    if (cleanup === undefined) throw primary
    const failure = primary instanceof AcpTimeoutError
      ? new AcpTimeoutError(primary, cleanup)
      : new AcpError(primary.stage, `${primary.message}\n${cleanup}`, { cause: primary })
    cleanupDiagnostics.set(failure, cleanup)
    throw failure
  }

  function classifyStartupFailure(error: unknown, wasCancelled: boolean): AcpError | AcpTimeoutError {
    if (timeoutError !== undefined) return timeoutError
    if (wasCancelled) return new AcpError('spawn', 'the ACP run was cancelled before it started')
    if (childFailure !== undefined) {
      const spawnError = classifySpawnError(childFailure, spec.command)
      if (spawnError !== undefined) return spawnError
    }
    if (error instanceof AcpRpcError) {
      const hint = error.code === ACP_AUTH_REQUIRED_CODE
        && startupStage === 'session'
        && authMethodNames.length > 0
        ? `; sign in with the agent first (${authMethodNames.join(', ')})`
        : ''
      const label = startupStage === 'initialize'
        ? 'initialization'
        : startupStage === 'configuration'
          ? 'session configuration'
          : 'session setup'
      return new AcpError(startupStage, `the agent rejected ${label} (ACP code ${String(error.code)})${hint}`)
    }
    if (error instanceof AcpError) return error
    return new AcpError(startupStage, 'the ACP session could not be established')
  }

  const result = (async (): Promise<SubagentResult> => {
    reportModel()
    if (cancelled || cancelController.signal.aborted) return settle('aborted')
    promptSent = true
    promptResponse = connection.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: promptText }],
    })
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
        promptResponse.then(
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
      if (error instanceof AcpRpcError) {
        const hint = error.code === ACP_AUTH_REQUIRED_CODE && authMethodNames.length > 0
          ? `; sign in with the agent first (${authMethodNames.join(', ')})`
          : ''
        return settle('error', `ACP prompt failed (code ${String(error.code)})${hint}${permissionNote()}`)
      }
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

  function reportModel(): void {
    if (!spec.onActivity) return
    const option = findOption(options, spec.modelConfigId, 'model', ['model'])
    // A negotiated option supersedes the legacy model reported by session/new.
    if (option !== undefined) sessionModel = undefined
    const value = option?.currentValue ?? sessionModel
    model = typeof value === 'string' && value.trim() !== '' ? value : undefined
    reportActivity()
  }

  function reportActivity(): void {
    if (!spec.onActivity) return
    const currentTool = toolOrder.at(-1)?.title
    if (lastActivity?.toolCalls === toolCalls && lastActivity.model === model && lastActivity.currentTool === currentTool) {
      return
    }
    lastActivity = Object.freeze({
      toolCalls,
      ...model === undefined ? {} : { model },
      ...currentTool === undefined ? {} : { currentTool },
    })
    try {
      void Promise.resolve(spec.onActivity(lastActivity)).catch(() => {})
    } catch {
      // An observer must not interrupt the prompt or its teardown.
    }
  }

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

  async function selectOption(option: AcpConfigOption, value: string): Promise<void> {
    if (option.type !== undefined && option.type !== 'select') {
      throw new AcpError('configuration', `the agent exposes "${option.id}" as ${option.type}, not a select option`)
    }
    const values = optionValues(option)
    if (values.length > 0 && !values.includes(value)) {
      const shown = values.slice(0, 20).join(', ')
      const suffix = values.length > 20 ? `, … (${String(values.length)} total)` : ''
      throw new AcpError('configuration', `"${value}" is not offered by "${option.id}"; available values: ${shown}${suffix}`)
    }
    await awaitStartup(
      connection.request('session/set_config_option', { sessionId, configId: option.id, value }, (response) => {
        const snapshot = readOptions(isRecord(response) ? response.configOptions : undefined)
        if (snapshot === undefined) {
          throw new AcpError('configuration', `the agent did not return configOptions after setting "${option.id}"`)
        }
        options = snapshot
      }),
      cancelController.signal,
      'configuration',
      'the ACP run was cancelled while applying its configuration',
    )
  }

  return {
    id: randomUUID() as SessionId,
    result,
    dispose,
  }
}
