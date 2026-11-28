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

export interface FakeAgentRecorded {
  readonly method: string
  readonly params: unknown
}

export interface FakeAgentOptions {
  readonly protocolVersion?: number
  readonly authMethods?: readonly { id: string, name: string }[]
  readonly configOptions?: readonly unknown[]
  readonly sessionId?: string
  /** Exit when stdin closes, like a cooperative agent. Defaults to true. */
  readonly exitsOnEof?: boolean
  /** Never answer `initialize`, simulating a child stuck before the handshake. */
  readonly silentInitialize?: boolean
  /** Return replacement configOptions, or undefined to keep the current list. */
  readonly onSetConfig?: (params: Message, current: readonly unknown[]) => readonly unknown[] | undefined
  /** Send updates and return the terminal stop reason. */
  readonly onPrompt?: (params: Message, api: FakeAgentApi) => Promise<string> | string
}

export interface FakeAgentApi {
  /** Write one `session/update` notification. */
  update(update: Message): void
  /** Send `session/request_permission` and await the client's outcome. */
  requestPermission(params: Message): Promise<unknown>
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

function deferred<T>(): { promise: Promise<T>, resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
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
  let pendingOptions = [...options.configOptions ?? []]

  function spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    spawnSpecs.push(spec)
    const toChild = new PassThrough()
    const fromChild = new PassThrough()
    const lines = createInterface({ input: toChild, crlfDelay: Infinity })
    const exit = deferred<SubprocessOutcome>()
    const pending = new Map<number, PendingClientResponse>()
    const cancel = deferred<void>()
    let nextServerId = 10_000
    let terminated = false
    let finished = false

    const write = (message: Message): void => {
      if (!fromChild.writable) return
      fromChild.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
    }

    const api: FakeAgentApi = {
      update(update) {
        write({ method: 'session/update', params: { sessionId: options.sessionId ?? 'sess-test', update } })
      },
      requestPermission(params) {
        const id = nextServerId++
        const response = deferred<unknown>()
        pending.set(id, { resolve: response.resolve })
        write({ id, method: 'session/request_permission', params })
        return response.promise
      },
      cancelled: cancel.promise,
    }

    const handleMessage = (message: Message): void => {
      if (typeof message.id === 'number' && (message.result !== undefined || message.error !== undefined)) {
        const entry = pending.get(message.id)
        if (entry !== undefined) {
          pending.delete(message.id)
          entry.resolve(message.error ?? message.result)
        }
        return
      }
      const method = typeof message.method === 'string' ? message.method : ''
      const params = message.params
      if (method === 'session/cancel') {
        recorded.push({ method, params })
        cancel.resolve()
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
              write({
                id: requestId,
                result: {
                  protocolVersion: options.protocolVersion ?? 1,
                  authMethods: options.authMethods ?? [],
                  agentCapabilities: {},
                },
              })
              return
            }
            case 'session/new': {
              write({
                id: requestId,
                result: {
                  sessionId: options.sessionId ?? 'sess-test',
                  configOptions: pendingOptions,
                },
              })
              return
            }
            case 'session/set_config_option': {
              const replacement = options.onSetConfig?.(params as Message, pendingOptions)
              if (replacement !== undefined) pendingOptions = [...replacement]
              write({ id: requestId, result: { configOptions: pendingOptions } })
              return
            }
            case 'session/prompt': {
              const reason = await (options.onPrompt?.(params as Message, api) ?? 'end_turn')
              write({ id: requestId, result: { stopReason: reason } })
              return
            }
            default: {
              write({ id: requestId, error: { code: -32601, message: `unsupported method ${method}` } })
            }
          }
        } catch (error) {
          write({ id: requestId, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } })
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
    }

    // A cooperative agent exits on stdin EOF; the teardown ladder relies on it.
    toChild.on('end', () => {
      if (terminated) return
      events.push('eof')
      if (options.exitsOnEof !== false) finiteExit()
    })

    return {
      stdin: toChild,
      stdout: fromChild,
      stderr: undefined,
      control: undefined,
      collected: {},
      done: exit.promise,
      terminate,
      async waitForExit() { return true },
    }
  }

  return { recorded, events, spawn, spawnSpecs }
}
