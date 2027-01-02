import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { DomainFacility, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { jsonResponse, registerFetchRoute } from '../../http-bridge.js'
import type { ActivityRow, PublishActivity } from '../../activity.js'

const HISTORY_LIMIT = 32
const PENDING_SESSION_LIMIT = 256
// Allow an immediate reload to recover offline rows without retaining an unmounted bundle indefinitely.
const OFFLINE_HANDOFF_MS = 30_000
const terminalStates = ['completed', 'cancelled', 'timeout', 'error', 'refusal', 'max-tokens'] as const
const rowSchema = z.object({
  id: z.string().min(1), title: z.string(), profile: z.string(), agentName: z.string().optional(),
  prompt: z.string().optional(), model: z.string().optional(),
  startedAt: z.number().int().nonnegative(), endedAt: z.number().int().nonnegative().optional(),
  state: z.enum(['starting', 'running', 'awaitingApproval', ...terminalStates]), currentTool: z.string().optional(),
  toolCalls: z.number().int().nonnegative(),
})
const terminalSchema = rowSchema.extend({ state: z.enum(terminalStates) })
type TerminalRow = z.infer<typeof terminalSchema>
const domainSpec = {
  name: 'acp_agents_activity', version: 1, layout: 'per-record', invalidRecords: 'backup-and-skip',
  tables: { sessions: { valueSchema: z.array(terminalSchema).max(HISTORY_LIMIT) } },
} as const

// Per-record JSON backends require short filename-safe keys. Treat session ids as opaque.
function sessionKey(id: string): string {
  return createHash('sha256').update(id, 'utf16le').digest('hex')
}

function mergeHistory(latest: TerminalRow[], stored: TerminalRow[]): TerminalRow[] {
  if (!latest.length) return stored
  const ids = new Set(latest.map(row => row.id))
  return [...latest, ...stored.filter(row => !ids.has(row.id))]
    .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt) || b.startedAt - a.startedAt)
    .slice(0, HISTORY_LIMIT)
}

interface Writer {
  table: KvTable<string, TerminalRow[]>
  enqueue(key: string): void
  forget(key: string): void
}

interface ActivityState {
  active: Map<string, Map<string, ActivityRow>>
  dirty: Map<string, TerminalRow[]>
  publish: PublishActivity
}

interface Handoff {
  state: ActivityState
  flushing?: Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    'acp-agents/claim-activity-v1'(owner: Context, slot: string | undefined): Handoff | undefined
  }
}

