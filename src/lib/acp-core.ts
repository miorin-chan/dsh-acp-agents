/**
 * Shared ACP v1 NDJSON JSON-RPC transport, protocol helpers, and child
 * teardown ladder used by both one-shot delegation (`acp.ts`) and long-lived
 * interactive sessions (`acp-session.ts`).
 *
 * @module @miorin/dsh-acp-agents/acp-core
 */

import { readFileSync } from 'node:fs'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { WindowsLaunchError, windowsAcpArgv } from './windows-launch.js'
import { findOption } from './model-catalog.js'
export { findOption } from './model-catalog.js'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { PresetMode } from './config.js'
import type {
  AcpExternalSessionInfo,
  AcpExternalSessionListResult,
  AcpMcpServerConfig,
  AcpModeFallback,
  AcpPromptAttachment,
} from './session-protocol.js'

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

/** Single parsed config option preserving normalized UI fields alongside raw peer values. */
export interface AcpConfigOptionEntry extends NormalizedConfigOption {
  readonly rawName?: string
  readonly rawType?: string
  readonly rawCurrentValue?: unknown
  readonly rawOptions?: readonly unknown[]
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

/** Validated per-turn token usage compatible with DSH `TokenUsage` and `dsh-token-meter`. */
export interface NativeTokenUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly reasoningTokens?: number
}

/** Outcome reported by the ACP `_session/steering` extension request. */
export type AcpSteerOutcome = 'injected' | 'promptRequired' | 'startedNewTurn' | 'failed'

/** Parsed response from the ACP `_session/steering` extension request. */
export interface AcpSteerResult {
  readonly outcome: AcpSteerOutcome
  readonly reason?: string
}

export type JsonRpcId = string | number

interface Pending {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly cleanup: () => void
}

