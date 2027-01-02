/**
 * Long-lived ACP v1 client process for interactive multi-turn sessions.
 *
 * Built on the shared `acp-core` transport and teardown ladder: validates
 * `protocolVersion === 1`, classifies `subprocess` errors, extracts `authMethods`
 * login hints, preserves grouped `configOptions`, enforces strict `session/load`
 * context resume (with history-replay suppression and no silent `session/new`
 * fallback), and enforces safe prompt-timeout cancellation.
 *
 * @module @miorin/dsh-acp-agents/acp-session
 */

import { randomUUID } from 'node:crypto'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import {
  AcpCleanupError,
  AcpConnection,
  ACP_STEERING_METHOD,
  AcpError,
  AcpRpcError,
  authRequiredHint,
  awaitStartup,
  buildSetConfigOptionParams,
  classifySpawnError,
  contentBlockText,
  formatStartupRpcError,
  IMAGE_PROMPT_UNSUPPORTED_MESSAGE,
  initializeAcpConnection,
  isRecord,
  negotiateSessionOptions,
  normalizeAdditionalDirectories,
  parseConfigOptionEntries,
  parseExternalSessionList,
  parseSessionModeState,
  serializeMcpServersForAgent,
  spawnAcpChild,
  synthesizeModeConfigOption,
  teardownChildProcess,
  toNormalizedConfigOption,
  toRawConfigOption,
  truncateSafe,
  validateConfigOptionValue,
  waitWithin,
  type AcpConfigOption as RawAcpConfigOption,
  type AcpConfigOptionEntry,
  type AcpFailureStage,
  type AcpMcpCapabilities,
  type AcpPromptCapabilities,
  type AcpSessionCapabilities,
  type AcpSteerResult,
  type JsonRpcId,
  type Respond,
} from './acp-core.js'
import { scheduleLongTimeout } from './deadline.js'
import { findOption, modelOptions } from './model-catalog.js'
import type { PresetMode } from './config.js'
import {
  parseFormElicitationRequest,
  type AcpElicitationResponse,
  type ParsedFormElicitation,
} from './elicitation.js'
import type {
  AcpConfigOption,
  AcpConfigValue,
  AcpExternalSessionListResult,
  AcpModeFallback,
  AcpMcpServerConfig,
  AcpPermissionOption,
  AcpToolDiff,
  AcpToolLocation,
} from './session-protocol.js'

const INITIALIZE_TIMEOUT_MS = 60_000
const TOOL_OUTPUT_LIMIT = 16_000
const TOOL_DETAIL_LIMIT = 16_000
const RAW_INPUT_LIMIT = 16_000
const DIFF_TEXT_LIMIT = 64_000
const DIFF_TOTAL_LIMIT = 200_000
const MAX_DIFFS_PER_TOOL = 20

/** Thrown when `resumeSessionId` is requested on an ACP agent that does not advertise `session/resume` or `loadSession`. */
export class AcpResumeUnsupportedError extends AcpError {
  constructor(message: string) {
    super('session', message)
    this.name = 'AcpResumeUnsupportedError'
  }
}

/** Minimal launch configuration for short-lived `session/list` and `session/delete` RPCs. */
export interface AcpLifecycleRpcLaunch {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  readonly disposeEofGraceMs: number
  readonly disposeGraceMs: number
  readonly teardownMode?: 'kill' | 'detach'
  readonly startupTimeoutMs?: number | null
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  readonly onDiagnostic?: (message: string) => void
}

/** One pending permission request as the session manager sees it. */
export interface AcpPermissionRequest {
  readonly requestId: string
  readonly toolCallId?: string
  readonly title: string
  readonly toolKind?: string
  readonly command?: string
  readonly diffs?: readonly AcpToolDiff[]
  readonly detail?: string
  readonly options: readonly AcpPermissionOption[]
}

/** The user's answer to one permission request. */
export type AcpPermissionAnswer =
  | { readonly outcome: 'selected'; readonly optionId: string }
  | { readonly outcome: 'cancelled' }

/** One pending ACP v1 form-elicitation request as the session manager sees it. */
export interface AcpElicitationRequest {
  readonly requestId: string
  readonly toolCallId?: string
  readonly parsed: ParsedFormElicitation
}

/** The client's answer to one ACP v1 form-elicitation request. */
export type AcpElicitationAnswer = AcpElicitationResponse

/** Callbacks the session manager supplies. */
export interface AcpSessionCallbacks {
  /** Receives live `session/update` notifications after startup/load completes. */
  onUpdate(update: Record<string, unknown>, meta?: Record<string, unknown>): void
  /** Optional observer for non-`session/update` JSON-RPC notifications after startup/load completes. */
  onNotification?(method: string, params: unknown): void
  /** Registers a live permission request for an answer, or returns false to cancel it. */
  onPermission(request: AcpPermissionRequest): boolean
  /** Called when the agent cancels a pending permission request via `$/cancel_request`. */
  onPermissionCancelled?(requestId: string): void
  /** Registers a live form-elicitation request for an answer, or returns false to cancel it. */
  onElicitation?(request: AcpElicitationRequest): boolean
  /** Called when the agent cancels a pending form-elicitation request via `$/cancel_request`. */
  onElicitationCancelled?(requestId: string): void
  /** Called once when the child exits unexpectedly or the ACP stream fails. */
  onExit(error: AcpError): void
  /** Optional observer for unexpected direct child exit before disposal. */
  onUnexpectedProcessExit?: (info: { readonly exitCode?: number | null; readonly error?: unknown }) => void
}

/** Everything needed to launch one interactive session process. */
export interface AcpSessionLaunch {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  readonly disposeEofGraceMs: number
  readonly disposeGraceMs: number
  /** Child process teardown mode; defaults to `kill`. */
  readonly teardownMode?: 'kill' | 'detach'
  /** Per-RPC startup timeout in ms; omit for 60s default, or pass `null` when caller `signal` owns the deadline. */
  readonly startupTimeoutMs?: number | null
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  readonly resumeSessionId?: string
  /** History handling when resuming: `'suppress'` prefers `session/resume`; `'replay'` prefers `session/load`. */
  readonly resumeHistoryMode?: 'suppress' | 'replay'
  /** Receives `session/update` notifications replayed during `session/load` when `resumeHistoryMode === 'replay'`. */
  readonly onReplayUpdate?: (update: Record<string, unknown>) => void
  /** Previously established session config options to restore after `session/resume` or `session/load`. */
  readonly restoreConfigOptions?: readonly AcpConfigOption[]
  /** Effective MCP servers passed on `session/new`, `session/resume`, and `session/load`. */
  readonly mcpServers?: readonly AcpMcpServerConfig[]
  /** Additional workspace root directories passed when the agent advertises `sessionCapabilities.additionalDirectories`. */
  readonly additionalDirectories?: readonly string[]
  /** When true, fail startup if `additionalDirectories` are supplied but the agent does not advertise support. */
  readonly additionalDirectoriesRequired?: boolean
  readonly model?: string
  readonly effort?: string
  /** Best-effort remembered interactive model; takes precedence over `model` when offered, skipping cleanly if stale. */
  readonly preferredModel?: string
  /** Best-effort remembered interactive effort; takes precedence over `effort` when offered, skipping cleanly if stale. */
  readonly preferredEffort?: string
  /** Explicit Hero draft options (`mode` strict, extra options best-effort) applied after profile defaults on new sessions. */
  readonly preferredOptions?: Readonly<Record<string, AcpConfigValue>>
  readonly modelConfigId?: string
  readonly effortConfigId?: string
  readonly sessionOptions?: Readonly<Record<string, AcpConfigValue>>
  readonly presetMode?: PresetMode
  /** Invoked when a remembered `preferredModel` or `preferredEffort` is absent, unsupported, or rejected on startup. */
  readonly onStalePreference?: (field: 'model' | 'effort', value: string, reason: string) => void
  /** Require `session/set_config_option` to return an explicit `configOptions` snapshot and validate raw options. */
  readonly strictConfigReceipt?: boolean
  /** Only attach auth-method login hints on `session` stage RPC rejections during startup. */
  readonly authHintOnSessionStageOnly?: boolean
  /** Defer incoming permission requests to a microtask so synchronous caller aborts settle as cancelled. */
  readonly deferPermissionMicrotask?: boolean
  /** Advertise `clientCapabilities.elicitation.form: {}` (interactive sessions only; keep false for one-shot delegation). */
  readonly enableFormElicitation?: boolean
  /** Customize cancellation errors raised during startup. */
  readonly classifyStartupAbort?: (stage: AcpFailureStage) => Error
  /** Customize startup error wrapping when rollback teardown itself fails. */
  readonly wrapStartupError?: (primary: Error, cleanupError: unknown) => Error
  readonly onDiagnostic?: (message: string) => void
}

/** Structured fields extracted from an ACP `tool_call`, `tool_call_update`, or `permission.toolCall`. */
export interface ExtractedToolFields {
  readonly title?: string
  readonly toolName?: string
  readonly truncated?: boolean
  readonly toolKind?: string
  readonly command?: string
  readonly output?: string
  readonly exitCode?: number | null
  readonly diffs?: readonly AcpToolDiff[]
  readonly locations?: readonly AcpToolLocation[]
  readonly rawInput?: unknown
  readonly detail?: string
}

function commandOf(rawInput: unknown): string | undefined {
  if (!isRecord(rawInput)) return undefined
  for (const key of ['command', 'CommandLine', 'cmd']) {
    const val = rawInput[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
  }
  if (Array.isArray(rawInput.command) && rawInput.command.every((item): item is string => typeof item === 'string')) {
    const cmd = rawInput.command
    if (
      cmd.length === 3
      && (cmd[1] === '-c' || cmd[1] === '-lc')
      && /^(?:.*[/\\])?(?:ba|z|da|a|k)?sh(?:\.exe)?$/i.test(cmd[0]!)
      && cmd[2]!.trim() !== ''
    ) {
      return cmd[2]!.trim()
    }
    const joined = cmd.join(' ').trim()
    if (joined !== '') return joined
  }
  if (Array.isArray(rawInput.argv) && rawInput.argv.every(item => typeof item === 'string')) {
    const joined = rawInput.argv.join(' ').trim()
    if (joined !== '') return joined
  }
  return undefined
}

function boundJsonValue(value: unknown, preview: (text: string, limit: number) => string): unknown {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') return undefined
  try {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) return undefined
    if (encoded.length <= RAW_INPUT_LIMIT) return value
    return { preview: preview(encoded, RAW_INPUT_LIMIT) }
  } catch {
    return undefined
  }
}

