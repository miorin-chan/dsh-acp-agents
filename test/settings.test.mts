import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import {
  assertEightLocaleParity,
  createMemoryStorage as createBrowserMemoryStorage,
  createTestContext,
} from '@miorin/dsh-plugin-test-kit'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { createElement, type ComponentType } from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { createFakeAcp, type FakeAgentOptions } from '../fixtures/fake-agent.mts'
import { createMemoryNativeSessions } from '../fixtures/session-harness.mts'
import { loadClientBundle, createUiPrimitivesStub } from '../fixtures/ui-primitives-stub.mts'
import { ACP_PRESETS, normalizeConfig, type ProfileConfig } from '../lib/acp-client.js'
import { createProvider } from '../lib/dsh/delegation/provider.js'
import { AcpRuntimeSettingsStore } from '../lib/dsh/sessions/runtime-settings.js'
import { AcpSessionManager } from '../lib/dsh/sessions/manager.js'
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_IDLE_TIMEOUT_MS,
  SETTINGS_API_PATH,
  type AcpEffectiveSettingsView,
  type AcpSettingsResponse,
} from '../lib/session-protocol.js'
import { registerSessionRoutes, SESSION_API_PREFIX } from '../lib/dsh/sessions/routes.js'
import { SETTINGS_NS, settingsLabels } from '../lib/client/settings-locales.js'
import { SETTINGS_LOCALE_DICT as deSettings } from '../lib/client/locales/de-chunk.js'
import { SETTINGS_LOCALE_DICT as esSettings } from '../lib/client/locales/es-chunk.js'
import { SETTINGS_LOCALE_DICT as frSettings } from '../lib/client/locales/fr-chunk.js'
import { SETTINGS_LOCALE_DICT as jaSettings } from '../lib/client/locales/ja-chunk.js'
import { SETTINGS_LOCALE_DICT as ptSettings } from '../lib/client/locales/pt-chunk.js'
import { SETTINGS_LOCALE_DICT as ruSettings } from '../lib/client/locales/ru-chunk.js'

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
    readonly delegation?: boolean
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
  const native = createMemoryNativeSessions(ctx)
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
    ...options.delegation === undefined ? {} : { delegation: options.delegation },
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

  return { ctx, config, settingsStore, manager, ready, routes, store, native, spawn, callRoute, callRouteUrl }
}

test('settings rejects the retired remote deletion switch without applying other changes', async t => {
  const h = makeHarness(t)
  await h.ready
  for (const deleteRemoteOnReleaseOrArchive of [false, true, null]) {
    const response = await h.callRoute(SETTINGS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessions: false, deleteRemoteOnReleaseOrArchive }),
    })
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), {
      ok: false,
      error: { code: 'invalid-settings', message: 'unrecognized setting field "deleteRemoteOnReleaseOrArchive"' },
    })
    assert.equal(h.settingsStore.sessionsEnabled(), true)
    assert.equal(h.settingsStore.view().hasOverrides, false)
  }
})

test('the default mode and agent persist and update the live catalog without reordering or launching profiles', async t => {
  const first = makeHarness(t)
  await first.ready
  assert.equal(first.settingsStore.view().defaultMode, 'native')
  assert.equal(first.settingsStore.view().defaultDefaultMode, 'native')
  assert.equal(first.manager.state().defaultMode, undefined)

  const modeRes = await first.settingsStore.applyPatch({ defaultMode: 'last' })
  assert.equal(modeRes.defaultMode, 'last')
  assert.equal(modeRes.hasOverrides, true)
  assert.equal(first.manager.state().defaultMode, 'last')

  await assert.rejects(first.settingsStore.applyPatch({ defaultMode: 'bogus' }), /defaultMode/)
  assert.equal(first.manager.state().defaultMode, 'last')

  const revision = first.manager.stateRevision
  const selected = await first.settingsStore.applyPatch({ defaultProfileId: 'claude' })
  assert.equal(selected.defaultProfileId, 'claude')
  assert.equal(selected.hasOverrides, true)
  assert.ok(first.manager.stateRevision > revision)
  const state = first.manager.state()
  assert.equal(state.defaultMode, 'last')
  assert.equal(state.defaultProfileId, 'claude')
  assert.deepEqual(state.profiles.map(profile => profile.id), ['codex', 'claude'])
  assert.deepEqual(state.processes, [])

  const restored = makeHarness(t, { existingStorage: first.store.domains })
  await restored.ready
  assert.equal(restored.manager.state().defaultMode, 'last')
  assert.equal(restored.manager.state().defaultProfileId, 'claude')
  assert.equal((await restored.settingsStore.applyPatch({ defaultMode: 'native' })).defaultMode, 'native')
  assert.equal(restored.manager.state().defaultMode, undefined)
  assert.equal((await restored.settingsStore.applyPatch({ defaultProfileId: null })).hasOverrides, false)
  assert.equal(restored.manager.state().defaultProfileId, undefined)

  const { settingsStore, manager } = first
  await settingsStore.applyPatch({ profiles: { codex: { enabled: false } } })
  for (const defaultProfileId of ['codex', 'missing']) {
    await assert.rejects(settingsStore.applyPatch({ defaultProfileId, sessions: false }), /enabled ACP profile/)
    assert.equal(manager.state().defaultProfileId, 'claude')
    assert.equal(settingsStore.sessionsEnabled(), true)
  }
  await settingsStore.applyPatch({ deleteProfile: 'claude' })
  assert.equal(manager.state().defaultProfileId, undefined)
})

