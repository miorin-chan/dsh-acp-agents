import { useCallback, useEffect, useId, useState, useSyncExternalStore } from 'react'
import type { PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ActivityRow } from '../lib/activity.js'
import { isActive, type ActivityFeed } from './activity-feed.js'
import type { NS } from './locale.js'

type Translate = TranslateNS<typeof NS>
const RECENT_MS = 30000
const CSS = `
.acp-activity { min-width: 0; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 1.45; }
.acp-activity-footer { border-block-start: 1px solid var(--dsw-alias-border-l1); margin-block-start: 6px; padding: 8px; }
.acp-activity h3 { margin: 0 0 4px; font-size: inherit; font-weight: 600; }
.acp-activity ol { margin: 0; padding: 0; list-style: none; }
.acp-activity li { padding-block: 6px; overflow-wrap: anywhere; }
.acp-activity li + li { border-block-start: 1px solid var(--dsw-alias-border-l1); }
.acp-activity-title { font-weight: 550; }
.acp-activity-meta { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; color: var(--dsw-alias-label-secondary); }
.acp-activity-meta > span { min-width: 0; }
.acp-activity-time { font-variant-numeric: tabular-nums; }
.acp-activity [data-live=true] { color: var(--dsw-alias-brand-primary); }
.acp-activity [data-state=error], .acp-activity [data-state=timeout] { color: var(--dsw-alias-state-error-primary); }
.acp-activity summary { cursor: pointer; color: var(--dsw-alias-label-secondary); padding-block: 4px; }
.acp-activity-dock { margin: 0 4px 2px; }
.acp-activity-toggle { display: flex; align-items: center; gap: 7px; width: 100%; min-width: 0; padding: 5px 8px; font: inherit; color: inherit; background: transparent; border: 0; border-radius: var(--dsw-radius-sm); cursor: pointer; text-align: start; }
.acp-activity-toggle:hover { background: var(--dsw-alias-interactive-bg-hover); }
.acp-activity-toggle:focus-visible, .acp-activity summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.acp-activity-toggle svg { flex: none; }
.acp-activity-toggle[aria-expanded=true] svg { transform: rotate(90deg); }
.acp-activity-summary { min-width: 0; flex: 1; text-overflow: ellipsis; white-space: nowrap; overflow: hidden; }
.acp-activity-summary-tools { color: var(--dsw-alias-label-secondary); }
.acp-activity-body { overflow-y: auto; max-height: min(32vh, 20rem); padding-inline: 8px; }
`

