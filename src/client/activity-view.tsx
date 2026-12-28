import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { StateDot, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ActivityRow } from '../lib/activity.js'
import { isActive, type ActivityFeed } from './activity-feed.js'
import type { NS } from './locale.js'

type Translate = TranslateNS<typeof NS>

const CSS = `
.acp-activity-details { min-width: 0; margin: 0 6px 6px; padding: 8px 10px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 1.45; }
.acp-activity-state { display: inline-flex; align-items: center; gap: 6px; margin-block-end: 6px; color: var(--dsw-alias-label-secondary); font-weight: 500; }
.acp-activity-state[data-state=starting], .acp-activity-state[data-state=running] { color: var(--dsw-alias-state-business-primary); }
.acp-activity-state[data-state=timeout], .acp-activity-state[data-state=error], .acp-activity-state[data-state=refusal], .acp-activity-state[data-state=max-tokens] { color: var(--dsw-alias-state-error-primary); }
.acp-activity-details dl { display: grid; grid-template-columns: fit-content(40%) minmax(0, 1fr); gap: 4px 12px; margin: 0; }
.acp-activity-details dt, .acp-activity-details dd { min-width: 0; overflow-wrap: anywhere; }
.acp-activity-details dt { color: var(--dsw-alias-label-secondary); }
.acp-activity-details dd { margin: 0; font-variant-numeric: tabular-nums; }
.acp-activity-details .acp-prompt-label, .acp-activity-details .acp-prompt { grid-column: 1 / -1; }
.acp-activity-details .acp-prompt { margin-block-end: 4px; white-space: pre-wrap; font-variant-numeric: normal; }
`

function activityDotState(state: ActivityRow['state']): StateDotState {
  if (state === 'starting' || state === 'running') return 'ongoing'
  if (state === 'awaitingApproval') return 'idle'
  if (state === 'completed') return 'done'
  if (state === 'cancelled') return 'idle'
  return 'error'
}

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

export function AcpActivityItemContent({ feed, sessionId, itemId, t }: {
  feed: ActivityFeed; sessionId: string; itemId: string; t: Translate
}) {
  const subscribe = useCallback((notify: () => void) => feed.subscribe(sessionId, notify), [feed, sessionId])
  const read = useCallback(() => feed.get(sessionId), [feed, sessionId])
  const rows = useSyncExternalStore(subscribe, read, read)
  const row = rows.find(candidate => candidate.id === itemId)
  const now = useClock(row !== undefined && isActive(row))
  if (row === undefined) return null
  const elapsed = duration(row, now)
  return (
    <div className="acp-activity-details" data-acp-activity-details={itemId}>
      <style>{CSS}</style>
      <div className="acp-activity-state" data-state={row.state}>
        <StateDot state={activityDotState(row.state)} size={6} />
        <span>{t(row.state)}</span>
      </div>
      <dl>
        {row.prompt && <><dt className="acp-prompt-label">{t('prompt')}</dt>
          <dd className="acp-prompt" dir="auto">{row.prompt}</dd></>}
        {row.profile && <><dt>{t('profile')}</dt><dd>{row.profile}</dd></>}
        {row.model && <><dt>{t('model')}</dt><dd>{row.model}</dd></>}
        {isActive(row) && row.currentTool && <><dt>{t('currentTool')}</dt><dd>{row.currentTool}</dd></>}
        <dt>{t('toolCalls')}</dt><dd>{row.toolCalls}</dd>
        {elapsed && <><dt>{t('duration')}</dt><dd>{elapsed}</dd></>}
      </dl>
    </div>
  )
}