export interface RequestOutcome {
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

export type Respond = (outcome: RequestOutcome) => boolean

export const ACP_AUTH_REQUIRED_CODE = -32000
export const ACP_STEERING_METHOD = '_session/steering'
export const MAX_TIMER_DELAY_MS = 2_147_483_647
export const MAX_CANCEL_REPLY_MS = 1_000
export const MIN_SIGKILL_REAP_MS = 100
export const MAX_SIGKILL_REAP_MS = 2_000
export const MAX_DIAGNOSTIC_BYTES = 4_096
export const MAX_LINE_BYTES = 8 * 1024 * 1024

const DIAGNOSTIC_TRUNCATION_SUFFIX = '\n[diagnostic truncated]'
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

export function packageVersion(url: string = import.meta.url): string {
  const rel = url.includes('/src/lib/') ? '../../package.json' : '../package.json'
  const packageUrl = new URL(rel, url)
  const raw = JSON.parse(readFileSync(packageUrl, 'utf8')) as unknown
  if (!isRecord(raw) || typeof raw.version !== 'string' || raw.version === '') {
    throw new Error(`Invalid package.json version at ${packageUrl.href}`)
  }
  return raw.version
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

export interface SpawnAcpChildSpec {
  readonly signal: AbortSignal
  readonly classifyStartupAbort?: (stage: AcpFailureStage) => Error
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly disposeGraceMs: number
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
}

export interface SpawnedAcpChild {
  readonly child: SubprocessHandle
  readonly stdin: Writable
  readonly stdout: Readable
}

/** Spawn one ACP child process with bounded stderr and validated stdio pipes. */
export async function spawnAcpChild(spec: SpawnAcpChildSpec): Promise<SpawnedAcpChild> {
  let child: SubprocessHandle
  try {
    const argv: [string, ...string[]] = process.platform === 'win32'
      ? await awaitStartup(windowsAcpArgv(spec), spec.signal, 'spawn', 'ACP startup was cancelled')
      : [spec.command, ...spec.args]
    spec.signal.throwIfAborted()
    child = spec.spawn({
      argv,
      cwd: spec.cwd,
      stdio: {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: { maxBytes: 16_384 },
      },
      graceMs: spec.disposeGraceMs,
      env: { ...spec.env },
    })
  } catch (error) {
    if (spec.signal.aborted) throw spec.classifyStartupAbort?.('spawn') ?? new AcpError('spawn', 'ACP startup was cancelled')
    if (error instanceof WindowsLaunchError) throw new AcpError('spawn', error.message)
    throw classifySpawnError(error, spec.command)
      ?? new AcpError('spawn', `could not start ACP agent "${spec.command}"; check its command and installation`)
  }

  const stdin = child.stdin
  const stdout = child.stdout
  if (stdin === undefined || stdout === undefined) {
    void child.done.catch(() => {})
    child.terminate()
    if (typeof child.waitForExit === 'function') {
      await waitWithin(child.waitForExit(AbortSignal.timeout(spec.disposeGraceMs)), spec.disposeGraceMs)
    }
    throw new AcpError('spawn', 'the ACP agent did not expose its stdio pipes')
  }
  return { child, stdin, stdout }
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

/**
 * Render an ACP v1 `ContentBlock` into displayable text.
 * Handles `text`, embedded `resource` (`text` and `blob`), `resource_link`,
 * `image`, and `audio`; pass `allowBareText = true` for legacy tool payloads
 * carrying `{ text: string }` without a `type` discriminator.
 */
export function contentBlockText(value: unknown, allowBareText = false): string | undefined {
  if (!isRecord(value)) return undefined
  if (value.type === 'text' && typeof value.text === 'string') return value.text
  if (value.type === 'resource' && isRecord(value.resource)) {
    const uri = typeof value.resource.uri === 'string' ? value.resource.uri.trim() : ''
    const mime = typeof value.resource.mimeType === 'string' ? value.resource.mimeType.trim() : ''
    if (typeof value.resource.text === 'string') {
      return uri
        ? (value.resource.text === '' ? `[Resource: ${uri}]` : `[Resource: ${uri}]\n${value.resource.text}`)
        : value.resource.text
    }
    if (typeof value.resource.blob === 'string') {
      return `[Embedded resource: ${uri || 'blob'}${mime ? ` (${mime})` : ''}]`
    }
    return undefined
  }
  if (value.type === 'resource_link' && typeof value.uri === 'string' && value.uri.trim() !== '') {
    const uri = value.uri.trim()
    const label = (typeof value.title === 'string' && value.title.trim())
      || (typeof value.name === 'string' && value.name.trim())
      || ''
    return label && label !== uri ? `[Resource: ${label}](${uri})` : `[Resource: ${uri}]`
  }
  if (value.type === 'image') {
    const mime = typeof value.mimeType === 'string' ? value.mimeType.trim() : ''
    const uri = typeof value.uri === 'string' ? value.uri.trim() : ''
    return `[Image${mime ? `: ${mime}` : ''}${uri ? ` (${uri})` : ''}]`
  }
  if (value.type === 'audio') {
    const mime = typeof value.mimeType === 'string' ? value.mimeType.trim() : ''
    return `[Audio${mime ? `: ${mime}` : ''}]`
  }
  if (allowBareText && typeof value.text === 'string') return value.text
  return undefined
}

export function readUsage(update: Record<string, unknown>): AcpUsage | undefined {
  const cost = isRecord(update.cost)
    && typeof update.cost.amount === 'number'
    && Number.isFinite(update.cost.amount)
    && typeof update.cost.currency === 'string'
    ? { amount: update.cost.amount, currency: update.cost.currency }
    : undefined
  const roundedUsed = typeof update.used === 'number' && Number.isFinite(update.used) && update.used >= 0
    ? Math.round(update.used)
    : undefined
  const used = roundedUsed !== undefined && Number.isSafeInteger(roundedUsed) ? roundedUsed : undefined
  const roundedSize = typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0
    ? Math.round(update.size)
    : undefined
  const size = roundedSize !== undefined && Number.isSafeInteger(roundedSize) ? roundedSize : undefined
  if (used === undefined && size === undefined && cost === undefined) return undefined
  return {
    ...used === undefined ? {} : { used },
    ...size === undefined ? {} : { size },
    ...cost === undefined ? {} : { cost },
  }
}

/**
 * Split a cumulative multi-step ACP `PromptResponse.usage` across a preceding
 * `assistant/attempt` (`priorUsage`) and the final `assistant/message`
 * (`finalUsage`) so DSH's `tokenUsage` keeps exact turn billing while durable
 * `contextPressure` records single-window occupancy (`contextUsedTokens`).
 */
export function splitTurnUsageForContext(
  usage: NativeTokenUsage,
  contextUsedTokens: number | undefined,
): { readonly priorUsage?: NativeTokenUsage; readonly finalUsage: NativeTokenUsage } {
  const rawCacheRead = usage.cacheReadTokens ?? 0
  const rawCacheWrite = usage.cacheWriteTokens ?? 0
  const rawInput = usage.inputTokens
  const promptTotal = rawInput + rawCacheRead + rawCacheWrite
  if (
    typeof contextUsedTokens !== 'number'
    || !Number.isSafeInteger(contextUsedTokens)
    || contextUsedTokens < 0
    || contextUsedTokens >= promptTotal
  ) {
    return { finalUsage: usage }
  }

  let finalCacheRead = Math.floor((rawCacheRead * contextUsedTokens) / promptTotal)
  let finalCacheWrite = Math.floor((rawCacheWrite * contextUsedTokens) / promptTotal)
  let finalInput = Math.floor((rawInput * contextUsedTokens) / promptTotal)
  let remainder = contextUsedTokens - (finalCacheRead + finalCacheWrite + finalInput)

  if (remainder > 0) {
    const add = Math.min(remainder, rawCacheRead - finalCacheRead)
    finalCacheRead += add
    remainder -= add
  }
  if (remainder > 0) {
    const add = Math.min(remainder, rawCacheWrite - finalCacheWrite)
    finalCacheWrite += add
    remainder -= add
  }
  if (remainder > 0) {
    const add = Math.min(remainder, rawInput - finalInput)
    finalInput += add
    remainder -= add
  }

  const priorCacheRead = rawCacheRead - finalCacheRead
  const priorCacheWrite = rawCacheWrite - finalCacheWrite
  const priorInput = rawInput - finalInput
  const hiddenPrompt = Math.max(0, (usage.totalTokens - usage.outputTokens) - promptTotal)

  const priorUsage: NativeTokenUsage = {
    inputTokens: priorInput,
    outputTokens: 0,
    totalTokens: (promptTotal - contextUsedTokens) + hiddenPrompt,
    ...usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: priorCacheRead },
    ...usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: priorCacheWrite },
  }
  const finalUsage: NativeTokenUsage = {
    inputTokens: finalInput,
    outputTokens: usage.outputTokens,
    totalTokens: contextUsedTokens + usage.outputTokens,
    ...usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: finalCacheRead },
    ...usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: finalCacheWrite },
    ...usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens },
  }
  return { priorUsage, finalUsage }
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function safeTokenSum(...values: readonly number[]): number | undefined {
  let total = 0
  for (const value of values) {
    total += value
    if (!Number.isSafeInteger(total)) return undefined
  }
  return total
}

