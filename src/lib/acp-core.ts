/**
 * Shared ACP v1 NDJSON JSON-RPC transport, protocol helpers, and child
 * teardown ladder used by both one-shot delegation (`acp.ts`) and long-lived
 * interactive sessions (`acp-session.ts`).
 *
 * @module @miorin/dsh-acp-agents/acp-core
 */

import { readFileSync } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'

/** Where an ACP run or session failed; safe to expose in a diagnostic. */
export type AcpFailureStage = 'spawn' | 'initialize' | 'session' | 'configuration' | 'prompt' | 'process'

/** A provider-owned ACP failure with a curated message. */
export class AcpError extends Error {
  constructor(readonly stage: AcpFailureStage, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AcpError'
  }
}

/** Raised when teardown cannot verify the managed child process range exited. */
export class AcpCleanupError extends AcpError {
  constructor(message: string) {
    super('process', message)
  }
}

/** One ACP error response; only the code is safe to expose. */
export class AcpRpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message)
    this.name = 'AcpRpcError'
  }
}

/** One selectable ACP session configuration value. */
export type AcpConfigValue = string | boolean

/** One selectable choice inside a `select` config option. */
export interface AcpConfigChoice {
  readonly value: string
  readonly name: string
  readonly description?: string
}

/** One labeled group of choices inside a `select` config option. */
export interface AcpConfigOptionGroup {
  readonly group?: string
  readonly name: string
  readonly options: readonly AcpConfigChoice[]
}

/** Raw/flexible select or boolean option advertised by `session/new` or `config_option_update`. */
export interface AcpConfigOption {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly category?: string
  readonly type?: string
  readonly currentValue?: unknown
  readonly options?: readonly unknown[]
}

/** Normalized config option shape for interactive session UI and persistence. */
export interface NormalizedConfigOption {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly category?: string
  readonly type: 'select' | 'boolean'
  readonly currentValue: AcpConfigValue
  readonly options?: readonly AcpConfigChoice[]
  readonly groups?: readonly AcpConfigOptionGroup[]
}

/** One permission choice offered by the agent. */
export interface AcpPermissionOption {
  readonly optionId: string
  readonly name: string
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string
}

/** Token and cost facts reported by `usage_update`. */
export interface AcpUsage {
  readonly used?: number
  readonly size?: number
  readonly cost?: { readonly amount: number; readonly currency: string }
}

export type JsonRpcId = string | number

