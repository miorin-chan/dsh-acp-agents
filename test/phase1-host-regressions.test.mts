import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../index.js'
import { createFakeAcp, type FakeAgentApi } from '../fixtures/fake-agent.mts'
import { createMemoryNativeSessions, createMemoryStorage, deferred, makeHarness, waitUntil } from '../fixtures/session-harness.mts'
import {
  AcpConnection,
  AcpError,
  AcpPromptQueue,
  AcpSessionProcess,
  DSH_ACP_CLIENT_INFO,
  MAX_LINE_BYTES,
  MAX_TIMER_DELAY_MS,
  encodeFormElicitationAnswers,
  isSafeRegexPattern,
  normalizeConfig,
  packageVersion,
  parseFormElicitationRequest,
} from '../lib/acp-client.js'
import { openActivityStore } from '../lib/dsh/delegation/activity.js'
import { canDelegate, delegationDepth } from '../lib/dsh/delegation/runner.js'
import { NativeSessionBridge } from '../lib/dsh/bridge/index.js'
import { buildReadPayload, stripReadEnvelope } from '../lib/dsh/bridge/tool-mapper.js'
import { createProvider } from '../lib/dsh/delegation/provider.js'
import { AcpRuntimeSettingsStore, acpSettingsDomain } from '../lib/dsh/sessions/runtime-settings.js'
import { AcpSessionManager } from '../lib/dsh/sessions/manager.js'
import { SESSION_API_PREFIX } from '../lib/dsh/sessions/routes.js'
import { actionSchema } from '../lib/dsh/sessions/schema.js'
import type { ConversationRecord } from '../src/lib/dsh/sessions/schema.ts'
import type {
  AcpActivity,
  AcpActivityTerminalState,
  AcpStoredPrompt,
  PermissionPolicy,
  PresetMode,
} from '../src/lib/acp-client.ts'
import type { ActivityUpdate, TerminalState } from '../src/lib/activity.ts'
import type {
  PermissionPolicy as ProtocolPermissionPolicy,
  PresetMode as ProtocolPresetMode,
} from '../src/lib/session-protocol.ts'
import { createTool } from '../lib/dsh/delegation/tool.js'

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