/** Returns `null` when a token field or its alias is present but invalid/conflicting. */
function optionalTokenCount(record: Record<string, unknown>, primary: string, alias: string): number | undefined | null {
  const a = record[primary]
  const b = record[alias]
  if ((a !== undefined && !isTokenCount(a)) || (b !== undefined && !isTokenCount(b))) return null
  if (a !== undefined && b !== undefined && a !== b) return null
  return a ?? b
}

/**
 * Parse ACP `PromptResponse.usage` (or DSH-shaped token usage) into a strictly
 * valid `NativeTokenUsage` satisfying `dsh-token-meter`'s `normalizeUsage`
 * invariants. Accepts both uncached and total-prompt-inclusive `inputTokens`
 * when `totalTokens` proves exactness; returns `undefined` on any invalid count.
 */
export function readTokenUsage(raw: unknown): NativeTokenUsage | undefined {
  if (!isRecord(raw) || !isTokenCount(raw.inputTokens) || !isTokenCount(raw.outputTokens)) return undefined
  const cacheRead = optionalTokenCount(raw, 'cachedReadTokens', 'cacheReadTokens')
  const cacheWrite = optionalTokenCount(raw, 'cachedWriteTokens', 'cacheWriteTokens')
  const reasoning = optionalTokenCount(raw, 'thoughtTokens', 'reasoningTokens')
  if (cacheRead === null || cacheWrite === null || reasoning === null) return undefined
  if (reasoning !== undefined && reasoning > raw.outputTokens) return undefined

  const cacheSum = safeTokenSum(cacheRead ?? 0, cacheWrite ?? 0)
  if (cacheSum === undefined) return undefined

  let inputTokens = raw.inputTokens
  let totalTokens: number
  if (raw.totalTokens !== undefined) {
    if (!isTokenCount(raw.totalTokens)) return undefined
    const exactPrompt = raw.totalTokens - raw.outputTokens
    if (!isTokenCount(exactPrompt)) return undefined
    const uncachedSum = safeTokenSum(raw.inputTokens, cacheSum)
    const uncachedValid = uncachedSum !== undefined
      && uncachedSum <= exactPrompt
      && (cacheRead === undefined || cacheWrite === undefined || uncachedSum === exactPrompt)
    if (!uncachedValid) {
      if (raw.inputTokens !== exactPrompt || cacheSum > raw.inputTokens) return undefined
      inputTokens = raw.inputTokens - cacheSum
    }
    totalTokens = raw.totalTokens
  } else {
    if (cacheRead === undefined || cacheWrite === undefined) return undefined
    const derived = safeTokenSum(raw.inputTokens, cacheSum, raw.outputTokens)
    if (derived === undefined) return undefined
    totalTokens = derived
  }

  return {
    inputTokens,
    outputTokens: raw.outputTokens,
    totalTokens,
    ...cacheRead === undefined ? {} : { cacheReadTokens: cacheRead },
    ...cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite },
    ...reasoning === undefined ? {} : { reasoningTokens: reasoning },
  }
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

/** Project a combined config option entry to its normalized UI/persistence shape. */
export function toNormalizedConfigOption(entry: AcpConfigOptionEntry): NormalizedConfigOption {
  return {
    id: entry.id,
    name: entry.name,
    ...entry.description === undefined ? {} : { description: entry.description },
    ...entry.category === undefined ? {} : { category: entry.category },
    type: entry.type,
    currentValue: entry.currentValue,
    ...entry.options === undefined ? {} : { options: entry.options },
    ...entry.groups === undefined ? {} : { groups: entry.groups },
  }
}

/** Project a combined config option entry back to its raw peer fields for strict validation. */
export function toRawConfigOption(entry: AcpConfigOptionEntry): AcpConfigOption {
  return {
    id: entry.id,
    ...entry.rawName === undefined ? {} : { name: entry.rawName },
    ...entry.description === undefined ? {} : { description: entry.description },
    ...entry.category === undefined ? {} : { category: entry.category },
    ...entry.rawType === undefined ? {} : { type: entry.rawType },
    ...entry.rawCurrentValue === undefined ? {} : { currentValue: entry.rawCurrentValue },
    ...entry.rawOptions === undefined ? {} : { options: entry.rawOptions },
  }
}

/**
 * Parse ACP `configOptions` into combined entries preserving both normalized
 * choices/groups and raw peer `type` / `currentValue` / `options`. Returns
 * `undefined` when `value` is not an array.
 */
