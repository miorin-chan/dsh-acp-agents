import type { TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { createFakeAcp, type FakeAgentOptions } from './fake-agent.mts'
import { normalizeConfig } from '../lib/acp-client.js'
import type { ProfileConfig } from '../src/lib/acp-client.ts'

export function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
import { AcpSessionManager } from '../lib/dsh/sessions/manager.js'
import { registerSessionRoutes } from '../lib/dsh/sessions/routes.js'

export interface RecordedNativeEvent {
  readonly seq: number
  readonly type: string
  readonly data: Record<string, unknown>
  readonly surfaceOp?: unknown
}

export interface MemoryNativeSession {
  readonly id: string
  readonly cwd: string
  readonly events: RecordedNativeEvent[]
  flushedCount: number
  closedCount: number
  detachedCount: number
  append(batch: readonly unknown[]): RecordedNativeEvent[]
}

export function assertV4ToolInvariants(events: readonly RecordedNativeEvent[]): void {
  let openTurn: number | null = null
  let openStep: number | null = null
  const tools = new Map<string, { name: string; arguments: string; started: boolean }>()

  for (const event of events) {
    if (event.type === 'turn/start') {
      if (openTurn !== null) throw new Error(`turn/start while turn ${openTurn} still open`)
      openTurn = event.data.turn as number
    } else if (event.type === 'step/start') {
      if (openTurn === null || event.data.turn !== openTurn) throw new Error('step/start turn mismatch')
      if (openStep !== null) throw new Error(`step/start while step ${openStep} still open`)
      openStep = event.data.step as number
    } else if (event.type === 'assistant/message') {
      if (event.data.turn !== openTurn || event.data.step !== openStep) {
        throw new Error('assistant/message outside open step')
      }
      const message = event.data.message as { content?: readonly Record<string, unknown>[] }
      for (const block of message.content ?? []) {
        if (block.type !== 'tool-call') continue
        const id = String(block.id)
        if (tools.has(id)) throw new Error(`duplicate advertised tool call ${id}`)
        tools.set(id, { name: String(block.name), arguments: String(block.arguments), started: false })
      }
    } else if (event.type === 'tool/call') {
      const id = String(event.data.callId)
      const pending = tools.get(id)
      if (!pending) throw new Error(`tool/call ${id} has no advertised tool-call block`)
      if (pending.started || pending.name !== event.data.name || pending.arguments !== event.data.arguments) {
        throw new Error(`tool/call ${id} does not match advertised tool-call`)
      }
      pending.started = true
    } else if (event.type === 'tool/result') {
      const message = event.data.message as { toolCallId?: string }
      const id = String(message.toolCallId)
      const pending = tools.get(id)
      if (!pending || !pending.started) throw new Error(`tool/result ${id} without started tool/call`)
      tools.delete(id)
    } else if (event.type === 'step/end') {
      if (tools.size > 0) throw new Error(`step/end leaves unsettled tools: ${[...tools.keys()].join(', ')}`)
      if (event.data.turn !== openTurn || event.data.step !== openStep) throw new Error('step/end mismatch')
      openStep = null
    } else if (event.type === 'turn/end') {
      if (tools.size > 0) throw new Error(`turn/end leaves unsettled tools: ${[...tools.keys()].join(', ')}`)
      if (openStep !== null) throw new Error('turn/end while step still open')
      if (event.data.turn !== openTurn) throw new Error('turn/end mismatch')
      openTurn = null
    } else if (event.type === 'session/title') {
      const seqs = event.data.messageSeqs as unknown[]
      const source = event.data.source as { kind?: string }
      if (source?.kind === 'user' && seqs.length !== 0) {
        throw new Error('user session/title must have empty messageSeqs')
      }
    }
  }
}

export function assertDeepSeekMessagesInvariants(events: readonly RecordedNativeEvent[]): void {
  type WireBlock =
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'thinking' }
    | { readonly type: 'tool_use'; readonly id: string }
    | { readonly type: 'tool_result'; readonly tool_use_id: string }
  const messages: { role: 'user' | 'assistant'; content: WireBlock[] }[] = []

  for (const event of events) {
    if (event.surfaceOp !== 'append') continue
    if (event.type === 'system/message') continue

    let wireRole: 'user' | 'assistant'
    let content: WireBlock[]
    if (event.type === 'assistant/message') {
      const message = event.data.message as { content?: readonly Record<string, unknown>[] }
      content = (message.content ?? []).flatMap((block): WireBlock[] => {
        if (block.type === 'text') {
          const text = typeof block.text === 'string' ? block.text : ''
          return text.length === 0 ? [] : [{ type: 'text', text }]
        }
        if (block.type === 'reasoning') return [{ type: 'thinking' }]
        if (block.type === 'tool-call') return [{ type: 'tool_use', id: String(block.id) }]
        return []
      })
      if (content.length === 0) continue
      wireRole = 'assistant'
    } else if (event.type === 'tool/result') {
      const message = event.data.message as { toolCallId?: string }
      content = [{ type: 'tool_result', tool_use_id: String(message.toolCallId) }]
      wireRole = 'user'
    } else if (event.type === 'user/message') {
      const raw = (event.data.content as readonly Record<string, unknown>[] | undefined) ?? []
      content = raw.flatMap((block): WireBlock[] => {
        if (block.type === 'text') {
          const text = typeof block.text === 'string' ? block.text : ''
          return text.length === 0 ? [] : [{ type: 'text', text }]
        }
        return []
      })
      if (content.length === 0) continue
      wireRole = 'user'
    } else {
      continue
    }

    const previous = messages.at(-1)
    if (previous?.role === wireRole) previous.content.push(...content)
    else messages.push({ role: wireRole, content })
  }

  let pending = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      const calls = message.content.filter(block => block.type === 'tool_use')
      pending = new Set(calls.map(block => block.id))
      if (pending.size !== calls.length) {
        throw new Error('DeepSeek Messages duplicate tool call id')
      }
    } else {
      const results = message.content.filter(block => block.type === 'tool_result')
      for (const result of results) {
        if (!pending.delete(result.tool_use_id)) {
          throw new Error('DeepSeek Messages tool result has no matching call')
        }
      }
      if (pending.size > 0) {
        throw new Error('DeepSeek Messages tool calls need immediate results')
      }
    }
  }
  if (pending.size > 0) {
    throw new Error('DeepSeek Messages history ends with unresolved tools')
  }
}