test('activity and session-protocol stay free of @miorin/acp-client imports while mirroring its types exactly', () => {
  const mirrored: readonly [
    Same<ProtocolPermissionPolicy, PermissionPolicy>,
    Same<ProtocolPresetMode, PresetMode>,
    Same<TerminalState, AcpActivityTerminalState>,
    Same<ActivityUpdate, AcpActivity>,
  ] = [true, true, true, true]
  assert.deepEqual(mirrored, [true, true, true, true])

  const specifier = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](@miorin\/acp-client[^'"]*)['"]/g
  const shipped = [
    'src/lib/activity.ts',
    'src/lib/session-protocol.ts',
    'lib/activity.js',
    'lib/session-protocol.js',
    'dist/types/session-protocol.d.ts',
    'dist/types/companion.d.ts',
  ]
  for (const rel of shipped) {
    const path = join(pkgRoot, rel)
    if (!rel.startsWith('src/') && !existsSync(path)) continue
    const leaks = [...readFileSync(path, 'utf8').matchAll(specifier)].map(match => match[1])
    assert.deepEqual(leaks, [], `${rel} must not import @miorin/acp-client`)
  }
})

test('stripReadEnvelope unwraps bare and multi-tag Read envelopes and leaves other text untouched', () => {
  assert.equal(
    stripReadEnvelope('<path>/w/a.ts</path>\n<type>file</type>\n<content>\n1\talpha\n2\tbeta\n</content>\n\n(End of file - total 2 lines)\n'),
    '1\talpha\n2\tbeta',
  )
  assert.equal(
    stripReadEnvelope('<file>/w/a.ts</file>\n<offset>3</offset>\n<limit>1</limit>\n<total_lines>9</total_lines>\n<content>\n3\tgamma\n</content>\n(Showing lines 3-3 of 9)'),
    '3\tgamma',
  )
  assert.equal(stripReadEnvelope('<content>\r\n1\talpha\r\n</content>'), '1\talpha')
  assert.equal(stripReadEnvelope('<content>\n1\t\n</content>'), '1\t', 'a single blank numbered line survives')
  assert.equal(stripReadEnvelope('<content>\n\n</content>'), '', 'line breaks after <content> and before </content> never overlap')
  assert.equal(stripReadEnvelope('<content>\n</content>'), '')

  const inner = 'const end = "</content>"\n</content>\nlast'
  assert.equal(stripReadEnvelope(`<path>/w/b.ts</path>\n<content>\n${inner}\n</content>`), inner)

  for (const raw of [
    'header\n<content>inline</content>\nfooter',
    '<path>/w/c.txt</path>\nno envelope here',
    '<content>\nbody\n</content>\ntrailing prose',
    '<unknown>x</unknown>\n<content>\nbody\n</content>',
    '<content>\nunterminated',
  ]) {
    assert.equal(stripReadEnvelope(raw), raw, JSON.stringify(raw))
  }

  for (const source of ['alpha\nbeta', 'const end = "</content>"\n</content>', '', '1\t']) {
    const first = buildReadPayload('/w/d.ts', undefined, source)
    const second = buildReadPayload('/w/d.ts', undefined, first.body)
    assert.deepEqual(second, first, `buildReadPayload must round-trip ${JSON.stringify(source)}`)
  }
  assert.deepEqual(buildReadPayload('/w/e.txt', undefined, '<content>\n1\t\n</content>').meta.lines, [{ number: 1, text: '' }])
})

test('AcpSessionManager.dispose awaits an in-flight storage attach before closing acp_session', async () => {
  const order: string[] = []
  const openStarted = deferred<void>()
  const releaseOpen = deferred<void>()
  const table = { get: () => undefined, put: async () => {}, delete: async () => {}, entries: () => [] }
  const facility = {
    open: async () => {
      order.push('opening')
      openStarted.resolve()
      await releaseOpen.promise
      order.push('opened')
      return { table: () => table, close: async () => { order.push('closed') } }
    },
  }
  const ctx = new Context()
  ctx.provide('storageDomain', facility as never)
  createMemoryNativeSessions(ctx)
  const config = normalizeConfig({ profiles: [{ id: 'codex', command: 'fake-codex' }] })
  const manager = new AcpSessionManager(ctx, config, () => { throw new Error('unused') })
  const opening = manager.open()
  await openStarted.promise
  const disposing = manager.dispose().then(() => { order.push('disposed') })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(order, ['opening'], 'dispose must wait for the in-flight attach')
  releaseOpen.resolve()
  await Promise.all([opening, disposing])
  assert.deepEqual(order, ['opening', 'opened', 'closed', 'disposed'])
  await ctx.fiber.dispose()
})

test('AcpRuntimeSettingsStore replays pre-storage patches over stored overrides instead of replacing them', async () => {
  const config = normalizeConfig({ profiles: [{ id: 'codex', command: 'echo' }, { id: 'claude', command: 'echo' }] })
  const makeFacility = (saved: Record<string, unknown> | undefined) => {
    const state = { saved, puts: 0 }
    const facility = {
      open: async () => ({
        close: async () => {},
        table: () => ({
          get: () => state.saved,
          put: async (_key: string, value: Record<string, unknown>) => { state.puts += 1; state.saved = value },
          delete: async () => { state.saved = undefined },
          entries: () => [],
        }),
      }),
    }
    return { state, facility }
  }

  // Storage attaches later through inject: patches made meanwhile merge onto the stored overrides.
  const warnings: string[] = []
  const late = makeFacility({ delegation: true, profiles: { codex: { permission: 'allow' } }, removedProfiles: ['claude'] })
  let attach: ((scope: { storageDomain: unknown }) => void) | undefined
  const store = new AcpRuntimeSettingsStore({
    get: () => undefined,
    inject: ((_deps: readonly string[], callback: (scope: { storageDomain: unknown }) => void) => {
      attach = callback
      return { dispose: () => {} }
    }) as never,
    logger: { warn: (m: string) => warnings.push(m), error: (m: string) => warnings.push(m), debug() {} } as never,
  }, config)
  await store.open()
  const sources: string[] = []
  store.subscribe((source: string) => { sources.push(source) })
  await store.applyPatch({ sessions: false })
  await store.applyPatch({ deleteProfile: 'claude' })
  assert.equal(store.delegationEnabled(), false)
  assert.ok(attach)
  attach({ storageDomain: late.facility })
  await waitUntil(() => store.delegationEnabled())
  assert.deepEqual(late.state.saved, {
    delegation: true,
    sessions: false,
    profiles: { codex: { permission: 'allow' } },
    removedProfiles: ['claude'],
  })
  assert.equal(late.state.puts, 1)
  assert.equal(store.sessionsEnabled(), false)
  assert.equal(store.delegationPermissionOf(config.profiles[0]!), 'allow')
  assert.deepEqual(sources, ['patch', 'patch', 'hydrate'])
  assert.ok(warnings.some(m => m.includes('dropped a runtime settings change') && m.includes('claude')))
  await store.dispose()

  // A facility delivered synchronously by inject hydrates before open() resolves, with no write.
  const sync = makeFacility({ delegation: true })
  const syncStore = new AcpRuntimeSettingsStore({
    get: () => undefined,
    inject: ((_deps: readonly string[], callback: (scope: { storageDomain: unknown }) => void) => {
      callback({ storageDomain: sync.facility })
      return { dispose: () => {} }
    }) as never,
    logger: { warn() {}, error() {}, debug() {} } as never,
  }, config)
  await syncStore.open()
  assert.equal(syncStore.delegationEnabled(), true)
  assert.equal(sync.state.puts, 0)
  await syncStore.dispose()
  await syncStore.dispose()
})

test('stripReadEnvelope preserves inner </content> literals and non-enveloped files', async () => {
  const ctx = new Context()
  const native = createMemoryNativeSessions(ctx)
  const bridge = new NativeSessionBridge(ctx)
  const sessionId = `session-${randomUUID()}`
  const cwd = process.cwd()
  await bridge.createSession({ sessionId, cwd, title: 'Envelope', prompt: 'Read', profileId: 'codex' })

  bridge.upsertTool(sessionId, 'r-clean', { title: 'a.txt', toolKind: 'read', locations: [{ path: `${cwd}/a.txt` }] }, 'in_progress')
  bridge.upsertTool(sessionId, 'r-clean', { detail: '<content>\n1\talpha\n2\tbeta\n</content>' }, 'completed')

  const innerContent = 'const re = /<content>([\\s\\S]*?)<\\/content>/\nconst end = "</content>"'
  bridge.upsertTool(sessionId, 'r-inner', { title: 'b.ts', toolKind: 'read', locations: [{ path: `${cwd}/b.ts` }] }, 'in_progress')
  bridge.upsertTool(sessionId, 'r-inner', { detail: `<content>\n${innerContent}\n</content>` }, 'completed')

  const rawFile = 'header\n<content>inline</content>\nfooter'
  bridge.upsertTool(sessionId, 'r-raw', { title: 'c.txt', toolKind: 'read', locations: [{ path: `${cwd}/c.txt` }] }, 'in_progress')
  bridge.upsertTool(sessionId, 'r-raw', { detail: rawFile }, 'completed')

  await bridge.settleTurn(sessionId, { kind: 'completed' })
  const results = native.stored.get(sessionId)!.events.filter(ev => ev.type === 'tool/result')
  const metaOf = (index: number) => results[index]!.data.meta as { lines: { number: number; text: string }[] }
  assert.deepEqual(metaOf(0).lines, [{ number: 1, text: 'alpha' }, { number: 2, text: 'beta' }])
  assert.deepEqual(metaOf(1).lines.map(l => l.text), innerContent.split('\n'))
  assert.deepEqual(metaOf(2).lines.map(l => l.text), rawFile.split('\n'))
})

test('NativeSessionBridge createSession/createEmptySession await closing and hibernate logs failures', async () => {
  const ctx = new Context()
  const warnings: string[] = []
  ctx.logger = { warn: (msg: string) => { warnings.push(msg) }, error: (msg: string) => { warnings.push(msg) }, debug() {} } as never
  const native = createMemoryNativeSessions(ctx)
  const sessions = (ctx as { get(name: string): unknown }).get('sessions') as {
    flush: (session: unknown) => Promise<void>
  }
  const origFlush = sessions.flush.bind(sessions)
  const releaseFlush = deferred<void>()
  let failFlush = false
  sessions.flush = async (session: unknown) => {
    if (failFlush) throw new Error('disk full')
    await releaseFlush.promise
    return origFlush(session)
  }

  const bridge = new NativeSessionBridge(ctx)
  const id = `session-${randomUUID()}`
  const cwd = process.cwd()
  releaseFlush.resolve()
  await bridge.createEmptySession({ sessionId: id, cwd, title: 'Init' })

  const held = deferred<void>()
  sessions.flush = async () => { await held.promise }
  const closing = bridge.hibernate(id, false)
  let recreated = false
  const recreate = bridge.createEmptySession({ sessionId: id, cwd, title: 'Again' }).then(() => { recreated = true })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(recreated, false, 'createEmptySession must wait for pending hibernate close')
  held.resolve()
  await closing
  await recreate
  assert.equal(recreated, true)

  sessions.flush = async () => { throw new Error('disk full') }
  await bridge.hibernate(id, false)
  assert.ok(warnings.some(msg => msg.includes('flush failed during hibernate') && msg.includes('disk full')))
})

test('deleteSessions sends session/delete on the live idle connection before stopping it', async t => {
  const h = makeHarness(t, { sessionId: 'live-del-1', sessionCapabilities: { resume: true, delete: true } })
  await h.ready
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Hi' })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  await h.manager.deleteSessions([id])
  assert.equal(h.acps.length, 1, 'deleting a live idle session must not spawn a second CLI process')
  assert.ok(h.acps[0]!.recorded.some(r => r.method === 'session/delete' && (r.params as { sessionId?: string }).sessionId === 'live-del-1'))

  // Hibernated (disconnected) session still falls back to cold remote delete.
  const h2 = makeHarness(t, { sessionId: 'cold-del-1', sessionCapabilities: { resume: true, delete: true } })
  await h2.ready
  const id2 = await h2.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Hi' })
  assert.ok(id2)
  await waitUntil(() => h2.manager.conversation(id2)?.status === 'idle')
  await h2.manager.act({ action: 'disconnect', id: id2 })
  await h2.manager.deleteSessions([id2])
  await waitUntil(() => h2.acps.length === 2 && h2.acps[1]!.recorded.some(r => r.method === 'session/delete'))

  // Live session with matching sessionId and canDeleteSession === false must not fall through to cold CLI spawn.
  const h3 = makeHarness(t, { sessionId: 'live-nodelete-1', sessionCapabilities: { resume: true, delete: true } })
  await h3.ready
  const id3 = await h3.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Hi' })
  assert.ok(id3)
  await waitUntil(() => h3.manager.conversation(id3)?.status === 'idle')
  const liveSlot = (h3.manager as unknown as {
    slots: Map<string, { lifecycle: { kind: string; runtime?: Record<string, unknown> } }>
  }).slots.get(id3)
  const liveRuntime = liveSlot?.lifecycle.kind === 'active' ? liveSlot.lifecycle.runtime : undefined
  assert.ok(liveRuntime)
  Object.defineProperty(liveRuntime, 'canDeleteSession', { get: () => false, configurable: true })
  await h3.manager.deleteSessions([id3])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h3.acps.length, 1, 'live session with canDeleteSession === false must not spawn a cold CLI process')
  assert.equal(h3.acps[0]!.recorded.some(r => r.method === 'session/delete'), false)
})