export function parseConfigOptionEntries(value: unknown): AcpConfigOptionEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const parsed: AcpConfigOptionEntry[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    const rawName = typeof item.name === 'string' ? item.name : undefined
    const name = rawName !== undefined && rawName.trim() !== '' ? rawName : item.id
    const rawType = typeof item.type === 'string' ? item.type : undefined
    const type: 'select' | 'boolean' = rawType === 'boolean' ? 'boolean' : 'select'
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
      name,
      ...typeof item.description === 'string' ? { description: item.description } : {},
      ...typeof item.category === 'string' ? { category: item.category } : {},
      type,
      currentValue,
      ...flat.length > 0 ? { options: flat } : {},
      ...groups.length > 0 ? { groups } : {},
      ...rawName === undefined ? {} : { rawName },
      ...rawType === undefined ? {} : { rawType },
      ...item.currentValue === undefined ? {} : { rawCurrentValue: item.currentValue },
      ...Array.isArray(item.options) ? { rawOptions: item.options } : {},
    })
  }
  return parsed
}

/**
 * Parse ACP `configOptions` into strongly-typed options, preserving both
 * ungrouped choices (`options`) and grouped choices (`groups`).
 */
export function parseConfigOptions(value: unknown): NormalizedConfigOption[] {
  return (parseConfigOptionEntries(value) ?? []).map(toNormalizedConfigOption)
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

/** Truncate text to at most `limit` UTF-16 units without splitting a surrogate pair. */
export function truncateSafe(text: string, limit: number): string {
  if (text.length <= limit) return text
  let cut = limit
  if (cut > 0 && /[\uD800-\uDBFF]/u.test(text[cut - 1] ?? '')) cut -= 1
  return `${text.slice(0, cut)}\n…`
}

/** Extract human-readable auth method names from an ACP `initialize` response. */
export function extractAuthMethodNames(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((method): method is Record<string, unknown> & { readonly name: string } =>
      isRecord(method) && typeof method.name === 'string')
    .map(method => method.name)
}

/** Format the `-32000` sign-in hint when the agent advertised auth methods. */
export function authRequiredHint(code: number, authMethodNames: readonly string[]): string {
  return code === ACP_AUTH_REQUIRED_CODE && authMethodNames.length > 0
    ? `; sign in with the agent first (${authMethodNames.join(', ')})`
    : ''
}

/** Format an ACP JSON-RPC rejection during `initialize`, `session`, or `configuration`. */
export function formatStartupRpcError(
  stage: AcpFailureStage,
  error: AcpRpcError,
  authMethodNames: readonly string[],
  allowAuthHint = true,
): AcpError {
  const hint = allowAuthHint ? authRequiredHint(error.code, authMethodNames) : ''
  const label = stage === 'initialize'
    ? 'initialization'
    : stage === 'configuration'
      ? 'session configuration'
      : 'session setup'
  return new AcpError(stage, `the agent rejected ${label} (ACP code ${String(error.code)})${hint}`)
}

/** ACP v1 prompt content capabilities advertised by the agent during `initialize`. */
export interface AcpPromptCapabilities {
  readonly image: boolean
  readonly audio: boolean
  readonly embeddedContext: boolean
}

export const IMAGE_PROMPT_UNSUPPORTED_MESSAGE = 'The selected ACP agent does not advertise image prompt support.'

/** Build ACP v1 `session/prompt` / `_session/steering` content blocks from text and attachments. */
export function buildAcpPromptBlocks(
  text: string,
  attachments: readonly AcpPromptAttachment[] | undefined,
  promptCapabilities: AcpPromptCapabilities,
): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = []
  if (attachments !== undefined) {
    for (const attachment of attachments) {
      if (attachment.type === 'image') {
        if (!promptCapabilities.image) {
          throw new AcpError('configuration', IMAGE_PROMPT_UNSUPPORTED_MESSAGE)
        }
        blocks.push({
          type: 'image',
          data: attachment.data,
          mimeType: attachment.mediaType,
        })
        continue
      }
      const explicitUri = attachment.uri?.trim()
      const rawPath = attachment.path?.trim()
      const uri = explicitUri !== undefined && explicitUri !== ''
        ? explicitUri
        : rawPath !== undefined && rawPath !== ''
          ? (rawPath.startsWith('file://') ? rawPath : (isAbsolute(rawPath) ? pathToFileURL(rawPath).href : undefined))
          : undefined
      if (promptCapabilities.embeddedContext && uri !== undefined) {
        blocks.push({
          type: 'resource_link',
          uri,
          name: attachment.name,
          ...attachment.mimeType === undefined ? {} : { mimeType: attachment.mimeType },
        })
      } else if (attachment.text !== undefined && attachment.text !== '') {
        blocks.push({
          type: 'text',
          text: `[File: ${attachment.name}]\n${attachment.text}`,
        })
      } else {
        const location = rawPath || explicitUri
        blocks.push({
          type: 'text',
          text: location ? `[File: ${attachment.name}] (${location})` : `[File: ${attachment.name}]`,
        })
      }
    }
  }
  if (text !== '') {
    blocks.push({ type: 'text', text })
  }
  return blocks
}

/** ACP v1 MCP transport capabilities advertised by the agent during `initialize`. */
export interface AcpMcpCapabilities {
  readonly http: boolean
  readonly sse: boolean
}

/** ACP v1 stable session lifecycle capabilities advertised by the agent during `initialize`. */
export interface AcpSessionCapabilities {
  readonly list: boolean
  readonly delete: boolean
  readonly additionalDirectories: boolean
  readonly resume: boolean
  readonly close: boolean
}

/** Parsed top-level `modes` (`SessionModeState`) returned by `session/new`, `session/load`, or `session/resume`. */
export interface AcpSessionModeState {
  readonly currentModeId: string
  readonly availableModes: readonly AcpConfigChoice[]
}