export interface MemoryAgentPresetsHook {
  resolve?(id?: string): Promise<{ readonly id: string; readonly broken?: string }>
  presetForSession?(session: MemoryNativeSession): string | null
  composedPreset?(ctx: Context): string | undefined
  select?(
    agent: { readonly id: string; readonly ctx?: Context; readonly session: MemoryNativeSession },
    agentPreset: string,
  ): Promise<string>
}

export interface MemoryNativeAgent {
  readonly id: string
  readonly ctx: Context
  readonly session: MemoryNativeSession
  readonly cachedLastTurn: number
  readonly agentOptions?: Record<string, unknown>
  readonly meta?: { readonly cwd?: string }
}

export function createMemoryNativeSessions(
  ctx: Context,
  options: { readonly agentPresets?: MemoryAgentPresetsHook } = {},
) {
  const stored = new Map<string, MemoryNativeSession>()
  const live = new Map<string, MemoryNativeSession>()
  const liveAgents = new Map<string, MemoryNativeAgent>()
  const openWriters = new Set<string>()
  const createCalls: string[] = []
  const resumeCalls: string[] = []
  const disposedAgents = { count: 0 }
  const attached = new Map<string, string[]>()
  const streams: { sessionId: string; frame: Record<string, unknown> }[] = []
  const statuses: { sessionId: string; running: boolean }[] = []
  const resolvedAgents: string[] = []
  const callLog: string[] = []
  const hooks: { resolveAgent?: (sessionId: string) => Promise<unknown> } = {}

  const makeSessionObj = (id: string, cwd: string, existingEvents: RecordedNativeEvent[] = []): MemoryNativeSession => {
    const events = existingEvents
    const obj: MemoryNativeSession = {
      id,
      cwd,
      events,
      flushedCount: 0,
      closedCount: 0,
      detachedCount: 0,
      append(batch) {
        const added: RecordedNativeEvent[] = []
        for (const item of batch) {
          const tuple = item as [string, Record<string, unknown>, { surfaceOp?: unknown }?]
          const event: RecordedNativeEvent = {
            seq: events.length,
            type: tuple[0],
            data: structuredClone(tuple[1]),
            ...tuple[2]?.surfaceOp === undefined ? {} : { surfaceOp: tuple[2].surfaceOp },
          }
          events.push(event)
          added.push(event)
        }
        return added
      },
    }
    return obj
  }

  const assertWriterFree = (id: string): void => {
    if (openWriters.has(id)) {
      throw Object.assign(new Error(`session "${id}" writer is already owned`), { name: 'SessionAlreadyOwnedError' })
    }
  }

  const wrapWriter = (id: string, session: MemoryNativeSession) => {
    openWriters.add(id)
    let closed = false
    return {
      session,
      async flush() { callLog.push(`data.flush:${id}`) },
      async close() {
        if (closed) return
        closed = true
        session.closedCount += 1
        callLog.push(`data.close:${id}`)
        openWriters.delete(id)
      },
    }
  }

  const sessionData = {
    async create(id: string, meta: { cwd: string }) {
      assertWriterFree(id)
      callLog.push(`create:${id}`)
      const rec = makeSessionObj(id, meta.cwd)
      stored.set(id, rec)
      return wrapWriter(id, rec)
    },
    async open(id: string, _options?: { mode?: 'write' }) {
      assertWriterFree(id)
      callLog.push(`open:${id}`)
      const existing = stored.get(id)
      if (!existing) throw new Error(`missing session ${id}`)
      return wrapWriter(id, existing)
    },
  }
  ctx.provide('sessionData', sessionData)

  const sessions = {
    get(id: string) { return live.get(id) },
    prepare(data: { session: MemoryNativeSession }, _options?: { mode?: 'create' | 'restore' }) {
      callLog.push(`prepare:${data.session.id}`)
      return data.session
    },
    enter(session: MemoryNativeSession) {
      callLog.push(`enter:${session.id}`)
      live.set(session.id, session)
      return () => {
        session.detachedCount += 1
        callLog.push(`detach:${session.id}`)
        if (live.get(session.id) === session) live.delete(session.id)
      }
    },
    announce(session: MemoryNativeSession) {
      callLog.push(`announce:${session.id}`)
    },
    async flush(session: MemoryNativeSession) {
      session.flushedCount += 1
      callLog.push(`sessions.flush:${session.id}`)
    },
  }
  ctx.provide('sessions', sessions)

  const turnBoundaryOf = (session: MemoryNativeSession) => {
    let lastTurn = 0
    for (const ev of session.events) {
      if ((ev.type === 'turn/start' || ev.type === 'turn/end') && typeof ev.data.turn === 'number') {
        if (ev.data.turn > lastTurn) lastTurn = ev.data.turn
      }
    }
    return { lastTurn }
  }

  const mountAgent = async (
    id: string,
    mode: 'create' | 'restore',
    cwd: string,
    agentOptions?: Record<string, unknown>,
    meta?: { readonly cwd?: string },
  ) => {
    const data = mode === 'create'
      ? await sessionData.create(id, { cwd })
      : await sessionData.open(id, { mode: 'write' })
    const session = sessions.prepare(data, { mode })
    await data.flush()
    const detach = sessions.enter(session)
    sessions.announce(session)
    const agentsSvc = ctx.get('agents') as unknown as { turnBoundaryOf(target: MemoryNativeSession): { readonly lastTurn: number } }
    const agent: MemoryNativeAgent = {
      id,
      ctx: new Context(),
      session,
      cachedLastTurn: agentsSvc.turnBoundaryOf(session).lastTurn,
      ...agentOptions === undefined ? {} : { agentOptions },
      ...meta === undefined ? {} : { meta },
    }
    liveAgents.set(id, agent)
    let disposed = false
    return {
      agent,
      async dispose() {
        if (disposed) return
        disposed = true
        disposedAgents.count += 1
        if (liveAgents.get(id) === agent) liveAgents.delete(id)
        await data.close()
        detach()
      },
    }
  }

  const workspacePath = process.cwd()
  const ws = {
    id: 'ws-default',
    defaultEnvironmentId: 'env-default',
    async attachSession(sessionId: string) {
      const list = attached.get(ws.id) ?? []
      if (!list.includes(sessionId)) list.push(sessionId)
      attached.set(ws.id, list)
    },
  }
  ctx.provide('workspaceRegistry', {
    get(id: string) { return id === ws.id ? ws : undefined },
    list() { return [ws] },
    environments: {
      mainDirectory(envId: string) {
        if (envId !== ws.defaultEnvironmentId) throw new Error(`unknown environment: ${envId}`)
        return workspacePath
      },
    },
  })
  ctx.provide('sessionController', {
    async resolveAgent(sessionId: string) {
      resolvedAgents.push(sessionId)
      callLog.push(`resolveAgent:${sessionId}`)
      if (hooks.resolveAgent !== undefined) return await hooks.resolveAgent(sessionId)
      const existing = (ctx.get('agents') as { get?(id: string): MemoryNativeAgent | undefined } | undefined)?.get?.(sessionId)
        ?? liveAgents.get(sessionId)
      if (existing !== undefined) return { agent: existing }
      const rec = stored.get(sessionId)
      if (rec === undefined) {
        return { agent: { id: sessionId, ctx: new Context(), session: undefined } }
      }
      try {
        const handle = await mountAgent(sessionId, 'restore', rec.cwd)
        resumeCalls.push(sessionId)
        return { agent: handle.agent }
      } catch (error) {
        if (error instanceof Error && error.name === 'SessionAlreadyOwnedError') {
          return { error: { code: 'session/writer-held', message: error.message } }
        }
        throw error
      }
    },
  })
  if (options.agentPresets !== undefined) {
    ctx.provide('agentPresets', options.agentPresets)
  }
  ctx.provide('agents', {
    get(id: string) { return liveAgents.get(id) },
    turnBoundaryOf,
    async create(options: { sessionId: string; agentOptions?: Record<string, unknown>; meta?: { readonly cwd?: string } }) {
      createCalls.push(options.sessionId)
      return mountAgent(options.sessionId, 'create', options.meta?.cwd ?? process.cwd(), options.agentOptions, options.meta)
    },
    async resume(options: { resumeSessionId: string; agentOptions?: Record<string, unknown> }) {
      resumeCalls.push(options.resumeSessionId)
      return mountAgent(options.resumeSessionId, 'restore', stored.get(options.resumeSessionId)?.cwd ?? process.cwd(), options.agentOptions)
    },
  })

  ctx.on('agent/assistant-stream' as never, ((payload: { agent: { session: { id: string } }; frame: Record<string, unknown> }) => {
    streams.push({ sessionId: payload.agent.session.id, frame: payload.frame })
  }) as never)
  ctx.on('api-session/status' as never, ((sessionId: string, running: boolean) => {
    statuses.push({ sessionId, running })
  }) as never)

  return {
    stored,
    live,
    liveAgents,
    openWriters,
    createCalls,
    resumeCalls,
    disposedAgents,
    attached,
    streams,
    statuses,
    resolvedAgents,
    callLog,
    workspace: ws,
    hooks,
  }
}

