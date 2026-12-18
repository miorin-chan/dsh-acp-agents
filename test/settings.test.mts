import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { createElement, type ComponentType } from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { createFakeAcp, type FakeAgentOptions } from '../fixtures/fake-agent.mts'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'
import { normalizeConfig, type ProfileConfig } from '../lib/config.js'
import { createProvider } from '../lib/provider.js'
import { AcpRuntimeSettingsStore } from '../lib/runtime-settings.js'
import { AcpSessionManager } from '../lib/session-manager.js'
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_IDLE_TIMEOUT_MS,
  SETTINGS_API_PATH,
  type AcpEffectiveSettingsView,
  type AcpSettingsResponse,
} from '../lib/session-protocol.js'
import { registerSessionRoutes, SESSION_API_PREFIX } from '../lib/session-routes.js'
import { SETTINGS_NS, settingsLabels } from '../src/client/settings-locales.ts'

const appRequire = createRequire(import.meta.url)

function createMemoryStorage(ctx: Context) {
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
          bucket.tables[table] ??= {}
          bucket.tables[table][key] = structuredClone(value)
        },
        async deleteRecord(table: string, key: string) {
          if (bucket.tables[table] !== undefined) delete bucket.tables[table][key]
        },
        async writeSingle(snapshot: { tables?: Record<string, Record<string, unknown>>; global?: unknown }) {
          bucket.tables = structuredClone(snapshot.tables ?? {})
          bucket.global = structuredClone(snapshot.global ?? null)
        },
        async close() {},
      }
    },
  }
  ctx.provide('storage', { backend: { get: () => ({ kv }) } })
  const facility = new DomainFacility(ctx, { backend: 'memory' })
  ctx.provide('storageDomain', facility)
  return { domains, facility }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function makeHarness(
  t: TestContext,
  options: {
    readonly fakeOptions?: FakeAgentOptions | ((count: number) => FakeAgentOptions)
    readonly profiles?: readonly Partial<ProfileConfig>[]
    readonly sessions?: boolean
    readonly sessionIdleTimeoutMs?: number
    readonly existingStorage?: ReturnType<typeof createMemoryStorage>['domains']
  } = {},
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
  if (options.existingStorage !== undefined) {
    for (const [key, val] of options.existingStorage) store.domains.set(key, structuredClone(val))
  }

  let spawns = 0
  const spawn = (spec: Parameters<ReturnType<typeof createFakeAcp>['spawn']>[0]) => {
    const fakeCfg = typeof options.fakeOptions === 'function'
      ? options.fakeOptions(spawns)
      : (options.fakeOptions ?? {})
    spawns += 1
    return createFakeAcp(fakeCfg).spawn(spec)
  }

  const rawProfiles = options.profiles ?? [
    { id: 'codex', label: 'Codex', command: 'fake-codex', args: ['acp'], permission: 'reject' as const },
    { id: 'claude', label: 'Claude Code', command: 'fake-claude', args: ['--acp'], permission: 'allow' as const, sessionPermission: 'allow' as const },
  ]
  const config = normalizeConfig({
    profiles: rawProfiles,
    disposeEofGraceMs: 40,
    disposeGraceMs: 25,
    ...options.sessions === undefined ? {} : { sessions: options.sessions },
    ...options.sessionIdleTimeoutMs === undefined ? {} : { sessionIdleTimeoutMs: options.sessionIdleTimeoutMs },
  })

  const settingsStore = new AcpRuntimeSettingsStore(ctx, config)
  const manager = new AcpSessionManager(ctx, config, spawn, settingsStore)
  const ready = Promise.all([manager.open(), settingsStore.open()]).then(() => undefined)
  registerSessionRoutes(ctx, manager, ready, settingsStore)

  t.after(async () => {
    await manager.dispose()
    await settingsStore.dispose()
    await ctx.fiber.dispose()
  })

  const callRoute = async (path: string, init?: RequestInit): Promise<Response> => {
    const route = routes.get(path)
    assert.ok(route !== undefined, `missing route ${path}`)
    const url = path.startsWith('http') ? path : `http://dsh.local${path}`
    return route.fetch(new Request(url, init))
  }

  const callRouteUrl = async (urlPath: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(`http://dsh.local${urlPath}`)
    const route = routes.get(url.pathname)
    assert.ok(route !== undefined, `missing route ${url.pathname}`)
    return route.fetch(new Request(url, init))
  }

  return { ctx, config, settingsStore, manager, ready, routes, store, spawn, callRoute, callRouteUrl }
}