test('act() reads runtime live inside followUps.act after queue wait and wakes a hibernated session', async t => {
  const firstTurn = deferred<string>()
  let turnCount = 0
  const h = makeHarness(t, {
    sessionId: 'wake-after-wait',
    sessionCapabilities: { resume: true },
    onPrompt: () => {
      turnCount += 1
      return turnCount === 1 ? firstTurn.promise : 'end_turn'
    },
  })
  await h.ready
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'First' })
  assert.ok(id)
  await waitUntil(() => turnCount === 1)

  const item1 = randomUUID()
  await h.manager.act({ action: 'enqueue', id, itemId: item1, profileId: 'codex', remoteId: 'wake-after-wait', text: 'Queued 1' })

  const putStarted = deferred<void>()
  const releasePut = deferred<void>()
  h.faults.beforePut = async (table) => {
    if (table === 'queued_prompts') {
      putStarted.resolve()
      await releasePut.promise
    }
  }
  const blockedEnqueue = h.manager.act({
    action: 'enqueue',
    id,
    itemId: randomUUID(),
    profileId: 'codex',
    remoteId: 'wake-after-wait',
    text: 'Queued 2',
  })
  await putStarted.promise
  const sendTask = h.manager.act({ action: 'queue_send', id, itemId: item1, version: 0, mode: 'prompt' })
  await new Promise(resolve => setImmediate(resolve))
  firstTurn.resolve('end_turn')
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  const disconnectTask = h.manager.act({ action: 'disconnect', id })
  await waitUntil(() => h.manager.conversation(id)?.live === false)
  h.faults.beforePut = undefined
  releasePut.resolve()
  await Promise.all([disconnectTask, blockedEnqueue, sendTask])
  await waitUntil(() => turnCount >= 2)
  assert.ok(h.acps.length >= 2, 'queue_send must wake the hibernated session with a restarted process')
  assert.ok(turnCount >= 2)
})

