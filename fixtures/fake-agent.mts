/**
 * In-process fake ACP agent for the client tests.
 *
 * It implements just enough of ACP v1 to exercise the client's handshake,
 * session options, permission requests, prompt streaming, and cancellation.
 * The fake spawn returns a `SubprocessHandle` backed by `PassThrough` streams,
 * so tests never start a real child process.
 */

import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'

type Message = Record<string, unknown>
type JsonRpcId = string | number

export interface FakeAgentRecorded {
  readonly method: string
  readonly params: unknown
}

export interface FakeAgentOptions {
  readonly protocolVersion?: number
  readonly authMethods?: readonly { id: string, name: string }[]
  readonly configOptions?: readonly unknown[]
  readonly models?: { readonly currentModelId: string }
  readonly sessionId?: string
  /** Exit when stdin closes, like a cooperative agent. Defaults to true. */
  readonly exitsOnEof?: boolean
  /** Keep a simulated descendant alive after EOF until `terminate()` runs. */
  readonly survivingDescendantOnEof?: boolean
  /** Delay range quiescence after `terminate()` by this many ms (models SIGTERM->SIGKILL reap). */
  readonly rangeExitDelayAfterTerminateMs?: number
  /** Never report the managed range as quiet (models `waitForExit` returning `false`). */
  readonly neverQuiesces?: boolean
  /** Reject `waitForExit()` with an error (unobservable range). */
  readonly waitForExitError?: Error
  /** Never answer `initialize`, simulating a child stuck before the handshake. */
  readonly silentInitialize?: boolean
  /** Never answer `session/new`, simulating a child stuck during session setup. */
  readonly silentSessionNew?: boolean
  /** Keep the requested session suspended until the client aborts startup. */
  readonly silentResumeSession?: boolean
  /** Never answer `session/set_config_option`, simulating a hung config RPC. */
  readonly silentSetConfig?: boolean
  /** Never answer `session/set_mode`, simulating a hung mode RPC. */
  readonly silentSetMode?: boolean
  /** Never answer `session/delete`, simulating a hung delete RPC. */
  readonly silentDeleteSession?: boolean
  /** Never answer `_session/steering`, simulating a hung steering RPC. */
  readonly silentSteer?: boolean
  /** Hook invoked when `session/new` arrives before replying (for testing startup client requests). */
  readonly onSessionNew?: (params: Message, api: FakeAgentApi) => Promise<void> | void
  /** Callback invoked when `initialize` is about to reply (can abort signals or delay to test races). */
  readonly onInitialize?: () => Promise<void> | void
  /** Scripted JSON-RPC error returned for `session/new`. */
  readonly sessionNewError?: { readonly code: number, readonly message: string }
  /** Override the entire configuration response to model an incomplete receipt. */
  readonly setConfigResult?: unknown
  /** Scripted JSON-RPC error returned for `session/set_config_option`. */
  readonly setConfigError?: { readonly code: number, readonly message: string }
  /** Scripted JSON-RPC error returned for `session/prompt`. */
  readonly promptError?: { readonly code: number, readonly message: string }
  /** Reject `child.done` asynchronously right after spawn (models ENOENT/EACCES). */
  readonly asyncSpawnError?: Error
  /** Close stdout before rejecting `child.done` on `asyncSpawnError` (models stream-close-first race). */
  readonly closeStdoutBeforeSpawnError?: boolean
  /** Emit an async `'error'` event on `stdin` when the first write arrives (models EPIPE). */
  readonly stdinErrorOnWrite?: Error
  /** Return an alternative to the list with the requested value already applied. */
  readonly onSetConfig?: (params: Message, applied: readonly unknown[], api: FakeAgentApi) => readonly unknown[] | undefined
  /** Emit notifications immediately after a configuration or session response. */
  readonly afterConfigResponse?: (api: FakeAgentApi, selection?: Message) => void
  /** Send updates and return the terminal stop reason or full prompt result object. */
  readonly onPrompt?: (params: Message, api: FakeAgentApi) => Promise<string | Message> | string | Message
  /** Write more notifications immediately after the prompt result or error on the same stream. */
  readonly afterPromptResponse?: (api: FakeAgentApi) => void
  /** Advertise `agentCapabilities.loadSession: true` from `initialize`. */
  readonly loadSession?: boolean
  /** Advertise `agentCapabilities.promptCapabilities` from `initialize`. */
  readonly promptCapabilities?: {
    readonly image?: boolean
    readonly audio?: boolean
    readonly embeddedContext?: boolean
  }
  /** Advertise `agentCapabilities.sessionCapabilities` entries from `initialize`. */
  readonly sessionCapabilities?: {
    readonly list?: boolean
    readonly delete?: boolean
    readonly additionalDirectories?: boolean
    readonly resume?: boolean
    readonly close?: boolean
  }
  /** Advertise `agentCapabilities.mcpCapabilities` entries from `initialize`. */
  readonly mcpCapabilities?: { readonly http?: boolean; readonly sse?: boolean }
  /** Top-level `modes` (`SessionModeState`) returned from `session/new`, `session/load`, or `session/resume`. */
  readonly modes?: {
    readonly currentModeId: string
    readonly availableModes: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
  }
  /** Strictly require `type: "boolean"` on `session/set_config_option` for boolean options. */
  readonly strictBooleanConfig?: boolean
  /** Scripted JSON-RPC error returned for `session/resume`. */
  readonly resumeSessionError?: { readonly code: number, readonly message: string }
  /** Hook called during `session/resume`; may return replacement `configOptions`. */
  readonly onResumeSession?: (params: Message, api: FakeAgentApi) => readonly unknown[] | void
  /** Scripted external sessions returned by `session/list`. */
  readonly externalSessions?: readonly Message[]
  readonly externalSessionsNextCursor?: string
  /** Scripted JSON-RPC error returned for `session/delete`. */
  readonly deleteSessionError?: { readonly code: number, readonly message: string }
  /** Scripted JSON-RPC error returned for `session/close`. */
  readonly closeSessionError?: { readonly code: number, readonly message: string }
  /** Never reply to `session/close` to test bounded teardown. */
  readonly silentCloseSession?: boolean
  /** Advertise top-level `_meta.steering.supported: true` from `initialize`. */
  readonly steering?: boolean
  /** Override top-level `_meta` returned from `initialize`. */
  readonly initializeMeta?: Message
  /** Optional `_meta` nested inside `agentCapabilities` (for verifying top-level-only detection). */
  readonly agentCapabilitiesMeta?: Message
  /** Handle `_session/steering` requests and return their result payload. */
  readonly onSteer?: (params: Message, api: FakeAgentApi) => Promise<Message> | Message
  /** Scripted JSON-RPC error returned for `_session/steering`. */
  readonly steerError?: { readonly code: number, readonly message: string }
  /** Omit the catalog in the load reply but keep it available for set_config_option. */
  readonly omitLoadOptions?: boolean
  /** Scripted JSON-RPC error returned for `session/load`. */
  readonly loadSessionError?: { readonly code: number, readonly message: string }
  /** `session/update` notifications emitted while servicing `session/load` (history replay). */
  readonly loadSessionReplayUpdates?: readonly Message[]
  /** Hook called during `session/load`; may return replacement `configOptions`. */
  readonly onLoadSession?: (params: Message, api: FakeAgentApi) => readonly unknown[] | void
  /** Hook called right after `session/new` or `session/load` replies so tests can emit idle notifications. */
  readonly onSessionReady?: (api: FakeAgentApi, sessionId: string) => void
}