test('GET/POST /api/acp-agents/settings persists overrides, clears with null/reset, and rejects invalid patches atomically', async t => {
  const first = makeHarness(t)
  await first.ready

  const initialRes = await first.callRoute(SETTINGS_API_PATH, { method: 'GET' })
  assert.equal(initialRes.status, 200)
  const initialBody = (await initialRes.json()) as AcpSettingsResponse
  assert.equal(initialBody.ok, true)
  assert.equal(initialBody.settings.sessions, true)
  assert.equal(initialBody.settings.defaultSessions, true)
  assert.equal(initialBody.settings.collapsedNewButton, true)
  assert.equal(initialBody.settings.sessionIdleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS)
  assert.equal(initialBody.settings.hasOverrides, false)
  assert.equal(initialBody.settings.profiles.length, 2)
  assert.equal(initialBody.settings.profiles[0]?.commandSummary, 'fake-codex acp')
  assert.equal(initialBody.settings.profiles[0]?.permission, 'reject')
  assert.equal(initialBody.settings.profiles[0]?.sessionPermission, 'ask')
  assert.equal(initialBody.settings.profiles[0]?.idleTimeoutMs, null)
  assert.equal(initialBody.settings.profiles[0]?.defaultIdleTimeoutMs, null)
  assert.equal(initialBody.settings.profiles[1]?.permission, 'allow')
  assert.equal(initialBody.settings.profiles[1]?.sessionPermission, 'allow')

  // Apply valid overrides across global and per-profile fields (including per-profile idleTimeoutMs: 0).
  const patchRes = await first.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      collapsedNewButton: false,
      sessionIdleTimeoutMs: 180_000,
      profiles: {
        codex: { permission: 'allow', sessionPermission: 'reject', idleTimeoutMs: 0 },
      },
    }),
  })
  assert.equal(patchRes.status, 200)
  const patched = (await patchRes.json()) as AcpSettingsResponse
  assert.equal(patched.settings.collapsedNewButton, false)
  assert.equal(patched.settings.sessionIdleTimeoutMs, 180_000)
  assert.equal(patched.settings.hasOverrides, true)
  assert.equal(patched.settings.profiles[0]?.permission, 'allow')
  assert.equal(patched.settings.profiles[0]?.sessionPermission, 'reject')
  assert.equal(patched.settings.profiles[0]?.idleTimeoutMs, 0)
  assert.equal(first.settingsStore.idleTimeoutMsOf(first.config.profiles[0]!), 0)
  assert.equal(first.settingsStore.idleTimeoutMsOf(first.config.profiles[1]!), 180_000)
  assert.equal(first.manager.state().collapsedNewButton, false)

  // Paired rejection cases: every malformed or out-of-range payload returns HTTP 400 and leaves state unchanged.
  const invalidBodies: readonly string[] = [
    '{not-json',
    '[]',
    'null',
    '"string"',
    JSON.stringify({ unknownField: true }),
    JSON.stringify({ reset: 'yes' }),
    JSON.stringify({ sessions: 'true' }),
    JSON.stringify({ collapsedNewButton: 1 }),
    JSON.stringify({ sessionIdleTimeoutMs: -1 }),
    JSON.stringify({ sessionIdleTimeoutMs: 12.5 }),
    JSON.stringify({ sessionIdleTimeoutMs: MAX_IDLE_TIMEOUT_MS + 1 }),
    JSON.stringify({ sessionIdleTimeoutMs: '60000' }),
    JSON.stringify({ profiles: [] }),
    JSON.stringify({ profiles: { nonexistent: { permission: 'allow' } } }),
    JSON.stringify({ profiles: { codex: { extra: 'bad' } } }),
    JSON.stringify({ profiles: { codex: { permission: 'ask' } } }),
    JSON.stringify({ profiles: { codex: { sessionPermission: 'sudo' } } }),
    JSON.stringify({ profiles: { codex: { idleTimeoutMs: -1 } } }),
    JSON.stringify({ profiles: { codex: { idleTimeoutMs: 1.5 } } }),
    JSON.stringify({ profiles: { codex: { idleTimeoutMs: MAX_IDLE_TIMEOUT_MS + 1 } } }),
    JSON.stringify({ profiles: { codex: { idleTimeoutMs: '0' } } }),
    // Partial valid + invalid in same payload must be rejected atomically.
    JSON.stringify({ sessions: false, profiles: { codex: { permission: 'bogus' } } }),
  ]

  for (const body of invalidBodies) {
    const res = await first.callRoute(SETTINGS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    })
    assert.equal(res.status, 400, `expected 400 for body: ${body}`)
    const err = (await res.json()) as { ok: boolean; error: { code: string } }
    assert.equal(err.ok, false)
  }

  // Verify nothing mutated from the rejected patches.
  assert.equal(first.settingsStore.sessionsEnabled(), true)
  assert.equal(first.settingsStore.collapsedNewButtonEnabled(), false)
  assert.equal(first.settingsStore.sessionIdleTimeoutMs(), 180_000)
  assert.equal(first.settingsStore.view().profiles[0]?.permission, 'allow')

  // Reopen a fresh store against the persisted acp_settings domain and verify durability.
  const persistedDomains = structuredClone(first.store.domains)
  const reopened = makeHarness(t, { existingStorage: persistedDomains })
  await reopened.ready
  const reloaded = reopened.settingsStore.view()
  assert.equal(reloaded.collapsedNewButton, false)
  assert.equal(reloaded.sessionIdleTimeoutMs, 180_000)
  assert.equal(reloaded.hasOverrides, true)
  assert.equal(reloaded.profiles[0]?.permission, 'allow')
  assert.equal(reloaded.profiles[0]?.sessionPermission, 'reject')
  assert.equal(reloaded.profiles[0]?.idleTimeoutMs, 0)

  // Setting individual fields to null restores those fields to baseline.
  const clearIdleRes = await reopened.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionIdleTimeoutMs: null, profiles: { codex: { permission: null, idleTimeoutMs: null } } }),
  })
  assert.equal(clearIdleRes.status, 200)
  const clearedIdle = (await clearIdleRes.json()) as AcpSettingsResponse
  assert.equal(clearedIdle.settings.sessionIdleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS)
  assert.equal(clearedIdle.settings.profiles[0]?.permission, 'reject')
  assert.equal(clearedIdle.settings.profiles[0]?.idleTimeoutMs, null)
  assert.equal(clearedIdle.settings.hasOverrides, true)

  // Reset restores all fields and clears hasOverrides.
  const resetRes = await reopened.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reset: true }),
  })
  assert.equal(resetRes.status, 200)
  const afterReset = (await resetRes.json()) as AcpSettingsResponse
  assert.equal(afterReset.settings.collapsedNewButton, true)
  assert.equal(afterReset.settings.sessionIdleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS)
  assert.equal(afterReset.settings.profiles[0]?.sessionPermission, 'ask')
  assert.equal(afterReset.settings.profiles[0]?.idleTimeoutMs, null)
  assert.equal(afterReset.settings.hasOverrides, false)

  // Auto-prune: overriding a profile's idleTimeoutMs back to its own baseline removes hasOverrides.
  const baselineIdle = makeHarness(t, {
    profiles: [{ id: 'keepalive', command: 'fake-keep', idleTimeoutMs: 0 }],
  })
  await baselineIdle.ready
  assert.equal(baselineIdle.settingsStore.view().profiles[0]?.idleTimeoutMs, 0)
  assert.equal(baselineIdle.settingsStore.view().profiles[0]?.defaultIdleTimeoutMs, 0)
  assert.equal(baselineIdle.settingsStore.view().hasOverrides, false)
  await baselineIdle.settingsStore.applyPatch({ profiles: { keepalive: { idleTimeoutMs: 60_000 } } })
  assert.equal(baselineIdle.settingsStore.view().hasOverrides, true)
  assert.equal(baselineIdle.settingsStore.view().profiles[0]?.idleTimeoutMs, 60_000)
  await baselineIdle.settingsStore.applyPatch({ profiles: { keepalive: { idleTimeoutMs: 0 } } })
  assert.equal(baselineIdle.settingsStore.view().hasOverrides, false)
  assert.equal(baselineIdle.settingsStore.view().profiles[0]?.idleTimeoutMs, 0)
})