test('beginPromptTurn gives per-profile timeoutMs precedence over global sessionTimeoutMs', async t => {
  const h = makeHarness(
    t,
    { onPrompt: () => new Promise<string>(() => {}) },
    { timeoutMs: 0 },
    { sessionTimeoutMs: 40 },
  )
  await h.ready
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Wait' })
  assert.ok(id)
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(h.manager.conversation(id)?.status, 'running', 'profile timeoutMs: 0 must disable global sessionTimeoutMs')
  await h.manager.act({ action: 'cancel', id, force: true })

  const h2 = makeHarness(
    t,
    { onPrompt: () => new Promise<string>(() => {}) },
    { timeoutMs: 50 },
    { sessionTimeoutMs: 60_000 },
  )
  await h2.ready
  const id2 = await h2.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Timeout' })
  assert.ok(id2)
  await waitUntil(() => h2.manager.conversation(id2)?.status === 'error')
  assert.match(h2.manager.conversation(id2)?.lastError ?? '', /timed out/i)
})

test('host pre-step/session-stop await ready and provider/tool await settingsReady', async () => {
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>()
  const releaseOpen = deferred<void>()
  const errors: string[] = []
  const ctx = new Context()
  const getService = (name: string) => name === 'storageDomain'
    ? {
        open: async (spec: { name: string }) => {
          if (spec.name === acpSettingsDomain.name) {
            await releaseOpen.promise
            return {
              close: async () => {},
              table: () => ({ get: () => ({ delegation: false }), put: async () => {}, delete: async () => {}, entries: () => [] }),
            }
          }
          return {
            close: async () => {},
            table: () => ({ get: () => undefined, put: async () => {}, delete: async () => {}, entries: () => [] }),
          }
        },
      }
    : undefined
  const scope = Object.assign(Object.create(ctx), {
    connection: { fetch: { register: () => () => {} } },
    provide: () => {},
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {}
    },
    effect: (fn: () => () => void) => { fn() },
    logger: { warn: (m: string) => errors.push(m), error: (m: string) => errors.push(m), debug() {} },
    get: getService,
  })
  const hostCtx = Object.assign(Object.create(ctx), {
    subagents: { registerProvider: () => () => {} },
    subprocess: { spawn: () => { throw new Error('unused') } },
    tools: { include: () => () => {} },
    logger: { warn: (m: string) => errors.push(m), error: (m: string) => errors.push(m), debug() {} },
    effect: (fn: () => () => void) => { fn() },
    get: getService,
    inject: (deps: string[], fn: (s: Context) => void) => {
      if (deps.length === 1 && deps[0] === 'connection') fn(scope as Context)
      return { dispose: () => {} }
    },
  })
  apply(hostCtx as Context, { delegation: true, profiles: [{ id: 'codex', command: 'echo', args: [] }] })
  const preStep = listeners.get('agent/pre-step')![0]!
  let calledNext = false
  const preStepPromise = Promise.resolve(preStep({ agent: { session: { id: 'session-x' } } }, () => { calledNext = true }))
  await Promise.resolve()
  assert.equal(calledNext, false, 'agent/pre-step must wait for ready before calling next')
  releaseOpen.resolve()
  await preStepPromise
  assert.equal(calledNext, true)

  const config = normalizeConfig({ delegation: true, profiles: [{ id: 'codex', command: 'echo', args: [] }] })
  const gate = deferred<void>()
  let enabled = true
  const provider = createProvider(
    { get: () => undefined, logger: { warn() {} } as never, subprocess: { spawn: () => { throw new Error('should not spawn') } } as never },
    config.profiles[0]!,
    config,
    undefined,
    undefined,
    () => (enabled ? config.profiles[0] : undefined),
    undefined,
    undefined,
    gate.promise,
  )
  const tool = createTool(
    { get: () => undefined, logger: { warn() {} } as never, subprocess: { spawn: () => { throw new Error('should not spawn') } } as never },
    config,
    undefined,
    undefined,
    () => config.profiles,
    () => enabled,
    gate.promise,
  )
  const pRun = provider.start({ cwd: process.cwd(), prompt: [{ type: 'text', text: 'hi' }], parent: undefined, signal: new AbortController().signal } as never)
  const tRun = tool.execute({ profile: 'codex', prompt: 'hi' }, { callId: 'c1', signal: new AbortController().signal, agent: { session: { header: {} } } } as never)
  enabled = false
  gate.resolve()
  await assert.rejects(pRun, /disabled or removed/)
  await assert.rejects(tRun, /disabled/)
})

