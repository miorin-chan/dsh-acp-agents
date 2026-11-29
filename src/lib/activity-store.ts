import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ActivityRow, PublishActivity } from './activity.js'

const HISTORY_LIMIT = 32
const PENDING_SESSION_LIMIT = 256
const terminalStates = ['completed', 'cancelled', 'timeout', 'error', 'refusal', 'max-tokens'] as const
const rowSchema = z.object({
  id: z.string().min(1), title: z.string(), profile: z.string(), model: z.string().optional(),
  startedAt: z.number().int().nonnegative(), endedAt: z.number().int().nonnegative().optional(),
  state: z.enum(['starting', 'running', ...terminalStates]), currentTool: z.string().optional(),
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

/** The Host owns live snapshots even while either optional service is absent or opening. */
export function openActivityStore(ctx: Context): { publish: PublishActivity } {
  const active = new Map<string, Map<string, ActivityRow>>()
  // Pending deltas are merged with persisted history at read/write time. Committed rows live in the domain.
  const dirty = new Map<string, TerminalRow[]>()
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

  ctx.inject(['storageDomain'], scope => {
    scope.effect(async () => {
      const opening = scope.storageDomain.open(domainSpec).catch(error => {
        warn('storage open', error)
        return undefined
      })
      loading = opening
      const domain = await opening
      if (loading === opening) loading = undefined
      if (!domain) return () => {}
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
    }, 'acp-agents: activity storage')
  })

  ctx.inject(['connection'], scope => {
    try {
      scope.effect(() => scope.connection.fetch.register({
        path: '/api/acp-agents/activity', methods: ['GET'], requestBody: 'buffered',
        async fetch(request) {
          const ids = new URL(request.url).searchParams.getAll('sessionId')
          const [id] = ids
          const headers = { 'Cache-Control': 'no-store' }
          if (ids.length !== 1 || !id || id !== id.trim() || id.includes('\0')) {
            return Response.json({ error: 'invalid-session-id' }, { status: 400, headers })
          }
          const key = sessionKey(id)
          // An idle client may only fetch once. Include restored history in its first response.
          if (!active.has(key)) await loading
          const running = [...(active.get(key)?.values() ?? [])].sort((a, b) => b.startedAt - a.startedAt)
          return Response.json({ rows: [...running, ...history(key)] }, { headers })
        },
      }), 'acp-agents: authenticated activity route')
    } catch (error) {
      warn('route registration', error)
    }
  })

  function record(sessionId: string, input: ActivityRow): void {
    const parsed = rowSchema.safeParse(input)
    if (!parsed.success) return
    const row = parsed.data
    const key = sessionKey(sessionId)
    const running = active.get(key)
    if (row.state === 'starting' || row.state === 'running') {
      if (running?.get(row.id)?.state === 'running' && row.state === 'starting') return
      if (!running?.has(row.id) && history(key).some(previous => previous.id === row.id)) return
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
  }

  return { publish(sessionId, row) {
    try { record(sessionId, row) } catch (error) { warn('publish', error) }
  } }
}