/** Wire representation of an ACP v1 `McpServer` entry (`stdio` omits `type`). */
export type AcpWireMcpServer =
  | {
      readonly name: string
      readonly command: string
      readonly args: readonly string[]
      readonly env: readonly { readonly name: string; readonly value: string }[]
    }
  | {
      readonly type: 'http'
      readonly name: string
      readonly url: string
      readonly headers: readonly { readonly name: string; readonly value: string }[]
    }
  | {
      readonly type: 'sse'
      readonly name: string
      readonly url: string
      readonly headers: readonly { readonly name: string; readonly value: string }[]
    }

export interface AcpInitializeResult {
  readonly authMethodNames: readonly string[]
  readonly canLoadSession: boolean
  readonly canSteer: boolean
  readonly promptCapabilities: AcpPromptCapabilities
  readonly mcpCapabilities: AcpMcpCapabilities
  readonly sessionCapabilities: AcpSessionCapabilities
}

/**
 * Send ACP v1 `initialize`, enforce `protocolVersion === 1`, and extract
 * `authMethods`, `agentCapabilities`, and top-level `_meta.steering`.
 */
export async function initializeAcpConnection(
  connection: AcpConnection,
  runRpc: <T>(pending: Promise<T>) => Promise<T>,
  options?: { readonly enableFormElicitation?: boolean },
): Promise<AcpInitializeResult> {
  const initialized = await runRpc(
    connection.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        session: { configOptions: { boolean: {} } },
        ...options?.enableFormElicitation === true ? { elicitation: { form: {} } } : {},
      },
      clientInfo: { name: 'dsh-acp-agents', title: 'DSH ACP agents', version: CLIENT_VERSION },
    }),
  )
  if (!isRecord(initialized) || initialized.protocolVersion !== 1) {
    throw new AcpError('initialize', 'the agent does not support ACP protocol version 1')
  }
  const authMethodNames = extractAuthMethodNames(initialized.authMethods)
  const agentCaps = isRecord(initialized.agentCapabilities) ? initialized.agentCapabilities : undefined
  const canLoadSession = agentCaps?.loadSession === true
  const rawPromptCaps = isRecord(agentCaps?.promptCapabilities) ? agentCaps.promptCapabilities : undefined
  const promptCapabilities: AcpPromptCapabilities = {
    image: rawPromptCaps?.image === true,
    audio: rawPromptCaps?.audio === true,
    embeddedContext: rawPromptCaps?.embeddedContext === true,
  }
  const rawMcpCaps = isRecord(agentCaps?.mcpCapabilities) ? agentCaps.mcpCapabilities : undefined
  const mcpCapabilities: AcpMcpCapabilities = {
    http: rawMcpCaps?.http === true,
    sse: rawMcpCaps?.sse === true,
  }
  const rawSessionCaps = isRecord(agentCaps?.sessionCapabilities) ? agentCaps.sessionCapabilities : undefined
  const sessionCapabilities: AcpSessionCapabilities = {
    list: isRecord(rawSessionCaps?.list),
    delete: isRecord(rawSessionCaps?.delete),
    additionalDirectories: isRecord(rawSessionCaps?.additionalDirectories),
    resume: isRecord(rawSessionCaps?.resume),
    close: isRecord(rawSessionCaps?.close),
  }
  const canSteer = isRecord(initialized._meta)
    && isRecord(initialized._meta.steering)
    && initialized._meta.steering.supported === true
  return { authMethodNames, canLoadSession, canSteer, promptCapabilities, mcpCapabilities, sessionCapabilities }
}

/** Build ACP v1 `session/set_config_option` wire params (`type: "boolean"` required for booleans). */
export function buildSetConfigOptionParams(
  sessionId: string,
  configId: string,
  value: AcpConfigValue,
): { readonly sessionId: string; readonly configId: string; readonly type?: 'boolean'; readonly value: AcpConfigValue } {
  return typeof value === 'boolean'
    ? { sessionId, configId, type: 'boolean', value }
    : { sessionId, configId, value }
}

/** Parse top-level ACP `modes` (`SessionModeState`) from a session setup response. */
export function parseSessionModeState(raw: unknown): AcpSessionModeState | undefined {
  if (!isRecord(raw) || typeof raw.currentModeId !== 'string' || !Array.isArray(raw.availableModes)) {
    return undefined
  }
  const availableModes: AcpConfigChoice[] = []
  for (const item of raw.availableModes) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id === '') continue
    const name = typeof item.name === 'string' && item.name.trim() !== '' ? item.name : item.id
    availableModes.push({
      value: item.id,
      name,
      ...typeof item.description === 'string' ? { description: item.description } : {},
    })
  }
  return { currentModeId: raw.currentModeId, availableModes }
}

/** Convert ACP top-level `modes` into a normalized `select` config option for uniform UI/persistence. */
export function synthesizeModeConfigOption(modeState: AcpSessionModeState): NormalizedConfigOption {
  return {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: modeState.currentModeId,
    options: modeState.availableModes.map(choice => ({ ...choice })),
  }
}