/** The Host owns live snapshots even while either optional service is absent or opening. */
export function openActivityStore(ctx: Pick<Context, 'effect' | 'fiber' | 'get' | 'inject' | 'logger'>, toolName?: string): {
  publish: PublishActivity
  deleteSessions(sessionIds: readonly string[]): Promise<void>
} {
  // Loader mounts successive bundle fibers from the same Entry context. Programmatic sibling mounts
  // can additionally distinguish themselves by tool name. The event also works across fresh ESM copies.
  const owner = ctx.fiber?.parent
  const slot = ctx.fiber && 'entry' in ctx.fiber && ctx.fiber.entry ? undefined : toolName
  const claimed = owner?.bail('acp-agents/claim-activity-v1', owner, slot)
  const state: ActivityState = claimed?.state ?? { active: new Map(), dirty: new Map(), publish: record }
  const previousFlush = claimed?.flushing
  const { active, dirty } = state
  state.publish = record
  let detached = false
  let flushing: Promise<void> | undefined
  let expire: NodeJS.Timeout | undefined
  const offer = owner?.on('acp-agents/claim-activity-v1', (requester, requestedSlot) => {
    if (!detached || requester !== owner || requestedSlot !== slot) return
    clearTimeout(expire)
    offer?.()
    return { state, flushing }
  })
  let writer: Writer | undefined
  let loading: Promise<unknown> | undefined

  function warn(operation: string, error: unknown): void {
    ctx.logger.warn(`acp-agents: activity ${operation} failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  function history(key: string): TerminalRow[] {
    const delta = dirty.get(key) ?? []
    try {
      return mergeHistory(delta, writer?.table.get(key) ?? [])
    } catch (error) {
      // A quarantined domain rejects reads and writes until reopened. Preserve new deltas for the next handle.
      writer = undefined
      warn('history read', error)
      return delta
    }
  }

  async function attachStorage(facility: DomainFacility): Promise<() => Promise<void>> {
    const open = () => facility.open(domainSpec)
    const opening = (previousFlush ? previousFlush.then(open) : open()).catch(error => {
      warn('storage open', error)
      return undefined
    })
    loading = opening
    const domain = await opening
    if (loading === opening) loading = undefined
    if (!domain) return async () => {}
    const table = domain.table('sessions')
    const queue = new Set<string>()
    let writing: Promise<void> | undefined
    let closing: Map<string, TerminalRow[]> | undefined

    async function save(key: string): Promise<void> {
      const delta = dirty.get(key)
      if (!delta || (closing && closing.get(key) !== delta)) return
      try {
        const rows = mergeHistory(delta, table.get(key) ?? [])
        await table.put(key, rows)
        if (dirty.get(key) === delta) dirty.delete(key)
      } catch (error) {
        warn('history write', error)
      }
    }

    function enqueue(key: string): void {
      queue.add(key)
      // At most one queued entry per session, including while a write is in flight.
      writing ??= Promise.resolve().then(async () => {
        for (const next of queue) {
          queue.delete(next)
          await save(next)
        }
        writing = undefined
      })
    }

    const attached = { table, enqueue, forget: (key: string) => queue.delete(key) }
    writer = attached
    for (const key of dirty.keys()) enqueue(key)
    return async () => {
      if (writer === attached) writer = undefined
      // Finishes arriving during this handle's teardown belong to the next storage attachment.
      closing = new Map(dirty)
      await writing
      for (const key of closing.keys()) await save(key)
      try {
        await domain.close()
      } catch (error) {
        warn('storage close', error)
      }
    }
  }

  function finishDetached(): void {
    if (!dirty.size) {
      offer?.()
      return
    }
    if (flushing) return
    // No successor yet. One temporary handle commits finishes from the gap, even if the bundle stays off.
    // A concurrent successor waits for this close before it opens the same domain name.
    const facility = ctx.get('storageDomain')
    flushing = (facility ? attachStorage(facility).then(close => close()) : Promise.resolve())
      .catch(error => warn('detached storage', error))
      .finally(() => {
        if (!dirty.size || state.publish !== record) offer?.()
        else expire = setTimeout(() => offer?.(), OFFLINE_HANDOFF_MS).unref()
      })
  }

  const storage = ctx.inject(['storageDomain'], (scope: Pick<Context, 'effect' | 'storageDomain'>) => {
    scope.effect(() => attachStorage(scope.storageDomain), 'acp-agents: activity storage')
  })
  if (owner) ctx.effect(() => async () => {
    // Cordis can run sibling disposers concurrently. Await only this attachment, never an ACP run.
    await storage.dispose()
    detached = true
    if (!active.size) finishDetached()
  }, 'acp-agents: release activity')

  ctx.inject(['connection'], (scope: Pick<Context, 'connection' | 'effect'>) => {
    try {
      registerFetchRoute(scope, {
        path: '/api/acp-agents/activity',
        methods: ['GET'],
        requestBody: 'buffered',
        description: 'acp-agents: authenticated activity route',
        async handle(request) {
          const ids = new URL(request.url).searchParams.getAll('sessionId')
          const [id] = ids
          if (ids.length !== 1 || !id || id !== id.trim() || id.includes('\0')) {
            return jsonResponse({ error: 'invalid-session-id' }, 400)
          }
          const key = sessionKey(id)
          // An idle client may only fetch once. Include restored history in its first response.
          if (!active.has(key)) await loading
          const running = [...(active.get(key)?.values() ?? [])].sort((a, b) => b.startedAt - a.startedAt)
          return jsonResponse({ rows: [...running, ...history(key)] })
        },
      })
    } catch (error) {
      warn('route registration', error)
    }
  })

  function record(sessionId: string, input: ActivityRow): void {
    const parsed = rowSchema.safeParse(input)
    if (!parsed.success) {
      const summary = parsed.error.issues
        .slice(0, 3)
        .map(issue => issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message)
        .join('; ')
      warn('invalid activity row', summary !== '' ? summary : 'validation failed')
      return
    }
    const row = parsed.data
    const key = sessionKey(sessionId)
    const running = active.get(key)
    if (row.state === 'starting' || row.state === 'running' || row.state === 'awaitingApproval') {
      const current = running?.get(row.id)
      if (row.state === 'starting' && current && current.state !== 'starting') return
      if (!current && history(key).some(previous => previous.id === row.id)) return
      if (running) running.set(row.id, row)
      else active.set(key, new Map([[row.id, row]]))
      return
    }
    running?.delete(row.id)
    if (running?.size === 0) active.delete(key)
    const latest = mergeHistory([{ ...row, state: row.state }], dirty.get(key) ?? [])
    dirty.delete(key)
    dirty.set(key, latest)
    if (dirty.size > PENDING_SESSION_LIMIT) {
      const oldest = dirty.keys().next().value!
      dirty.delete(oldest)
      writer?.forget(oldest)
    }
    writer?.enqueue(key)
    if (detached && !active.size) finishDetached()
  }

  async function deleteSessions(sessionIds: readonly string[]): Promise<void> {
    const keys = [...new Set(sessionIds.filter(id => id.length > 0).map(sessionKey))]
    if (!keys.length) return
    for (const key of keys) {
      active.delete(key)
      dirty.delete(key)
      writer?.forget(key)
    }
    await loading
    const table = writer?.table
    if (!table) return
    for (const key of keys) {
      try {
        await table.delete(key)
      } catch (error) {
        warn('history delete', error)
      }
    }
  }

  return {
    publish(sessionId, row) {
      try { state.publish(sessionId, row) } catch (error) { warn('publish', error) }
    },
    deleteSessions,
  }
}
