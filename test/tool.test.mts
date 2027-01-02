import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeConfig } from '../lib/acp-client.js'
import { canDelegate, createTool, delegationDepth } from '../lib/dsh/delegation/tool.js'
import { createRunOverrides } from '../lib/dsh/delegation/provider.js'
import type { ActivityRow } from '../src/lib/activity.ts'

interface RecordedCall {
  readonly provider?: unknown
  readonly prompt?: readonly { readonly type: string, readonly text?: string }[]
  readonly label?: unknown
  readonly delivery?: unknown
  readonly signal?: AbortSignal
  readonly agentOptions?: unknown
}

type Tool = {
  isConcurrencySafe?: (args: unknown) => boolean
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>
  output: { render: (args: unknown, value: unknown) => { type: string, text?: string }[] }
}

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function config(overrides: Record<string, unknown> = {}) {
  return normalizeConfig({
    profiles: [{ id: 'codex', command: 'npx', args: ['-y', 'codex-acp'], label: 'Codex' }],
    timeoutMs: 60_000,
    ...overrides,
  })
}

/**
 * Fake activation manager modeling DSH `SubagentManager.materializeTracked`:
 * `request.signal` is only observed until publication and detached on return.
 * After publication, only `activation.dispose()` cancels the running child.
 */
function fakeContext(options: {
  readonly result?: Record<string, unknown>
  readonly startError?: Error
  readonly name?: string
  /** Wait for this gate before publishing; if omitted, publishes immediately. */
  readonly startupGate?: Promise<void>
  /** When true, ignore `request.signal` during startup to test publication races. */
  readonly ignoreStartupAbort?: boolean
  /** Keep `activation.result` pending until resolved externally or disposed. */
  readonly manualResult?: boolean
  /** Optional delay before `dispose()` resolves. */
  readonly disposeDelayMs?: number
  readonly disposeError?: Error
} = {}) {
  const calls: RecordedCall[] = []
  let disposed = 0
  let startupSignalDetached = false
  let postPublishSignalEvents = 0
  let resultHandle: Deferred<Record<string, unknown>> | undefined
  const defaultResult = {
    output: [{ type: 'text', text: 'answer' }],
    stopReason: 'completed',
    ...options.result,
  }

  const ctx = {
    logger: { warn() {} },
    subagents: {
      async startActivation(request: RecordedCall) {
        calls.push(request)
        if (options.startError !== undefined) throw options.startError

        const startupSignal = request.signal
        const onStartupAbort = (): void => {
          if (startupSignalDetached) postPublishSignalEvents += 1
        }
        startupSignal?.addEventListener('abort', onStartupAbort, { once: true })

        try {
          if (options.startupGate !== undefined) {
            if (options.ignoreStartupAbort === true || startupSignal === undefined) {
              await options.startupGate
            } else {
              await new Promise<void>((resolve, reject) => {
                if (startupSignal.aborted) {
                  reject(new Error('aborted during startup'))
                  return
                }
                const onAbort = (): void => { reject(new Error('aborted during startup')) }
                startupSignal.addEventListener('abort', onAbort, { once: true })
                void options.startupGate!.then(() => {
                  startupSignal.removeEventListener('abort', onAbort)
                  resolve()
                }, (error) => {
                  startupSignal.removeEventListener('abort', onAbort)
                  reject(error)
                })
              })
            }
          }
          if (options.ignoreStartupAbort !== true && startupSignal?.aborted) {
            throw new Error('aborted before publication')
          }
        } finally {
          // Real SubagentManager unbinds the startup signal before returning.
          startupSignal?.removeEventListener('abort', onStartupAbort)
          startupSignalDetached = true
        }

        const handle = deferred<Record<string, unknown>>()
        resultHandle = handle
        if (options.manualResult !== true) handle.resolve(defaultResult)

        let closing: Promise<void> | undefined
        return {
          childId: 'child-1',
          name: options.name ?? 'agent-1',
          result: handle.promise,
          dispose() {
            disposed += 1
            closing ??= (async () => {
              if (options.disposeDelayMs !== undefined) {
                await new Promise((resolve) => setTimeout(resolve, options.disposeDelayMs))
              }
              handle.resolve({ output: [], stopReason: 'aborted' })
              if (options.disposeError !== undefined) throw options.disposeError
            })()
            return closing
          },
        }
      },
    },
  }

  return {
    ctx,
    calls,
    disposed: () => disposed,
    startupSignalDetached: () => startupSignalDetached,
    postPublishSignalEvents: () => postPublishSignalEvents,
    resolveResult: (value: Record<string, unknown> = defaultResult) => { resultHandle?.resolve(value) },
    rejectResult: (error: unknown) => { resultHandle?.reject(error) },
  }
}