/** Extract diffs, command/output, locations, rawInput, and fallback detail from an ACP tool payload. */
export function extractToolFields(payload: Record<string, unknown>): ExtractedToolFields {
  const title = typeof payload.title === 'string' && payload.title.trim() !== '' ? payload.title : undefined
  const directName = typeof payload.name === 'string' && payload.name.trim() !== '' ? payload.name.trim() : undefined
  const meta = isRecord(payload._meta) ? payload._meta : undefined
  const metaToolName = meta !== undefined && typeof meta.toolName === 'string' && meta.toolName.trim() !== ''
    ? meta.toolName.trim()
    : undefined
  const claudeMeta = meta !== undefined && isRecord(meta.claudeCode) ? meta.claudeCode : undefined
  const claudeToolName = claudeMeta !== undefined && typeof claudeMeta.toolName === 'string' && claudeMeta.toolName.trim() !== ''
    ? claudeMeta.toolName.trim()
    : undefined
  const toolName = directName ?? metaToolName ?? claudeToolName
  const toolKind = typeof payload.kind === 'string' && payload.kind.trim() !== '' ? payload.kind : undefined

  const diffs: AcpToolDiff[] = []
  let diffChars = 0
  let truncated = false
  function preview(text: string, limit: number): string {
    if (text.length > limit) truncated = true
    return truncateSafe(text, limit)
  }
  const textParts: string[] = []
  let output: string | undefined
  let exitCode: number | null | undefined

  if (Array.isArray(payload.content)) {
    for (const block of payload.content) {
      if (!isRecord(block)) continue
      if (block.type === 'diff' && typeof block.path === 'string' && typeof block.newText === 'string') {
        if (diffs.length < MAX_DIFFS_PER_TOOL && diffChars < DIFF_TOTAL_LIMIT) {
          const perOld = Math.min(DIFF_TEXT_LIMIT, Math.max(1_024, DIFF_TOTAL_LIMIT - diffChars))
          const oldText = typeof block.oldText === 'string' ? preview(block.oldText, perOld) : null
          const perNew = Math.min(DIFF_TEXT_LIMIT, Math.max(1_024, DIFF_TOTAL_LIMIT - diffChars - (oldText?.length ?? 0)))
          const newText = preview(block.newText, perNew)
          diffChars += (oldText?.length ?? 0) + newText.length
          diffs.push({ path: block.path, oldText, newText })
        } else {
          truncated = true
        }
      } else if (block.type === 'content' && isRecord(block.content)) {
        const text = contentBlockText(block.content, true)
        if (text !== undefined && text !== '') textParts.push(text)
      } else if (block.type === 'terminal') {
        if (typeof block.output === 'string' && block.output !== '') {
          output = output === undefined ? block.output : `${output}\n${block.output}`
        }
        if (typeof block.exitCode === 'number' || block.exitCode === null) {
          exitCode = block.exitCode
        }
      }
    }
  }

  const rawInput = boundJsonValue(payload.rawInput, preview)
  let command = commandOf(payload.rawInput)

  if (isRecord(payload.rawOutput)) {
    if (typeof payload.rawOutput.stdout === 'string' && payload.rawOutput.stdout !== '') {
      output = output === undefined ? payload.rawOutput.stdout : `${output}\n${payload.rawOutput.stdout}`
    }
    if (typeof payload.rawOutput.stderr === 'string' && payload.rawOutput.stderr !== '') {
      output = output === undefined ? payload.rawOutput.stderr : `${output}\n${payload.rawOutput.stderr}`
    }
    if (output === undefined && typeof payload.rawOutput.output === 'string' && payload.rawOutput.output !== '') {
      output = payload.rawOutput.output
    }
    if (exitCode === undefined && (typeof payload.rawOutput.exitCode === 'number' || payload.rawOutput.exitCode === null)) {
      exitCode = payload.rawOutput.exitCode
    }
  } else if (typeof payload.rawOutput === 'string' && payload.rawOutput !== '') {
    if (toolKind === 'execute' && output === undefined) output = payload.rawOutput
    else textParts.push(payload.rawOutput)
  }

  if (command === undefined && toolKind === 'execute' && title !== undefined) {
    command = title
  }

  let locations: AcpToolLocation[] | undefined
  if (Array.isArray(payload.locations)) {
    const parsed = payload.locations.flatMap(item => {
      if (!isRecord(item) || typeof item.path !== 'string' || item.path === '') return []
      return [{
        path: item.path,
        ...typeof item.line === 'number' && Number.isInteger(item.line) ? { line: item.line } : {},
      }]
    })
    if (parsed.length > 0) locations = parsed
  }

  if (output === undefined && toolKind === 'execute' && textParts.length > 0) {
    output = textParts.join('\n')
    textParts.length = 0
  }

  const boundedOutput = output === undefined ? undefined : preview(output, TOOL_OUTPUT_LIMIT)
  const detail = textParts.length > 0 ? preview(textParts.join('\n'), TOOL_DETAIL_LIMIT) : undefined

  return {
    ...truncated ? { truncated } : {},
    ...title === undefined ? {} : { title },
    ...toolName === undefined ? {} : { toolName },
    ...toolKind === undefined ? {} : { toolKind },
    ...command === undefined ? {} : { command },
    ...boundedOutput === undefined ? {} : { output: boundedOutput },
    ...exitCode === undefined ? {} : { exitCode },
    ...diffs.length > 0 ? { diffs } : {},
    ...locations === undefined ? {} : { locations },
    ...rawInput === undefined ? {} : { rawInput },
    ...detail === undefined ? {} : { detail },
  }
}

function readPermissionOptions(params: Record<string, unknown>): AcpPermissionOption[] {
  const options = Array.isArray(params.options) ? params.options : []
  const read: AcpPermissionOption[] = []
  for (const option of options) {
    if (!isRecord(option) || typeof option.optionId !== 'string') continue
    read.push({
      optionId: option.optionId,
      name: typeof option.name === 'string' && option.name !== '' ? option.name : option.optionId,
      kind: typeof option.kind === 'string' ? option.kind : 'unknown',
    })
  }
  return read
}

function cloneConfigOption(option: AcpConfigOption): AcpConfigOption {
  return {
    id: option.id,
    name: option.name,
    ...option.description === undefined ? {} : { description: option.description },
    ...option.category === undefined ? {} : { category: option.category },
    type: option.type,
    currentValue: option.currentValue,
    ...option.options === undefined ? {} : { options: option.options.map(choice => ({ ...choice })) },
    ...option.groups === undefined ? {} : {
      groups: option.groups.map(group => ({
        ...group.group === undefined ? {} : { group: group.group },
        name: group.name,
        options: group.options.map(choice => ({ ...choice })),
      })),
    },
  }
}

function toOptionEntry(option: AcpConfigOption): AcpConfigOptionEntry {
  const cloned = cloneConfigOption(option)
  return {
    ...cloned,
    rawName: cloned.name,
    rawType: cloned.type,
    rawCurrentValue: cloned.currentValue,
    ...cloned.options === undefined ? {} : { rawOptions: cloned.options },
  }
}

export function modeFallbackMessage({ preferred, selected }: AcpModeFallback): string {
  return `ACP preset mode "${preferred}" is unavailable. Using "${selected}" for this session.`
}

function isModeConfigOption(option: { readonly id: string; readonly category?: string }): boolean {
  return option.id === 'mode' || option.category === 'mode'
}

function hasModeConfigOption(options: readonly { readonly id: string; readonly category?: string }[]): boolean {
  return options.some(isModeConfigOption)
}

function mergeTopLevelModes(
  rawModes: unknown,
  currentEntries: AcpConfigOptionEntry[],
): { entries: AcpConfigOptionEntry[]; usingTopLevelModes: boolean } | undefined {
  const modeState = parseSessionModeState(rawModes)
  if (modeState === undefined || hasModeConfigOption(currentEntries)) return undefined
  const synth = toOptionEntry(synthesizeModeConfigOption(modeState))
  return {
    entries: [...currentEntries, synth],
    usingTopLevelModes: true,
  }
}

type ModelIds = Pick<AcpSessionLaunch, 'modelConfigId' | 'effortConfigId'>

// A missing raw currentValue normalizes to an empty string, also a valid explicit effort.
function optionMismatch(
  entries: readonly AcpConfigOptionEntry[], id: string, value: AcpConfigValue, selection: boolean,
): string | undefined {
  const actual = entries.find(option => option.id === id)
  const current = selection ? actual?.rawCurrentValue : actual?.currentValue
  if (current === value) return undefined
  const reported = actual === undefined ? 'not advertised'
    : typeof current === 'string' || typeof current === 'boolean' ? JSON.stringify(current) : 'no value reported'
  return `session option "${id}" requested "${String(value)}", final state: ${reported}`
}

function mergeOptions(next: AcpConfigOptionEntry[], previous: AcpConfigOptionEntry[], topLevel: boolean) {
  const mode = topLevel && !hasModeConfigOption(next) ? previous.find(isModeConfigOption) : undefined
  return { entries: mode ? [...next, mode] : next, usingTopLevelModes: mode !== undefined }
}

/**
 * Order saved config options for post-`session/load` restoration:
 * model -> effort -> other options -> mode (permission mode last so earlier
 * changes such as model switches cannot clobber it).
 */