export function createMemoryStorage(ctx: Context) {
  const faults: {
    refusePut: boolean
    beforePut?: (table: string, key: string, value: unknown) => Promise<void> | void
    beforeDelete?: (table: string, key: string) => Promise<void> | void
  } = { refusePut: false }
  const domains = new Map<string, { tables: Record<string, Record<string, unknown>>; global: unknown }>()
  const kv = {
    async open(descriptor: { name?: string }) {
      const name = descriptor?.name ?? 'default'
      let bucket = domains.get(name)
      if (bucket === undefined) {
        bucket = { tables: {}, global: null }
        domains.set(name, bucket)
      }
      return {
        async loadAll() {
          return structuredClone(bucket)
        },
        async putRecord(table: string, key: string, value: unknown) {
          await faults.beforePut?.(table, key, value)
          if (faults.refusePut) throw Error('simulated storage loss')
          bucket.tables[table] ??= {}
          bucket.tables[table][key] = structuredClone(value)
        },
        async deleteRecord(table: string, key: string) {
          await faults.beforeDelete?.(table, key)
          if (bucket.tables[table] !== undefined) delete bucket.tables[table][key]
        },
        async close() {},
      }
    },
  }
  ctx.provide('storage', { backend: { get: () => ({ kv }) } })
  const facility = new DomainFacility(ctx, { backend: 'memory' })
  ctx.provide('storageDomain', facility)
  return { domains, facility, faults }
}