function tool(ctx: unknown, settings = config()): Tool {
  return createTool(ctx as never, settings) as unknown as Tool
}

function makeExec(controller = new AbortController()) {
  return { agent: { session: { header: {} } }, signal: controller.signal }
}

test('starts the child in the background by default and returns the name', async () => {
  const { ctx, calls, disposed } = fakeContext()
  const value = await tool(ctx).execute({ profile: 'codex', prompt: 'review this' }, makeExec())
  assert.equal(value.state, 'started')
  assert.equal(value.name, 'agent-1')
  assert.equal(value.profile, 'codex')
  assert.equal(calls[0]?.provider, 'acp:codex')
  assert.equal(calls[0]?.label, 'ACP Codex')
  assert.equal(calls[0]?.delivery, 'parent')
  assert.equal(disposed(), 0)
})

test('appends the delegation constraints to the child prompt', async () => {
  const { ctx, calls } = fakeContext()
  await tool(ctx).execute({ profile: 'codex', prompt: 'review this' }, makeExec())
  const prompt = calls[0]?.prompt
  const text = Array.isArray(prompt)
    ? prompt.flatMap(block => block.type === 'text' ? [block.text ?? ''] : []).join('')
    : ''
  assert.match(text, /^review this/u)
  assert.match(text, /Delegation constraints:/u)
  assert.match(text, /BypassSandbox/u)
  assert.match(text, /permission request is denied/u)
})

test('waits for the answer inline when wait is true', async () => {
  const { ctx, calls, disposed } = fakeContext()
  const value = await tool(ctx).execute({ profile: 'codex', prompt: 'review this', wait: true }, makeExec())
  assert.equal(value.state, 'completed')
  assert.equal(value.text, 'answer')
  assert.equal(value.stopReason, 'completed')
  assert.equal(calls[0]?.delivery, 'caller')
  assert.equal(disposed(), 1)
})

test('wait:true observes caller cancellation until disposal finishes even with a resolved result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fake = fakeContext({ disposeDelayMs: 50 })
  const controller = new AbortController()
  const pending = tool(fake.ctx).execute({ profile: 'codex', prompt: 'review', wait: true }, makeExec(controller))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fake.disposed(), 1)
  controller.abort()
  t.mock.timers.tick(50)
  await assert.rejects(pending, { name: 'AbortError', message: /was cancelled\.\n\nanswer$/u })
})

test('wait:true reports activation cleanup failure with its already delivered answer', async () => {
  const { ctx } = fakeContext({ disposeError: new Error('cleanup failed') })
  await assert.rejects(tool(ctx).execute({ profile: 'codex', prompt: 'review', wait: true }, makeExec()),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /cleanup/iu)
      assert.match(error.message, /\n\nanswer$/u)
      return true
    })
})

test('reports a failed wait with the diagnostic and partial text', async () => {
  const { ctx } = fakeContext({
    result: {
      output: [{ type: 'text', text: 'half an answer' }],
      stopReason: 'error',
      diagnostic: 'ACP prompt failed (code -32000)',
    },
  })
  await assert.rejects(
    () => tool(ctx).execute({ profile: 'codex', prompt: 'review', wait: true }, makeExec()),
    /did not complete \(error\).*code -32000.*half an answer/su,
  )
})

test('rejects a start failure with the profile id', async () => {
  const { ctx } = fakeContext({ startError: new Error('command not found') })
  await assert.rejects(
    () => tool(ctx).execute({ profile: 'codex', prompt: 'review' }, makeExec()),
    /ACP codex could not start: command not found/u,
  )
})

test('cancels startup for wait:false when caller signal aborts before publication', async () => {
  const gate = deferred<void>()
  const { ctx, calls, disposed } = fakeContext({ startupGate: gate.promise })
  const controller = new AbortController()
  const pending = tool(ctx).execute({ profile: 'codex', prompt: 'review' }, makeExec(controller))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 1)
  controller.abort()
  await assert.rejects(
    () => pending,
    (error: unknown) => error instanceof Error
      && error.name === 'AbortError'
      && /cancelled before it started/u.test(error.message),
  )
  assert.equal(disposed(), 0)
  gate.resolve()
})