/** Merge plugin-level and per-profile MCP servers by `name` (profile overrides global in place, appends new). */
export function resolveEffectiveMcpServers(
  globalServers: readonly AcpMcpServerConfig[] | undefined,
  profileServers: readonly AcpMcpServerConfig[] | undefined,
): readonly AcpMcpServerConfig[] {
  const merged: AcpMcpServerConfig[] = []
  const indexByName = new Map<string, number>()
  for (const server of globalServers ?? []) {
    indexByName.set(server.name, merged.length)
    merged.push(server)
  }
  for (const server of profileServers ?? []) {
    const existing = indexByName.get(server.name)
    if (existing !== undefined) {
      merged[existing] = server
    } else {
      indexByName.set(server.name, merged.length)
      merged.push(server)
    }
  }
  return merged
}

/** Validate configured MCP servers against `agentCapabilities.mcpCapabilities` and convert to wire shape. */
export function serializeMcpServersForAgent(
  servers: readonly AcpMcpServerConfig[],
  mcpCapabilities: AcpMcpCapabilities,
): readonly AcpWireMcpServer[] {
  return servers.map(server => {
    if (server.type === 'stdio') {
      return {
        name: server.name,
        command: server.command,
        args: [...server.args],
        env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
      }
    }
    if (server.type === 'http' && !mcpCapabilities.http) {
      throw new AcpError(
        'configuration',
        `this ACP agent does not support HTTP MCP servers (configured "${server.name}")`,
      )
    }
    if (server.type === 'sse' && !mcpCapabilities.sse) {
      throw new AcpError(
        'configuration',
        `this ACP agent does not support SSE MCP servers (configured "${server.name}")`,
      )
    }
    return {
      type: server.type,
      name: server.name,
      url: server.url,
      headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })),
    }
  })
}

/** Resolve, deduplicate, and exclude `baseCwd` from additional workspace directory roots. */
export function normalizeAdditionalDirectories(
  dirs: readonly string[] | undefined,
  baseCwd: string,
): readonly string[] {
  if (dirs === undefined || dirs.length === 0) return []
  const normalizedBase = resolvePath(baseCwd)
  const seen = new Set<string>([normalizedBase])
  const result: string[] = []
  for (const entry of dirs) {
    const trimmed = entry.trim()
    if (trimmed === '') continue
    const abs = isAbsolute(trimmed) ? resolvePath(trimmed) : resolvePath(normalizedBase, trimmed)
    if (seen.has(abs)) continue
    seen.add(abs)
    result.push(abs)
  }
  return result
}

/** Read additional directory roots from DSH `workspaceRegistry.environments`, excluding `cwd`. */
export function readWorkspaceAdditionalDirectories(
  ctx: Pick<Context, 'get'>,
  cwd: string,
  workspaceId?: string,
): readonly string[] {
  const registry = (ctx as { get?: (name: string) => unknown }).get?.('workspaceRegistry') as {
    readonly get?: (id: string) => { readonly defaultEnvironmentId?: string } | undefined
    readonly list?: () => readonly { readonly defaultEnvironmentId?: string }[]
    readonly environments?: {
      readonly get?: (id: string) => { readonly resources?: readonly { readonly kind?: string; readonly path?: string }[] } | undefined
      readonly mainDirectory?: (id: string) => string
    }
  } | undefined
  if (registry?.environments?.get === undefined) return []
  let workspace = workspaceId !== undefined ? registry.get?.(workspaceId) : undefined
  if (workspace === undefined && typeof registry.list === 'function') {
    workspace = registry.list().find(entry => {
      if (typeof entry.defaultEnvironmentId !== 'string' || entry.defaultEnvironmentId === '') return false
      try {
        return registry.environments?.mainDirectory?.(entry.defaultEnvironmentId) === cwd
      } catch {
        return false
      }
    })
  }
  const envId = workspace?.defaultEnvironmentId
  if (typeof envId !== 'string' || envId === '') return []
  const env = registry.environments.get(envId)
  if (!Array.isArray(env?.resources)) return []
  const extras = env.resources.flatMap(resource =>
    resource.kind === 'dir' && typeof resource.path === 'string' && resource.path !== ''
      ? [resource.path]
      : [],
  )
  return normalizeAdditionalDirectories(extras, cwd)
}

/** Parse one page of ACP `session/list` results. */
export function parseExternalSessionList(raw: unknown): AcpExternalSessionListResult {
  if (!isRecord(raw) || !Array.isArray(raw.sessions)) {
    throw new AcpError('session', 'the ACP agent returned an invalid session/list response')
  }
  const sessions: AcpExternalSessionInfo[] = []
  for (const item of raw.sessions) {
    if (!isRecord(item) || typeof item.sessionId !== 'string' || item.sessionId === '') continue
    if (typeof item.cwd !== 'string' || item.cwd === '') continue
    const additionalDirectories = Array.isArray(item.additionalDirectories)
      ? item.additionalDirectories.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
      : undefined
    sessions.push({
      sessionId: item.sessionId,
      cwd: item.cwd,
      ...additionalDirectories === undefined || additionalDirectories.length === 0 ? {} : { additionalDirectories },
      ...typeof item.title === 'string' ? { title: item.title } : {},
      ...typeof item.updatedAt === 'string' ? { updatedAt: item.updatedAt } : {},
    })
  }
  const nextCursor = typeof raw.nextCursor === 'string' && raw.nextCursor !== '' ? raw.nextCursor : undefined
  return {
    sessions,
    ...nextCursor === undefined ? {} : { nextCursor },
  }
}

/** Minimal option shape accepted by {@link negotiateSessionOptions}. */
export interface NegotiableConfigOption {
  readonly id: string
  readonly category?: string
  readonly type?: string
  readonly currentValue?: unknown
  readonly options?: readonly unknown[]
  readonly groups?: readonly AcpConfigOptionGroup[]
}