export interface FakeAgentApi {
  /** Write one `session/update` notification (optionally overriding sessionId). */
  update(update: Message, sessionId?: string): void
  /** Write an arbitrary JSON-RPC notification (for testing extension pass-through). */
  notify(method: string, params?: unknown): void
  /** Send an arbitrary client request and await its result or JSON-RPC error. */
  request(method: string, params?: unknown, id?: JsonRpcId): Promise<unknown>
  /** Send `session/request_permission` and await the client's outcome. */
  requestPermission(params: Message, id?: JsonRpcId): Promise<unknown>
  /** Send `elicitation/create` and await the client's outcome. */
  requestElicitation(params: Message, id?: JsonRpcId): Promise<unknown>
  /** Send `$/cancel_request` for an in-flight inbound client request id. */
  cancelRequest(requestId: JsonRpcId): void
  /** Close ACP stdout while the process can still wait for stdin EOF. */
  closeOutput(): void
  /** Resolve when the client sends `session/cancel` for this session. */
  readonly cancelled: Promise<void>
}

interface PendingClientResponse {
  readonly resolve: (value: unknown) => void
}

export interface FakeAcp {
  readonly recorded: FakeAgentRecorded[]
  /** Process-lifecycle facts in the order they happened: `eof` and `terminate`. */
  readonly events: string[]
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  readonly spawnSpecs: SubprocessSpawnSpec[]
}