interface Pending {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

export interface RequestOutcome {
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

export type Respond = (outcome: RequestOutcome) => boolean

export const ACP_AUTH_REQUIRED_CODE = -32000
export const MAX_TIMER_DELAY_MS = 2_147_483_647
export const MAX_CANCEL_REPLY_MS = 1_000
export const MIN_SIGKILL_REAP_MS = 100
export const MAX_SIGKILL_REAP_MS = 2_000
export const MAX_DIAGNOSTIC_BYTES = 4_096
export const MAX_LINE_BYTES = 8 * 1024 * 1024

const DIAGNOSTIC_TRUNCATION_SUFFIX = '\n[diagnostic truncated]'
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

export function packageVersion(): string {
  try {
    const raw = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as unknown
    return isRecord(raw) && typeof raw.version === 'string' && raw.version !== '' ? raw.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

export const CLIENT_VERSION = packageVersion()

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

export function errorCodeOf(value: unknown): string | undefined {
  if (isRecord(value) && typeof value.code === 'string') return value.code
  if (value instanceof Error && isRecord(value.cause) && typeof value.cause.code === 'string') {
    return value.cause.code
  }
  return undefined
}

export function classifySpawnError(error: unknown, command: string): AcpError | undefined {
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

export function findPermissionOption(
  options: readonly unknown[],
  preferredKind: string,
  fallbackKind?: string,
): string | undefined {
  const kinds = fallbackKind === undefined ? [preferredKind] : [preferredKind, fallbackKind]
  for (const kind of kinds) {
    const match = options.find((option) => isRecord(option)
      && option.kind === kind
      && typeof option.optionId === 'string')
    if (isRecord(match) && typeof match.optionId === 'string') return match.optionId
  }
  return undefined
}

export function withTimeoutSignal<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  const delay = Math.min(Math.max(1, ms), MAX_TIMER_DELAY_MS)
  const timer = setTimeout(() => { controller.abort(new Error('timeout')) }, delay)
  return run(controller.signal).finally(() => { clearTimeout(timer) })
}

export function escalationWaitMs(disposeGraceMs: number): number {
  const reapGraceMs = Math.min(MAX_SIGKILL_REAP_MS, Math.max(MIN_SIGKILL_REAP_MS, disposeGraceMs))
  return Math.min(MAX_TIMER_DELAY_MS, disposeGraceMs + reapGraceMs)
}

export function textOf(value: unknown, requireTextType = true): string | undefined {
  if (!isRecord(value)) return undefined
  if (value.type === 'text' && typeof value.text === 'string') return value.text
  if (!requireTextType && typeof value.text === 'string') return value.text
  return undefined
}

export function readUsage(update: Record<string, unknown>): AcpUsage | undefined {
  const cost = isRecord(update.cost)
    && typeof update.cost.amount === 'number'
    && typeof update.cost.currency === 'string'
    ? { amount: update.cost.amount, currency: update.cost.currency }
    : undefined
  const used = typeof update.used === 'number' ? update.used : undefined
  const size = typeof update.size === 'number' ? update.size : undefined
  if (used === undefined && size === undefined && cost === undefined) return undefined
  return {
    ...used === undefined ? {} : { used },
    ...size === undefined ? {} : { size },
    ...cost === undefined ? {} : { cost },
  }
}

export function readOptions(value: unknown): AcpConfigOption[] | undefined {
  if (!Array.isArray(value)) return undefined
  const options: AcpConfigOption[] = []
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.id !== 'string') continue
    options.push({
      id: entry.id,
      ...typeof entry.name === 'string' ? { name: entry.name } : {},
      ...typeof entry.description === 'string' ? { description: entry.description } : {},
      ...typeof entry.category === 'string' ? { category: entry.category } : {},
      ...typeof entry.type === 'string' ? { type: entry.type } : {},
      ...entry.currentValue === undefined ? {} : { currentValue: entry.currentValue },
      ...Array.isArray(entry.options) ? { options: entry.options } : {},
    })
  }
  return options
}

function readChoice(entry: unknown): AcpConfigChoice | undefined {
  if (!isRecord(entry) || typeof entry.value !== 'string') return undefined
  const name = typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name : entry.value
  return {
    value: entry.value,
    name,
    ...typeof entry.description === 'string' ? { description: entry.description } : {},
  }
}

/**
 * Parse ACP `configOptions` into strongly-typed options, preserving both
 * ungrouped choices (`options`) and grouped choices (`groups`).
 */
export function parseConfigOptions(value: unknown): NormalizedConfigOption[] {
  if (!Array.isArray(value)) return []
  const parsed: NormalizedConfigOption[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string') continue
    const type: 'select' | 'boolean' = item.type === 'boolean' ? 'boolean' : 'select'
    const currentValue: AcpConfigValue = typeof item.currentValue === 'string' || typeof item.currentValue === 'boolean'
      ? item.currentValue
      : type === 'boolean' ? false : ''
    const flat: AcpConfigChoice[] = []
    const groups: AcpConfigOptionGroup[] = []
    if (Array.isArray(item.options)) {
      for (const entry of item.options) {
        const direct = readChoice(entry)
        if (direct !== undefined) {
          flat.push(direct)
          continue
        }
        if (isRecord(entry) && Array.isArray(entry.options)) {
          const children = entry.options.flatMap(child => {
            const choice = readChoice(child)
            return choice === undefined ? [] : [choice]
          })
          if (children.length > 0) {
            const groupId = typeof entry.group === 'string' ? entry.group : undefined
            const groupName = typeof entry.name === 'string' && entry.name.trim() !== ''
              ? entry.name
              : groupId ?? ''
            groups.push({
              ...groupId === undefined ? {} : { group: groupId },
              name: groupName,
              options: children,
            })
          }
        }
      }
    }
    parsed.push({
      id: item.id,
      name: item.name,
      ...typeof item.description === 'string' ? { description: item.description } : {},
      ...typeof item.category === 'string' ? { category: item.category } : {},
      type,
      currentValue,
      ...flat.length > 0 ? { options: flat } : {},
      ...groups.length > 0 ? { groups } : {},
    })
  }
  return parsed
}

/** All selectable choice objects (both ungrouped and flattened from groups). */
export function optionChoices(option: {
  readonly options?: readonly unknown[]
  readonly groups?: readonly AcpConfigOptionGroup[]
}): AcpConfigChoice[] {
  const choices: AcpConfigChoice[] = []
  for (const entry of option.options ?? []) {
    const direct = readChoice(entry)
    if (direct !== undefined) {
      choices.push(direct)
      continue
    }
    if (isRecord(entry) && Array.isArray(entry.options)) {
      for (const child of entry.options) {
        const choice = readChoice(child)
        if (choice !== undefined) choices.push(choice)
      }
    }
  }
  for (const group of option.groups ?? []) {
    choices.push(...group.options)
  }
  return choices
}

export function optionValues(option: {
  readonly options?: readonly unknown[]
  readonly groups?: readonly AcpConfigOptionGroup[]
}): string[] {
  return optionChoices(option).map(choice => choice.value)
}

export function findOption<T extends { readonly id: string; readonly category?: string }>(
  options: readonly T[],
  explicitId: string | undefined,
  category: string,
  fallbackIds: readonly string[],
): T | undefined {
  if (explicitId !== undefined) return options.find((option) => option.id === explicitId)
  return options.find((option) => option.category === category)
    ?? fallbackIds.map((id) => options.find((option) => option.id === id)).find((option) => option !== undefined)
}

/** Bounded UTF-16 accumulator preserving surrogate pairs at the character limit. */
export class BoundedText {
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
 * that never answers `initialize` must not block the caller until its own
 * timeout, so the abort signal races the handshake itself.
 */
export async function awaitStartup<T>(
  pending: Promise<T>,
  signal: AbortSignal,
  stage: AcpFailureStage,
  message: string | (() => string),
): Promise<T> {
  const resolveMessage = (): string => (typeof message === 'function' ? message() : message)
  void pending.catch(() => {
    // The race below reports the cancellation, or the request failure.
  })
  if (signal.aborted) throw new AcpError(stage, resolveMessage())
  let release: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    release = () => { reject(new AcpError(stage, resolveMessage())) }
    signal.addEventListener('abort', release, { once: true })
  })
  try {
    return await Promise.race([pending, aborted])
  } finally {
    if (release !== undefined) signal.removeEventListener('abort', release)
  }
}

/** Await a promise at most `ms`, reporting whether it settled in time. */
export async function waitWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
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
export class AcpConnection {
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private partialLine = ''
  private closed = false