test('per-profile idleTimeoutMs keeps keep-alive profiles connected while sibling profiles hibernate on schedule', async t => {
  const h = makeHarness(t, {
    sessionIdleTimeoutMs: 45,
    profiles: [
      { id: 'daemon', label: 'Daemon', command: 'fake-daemon', idleTimeoutMs: 0 },
      { id: 'standard', label: 'Standard', command: 'fake-standard' },
    ],
    fakeOptions: {
      loadSession: true,
      onPrompt(_params, api) {
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
        return 'end_turn'
      },
    },
  })
  await h.ready

  const daemonId = await h.manager.act({
    action: 'create',
    profileId: 'daemon',
    cwd: process.cwd(),
    initialPrompt: 'stay awake',
  })
  const standardId = await h.manager.act({
    action: 'create',
    profileId: 'standard',
    cwd: process.cwd(),
    initialPrompt: 'sleep later',
  })
  assert.ok(daemonId && standardId)

  await waitUntil(() => h.manager.conversation(daemonId)?.status === 'idle' && h.manager.conversation(standardId)?.status === 'idle')
  // Standard profile inherits global 45ms timeout and hibernates; daemon profile (idleTimeoutMs: 0) stays live.
  await waitUntil(() => h.manager.conversation(standardId)?.live === false)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(h.manager.conversation(standardId)?.live, false)
  assert.equal(h.manager.conversation(daemonId)?.live, true)

  // Live runtime settings patch on daemon profile immediately arms its idle timer and hibernates it.
  const patchRes = await h.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profiles: { daemon: { idleTimeoutMs: 40 } } }),
  })
  assert.equal(patchRes.status, 200)
  await waitUntil(() => h.manager.conversation(daemonId)?.live === false)

  // Live runtime settings patch can also promote standard profile to idleTimeoutMs: 0 so it stays awake after resume.
  await h.settingsStore.applyPatch({ profiles: { standard: { idleTimeoutMs: 0 } } })
  await h.manager.act({ action: 'prompt', id: standardId, text: 'wake and stay' })
  await waitUntil(() => h.manager.conversation(standardId)?.status === 'idle')
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(h.manager.conversation(standardId)?.live, true)
})