function deferred<T>(): { promise: Promise<T>, resolve: (value: T) => void, reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function waitWithSignal(pending: Promise<void>, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (signal === undefined) return pending.then(() => true)
  return new Promise<boolean>((resolve, reject) => {
    const onAbort = (): void => { resolve(false) }
    signal.addEventListener('abort', onAbort, { once: true })
    void pending.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve(true)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Create a fake agent and its spawn function.
 * @param options - scripted responses for the methods the client uses.
 * @returns recorded traffic and a `spawn` implementation.
 */
export function createFakeAcp(options: FakeAgentOptions = {}): FakeAcp {
  const recorded: FakeAgentRecorded[] = []
  const spawnSpecs: SubprocessSpawnSpec[] = []
  const events: string[] = []
  function spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    let sessionId = options.sessionId ?? 'sess-test'
    let pendingOptions = options.configOptions ?? []
    let pendingModes = options.modes === undefined
      ? undefined
      : { currentModeId: options.modes.currentModeId, availableModes: options.modes.availableModes.map(m => ({ ...m })) }
    spawnSpecs.push(spec)
    const toChild = new PassThrough()
    const fromChild = new PassThrough()
    const lines = createInterface({ input: toChild, crlfDelay: Infinity })
    lines.on('error', () => {
      // Absorb simulated stdin pipe errors on the reader side of the PassThrough.
    })
    const exit = deferred<SubprocessOutcome>()
    const rangeExit = deferred<void>()
    const pending = new Map<JsonRpcId, PendingClientResponse>()
    const cancel = deferred<void>()
    let nextServerId = 10_000
    let terminated = false
    let finished = false
    let rangeDone = false
    let emittedStdinError = false

    const finishRange = (): void => {
      if (rangeDone || options.neverQuiesces === true) return
      rangeDone = true
      rangeExit.resolve()
    }

    if (options.stdinErrorOnWrite !== undefined) {
      const origWrite = toChild.write.bind(toChild)
      toChild.write = ((...args: Parameters<PassThrough['write']>) => {
        if (!emittedStdinError) {
          emittedStdinError = true
          queueMicrotask(() => { toChild.emit('error', options.stdinErrorOnWrite) })
        }
        return origWrite(...args)
      }) as PassThrough['write']
    }

    if (options.asyncSpawnError !== undefined) {
      const spawnError = options.asyncSpawnError
      if (options.closeStdoutBeforeSpawnError === true) {
        queueMicrotask(() => {
          fromChild.end()
          setTimeout(() => {
            if (!finished) {
              finished = true
              exit.reject(spawnError)
            }
            finishRange()
          }, 5)
        })
      } else {
        queueMicrotask(() => {
          if (!finished) {
            finished = true
            exit.reject(spawnError)
          }
          fromChild.end()
          finishRange()
        })
      }
    }

    const write = (message: Message): void => {
      if (!fromChild.writable) return
      fromChild.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    }

    const api: FakeAgentApi = {
      update(update, targetSessionId = sessionId) {
        if (targetSessionId === sessionId && update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
          pendingOptions = update.configOptions
        }
        write({ method: 'session/update', params: { sessionId: targetSessionId, update } })
      },
      notify(method, params) {
        write(params === undefined ? { method } : { method, params })
      },
      request(method, params, customId) {
        const id: JsonRpcId = customId ?? nextServerId++
        const response = deferred<unknown>()
        pending.set(id, { resolve: response.resolve })
        write(params === undefined ? { id, method } : { id, method, params })
        return response.promise
      },
      requestPermission(params, customId) {
        return api.request('session/request_permission', params, customId)
      },
      requestElicitation(params, customId) {
        return api.request('elicitation/create', params, customId)
      },
      cancelRequest(requestId) {
        write({ method: '$/cancel_request', params: { requestId } })
      },
      closeOutput() { fromChild.end() },
      cancelled: cancel.promise,
    }

    const handleMessage = (message: Message): void => {
      if ((typeof message.id === 'number' || typeof message.id === 'string')
        && (message.result !== undefined || message.error !== undefined)) {
        const entry = pending.get(message.id)
        if (entry !== undefined) {
          pending.delete(message.id)
          entry.resolve(message.error ?? message.result)
        }
        return
      }
      const method = typeof message.method === 'string' ? message.method : ''
      const params = message.params
      if (method === 'session/cancel' || method === '$/cancel_request') {
        recorded.push({ method, params })
        if (method === 'session/cancel') cancel.resolve()
        return
      }
      if (typeof message.id !== 'number') return
      recorded.push({ method, params })
      const requestId = message.id

      void (async (): Promise<void> => {
        try {
          switch (method) {
            case 'initialize': {
              if (options.silentInitialize === true) return
              await options.onInitialize?.()
              const sessionCaps: Message = {}
              if (options.sessionCapabilities?.list === true) sessionCaps.list = {}
              if (options.sessionCapabilities?.delete === true) sessionCaps.delete = {}
              if (options.sessionCapabilities?.additionalDirectories === true) sessionCaps.additionalDirectories = {}
              if (options.sessionCapabilities?.resume === true) sessionCaps.resume = {}
              if (options.sessionCapabilities?.close === true) sessionCaps.close = {}
              const mcpCaps: Message = {}
              if (options.mcpCapabilities?.http === true) mcpCaps.http = true
              if (options.mcpCapabilities?.sse === true) mcpCaps.sse = true
              const agentCapabilities: Message = {
                ...options.loadSession === true ? { loadSession: true } : {},
                ...options.promptCapabilities === undefined ? {} : { promptCapabilities: options.promptCapabilities },
                ...Object.keys(sessionCaps).length === 0 ? {} : { sessionCapabilities: sessionCaps },
                ...Object.keys(mcpCaps).length === 0 ? {} : { mcpCapabilities: mcpCaps },
                ...options.agentCapabilitiesMeta === undefined ? {} : { _meta: options.agentCapabilitiesMeta },
              }
              const topMeta = options.initializeMeta ?? (options.steering === true
                ? { steering: { supported: true } }
                : undefined)
              write({
                id: requestId,
                result: {
                  protocolVersion: options.protocolVersion ?? 1,
                  authMethods: options.authMethods ?? [],
                  agentCapabilities,
                  ...topMeta === undefined ? {} : { _meta: topMeta },
                },
              })
              return
            }
            case 'session/load': {
              const req = (params !== null && typeof params === 'object' ? params : {}) as Message
              const targetSessionId = typeof req.sessionId === 'string' && req.sessionId !== '' ? req.sessionId : sessionId
              if (options.loadSessionReplayUpdates !== undefined) {
                for (const update of options.loadSessionReplayUpdates) {
                  api.update(update, targetSessionId)
                }
              }
              if (options.loadSessionError !== undefined) {
                write({ id: requestId, error: options.loadSessionError })
                return
              }
              sessionId = targetSessionId
              const nextOptions = options.onLoadSession?.(req, api)
              if (nextOptions !== undefined) pendingOptions = nextOptions
              write({
                id: requestId,
                result: {
                  configOptions: options.omitLoadOptions ? undefined : pendingOptions,
                  ...pendingModes === undefined ? {} : { modes: pendingModes },
                  models: options.models,
                },
              })
              options.afterConfigResponse?.(api)
              options.onSessionReady?.(api, sessionId)
              return
            }
            case 'session/resume': {
              if (options.silentResumeSession === true) return
              const req = (params !== null && typeof params === 'object' ? params : {}) as Message
              const targetSessionId = typeof req.sessionId === 'string' && req.sessionId !== '' ? req.sessionId : sessionId
              if (options.resumeSessionError !== undefined) {
                write({ id: requestId, error: options.resumeSessionError })
                return
              }
              sessionId = targetSessionId
              const nextOptions = options.onResumeSession?.(req, api)
              if (nextOptions !== undefined) pendingOptions = nextOptions
              write({
                id: requestId,
                result: {
                  configOptions: pendingOptions,
                  ...pendingModes === undefined ? {} : { modes: pendingModes },
                  models: options.models,
                },
              })
              options.afterConfigResponse?.(api)
              options.onSessionReady?.(api, sessionId)
              return
            }
            case 'session/list': {
              const req = (params !== null && typeof params === 'object' ? params : {}) as Message
              const cwdFilter = typeof req.cwd === 'string' && req.cwd !== '' ? req.cwd : undefined
              const list = (options.externalSessions ?? []).filter(entry =>
                cwdFilter === undefined || entry.cwd === cwdFilter,
              )
              write({
                id: requestId,
                result: {
                  sessions: list,
                  ...options.externalSessionsNextCursor === undefined ? {} : { nextCursor: options.externalSessionsNextCursor },
                },
              })
              return
            }
            case 'session/delete': {
              if (options.silentDeleteSession === true) return
              if (options.deleteSessionError !== undefined) {
                write({ id: requestId, error: options.deleteSessionError })
                return
              }
              write({ id: requestId, result: {} })
              return
            }
            case 'session/close': {
              if (options.silentCloseSession === true) return
              if (options.closeSessionError !== undefined) {
                write({ id: requestId, error: options.closeSessionError })
                return
              }
              write({ id: requestId, result: {} })
              return
            }
            case 'session/set_mode': {
              if (options.silentSetMode === true) return
              const req = (params !== null && typeof params === 'object' ? params : {}) as Message
              const modeId = typeof req.modeId === 'string' ? req.modeId : ''
              if (pendingModes === undefined || !pendingModes.availableModes.some(m => m.id === modeId)) {
                write({ id: requestId, error: { code: -32602, message: `unknown mode "${modeId}"` } })
                return
              }
              pendingModes = { ...pendingModes, currentModeId: modeId }
              write({ id: requestId, result: {} })
              return
            }
            case 'session/new': {
              if (options.silentSessionNew === true) return
              await options.onSessionNew?.((params !== null && typeof params === 'object' ? params : {}) as Message, api)
              if (options.sessionNewError !== undefined) {
                write({ id: requestId, error: options.sessionNewError })
                return
              }
              write({
                id: requestId,
                result: {
                  sessionId,
                  configOptions: pendingOptions,
                  ...pendingModes === undefined ? {} : { modes: pendingModes },
                  models: options.models,
                },
              })
              options.afterConfigResponse?.(api)
              options.onSessionReady?.(api, sessionId)
              return
            }
            case 'session/set_config_option': {
              if (options.silentSetConfig === true) return
              if (options.setConfigError !== undefined) {
                write({ id: requestId, error: options.setConfigError })
                return
              }
              const selection = params as Message
              const target = pendingOptions.find(option =>
                option !== null && typeof option === 'object' && 'id' in option && option.id === selection.configId,
              ) as Message | undefined
              if (options.strictBooleanConfig === true && target?.type === 'boolean' && selection.type !== 'boolean') {
                write({ id: requestId, error: { code: -32602, message: 'boolean config option requires type: "boolean"' } })
                return
              }
              const applied = pendingOptions.map(option => {
                if (option !== null && typeof option === 'object' && 'id' in option && option.id === selection.configId) {
                  return { ...option, currentValue: selection.value }
                }
                return option
              })
              pendingOptions = options.onSetConfig?.(selection, applied, api) ?? applied
              write({ id: requestId, result: options.setConfigResult ?? { configOptions: pendingOptions } })
              options.afterConfigResponse?.(api, selection)
              return
            }
            case 'session/prompt': {
              if (options.promptError !== undefined) {
                write({ id: requestId, error: options.promptError })
                return
              }
              const outcome = await (options.onPrompt?.(params as Message, api) ?? 'end_turn')
              write({ id: requestId, result: typeof outcome === 'string' ? { stopReason: outcome } : outcome })
              return
            }
            case '_session/steering': {
              if (options.silentSteer === true) return
              if (options.steerError !== undefined) {
                write({ id: requestId, error: options.steerError })
                return
              }
              const result = await (options.onSteer?.(params as Message, api) ?? { outcome: 'injected' })
              write({ id: requestId, result })
              return
            }
            default: {
              write({ id: requestId, error: { code: -32601, message: `unsupported method ${method}` } })
            }
          }
        } catch (error) {
          write({ id: requestId, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } })
        } finally {
          if (method === 'session/prompt') options.afterPromptResponse?.(api)
        }
      })()
    }

    lines.on('line', (line) => {
      if (line.trim() === '') return
      try {
        handleMessage(JSON.parse(line) as Message)
      } catch {
        // The client only writes JSON; ignore malformed test input.
      }
    })

    const finiteExit = (): void => {
      if (finished) return
      finished = true
      exit.resolve({ exitCode: 0, signal: null })
    }

    const terminate = (): void => {
      if (terminated) return
      terminated = true
      events.push('terminate')
      toChild.end()
      fromChild.end()
      finiteExit()
      if (options.rangeExitDelayAfterTerminateMs !== undefined) {
        setTimeout(() => { finishRange() }, options.rangeExitDelayAfterTerminateMs)
      } else {
        finishRange()
      }
    }

    // A cooperative agent exits on stdin EOF; the teardown ladder relies on it.
    toChild.on('end', () => {
      if (terminated || options.asyncSpawnError !== undefined) return
      events.push('eof')
      if (options.exitsOnEof !== false) {
        finiteExit()
        if (options.survivingDescendantOnEof !== true) finishRange()
      }
    })

    return {
      stdin: toChild,
      stdout: fromChild,
      stderr: undefined,
      control: undefined,
      collected: {},
      done: exit.promise,
      terminate,
      async waitForExit(signal?: AbortSignal) {
        if (options.waitForExitError !== undefined) throw options.waitForExitError
        if (rangeDone) return true
        return waitWithSignal(rangeExit.promise, signal)
      },
    }
  }

  return { recorded, events, spawn, spawnSpecs }
}