test('cancels startup for wait:true when caller signal aborts before publication', async () => {
  const gate = deferred<void>()
  const { ctx, disposed } = fakeContext({ startupGate: gate.promise })
  const controller = new AbortController()
  const pending = tool(ctx).execute({ profile: 'codex', prompt: 'review', wait: true }, makeExec(controller))
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  await assert.rejects(
    () => pending,
    (error: unknown) => error instanceof Error
      && error.name === 'AbortError'
      && /cancelled before it started/u.test(error.message),
  )
  assert.equal(disposed(), 0)
  gate.resolve()
})

test('rejects immediately with AbortError when caller signal is already aborted', async () => {
  const { ctx, calls } = fakeContext()
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => tool(ctx).execute({ profile: 'codex', prompt: 'review' }, makeExec(controller)),
    (error: unknown) => error instanceof Error
      && error.name === 'AbortError'
      && /cancelled before it started/u.test(error.message),
  )
  assert.equal(calls.length, 0)
})

test('wait:false runs independently after publication even when caller signal aborts', async () => {
  const fake = fakeContext({ manualResult: true })
  const controller = new AbortController()
  const value = await tool(fake.ctx).execute({ profile: 'codex', prompt: 'review' }, makeExec(controller))
  assert.equal(value.state, 'started')
  assert.equal(fake.startupSignalDetached(), true)

  controller.abort()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(fake.disposed(), 0)
  fake.resolveResult()
})

test('wait:false enforces whole-run timeoutMs after publication via activation.dispose()', async () => {
  const fake = fakeContext({ manualResult: true })
  const value = await tool(fake.ctx).execute(
    { profile: 'codex', prompt: 'review', timeoutMs: 40 },
    makeExec(),
  )
  assert.equal(value.state, 'started')
  assert.equal(fake.disposed(), 0)

  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(fake.disposed(), 1)
})

test('wait:true cancels a published activation via dispose() when caller aborts after startup', async () => {
  const fake = fakeContext({ manualResult: true, disposeDelayMs: 10 })
  const controller = new AbortController()
  const pending = tool(fake.ctx).execute(
    { profile: 'codex', prompt: 'review', wait: true },
    makeExec(controller),
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(fake.startupSignalDetached(), true)
  assert.equal(fake.disposed(), 0)

  controller.abort()
  await assert.rejects(
    () => pending,
    (error: unknown) => error instanceof Error
      && error.name === 'AbortError'
      && /was cancelled/u.test(error.message),
  )
  assert.ok(fake.disposed() >= 1)
})

test('wait:true enforces whole-run timeoutMs after publication via dispose() without AbortError', async () => {
  const fake = fakeContext({ manualResult: true })
  await assert.rejects(
    () => tool(fake.ctx).execute(
      { profile: 'codex', prompt: 'review', wait: true, timeoutMs: 35 },
      makeExec(),
    ),
    (error: unknown) => error instanceof Error
      && error.name === 'Error'
      && /did not complete \(timed out\)/u.test(error.message),
  )
  assert.ok(fake.disposed() >= 1)
})

test('disposes a published activation when caller abort races with publication', async () => {
  const gate = deferred<void>()
  const fake = fakeContext({ startupGate: gate.promise, ignoreStartupAbort: true, manualResult: true })
  const controller = new AbortController()
  const pending = tool(fake.ctx).execute({ profile: 'codex', prompt: 'review' }, makeExec(controller))
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  gate.resolve()
  await assert.rejects(
    () => pending,
    (error: unknown) => error instanceof Error
      && error.name === 'AbortError'
      && /cancelled before it started/u.test(error.message),
  )
  assert.equal(fake.disposed(), 1)
})

test('reports cleanup failure when cancellation races with publication', async () => {
  const gate = deferred<void>()
  const fake = fakeContext({ startupGate: gate.promise, ignoreStartupAbort: true, disposeError: new Error('private') })
  const controller = new AbortController()
  const pending = tool(fake.ctx).execute({ profile: 'codex', prompt: 'review' }, makeExec(controller))
  controller.abort()
  gate.resolve()
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.equal(error.name, 'AbortError')
    assert.match(error.message, /cancelled before it started/u)
    assert.match(error.message, /activation cleanup failed/u)
    assert.doesNotMatch(error.message, /private/u)
    return true
  })
  assert.equal(fake.disposed(), 1)
})