test('host agent/pre-step skips the storage wait when interactive sessions are disabled by config', async () => {
  const listeners = new Map<string, (...args: unknown[]) => unknown>()
  const ctx = new Context()
  const hanging = { open: () => new Promise(() => {}) }
  const scope = Object.assign(Object.create(ctx), {
    connection: { fetch: { register: () => () => {} } },
    provide: () => {},
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      listeners.set(event, listener)
      return () => {}
    },
    effect: (fn: () => () => void) => { fn() },
    logger: { warn() {}, error() {}, debug() {} },
    get: (name: string) => (name === 'storageDomain' ? hanging : undefined),
  })
  const hostCtx = Object.assign(Object.create(ctx), {
    subagents: { registerProvider: () => () => {} },
    subprocess: { spawn: () => { throw new Error('unused') } },
    tools: { include: () => () => {} },
    logger: { warn() {}, error() {}, debug() {} },
    effect: (fn: () => () => void) => { fn() },
    get: scope.get,
    inject: (deps: string[], fn: (s: Context) => void) => {
      if (deps.length === 1 && deps[0] === 'connection') fn(scope as Context)
      return { dispose: () => {} }
    },
  })
  apply(hostCtx as Context, { sessions: false, profiles: [{ id: 'codex', command: 'echo', args: [] }] })
  let calledNext = false
  listeners.get('agent/pre-step')!({ agent: { session: { id: 'session-native' } } }, () => { calledNext = true })
  assert.equal(calledNext, true, 'a hung storage backend must not block native steps when sessions are disabled')
})

test('AcpRuntimeSettingsStore serializes applyPatch, rolls back on persist error, aligns idleTimeoutMs schema, and logs open failure', async () => {
  const logs: string[] = []
  const storeErr = new AcpRuntimeSettingsStore(
    {
      get: (name: string) => name === 'storageDomain'
        ? { open: async () => { throw new Error('open boom') } }
        : undefined,
      inject: undefined as never,
      logger: { error: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) } as never,
    },
    normalizeConfig({ profiles: [{ id: 'codex', command: 'echo' }] }),
  )
  await storeErr.open()
  assert.ok(logs.some(m => m.includes('persisted restrictions could not be loaded') && m.includes('open boom')))

  let saved: unknown
  let failPut = false
  let notifications = 0
  const store = new AcpRuntimeSettingsStore(
    {
      get: (name: string) => name === 'storageDomain'
        ? {
            open: async () => ({
              close: async () => {},
              table: () => ({
                get: () => saved,
                put: async (_k: string, v: unknown) => {
                  await new Promise(resolve => setTimeout(resolve, 10))
                  if (failPut) throw new Error('write failed')
                  saved = v
                },
                delete: async () => { saved = undefined },
                entries: () => [],
              }),
            }),
          }
        : undefined,
      inject: undefined as never,
      logger: { error: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) } as never,
    },
    normalizeConfig({ profiles: [{ id: 'codex', command: 'echo' }] }),
  )
  await store.open()
  store.subscribe(() => { notifications += 1 })
  await Promise.all([
    store.applyPatch({ delegation: true }),
    store.applyPatch({ sessions: false }),
  ])
  assert.equal(store.delegationEnabled(), true)
  assert.equal(store.sessionsEnabled(), false)

  failPut = true
  const before = notifications
  await assert.rejects(store.applyPatch({ delegation: false }), /write failed/)
  assert.equal(store.delegationEnabled(), true, 'failed persist must not mutate in-memory overrides')
  assert.equal(notifications, before, 'failed persist must not notify subscribers')

  const schemaRes = acpSettingsDomain.tables.settings.valueSchema.safeParse({
    profiles: { codex: { idleTimeoutMs: MAX_TIMER_DELAY_MS } },
  })
  assert.equal(schemaRes.success, true)
})