function orderDesiredRestoreOptions(
  saved: readonly AcpConfigOption[],
  launch: Pick<AcpSessionLaunch, 'modelConfigId' | 'effortConfigId'>,
): readonly { readonly id: string; readonly value: AcpConfigValue }[] {
  const ordered: { readonly id: string; readonly value: AcpConfigValue }[] = []
  const seen = new Set<string>()
  const push = (option: AcpConfigOption | undefined): void => {
    if (option === undefined || seen.has(option.id)) return
    seen.add(option.id)
    ordered.push({ id: option.id, value: option.currentValue })
  }
  const fields = modelOptions(saved, launch)
  push(fields.model)
  push(fields.effort)
  for (const option of saved) {
    if (!isModeConfigOption(option)) push(option)
  }
  for (const option of saved) {
    if (isModeConfigOption(option)) push(option)
  }
  return ordered
}

/**
 * Fallback desired defaults when resuming a legacy record that had no saved
 * `configOptions` snapshot.
 */
function legacyResumeProfileDefaults(
  liveOptions: readonly AcpConfigOption[],
  launch: Pick<AcpSessionLaunch, 'model' | 'effort' | 'modelConfigId' | 'effortConfigId' | 'sessionOptions'>,
): readonly { readonly id: string; readonly value: AcpConfigValue }[] {
  const ordered: { readonly id: string; readonly value: AcpConfigValue }[] = []
  const seen = new Set<string>()
  const push = (id: string | undefined, value: AcpConfigValue | undefined): void => {
    if (id === undefined || value === undefined || seen.has(id)) return
    seen.add(id)
    ordered.push({ id, value })
  }
  const { model, effort } = modelOptions(liveOptions, launch)
  push(model?.id, launch.model)
  push(effort?.id, launch.effort)
  const extraEntries = Object.entries(launch.sessionOptions ?? {})
  for (const [id, value] of extraEntries) {
    const live = liveOptions.find(option => option.id === id)
    if (live !== undefined && !isModeConfigOption(live)) push(id, value)
  }
  for (const [id, value] of extraEntries) {
    const live = liveOptions.find(option => option.id === id)
    if (live !== undefined && isModeConfigOption(live)) push(id, value)
  }
  return ordered
}

function formatTimeoutDuration(ms: number): string {
  return ms >= 1_000 ? `${String(Math.round(ms / 1000))}s` : `${String(ms)}ms`
}

function startupBudgetSignal(
  outer: AbortSignal,
  stage: AcpFailureStage,
  timeoutMs = INITIALIZE_TIMEOUT_MS,
): { readonly signal: AbortSignal; reasonOf(): AcpError; cleanup(): void } {
  const controller = new AbortController()
  let timedOut = false
  const onOuter = (): void => {
    controller.abort(new AcpError(stage, 'ACP session startup was cancelled'))
  }
  if (outer.aborted) onOuter()
  else outer.addEventListener('abort', onOuter, { once: true })

  const clearTimer = scheduleLongTimeout(() => {
    timedOut = true
    controller.abort(new AcpError(stage, `ACP ${stage} timed out after ${formatTimeoutDuration(timeoutMs)}`))
  }, timeoutMs)

  return {
    signal: controller.signal,
    reasonOf() {
      if (timedOut) return new AcpError(stage, `ACP ${stage} timed out after ${formatTimeoutDuration(timeoutMs)}`)
      return new AcpError(stage, 'ACP session startup was cancelled')
    },
    cleanup() {
      clearTimer()
      outer.removeEventListener('abort', onOuter)
    },
  }
}

const MAX_CACHED_TOOL_CALLS = 512

function mergeExtractedToolFields(
  base: ExtractedToolFields | undefined,
  patch: ExtractedToolFields | undefined,
): ExtractedToolFields | undefined {
  if (base === undefined && patch === undefined) return undefined
  if (base === undefined) return patch
  if (patch === undefined) return base
  const mergedDiffs = patch.diffs ?? base.diffs
  const mergedLocations = patch.locations ?? base.locations
  const truncated = base.truncated === true || patch.truncated === true
  const title = patch.title ?? base.title
  const toolName = patch.toolName ?? base.toolName
  const toolKind = patch.toolKind ?? base.toolKind
  const command = patch.command ?? base.command
  const output = patch.output ?? base.output
  const exitCode = patch.exitCode !== undefined ? patch.exitCode : base.exitCode
  const rawInput = patch.rawInput !== undefined ? patch.rawInput : base.rawInput
  const detail = patch.detail ?? base.detail
  return {
    ...truncated ? { truncated: true } : {},
    ...title === undefined ? {} : { title },
    ...toolName === undefined ? {} : { toolName },
    ...toolKind === undefined ? {} : { toolKind },
    ...command === undefined ? {} : { command },
    ...output === undefined ? {} : { output },
    ...exitCode === undefined ? {} : { exitCode },
    ...mergedDiffs === undefined ? {} : { diffs: mergedDiffs.map(diff => ({ ...diff })) },
    ...mergedLocations === undefined ? {} : { locations: mergedLocations.map(loc => ({ ...loc })) },
    ...rawInput === undefined ? {} : { rawInput },
    ...detail === undefined ? {} : { detail },
  }
}

/** A live ACP child process bound to one interactive conversation. */
export class AcpSessionProcess {
  private readonly permissions = new Map<string, (answer: AcpPermissionAnswer) => boolean>()
  private readonly elicitations = new Map<string, (answer: AcpElicitationAnswer) => boolean>()
  private readonly inboundByRpcId = new Map<JsonRpcId, {
    readonly kind: 'permission' | 'elicitation'
    readonly requestId: string
    readonly cancelRpc: () => void
  }>()
  private readonly rpcIdByRequestId = new Map<string, JsonRpcId>()
  private readonly toolCalls = new Map<string, ExtractedToolFields>()
  private disposal: Promise<void> | undefined
  private failed = false
  private running = false
  private cancelSent = false
  private remoteDeleted = false
  private usingTopLevelModes = false
  private currentPrompt: Promise<unknown> | undefined
  private optionEntries: AcpConfigOptionEntry[] = []

  private constructor(
    private readonly child: SubprocessHandle,
    private readonly connection: AcpConnection,
    private readonly processExit: Promise<void>,
    private readonly callbacks: AcpSessionCallbacks,
    readonly sessionId: string,
    readonly resumed: boolean,
    readonly canLoadSession: boolean,
    readonly canLoadTranscript: boolean,
    readonly canResumeSession: boolean,
    readonly canCloseSession: boolean,
    readonly canDeleteSession: boolean,
    readonly canListSessions: boolean,
    readonly canSteer: boolean,
    readonly promptCapabilities: AcpPromptCapabilities,
    readonly mcpCapabilities: AcpMcpCapabilities,
    readonly sessionCapabilities: AcpSessionCapabilities,
    readonly authMethodNames: readonly string[],
    optionEntries: readonly AcpConfigOptionEntry[],
    usingTopLevelModes: boolean,
    private readonly initialFallback: AcpModeFallback | undefined,
    readonly legacyModelId: string | undefined,
    private readonly disposeEofGraceMs: number,
    private readonly disposeGraceMs: number,
    private readonly teardownMode: 'kill' | 'detach',
    private readonly rpcTimeoutMs: number,
    private readonly modelIds: ModelIds,
    private readonly onDiagnostic?: (message: string) => void,
    /** Startup only. The manager owns subsequent repairs and conflict state. */
    readonly modelConfigConflict?: string,
    /** Snapshot captured right before applying per-session Hero `preferredOptions`. */
    readonly baselineConfigOptions?: readonly AcpConfigOption[],
  ) {
    this.optionEntries = [...optionEntries]
    this.usingTopLevelModes = usingTopLevelModes
  }