test('disposes a published activation when timeout races with publication', async () => {
  const gate = deferred<void>()
  const fake = fakeContext({ startupGate: gate.promise, ignoreStartupAbort: true, manualResult: true })
  const pending = tool(fake.ctx).execute(
    { profile: 'codex', prompt: 'review', timeoutMs: 25 },
    makeExec(),
  )
  await new Promise((resolve) => setTimeout(resolve, 45))
  gate.resolve()
  await assert.rejects(
    () => pending,
    (error: unknown) => error instanceof Error
      && error.name === 'Error'
      && /did not start within 25 ms/u.test(error.message),
  )
  assert.equal(fake.disposed(), 1)
})

test('rejects a call deeper than the configured maxDepth', async () => {
  const { ctx, calls } = fakeContext()
  const agent = { session: { header: { origin: 'subagent', delegationDepth: 1 } } }
  await assert.rejects(
    () => tool(ctx).execute({ profile: 'codex', prompt: 'review' }, { agent, signal: new AbortController().signal }),
    /delegation depth 1; maxDepth is 1/u,
  )
  assert.equal(calls.length, 0)
})

test('reads the delegation depth from the header and the runtime option', () => {
  assert.equal(delegationDepth(undefined), 0)
  assert.equal(delegationDepth({} as never), 0)
  assert.equal(delegationDepth({ session: { header: { delegationDepth: 2 } } } as never), 2)
  assert.equal(
    delegationDepth({ session: { header: { delegationDepth: 1 } }, options: { subagentDepth: 3 } } as never),
    3,
  )
  assert.equal(delegationDepth({ session: { header: { delegationDepth: '1' } } } as never), 0)
  assert.equal(canDelegate(undefined, 1), true)
  assert.equal(canDelegate(undefined, 0), false)
  assert.equal(canDelegate({ session: { header: { delegationDepth: 1 } } } as never, 1), false)
  assert.equal(canDelegate({ session: { header: { delegationDepth: 1 } } } as never, 2), true)
})