test('explicit autonomous turns outlast the quiet timeout, settle on session/wake_end or an idle fallback, and unsolicited chunks still settle', async t => {
  let peer: FakeAgentApi | undefined
  const ctx = new Context()
  ctx.provide('workingDirectory', { defaultDirectory: process.cwd() })
  createMemoryStorage(ctx)
  createMemoryNativeSessions(ctx)
  const fake = createFakeAcp({ sessionId: 'auto-1', onSessionReady(api) { peer = api } })
  const config = normalizeConfig({
    profiles: [{ id: 'codex', label: 'Codex', command: 'fake-codex', args: ['acp'] }],
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
  })
  const manager = new AcpSessionManager(
    ctx,
    config,
    (spec: Parameters<typeof fake.spawn>[0]) => fake.spawn(spec),
    undefined,
    { autonomousQuietMs: 60, explicitAutonomousQuietMs: 400 },
  )
  await manager.open()
  t.after(async () => {
    await manager.dispose()
    await ctx.fiber.dispose()
  })
  const id = await manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Init' })
  assert.ok(id)
  await waitUntil(() => manager.conversation(id)?.status === 'idle' && peer !== undefined)
  assert.ok(peer)
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

  peer.notify('session/autonomous_start', { summary: 'Long pause' })
  await waitUntil(() => manager.conversation(id)?.status === 'running')
  await sleep(180)
  assert.equal(manager.conversation(id)?.status, 'running', 'explicit autonomous turn must stay open past quietTimer')
  peer.notify('session/autonomous_end', { stopReason: 'end_turn' })
  await waitUntil(() => manager.conversation(id)?.status === 'idle')

  peer.notify('session/wake', { summary: 'CI finished' })
  await waitUntil(() => manager.conversation(id)?.status === 'running')
  peer.notify('session/wake_end', { stopReason: 'end_turn' })
  await waitUntil(() => manager.conversation(id)?.status === 'idle')
  assert.equal(manager.conversation(id)?.stopReason, 'end_turn')

  // A wake whose end notification never arrives settles after the idle fallback, refreshed by updates.
  peer.notify('session/wake', { summary: 'Lost end' })
  await waitUntil(() => manager.conversation(id)?.status === 'running')
  await sleep(250)
  peer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still working' } })
  await sleep(250)
  assert.equal(manager.conversation(id)?.status, 'running', 'a live update must refresh the explicit idle fallback')
  await waitUntil(() => manager.conversation(id)?.status === 'idle')

  peer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'unsolicited' } })
  await waitUntil(() => manager.conversation(id)?.status === 'running')
  await waitUntil(() => manager.conversation(id)?.status === 'idle')
})

test('writingTitles refcount and serialization prevent early guard drop and out-of-order title writes', async t => {
  let peer: FakeAgentApi | undefined
  const h = makeHarness(t, { onSessionReady(api) { peer = api } })
  await h.ready
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Hello' })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle' && peer !== undefined)
  assert.ok(peer)

  const calls: string[] = []
  const firstDone = deferred<void>()
  const secondDone = deferred<void>()
  t.mock.method(NativeSessionBridge.prototype, 'writeTitle', async (_id: string, _cwd: string, title: string) => {
    calls.push(`start:${title}`)
    if (title === 'Synced') await firstDone.promise
    if (title === 'User') await secondDone.promise
    calls.push(`end:${title}`)
  })

  peer.update({ sessionUpdate: 'session_info_update', title: 'Synced' })
  await waitUntil(() => calls.includes('start:Synced'))
  const renamePromise = h.manager.act({ action: 'rename', id, title: 'User' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.includes('start:User'), false, 'second writeTitle must wait for first')
  firstDone.resolve()
  await waitUntil(() => calls.includes('start:User'))
  // Still guarded while User write is in flight.
  h.manager.syncExternalTitle(id, 'Stale Echo')
  assert.equal(h.manager.conversation(id)?.title, 'User')
  secondDone.resolve()
  await renamePromise
  assert.deepEqual(calls, ['start:Synced', 'end:Synced', 'start:User', 'end:User'])
})

test('attachExternalSession re-checks duplicate external id after replay and cleans up bridge on late failure', async t => {
  let callIndex = 0
  const releaseFirst = deferred<void>()
  const h = makeHarness(t, () => {
    const idx = callIndex++
    return {
      sessionId: 'ext-1',
      sessionCapabilities: { resume: true },
      loadSession: true,
      loadSessionReplayUpdates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `msg-${idx}` } }],
      onLoadSession: () => {
        if (idx === 0) {
          // Hold the first native replay via createEmptySession hook below.
        }
      },
    }
  })
  await h.ready
  const origCreateEmpty = NativeSessionBridge.prototype.createEmptySession
  let pausedOnce = false
  t.mock.method(NativeSessionBridge.prototype, 'createEmptySession', async function (this: NativeSessionBridge, input: Parameters<NativeSessionBridge['createEmptySession']>[0]) {
    if (!pausedOnce) {
      pausedOnce = true
      await releaseFirst.promise
    }
    return origCreateEmpty.call(this, input)
  })
  const first = h.manager.attachExternalSession({ profileId: 'codex', sessionId: 'ext-1', cwd: process.cwd() })
  const second = h.manager.attachExternalSession({ profileId: 'codex', sessionId: 'ext-1', cwd: process.cwd() })
  await new Promise(resolve => setTimeout(resolve, 40))
  releaseFirst.resolve()
  const results = await Promise.allSettled([first, second])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(results.filter(r => r.status === 'rejected').length, 1)

  const h2 = makeHarness(t, {
    sessionId: 'ext-2',
    loadSession: true,
    loadSessionReplayUpdates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replay' } }],
  })
  await h2.ready
  const hibernateSpy = t.mock.method(NativeSessionBridge.prototype, 'hibernate')
  t.mock.method(NativeSessionBridge.prototype, 'settleTurn', async () => {
    throw new Error('replay settle boom')
  })
  await assert.rejects(
    h2.manager.attachExternalSession({ profileId: 'codex', sessionId: 'ext-2', cwd: process.cwd() }),
    /replay settle boom/,
  )
  assert.ok(hibernateSpy.mock.callCount() >= 1, 'failed attachExternalSession must hibernate created bridge handle')
})