export async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

export function makeHarness(
  t: TestContext,
  fakeOptions: FakeAgentOptions | ((count: number) => FakeAgentOptions) = {},
  profileOverrides: Partial<ProfileConfig> = {},
  topOverrides: { readonly sessionTimeoutMs?: number; readonly sessionIdleTimeoutMs?: number } = {},
  existingStorage?: ReturnType<typeof createMemoryStorage>['domains'],
) {
  const ctx = new Context()
  const routes = new Map<string, ConnectionFetchRoute>()
  ctx.provide('connection', {
    fetch: {
      register(route: ConnectionFetchRoute) {
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
    },
  })
  ctx.provide('workingDirectory', { defaultDirectory: process.cwd() })
  const store = createMemoryStorage(ctx)
  const native = createMemoryNativeSessions(ctx)
  if (existingStorage !== undefined) {
    for (const [key, val] of existingStorage) store.domains.set(key, structuredClone(val))
  }

  let spawns = 0
  const acps: ReturnType<typeof createFakeAcp>[] = []
  const spawn = (spec: Parameters<ReturnType<typeof createFakeAcp>['spawn']>[0]) => {
    const opts = typeof fakeOptions === 'function' ? fakeOptions(spawns) : fakeOptions
    spawns += 1
    const fake = createFakeAcp(opts)
    acps.push(fake)
    return fake.spawn(spec)
  }

  const config = normalizeConfig({
    profiles: [{
      id: 'codex',
      label: 'Codex',
      command: 'fake-codex',
      args: ['acp'],
      ...profileOverrides,
    }],
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    ...topOverrides.sessionTimeoutMs === undefined ? {} : { sessionTimeoutMs: topOverrides.sessionTimeoutMs },
    ...topOverrides.sessionIdleTimeoutMs === undefined ? {} : { sessionIdleTimeoutMs: topOverrides.sessionIdleTimeoutMs },
  })

  const manager = new AcpSessionManager(ctx, config, spawn)
  const ready = manager.open()
  registerSessionRoutes(ctx, manager, ready)

  t.after(async () => {
    await manager.dispose()
    await ctx.fiber.dispose()
  })

  return { ctx, manager, ready, routes, acps, native, domains: store.domains, faults: store.faults }
}
