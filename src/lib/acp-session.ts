/**
 * Long-lived ACP v1 client process for interactive multi-turn sessions.
 *
 * Built on the shared `acp-core` transport and teardown ladder: validates
 * `protocolVersion === 1`, classifies `subprocess` errors, extracts `authMethods`
 * login hints, preserves grouped `configOptions`, supports `session/load`
 * context resume (with safe fallback to `session/new` and history-replay
 * suppression), and enforces safe prompt-timeout cancellation.
 *
 * @module @miorin/dsh-acp-agents/acp-session
 */

import { randomUUID } from 'node:crypto'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import {
  ACP_AUTH_REQUIRED_CODE,
  AcpCleanupError,
  AcpConnection,
  AcpError,
  AcpRpcError,
  awaitStartup,
  classifySpawnError,
  CLIENT_VERSION,
  findOption,
  isRecord,
  optionValues,
  parseConfigOptions,
  teardownChildProcess,
  textOf,
  waitWithin,
  type AcpFailureStage,
  type Respond,
} from './acp-core.js'
import type {
  AcpConfigOption,
  AcpConfigValue,
  AcpPermissionOption,
  AcpToolDiff,
  AcpToolLocation,
} from './session-protocol.js'

const INITIALIZE_TIMEOUT_MS = 60_000
const TOOL_OUTPUT_LIMIT = 16_000
const TOOL_DETAIL_LIMIT = 16_000
const RAW_INPUT_LIMIT = 16_000