export interface NegotiateSessionOptionsSpec<T extends NegotiableConfigOption> {
  readonly presetMode?: PresetMode
  readonly getOptions: () => readonly T[]
  readonly applyOption: (option: T, value: AcpConfigValue) => Promise<void>
  readonly model?: string
  readonly effort?: string
  readonly modelConfigId?: string
  readonly effortConfigId?: string
  readonly sessionOptions?: Readonly<Record<string, AcpConfigValue>>
}

/** Validate one requested option value against the agent's advertised type and choices. */
export function validateConfigOptionValue(option: NegotiableConfigOption, value: AcpConfigValue): void {
  if (option.type === 'boolean') {
    if (typeof value !== 'boolean') {
      throw new AcpError('configuration', `the agent exposes "${option.id}" as boolean, not ${typeof value}`)
    }
    return
  }
  if (option.type !== undefined && option.type !== 'select') {
    throw new AcpError('configuration', `the agent exposes "${option.id}" as ${option.type}, not a select option`)
  }
  if (typeof value !== 'string') {
    throw new AcpError('configuration', `the agent exposes "${option.id}" as select, not ${typeof value}`)
  }
  const values = optionValues(option)
  if (values.length > 0 && !values.includes(value)) {
    const shown = values.slice(0, 20).join(', ')
    const suffix = values.length > 20 ? `, … (${String(values.length)} total)` : ''
    throw new AcpError('configuration', `"${value}" is not offered by "${option.id}"; available values: ${shown}${suffix}`)
  }
}

/** Never inherit an unknown current mode or select the first advertised permission level. */
function safeModeFallback(preferred: PresetMode, values: readonly string[]): AcpModeFallback {
  if (preferred === 'auto') {
    if (values.includes('default')) return { preferred, selected: 'default' }
  } else {
    if (values.includes('workspace-write')) return { preferred, selected: 'workspace-write' }
    if (values.includes('read-only')) return { preferred, selected: 'read-only' }
  }
  const offered = values.length === 0 ? 'none' : truncateSafe(values.slice(0, 20).join(', '), 256)
  throw new AcpError('configuration', `Preset mode "${preferred}" is unavailable and no safe fallback was offered. `
    + `Available modes: ${offered}. Review the agent settings and choose an available sessionOptions.mode or remove presetMode.`)
}

/**
 * Negotiate model, effort, and profile `sessionOptions` in deterministic order
 * and verify every requested option retained its value in the final snapshot.
 */