test('GET/POST /api/acp-agents/settings persists overrides, clears with null/reset, and rejects invalid patches atomically', async t => {
  const first = makeHarness(t)
  await first.ready

  const initialRes = await first.callRoute(SETTINGS_API_PATH, { method: 'GET' })
  assert.equal(initialRes.status, 200)
  const initialBody = (await initialRes.json()) as AcpSettingsResponse
  assert.equal(initialBody.ok, true)
  assert.equal(initialBody.settings.delegation, false)
  assert.equal(initialBody.settings.defaultDelegation, false)
  assert.equal(initialBody.settings.sessions, true)
  assert.equal(initialBody.settings.defaultSessions, true)
  assert.equal('deleteRemoteOnReleaseOrArchive' in initialBody.settings, false)
  assert.equal('defaultDeleteRemoteOnReleaseOrArchive' in initialBody.settings, false)
  assert.equal('collapsedNewButton' in initialBody.settings, false)
  assert.equal(initialBody.settings.sessionIdleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS)
  assert.equal(initialBody.settings.hasOverrides, false)
  assert.equal(initialBody.settings.profiles.length, 2)
  assert.equal(initialBody.settings.profiles[0]?.commandSummary, 'fake-codex acp')
  assert.equal(initialBody.settings.profiles[0]?.permission, 'reject')
  assert.equal(initialBody.settings.profiles[0]?.sessionPermission, 'ask')
  assert.equal(initialBody.settings.profiles[0]?.idleTimeoutMs, null)
  assert.equal(initialBody.settings.profiles[0]?.defaultIdleTimeoutMs, null)
  assert.equal(initialBody.settings.profiles[0]?.autoLoad, false)
  assert.equal(initialBody.settings.profiles[0]?.defaultAutoLoad, false)
  assert.equal('autoLoad' in (first.manager.state().profiles[0] ?? {}), false)
  assert.equal(initialBody.settings.profiles[1]?.permission, 'allow')
  assert.equal(initialBody.settings.profiles[1]?.sessionPermission, 'allow')
  assert.equal(initialBody.settings.profiles[1]?.autoLoad, false)

  const stateChanges: { kind: string; immediate: boolean }[] = []
  const offManager = first.manager.subscribe(change => {
    if (change.kind === 'state') stateChanges.push(change)
  })
  const revBeforeAutoLoad = first.manager.stateRevision

  // Apply valid overrides across global and per-profile fields, including idleTimeoutMs: 0, autoLoad: true, and mcpServers.
  const patchRes = await first.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      delegation: true,
      sessionIdleTimeoutMs: 180_000,
      mcpServers: [
        { type: 'stdio', name: 'shared', command: 'npx', args: ['-y', 'mcp-shared'], env: { TOKEN: 'g1' } },
        { type: 'http', name: 'docs', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer g2' } },
      ],
      profiles: {
        codex: { permission: 'ask', sessionPermission: 'reject', idleTimeoutMs: 0, autoLoad: true },
      },
    }),
  })
  offManager()
  assert.equal(patchRes.status, 200)
  const patched = (await patchRes.json()) as AcpSettingsResponse
  assert.equal('collapsedNewButton' in patched.settings, false)
  assert.equal(patched.settings.delegation, true)
  assert.equal(patched.settings.defaultDelegation, false)
  assert.equal(patched.settings.mcpServers?.length, 2)
  assert.equal(patched.settings.sessionIdleTimeoutMs, 180_000)
  assert.equal(patched.settings.hasOverrides, true)
  assert.equal(patched.settings.profiles[0]?.permission, 'ask')
  assert.equal(patched.settings.profiles[0]?.sessionPermission, 'reject')
  assert.equal(patched.settings.profiles[0]?.idleTimeoutMs, 0)
  assert.equal(patched.settings.profiles[0]?.autoLoad, true)
  assert.equal(patched.settings.profiles[0]?.defaultAutoLoad, false)
  assert.equal(first.settingsStore.autoLoadOf(first.config.profiles[0]!), true)
  assert.equal(first.settingsStore.autoLoadOf(first.config.profiles[1]!), false)
  assert.ok(first.manager.stateRevision > revBeforeAutoLoad)
  assert.ok(stateChanges.some(change => change.kind === 'state' && change.immediate === true))
  assert.equal(first.manager.state().profiles[0]?.autoLoad, true)
  assert.equal('autoLoad' in (first.manager.state().profiles[1] ?? {}), false)
  assert.equal(first.settingsStore.idleTimeoutMsOf(first.config.profiles[0]!), 0)
  assert.equal(first.settingsStore.idleTimeoutMsOf(first.config.profiles[1]!), 180_000)
  assert.equal(first.settingsStore.globalMcpServers().length, 2)
  assert.equal('deleteRemoteOnReleaseOrArchive' in first.manager.state(), false)
  assert.equal('collapsedNewButton' in first.manager.state(), false)

  // Paired rejection cases: every malformed or out-of-range payload returns HTTP 400 and leaves state unchanged.
  const invalidBodies: readonly string[] = [
    '{not-json',
    '[]',
    'null',
    '"string"',
    JSON.stringify({ unknownField: true }),
    JSON.stringify({ reset: 'yes' }),
    JSON.stringify({ delegation: 'true' }),
    JSON.stringify({ sessions: 'true' }),
    JSON.stringify({ collapsedNewButton: false }),
    JSON.stringify({ mcpServers: [{ name: 'dup', command: 'a' }, { name: 'dup', command: 'b' }] }),
    JSON.stringify({ mcpServers: [{ type: 'acp', name: 'unstable', endpoint: 'http://localhost' }] }),
    JSON.stringify({ sessionIdleTimeoutMs: -1 }),
    JSON.stringify({ sessionIdleTimeoutMs: 12.5 }),
    JSON.stringify({ sessionIdleTimeoutMs: MAX_IDLE_TIMEOUT_MS + 1 }),
    JSON.stringify({ sessionIdleTimeoutMs: '60000' }),
    JSON.stringify({ profiles: [] }),
    JSON.stringify({ profiles: { nonexistent: { permission: 'allow' } } }),
    JSON.stringify({ profiles: { codex: { extra: 'bad' } } }),
    JSON.stringify({ profiles: { codex: { permission: false } } }),
    JSON.stringify({ profiles: { codex: { sessionPermission: 'sudo' } } }),
    JSON.stringify({ profiles: { codex: { idleTimeoutMs: -1 } } }),
    JSON.stringify({ profiles: { codex: { idleTimeoutMs: 1.5 } } }),
    JSON.stringify({ profiles: { codex: { idleTimeoutMs: MAX_IDLE_TIMEOUT_MS + 1 } } }),
    JSON.stringify({ profiles: { codex: { idleTimeoutMs: '0' } } }),
    JSON.stringify({ profiles: { codex: { autoLoad: 'true' } } }),
    JSON.stringify({ profiles: { codex: { autoLoad: 1 } } }),
    JSON.stringify({ profiles: { codex: { autoLoad: {} } } }),
    // Partial valid + invalid in same payload must be rejected atomically.
    JSON.stringify({ sessions: false, profiles: { codex: { permission: 'bogus' } } }),
    JSON.stringify({ sessions: false, profiles: { codex: { autoLoad: 'yes' } } }),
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
  assert.equal(first.settingsStore.delegationEnabled(), true)
  assert.equal(first.settingsStore.sessionsEnabled(), true)
  assert.equal(first.settingsStore.globalMcpServers().length, 2)
  assert.equal(first.settingsStore.sessionIdleTimeoutMs(), 180_000)
  assert.equal(first.settingsStore.view().profiles[0]?.permission, 'ask')

  // Retired settings are ignored on load and omitted on the next write.
  const persistedDomains = structuredClone(first.store.domains)
  const rawSettingsRecord = (persistedDomains.get('acp_settings')?.tables.settings?.overrides) as Record<string, unknown>
  rawSettingsRecord.collapsedNewButton = false
  rawSettingsRecord.deleteRemoteOnReleaseOrArchive = false
  const reopened = makeHarness(t, { existingStorage: persistedDomains })
  await reopened.ready
  const reloaded = reopened.settingsStore.view()
  assert.equal('collapsedNewButton' in reloaded, false)
  assert.equal('deleteRemoteOnReleaseOrArchive' in reloaded, false)
  assert.equal(reloaded.delegation, true)
  assert.equal(reloaded.mcpServers?.length, 2)
  assert.equal(reloaded.sessionIdleTimeoutMs, 180_000)
  assert.equal(reloaded.hasOverrides, true)
  assert.equal(reloaded.profiles[0]?.permission, 'ask')
  assert.equal(reloaded.profiles[0]?.sessionPermission, 'reject')
  assert.equal(reloaded.profiles[0]?.idleTimeoutMs, 0)
  assert.equal(reloaded.profiles[0]?.autoLoad, true)

  // Setting individual fields to null restores those fields to baseline.
  const clearIdleRes = await reopened.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      delegation: null,
      sessionIdleTimeoutMs: null,
      mcpServers: null,
      profiles: { codex: { permission: null, idleTimeoutMs: null, autoLoad: null } },
    }),
  })
  assert.equal(clearIdleRes.status, 200)
  const clearedIdle = (await clearIdleRes.json()) as AcpSettingsResponse
  assert.equal(clearedIdle.settings.delegation, false)
  assert.equal(clearedIdle.settings.sessionIdleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS)
  assert.deepEqual(clearedIdle.settings.mcpServers, [])
  assert.equal(clearedIdle.settings.profiles[0]?.permission, 'reject')
  assert.equal(clearedIdle.settings.profiles[0]?.idleTimeoutMs, null)
  assert.equal(clearedIdle.settings.profiles[0]?.autoLoad, false)
  assert.equal('autoLoad' in (reopened.manager.state().profiles[0] ?? {}), false)
  assert.equal(clearedIdle.settings.hasOverrides, true)
  assert.deepEqual(reopened.store.domains.get('acp_settings')?.tables.settings?.overrides, {
    profiles: { codex: { sessionPermission: 'reject' } },
  })

  // Reset restores all fields and clears hasOverrides.
  const resetRes = await reopened.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reset: true }),
  })
  assert.equal(resetRes.status, 200)
  const afterReset = (await resetRes.json()) as AcpSettingsResponse
  assert.equal('collapsedNewButton' in afterReset.settings, false)
  assert.equal(afterReset.settings.delegation, false)
  assert.deepEqual(afterReset.settings.mcpServers, [])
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

  // Baseline autoLoad: true can be overridden to false (broadcasting state), reset to true, and edited via upsertProfile.
  const baselineAuto = makeHarness(t, {
    profiles: [{ id: 'eager', command: 'fake-eager', autoLoad: true }],
  })
  await baselineAuto.ready
  assert.equal(baselineAuto.settingsStore.view().profiles[0]?.autoLoad, true)
  assert.equal(baselineAuto.settingsStore.view().profiles[0]?.defaultAutoLoad, true)
  assert.equal(baselineAuto.settingsStore.view().hasOverrides, false)
  assert.equal(baselineAuto.manager.state().profiles[0]?.autoLoad, true)

  const autoEvents: { kind: string; immediate: boolean }[] = []
  const offAuto = baselineAuto.manager.subscribe(ev => {
    if (ev.kind === 'state') autoEvents.push(ev)
  })
  const revAuto0 = baselineAuto.manager.stateRevision
  await baselineAuto.settingsStore.applyPatch({ profiles: { eager: { autoLoad: false } } })
  assert.equal(baselineAuto.settingsStore.view().hasOverrides, true)
  assert.equal(baselineAuto.settingsStore.view().profiles[0]?.autoLoad, false)
  assert.equal(baselineAuto.settingsStore.view().profiles[0]?.edited, false)
  assert.equal('autoLoad' in (baselineAuto.manager.state().profiles[0] ?? {}), false)
  assert.ok(baselineAuto.manager.stateRevision > revAuto0)
  assert.ok(autoEvents.some(ev => ev.kind === 'state' && ev.immediate))
  offAuto()

  await baselineAuto.settingsStore.applyPatch({ profiles: { eager: { autoLoad: true } } })
  assert.equal(baselineAuto.settingsStore.view().hasOverrides, false)
  assert.equal(baselineAuto.settingsStore.view().profiles[0]?.autoLoad, true)
  assert.equal(baselineAuto.manager.state().profiles[0]?.autoLoad, true)

  // Full definition upsert omitting autoLoad turns off a baseline autoLoad: true cleanly without false edited flag.
  await baselineAuto.settingsStore.applyPatch({
    upsertProfile: { id: 'eager', label: 'eager', command: 'fake-eager', args: [], permission: 'reject' },
  })
  assert.equal(baselineAuto.settingsStore.view().hasOverrides, true)
  assert.equal(baselineAuto.settingsStore.view().profiles[0]?.autoLoad, false)
  assert.equal(baselineAuto.settingsStore.view().profiles[0]?.edited, false)
  await baselineAuto.settingsStore.applyPatch({ profiles: { eager: { autoLoad: null } } })
  assert.equal(baselineAuto.settingsStore.view().hasOverrides, false)
  assert.equal(baselineAuto.settingsStore.view().profiles[0]?.autoLoad, true)

  // Baseline delegation: true can be overridden to false and reset back to true.
  const baselineDelegation = makeHarness(t, { delegation: true })
  await baselineDelegation.ready
  assert.equal(baselineDelegation.settingsStore.view().delegation, true)
  assert.equal(baselineDelegation.settingsStore.view().defaultDelegation, true)
  assert.equal(baselineDelegation.settingsStore.view().hasOverrides, false)
  await baselineDelegation.settingsStore.applyPatch({ delegation: false })
  assert.equal(baselineDelegation.settingsStore.view().delegation, false)
  assert.equal(baselineDelegation.settingsStore.view().hasOverrides, true)
  await baselineDelegation.settingsStore.applyPatch({ reset: true })
  assert.equal(baselineDelegation.settingsStore.view().delegation, true)
  assert.equal(baselineDelegation.settingsStore.view().hasOverrides, false)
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
  const pendingReq = h.manager.conversation(id)?.pendingPermissionRequests[0]
  assert.ok(pendingReq !== undefined)
  await h.manager.act({ action: 'permission', id, requestId: pendingReq.requestId, optionId: 'opt-allow' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.equal(h.manager.conversation(id)?.live, true)

  const assistantContains = (needle: string): boolean =>
    (h.native.stored.get(id)?.events ?? []).some(ev =>
      ev.type === 'assistant/message'
      && ((ev.data.message as { content?: { type: string; text?: string }[] })?.content ?? [])
        .some(block => block.type === 'text' && block.text?.includes(needle)),
    )

  // Switch codex sessionPermission to 'allow' live — turn 2 runs on the SAME live child without asking.
  await h.settingsStore.applyPatch({ profiles: { codex: { sessionPermission: 'allow' } } })
  await h.manager.act({ action: 'prompt', id, text: 'turn2' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle' && assistantContains('perm:opt-allow'))
  assert.equal(h.manager.conversation(id)?.pendingPermission, false)

  // Switch codex sessionPermission to 'reject' live — turn 3 auto-rejects on the SAME live child.
  await h.settingsStore.applyPatch({ profiles: { codex: { sessionPermission: 'reject' } } })
  await h.manager.act({ action: 'prompt', id, text: 'turn3' })
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle' && assistantContains('perm:opt-reject'))
})

test('settingsLabels maintains complete key parity across all 8 locales', () => {
  assert.ok(Object.keys(settingsLabels.en).length >= 15)
  assertEightLocaleParity({
    en: settingsLabels.en,
    zh: settingsLabels.zh,
    de: deSettings,
    es: esSettings,
    fr: frSettings,
    ja: jaSettings,
    pt: ptSettings,
    ru: ruSettings,
  })
})

test('plugins.bundle.config renders detail-page knobs, validates input, saves patches, and notifies session store', async t => {
  const globals = globalThis as Record<string, unknown>
  const prevActEnv = globals.IS_REACT_ACT_ENVIRONMENT
  const prevFetch = globals.fetch
  const prevStorage = globals.localStorage
  const local = createBrowserMemoryStorage()
  globals.localStorage = local
  globals.IS_REACT_ACT_ENVIRONMENT = true

  let currentSettings: AcpEffectiveSettingsView = {
    delegation: false,
    defaultDelegation: false,
    sessions: true,
    defaultSessions: true,
    mcpServers: [],
    defaultMcpServers: [],
    sessionIdleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    defaultSessionIdleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    hasOverrides: false,
    presets: ACP_PRESETS,
    profiles: [
      {
        id: 'codex',
        label: 'Codex',
        commandSummary: 'npx -y @agentclientprotocol/codex-acp',
        enabled: true,
        source: 'baseline',
        edited: false,
        definition: {
          id: 'codex',
          label: 'Codex',
          command: 'npx',
          args: ['-y', '@agentclientprotocol/codex-acp'],
          env: {},
          sessionOptions: { mode: 'agent' },
          permission: 'reject',
        },
        permission: 'reject',
        defaultPermission: 'reject',
        sessionPermission: 'ask',
        defaultSessionPermission: 'ask',
        idleTimeoutMs: null,
        defaultIdleTimeoutMs: null,
        autoLoad: false,
        defaultAutoLoad: false,
      },
    ],
  }
  const postedPatches: unknown[] = []
  let stateRequests = 0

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
          delegation: currentSettings.defaultDelegation,
          sessions: true,
          mcpServers: [],
          sessionIdleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
          hasOverrides: false,
          profiles: currentSettings.profiles.map(p => ({
            ...p,
            enabled: true,
            permission: p.defaultPermission,
            sessionPermission: p.defaultSessionPermission,
            idleTimeoutMs: p.defaultIdleTimeoutMs ?? null,
            autoLoad: p.defaultAutoLoad,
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
          const nextAutoLoad = pPatch.autoLoad === undefined
            ? p.autoLoad
            : pPatch.autoLoad === null
              ? p.defaultAutoLoad
              : (pPatch.autoLoad as boolean)
          return {
            ...p,
            enabled: typeof pPatch.enabled === 'boolean' ? pPatch.enabled : p.enabled,
            permission: (pPatch.permission as typeof p.permission | undefined) ?? p.permission,
            sessionPermission: (pPatch.sessionPermission as typeof p.sessionPermission | undefined) ?? p.sessionPermission,
            idleTimeoutMs: nextIdle,
            autoLoad: nextAutoLoad,
          }
        })
        currentSettings = {
          ...currentSettings,
          delegation: patch.delegation === null
            ? currentSettings.defaultDelegation
            : typeof patch.delegation === 'boolean'
              ? patch.delegation
              : currentSettings.delegation,
          sessions: typeof patch.sessions === 'boolean' ? patch.sessions : currentSettings.sessions,
          defaultMode: patch.defaultMode === null ? 'native'
            : typeof patch.defaultMode === 'string' ? patch.defaultMode : currentSettings.defaultMode,
          defaultProfileId: patch.defaultProfileId === null ? undefined
            : typeof patch.defaultProfileId === 'string' ? patch.defaultProfileId : currentSettings.defaultProfileId,
          mcpServers: patch.mcpServers === null
            ? currentSettings.defaultMcpServers
            : Array.isArray(patch.mcpServers)
              ? (patch.mcpServers as AcpEffectiveSettingsView['mcpServers'])
              : currentSettings.mcpServers,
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
        profiles: [{ id: 'codex', label: 'Codex' }],
        conversations: [],
      })
    }
    return new Response(null, { status: 404 })
  }

  t.after(() => {
    globals.IS_REACT_ACT_ENVIRONMENT = prevActEnv
    globals.fetch = prevFetch
    globals.localStorage = prevStorage
  })

  const { plugin } = await loadClientBundle(new URL('../client.js', import.meta.url).href, appRequire)
  const fakeCtx = createTestContext({
    activeLocale: 'en',
    services: {
      layout: { selectPanel: () => {} },
    },
  })

  plugin.apply(fakeCtx)
  t.after(() => {
    fakeCtx.disposeSync()
  })

  assert.equal(fakeCtx.locale.hasNamespace(SETTINGS_NS), false)
  const configSlot = fakeCtx.slots.get('plugins.bundle.config')
  assert.ok(configSlot !== undefined, 'plugins.bundle.config slot should be registered')
  assert.equal(configSlot.options.key, '@miorin/dsh-acp-agents')
  assert.equal(configSlot.options.locale, SETTINGS_NS)

  const tFn = (key: string) => (settingsLabels.en as Record<string, string>)[key] ?? key
  const ConfigComponent = configSlot.component as ComponentType<Record<string, unknown>>

  // Summary view returns null without loading settings chunk or registering its locale.
  let summaryTree: ReactTestRenderer | undefined
  await act(async () => {
    summaryTree = create(createElement(ConfigComponent, { view: 'summary', t: tFn }))
  })
  assert.equal(summaryTree!.toJSON(), null)
  assert.equal(fakeCtx.locale.hasNamespace(SETTINGS_NS), false)
  await act(async () => { summaryTree!.unmount() })

  // Page view loads settings chunk lazily, registers its locale, and renders controls.
  let tree: ReactTestRenderer | undefined
  await act(async () => {
    tree = create(createElement(ConfigComponent, { view: 'page', t: tFn }))
  })
  assert.ok(fakeCtx.locale.hasNamespace(SETTINGS_NS))
  const root = tree!.root

  const findSwitches = (): ReactTestInstance[] => root.findAll(n => n.props['data-primitive'] === 'Switch')
  const findInputs = (): ReactTestInstance[] => root.findAll(n => n.props['data-primitive'] === 'Input')
  const findSegments = (): ReactTestInstance[] => root.findAll(n => n.props['data-primitive'] === 'SegmentedControl')

  assert.deepEqual(findSwitches().map(n => [n.props['aria-label'], n.props['aria-checked']]), [
    [settingsLabels.en.sessionsTitle, true],
    [settingsLabels.en.delegationTitle, false],
    [`Codex — ${settingsLabels.en.agentEnabledLabel}`, true],
    [`Codex — ${settingsLabels.en.profileAutoLoadLabel}`, false],
  ])
  assert.equal(root.findAllByProps({ 'data-dsh-default-view': '' }).length, 0)
  assert.equal(postedPatches.length, 0)
  assert.equal(findInputs().length, 2)
  assert.equal(findInputs()[0]!.props.value, '15')
  assert.equal(findInputs()[1]!.props.value, '')
  assert.equal(findSegments().length, 2)
  for (const row of findSegments()) {
    const buttons = row.findAll(n => n.props['data-segment'] !== undefined)
    assert.deepEqual(buttons.map(n => n.props['data-segment']), ['reject', 'ask', 'allow'])
    assert.deepEqual(buttons.map(n => n.children.join('')), ['Reject', 'Ask', 'Allow'])
  }
  assert.ok(root.find(n => n.type === 'p' && n.children.includes(settingsLabels.en.permAskHint)))

  const defaultModeBtn = () => root.find(n =>
    n.props['data-primitive'] === 'Button' && n.props['aria-label'] === settingsLabels.en.defaultModeTitle,
  )
  for (const [id, label] of [
    ['acp', settingsLabels.en.defaultModeAcp],
    ['last', settingsLabels.en.defaultModeLast],
    ['native', settingsLabels.en.defaultModeNative],
  ] as const) {
    await act(async () => { defaultModeBtn().props.onClick() })
    await act(async () => { root.findByProps({ 'data-menu-item': id }).props.onClick() })
    assert.deepEqual(postedPatches.at(-1), { defaultMode: id === 'native' ? null : id })
    assert.equal(defaultModeBtn().props.title, label)
  }

  const defaultAgent = () => root.find(n =>
    n.props['data-primitive'] === 'Button' && n.props['aria-label'] === settingsLabels.en.defaultProfileTitle,
  )
  for (const id of ['codex', '']) {
    await act(async () => { defaultAgent().props.onClick() })
    await act(async () => { root.findByProps({ 'data-menu-item': id }).props.onClick() })
    assert.deepEqual(postedPatches.at(-1), { defaultProfileId: id || null })
    assert.equal(defaultAgent().props.title, id ? 'Codex' : settingsLabels.en.defaultProfileFirst)
  }

  // Toggle delegation (ask_acp) switch on.
  await act(async () => {
    ;(findSwitches()[1]!.props.onClick as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { delegation: true })
  assert.equal(findSwitches()[1]!.props['aria-checked'], true)

  // Global MCP textarea rejects invalid JSON without posting, then saves valid entries and resets to null.
  const globalMcpArea = root.find(n => n.type === 'textarea' && n.props['aria-label'] === settingsLabels.en.globalMcpTitle)
  const globalMcpSaveBtn = root.find(n =>
    n.props['data-primitive'] === 'Button' && n.children.includes(settingsLabels.en.globalMcpSave),
  )
  const patchesBeforeMcpError = postedPatches.length
  for (const invalidMcp of ['{broken', '{"name":"not-array"}', JSON.stringify([{ name: 'dup', command: 'a' }, { name: 'dup', command: 'b' }])]) {
    await act(async () => {
      ;(globalMcpArea.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: invalidMcp } })
    })
    await act(async () => {
      ;(globalMcpSaveBtn.props.onClick as () => void)()
    })
    assert.equal(postedPatches.length, patchesBeforeMcpError, `expected rejection for ${invalidMcp}`)
    assert.ok(root.findAll(n => n.type === 'p' && n.props.role === 'alert').length >= 1)
  }

  const validGlobalMcp = [{ type: 'http', name: 'docs', url: 'https://mcp.example.com', headers: {} }]
  await act(async () => {
    ;(globalMcpArea.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: JSON.stringify(validGlobalMcp) },
    })
  })
  await act(async () => {
    ;(globalMcpSaveBtn.props.onClick as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { mcpServers: validGlobalMcp })

  const globalMcpCard = root.find(n => n.props['data-acp-global-mcp'] === '')
  const globalMcpResetBtn = globalMcpCard.find(n =>
    n.props['data-primitive'] === 'Button'
    && n.props['aria-label'] === `${settingsLabels.en.globalMcpReset} · ${settingsLabels.en.globalMcpTitle}`,
  )
  await act(async () => {
    ;(globalMcpResetBtn.props.onClick as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { mcpServers: null })

  // Invalid idle minutes input shows alert feedback without posting to the Host.
  const patchesBeforeIdleError = postedPatches.length
  await act(async () => {
    ;(findInputs()[0]!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '9999' } })
  })
  await act(async () => {
    ;(findInputs()[0]!.props.onBlur as () => void)()
  })
  assert.equal(postedPatches.length, patchesBeforeIdleError)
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

  // The middle choice edits the delegation policy only.
  const delegationAskBtn = findSegments()[0]!.find(n => n.props['data-segment'] === 'ask')
  await act(async () => {
    ;(delegationAskBtn.props.onClick as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { profiles: { codex: { permission: 'ask' } } })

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
    && n.props['aria-label'] === `${settingsLabels.en.idleTimeoutReset} · Codex — ${settingsLabels.en.profileIdleLabel}`,
  )
  await act(async () => {
    ;(profileIdleResetBtn.props.onClick as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { profiles: { codex: { idleTimeoutMs: null } } })
  assert.equal(findInputs()[1]!.props.value, '')

  // Per-profile autoLoad switch toggles on, reveals its Reset button, and resets back to null.
  const findAutoLoadResetBtn = () => codexCard.findAll(n =>
    n.props['data-primitive'] === 'Button'
    && n.props['aria-label'] === `${settingsLabels.en.idleTimeoutReset} · Codex — ${settingsLabels.en.profileAutoLoadLabel}`,
  )
  assert.equal(findAutoLoadResetBtn().length, 0)
  const autoLoadSwitch = () => root.find(n =>
    n.props['data-primitive'] === 'Switch'
    && n.props['aria-label'] === `Codex — ${settingsLabels.en.profileAutoLoadLabel}`,
  )
  await act(async () => {
    ;(autoLoadSwitch().props.onClick as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { profiles: { codex: { autoLoad: true } } })
  assert.equal(autoLoadSwitch().props['aria-checked'], true)
  assert.equal(findAutoLoadResetBtn().length, 1)
  await act(async () => {
    ;(findAutoLoadResetBtn()[0]!.props.onClick as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { profiles: { codex: { autoLoad: null } } })
  assert.equal(autoLoadSwitch().props['aria-checked'], false)
  assert.equal(findAutoLoadResetBtn().length, 0)

  // Toggle interactive sessions switch off.
  await act(async () => {
    ;(findSwitches()[0]!.props.onClick as () => void)()
  })
  assert.deepEqual(postedPatches.at(-1), { sessions: false })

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
  assert.equal(findSwitches()[1]!.props['aria-checked'], false)
  assert.equal(findSwitches()[2]!.props['aria-checked'], true)
  assert.equal(findSwitches()[3]!.props['aria-checked'], false)
  assert.equal(local.getItem('dsh.acp-agents.default-expanded.v1'), null)
  assert.equal(findInputs()[0]!.props.value, '15')

  await act(async () => { tree!.unmount() })
})

test('agent registry supports presets, upsert/edit/restore/delete, per-agent enable/disable, and paired invalid rejections', async t => {
  const first = makeHarness(t, {
    fakeOptions: {
      loadSession: true,
      onPrompt: () => 'end_turn',
    },
  })
  await first.ready

  // Presets catalog is pure data exposed on settings view.
  const initialRes = await first.callRoute(SETTINGS_API_PATH, { method: 'GET' })
  const initial = (await initialRes.json()) as AcpSettingsResponse
  assert.deepEqual(initial.settings.presets.map(p => p.id), ['codex', 'claude', 'antigravity', 'opencode'])
  assert.equal(initial.settings.profiles[0]?.enabled, true)
  assert.equal(initial.settings.profiles[0]?.source, 'baseline')
  assert.equal(initial.settings.profiles[0]?.edited, false)

  // Start a real codex session and a staged claude client to verify live lifecycle isolation.
  const createRes = await first.callRoute(`${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'hi codex' }),
  })
  const { id: codexConvId } = (await createRes.json()) as { ok: true; id: string }
  await waitUntil(() => first.manager.conversation(codexConvId)?.status === 'idle')
  assert.equal(first.manager.conversation(codexConvId)?.live, true)

  const stageRes = await first.callRoute(`${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'stage', profileId: 'codex', cwd: process.cwd() }),
  })
  assert.equal(stageRes.status, 200)
  assert.equal(first.manager.state().staged?.profileId, 'codex')

  // Disable codex: removes from active profiles, disposes staged client, hibernates idle process, rejects new prompt, keeps history readable.
  const disableRes = await first.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profiles: { codex: { enabled: false } } }),
  })
  assert.equal(disableRes.status, 200)
  const disabledBody = (await disableRes.json()) as AcpSettingsResponse
  assert.equal(disabledBody.settings.profiles.find(p => p.id === 'codex')?.enabled, false)
  assert.deepEqual(first.manager.state().profiles.map(p => p.id), ['claude'])
  await waitUntil(() => first.manager.state().staged === undefined)
  await waitUntil(() => first.manager.conversation(codexConvId)?.live === false)

  const promptDisabledRes = await first.callRoute(`${SESSION_API_PREFIX}/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'prompt', id: codexConvId, text: 'should reject' }),
  })
  assert.equal(promptDisabledRes.status, 400)
  const promptDisabledErr = (await promptDisabledRes.json()) as { ok: false; error: { message: string } }
  assert.match(promptDisabledErr.error.message, /disabled/u)
  assert.ok(first.manager.conversation(codexConvId) !== undefined)

  // Add a custom agent copied from the opencode preset.
  const opencodePreset = ACP_PRESETS.find(p => p.id === 'opencode')!
  const addRes = await first.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      upsertProfile: {
        id: opencodePreset.id,
        label: opencodePreset.label,
        command: opencodePreset.command,
        args: [...opencodePreset.args],
        permission: opencodePreset.permission,
        sessionOptions: { mode: 'code' },
        env: { CUSTOM_FLAG: '1' },
        teardownMode: 'detach',
        autoLoad: true,
        presetId: opencodePreset.id,
      },
    }),
  })
  assert.equal(addRes.status, 200)
  const added = (await addRes.json()) as AcpSettingsResponse
  const addedEntry = added.settings.profiles.find(p => p.id === 'opencode')
  assert.ok(addedEntry !== undefined)
  assert.equal(addedEntry.source, 'custom')
  assert.equal(addedEntry.enabled, true)
  assert.equal(addedEntry.presetId, 'opencode')
  assert.equal(addedEntry.definition.teardownMode, 'detach')
  assert.equal(addedEntry.definition.autoLoad, true)
  assert.equal(addedEntry.autoLoad, true)
  assert.equal(addedEntry.defaultAutoLoad, false)
  assert.equal(first.manager.state().profiles.find(p => p.id === 'opencode')?.autoLoad, true)
  assert.deepEqual(first.manager.state().profiles.map(p => p.id), ['claude', 'opencode'])

  // Edit baseline claude launch args, verify edited flag, then restore baseline.
  const editBaselineRes = await first.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      upsertProfile: {
        id: 'claude',
        label: 'Claude Custom',
        command: 'fake-claude-v2',
        presetMode: 'auto',
        args: ['--acp', '--fast'],
        permission: 'allow',
        sessionPermission: 'allow',
      },
    }),
  })
  assert.equal(editBaselineRes.status, 200)
  const edited = (await editBaselineRes.json()) as AcpSettingsResponse
  const editedClaude = edited.settings.profiles.find(p => p.id === 'claude')
  assert.equal(editedClaude?.source, 'baseline')
  assert.equal(editedClaude?.edited, true)
  assert.equal(editedClaude?.commandSummary, 'fake-claude-v2 --acp --fast')

  // Quick policy overrides also work on custom profiles.
  const customOverrideRes = await first.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      profiles: { opencode: { permission: 'ask', sessionPermission: 'reject', idleTimeoutMs: 0 } },
    }),
  })
  assert.equal(customOverrideRes.status, 200)
  const customOverridden = (await customOverrideRes.json()) as AcpSettingsResponse
  const opencodeAfter = customOverridden.settings.profiles.find(p => p.id === 'opencode')
  assert.equal(opencodeAfter?.permission, 'ask')
  assert.equal(opencodeAfter?.sessionPermission, 'reject')
  assert.equal(opencodeAfter?.idleTimeoutMs, 0)

  // Delete baseline codex (tombstone) and verify durability across reopen.
  const deleteCodexRes = await first.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deleteProfile: 'codex' }),
  })
  assert.equal(deleteCodexRes.status, 200)
  const afterDelete = (await deleteCodexRes.json()) as AcpSettingsResponse
  assert.equal(afterDelete.settings.profiles.some(p => p.id === 'codex'), false)

  // Paired invalid inputs must all fail with 400 and leave state untouched.
  const invalidPayloads: readonly unknown[] = [
    { profiles: { opencode: { enabled: 'false' } } },
    { upsertProfile: null },
    { upsertProfile: { id: 'Bad_ID', command: 'x' } },
    { upsertProfile: { id: 'valid-id', command: '   ' } },
    { upsertProfile: { id: 'valid-id', command: 'cmd', args: 'not-array' } },
    { upsertProfile: { id: 'valid-id', command: 'cmd', env: { KEY: 123 } } },
    { upsertProfile: { id: 'valid-id', command: 'cmd', sessionOptions: { mode: '' } } },
    { upsertProfile: { id: 'valid-id', command: 'cmd', presetMode: 'bypassPermissions' } },
    { upsertProfile: { id: 'valid-id', command: 'cmd', teardownMode: 'orphan' } },
    { upsertProfile: { id: 'valid-id', command: 'cmd', autoLoad: 'yes' } },
    { upsertProfile: { id: 'valid-id', command: 'cmd', timeoutMs: -1 } },
    { upsertProfile: { id: 'valid-id', command: 'cmd', enabled: 'yes' } },
    { upsertProfile: { id: 'valid-id', command: 'cmd', presetId: '' } },
    { upsertProfile: { id: 'valid-id', command: 'cmd', extraField: true } },
    { deleteProfile: '' },
    { deleteProfile: 'codex' }, // already deleted
    { deleteProfile: 'nonexistent' },
    { restoreProfile: '' },
    { restoreProfile: 'opencode' }, // custom, not baseline
    { restoreProfile: 'nonexistent' },
  ]
  for (const payload of invalidPayloads) {
    const res = await first.callRoute(SETTINGS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    assert.equal(res.status, 400, `expected 400 for payload ${JSON.stringify(payload)}`)
  }

  // Reopen against persisted storage: codex stays deleted, claude stays edited, opencode stays custom.
  const reopened = makeHarness(t, { existingStorage: structuredClone(first.store.domains) })
  await reopened.ready
  const reloadedView = reopened.settingsStore.view()
  assert.deepEqual(reloadedView.profiles.map(p => p.id), ['claude', 'opencode'])
  assert.equal(reloadedView.profiles[0]?.edited, true)
  assert.equal(reloadedView.profiles[0]?.definition.presetMode, 'auto')
  assert.equal(reloadedView.profiles[1]?.source, 'custom')
  assert.equal(reloadedView.profiles[1]?.permission, 'ask')
  assert.equal(reloadedView.profiles[1]?.idleTimeoutMs, 0)
  assert.equal(reloadedView.profiles[1]?.autoLoad, true)

  // Restore baseline claude and codex cleanly.
  const restoreClaudeRes = await reopened.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ restoreProfile: 'claude' }),
  })
  assert.equal(restoreClaudeRes.status, 200)
  assert.equal(((await restoreClaudeRes.json()) as AcpSettingsResponse).settings.profiles.find(p => p.id === 'claude')?.edited, false)

  const restoreCodexRes = await reopened.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ restoreProfile: 'codex' }),
  })
  assert.equal(restoreCodexRes.status, 200)
  assert.deepEqual(((await restoreCodexRes.json()) as AcpSettingsResponse).settings.profiles.map(p => p.id), ['codex', 'claude', 'opencode'])

  // Delete custom opencode cleanly.
  const deleteOpencodeRes = await reopened.callRoute(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deleteProfile: 'opencode' }),
  })
  assert.equal(deleteOpencodeRes.status, 200)
  assert.deepEqual(((await deleteOpencodeRes.json()) as AcpSettingsResponse).settings.profiles.map(p => p.id), ['codex', 'claude'])
})

async function openAgentEditor(t: TestContext, writeClipboard: (text: string) => Promise<boolean> = async () => true) {
  const globals = globalThis as Record<string, unknown>
  const prevActEnv = globals.IS_REACT_ACT_ENVIRONMENT
  const prevEventSource = globals.EventSource
  const prevFetch = globals.fetch
  const prevStorage = globals.localStorage
  const local = createBrowserMemoryStorage()
  globals.localStorage = local
  globals.IS_REACT_ACT_ENVIRONMENT = true
  globals.EventSource = undefined

  const host = makeHarness(t, {
    profiles: [
      { id: 'codex', label: 'Codex', command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'], permission: 'reject', sessionOptions: { mode: 'agent' } },
    ],
  })
  await host.ready

  const primitives = createUiPrimitivesStub()
  primitives.writeClipboard = writeClipboard

  globals.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith(SETTINGS_API_PATH)) {
      return host.callRoute(SETTINGS_API_PATH, init)
    }
    return new Response(null, { status: 404 })
  }

  let tree: ReactTestRenderer | undefined
  t.after(async () => {
    await act(async () => { tree?.unmount() })
    globals.IS_REACT_ACT_ENVIRONMENT = prevActEnv
    globals.EventSource = prevEventSource
    globals.fetch = prevFetch
    globals.localStorage = prevStorage
  })

  const { plugin } = await loadClientBundle(`${new URL('../client.js', import.meta.url).href}?case=editor`, appRequire, primitives)
  const fakeCtx = createTestContext({ activeLocale: 'en' })
  plugin.apply(fakeCtx)
  t.after(() => { fakeCtx.disposeSync() })

  const configSlot = fakeCtx.slots.get('plugins.bundle.config')
  assert.ok(configSlot !== undefined, 'plugins.bundle.config slot should be registered')
  assert.equal(configSlot.options.key, '@miorin/dsh-acp-agents')
  const ConfigComponent = configSlot.component as ComponentType<Record<string, unknown>>
  const tFn = fakeCtx.locale.bind(SETTINGS_NS)

  await act(async () => {
    tree = create(createElement(ConfigComponent, { view: 'page', t: tFn }))
  })
  const root = tree!.root

  // Quick templates strip offers OpenCode (not yet configured).
  const quickStrip = root.find(n => n.props['data-acp-quick-templates'] === '')
  const opencodeQuickBtn = quickStrip.find(n => n.props['data-primitive'] === 'Button' && n.children.includes('OpenCode'))
  await act(async () => {
    ;(opencodeQuickBtn.props.onClick as () => void)()
  })

  // Modal opens prefilled with OpenCode template + live launch command preview.
  const modal = root.find(n => n.props['data-primitive'] === 'Modal')
  const field = (label: string) => modal.find(n =>
    (n.type === 'textarea' || n.type === 'input') && n.props['aria-label'] === label,
  )
  const change = (label: string, value: string) => act(async () => {
    field(label).props.onChange({ target: { value } })
  })
  const select = (method: 'form' | 'json') => act(async () => {
    modal.find(n => n.props['data-segment'] === method).props.onClick()
  })
  const button = (label: string) => modal.find(n => n.type === 'button' && n.children.includes(label))
  const copy = () => act(async () => { button(settingsLabels.en.jsonCopy).props.onClick() })
  const alerts = () => modal.findAll(n => n.props.role === 'alert').map(n => n.children.join(''))
  return { host, tree: tree!, root, modal, field, change, select, button, copy, alerts }
}

const labels = settingsLabels.en
for (const [label, invalid, error, valid, key, expected] of [
  [labels.fieldMcpServers, '  [{"name":"docs"}  ', labels.errMcpInvalid, '[{"name":"docs","command":"node"}]',
    'mcpServers', [{ type: 'stdio', name: 'docs', command: 'node', args: [], env: {} }]],
  [labels.fieldEnv, 'OK=1\n  UNFINISHED ', labels.errKvFormat, 'OK=1\nEMPTY=', 'env', { OK: '1', EMPTY: '' }],
  [labels.fieldSessionOptions, 'fast=true\nmode= ', labels.errSessionOptionValue, 'fast=true\nmode="false"',
    'sessionOptions', { fast: true, mode: 'false' }],
  [labels.fieldTimeoutMs, ' -1 ', labels.errTimeoutInvalid, '0', 'timeoutMs', 0],
] as const) {
  test(`agent editor keeps an invalid ${label} draft and accepts corrections`, async t => {
    const { modal, field, change, select } = await openAgentEditor(t)
    const toggle = () => act(async () => {
      modal.find(n => n.type === 'button' && n.props.className === 'acp-editor-advanced-toggle').props.onClick()
    })
    await toggle()
    await change(label, invalid)
    await toggle()
    await select('json')
    assert.equal(modal.find(n => n.props['data-segment'] === 'form').props['data-selected'], true)
    assert.equal(field(label).props.value, invalid)
    const alert = modal.find(n => n.props.role === 'alert')
    assert.ok(alert.children.join('').includes(error))
    assert.ok(alert.parent!.find(n => n.type === 'label' && n.children.includes(label)))
    await change(label, valid)
    await select('json')
    await select('form')
    await select('json')
    assert.deepEqual(JSON.parse(field(labels.jsonEditorLabel).props.value)[key], expected)
  })
}

function assertJsonAlert(textarea: ReactTestInstance, invalid: boolean) {
  const fieldNode = textarea.parent!.type === 'div' ? textarea : textarea.parent!
  const wrap = fieldNode.parent!
  const alert = wrap.find(n => n.props.role === 'alert')
  const header = wrap.find(n => n.props.className === 'acp-editor-json-head')
  assert.ok(wrap.children.indexOf(header) < wrap.children.indexOf(alert))
  assert.ok(wrap.children.indexOf(alert) < wrap.children.indexOf(fieldNode))
  if (invalid) assert.ok(alert.props.id)
  assert.equal(textarea.props['aria-describedby'], invalid ? alert.props.id : undefined)
  assert.equal(textarea.props['aria-invalid'], invalid || undefined)
}

test('agent editor allows JSON import from a blank form and rejects invalid JSON copies without writing', async t => {
  const writes: string[] = []
  const { field, change, select, copy, button, alerts } = await openAgentEditor(t, async text => {
    writes.push(text)
    return true
  })
  await act(async () => { button(labels.editorBlankTemplate).props.onClick() })
  await select('json')
  for (const [invalid, error] of [
    ['{broken', labels.errJsonInvalid],
    ['{"id":"new","command":"run","timeoutMs":-1}', labels.errTimeoutInvalid],
    ['{"id":"new","command":"run","autoLoad":"yes"}', `${labels.errJsonInvalid} (autoLoad)`],
  ]) {
    await change(labels.jsonEditorLabel, invalid)
    await copy()
    assert.deepEqual(writes, [])
    assert.equal(alerts().length, 1)
    assert.ok(alerts()[0]?.includes(error))
    assert.equal(field(labels.jsonEditorLabel).props.value, invalid)
    assertJsonAlert(field(labels.jsonEditorLabel), true)
  }
  await change(labels.jsonEditorLabel, '{"id":"new","command":"run"}')
  assert.deepEqual(alerts(), [])
  assert.equal(field(labels.jsonEditorLabel).props['aria-describedby'], undefined)
  assert.equal(field(labels.jsonEditorLabel).props['aria-invalid'], undefined)
})

test('agent editor reports clipboard failures and lets the user retry the current JSON', async t => {
  let attempts = 0
  const { select, copy, button, alerts, field } = await openAgentEditor(t, async () => {
    attempts += 1
    if (attempts === 2) throw new Error('denied')
    return attempts === 3
  })
  await select('json')
  const original = field(labels.jsonEditorLabel).props.value
  for (let i = 0; i < 2; i++) {
    await copy()
    assert.deepEqual(alerts(), [labels.errCopyFailed])
    assertJsonAlert(field(labels.jsonEditorLabel), false)
    assert.equal(field(labels.jsonEditorLabel).props.value, original)
  }
  await copy()
  assert.deepEqual(alerts(), [])
  assert.ok(button(labels.jsonCopied))
  await select('form')
  await select('json')
  assert.ok(button(labels.jsonCopy))
})

test('agent editor ignores a late clipboard result after editing the JSON', async t => {
  const write = Promise.withResolvers<boolean>()
  const { change, select, copy, button, alerts } = await openAgentEditor(t, () => write.promise)
  await select('json')
  await copy()
  await change(settingsLabels.en.jsonEditorLabel, '{broken')
  await act(async () => { write.resolve(true) })
  assert.ok(button(settingsLabels.en.jsonCopy))
  assert.deepEqual(alerts(), [])
})

test('detail-page UI supports templates, Form/JSON bidirectional editing, shareable JSON redaction, enable toggle, and delete confirm', async t => {
  const copiedTexts: string[] = []
  const { host, tree, root, modal } = await openAgentEditor(t, async text => {
    copiedTexts.push(text)
    return true
  })
  const preview = modal.find(n => n.props['data-primitive'] === 'CommandText')
  assert.equal(preview.children.join(''), 'opencode acp')
  assert.ok(modal.find(n => n.type === 'p' && n.children.includes(settingsLabels.en.permAskHint)))
  const askButtons = modal.findAll(n => n.props['data-segment'] === 'ask')
  assert.deepEqual(askButtons.map(n => n.props['data-selected']), [false, true])
  await act(async () => {
    ;(askButtons[0]!.props.onClick as () => void)()
  })

  // Switch to JSON tab, verify serialized JSON, edit with secret env, copy shareable JSON (omits env!).
  const methodSeg = modal.find(n => n.props['data-primitive'] === 'SegmentedControl' && n.props['data-value'] === 'form')
  const jsonTabBtn = methodSeg.find(n => n.props['data-segment'] === 'json')
  await act(async () => {
    ;(jsonTabBtn.props.onClick as () => void)()
  })
  const jsonArea = modal.find(n => n.type === 'textarea' && n.props['aria-label'] === settingsLabels.en.jsonEditorLabel)
  assert.match(String(jsonArea.props.value), /"command": "opencode"/u)
  assert.match(String(jsonArea.props.value), /"permission": "ask"/u)

  // Invalid JSON blocks switching back to Form and shows alert.
  await act(async () => {
    ;(jsonArea.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '{broken' } })
  })
  const formTabBtn = modal.find(n => n.props['data-segment'] === 'form')
  await act(async () => {
    ;(formTabBtn.props.onClick as () => void)()
  })
  assert.ok(modal.findAll(n => n.type === 'p' && n.props.role === 'alert').length === 1)

  // Valid JSON with env, boolean/string sessionOptions, and mcpServers -> shareable JSON omits env and MCP env/headers.
  const validJson = JSON.stringify({
    id: 'opencode',
    label: 'OpenCode Local',
    command: 'opencode',
    args: ['acp', '--stdio'],
    env: { SECRET_API_KEY: 'top-secret' },
    sessionOptions: { fast: true, literal: 'true' },
    mcpServers: [
      { type: 'stdio', name: 'fs', command: 'node', args: ['fs.js'], env: { MCP_SECRET: 'mcp-env-secret' } },
      { type: 'http', name: 'docs', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer mcp-hdr-secret' } },
    ],
    permission: 'ask',
    autoLoad: true,
  }, null, 2)
  await act(async () => {
    ;(jsonArea.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: validJson } })
  })
  assert.equal(modal.find(n => n.props['data-primitive'] === 'CommandText').children.join(''), 'opencode acp --stdio')
  const renderedTree = JSON.stringify(tree!.toJSON())
  assert.ok(renderedTree.includes('fs (stdio:') && renderedTree.includes('docs (http:'))

  // Round-trip back to Form -> Advanced options preserves boolean vs quoted string sessionOptions and mcpServers.
  await act(async () => {
    ;(formTabBtn.props.onClick as () => void)()
  })
  const advancedToggle = modal.find(n => n.type === 'button' && n.props.className === 'acp-editor-advanced-toggle')
  await act(async () => {
    ;(advancedToggle.props.onClick as () => void)()
  })
  const sessionOptArea = modal.find(n => n.type === 'textarea' && n.props['aria-label'] === settingsLabels.en.fieldSessionOptions)
  assert.equal(sessionOptArea.props.value, 'fast=true\nliteral="true"')
  const profileMcpArea = modal.find(n => n.type === 'textarea' && n.props['aria-label'] === settingsLabels.en.fieldMcpServers)
  assert.match(String(profileMcpArea.props.value), /"name": "fs"/u)
  const editorAutoLoadSwitch = modal.find(n =>
    n.props['data-primitive'] === 'Switch' && n.props['aria-label'] === settingsLabels.en.fieldAutoLoad,
  )
  assert.equal(editorAutoLoadSwitch.props['aria-checked'], true)

  // Return to JSON tab and confirm lossless round-trip of boolean true vs string "true", autoLoad, and shareable JSON redaction.
  await act(async () => {
    ;(jsonTabBtn.props.onClick as () => void)()
  })
  const roundTripped = JSON.parse(String(modal.find(n => n.type === 'textarea' && n.props['aria-label'] === settingsLabels.en.jsonEditorLabel).props.value)) as {
    permission: string
    autoLoad?: boolean
    sessionOptions: Record<string, unknown>
    mcpServers: { name: string }[]
  }
  assert.equal(roundTripped.permission, 'ask')
  assert.equal(roundTripped.autoLoad, true)
  assert.deepEqual(roundTripped.sessionOptions, { fast: true, literal: 'true' })
  assert.deepEqual(roundTripped.mcpServers.map(s => s.name), ['fs', 'docs'])

  const copyBtn = modal.find(n => n.props['data-primitive'] === 'Button' && n.children.includes(settingsLabels.en.jsonCopy))
  await act(async () => {
    ;(copyBtn.props.onClick as () => void)()
  })
  assert.equal(copiedTexts.length, 1)
  assert.equal(JSON.parse(copiedTexts[0]!).autoLoad, true)
  assert.equal(copiedTexts[0]!.includes('top-secret'), false, 'shareable JSON copy must omit env values')
  assert.equal(copiedTexts[0]!.includes('"env"'), false, 'shareable JSON copy must omit env block')
  assert.equal(copiedTexts[0]!.includes('mcp-env-secret'), false, 'shareable JSON copy must omit MCP env values')
  assert.equal(copiedTexts[0]!.includes('mcp-hdr-secret'), false, 'shareable JSON copy must omit MCP header values')
  assert.equal(copiedTexts[0]!.includes('"headers"'), false, 'shareable JSON copy must omit MCP headers block')

  const saveBtn = modal.find(n => n.props['data-primitive'] === 'Button' && n.children.includes(settingsLabels.en.createAgent))
  await act(async () => {
    ;(saveBtn.props.onClick as () => void)()
  })

  // New agent card appears immediately in the list.
  const opencodeCard = root.find(n => n.props['data-acp-profile-settings'] === 'opencode')
  assert.ok(opencodeCard !== undefined)
  assert.equal(host.settingsStore.activeProfiles().some(p => p.id === 'opencode'), true)

  // Toggle OpenCode off -> collapses inline controls (including autoLoad) and disables on Host.
  const opencodeSwitch = opencodeCard.find(n =>
    n.props['data-primitive'] === 'Switch'
    && n.props['aria-label'] === `OpenCode Local — ${settingsLabels.en.agentEnabledLabel}`,
  )
  await act(async () => {
    ;(opencodeSwitch.props.onClick as () => void)()
  })
  assert.equal(host.settingsStore.activeProfiles().some(p => p.id === 'opencode'), false)
  const opencodeCardDisabled = root.find(n => n.props['data-acp-profile-settings'] === 'opencode')
  assert.equal(opencodeCardDisabled.props['data-acp-profile-disabled'], 'true')
  assert.equal(opencodeCardDisabled.findAll(n => n.props['data-primitive'] === 'SegmentedControl').length, 0)
  assert.equal(opencodeCardDisabled.findAll(n => n.props['data-primitive'] === 'Switch').length, 1)

  // Delete OpenCode via confirm modal.
  const deleteBtn = opencodeCardDisabled.find(n =>
    n.props['data-primitive'] === 'Button' && n.children.includes(settingsLabels.en.deleteAgent),
  )
  await act(async () => {
    ;(deleteBtn.props.onClick as () => void)()
  })
  const confirmModal = root.find(n => n.props['data-primitive'] === 'Modal')
  const confirmDeleteBtn = confirmModal.find(n =>
    n.props['data-primitive'] === 'Button' && n.children.includes(settingsLabels.en.deleteConfirmAction),
  )
  await act(async () => {
    ;(confirmDeleteBtn.props.onClick as () => void)()
  })
  assert.equal(root.findAll(n => n.props['data-acp-profile-settings'] === 'opencode').length, 0)
  assert.equal(host.settingsStore.view().profiles.some(p => p.id === 'opencode'), false)

  // Clicking "+ Add agent" and choosing the Codex template when "codex" already exists suggests "codex-2" and validates form errors.
  const addBtn = root.find(n =>
    n.props['data-primitive'] === 'Button' && n.children.includes(settingsLabels.en.addAgent),
  )
  await act(async () => {
    ;(addBtn.props.onClick as () => void)()
  })
  const addModal = root.find(n => n.props['data-primitive'] === 'Modal')
  const templateRow = addModal.find(n => n.props['data-acp-editor-templates'] === '')
  const codexTplBtn = templateRow.find(n => n.props['data-primitive'] === 'Button' && n.children.includes('Codex'))
  await act(async () => {
    ;(codexTplBtn.props.onClick as () => void)()
  })
  const modeOptions = addModal.find(n => n.type === 'textarea' && n.props['aria-label'] === settingsLabels.en.fieldSessionOptions)
  assert.equal(modeOptions.props.value, '', 'the preset does not pin its preferred mode')
  assert.ok(addModal.find(n => n.type === 'span' && n.children.includes(settingsLabels.en.presetModeHint.replace('{mode}', 'agent'))))
  await act(async () => {
    modeOptions.props.onChange({ target: { value: 'mode=read-only' } })
  })
  await act(async () => { addModal.find(n => n.props['data-segment'] === 'json').props.onClick() })
  const modeJson = addModal.find(n => n.type === 'textarea' && n.props['aria-label'] === settingsLabels.en.jsonEditorLabel)
  const parsed = JSON.parse(String(modeJson.props.value))
  assert.equal(parsed.presetMode, 'agent')
  assert.deepEqual(parsed.sessionOptions, { mode: 'read-only' })
  const args = ['', ' padded ', 'two\nlines', 'A&B', 'C:\\Program Files\\example']
  const withArgs = { ...parsed, args }
  await act(async () => { modeJson.props.onChange({ target: { value: JSON.stringify(withArgs) } }) })
  await act(async () => {
    addModal.find(n => n.props['data-primitive'] === 'Button' && n.children.includes(settingsLabels.en.jsonCopy)).props.onClick()
  })
  assert.deepEqual(JSON.parse(copiedTexts.at(-1)!), withArgs)
  await act(async () => { addModal.find(n => n.props['data-segment'] === 'form').props.onClick() })
  const previewArgs = () => addModal.find(n => n.props['data-primitive'] === 'CommandText').children.join('')
  assert.equal(previewArgs(), 'npx "" " padded " "two\\nlines" A&B "C:\\\\Program Files\\\\example"')
  const idInput = addModal.find(n => n.props['data-primitive'] === 'Input' && n.props['aria-label'] === settingsLabels.en.fieldId)
  assert.equal(idInput.props.value, 'codex-2')

  // Reject duplicate ID "codex" in add mode without posting.
  await act(async () => {
    ;(idInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'codex' } })
  })
  const addSubmitBtn = addModal.find(n => n.props['data-primitive'] === 'Button' && n.children.includes(settingsLabels.en.createAgent))
  await act(async () => {
    ;(addSubmitBtn.props.onClick as () => void)()
  })
  assert.ok(addModal.findAll(n => n.type === 'p' && n.props.role === 'alert').some(n => n.children.join('').includes('already exists')))

  // Fix ID to "codex-2" and submit via form mode.
  await act(async () => {
    ;(idInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'codex-2' } })
  })
  await act(async () => {
    ;(addSubmitBtn.props.onClick as () => void)()
  })
  const saved = host.settingsStore.view().profiles.find(p => p.id === 'codex-2')
  assert.equal(saved?.source, 'custom')
  assert.equal(saved.definition.presetMode, 'agent')
  assert.deepEqual(saved.definition.sessionOptions, { mode: 'read-only' })
  assert.deepEqual(saved.definition.args, args)

  // Reopening the saved profile keeps argv intact until the user edits the line-based field.
  const savedCard = root.find(n => n.props['data-acp-profile-settings'] === 'codex-2')
  await act(async () => {
    savedCard.find(n => n.props['data-primitive'] === 'Button' && n.children.includes(settingsLabels.en.editAgent)).props.onClick()
  })
  const editModal = root.find(n => n.props['data-primitive'] === 'Modal')
  await act(async () => { editModal.find(n => n.props['data-segment'] === 'json').props.onClick() })
  const reopened = editModal.find(n => n.type === 'textarea' && n.props['aria-label'] === settingsLabels.en.jsonEditorLabel)
  assert.deepEqual(JSON.parse(String(reopened.props.value)).args, args)
  await act(async () => { editModal.find(n => n.props['data-segment'] === 'form').props.onClick() })
  const lines = editModal.find(n => n.type === 'textarea' && n.props['aria-label'] === settingsLabels.en.fieldArgs)
  await act(async () => { lines.props.onChange({ target: { value: '  -y  \n\n @example/acp ' } }) })
  assert.equal(editModal.find(n => n.props['data-primitive'] === 'CommandText').children.join(''), 'npx -y @example/acp')
})