test('AcpSessionProcess startupTimeoutMs exceeding MAX_TIMER_DELAY_MS does not emit TimeoutOverflowWarning', async () => {
  const warnings: Error[] = []
  const onWarning = (warning: Error): void => { warnings.push(warning) }
  process.on('warning', onWarning)
  try {
    const fake = createFakeAcp({ sessionId: 'long-timer' })
    const proc = await AcpSessionProcess.start(
      {
        kind: 'new',
        clientInfo: DSH_ACP_CLIENT_INFO,
        command: 'fake-codex',
        args: ['acp'],
        env: {},
        cwd: process.cwd(),
        disposeEofGraceMs: 40,
        disposeGraceMs: 25,
        startupTimeoutMs: MAX_TIMER_DELAY_MS + 60_000,
        spawn: (spec: Parameters<typeof fake.spawn>[0]) => fake.spawn(spec),
      },
      {
        onUpdate() {},
        onPermission: () => false,
        onExit() {},
      },
      new AbortController().signal,
    )
    await proc.dispose()
  } finally {
    process.off('warning', onWarning)
  }
  assert.equal(warnings.some(w => w.name === 'TimeoutOverflowWarning'), false)
})

test('AcpPromptQueue.discard serializes behind in-flight enqueue and deletes newly added rows', async () => {
  const rows = new Map<string, AcpStoredPrompt>()
  const putStarted = deferred<void>()
  const releasePut = deferred<void>()
  const table = {
    get: (k: string) => rows.get(k),
    entries: () => rows.entries(),
    put: async (k: string, v: AcpStoredPrompt) => {
      putStarted.resolve()
      await releasePut.promise
      rows.set(k, v)
    },
    delete: async (k: string) => { rows.delete(k) },
  }
  const queue = new AcpPromptQueue(() => {})
  const record = { id: 's1', profileId: 'codex', acpSessionId: 'r1', status: 'running' } as ConversationRecord
  queue.attach(table as never, new Map([['s1', record]]))

  const enq = queue.act(
    { action: 'enqueue', id: 's1', itemId: randomUUID(), profileId: 'codex', remoteId: 'r1', text: 'late' },
    () => record,
    async () => {},
    async () => {},
  )
  await putStarted.promise
  const disc = queue.discard('s1')
  releasePut.resolve()
  await Promise.all([enq, disc])
  assert.equal(rows.size, 0)
  assert.equal(queue.view('s1'), undefined)
})