  /** Run a short-lived ACP subprocess for one pre-session lifecycle RPC (`session/list` or `session/delete`). */
  private static async withLifecycleConnection<T>(
    launch: AcpLifecycleRpcLaunch,
    signal: AbortSignal,
    run: (ctx: {
      readonly connection: AcpConnection
      readonly runRpc: <R>(stage: AcpFailureStage, invoke: (rpcSignal: AbortSignal) => Promise<R>) => Promise<R>
      readonly sessionCapabilities: AcpSessionCapabilities
      readonly authMethodNames: readonly string[]
    }) => Promise<T>,
  ): Promise<T> {
    if (signal.aborted) throw new AcpError('spawn', 'ACP lifecycle request was cancelled')
    const { child, stdin, stdout } = await spawnAcpChild({
      signal,
      command: launch.command,
      args: launch.args,
      cwd: launch.cwd,
      env: launch.env,
      disposeGraceMs: launch.disposeGraceMs,
      spawn: launch.spawn,
    })
    let startupCancelled = false
    const connection = new AcpConnection(
      stdin,
      stdout,
      () => {},
      (_method, _params, respond) => {
        respond({ error: { code: -32601, message: 'unsupported client method' } })
      },
      undefined,
      launch.onDiagnostic,
    )
    const processExit = child.done.then(
      (outcome) => {
        connection.close(new AcpError('process', `ACP agent exited (code ${String(outcome.exitCode ?? 'none')})`))
      },
      (error: unknown) => {
        connection.close(classifySpawnError(error, launch.command) ?? new AcpError('process', `the ACP agent "${launch.command}" failed`))
      },
    )
    const onAbort = (): void => {
      startupCancelled = true
      connection.close(new AcpError('session', 'ACP lifecycle request was cancelled'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const rpcTimeoutMs = launch.startupTimeoutMs === null
      ? INITIALIZE_TIMEOUT_MS
      : (launch.startupTimeoutMs ?? INITIALIZE_TIMEOUT_MS)
    const runRpc = async <R>(stage: AcpFailureStage, invoke: (rpcSignal: AbortSignal) => Promise<R>): Promise<R> => {
      if (launch.startupTimeoutMs === null) {
        return await awaitStartup(invoke(signal), signal, stage, 'ACP lifecycle request was cancelled')
      }
      const budget = startupBudgetSignal(signal, stage, rpcTimeoutMs)
      try {
        return await awaitStartup(invoke(budget.signal), budget.signal, stage, () => budget.reasonOf().message)
      } finally {
        budget.cleanup()
      }
    }
    try {
      const initialized = await initializeAcpConnection(connection, pending => runRpc('initialize', () => pending))
      return await run({
        connection,
        runRpc,
        sessionCapabilities: initialized.sessionCapabilities,
        authMethodNames: initialized.authMethodNames,
      })
    } catch (error) {
      if (startupCancelled || signal.aborted) {
        throw new AcpError('session', 'ACP lifecycle request was cancelled')
      }
      if (error instanceof AcpRpcError) {
        throw new AcpError('session', `ACP lifecycle RPC failed (code ${String(error.code)}${error.message ? `: ${error.message}` : ''})`)
      }
      throw error instanceof AcpError ? error : new AcpError('session', error instanceof Error ? error.message : String(error))
    } finally {
      signal.removeEventListener('abort', onAbort)
      await teardownChildProcess({
        child,
        connection,
        cancelSent: false,
        processExit,
        disposeEofGraceMs: launch.disposeEofGraceMs,
        disposeGraceMs: launch.disposeGraceMs,
        mode: launch.teardownMode ?? 'kill',
        onDiagnostic: launch.onDiagnostic,
      }).catch(cleanupError => {
        launch.onDiagnostic?.(`ACP lifecycle cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
      })
    }
  }

  /** List external sessions owned by an ACP agent via `session/list` using a short-lived subprocess. */
  static async listExternalSessions(
    launch: AcpLifecycleRpcLaunch,
    params: { readonly cwd?: string | null; readonly cursor?: string | null } | undefined,
    signal: AbortSignal,
  ): Promise<AcpExternalSessionListResult> {
    return await AcpSessionProcess.withLifecycleConnection(launch, signal, async ({ connection, runRpc, sessionCapabilities, authMethodNames }) => {
      if (!sessionCapabilities.list) {
        throw new AcpError('session', 'this ACP agent does not support session/list')
      }
      try {
        const result = await runRpc('session', rpcSignal => connection.request('session/list', {
          ...params?.cwd !== undefined && params.cwd !== null && params.cwd.trim() !== '' ? { cwd: params.cwd } : {},
          ...params?.cursor !== undefined && params.cursor !== null && params.cursor !== '' ? { cursor: params.cursor } : {},
        }, undefined, rpcSignal))
        return parseExternalSessionList(result)
      } catch (error) {
        if (error instanceof AcpRpcError) {
          const hint = authRequiredHint(error.code, authMethodNames)
          const detail = error.message.trim()
          throw new AcpError('session', `ACP session/list failed (code ${String(error.code)}${detail === '' ? '' : `: ${detail}`})${hint}`)
        }
        throw error
      }
    })
  }

  /** Delete one remote session via `session/delete` using a short-lived subprocess. */
  static async deleteExternalSession(
    launch: AcpLifecycleRpcLaunch,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<'deleted' | 'unsupported'> {
    return await AcpSessionProcess.withLifecycleConnection(launch, signal, async ({ connection, runRpc, sessionCapabilities, authMethodNames }) => {
      if (!sessionCapabilities.delete) return 'unsupported'
      try {
        await runRpc('session', rpcSignal => connection.request('session/delete', { sessionId }, undefined, rpcSignal))
        return 'deleted'
      } catch (error) {
        if (error instanceof AcpRpcError) {
          const hint = authRequiredHint(error.code, authMethodNames)
          const detail = error.message.trim()
          throw new AcpError('session', `ACP session/delete failed (code ${String(error.code)}${detail === '' ? '' : `: ${detail}`})${hint}`)
        }
        throw error
      }
    })
  }

  /**
   * Launch one profile, initialize v1, open or resume a session (`session/resume`
   * or `session/load`, or `session/new`), apply defaults when starting fresh,
   * and return the live process.
   */
  static async start(
    launch: AcpSessionLaunch,
    callbacks: AcpSessionCallbacks,
    signal: AbortSignal,
  ): Promise<AcpSessionProcess> {
    if (signal.aborted) {
      throw launch.classifyStartupAbort?.('spawn') ?? new AcpError('spawn', 'ACP session startup was cancelled')
    }

    const { child, stdin, stdout } = await spawnAcpChild({
      signal,
      classifyStartupAbort: launch.classifyStartupAbort,
      command: launch.command,
      args: launch.args,
      cwd: launch.cwd,
      env: launch.env,
      disposeGraceMs: launch.disposeGraceMs,
      spawn: launch.spawn,
    })

    let instance: AcpSessionProcess | undefined
    let activeSessionId: string | undefined
    let replayingHistory = false
    let pendingStartupUsageUpdate: { readonly update: Record<string, unknown>; readonly meta?: Record<string, unknown> } | undefined
    const replayMode = launch.resumeHistoryMode ?? 'suppress'
    let optionEntries: AcpConfigOptionEntry[] = []
    let receivedCatalog = false
    let usingTopLevelModes = false
    let legacyModelId: string | undefined
    let authMethodNames: readonly string[] = []
    let childFailure: unknown
    let startupStage: AcpFailureStage = 'initialize'
    let startupCancelled = false
    const strictReceipt = launch.strictConfigReceipt === true
    const deferPermissions = launch.deferPermissionMicrotask === true
    const preDispatchCancelled = new Map<JsonRpcId, () => void>()

    const connection = new AcpConnection(
      stdin,
      stdout,
      (method, params) => {
        if (method === '$/cancel_request') {
          const rawRequestId = isRecord(params) ? params.requestId : undefined
          if (typeof rawRequestId === 'string' || typeof rawRequestId === 'number') {
            const cancelPreDispatch = preDispatchCancelled.get(rawRequestId)
            if (cancelPreDispatch !== undefined) {
              preDispatchCancelled.delete(rawRequestId)
              cancelPreDispatch()
              return
            }
            instance?.handleCancelRequest(rawRequestId)
          }
          return
        }
        if (method !== 'session/update') {
          if (instance !== undefined && !replayingHistory) {
            if (!isRecord(params) || params.sessionId === undefined || params.sessionId === activeSessionId) {
              callbacks.onNotification?.(method, params)
            }
          }
          return
        }
        if (!isRecord(params) || !isRecord(params.update)) return
        if (activeSessionId === undefined || params.sessionId !== activeSessionId) return
        const update = params.update
        const topMeta = isRecord(params._meta) ? params._meta : undefined
        if (update.sessionUpdate === 'config_option_update') {
          const nextEntries = parseConfigOptionEntries(update.configOptions)
          if (nextEntries !== undefined) {
            receivedCatalog = true
            const merged = mergeOptions(nextEntries, instance?.optionEntries ?? optionEntries,
              instance?.usingTopLevelModes ?? usingTopLevelModes)
            optionEntries = merged.entries
            usingTopLevelModes = merged.usingTopLevelModes
            if (instance !== undefined) {
              instance.optionEntries = optionEntries
              instance.usingTopLevelModes = usingTopLevelModes
            }
          }
          if (instance !== undefined && !replayingHistory) callbacks.onUpdate(update, topMeta)
          return
        }
        if (update.sessionUpdate === 'current_mode_update') {
          const mode = typeof update.currentModeId === 'string' ? update.currentModeId : undefined
          if (mode !== undefined) {
            optionEntries = (instance?.optionEntries ?? optionEntries).map(entry => isModeConfigOption(entry)
              ? { ...entry, currentValue: mode, rawCurrentValue: mode }
              : entry)
            if (instance !== undefined) {
              instance.optionEntries = optionEntries
            }
          }
          if (instance !== undefined && !replayingHistory) callbacks.onUpdate(update, topMeta)
          return
        }
        if (replayingHistory) {
          if (replayMode === 'replay') launch.onReplayUpdate?.(update)
          return
        }
        if (instance !== undefined) {
          if (
            (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
            && typeof update.toolCallId === 'string'
            && update.toolCallId.trim() !== ''
          ) {
            instance.recordToolUpdate(update.toolCallId, update)
          }
          callbacks.onUpdate(update, topMeta)
        } else if (update.sessionUpdate === 'usage_update') {
          pendingStartupUsageUpdate = {
            update,
            ...topMeta === undefined ? {} : { meta: topMeta },
          }
        }
      },
      (method, params, respond, rpcId) => {
        const dispatch = (): void => {
          if (!connection.isOpen) return
          if (instance === undefined) {
            if (method === 'elicitation/create') {
              if (!isRecord(params)) {
                respond({ error: { code: -32602, message: 'invalid elicitation params' } })
              } else {
                respond({ result: { action: startupCancelled || signal.aborted ? 'cancel' : 'decline' } })
              }
            } else if (method === 'session/request_permission') {
              respond({ result: { outcome: { outcome: 'cancelled' } } })
            } else {
              respond({ error: { code: -32601, message: 'client is still starting' } })
            }
          } else {
            instance.handleRequest(method, params, respond, rpcId)
          }
        }
        if (deferPermissions) {
          preDispatchCancelled.set(rpcId, () => {
            respond({ error: { code: -32800, message: 'Request cancelled' } })
          })
          queueMicrotask(() => {
            if (!preDispatchCancelled.delete(rpcId)) return
            try {
              dispatch()
            } catch {
              respond({ error: { code: -32603, message: 'client request handler failed' } })
            }
          })
        } else {
          dispatch()
        }
      },
      (error) => {
        if (instance !== undefined) {
          instance.fail(error instanceof AcpError ? error : new AcpError('process', error.message))
        }
      },
      launch.onDiagnostic,
    )

    const processExit = child.done.then(
      (outcome) => {
        const exitError = new AcpError('process', `ACP agent exited (code ${String(outcome.exitCode ?? 'none')})`)
        connection.close(exitError)
        if (instance !== undefined) {
          if (!instance.isClosed) callbacks.onUnexpectedProcessExit?.({ exitCode: outcome.exitCode })
          instance.fail(exitError)
        }
      },
      (error: unknown) => {
        childFailure = error
        const classified = classifySpawnError(error, launch.command)
          ?? new AcpError('process', `the ACP agent "${launch.command}" failed`)
        connection.close(classified)
        if (instance !== undefined) {
          if (!instance.isClosed) callbacks.onUnexpectedProcessExit?.({ error })
          instance.fail(classified)
        }
      },
    )

    const onAbort = (): void => {
      startupCancelled = true
      connection.close(new AcpError('session', 'ACP session startup was cancelled'))
    }
    signal.addEventListener('abort', onAbort, { once: true })

    const rpcTimeoutMs = launch.startupTimeoutMs === null
      ? INITIALIZE_TIMEOUT_MS
      : (launch.startupTimeoutMs ?? INITIALIZE_TIMEOUT_MS)

    async function runStartupRpc<T>(stage: AcpFailureStage, invoke: (rpcSignal: AbortSignal) => Promise<T>): Promise<T> {
      if (launch.startupTimeoutMs === null) {
        return await awaitStartup(
          invoke(signal),
          signal,
          stage,
          () => launch.classifyStartupAbort?.(stage).message ?? 'ACP session startup was cancelled',
        )
      }
      const budget = startupBudgetSignal(signal, stage, rpcTimeoutMs)
      try {
        return await awaitStartup(invoke(budget.signal), budget.signal, stage, () => budget.reasonOf().message)
      } finally {
        budget.cleanup()
      }
    }

    try {
      const initialized = await initializeAcpConnection(
        connection,
        pending => runStartupRpc('initialize', () => pending),
        { enableFormElicitation: launch.enableFormElicitation === true },
      )
      authMethodNames = initialized.authMethodNames
      const canLoadTranscript = initialized.canLoadSession
      const canResumeSession = initialized.sessionCapabilities.resume
      const canLoadSession = canLoadTranscript || canResumeSession
      const canSteer = initialized.canSteer
      const promptCapabilities = initialized.promptCapabilities
      const mcpCapabilities = initialized.mcpCapabilities
      const sessionCapabilities = initialized.sessionCapabilities

      startupStage = 'configuration'
      const wireMcpServers = serializeMcpServersForAgent(launch.mcpServers ?? [], mcpCapabilities)
      const normalizedAdditionalDirs = normalizeAdditionalDirectories(launch.additionalDirectories, launch.cwd)
      if (normalizedAdditionalDirs.length > 0 && !sessionCapabilities.additionalDirectories) {
        if (launch.additionalDirectoriesRequired === true) {
          throw new AcpError(
            'configuration',
            'this ACP agent does not support additionalDirectories',
          )
        }
        launch.onDiagnostic?.('omitted additionalDirectories because agent did not advertise sessionCapabilities.additionalDirectories')
      }
      const wireAdditionalDirs = normalizedAdditionalDirs.length > 0 && sessionCapabilities.additionalDirectories
        ? normalizedAdditionalDirs
        : undefined

      startupStage = 'session'
      if (signal.aborted) throw new AcpError('session', 'ACP session startup was cancelled')

      let sessionId: string | undefined
      let resumed = false

      const applySessionSetupOptions = (payload: unknown): void => {
        if (!isRecord(payload)) return
        const nextEntries = parseConfigOptionEntries(payload.configOptions)
        if (nextEntries !== undefined) {
          receivedCatalog = true
          optionEntries = nextEntries
        }
        const merged = mergeTopLevelModes(payload.modes, optionEntries)
        if (merged !== undefined) {
          optionEntries = merged.entries
          usingTopLevelModes = merged.usingTopLevelModes
        }
        if (isRecord(payload.models) && typeof payload.models.currentModelId === 'string') {
          legacyModelId = payload.models.currentModelId
        }
      }

      if (launch.resumeSessionId !== undefined) {
        const useResume = replayMode === 'replay'
          ? (canLoadTranscript ? false : canResumeSession)
          : (canResumeSession ? true : false)
        const canPerform = useResume ? canResumeSession : canLoadTranscript
        if (!canPerform) {
          throw new AcpResumeUnsupportedError(
            'this ACP agent does not support session/resume or session/load; previous context cannot be resumed',
          )
        }
        activeSessionId = launch.resumeSessionId
        if (useResume) {
          try {
            await runStartupRpc(
              'session',
              rpcSignal => connection.request('session/resume', {
                sessionId: launch.resumeSessionId,
                cwd: launch.cwd,
                mcpServers: wireMcpServers,
                ...wireAdditionalDirs === undefined ? {} : { additionalDirectories: wireAdditionalDirs },
              }, applySessionSetupOptions, rpcSignal),
            )
            sessionId = launch.resumeSessionId
            resumed = true
          } catch (error) {
            if (error instanceof AcpRpcError) {
              const hint = authRequiredHint(error.code, authMethodNames)
              const detail = error.message.trim()
              throw new AcpError(
                'session',
                `ACP session/resume failed (code ${String(error.code)}${detail === '' ? '' : `: ${detail}`})${hint}`,
              )
            }
            throw error
          }
        } else {
          replayingHistory = true
          try {
            await runStartupRpc(
              'session',
              rpcSignal => connection.request('session/load', {
                sessionId: launch.resumeSessionId,
                cwd: launch.cwd,
                mcpServers: wireMcpServers,
                ...wireAdditionalDirs === undefined ? {} : { additionalDirectories: wireAdditionalDirs },
              }, applySessionSetupOptions, rpcSignal),
            )
            sessionId = launch.resumeSessionId
            resumed = true
          } catch (error) {
            if (error instanceof AcpRpcError) {
              const hint = authRequiredHint(error.code, authMethodNames)
              const detail = error.message.trim()
              throw new AcpError(
                'session',
                `ACP session/load failed (code ${String(error.code)}${detail === '' ? '' : `: ${detail}`})${hint}`,
              )
            }
            throw error
          } finally {
            replayingHistory = false
          }
        }
      } else {
        await runStartupRpc(
          'session',
          rpcSignal => connection.request('session/new', {
            cwd: launch.cwd,
            mcpServers: wireMcpServers,
            ...wireAdditionalDirs === undefined ? {} : { additionalDirectories: wireAdditionalDirs },
          }, (created) => {
            if (!isRecord(created) || typeof created.sessionId !== 'string' || created.sessionId.trim() === '') {
              throw new AcpError('session', 'the ACP agent did not return a session id')
            }
            sessionId = created.sessionId
            activeSessionId = sessionId
            applySessionSetupOptions(created)
          }, rpcSignal),
        )
      }

      if (sessionId === undefined) {
        throw new AcpError('session', 'the ACP agent did not return a session id')
      }
      const establishedSessionId = sessionId

      const applyOptionRpc = async (configId: string, value: AcpConfigValue, restoringSelection = false): Promise<boolean> => {
        if (usingTopLevelModes && configId === 'mode') {
          if (typeof value !== 'string') {
            throw new AcpError('configuration', 'the agent exposes "mode" as select, not boolean')
          }
          await runStartupRpc(
            'configuration',
            rpcSignal => connection.request('session/set_mode', { sessionId: establishedSessionId, modeId: value }, undefined, rpcSignal),
          )
          optionEntries = optionEntries.map(entry => isModeConfigOption(entry)
            ? { ...entry, currentValue: value, rawCurrentValue: value }
            : entry)
          return false
        }
        let receivedOptions = false
        const requireReceipt = strictReceipt || (!resumed && launch.presetMode !== undefined
          && optionEntries.some(entry => entry.id === configId && isModeConfigOption(entry)))
        await runStartupRpc(
          'configuration',
          rpcSignal => connection.request(
            'session/set_config_option',
            buildSetConfigOptionParams(establishedSessionId, configId, value),
            (response) => {
              const nextEntries = isRecord(response) ? parseConfigOptionEntries(response.configOptions) : undefined
              if (nextEntries !== undefined && (nextEntries.length > 0 || requireReceipt || restoringSelection)) {
                const merged = mergeOptions(nextEntries, optionEntries, usingTopLevelModes)
                optionEntries = merged.entries
                usingTopLevelModes = merged.usingTopLevelModes
                receivedOptions = true
              } else if (restoringSelection) {
                // Never invent a confirmed model from a request without a receipt.
                return
              } else if (requireReceipt) {
                throw new AcpError('configuration', `the agent did not return configOptions after setting "${configId}"`)
              } else {
                optionEntries = optionEntries.map(entry => entry.id === configId
                  ? { ...entry, currentValue: value, rawCurrentValue: value }
                  : entry)
              }
            },
            rpcSignal,
          ),
        )
        return receivedOptions
      }

      let modelConfigConflict: string | undefined
      let modeFallback: AcpModeFallback | undefined
      let baselineConfigOptions: readonly AcpConfigOption[] | undefined
      if (!resumed) {
        startupStage = 'configuration'
        const currentOptions = () => (strictReceipt ? optionEntries.map(toRawConfigOption) : optionEntries)
        const findModel = () => modelOptions(optionEntries, launch).model
        const findEffort = () => modelOptions(optionEntries, launch).effort
        const trySoft = async (
          field: 'model' | 'effort',
          option: AcpConfigOption | undefined,
          value: string,
        ): Promise<string | undefined> => {
          const skip = (reason: string): undefined => {
            launch.onDiagnostic?.(`skipped remembered ${field} "${value}": ${reason}`)
            launch.onStalePreference?.(field, value, reason)
            return undefined
          }
          if (option === undefined) return skip(`agent does not advertise a ${field} option`)
          try {
            validateConfigOptionValue(option, value)
            if (option.currentValue !== value) await applyOptionRpc(option.id, value)
          } catch (error) {
            if (
              signal.aborted
              || !(error instanceof AcpRpcError || (error instanceof AcpError && error.stage === 'configuration'))
            ) {
              throw error
            }
            return skip(error.message)
          }
          const actual = currentOptions().find(candidate => candidate.id === option.id)
          if (actual?.currentValue !== value) {
            return skip(actual === undefined
              ? 'option is no longer advertised'
              : `agent reported "${String(actual.currentValue)}" instead`)
          }
          return option.id
        }

        const handledModelId = launch.preferredModel === undefined
          ? undefined
          : await trySoft('model', findModel(), launch.preferredModel)

        // When preferredEffort runs without a remembered model, apply any static model first so effort validates against it.
        let staticModelId: string | undefined
        if (handledModelId === undefined && launch.preferredEffort !== undefined) {
          const modelOpt = findModel()
          const rawStaticModel = launch.model
            ?? (modelOpt !== undefined && modelOpt.id !== findEffort()?.id ? launch.sessionOptions?.[modelOpt.id] : undefined)
          if (typeof rawStaticModel === 'string') {
            await negotiateSessionOptions({
              getOptions: currentOptions,
              applyOption: async (option, value) => { await applyOptionRpc(option.id, value) },
              model: rawStaticModel,
              modelConfigId: launch.modelConfigId,
            })
            staticModelId = modelOpt?.id
          }
        }

        const handledEffortId = launch.preferredEffort === undefined
          ? undefined
          : await trySoft('effort', findEffort(), launch.preferredEffort)

        const excluded = new Set([handledModelId, handledEffortId, staticModelId].filter((id): id is string => id !== undefined))
        const sessionOptions = excluded.size === 0 || launch.sessionOptions === undefined
          ? launch.sessionOptions
          : Object.fromEntries(Object.entries(launch.sessionOptions).filter(([id]) => !excluded.has(id)))

        const liveMode = findOption(currentOptions(), undefined, 'mode', ['mode'])
        const hasPreferredMode = liveMode !== undefined
          && launch.preferredOptions !== undefined
          && Object.hasOwn(launch.preferredOptions, liveMode.id)

        modeFallback = await negotiateSessionOptions({
          getOptions: currentOptions,
          applyOption: async (option, value) => { await applyOptionRpc(option.id, value) },
          model: handledModelId === undefined && staticModelId === undefined ? launch.model : undefined,
          effort: handledEffortId === undefined ? launch.effort : undefined,
          modelConfigId: launch.modelConfigId,
          effortConfigId: launch.effortConfigId,
          sessionOptions,
          presetMode: hasPreferredMode ? undefined : launch.presetMode,
        })
        if (modeFallback) launch.onDiagnostic?.(modeFallbackMessage(modeFallback))
        baselineConfigOptions = optionEntries.map(toNormalizedConfigOption)

        if (launch.preferredOptions !== undefined) {
          for (const [optId, value] of Object.entries(launch.preferredOptions)) {
            if (excluded.has(optId)) continue
            const liveOpt = currentOptions().find(opt => opt.id === optId)
            if (liveOpt === undefined) {
              if (optId === 'mode') {
                throw new AcpError('configuration', 'this agent does not advertise a "mode" session option')
              }
              launch.onDiagnostic?.(`skipped Hero option "${optId}": option is no longer advertised`)
              continue
            }
            if (liveOpt.currentValue === value) continue
            if (isModeConfigOption(liveOpt)) {
              validateConfigOptionValue(liveOpt, value)
              await applyOptionRpc(liveOpt.id, value)
              const actual = currentOptions().find(opt => opt.id === liveOpt.id)
              if (actual?.currentValue !== value) {
                throw new AcpError('configuration', `session option "${liveOpt.id}" requested "${String(value)}", final state: ${actual === undefined ? 'not advertised' : `"${String(actual.currentValue)}"`}`)
              }
              continue
            }
            try {
              validateConfigOptionValue(liveOpt, value)
              await applyOptionRpc(liveOpt.id, value)
            } catch (error) {
              if (
                signal.aborted
                || !(error instanceof AcpRpcError || (error instanceof AcpError && error.stage === 'configuration'))
              ) {
                throw error
              }
              launch.onDiagnostic?.(`skipped Hero option "${optId}": ${error.message}`)
            }
          }
        }
      } else {
        const saved = launch.restoreConfigOptions ?? []
        // An explicit empty catalog retires the old options. Only omission permits replay.
        let advertisedOnLoad = receivedCatalog || optionEntries.length > 0
        if (!advertisedOnLoad && saved.length > 0) {
          optionEntries = saved.map(toOptionEntry)
        }
        const desired = saved.length > 0
          ? orderDesiredRestoreOptions(saved, launch)
          : (advertisedOnLoad ? legacyResumeProfileDefaults(optionEntries, launch) : [])

        if (desired.length > 0) {
          startupStage = 'configuration'
          const fields = modelOptions(saved.length ? saved : optionEntries, launch)
          const conflict = (message: string) => {
            modelConfigConflict ??= message
            launch.onDiagnostic?.(message)
          }
          const expected: { id: string; value: AcpConfigValue; selection: boolean }[] = []
          for (const entry of desired) {
            const field = entry.id === fields.model?.id ? 'model' : entry.id === fields.effort?.id ? 'effort' : undefined
            // Do not restore the effort on a different model after the requested model was rejected.
            if (field === 'effort' && modelConfigConflict !== undefined) continue
            const selection = field !== undefined
            const liveId = selection ? modelOptions(optionEntries, launch)[field]?.id : entry.id
            const live = optionEntries.find(opt => opt.id === liveId)
            const report = selection ? conflict : launch.onDiagnostic
            if (live === undefined) {
              report?.(`resumed ACP session no longer advertises config option "${entry.id}"`)
              continue
            }
            const { id } = live
            const { value } = entry
            const unchanged = advertisedOnLoad && (selection ? live.rawCurrentValue : live.currentValue) === value
            if (selection || !unchanged) {
              try {
                validateConfigOptionValue(live, value)
              } catch (error) {
                const reason = error instanceof Error ? error.message : String(error)
                report?.(`skipped restoring config option "${id}"="${String(value)}": ${reason}`)
                continue
              }
            }
            if (!unchanged) {
              try {
                const receivedOptions = await applyOptionRpc(id, value, selection)
                if (receivedOptions) advertisedOnLoad = true
                else if (selection) {
                  conflict(`the agent did not return configOptions after setting "${id}"`)
                  continue
                }
              } catch (error) {
                if (!(error instanceof AcpRpcError) || signal.aborted) throw error
                if (selection) conflict(`agent rejected "${id}"="${String(value)}" (ACP code ${error.code})`)
                if (!advertisedOnLoad && error.code === -32601) {
                  launch.onDiagnostic?.(
                    'ACP agent does not support session/set_config_option after session/load; keeping saved config options',
                  )
                  break
                }
                if (!selection) throw error
                continue
              }
              if (selection) {
                const error = optionMismatch(optionEntries, id, value, true)
                if (error) {
                  conflict(error)
                  continue
                }
              }
            }
            expected.push({ id, value, selection })
          }
          for (const { id, value, selection } of expected) {
            const error = optionMismatch(optionEntries, id, value, selection)
            if (!error) continue
            if (!selection) throw new AcpError('configuration', error)
            conflict(error)
          }
        }
      }

      if (signal.aborted) throw new AcpError('session', 'ACP session startup was cancelled')
      if (!connection.isOpen) throw new AcpError('process', 'the ACP agent exited during startup')

      instance = new AcpSessionProcess(
        child,
        connection,
        processExit,
        callbacks,
        sessionId,
        resumed,
        canLoadSession,
        canLoadTranscript,
        canResumeSession,
        sessionCapabilities.close,
        sessionCapabilities.delete,
        sessionCapabilities.list,
        canSteer,
        promptCapabilities,
        mcpCapabilities,
        sessionCapabilities,
        authMethodNames,
        optionEntries,
        usingTopLevelModes,
        modeFallback,
        legacyModelId,
        launch.disposeEofGraceMs,
        launch.disposeGraceMs,
        launch.teardownMode ?? 'kill',
        rpcTimeoutMs,
        { modelConfigId: launch.modelConfigId, effortConfigId: launch.effortConfigId },
        launch.onDiagnostic,
        modelConfigConflict,
        baselineConfigOptions,
      )
      if (pendingStartupUsageUpdate !== undefined) {
        const pending = pendingStartupUsageUpdate
        pendingStartupUsageUpdate = undefined
        callbacks.onUpdate(pending.update, pending.meta)
      }
      return instance
    } catch (error) {
      let startupCleanupError: unknown
      const forceKillStartup = signal.reason instanceof Error && signal.reason.name === 'AcpTimeoutError'
      try {
        await teardownChildProcess({
          child,
          connection,
          cancelSent: false,
          processExit,
          disposeEofGraceMs: launch.disposeEofGraceMs,
          disposeGraceMs: launch.disposeGraceMs,
          mode: forceKillStartup ? 'kill' : (launch.teardownMode ?? 'kill'),
          onDiagnostic: launch.onDiagnostic,
        })
      } catch (cleanupError) {
        startupCleanupError = cleanupError
        if (launch.wrapStartupError === undefined && cleanupError instanceof AcpCleanupError) {
          launch.onDiagnostic?.(`ACP startup cleanup failed: ${cleanupError.message}`)
        }
      }

      let primary: Error
      if (startupCancelled || signal.aborted) {
        primary = launch.classifyStartupAbort?.(startupStage)
          ?? new AcpError('session', 'ACP session startup was cancelled')
      } else if (childFailure !== undefined) {
        primary = classifySpawnError(childFailure, launch.command)
          ?? (error instanceof AcpError
            ? error
            : new AcpError(startupStage, error instanceof Error ? error.message : 'the ACP session could not be established'))
      } else if (error instanceof AcpRpcError) {
        const allowAuthHint = launch.authHintOnSessionStageOnly === true ? startupStage === 'session' : true
        primary = formatStartupRpcError(startupStage, error, authMethodNames, allowAuthHint)
      } else if (error instanceof AcpError) {
        primary = error
      } else {
        primary = new AcpError(startupStage, error instanceof Error ? error.message : 'the ACP session could not be established')
      }

      if (startupCleanupError !== undefined && launch.wrapStartupError !== undefined) {
        throw launch.wrapStartupError(primary, startupCleanupError)
      }
      throw primary
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  get modeFallback(): AcpModeFallback | undefined {
    const fallback = this.initialFallback
    return fallback && this.optionEntries.find(isModeConfigOption)?.currentValue === fallback.selected ? fallback : undefined
  }

  /** Current configuration options, in agent order. */
  get configOptions(): readonly AcpConfigOption[] {
    return this.optionEntries.map(toNormalizedConfigOption)
  }

  /** Current raw configuration options, preserving unnormalized peer types/values. */
  get rawConfigOptions(): readonly RawAcpConfigOption[] {
    return this.optionEntries.map(toRawConfigOption)
  }

  private async awaitRpc<T>(stage: AcpFailureStage, invoke: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    let timedOut = false
    const clearTimer = scheduleLongTimeout(() => {
      timedOut = true
      controller.abort(new AcpError(stage, `ACP ${stage} timed out after ${formatTimeoutDuration(this.rpcTimeoutMs)}`))
    }, this.rpcTimeoutMs)
    try {
      return await awaitStartup(
        invoke(controller.signal),
        controller.signal,
        stage,
        () => timedOut
          ? `ACP ${stage} timed out after ${formatTimeoutDuration(this.rpcTimeoutMs)}`
          : `ACP ${stage} request was cancelled`,
      )
    } finally {
      clearTimer()
    }
  }

  /** Whether a `session/prompt` request is currently awaiting a JSON-RPC reply. */
  get isPromptPending(): boolean {
    return this.connection.hasPendingRequest('session/prompt')
  }

  /** Whether a prompt turn is currently in flight. */
  get isRunning(): boolean {
    return this.running
  }

  /** Whether this child process has failed or begun disposal and can no longer serve turns. */
  get isClosed(): boolean {
    return this.disposal !== undefined || this.failed
  }

  /**
   * Send one text prompt or structured ACP content block array and return the raw JSON-RPC result.
   * When a positive `timeoutMs` is supplied, timing out sends `session/cancel`
   * and waits briefly for turn settlement; if the agent still does not settle,
   * disposes the hung process so a later prompt cannot collide with an orphaned turn.
   */
  async promptRaw(input: string | readonly Record<string, unknown>[], timeoutMs?: number): Promise<unknown> {
    if (this.disposal !== undefined || this.failed) throw new AcpError('process', 'the ACP session is closed')
    if (this.running) throw new AcpError('prompt', 'a prompt is already running')
    const prompt = typeof input === 'string'
      ? [{ type: 'text', text: input }]
      : [...input]
    if (
      typeof input !== 'string'
      && prompt.some(block => block.type === 'image')
      && !this.promptCapabilities.image
    ) {
      throw new AcpError('configuration', IMAGE_PROMPT_UNSUPPORTED_MESSAGE)
    }
    this.running = true
    this.cancelSent = false
    const pending = this.connection.request('session/prompt', {
      sessionId: this.sessionId,
      prompt,
    })
    this.currentPrompt = pending
    void pending.catch(() => {})

    let clearTimer: (() => void) | undefined
    let timedOut = false
    const effectiveTimeoutMs = timeoutMs !== undefined && timeoutMs > 0 ? timeoutMs : undefined
    const race = effectiveTimeoutMs === undefined
      ? pending
      : Promise.race([
          pending,
          new Promise<never>((_, reject) => {
            clearTimer = scheduleLongTimeout(() => {
              timedOut = true
              reject(new AcpError('prompt', `ACP prompt timed out after ${formatTimeoutDuration(effectiveTimeoutMs)}`))
            }, effectiveTimeoutMs)
          }),
        ])

    try {
      return await race
    } catch (error) {
      if (timedOut) {
        this.cancel()
        const settled = await waitWithin(pending, Math.min(2_000, this.disposeEofGraceMs))
        if (!settled) {
          void this.dispose({ forceKill: true }).catch(() => {})
        }
        throw error
      }
      if (error instanceof AcpRpcError) {
        const hint = authRequiredHint(error.code, this.authMethodNames)
        throw new AcpError('prompt', `ACP prompt failed (code ${String(error.code)})${hint}`)
      }
      throw error instanceof AcpError ? error : new AcpError('prompt', error instanceof Error ? error.message : 'ACP prompt failed')
    } finally {
      clearTimer?.()
      this.currentPrompt = undefined
      this.cancelSent = false
      this.running = false
    }
  }

  /** Send one text prompt or structured ACP content block array and return its string `stopReason` when present. */
  async prompt(input: string | readonly Record<string, unknown>[], timeoutMs?: number): Promise<string | undefined> {
    const result = await this.promptRaw(input, timeoutMs)
    return isRecord(result) && typeof result.stopReason === 'string' ? result.stopReason : undefined
  }

  /**
   * Inject a mid-turn steering prompt via the ACP `_session/steering` extension.
   * Always opts into `idleBehavior: 'promptRequired'` so an idle race stays
   * Host-owned instead of launching an untracked detached turn.
   */
  async steer(input: string | readonly Record<string, unknown>[]): Promise<AcpSteerResult> {
    if (this.disposal !== undefined || this.failed) throw new AcpError('process', 'the ACP session is closed')
    if (!this.canSteer) throw new AcpError('prompt', 'this ACP agent does not support mid-turn steering')
    const prompt = typeof input === 'string'
      ? [{ type: 'text', text: input }]
      : [...input]
    if (
      typeof input !== 'string'
      && prompt.some(block => block.type === 'image')
      && !this.promptCapabilities.image
    ) {
      throw new AcpError('configuration', IMAGE_PROMPT_UNSUPPORTED_MESSAGE)
    }
    if (!this.running) return { outcome: 'promptRequired', reason: 'noRunningTurn' }

    try {
      const raw = await this.awaitRpc('prompt', signal => this.connection.request(ACP_STEERING_METHOD, {
        sessionId: this.sessionId,
        prompt,
        _meta: { steering: { idleBehavior: 'promptRequired' } },
      }, undefined, signal))
      if (!isRecord(raw) || typeof raw.outcome !== 'string') {
        throw new AcpError('prompt', 'unexpected ACP steering response')
      }
      const reason = typeof raw.reason === 'string' && raw.reason.trim() !== '' ? raw.reason.trim() : undefined
      switch (raw.outcome) {
        case 'injected':
        case 'startedNewTurn':
          return { outcome: raw.outcome }
        case 'promptRequired':
        case 'failed':
          return {
            outcome: raw.outcome,
            ...reason === undefined ? {} : { reason },
          }
        default:
          throw new AcpError('prompt', `unexpected ACP steering outcome "${raw.outcome}"`)
      }
    } catch (error) {
      if (error instanceof AcpRpcError) {
        const detail = error.message.trim()
        throw new AcpError('prompt', detail !== '' ? detail : `ACP steering failed (code ${String(error.code)})`)
      }
      throw error
    }
  }

  /** Ask the agent to cancel its current turn (pass `forceNotify` for unsolicited autonomous turns). */
  cancel(forceNotify = false): void {
    if (this.disposal !== undefined || this.failed) return
    if (this.running) {
      this.sendCancel()
      return
    }
    if (forceNotify) {
      this.connection.notify('session/cancel', { sessionId: this.sessionId })
      this.cancelPermissions()
      this.cancelElicitations()
    }
  }

  private sendCancel(): boolean {
    if (this.failed || !this.running) return false
    let sent = false
    if (!this.cancelSent) {
      this.cancelSent = true
      this.connection.notify('session/cancel', { sessionId: this.sessionId })
      sent = true
    }
    this.cancelPermissions()
    this.cancelElicitations()
    return sent
  }

  /** Apply one session configuration value (routing top-level `modes` via `session/set_mode`). */
  async setConfigOption(id: string, value: AcpConfigValue): Promise<void> {
    if (this.disposal !== undefined || this.failed) throw new AcpError('process', 'the ACP session is closed')
    const current = this.optionEntries.find(opt => opt.id === id)
    if (current === undefined) {
      throw new AcpError('configuration', `unknown configuration option "${id}"`)
    }
    validateConfigOptionValue(current, value)

    try {
      if (this.usingTopLevelModes && id === 'mode') {
        await this.awaitRpc('configuration', signal => this.connection.request('session/set_mode', {
          sessionId: this.sessionId,
          modeId: value,
        }, undefined, signal))
        this.optionEntries = this.optionEntries.map(entry => isModeConfigOption(entry)
          ? { ...entry, currentValue: value, rawCurrentValue: value }
          : entry)
        return
      }
      const fields = modelOptions(this.optionEntries, this.modelIds)
      const selection = fields.model?.id === id || fields.effort?.id === id
      // Apply the receipt in wire order. A later notification can arrive before the await resumes.
      await this.awaitRpc('configuration', signal => this.connection.request(
        'session/set_config_option',
        buildSetConfigOptionParams(this.sessionId, id, value),
        result => {
          const next = isRecord(result) ? parseConfigOptionEntries(result.configOptions) : undefined
          if (next !== undefined && (next.length > 0 || selection)) {
            const merged = mergeOptions(next, this.optionEntries, this.usingTopLevelModes)
            this.usingTopLevelModes = merged.usingTopLevelModes
            this.optionEntries = merged.entries
          } else if (selection) {
            throw new AcpError('configuration', `the agent did not return configOptions after setting "${id}"`)
          } else {
            this.optionEntries = this.optionEntries.map(entry => entry.id === id
              ? { ...entry, currentValue: value, rawCurrentValue: value }
              : entry)
          }
        },
        signal,
      ))
      if (selection) {
        const error = optionMismatch(this.optionEntries, id, value, true)
        if (error) throw new AcpError('configuration', error)
      }
    } catch (error) {
      if (error instanceof AcpRpcError) {
        throw new AcpError('configuration', error.message || `ACP configuration failed (code ${String(error.code)})`)
      }
      throw error
    }
  }

  /** Delete one remote session on this live ACP connection via `session/delete`. */
  async deleteSession(targetSessionId: string = this.sessionId): Promise<void> {
    if (this.disposal !== undefined || this.failed) throw new AcpError('process', 'the ACP session is closed')
    if (!this.canDeleteSession) throw new AcpError('session', 'this ACP agent does not support session/delete')
    try {
      await this.awaitRpc('session', signal => this.connection.request(
        'session/delete',
        { sessionId: targetSessionId },
        undefined,
        signal,
      ))
      if (targetSessionId === this.sessionId) this.remoteDeleted = true
    } catch (error) {
      if (error instanceof AcpRpcError) {
        const hint = authRequiredHint(error.code, this.authMethodNames)
        const detail = error.message.trim()
        throw new AcpError('session', `ACP session/delete failed (code ${String(error.code)}${detail === '' ? '' : `: ${detail}`})${hint}`)
      }
      throw error
    }
  }

  /** Claim one outstanding permission. Only the first answer can succeed. */
  resolvePermission(requestId: string, optionId: string | undefined): boolean {
    if (this.disposal !== undefined || this.failed) return false
    const resolve = this.permissions.get(requestId)
    if (resolve === undefined) return false
    this.permissions.delete(requestId)
    this.deleteInboundTracking(requestId)
    return resolve(optionId === undefined ? { outcome: 'cancelled' } : { outcome: 'selected', optionId })
  }

  /** Reject all outstanding permission prompts. */
  cancelPermissions(): void {
    for (const [requestId, resolve] of this.permissions) {
      this.deleteInboundTracking(requestId)
      resolve({ outcome: 'cancelled' })
    }
    this.permissions.clear()
  }

  /** Claim one outstanding form-elicitation request. Only the first answer can succeed. */
  resolveElicitation(requestId: string, answer: AcpElicitationAnswer): boolean {
    if (this.disposal !== undefined || this.failed) return false
    const resolve = this.elicitations.get(requestId)
    if (resolve === undefined) return false
    this.elicitations.delete(requestId)
    this.deleteInboundTracking(requestId)
    return resolve(answer)
  }

  /** Cancel all outstanding form-elicitation requests. */
  cancelElicitations(): void {
    for (const [requestId, resolve] of this.elicitations) {
      this.deleteInboundTracking(requestId)
      resolve({ action: 'cancel' })
    }
    this.elicitations.clear()
  }

  /** Recheck an inconclusive teardown without sending more signals to the process group. */
  async verifyExit(): Promise<boolean> {
    return this.child.waitForExit(AbortSignal.timeout(this.disposeGraceMs))
  }

  /** Close the connection using the EOF-first teardown ladder (sending `session/close` first when supported). */
  dispose(options?: { readonly forceKill?: boolean }): Promise<void> {
    const forceKill = options?.forceKill === true
    if (forceKill && this.disposal !== undefined) {
      this.child.terminate()
    }
    this.disposal ??= Promise.resolve().then(async () => {
      this.sendCancel()
      const cancelSent = this.cancelSent
      if (!cancelSent) {
        this.cancelPermissions()
        this.cancelElicitations()
      }
      if (!forceKill && !this.remoteDeleted && this.canCloseSession && this.connection.isOpen && !this.failed) {
        const closeTimeoutMs = Math.min(2_000, Math.max(250, Math.floor(this.disposeEofGraceMs / 2)))
        try {
          await waitWithin(
            this.connection.request('session/close', { sessionId: this.sessionId }).catch(error => {
              this.onDiagnostic?.(`ACP session/close failed: ${error instanceof Error ? error.message : String(error)}`)
            }),
            closeTimeoutMs,
          )
        } catch (error) {
          this.onDiagnostic?.(`ACP session/close failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      await teardownChildProcess({
        child: this.child,
        connection: this.connection,
        cancelSent,
        promptResponse: this.currentPrompt,
        processExit: this.processExit,
        disposeEofGraceMs: this.disposeEofGraceMs,
        disposeGraceMs: this.disposeGraceMs,
        mode: forceKill ? 'kill' : this.teardownMode,
        onDiagnostic: this.onDiagnostic,
      })
    })
    return this.disposal
  }

  private deleteInboundTracking(requestId: string): void {
    const rpcId = this.rpcIdByRequestId.get(requestId)
    if (rpcId !== undefined) {
      this.rpcIdByRequestId.delete(requestId)
      this.inboundByRpcId.delete(rpcId)
    }
  }

  private recordToolFields(toolCallId: string, fields: ExtractedToolFields): ExtractedToolFields {
    const merged = mergeExtractedToolFields(this.toolCalls.get(toolCallId), fields) ?? fields
    this.toolCalls.delete(toolCallId)
    this.toolCalls.set(toolCallId, merged)
    while (this.toolCalls.size > MAX_CACHED_TOOL_CALLS) {
      const oldest = this.toolCalls.keys().next().value
      if (oldest === undefined) break
      this.toolCalls.delete(oldest)
    }
    return merged
  }

  private recordToolUpdate(toolCallId: string, update: Record<string, unknown>): void {
    this.recordToolFields(toolCallId, extractToolFields(update))
  }

  private handleCancelRequest(rpcId: JsonRpcId): void {
    if (this.disposal !== undefined || this.failed) return
    const entry = this.inboundByRpcId.get(rpcId)
    if (entry === undefined) return
    this.inboundByRpcId.delete(rpcId)
    this.rpcIdByRequestId.delete(entry.requestId)
    if (entry.kind === 'permission') {
      this.permissions.delete(entry.requestId)
      entry.cancelRpc()
      this.callbacks.onPermissionCancelled?.(entry.requestId)
    } else {
      this.elicitations.delete(entry.requestId)
      entry.cancelRpc()
      this.callbacks.onElicitationCancelled?.(entry.requestId)
    }
  }

  private handleRequest(method: string, params: unknown, respond: Respond, rpcId: JsonRpcId): void {
    if (method === 'elicitation/create') {
      this.handleElicitationRequest(params, respond, rpcId)
      return
    }
    if (method !== 'session/request_permission') {
      respond({ error: { code: -32601, message: `unsupported client method: ${method}` } })
      return
    }
    if (
      this.disposal !== undefined
      || this.failed
      || !isRecord(params)
      || (params.sessionId !== undefined && params.sessionId !== this.sessionId)
    ) {
      respond({ result: { outcome: { outcome: 'cancelled' } } })
      return
    }
    const rawToolCall = isRecord(params.toolCall) ? params.toolCall : undefined
    const toolCallId = typeof rawToolCall?.toolCallId === 'string' && rawToolCall.toolCallId.trim() !== ''
      ? rawToolCall.toolCallId
      : undefined
    const inlineFields = rawToolCall !== undefined ? extractToolFields(rawToolCall) : undefined
    const toolCall = toolCallId !== undefined
      ? (inlineFields !== undefined ? this.recordToolFields(toolCallId, inlineFields) : this.toolCalls.get(toolCallId))
      : inlineFields
    const title = toolCall?.title
      ?? (typeof params.title === 'string' && params.title.trim() !== '' ? params.title : 'Permission required')
    const requestId = randomUUID()
    this.permissions.set(requestId, outcome => respond({ result: { outcome } }))
    this.rpcIdByRequestId.set(requestId, rpcId)
    this.inboundByRpcId.set(rpcId, {
      kind: 'permission',
      requestId,
      cancelRpc: () => { respond({ error: { code: -32800, message: 'Request cancelled' } }) },
    })
    try {
      const accepted = this.callbacks.onPermission({
        requestId,
        ...toolCallId === undefined ? {} : { toolCallId },
        title,
        ...toolCall?.toolKind === undefined ? {} : { toolKind: toolCall.toolKind },
        ...toolCall?.command === undefined ? {} : { command: toolCall.command },
        ...toolCall?.diffs === undefined ? {} : { diffs: toolCall.diffs },
        ...toolCall?.detail === undefined ? {} : { detail: toolCall.detail },
        options: readPermissionOptions(params),
      })
      if (!accepted) {
        this.resolvePermission(requestId, undefined)
      }
    } catch (error) {
      if (this.permissions.delete(requestId)) {
        this.deleteInboundTracking(requestId)
        throw error
      }
    }
  }

  private handleElicitationRequest(params: unknown, respond: Respond, rpcId: JsonRpcId): void {
    if (
      this.disposal !== undefined
      || this.failed
      || !isRecord(params)
      || (params.sessionId !== undefined && params.sessionId !== this.sessionId)
    ) {
      respond({ result: { action: 'cancel' } })
      return
    }
    if (this.callbacks.onElicitation === undefined) {
      respond({ result: { action: 'decline' } })
      return
    }
    const parsed = parseFormElicitationRequest(params)
    if (!parsed.ok) {
      if (parsed.reason === 'unsupported-mode' || parsed.reason === 'unsupported-property') {
        respond({ result: { action: 'decline' } })
      } else {
        respond({ error: { code: -32602, message: parsed.message } })
      }
      return
    }
    const requestId = randomUUID()
    this.elicitations.set(requestId, outcome => respond({ result: outcome }))
    this.rpcIdByRequestId.set(requestId, rpcId)
    this.inboundByRpcId.set(rpcId, {
      kind: 'elicitation',
      requestId,
      cancelRpc: () => { respond({ error: { code: -32800, message: 'Request cancelled' } }) },
    })
    try {
      const accepted = this.callbacks.onElicitation({
        requestId,
        ...parsed.value.toolCallId === undefined ? {} : { toolCallId: parsed.value.toolCallId },
        parsed: parsed.value,
      })
      if (!accepted) {
        this.resolveElicitation(requestId, { action: 'cancel' })
      }
    } catch (error) {
      if (this.elicitations.delete(requestId)) {
        this.deleteInboundTracking(requestId)
        throw error
      }
    }
  }

  private fail(error: AcpError): void {
    if (this.failed) return
    this.failed = true
    this.connection.close(error)
    this.cancelPermissions()
    this.cancelElicitations()
    if (this.disposal === undefined) this.callbacks.onExit(error)
  }
}