  constructor(
    private readonly stdin: Writable,
    private readonly stdout: Readable,
    private readonly onNotification: (method: string, params: unknown) => void,
    private readonly onRequest: (method: string, params: unknown, respond: Respond) => void,
    private readonly onClose?: (error: Error) => void,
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

  get isOpen(): boolean {
    return !this.closed
  }

  private readonly onStdoutData = (chunk: string): void => {
    if (this.closed) return
    // ACP delimits messages with LF. U+2028 and U+2029 can occur inside JSON strings.
    let start = 0
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      if (this.partialLine.length + (end - start) > MAX_LINE_BYTES) {
        this.close(new AcpError('process', 'the agent wrote an oversized ACP protocol line'))
        return
      }
      const line = this.partialLine + chunk.slice(start, end)
      this.partialLine = ''
      this.handleLine(line)
      if (this.closed) return
      start = end + 1
    }
    this.partialLine += chunk.slice(start)
    if (this.partialLine.length > MAX_LINE_BYTES) {
      this.close(new AcpError('process', 'the agent wrote an oversized ACP protocol line'))
    }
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

  private respond(id: JsonRpcId, outcome: RequestOutcome): boolean {
    if (this.closed || !this.stdin.writable) return false
    const message = outcome.error === undefined
      ? { jsonrpc: '2.0', id, result: outcome.result ?? {} }
      : { jsonrpc: '2.0', id, error: outcome.error }
    try {
      this.stdin.write(`${JSON.stringify(message)}\n`)
      return true
    } catch {
      // The process is gone; its pending requests are already failing.
      return false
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
      const respond: Respond = (outcome) => this.respond(id, outcome)
      try {
        this.onRequest(method, params, respond)
      } catch {
        respond({ error: { code: -32603, message: 'client request handler failed' } })
      }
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
    if (this.closed) return
    this.closed = true
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    this.onClose?.(error)
  }
}

export interface TeardownSpec {
  readonly child: SubprocessHandle
  readonly connection: AcpConnection
  readonly cancelSent: boolean
  readonly promptResponse?: Promise<unknown>
  readonly processExit: Promise<unknown>
  readonly disposeEofGraceMs: number
  readonly disposeGraceMs: number
  readonly onDiagnostic?: (message: string) => void
  readonly escalate?: () => void
}

/**
 * The EOF-first teardown ladder shared by one-shot and persistent ACP runs:
 * allow a cancelled turn's final permission replies, close stdin so a
 * cooperative agent exits cleanly, verify the whole managed range quiesced,
 * escalate with `terminate()` if needed, and wait through a SIGKILL reap window.
 */
export async function teardownChildProcess(spec: TeardownSpec): Promise<void> {
  const eofDeadline = Date.now() + spec.disposeEofGraceMs
  let escalated = false
  const escalate = spec.escalate ?? (() => {
    if (escalated) return
    escalated = true
    spec.child.terminate()
  })
  try {
    if (spec.cancelSent && spec.promptResponse !== undefined) {
      await Promise.resolve()
      const replyDeadline = eofDeadline - Math.ceil(spec.disposeEofGraceMs / 2)
      const replyGraceMs = Math.min(MAX_CANCEL_REPLY_MS, replyDeadline - Date.now())
      if (replyGraceMs > 0) await waitWithin(spec.promptResponse, replyGraceMs)
    }
    spec.connection.closeInput()
    const directExited = await waitWithin(spec.processExit, Math.max(0, eofDeadline - Date.now()))
    let rangeQuiet = false
    if (directExited) {
      const remaining = Math.max(1, eofDeadline - Date.now())
      try {
        rangeQuiet = await withTimeoutSignal(remaining, (signal) => spec.child.waitForExit(signal))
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
        (signal) => spec.child.waitForExit(signal),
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
    spec.connection.close()
  }
}
