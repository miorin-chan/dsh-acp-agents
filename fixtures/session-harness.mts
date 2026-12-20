import type { TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionFetchRoute } from '@deepseek-ai/dsh-client-connection'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { createFakeAcp, type FakeAgentOptions } from './fake-agent.mts'
import { normalizeConfig, type ProfileConfig } from '../lib/config.js'
import { AcpSessionManager } from '../lib/session-manager.js'
import type { AcpConversationView } from '../lib/session-protocol.js'
import { registerSessionRoutes } from '../lib/session-routes.js'

export function createMemoryStorage(ctx: Context) {
  const faults = { refusePhase: '' }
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
          if ((value as AcpConversationView).takeover?.phase === faults.refusePhase) throw Error('simulated storage loss')
          bucket.tables[table] ??= {}
          bucket.tables[table][key] = structuredClone(value)
        },
        async deleteRecord(table: string, key: string) {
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

  return { ctx, manager, ready, routes, acps, domains: store.domains, faults: store.faults }
}
