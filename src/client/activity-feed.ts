import { fetchBridge } from '@miorin/dsh-http-bridge/client'
import type { ActivityRow } from '../lib/activity.js'

const ACTIVE_POLL_MS = 2500
const DISCOVERY_POLL_MS = 8000
const MAX_RETRY_MS = 60_000
const EMPTY: readonly ActivityRow[] = []

const states = new Set<ActivityRow['state']>([
  'starting', 'running', 'awaitingApproval', 'completed', 'cancelled', 'timeout', 'error', 'refusal', 'max-tokens',
])

export function isActive(row: ActivityRow): boolean {
  return row.state === 'starting' || row.state === 'running' || row.state === 'awaitingApproval'
}

function timestamp(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRow(value: unknown): value is ActivityRow {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Partial<ActivityRow>
  return typeof row.id === 'string' && row.id.length > 0
    && typeof row.title === 'string' && typeof row.profile === 'string'
    && (row.prompt === undefined || typeof row.prompt === 'string')
    && (row.agentName === undefined || typeof row.agentName === 'string')
    && (row.model === undefined || typeof row.model === 'string')
    && row.state !== undefined && states.has(row.state)
    && timestamp(row.startedAt) && (row.endedAt === undefined || timestamp(row.endedAt))
    && (row.currentTool === undefined || typeof row.currentTool === 'string')
    && typeof row.toolCalls === 'number' && Number.isSafeInteger(row.toolCalls) && row.toolCalls >= 0
}

async function loadRows(sessionId: string, signal: AbortSignal): Promise<readonly ActivityRow[]> {
  const url = new URL('api/acp-agents/activity', document.baseURI)
  url.searchParams.set('sessionId', sessionId)
  const response = await fetchBridge(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  })
  if (response.status === 401 || response.status === 403 || response.status === 404) return EMPTY
  if (!response.ok) throw new Error(`ACP activity request failed (${response.status})`)
  let data: unknown
  try {
    data = await response.json()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`ACP activity response contained invalid JSON: ${detail}`, { cause: error })
  }
  if (data === null || typeof data !== 'object' || !('rows' in data) || !Array.isArray(data.rows)) {
    throw new Error('ACP activity response payload is missing a rows array')
  }
  const rows = data.rows.filter(isRow)
  return rows.length > 0 ? rows : EMPTY
}

interface SessionFeed {
  rows: readonly ActivityRow[]
  watchers: Set<() => void>
  running: boolean
  refreshAfterRequest: boolean
  retryDelayMs: number
  request?: AbortController
  timer?: ReturnType<typeof setTimeout>
}

/** Menu subscribers share a request per session. Closing the menu releases its feed. */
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
    feed.refreshAfterRequest = false
    let rows = feed.rows
    let retryDelayMs = 0
    try {
      rows = await loadRows(id, request.signal)
    } catch (error) {
      if (feed.request === request) {
        console.warn('[dsh-acp-agents] Failed to refresh ACP activity feed', error)
      }
      // A failed read tells us nothing about whether the session has background work or history.
      retryDelayMs = Math.min(MAX_RETRY_MS, feed.retryDelayMs * 2 || DISCOVERY_POLL_MS)
    }
    if (feed.request !== request) return
    feed.retryDelayMs = retryDelayMs
    if (feed.rows !== rows) {
      feed.rows = rows
      for (const watcher of feed.watchers) watcher()
      if (feed.request !== request) return
    }
    feed.request = undefined
    if (feed.refreshAfterRequest && !retryDelayMs) {
      void refresh(id, feed)
      return
    }
    const hasActive = rows.some(isActive)
    if (retryDelayMs || hasActive || feed.running) {
      const delay = retryDelayMs || (hasActive ? ACTIVE_POLL_MS : DISCOVERY_POLL_MS)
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
    setRunning(id: string, running: boolean) {
      const feed = sessions.get(id)
      if (!feed || feed.running === running) return
      feed.running = running
      // A read started during the parent's turn can predate its last delegation.
      if (feed.request) {
        if (!running) feed.refreshAfterRequest = true
      } else if (!feed.retryDelayMs) {
        void refresh(id, feed)
      }
    },
    subscribe(id: string, listener: () => void) {
      if (!sessions.size) document.addEventListener('visibilitychange', visibilityChanged)
      let feed = sessions.get(id)
      if (!feed) {
        feed = { rows: EMPTY, watchers: new Set(), running: false, refreshAfterRequest: false, retryDelayMs: 0 }
        sessions.set(id, feed)
      }
      feed.watchers.add(listener)
      if (feed.watchers.size === 1) void refresh(id, feed)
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