/** While active, the duration uses the local clock. Settled calls use the Host's two timestamps. */
export function duration(row: ActivityRow, now: number): string | undefined {
  const end = isActive(row) ? now : row.endedAt
  if (end === undefined) return undefined
  const seconds = Math.max(0, Math.floor((end - row.startedAt) / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${hours ? `${hours}:${pad(minutes)}` : minutes}:${pad(seconds % 60)}`
}

function useClock(active: boolean, expiresAt: number) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    function update() {
      clearTimeout(timer)
      if (document.hidden) return
      const time = Date.now()
      setNow(time)
      if (active) timer = setTimeout(update, 1000)
      else if (expiresAt > time) timer = setTimeout(update, expiresAt - time)
    }
    update()
    if (!active && expiresAt <= Date.now()) return
    document.addEventListener('visibilitychange', update)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', update)
    }
  }, [active, expiresAt])
  return now
}

function Time({ row, now, t }: { row: ActivityRow; now: number; t: Translate }) {
  const value = duration(row, now)
  if (value === undefined) return null
  const label = t('elapsed', { time: value })
  return <span className="acp-activity-time" title={label} aria-label={label}>{value}</span>
}

function TaskList({ rows, now, t }: { rows: readonly ActivityRow[]; now: number; t: Translate }) {
  return <ol>{rows.map(row => <li key={row.id}>
    <div className="acp-activity-title">{row.title || row.profile || t('heading')}</div>
    <div className="acp-activity-meta">
      <span data-state={row.state} data-live={isActive(row)}>{t(row.state)}</span>
      <Time row={row} now={now} t={t} />
      {row.profile && <span>{row.profile}</span>}
      {row.model && <span>{row.model}</span>}
      {isActive(row) && row.currentTool && <span>{t('usingTool', { tool: row.currentTool })}</span>}
      <span>{t('tools', { count: row.toolCalls })}</span>
    </div>
  </li>)}</ol>
}

type PanelProps = { rows: readonly ActivityRow[]; t: Translate }

function ActivityPanel({ rows, dock = false, hasCatalog = false, t }: PanelProps & { dock?: boolean; hasCatalog?: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  // The Host returns every active call first and sorts recent results by completion time.
  const activeCount = rows.filter(isActive).length
  const first = rows[0]
  const expiresAt = dock && !activeCount && first.endedAt !== undefined ? first.endedAt + RECENT_MS : 0
  const now = useClock(activeCount > 0, expiresAt)
  const historyOnly = dock && !activeCount && now >= expiresAt
  if (historyOnly && hasCatalog && !expanded) return null

  const visibleCount = activeCount + 3
  const list = <>
    <TaskList rows={rows.slice(0, visibleCount)} now={now} t={t} />
    {rows.length > visibleCount && <details>
      <summary>{t('more', { count: rows.length - visibleCount })}</summary>
      <TaskList rows={rows.slice(visibleCount)} now={now} t={t} />
    </details>}
  </>
  if (!dock) return <section className="acp-activity acp-activity-footer" aria-label={t('heading')}>
    <style>{CSS}</style><h3>{t('heading')}</h3>{list}
  </section>
  const state = activeCount > 1 ? t('activeCount', { count: activeCount }) : t(first.state)
  return <section className="acp-activity acp-activity-dock" aria-label={t('heading')}>
    <style>{CSS}</style>
    <button type="button" className="acp-activity-toggle" aria-expanded={expanded} aria-controls={listId}
      onClick={() => setExpanded(open => !open)}>
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M4.5 2.75 7.75 6 4.5 9.25" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
      {historyOnly ? <span className="acp-activity-summary-tools">{t('heading')}</span> : <>
        <span className="acp-activity-summary">
          <span data-live={activeCount > 0} data-state={first.state}>ACP · {state}</span>
          {isActive(first) && first.currentTool && <> · {t('usingTool', { tool: first.currentTool })}</>}
          {first.title && <> · {first.title}</>}
        </span>
        <span className="acp-activity-summary-tools">{t('tools', { count: first.toolCalls })}</span>
        <Time row={first} now={now} t={t} />
      </>}
    </button>
    <div id={listId} className="acp-activity-body" hidden={!expanded}>{expanded && list}</div>
  </section>
}

type DockSession = Pick<PropsRuntime<'conversation.input.dock'>, 'sessionId' | 'useSession' | 'useSessions'>

/** The native footer is reachable from a populated root catalog. These selectors only mount for Sessions with ACP rows. */
function DockPanel({ sessionId, useSession, useSessions, rows, t }: DockSession & PanelProps) {
  const addressedChild = useSession(s => s.subagent !== null)
  const hasRootCatalog = useSessions(s => s.byId[sessionId]?.origin !== 'subagent'
    && (s.projectionsBySession[sessionId]?.values.subagentCatalog?.length ?? 0) > 0)
  return <ActivityPanel rows={rows} dock hasCatalog={!addressedChild && hasRootCatalog} t={t} />
}

export function ActivityView({ feed, sessionId, running, dock, t }: {
  feed: ActivityFeed; sessionId: string; running: boolean; dock?: DockSession; t: Translate
}) {
  const subscribe = useCallback((notify: () => void) => feed.subscribe(sessionId, running, notify), [feed, sessionId, running])
  const read = useCallback(() => feed.get(sessionId), [feed, sessionId])
  const rows = useSyncExternalStore(subscribe, read, read)
  if (!rows.length) return null
  return dock ? <DockPanel key={sessionId} {...dock} rows={rows} t={t} /> : <ActivityPanel rows={rows} t={t} />
}