test('AcpConnection enforces UTF-8 MAX_LINE_BYTES, rejects malformed error payloads, logs notification errors, and packageVersion fails fast', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const diagnostics: string[] = []
  let closeError: Error | undefined
  const conn = new AcpConnection(
    stdin,
    stdout,
    () => { throw new Error('boom notification') },
    () => {},
    (err: unknown) => { closeError = err instanceof Error ? err : new Error(String(err)) },
    { onNotificationError: (err: unknown, method: string) => { diagnostics.push(`${method}: ${err instanceof Error ? err.message : String(err)}`) } },
  )
  stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notify/test' })}\n`)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(diagnostics.some(m => m.includes('notify/test') && m.includes('boom notification')))

  const badErrors = [
    { message: 'no code' },
    { code: 'ERR', message: 'string code' },
    null,
    'boom',
  ]
  for (const errPayload of badErrors) {
    const req = conn.request('test/method', {})
    const written = stdin.read()?.toString('utf8') ?? ''
    const match = /"id":(\d+)/.exec(written)
    assert.ok(match)
    stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: Number(match[1]), error: errPayload })}\n`)
    await assert.rejects(req, error => error instanceof AcpError && /malformed JSON-RPC error/.test(error.message))
  }

  // Multi-byte UTF-8: 3 bytes per char, so length < MAX_LINE_BYTES while bytes > MAX_LINE_BYTES.
  const chars = Math.floor(MAX_LINE_BYTES / 2)
  stdout.write('中'.repeat(chars) + '\n')
  await new Promise(resolve => setImmediate(resolve))
  assert.match(closeError?.message ?? '', /oversized ACP protocol line/)

  assert.match(packageVersion(), /^\d+\.\d+\.\d+/)
  assert.throws(() => packageVersion('file:///nonexistent/lib/acp-core.js'))
})

test('elicitation isSafeRegexPattern guards against ReDoS patterns while accepting safe patterns', () => {
  for (const safe of ['^[a-z0-9._-]+$', '^\\d{4}-\\d{2}-\\d{2}$', '^(?:yes|no)$', '^(ab)+$']) {
    assert.equal(isSafeRegexPattern(safe), true, safe)
  }
  for (const unsafe of ['(a+)+$', '([a-z]+)*$', '(a|aa)+$', '((a+))+$', '(a?)+$', '^(a)\\1$', 'a'.repeat(300), 'a{1,2000}']) {
    assert.equal(isSafeRegexPattern(unsafe), false, unsafe)
  }
  const rejectedSchema = parseFormElicitationRequest({
    mode: 'form',
    message: 'Enter code',
    requestedSchema: {
      type: 'object',
      properties: { code: { type: 'string', title: 'Code', pattern: '(a+)+$' } },
    },
  })
  assert.equal(rejectedSchema.ok, false)
  if (!rejectedSchema.ok) assert.equal(rejectedSchema.reason, 'bad-schema')

  // Defense-in-depth: encodeFormElicitationAnswers also rejects unsafe patterns without backtracking.
  const parsed = parseFormElicitationRequest({
    mode: 'form',
    message: 'Enter code',
    requestedSchema: {
      type: 'object',
      properties: { code: { type: 'string', title: 'Code' } },
    },
  })
  assert.equal(parsed.ok, true)
  if (!parsed.ok || parsed.value === undefined) return
  const injected = {
    ...parsed.value,
    fields: parsed.value.fields.map(field =>
      field.kind === 'text' ? { ...field, item: { ...field.item, pattern: '(a+)+$' } } : field,
    ),
  }
  const start = Date.now()
  const encoded = encodeFormElicitationAnswers(injected, [{ id: 'code', selected: [], custom: `${'a'.repeat(50_000)}!` }])
  assert.equal(encoded.ok, false)
  assert.ok(Date.now() - start < 200, 'unsafe peer pattern must not backtrack')
})

test('delegationDepth fails closed when reading agent metadata throws', () => {
  const broken = Object.defineProperty({}, 'session', {
    get() { throw new Error('corrupted session') },
  })
  assert.equal(delegationDepth(broken as never), Number.MAX_SAFE_INTEGER)
  assert.equal(canDelegate(broken as never, 999), false)
})

test('session-schema enforces canonical base64 and strictObject on all actions; routes include issues; activity-store logs invalid rows', async t => {
  const validImg = (data: string) => actionSchema.safeParse({
    action: 'prompt', id: 's1', text: '', attachments: [{ type: 'image', mediaType: 'image/png', data }],
  }).success
  for (const good of ['aW1hZ2U=', 'Zm8=', 'Zg==', 'Zm9v', 'Zm9vZg==']) assert.equal(validImg(good), true, good)
  for (const bad of ['Zh==', 'Zm9=', 'Zg=', 'Zm9', 'Zm9v\n', 'not-base64!!!', 'Zg==Zm9v']) {
    assert.equal(validImg(bad), false, bad)
  }

  const samples: Record<string, unknown>[] = [
    { action: 'create', profileId: 'codex', cwd: '/', initialPrompt: 'hi' },
    { action: 'attach_external', profileId: 'codex', sessionId: 'ext', cwd: '/' },
    { action: 'stage', profileId: 'codex', cwd: '/' },
    { action: 'unstage', id: 'st1' },
    { action: 'stage_config', id: 'st1', optionId: 'mode', value: 'auto' },
    { action: 'prompt', id: 's1', text: 'hi' },
    { action: 'steer', id: 's1', text: 'hi' },
    { action: 'cancel', id: 's1' },
    { action: 'config', id: 's1', optionId: 'mode', value: 'auto' },
    { action: 'permission', id: 's1', requestId: 'r1' },
    { action: 'question', id: 's1', requestId: 'r1', outcome: 'accept', answers: [{ id: 'q1', selected: [] }] },
    { action: 'disconnect', id: 's1' },
    { action: 'rename', id: 's1', title: 'New' },
  ]
  for (const sample of samples) {
    assert.equal(actionSchema.safeParse(sample).success, true, JSON.stringify(sample))
    assert.equal(actionSchema.safeParse({ ...sample, typoField: 1 }).success, false, `extra key must fail for ${String(sample.action)}`)
  }
  assert.equal(actionSchema.safeParse({
    action: 'question', id: 's1', requestId: 'r1', outcome: 'accept', answers: [{ id: 'q1', selected: [], typo: true }],
  }).success, false)

  const h = makeHarness(t, { sessionId: 'r1' })
  await h.ready
  const path = `${SESSION_API_PREFIX}/action`
  const res = await h.routes.get(path)!.fetch(new Request(`http://dsh.local${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'prompt', id: 's1', text: 'hi', unexpected: true }),
  }))
  assert.equal(res.status, 400)
  const payload = await res.json() as { error: { code: string; message: string } }
  assert.equal(payload.error.code, 'invalid-action')
  assert.match(payload.error.message, /unexpected/i)

  const warnings: string[] = []
  const store = openActivityStore(
    {
      logger: { warn: (m: string) => warnings.push(m) },
      effect: () => {},
      inject: () => ({ dispose: () => {} }),
      get: () => undefined,
    } as never,
    'ask_acp',
  )
  store.publish('s1', { id: '', title: 'bad', profile: 'codex', startedAt: -1, state: 'bogus', toolCalls: -1 } as never)
  assert.ok(warnings.some(m => m.includes('invalid activity row')))
})