test('toggling sessions dynamically gates session routes, closes SSE streams, hibernates idle children, and supports config.sessions:false startup', async t => {
  // Start with baseline sessions: false; /settings must still respond 200 while /sessions/* returns 404.
  const disabledStart = makeHarness(t, { sessions: false })
  await disabledStart.ready
  assert.equal((await disabledStart.callRoute(`${SESSION_API_PREFIX}/state`, { method: 'GET' })).status, 404)
  assert.equal((await disabledStart.callRoute(`${SESSION_API_PREFIX}/events`, { method: 'GET' })).status, 404)
  assert.equal((await disabledStart.callRoute(SETTINGS_API_PATH, { method: 'GET' })).status, 200)

  // Enable sessions live via POST /api/acp-agents/settings -> /state immediately returns 200.
  const enableRes = await disabledStart.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessions: true }),
  })
  assert.equal(enableRes.status, 200)
  assert.equal((await disabledStart.callRoute(`${SESSION_API_PREFIX}/state`, { method: 'GET' })).status, 200)

  // Now exercise disabling sessions while an SSE stream and an idle live process are open.
  const live = makeHarness(t, {
    fakeOptions: {
      loadSession: true,
      onPrompt(_params, api) {
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } })
        return 'end_turn'
      },
    },
  })
  await live.ready

  const createRes = await live.callRoute(`${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'create',
      profileId: 'codex',
      cwd: process.cwd(),
      initialPrompt: 'hi',
    }),
  })
  assert.equal(createRes.status, 200)
  const { id } = (await createRes.json()) as { id: string }
  await waitUntil(() => live.manager.conversation(id)?.status === 'idle')
  assert.equal(live.manager.conversation(id)?.live, true)

  const sseRes = await live.callRouteUrl(`${SESSION_API_PREFIX}/events?id=${encodeURIComponent(id)}`, { method: 'GET' })
  assert.equal(sseRes.status, 200)
  const reader = sseRes.body!.getReader()
  const firstChunk = await reader.read()
  assert.equal(firstChunk.done, false)

  // Disable sessions live: active SSE stream closes, idle live runtime hibernates, and routes return 404.
  const disableRes = await live.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessions: false }),
  })
  assert.equal(disableRes.status, 200)

  let streamDone = false
  for (let i = 0; i < 8; i += 1) {
    const next = await reader.read()
    if (next.done) {
      streamDone = true
      break
    }
  }
  assert.equal(streamDone, true, 'SSE stream should close when sessions are disabled')
  await waitUntil(() => live.manager.conversation(id)?.live === false)

  assert.equal((await live.callRoute(`${SESSION_API_PREFIX}/state`, { method: 'GET' })).status, 404)
  assert.equal((await live.callRouteUrl(`${SESSION_API_PREFIX}/conversation?id=${encodeURIComponent(id)}`, { method: 'GET' })).status, 404)
  assert.equal((await live.callRoute(`${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'prompt', id, text: 'after disable' }),
  })).status, 404)
  assert.equal((await live.callRoute(SETTINGS_API_PATH, { method: 'GET' })).status, 200)
})