/** One pending permission request as the session manager sees it. */
export interface AcpPermissionRequest {
  readonly requestId: string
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

/** Callbacks the session manager supplies. */
export interface AcpSessionCallbacks {
  /** Receives live `session/update` notifications after startup/load completes. */
  onUpdate(update: Record<string, unknown>): void
  /** Registers a live permission request for an answer, or returns false to cancel it. */
  onPermission(request: AcpPermissionRequest): boolean
  /** Called once when the child exits unexpectedly or the ACP stream fails. */
  onExit(error: AcpError): void
}

/** Everything needed to launch one interactive session process. */
export interface AcpSessionLaunch {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  readonly disposeEofGraceMs: number
  readonly disposeGraceMs: number
  readonly startupTimeoutMs?: number
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  readonly resumeSessionId?: string
  readonly model?: string
  readonly effort?: string
  readonly modelConfigId?: string
  readonly effortConfigId?: string
  readonly sessionOptions?: Readonly<Record<string, string>>
  readonly onDiagnostic?: (message: string) => void
}

/** Structured fields extracted from an ACP `tool_call`, `tool_call_update`, or `permission.toolCall`. */
export interface ExtractedToolFields {
  readonly title?: string
  readonly toolKind?: string
  readonly command?: string
  readonly output?: string
  readonly exitCode?: number | null
  readonly diffs?: readonly AcpToolDiff[]
  readonly locations?: readonly AcpToolLocation[]
  readonly rawInput?: unknown
  readonly detail?: string
}

function truncateText(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n…` : text
}

function commandOf(rawInput: unknown): string | undefined {
  if (!isRecord(rawInput)) return undefined
  for (const key of ['command', 'CommandLine', 'cmd']) {
    const val = rawInput[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
  }
  if (Array.isArray(rawInput.argv) && rawInput.argv.every(item => typeof item === 'string')) {
    const joined = rawInput.argv.join(' ').trim()
    if (joined !== '') return joined
  }
  return undefined
}

function boundJsonValue(value: unknown): unknown {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') return undefined
  try {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) return undefined
    if (encoded.length <= RAW_INPUT_LIMIT) return value
    return { preview: truncateText(encoded, RAW_INPUT_LIMIT) }
  } catch {
    return undefined
  }
}

/** Extract diffs, command/output, locations, rawInput, and fallback detail from an ACP tool payload. */
export function extractToolFields(payload: Record<string, unknown>): ExtractedToolFields {
  const title = typeof payload.title === 'string' && payload.title.trim() !== '' ? payload.title : undefined
  const toolKind = typeof payload.kind === 'string' && payload.kind.trim() !== '' ? payload.kind : undefined

  const diffs: AcpToolDiff[] = []
  const textParts: string[] = []
  let output: string | undefined
  let exitCode: number | null | undefined

  if (Array.isArray(payload.content)) {
    for (const block of payload.content) {
      if (!isRecord(block)) continue
      if (block.type === 'diff' && typeof block.path === 'string' && typeof block.newText === 'string') {
        diffs.push({
          path: block.path,
          oldText: typeof block.oldText === 'string' ? block.oldText : null,
          newText: block.newText,
        })
      } else if (block.type === 'content' && isRecord(block.content)) {
        const text = textOf(block.content, false)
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

  const rawInput = boundJsonValue(payload.rawInput)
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

  const boundedOutput = output === undefined ? undefined : truncateText(output, TOOL_OUTPUT_LIMIT)
  const detail = textParts.length > 0 ? truncateText(textParts.join('\n'), TOOL_DETAIL_LIMIT) : undefined

  return {
    ...title === undefined ? {} : { title },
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
    if (!isRecord(option) || typeof option.optionId !== 'string' || typeof option.name !== 'string') continue
    read.push({
      optionId: option.optionId,
      name: option.name,
      kind: typeof option.kind === 'string' ? option.kind : 'unknown',
    })
  }
  return read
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

  const timer = setTimeout(() => {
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
      clearTimeout(timer)
      outer.removeEventListener('abort', onOuter)
    },
  }
}

/** A live ACP child process bound to one interactive conversation. */
export class AcpSessionProcess {
  private readonly permissions = new Map<string, (answer: AcpPermissionAnswer) => boolean>()
  private disposal: Promise<void> | undefined
  private failed = false
  private running = false
  private cancelSent = false
  private currentPrompt: Promise<unknown> | undefined
  private options: AcpConfigOption[] = []

  private constructor(
    private readonly child: SubprocessHandle,
    private readonly connection: AcpConnection,
    private readonly processExit: Promise<void>,
    private readonly callbacks: AcpSessionCallbacks,
    readonly sessionId: string,
    readonly resumed: boolean,
    readonly canLoadSession: boolean,
    readonly authMethodNames: readonly string[],
    options: readonly AcpConfigOption[],
    private readonly disposeEofGraceMs: number,
    private readonly disposeGraceMs: number,
    private readonly rpcTimeoutMs: number,
    private readonly onDiagnostic?: (message: string) => void,
  ) {
    this.options = [...options]
  }

  /**
   * Launch one profile, initialize v1, open or resume a session (`session/load`
   * falling back to `session/new`), apply defaults when starting fresh, and
   * return the live process.
   */
  static async start(
    launch: AcpSessionLaunch,
    callbacks: AcpSessionCallbacks,
    signal: AbortSignal,
  ): Promise<AcpSessionProcess> {
    if (signal.aborted) {
      throw new AcpError('spawn', 'ACP session startup was cancelled')
    }

    let child: SubprocessHandle
    try {
      child = launch.spawn({
        argv: [launch.command, ...launch.args],
        cwd: launch.cwd,
        stdio: {
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: { maxBytes: 16_384 },
        },
        graceMs: launch.disposeGraceMs,
        env: { ...launch.env },
      })
    } catch (error) {
      throw classifySpawnError(error, launch.command)
        ?? new AcpError('spawn', `could not start ACP agent "${launch.command}"; check its command and installation`)
    }

    const stdin = child.stdin
    const stdout = child.stdout
    if (stdin === undefined || stdout === undefined) {
      void child.done.catch(() => {})
      child.terminate()
      await waitWithin(child.waitForExit(AbortSignal.timeout(launch.disposeGraceMs)), launch.disposeGraceMs)
      throw new AcpError('spawn', 'the ACP agent did not expose its stdio pipes')
    }

    let instance: AcpSessionProcess | undefined
    let activeSessionId: string | undefined
    let replayingHistory = false
    let options: AcpConfigOption[] = []
    let authMethodNames: readonly string[] = []
    let childFailure: unknown
    let startupStage: AcpFailureStage = 'initialize'
    let startupCancelled = false

    const connection = new AcpConnection(
      stdin,
      stdout,
      (method, params) => {
        if (method !== 'session/update' || !isRecord(params) || !isRecord(params.update)) return
        if (activeSessionId === undefined || params.sessionId !== activeSessionId) return
        const update = params.update
        if (update.sessionUpdate === 'config_option_update') {
          const parsed = parseConfigOptions(update.configOptions)
          if (parsed.length > 0) {
            options = parsed
            if (instance !== undefined) instance.options = parsed
          }
          if (instance !== undefined && !replayingHistory) callbacks.onUpdate(update)
          return
        }
        if (update.sessionUpdate === 'current_mode_update') {
          const mode = typeof update.currentModeId === 'string' ? update.currentModeId : undefined
          if (mode !== undefined) {
            options = options.map(opt => opt.id === 'mode' || opt.category === 'mode'
              ? { ...opt, currentValue: mode }
              : opt)
            if (instance !== undefined) instance.options = options
          }
          if (instance !== undefined && !replayingHistory) callbacks.onUpdate(update)
          return
        }
        if (instance !== undefined && !replayingHistory) {
          callbacks.onUpdate(update)
        }
      },
      (method, params, respond) => {
        if (instance === undefined) {
          respond({ error: { code: -32601, message: 'client is still starting' } })
        } else {
          instance.handleRequest(method, params, respond)
        }
      },
      (error) => {
        if (instance !== undefined) {
          instance.fail(error instanceof AcpError ? error : new AcpError('process', error.message))
        }
      },
    )

    const processExit = child.done.then(
      (outcome) => {
        const exitError = new AcpError('process', `ACP agent exited (code ${String(outcome.exitCode ?? 'none')})`)
        connection.close(exitError)
        if (instance !== undefined) {
          instance.fail(exitError)
        }
      },
      (error: unknown) => {
        childFailure = error
        const classified = classifySpawnError(error, launch.command)
          ?? new AcpError('process', `the ACP agent "${launch.command}" failed`)
        connection.close(classified)
        if (instance !== undefined) {
          instance.fail(classified)
        }
      },
    )

    const onAbort = (): void => {
      startupCancelled = true
      connection.close(new AcpError('session', 'ACP session startup was cancelled'))
    }
    signal.addEventListener('abort', onAbort, { once: true })

    const rpcTimeoutMs = launch.startupTimeoutMs ?? INITIALIZE_TIMEOUT_MS

    async function runStartupRpc<T>(stage: AcpFailureStage, promise: Promise<T>): Promise<T> {
      const budget = startupBudgetSignal(signal, stage, rpcTimeoutMs)
      try {
        return await awaitStartup(promise, budget.signal, stage, () => budget.reasonOf().message)
      } finally {
        budget.cleanup()
      }
    }

    try {
      const initialized = await runStartupRpc(
        'initialize',
        connection.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'dsh-acp-agents', title: 'DSH ACP agents', version: CLIENT_VERSION },
        }),
      )
      if (!isRecord(initialized) || initialized.protocolVersion !== 1) {
        throw new AcpError('initialize', 'the ACP agent does not support protocol version 1')
      }
      authMethodNames = Array.isArray(initialized.authMethods)
        ? initialized.authMethods
          .filter(method => isRecord(method) && typeof method.name === 'string')
          .map(method => (method as Record<string, string>).name)
        : []
      const canLoadSession = isRecord(initialized.agentCapabilities)
        && initialized.agentCapabilities.loadSession === true

      startupStage = 'session'
      if (signal.aborted) throw new AcpError('session', 'ACP session startup was cancelled')

      let sessionId: string | undefined
      let resumed = false

      if (launch.resumeSessionId !== undefined && canLoadSession) {
        activeSessionId = launch.resumeSessionId
        replayingHistory = true
        try {
          await runStartupRpc(
            'session',
            connection.request('session/load', {
              sessionId: launch.resumeSessionId,
              cwd: launch.cwd,
              mcpServers: [],
            }, (loaded) => {
              if (isRecord(loaded) && loaded.configOptions !== undefined) {
                const parsed = parseConfigOptions(loaded.configOptions)
                if (parsed.length > 0) options = parsed
              }
            }),
          )
          sessionId = launch.resumeSessionId
          resumed = true
        } catch (error) {
          if (error instanceof AcpRpcError && !signal.aborted && connection.isOpen) {
            // Session no longer exists on the agent; fall back cleanly to session/new.
            activeSessionId = undefined
            options = []
          } else {
            throw error
          }
        } finally {
          replayingHistory = false
        }
      }

      if (!resumed) {
        await runStartupRpc(
          'session',
          connection.request('session/new', { cwd: launch.cwd, mcpServers: [] }, (created) => {
            if (!isRecord(created) || typeof created.sessionId !== 'string' || created.sessionId === '') {
              throw new AcpError('session', 'the ACP agent did not return a session id')
            }
            sessionId = created.sessionId
            activeSessionId = sessionId
            const parsed = parseConfigOptions(created.configOptions)
            if (parsed.length > 0) options = parsed
          }),
        )
      }

      if (sessionId === undefined) {
        throw new AcpError('session', 'the ACP agent did not return a session id')
      }

      if (!resumed) {
        startupStage = 'configuration'
        const selections: { id: string; value: AcpConfigValue }[] = []
        const modelOption = findOption(options, launch.modelConfigId, 'model', ['model'])
        const effortOption = () => findOption(options, launch.effortConfigId, 'thought_level', ['reasoning_effort', 'effort', 'thought_level'])
        const extraOptions = new Map(Object.entries(launch.sessionOptions ?? {}))

        const applyStartupOption = async (option: AcpConfigOption, value: AcpConfigValue): Promise<void> => {
          if (option.type === 'boolean') {
            if (typeof value !== 'boolean') {
              throw new AcpError('configuration', `the agent exposes "${option.id}" as boolean, not ${typeof value}`)
            }
          } else {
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
          await runStartupRpc(
            'configuration',
            connection.request('session/set_config_option', {
              sessionId,
              configId: option.id,
              value,
            }, (response) => {
              const next = isRecord(response) ? parseConfigOptions(response.configOptions) : []
              if (next.length > 0) options = next
              else options = options.map(opt => opt.id === option.id ? { ...opt, currentValue: value } : opt)
            }),
          )
        }

        const modelValue = launch.model ?? (launch.effort !== undefined && modelOption && modelOption.id !== effortOption()?.id
          ? extraOptions.get(modelOption.id)
          : undefined)
        if (modelValue !== undefined) {
          if (modelOption === undefined) {
            throw new AcpError('configuration', launch.modelConfigId === undefined
              ? 'profile does not expose a model option; pin the model in its command or args'
              : `configured modelConfigId "${launch.modelConfigId}" is not advertised by this agent`)
          }
          selections.push({ id: modelOption.id, value: modelValue })
          await applyStartupOption(modelOption, modelValue)
        }

        if (launch.effort !== undefined) {
          const option = effortOption()
          if (option === undefined) {
            throw new AcpError('configuration', launch.effortConfigId === undefined
              ? 'profile does not expose a reasoning-level option'
              : `configured effortConfigId "${launch.effortConfigId}" is not advertised by this agent`)
          }
          selections.push({ id: option.id, value: launch.effort })
          await applyStartupOption(option, launch.effort)
        }

        for (const [id, value] of extraOptions) {
          if (selections.some(selection => selection.id === id)) continue
          const option = options.find(entry => entry.id === id)
          if (option === undefined) {
            const available = options.map(entry => entry.id).join(', ')
            throw new AcpError(
              'configuration',
              available === ''
                ? `this agent does not advertise any session options (requested "${id}")`
                : `this agent does not advertise a "${id}" session option; available: ${available}`,
            )
          }
          selections.push({ id, value })
          await applyStartupOption(option, value)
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
        authMethodNames,
        options,
        launch.disposeEofGraceMs,
        launch.disposeGraceMs,
        rpcTimeoutMs,
        launch.onDiagnostic,
      )
      return instance
    } catch (error) {
      try {
        await teardownChildProcess({
          child,
          connection,
          cancelSent: false,
          processExit,
          disposeEofGraceMs: launch.disposeEofGraceMs,
          disposeGraceMs: launch.disposeGraceMs,
          onDiagnostic: launch.onDiagnostic,
        })
      } catch (cleanupError) {
        if (cleanupError instanceof AcpCleanupError) {
          launch.onDiagnostic?.(`ACP startup cleanup failed: ${cleanupError.message}`)
        }
      }

      if (startupCancelled || signal.aborted) {
        throw new AcpError('session', 'ACP session startup was cancelled')
      }
      if (childFailure !== undefined) {
        const spawnError = classifySpawnError(childFailure, launch.command)
        if (spawnError !== undefined) throw spawnError
      }
      if (error instanceof AcpRpcError) {
        const hint = error.code === ACP_AUTH_REQUIRED_CODE
          && authMethodNames.length > 0
          ? `; sign in with the agent first (${authMethodNames.join(', ')})`
          : ''
        const label = startupStage === 'initialize'
          ? 'initialization'
          : startupStage === 'configuration'
            ? 'session configuration'
            : 'session setup'
        throw new AcpError(startupStage, `the agent rejected ${label} (ACP code ${String(error.code)})${hint}`)
      }
      if (error instanceof AcpError) throw error
      throw new AcpError(startupStage, error instanceof Error ? error.message : 'the ACP session could not be established')
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  /** Current configuration options, in agent order. */
  get configOptions(): readonly AcpConfigOption[] {
    return this.options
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
   * Send one text prompt and wait for the turn to settle.
   * On timeout, sends `session/cancel` and waits briefly for turn settlement;
   * if the agent still does not settle, disposes the hung process so a later
   * prompt cannot collide with an orphaned turn.
   */
  async prompt(text: string, timeoutMs: number): Promise<string | undefined> {
    if (this.disposal !== undefined || this.failed) throw new AcpError('process', 'the ACP session is closed')
    if (this.running) throw new AcpError('prompt', 'a prompt is already running')
    this.running = true
    this.cancelSent = false
    const pending = this.connection.request('session/prompt', {
      sessionId: this.sessionId,
      prompt: [{ type: 'text', text }],
    })
    this.currentPrompt = pending
    void pending.catch(() => {})

    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(new AcpError('prompt', `ACP prompt timed out after ${formatTimeoutDuration(timeoutMs)}`))
      }, timeoutMs)
    })

    try {
      const result = await Promise.race([pending, timeoutPromise])
      return isRecord(result) && typeof result.stopReason === 'string' ? result.stopReason : undefined
    } catch (error) {
      if (timedOut) {
        this.cancel()
        const settled = await waitWithin(pending, Math.min(2_000, this.disposeEofGraceMs))
        if (!settled) {
          void this.dispose().catch(() => {})
        }
        throw error
      }
      if (error instanceof AcpRpcError) {
        const hint = error.code === ACP_AUTH_REQUIRED_CODE && this.authMethodNames.length > 0
          ? `; sign in with the agent first (${this.authMethodNames.join(', ')})`
          : ''
        throw new AcpError('prompt', `ACP prompt failed (code ${String(error.code)})${hint}`)
      }
      throw error instanceof AcpError ? error : new AcpError('prompt', error instanceof Error ? error.message : 'ACP prompt failed')
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      this.currentPrompt = undefined
      this.cancelSent = false
      this.running = false
    }
  }

  /** Ask the agent to cancel its current turn. */
  cancel(): void {
    if (this.disposal !== undefined) return
    this.sendCancel()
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
    return sent
  }

  /** Apply one session configuration value. */
  async setConfigOption(id: string, value: AcpConfigValue): Promise<void> {
    if (this.disposal !== undefined || this.failed) throw new AcpError('process', 'the ACP session is closed')
    const current = this.options.find(opt => opt.id === id)
    if (current === undefined) {
      throw new AcpError('configuration', `unknown configuration option "${id}"`)
    }
    if (current.type === 'boolean' && typeof value !== 'boolean') {
      throw new AcpError('configuration', `configuration option "${id}" expects a boolean`)
    }
    if (current.type === 'select') {
      if (typeof value !== 'string') {
        throw new AcpError('configuration', `configuration option "${id}" expects a string`)
      }
      const values = optionValues(current)
      if (values.length > 0 && !values.includes(value)) {
        throw new AcpError('configuration', `"${value}" is not offered by "${id}"`)
      }
    }

    const budget = startupBudgetSignal(new AbortController().signal, 'configuration', this.rpcTimeoutMs)
    try {
      const result = await awaitStartup(
        this.connection.request('session/set_config_option', {
          sessionId: this.sessionId,
          configId: id,
          value,
        }),
        budget.signal,
        'configuration',
        () => budget.reasonOf().message,
      )
      const next = isRecord(result) ? parseConfigOptions(result.configOptions) : []
      if (next.length > 0) this.options = next
      else this.options = this.options.map(option => option.id === id ? { ...option, currentValue: value } : option)
    } catch (error) {
      if (error instanceof AcpRpcError) {
        throw new AcpError('configuration', error.message || `ACP configuration failed (code ${String(error.code)})`)
      }
      throw error
    } finally {
      budget.cleanup()
    }
  }

  /** Claim one outstanding permission. Only the first answer can succeed. */
  resolvePermission(requestId: string, optionId: string | undefined): boolean {
    if (this.disposal !== undefined || this.failed) return false
    const resolve = this.permissions.get(requestId)
    if (resolve === undefined) return false
    this.permissions.delete(requestId)
    return resolve(optionId === undefined ? { outcome: 'cancelled' } : { outcome: 'selected', optionId })
  }

  /** Reject all outstanding permission prompts. */
  cancelPermissions(): void {
    for (const resolve of this.permissions.values()) resolve({ outcome: 'cancelled' })
    this.permissions.clear()
  }

  /** Close the connection using the EOF-first teardown ladder. */
  dispose(): Promise<void> {
    this.disposal ??= Promise.resolve().then(async () => {
      const cancelSent = this.sendCancel()
      if (!cancelSent) this.cancelPermissions()
      await teardownChildProcess({
        child: this.child,
        connection: this.connection,
        cancelSent,
        promptResponse: this.currentPrompt,
        processExit: this.processExit,
        disposeEofGraceMs: this.disposeEofGraceMs,
        disposeGraceMs: this.disposeGraceMs,
        onDiagnostic: this.onDiagnostic,
      })
    })
    return this.disposal
  }

  private handleRequest(method: string, params: unknown, respond: Respond): void {
    if (method !== 'session/request_permission') {
      respond({ error: { code: -32601, message: `unsupported client method: ${method}` } })
      return
    }
    if (this.disposal !== undefined || this.failed || !isRecord(params) || params.sessionId !== this.sessionId) {
      respond({ result: { outcome: { outcome: 'cancelled' } } })
      return
    }
    const toolCall = isRecord(params.toolCall) ? extractToolFields(params.toolCall) : undefined
    const title = toolCall?.title
      ?? (typeof params.title === 'string' && params.title.trim() !== '' ? params.title : 'Permission required')
    const requestId = randomUUID()
    this.permissions.set(requestId, outcome => respond({ result: { outcome } }))
    try {
      const accepted = this.callbacks.onPermission({
        requestId,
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
      if (this.permissions.delete(requestId)) throw error
    }
  }

  private fail(error: AcpError): void {
    if (this.failed) return
    this.failed = true
    this.connection.close(error)
    this.cancelPermissions()
    if (this.disposal === undefined) this.callbacks.onExit(error)
  }
}