test('wait:false cleans up caller abort listeners and timeout timer when run finishes', async () => {
  const fake = fakeContext({ manualResult: true })
  const controller = new AbortController()
  let activeListeners = 0
  const signal = new Proxy(controller.signal, {
    get(target, prop, receiver) {
      if (prop === 'addEventListener') {
        return (...args: Parameters<AbortSignal['addEventListener']>) => {
          activeListeners += 1
          return target.addEventListener(...args)
        }
      }
      if (prop === 'removeEventListener') {
        return (...args: Parameters<AbortSignal['removeEventListener']>) => {
          activeListeners -= 1
          return target.removeEventListener(...args)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const value = await tool(fake.ctx).execute(
    { profile: 'codex', prompt: 'review', timeoutMs: 40 },
    { agent: { session: { header: {} } }, signal },
  )
  assert.equal(value.state, 'started')
  assert.equal(activeListeners, 0)

  fake.resolveResult()
  await new Promise((resolve) => setTimeout(resolve, 70))
  assert.equal(fake.disposed(), 0)
})

test('wait:true cleans up caller abort listeners when run finishes', async () => {
  const fake = fakeContext()
  const controller = new AbortController()
  let activeListeners = 0
  const signal = new Proxy(controller.signal, {
    get(target, prop, receiver) {
      if (prop === 'addEventListener') {
        return (...args: Parameters<AbortSignal['addEventListener']>) => {
          activeListeners += 1
          return target.addEventListener(...args)
        }
      }
      if (prop === 'removeEventListener') {
        return (...args: Parameters<AbortSignal['removeEventListener']>) => {
          activeListeners -= 1
          return target.removeEventListener(...args)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const value = await tool(fake.ctx).execute(
    { profile: 'codex', prompt: 'review', wait: true },
    { agent: { session: { header: {} } }, signal },
  )
  assert.equal(value.state, 'completed')
  assert.equal(activeListeners, 0)
})

test('declares concurrency safety and uses configured toolName in argument errors', async () => {
  const { ctx, calls } = fakeContext()
  const custom = tool(ctx, config({ toolName: 'ask_vendor' }))
  assert.equal(custom.isConcurrencySafe?.({ profile: 'codex', prompt: 'hi' }), true)
  await assert.rejects(
    () => custom.execute('not-an-object', makeExec()),
    /ask_vendor arguments must be an object/u,
  )
  await custom.execute({ profile: 'codex', prompt: 'hi', model: 'm1', effort: 'high' }, makeExec())
  assert.equal(calls[0]?.agentOptions, undefined)
})

test('uses a single-line task title and rejects invalid titles before startup', async () => {
  const { ctx, calls } = fakeContext()
  const current = tool(ctx)
  for (const title of ['', '\u001b[0m', '\u202e', '💡'.repeat(81), 42]) {
    await assert.rejects(current.execute({ profile: 'codex', prompt: 'private', title }, makeExec()), /title/u)
  }
  assert.equal(calls.length, 0)
  await current.execute({ profile: 'codex', prompt: 'private', title: ' 核对\u2028分帧 ' }, makeExec())
  await current.execute({ profile: 'codex', prompt: 'private', title: '💡'.repeat(80) }, makeExec())
  assert.deepEqual(calls.map(call => call.label), ['核对 分帧', '💡'.repeat(80)])
})

function observedTool(ctx: unknown) {
  const rows: ActivityRow[] = []
  const overrides = createRunOverrides()
  const tool = createTool(ctx as never, config(), overrides, (sessionId: string, row: ActivityRow) => {
    assert.equal(sessionId, 'parent')
    rows.push(row)
  }) as unknown as Tool
  const controller = new AbortController()
  const exec = { signal: controller.signal, agent: { session: { id: 'parent', header: {} } }, callId: 'call' }
  return { rows, overrides, controller, ask: (args: Record<string, unknown>) =>
    tool.execute({ profile: 'codex', prompt: 'private', title: '任务', ...args }, exec) }
}

test('tracks one background call from negotiation through its final result', async () => {
  const fake = fakeContext({ manualResult: true })
  const { rows, overrides, controller, ask } = observedTool(fake.ctx)
  const prompt = 'Check the parser.\n\n  Keep the original indentation.'
  const pending = ask({ model: 'requested', prompt })
  const request = fake.calls[0] as RecordedCall & { prompt: unknown[] }
  const notify = overrides.take(request.prompt).onActivity
  notify({ model: 'negotiated', currentTool: 'Read file', toolCalls: 1 })
  assert.equal((await pending).state, 'started')
  controller.abort()
  assert.deepEqual(rows.map(r => [r.id, r.state, r.model, r.agentName]), [
    ['call', 'starting', undefined, undefined], ['call', 'running', 'negotiated', undefined],
    ['call', 'running', 'negotiated', 'agent-1'],
  ])
  assert.equal(rows[1].currentTool, 'Read file')
  fake.resolveResult()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(rows.at(-1)?.state, 'completed')
  assert.equal(rows.at(-1)?.title, '任务')
  assert.deepEqual(rows.map(row => row.prompt), [prompt, prompt, prompt, prompt])
  assert.equal(rows.at(-1)?.currentTool, undefined)
  assert.equal(rows.at(-1)?.toolCalls, 1)
  assert.ok(rows.at(-1)!.endedAt! >= rows[0].startedAt)
  notify({ model: 'late', currentTool: 'Late update', toolCalls: 2 })
  assert.equal(rows.at(-1)?.agentName, 'agent-1')
  assert.equal(rows.length, 4)
})

test('the activity row records the actual startup, run and cleanup outcome', async () => {
  for (const stopReason of ['refusal', 'max-tokens', 'aborted', 'error']) {
    const fake = fakeContext({ result: { stopReason } })
    const { ask, rows } = observedTool(fake.ctx)
    await assert.rejects(ask({ wait: true }), /did not complete/u)
    assert.equal(rows.at(-1)?.state, stopReason === 'aborted' ? 'cancelled' : stopReason)
  }
  const cleanup = observedTool(fakeContext({ disposeError: new Error('cleanup') }).ctx)
  await assert.rejects(cleanup.ask({ wait: true }), /cleanup/u)
  assert.equal(cleanup.rows.at(-1)?.state, 'error')
  const abortedCleanup = observedTool(fakeContext({ result: { stopReason: 'aborted' }, disposeError: new Error('cleanup') }).ctx)
  await assert.rejects(abortedCleanup.ask({ wait: true }), /did not complete \(error\)/u)
  assert.equal(abortedCleanup.rows.at(-1)?.state, 'error')
  const failed = observedTool(fakeContext({ startError: new Error('handshake') }).ctx)
  await assert.rejects(failed.ask({ model: 'unconfirmed' }), /handshake/u)
  assert.deepEqual(failed.rows.map(r => r.state), ['starting', 'error'])
  assert.equal(failed.rows.at(-1)?.model, undefined)
  const timeout = observedTool(fakeContext({ manualResult: true }).ctx)
  await assert.rejects(timeout.ask({ wait: true, timeoutMs: 20 }), /timed out/u)
  assert.equal(timeout.rows.at(-1)?.state, 'timeout')
})

test('renders the start notice instead of an empty answer', () => {
  const { ctx } = fakeContext()
  const rendered = tool(ctx).output.render({}, { profile: 'codex', state: 'started', name: 'agent-1' })
  assert.match(rendered[0]?.text ?? '', /Started ACP codex as agent-1/u)
})

test('imposes no default timeout, lets timeoutMs:0 disable configured limits, and validates call timeouts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const unlimitedConfig = normalizeConfig({
    profiles: [{ id: 'codex', command: 'npx', args: ['-y', 'codex-acp'], label: 'Codex' }],
  })
  const defaultFake = fakeContext({ manualResult: true })
  const defaultPending = tool(defaultFake.ctx, unlimitedConfig).execute(
    { profile: 'codex', prompt: 'long task', wait: true },
    makeExec(),
  )
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(2 * 60 * 60 * 1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(defaultFake.disposed(), 0)
  defaultFake.resolveResult()
  const defaultValue = await defaultPending
  assert.equal(defaultValue.state, 'completed')

  const strictConfig = normalizeConfig({
    timeoutMs: 25,
    profiles: [{ id: 'codex', command: 'npx', args: ['-y', 'codex-acp'], label: 'Codex', timeoutMs: 30 }],
  })
  const overrideFake = fakeContext({ manualResult: true })
  const overridePending = tool(overrideFake.ctx, strictConfig).execute(
    { profile: 'codex', prompt: 'override unlimited', wait: true, timeoutMs: 0 },
    makeExec(),
  )
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(2 * 60 * 60 * 1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(overrideFake.disposed(), 0)
  overrideFake.resolveResult()
  assert.equal((await overridePending).state, 'completed')

  const hugeFake = fakeContext()
  assert.equal(
    (await tool(hugeFake.ctx, unlimitedConfig).execute(
      { profile: 'codex', prompt: 'multi-day', timeoutMs: 3_000_000_000 },
      makeExec(),
    )).state,
    'started',
  )
  for (const invalid of [-1, 1.5, Number.NaN, '60']) {
    await assert.rejects(
      () => tool(hugeFake.ctx, unlimitedConfig).execute(
        { profile: 'codex', prompt: 'bad timeout', timeoutMs: invalid },
        makeExec(),
      ),
      /non-negative safe integer/u,
    )
  }
})

test('validates additionalDirectories and keeps mcpServers out of the ask_acp tool schema', async () => {
  const capturedOverrides: ({ readonly additionalDirectories?: readonly string[]; readonly additionalDirectoriesRequired?: boolean } | undefined)[] = []
  const overrides = createRunOverrides()
  let starts = 0
  const ctx = {
    logger: { warn() {} },
    subagents: {
      async startActivation(request: RecordedCall) {
        starts += 1
        capturedOverrides.push(overrides.take(request.prompt ?? []))
        return {
          childId: `child-${String(starts)}`,
          name: `agent-${String(starts)}`,
          result: Promise.resolve({ output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }),
          dispose: async () => {},
        }
      },
    },
  }
  const definition = createTool(ctx as never, config(), overrides) as unknown as Tool & {
    parameters: { additionalProperties?: boolean; properties: Record<string, unknown> }
  }
  assert.equal(definition.parameters.additionalProperties, false)
  assert.equal('mcpServers' in definition.parameters.properties, false)
  assert.equal('additionalDirectories' in definition.parameters.properties, true)

  for (const badDirs of ['not-an-array', [''], ['   '], [42]]) {
    await assert.rejects(
      () => definition.execute(
        { profile: 'codex', prompt: 'inspect', additionalDirectories: badDirs },
        makeExec(),
      ),
      /additionalDirectories/u,
    )
  }
  assert.equal(starts, 0)

  await definition.execute(
    { profile: 'codex', prompt: 'inspect', additionalDirectories: ['/tmp/extra', 'rel'] },
    makeExec(),
  )
  assert.deepEqual(capturedOverrides[0]?.additionalDirectories, ['/tmp/extra', 'rel'])
  assert.equal(capturedOverrides[0]?.additionalDirectoriesRequired, true)

  await definition.execute({ profile: 'codex', prompt: 'empty dirs', additionalDirectories: [] }, makeExec())
  assert.deepEqual(capturedOverrides[1]?.additionalDirectories, [])
  assert.equal(capturedOverrides[1]?.additionalDirectoriesRequired, false)
})