test('live per-profile permission overrides apply immediately to delegation and already-running interactive processes', async t => {
  const seenDelegationDecisions: string[] = []
  const delegationFake = createFakeAcp({
    async onPrompt(params, api) {
      const outcome = await api.requestPermission({
        sessionId: String(params.sessionId ?? 'sess-test'),
        toolCall: { title: 'Run command', kind: 'execute' },
        options: [
          { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
        ],
      })
      const selected = (outcome as { outcome?: { optionId?: string } }).outcome?.optionId ?? 'none'
      seenDelegationDecisions.push(selected)
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `decision:${selected}` } })
      return 'end_turn'
    },
  })

  const h = makeHarness(t, {
    fakeOptions: {
      async onPrompt(params, api) {
        const text = (params.prompt as { text?: string }[])[0]?.text ?? ''
        const outcome = await api.requestPermission({
          sessionId: String(params.sessionId ?? 'sess-test'),
          toolCall: { title: `Tool for ${text}`, kind: 'execute' },
          options: [
            { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'opt-reject', name: 'Reject once', kind: 'reject_once' },
          ],
        })
        const selected = (outcome as { outcome?: { optionId?: string } }).outcome?.optionId ?? 'cancelled'
        api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `perm:${selected}` } })
        return 'end_turn'
      },
    },
  })
  await h.ready

  // 1. Delegation provider uses live settingsStore.delegationPermissionOf(profile).
  const codexProfile = h.config.profiles[0]!
  const providerCtx = {
    subprocess: { spawn: (spec: unknown) => delegationFake.spawn(spec as never) },
    logger: { warn: () => {} },
  }
  const provider = createProvider(
    providerCtx as never,
    codexProfile,
    h.config,
    undefined,
    profile => h.settingsStore.delegationPermissionOf(profile),
  )

  const resultText = (result: { readonly output: readonly { readonly type: string; readonly text?: string }[] }) =>
    result.output.map(block => (block.type === 'text' ? (block.text ?? '') : '')).join('')

  const run1 = await provider.start({
    cwd: process.cwd(),
    prompt: [{ type: 'text', text: 'first' }],
    signal: new AbortController().signal,
  } as never)
  const res1 = await run1.result
  assert.equal(resultText(res1), 'decision:reject-1')

  await h.settingsStore.applyPatch({ profiles: { codex: { permission: 'allow' } } })

  const run2 = await provider.start({
    cwd: process.cwd(),
    prompt: [{ type: 'text', text: 'second' }],
    signal: new AbortController().signal,
  } as never)
  const res2 = await run2.result
  assert.equal(resultText(res2), 'decision:allow-1')
  assert.deepEqual(seenDelegationDecisions, ['reject-1', 'allow-1'])

  // 2. Interactive session resolves sessionPermission dynamically on an already-running child process.
  const id = await h.manager.act({
    action: 'create',
    profileId: 'codex',
    cwd: process.cwd(),
    initialPrompt: 'turn1',
  })
  assert.ok(id !== undefined)

  // Baseline sessionPermission is 'ask', so turn 1 pauses for manual permission approval.
  await waitUntil(() => h.manager.conversation(id)?.pendingPermission === true)
  const pendingEntry = h.manager.conversation(id)?.entries.find(e => e.kind === 'permission' && e.status === 'pending')
  assert.ok(pendingEntry !== undefined && pendingEntry.kind === 'permission')
  await h.manager.act({ action: 'permission', id, requestId: pendingEntry.requestId, optionId: 'opt-allow' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.equal(h.manager.conversation(id)?.live, true)

  // Switch codex sessionPermission to 'allow' live — turn 2 runs on the SAME live child without asking.
  await h.settingsStore.applyPatch({ profiles: { codex: { sessionPermission: 'allow' } } })
  await h.manager.act({ action: 'prompt', id, text: 'turn2' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle'
    && h.manager.conversation(id)?.entries.some(e => e.kind === 'assistant' && e.text.includes('perm:opt-allow')))
  assert.equal(h.manager.conversation(id)?.pendingPermission, false)

  // Switch codex sessionPermission to 'reject' live — turn 3 auto-rejects on the SAME live child.
  await h.settingsStore.applyPatch({ profiles: { codex: { sessionPermission: 'reject' } } })
  await h.manager.act({ action: 'prompt', id, text: 'turn3' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle'
    && h.manager.conversation(id)?.entries.some(e => e.kind === 'assistant' && e.text.includes('perm:opt-reject')))
})

test('settingsLabels maintains complete key parity across all 8 locales', () => {
  const locales = ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'] as const
  const enKeys = Object.keys(settingsLabels.en).sort()
  assert.ok(enKeys.length >= 15)
  for (const locale of locales) {
    const table = settingsLabels[locale] as Record<string, string>
    assert.deepEqual(Object.keys(table).sort(), enKeys, `locale ${locale} key mismatch`)
    for (const key of enKeys) {
      assert.equal(typeof table[key], 'string', `${locale}.${key} must be a string`)
      assert.ok(table[key]!.trim().length > 0, `${locale}.${key} must be non-empty`)
    }
  }
})

test('plugins.bundle.config renders detail-page knobs, validates input, saves patches, and notifies session store', async t => {
  const globals = globalThis as Record<string, unknown>
  const prevActEnv = globals.IS_REACT_ACT_ENVIRONMENT
  const prevFetch = globals.fetch
  const prevEventSource = globals.EventSource
  const prevStorage = globals.localStorage
  const local = new Map<string, string>()
  globals.localStorage = {
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => { local.set(key, value) },
  }
  globals.IS_REACT_ACT_ENVIRONMENT = true

  let currentSettings: AcpEffectiveSettingsView = {
    sessions: true,
    defaultSessions: true,
    collapsedNewButton: true,
    defaultCollapsedNewButton: true,
    sessionIdleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    defaultSessionIdleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    hasOverrides: false,
    profiles: [
      {
        id: 'codex',
        label: 'Codex',
        commandSummary: 'npx -y @agentclientprotocol/codex-acp',
        permission: 'reject',
        defaultPermission: 'reject',
        sessionPermission: 'ask',
        defaultSessionPermission: 'ask',
        idleTimeoutMs: null,
        defaultIdleTimeoutMs: null,
      },
    ],
  }
  const postedPatches: unknown[] = []
  let stateRequests = 0

  globals.EventSource = undefined
  globals.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith(SETTINGS_API_PATH)) {
      if ((init?.method ?? 'GET') === 'GET') {
        return Response.json({ ok: true, settings: currentSettings })
      }
      const patch = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      postedPatches.push(patch)
      if (patch.reset === true) {
        currentSettings = {
          ...currentSettings,
          sessions: true,
          collapsedNewButton: true,
          sessionIdleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
          hasOverrides: false,
          profiles: currentSettings.profiles.map(p => ({
            ...p,
            permission: p.defaultPermission,
            sessionPermission: p.defaultSessionPermission,
            idleTimeoutMs: p.defaultIdleTimeoutMs ?? null,
          })),
        }
      } else {
        const nextProfiles = currentSettings.profiles.map(p => {
          const patchMap = patch.profiles as Record<string, Record<string, unknown>> | undefined
          const pPatch = patchMap?.[p.id]
          if (pPatch === undefined) return p
          const nextIdle = pPatch.idleTimeoutMs === undefined
            ? p.idleTimeoutMs
            : pPatch.idleTimeoutMs === null
              ? (p.defaultIdleTimeoutMs ?? null)
              : (pPatch.idleTimeoutMs as number)
          return {
            ...p,
            permission: (pPatch.permission as typeof p.permission | undefined) ?? p.permission,
            sessionPermission: (pPatch.sessionPermission as typeof p.sessionPermission | undefined) ?? p.sessionPermission,
            idleTimeoutMs: nextIdle,
          }
        })
        currentSettings = {
          ...currentSettings,
          sessions: typeof patch.sessions === 'boolean' ? patch.sessions : currentSettings.sessions,
          collapsedNewButton: typeof patch.collapsedNewButton === 'boolean'
            ? patch.collapsedNewButton
            : currentSettings.collapsedNewButton,
          sessionIdleTimeoutMs: patch.sessionIdleTimeoutMs === null
            ? currentSettings.defaultSessionIdleTimeoutMs
            : typeof patch.sessionIdleTimeoutMs === 'number'
              ? patch.sessionIdleTimeoutMs
              : currentSettings.sessionIdleTimeoutMs,
          hasOverrides: true,
          profiles: nextProfiles,
        }
      }
      return Response.json({ ok: true, settings: currentSettings })
    }
    if (url.includes('/api/acp-agents/sessions/state')) {
      stateRequests += 1
      if (!currentSettings.sessions) {
        return Response.json({ ok: false, error: { code: 'sessions-disabled', message: 'disabled' } }, { status: 404 })
      }
      return Response.json({
        revision: stateRequests,
        defaultCwd: '/tmp',
        collapsedNewButton: currentSettings.collapsedNewButton,
        profiles: [{ id: 'codex', label: 'Codex' }],
        conversations: [],
      })
    }
    return new Response(null, { status: 404 })
  }

  t.after(() => {
    globals.IS_REACT_ACT_ENVIRONMENT = prevActEnv
    globals.fetch = prevFetch
    globals.EventSource = prevEventSource
    globals.localStorage = prevStorage
  })

  const { plugin } = await loadClientBundle(new URL('../client.js', import.meta.url).href, appRequire)
  const registeredLocales = new Map<string, Record<string, Record<string, string>>>()
  const registeredSlots = new Map<string, { meta: Record<string, unknown>; component: ComponentType<Record<string, unknown>> }>()
  const disposers: (() => void)[] = []

  const fakeCtx = {
    effect(fn: () => (() => void) | void) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
    },
    locale: {
      register(ns: string, table: Record<string, Record<string, string>>) {
        registeredLocales.set(ns, table)
        return () => { registeredLocales.delete(ns) }
      },
      bind(ns: string) {
        return (key: string) => registeredLocales.get(ns)?.en?.[key] ?? key
      },
    },
    slots: {
      inject(_name: string, fn: () => () => void) {
        return fn()
      },
      register(meta: Record<string, unknown>, component: ComponentType<Record<string, unknown>>) {
        const slotKey = `${String(meta.name)}:${String(meta.key ?? meta.id ?? '')}`
        registeredSlots.set(slotKey, { meta, component })
        return () => { registeredSlots.delete(slotKey) }
      },
    },
    inject(services: readonly string[], fn: (scope: Record<string, unknown>) => void) {
      if (services.includes('layout')) {
        fn({
          effect: fakeCtx.effect,
          slots: fakeCtx.slots,
          layout: { selectPanel: () => {} },
          inject: () => {},
        })
      }
    },
  }

  plugin.apply(fakeCtx)
  t.after(() => {
    for (const dispose of disposers) dispose()
  })

  assert.ok(registeredLocales.has(SETTINGS_NS))
  const configSlot = registeredSlots.get('plugins.bundle.config:@miorin/dsh-acp-agents')
  assert.ok(configSlot !== undefined, 'plugins.bundle.config slot should be registered')
  assert.equal(configSlot.meta.locale, SETTINGS_NS)

  const tFn = (key: string) => (settingsLabels.en as Record<string, string>)[key] ?? key
  const ConfigComponent = configSlot.component

  // Summary view returns null.
  let summaryTree: ReactTestRenderer | undefined
  await act(async () => {
    summaryTree = create(createElement(ConfigComponent, { view: 'summary', t: tFn }))
  })
  assert.equal(summaryTree!.toJSON(), null)
  await act(async () => { summaryTree!.unmount() })

  // Page view loads settings and renders controls.
  let tree: ReactTestRenderer | undefined
  await act(async () => {
    tree = create(createElement(ConfigComponent, { view: 'page', t: tFn }))
  })
  const root = tree!.root

  const findSwitches = (): ReactTestInstance[] => root.findAll(n => n.props['data-primitive'] === 'Switch')
  const findInputs = (): ReactTestInstance[] => root.findAll(n => n.props['data-primitive'] === 'Input')
  const findSegments = (): ReactTestInstance[] => root.findAll(n => n.props['data-primitive'] === 'SegmentedControl')

  assert.equal(findSwitches().length, 3)
  assert.equal(findSwitches()[0]!.props['aria-checked'], true)
  assert.equal(findSwitches()[1]!.props['aria-checked'], true)
  const defaultExpanded = findSwitches()[2]!
  assert.equal(defaultExpanded.props['aria-label'], 'Expand ACP sessions by default')
  const description = root.findByProps({ id: defaultExpanded.props['aria-describedby'] })
  assert.equal(description.children.join(''), 'Takes effect the next time you open or reload the page.')
  await act(async () => { defaultExpanded.props.onClick() })
  assert.equal(defaultExpanded.props['aria-checked'], false)
  assert.equal(local.get('dsh.acp-agents.default-expanded.v1'), 'false')
  assert.equal(postedPatches.length, 0)
  assert.equal(findInputs().length, 2)
  assert.equal(findInputs()[0]!.props.value, '15')
  assert.equal(findInputs()[1]!.props.value, '')
  assert.equal(findSegments().length, 2)

  // Invalid idle minutes input shows alert feedback without posting to the Host.
  await act(async () => {
    ;(findInputs()[0]!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '9999' } })
  })
  await act(async () => {
    ;(findInputs()[0]!.props.onBlur as () => void)()
  })
  assert.equal(postedPatches.length, 0)
  const alerts = root.findAll(n => n.type === 'p' && n.props.role === 'alert')
  assert.ok(alerts.some(node => node.children.join('').includes('0 to 1440')))

  // Valid idle minutes input commits minutes * 60_000.
  await act(async () => {
    ;(findInputs()[0]!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '30' } })
  })
  await act(async () => {
    ;(findInputs()[0]!.props.onBlur as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { sessionIdleTimeoutMs: 30 * 60_000 })

  // Toggle collapsedNewButton switch off.
  await act(async () => {
    ;(findSwitches()[1]!.props.onClick as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { collapsedNewButton: false })

  // Change per-profile delegation permission to 'allow'.
  const delegationAllowBtn = findSegments()[0]!.find(n => n.props['data-segment'] === 'allow')
  await act(async () => {
    ;(delegationAllowBtn.props.onClick as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { profiles: { codex: { permission: 'allow' } } })

  // Per-profile idle minutes input rejects invalid value without posting, commits 0 for keep-alive, and clears back to null.
  const patchesBeforeProfileIdleError = postedPatches.length
  await act(async () => {
    ;(findInputs()[1]!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '9999' } })
  })
  await act(async () => {
    ;(findInputs()[1]!.props.onBlur as () => void)()
  })
  assert.equal(postedPatches.length, patchesBeforeProfileIdleError)
  assert.ok(root.findAll(n => n.type === 'p' && n.props.role === 'alert').length >= 1)

  await act(async () => {
    ;(findInputs()[1]!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '0' } })
  })
  await act(async () => {
    ;(findInputs()[1]!.props.onBlur as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { profiles: { codex: { idleTimeoutMs: 0 } } })
  assert.equal(findInputs()[1]!.props.value, '0')

  const codexCard = root.find(n => n.props['data-acp-profile-settings'] === 'codex')
  const profileIdleResetBtn = codexCard.find(n =>
    n.props['data-primitive'] === 'Button'
    && n.children.includes(settingsLabels.en.idleTimeoutReset),
  )
  await act(async () => {
    ;(profileIdleResetBtn.props.onClick as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { profiles: { codex: { idleTimeoutMs: null } } })
  assert.equal(findInputs()[1]!.props.value, '')

  // Toggle interactive sessions switch off -> disables collapsedNewButton switch.
  await act(async () => {
    ;(findSwitches()[0]!.props.onClick as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { sessions: false })
  assert.equal(findSwitches()[1]!.props.disabled, true)

  // Click Reset overrides -> sends { reset: true }.
  const resetAllBtn = root.find(n =>
    n.props['data-primitive'] === 'Button'
    && n.children.includes(settingsLabels.en.resetAll),
  )
  await act(async () => {
    ;(resetAllBtn.props.onClick as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { reset: true })
  assert.equal(findSwitches()[0]!.props['aria-checked'], true)
  assert.equal(findSwitches()[1]!.props['aria-checked'], true)
  assert.equal(defaultExpanded.props['aria-checked'], false)
  assert.equal(local.get('dsh.acp-agents.default-expanded.v1'), 'false')
  assert.equal(findInputs()[0]!.props.value, '15')

  await act(async () => { tree!.unmount() })
})
