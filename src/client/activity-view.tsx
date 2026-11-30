import { useCallback, useEffect, useId, useState, useSyncExternalStore } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ActivityRow } from '../lib/activity.js'
import { isActive, type ActivityFeed } from './activity-feed.js'
import type { NS } from './locale.js'

type Translate = TranslateNS<typeof NS>
const CSS = `
.acp-activity { min-width: 0; margin-block-start: 6px; padding: 6px 2px 2px; border-block-start: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 1.45; }
.acp-activity h3 { margin: 4px 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 600; }
.acp-activity ol { margin: 0; padding: 0; list-style: none; }
.acp-card { border: 1px solid transparent; border-radius: var(--dsw-radius-md); margin-block: 2px; }
.acp-card[data-open=true] { border-color: var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
.acp-activity button { padding: 8px; border: 0; border-radius: var(--dsw-radius-md); background: transparent; color: inherit; font: inherit; text-align: start; cursor: pointer; }
.acp-card-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 2px 8px; width: 100%; }
.acp-card-title, .acp-card-caption, .acp-card dd, .acp-card dt { min-width: 0; overflow-wrap: anywhere; }
.acp-card-title { font-size: 13px; font-weight: 550; }
.acp-card-caption { grid-column: 1; display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; color: var(--dsw-alias-label-secondary); }
.acp-card-name { font-variant-numeric: tabular-nums; }
.acp-card-state::before { content: ''; display: inline-block; width: 6px; height: 6px; margin-inline-end: 5px; vertical-align: 1px; border-radius: 50%; background: currentColor; }
.acp-card-state[data-state=starting], .acp-card-state[data-state=running] { color: var(--dsw-alias-state-business-primary); }
.acp-card-state[data-state=timeout], .acp-card-state[data-state=error], .acp-card-state[data-state=refusal], .acp-card-state[data-state=max-tokens] { color: var(--dsw-alias-state-error-primary); }
.acp-card-chevron { grid-column: 2; grid-row: 1 / span 2; width: 6px; height: 6px; margin-inline: 4px; border: solid var(--dsw-alias-label-secondary); border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); }
.acp-card[data-open=true] .acp-card-chevron { transform: rotate(45deg); }
.acp-card dl { display: grid; grid-template-columns: fit-content(40%) minmax(0, 1fr); gap: 4px 12px; margin: 0 8px; padding: 8px 0; border-block-start: 1px solid var(--dsw-alias-border-l1); }
.acp-card dt, .acp-activity .acp-history { color: var(--dsw-alias-label-secondary); }
.acp-card dd { margin: 0; font-variant-numeric: tabular-nums; }
.acp-card .acp-prompt-label, .acp-card .acp-prompt { grid-column: 1 / -1; }
.acp-card .acp-prompt { margin-block-end: 4px; white-space: pre-wrap; font-variant-numeric: normal; }
.acp-history { width: 100%; }
@media (hover: hover) { .acp-activity button:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.acp-activity button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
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

function useClock(active: boolean) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active) return
    let timer: ReturnType<typeof setTimeout> | undefined
    function update() {
      clearTimeout(timer)
      if (document.hidden) return
      setNow(Date.now())
      timer = setTimeout(update, 1000)
    }
    update()
    document.addEventListener('visibilitychange', update)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', update)
    }
  }, [active])
  return now
}

function RunDetails({ row, t }: { row: ActivityRow; t: Translate }) {
  const now = useClock(isActive(row))
  const elapsed = duration(row, now)
  return <dl>
    {row.prompt && <><dt className="acp-prompt-label">{t('prompt')}</dt>
      <dd className="acp-prompt" dir="auto">{row.prompt}</dd></>}
    {row.profile && <><dt>{t('profile')}</dt><dd>{row.profile}</dd></>}
    {row.model && <><dt>{t('model')}</dt><dd>{row.model}</dd></>}
    {isActive(row) && row.currentTool && <><dt>{t('currentTool')}</dt><dd>{row.currentTool}</dd></>}
    <dt>{t('toolCalls')}</dt><dd>{row.toolCalls}</dd>
    {elapsed && <><dt>{t('duration')}</dt><dd>{elapsed}</dd></>}
  </dl>
}

interface RunCardProps {
  row: ActivityRow
  identity?: string
  open: boolean
  toggle(): void
  onFocus(): void
  onBlur(): void
  t: Translate
}

function RunCard({ row, identity, open, toggle, onFocus, onBlur, t }: RunCardProps) {
  const id = useId()
  return <li className="acp-card" data-open={open}>
    <button className="acp-card-head" type="button" id={`${id}-head`} aria-expanded={open} aria-controls={id}
      onClick={toggle} onFocus={onFocus} onBlur={onBlur}>
      <span className="acp-card-title">{row.title || row.profile || t('heading')}</span>
      <span className="acp-card-caption">
        {identity && <span className="acp-card-name">{identity}</span>}
        <span className="acp-card-state" data-state={row.state}>{t(row.state)}</span>
      </span>
      <span className="acp-card-chevron" aria-hidden="true" />
    </button>
    <div id={id} role="region" aria-labelledby={`${id}-head`} hidden={!open}>
      {open && <RunDetails row={row} t={t} />}
    </div>
  </li>
}

export function ActivityView({ feed, sessionId, running, t }: {
  feed: ActivityFeed; sessionId: string; running: boolean; t: Translate
}) {
  const subscribe = useCallback((notify: () => void) => feed.subscribe(sessionId, notify), [feed, sessionId])
  const read = useCallback(() => feed.get(sessionId), [feed, sessionId])
  const rows = useSyncExternalStore(subscribe, read, read)
  useEffect(() => { feed.setRunning(sessionId, running) }, [feed, sessionId, running])
  const [expanded, setExpanded] = useState<string>()
  const [focused, setFocused] = useState<string>()
  const [history, setHistory] = useState(false)
  if (!rows.length) return null
  const cutoff = rows.filter(isActive).length + 3
  const earlier = rows.slice(cutoff)
  // A new result can push the card being read past the cutoff. Preserve the card and keyboard focus.
  const showEarlier = history || earlier.some(row => row.id === expanded || row.id === focused)
  const visible = showEarlier ? rows : rows.slice(0, cutoff)
  const cards = visible.map(row => {
    const unnamedDuplicate = !row.agentName && rows.some(other => other.id !== row.id && other.title === row.title)
    return <RunCard key={`run-${row.id}`} row={row} identity={row.agentName || (unnamedDuplicate ? row.id : undefined)}
      open={row.id === expanded} t={t} onFocus={() => setFocused(row.id)} onBlur={() => setFocused(undefined)}
      toggle={() => setExpanded(current => current === row.id ? undefined : row.id)} />
  })
  if (earlier.length) {
    function toggleHistory() {
      if (showEarlier && earlier.some(row => row.id === expanded)) setExpanded(undefined)
      setHistory(!showEarlier)
    }
    cards.splice(cutoff, 0, <li key="history"><button type="button" className="acp-history" aria-expanded={showEarlier}
      onClick={toggleHistory}>{showEarlier ? t('less') : t('more', { count: earlier.length })}</button></li>)
  }
  return <section className="acp-activity" aria-label={t('heading')}>
    <style>{CSS}</style>
    <h3>{t('heading')}</h3>
    <ol>{cards}</ol>
  </section>
}
