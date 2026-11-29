import type { ActivityRow } from '../lib/activity.js'

const ACTIVE_POLL_MS = 2500
const DISCOVERY_POLL_MS = 8000
const EMPTY: readonly ActivityRow[] = []

const states = new Set<ActivityRow['state']>([
  'starting', 'running', 'completed', 'cancelled', 'timeout', 'error', 'refusal', 'max-tokens',
])

export function isActive(row: ActivityRow): boolean {
  return row.state === 'starting' || row.state === 'running'
}

function timestamp(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRow(value: unknown): value is ActivityRow {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Partial<ActivityRow>
  return typeof row.id === 'string' && row.id.length > 0
    && typeof row.title === 'string' && typeof row.profile === 'string'
    && (row.model === undefined || typeof row.model === 'string')
    && row.state !== undefined && states.has(row.state)
    && timestamp(row.startedAt) && (row.endedAt === undefined || timestamp(row.endedAt))
    && (row.currentTool === undefined || typeof row.currentTool === 'string')
    && typeof row.toolCalls === 'number' && Number.isSafeInteger(row.toolCalls) && row.toolCalls >= 0
}

async function loadRows(sessionId: string, signal: AbortSignal): Promise<readonly ActivityRow[]> {
  const url = new URL('api/acp-agents/activity', document.baseURI)
  url.searchParams.set('sessionId', sessionId)
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), credentials: 'same-origin', cache: 'no-store',
  })
  if (response.status === 401 || response.status === 403 || response.status === 404) return EMPTY
  if (!response.ok) throw new Error(`ACP activity request failed (${response.status})`)
  const data: unknown = await response.json()
  if (data === null || typeof data !== 'object' || !('rows' in data) || !Array.isArray(data.rows)) return EMPTY
  const rows = data.rows.filter(isRow)
  return rows.length > 0 ? rows : EMPTY
}

interface SessionFeed {
  rows: readonly ActivityRow[]
  watchers: Map<() => void, boolean>
  hasActive: boolean
  request?: AbortController
  timer?: ReturnType<typeof setTimeout>
}

/** Both slots retain one request per Session. Idle Sessions have no polling timer. */
export function createActivityFeed() {
  const sessions = new Map<string, SessionFeed>()

  function pause(feed: SessionFeed) {
    clearTimeout(feed.timer)
    feed.timer = undefined
    feed.request?.abort()
    feed.request = undefined
  }

  async function refresh(id: string, feed: SessionFeed): Promise<void> {
    if (document.hidden || feed.request || !feed.watchers.size) return
    clearTimeout(feed.timer)
    feed.timer = undefined
    const request = new AbortController()
    feed.request = request
    let rows = EMPTY
    let hasActive = feed.hasActive
    try {
      rows = await loadRows(id, request.signal)
      hasActive = rows.some(isActive)
    } catch {
      // Hide stale data on a failed read, but retry a known background call even if the parent is idle.
    }
    if (feed.request !== request) return
    feed.hasActive = hasActive
    feed.request = undefined
    if (feed.rows !== rows) {
      feed.rows = rows
      for (const watcher of feed.watchers.keys()) watcher()
    }
    if (hasActive || [...feed.watchers.values()].some(Boolean)) {
      const delay = rows.some(isActive) ? ACTIVE_POLL_MS : DISCOVERY_POLL_MS
      feed.timer = setTimeout(() => { void refresh(id, feed) }, delay)
    }
  }

  function visibilityChanged() {
    for (const [id, feed] of sessions) {
      if (document.hidden) pause(feed)
      else void refresh(id, feed)
    }
  }

  return {
    get(id: string) { return sessions.get(id)?.rows ?? EMPTY },
    subscribe(id: string, running: boolean, listener: () => void) {
      if (!sessions.size) document.addEventListener('visibilitychange', visibilityChanged)
      let feed = sessions.get(id)
      if (!feed) {
        feed = { rows: EMPTY, watchers: new Map(), hasActive: false }
        sessions.set(id, feed)
      }
      feed.watchers.set(listener, running)
      void refresh(id, feed)
      return () => {
        feed.watchers.delete(listener)
        if (feed.watchers.size) return
        pause(feed)
        sessions.delete(id)
        if (!sessions.size) document.removeEventListener('visibilitychange', visibilityChanged)
      }
    },
  }
}

export type ActivityFeed = ReturnType<typeof createActivityFeed>