export async function negotiateSessionOptions<T extends NegotiableConfigOption>(
  spec: NegotiateSessionOptionsSpec<T>,
): Promise<AcpModeFallback | undefined> {
  const selections: { readonly id: string; readonly value: AcpConfigValue }[] = []
  const modelOption = findOption(spec.getOptions(), spec.modelConfigId, 'model', ['model'])
  const effortOption = () => findOption(
    spec.getOptions(),
    spec.effortConfigId,
    'thought_level',
    ['reasoning_effort', 'effort', 'thought_level'],
  )
  // Only promote an ordinary model setting when a dedicated effort depends on it.
  // The other ordinary settings keep their profile order. Dedicated fields still own their ids.
  const extraOptions = new Map(Object.entries(spec.sessionOptions ?? {}))
  const modelValue = spec.model ?? (spec.effort !== undefined && modelOption && modelOption.id !== effortOption()?.id
    ? extraOptions.get(modelOption.id)
    : undefined)

  const select = async (option: T, value: AcpConfigValue): Promise<void> => {
    validateConfigOptionValue(option, value)
    selections.push({ id: option.id, value })
    await spec.applyOption(option, value)
  }

  if (modelValue !== undefined) {
    if (modelOption === undefined) {
      throw new AcpError('configuration', spec.modelConfigId === undefined
        ? 'profile does not expose a model option; pin the model in its command or args'
        : `configured modelConfigId "${spec.modelConfigId}" is not advertised by this agent`)
    }
    await select(modelOption, modelValue)
  }

  if (spec.effort !== undefined) {
    const option = effortOption()
    if (option === undefined) {
      throw new AcpError('configuration', spec.effortConfigId === undefined
        ? 'profile does not expose a reasoning-level option'
        : `configured effortConfigId "${spec.effortConfigId}" is not advertised by this agent`)
    }
    await select(option, spec.effort)
  }

  for (const [id, value] of extraOptions) {
    if (selections.some(selection => selection.id === id)) continue
    const current = spec.getOptions()
    const option = current.find(entry => entry.id === id)
    if (option === undefined) {
      const available = current.map(entry => entry.id).join(', ')
      throw new AcpError(
        'configuration',
        available === ''
          ? `this agent does not advertise any session options (requested "${id}")`
          : `this agent does not advertise a "${id}" session option; available: ${available}`,
      )
    }
    await select(option, value)
  }

  // Read capabilities after the other options have settled. An explicit mode is always strict,
  // including when the user entered exactly the same string as the preset preference.
  let fallback: AcpModeFallback | undefined
  if (spec.presetMode !== undefined && !extraOptions.has('mode')) {
    const mode = findOption(spec.getOptions(), undefined, 'mode', ['mode'])
    if (mode === undefined) {
      throw new AcpError('configuration', `Preset mode "${spec.presetMode}" is unavailable. The agent did not advertise a mode selector. `
        + 'Review the agent defaults before removing presetMode. Set sessionOptions.mode only for agents offering that option.')
    }
    if (!selections.some(selection => selection.id === mode.id)) {
      const values = optionValues(mode)
      if (!values.includes(spec.presetMode)) fallback = safeModeFallback(spec.presetMode, values)
      await select(mode, fallback?.selected ?? spec.presetMode)
    }
  }

  const finalOptions = spec.getOptions()
  for (const { id, value } of selections) {
    const actual = finalOptions.find(option => option.id === id)
    if (actual?.currentValue === value) continue
    const reported = actual === undefined
      ? 'not advertised'
      : typeof actual.currentValue === 'string' || typeof actual.currentValue === 'boolean'
        ? `"${String(actual.currentValue)}"`
        : 'no select value reported'
    throw new AcpError('configuration', `session option "${id}" requested "${String(value)}", final state: ${reported}`)
  }
  return fallback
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
  private partialLineBytes = 0
  private closed = false

  constructor(
    private readonly stdin: Writable,
    private readonly stdout: Readable,
    private readonly onNotification: (method: string, params: unknown) => void,
    private readonly onRequest: (method: string, params: unknown, respond: Respond, id: JsonRpcId) => void,
    private readonly onClose?: (error: Error) => void,
    private readonly onDiagnostic?: (message: string) => void,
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
      const segment = chunk.slice(start, end)
      if (this.partialLineBytes + Buffer.byteLength(segment, 'utf8') > MAX_LINE_BYTES) {
        this.close(new AcpError('process', 'the agent wrote an oversized ACP protocol line'))
        return
      }
      const line = this.partialLine + segment
      this.partialLine = ''
      this.partialLineBytes = 0
      this.handleLine(line)
      if (this.closed) return
      start = end + 1
    }
    const tail = chunk.slice(start)
    this.partialLineBytes += Buffer.byteLength(tail, 'utf8')
    if (this.partialLineBytes > MAX_LINE_BYTES) {
      this.close(new AcpError('process', 'the agent wrote an oversized ACP protocol line'))
      return
    }
    this.partialLine += tail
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
  request(
    method: string,
    params: unknown,
    onResult?: (result: unknown) => void,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed || !this.stdin.writable) return Promise.reject(new AcpError('process', 'the ACP connection is closed'))
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error
        ? signal.reason
        : new AcpError('process', `ACP request "${method}" was cancelled`))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        const entry = this.pending.get(id)
        if (entry === undefined) return
        this.pending.delete(id)
        if (this.isOpen && method !== 'initialize') {
          this.notify('$/cancel_request', { requestId: id })
        }
        entry.reject(signal?.reason instanceof Error
          ? signal.reason
          : new AcpError('process', `ACP request "${method}" was cancelled`))
      }
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort)
      }
      this.pending.set(id, {
        method,
        resolve(result) {
          cleanup()
          try {
            onResult?.(result)
            resolve(result)
          } catch (error) {
            reject(error)
          }
        },
        reject(error) {
          cleanup()
          reject(error)
        },
        cleanup,
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        this.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      } catch (error) {
        this.pending.delete(id)
        cleanup()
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
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          const diagnostic = `acp-agents: ACP notification handler "${message.method}" failed: ${detail}`
          if (this.onDiagnostic !== undefined) this.onDiagnostic(diagnostic)
          else console.warn(diagnostic)
        }
        return
      }
      if (!isJsonRpcId(message.id)) return
      const { id, method, params } = message
      let answered = false
      const respond: Respond = (outcome) => {
        if (answered) return false
        answered = true
        return this.respond(id, outcome)
      }
      try {
        this.onRequest(method, params, respond, id)
      } catch {
        respond({ error: { code: -32603, message: 'client request handler failed' } })
      }
      return
    }

    if (typeof message.id !== 'number') return
    const pending = this.pending.get(message.id)
    if (pending === undefined) return
    this.pending.delete(message.id)
    if ('error' in message && message.error !== undefined) {
      if (isRecord(message.error) && typeof message.error.code === 'number' && Number.isFinite(message.error.code)) {
        pending.reject(new AcpRpcError(
          message.error.code,
          typeof message.error.message === 'string' ? message.error.message : 'ACP error',
        ))
        return
      }
      pending.reject(new AcpError('process', 'the agent returned a malformed JSON-RPC error payload'))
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
  readonly mode?: 'kill' | 'detach'
  readonly onDiagnostic?: (message: string) => void
  readonly escalate?: () => void
}

/**
 * The EOF-first teardown ladder shared by one-shot and persistent ACP runs:
 * allow a cancelled turn's final permission replies, close stdin so a
 * cooperative agent exits cleanly, and in `kill` mode verify the whole managed
 * range quiesced, escalating with `terminate()` if needed. In `detach` mode,
 * waits up to `disposeEofGraceMs` for the direct bridge child to exit after
 * stdin EOF without terminating or failing when an external daemon stays alive.
 */
export async function teardownChildProcess(spec: TeardownSpec): Promise<void> {
  const mode = spec.mode ?? 'kill'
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
    if (mode === 'detach') {
      if (!directExited) {
        spec.onDiagnostic?.('ACP bridge child did not exit on stdin EOF within grace period; detached without termination')
      }
      return
    }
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
