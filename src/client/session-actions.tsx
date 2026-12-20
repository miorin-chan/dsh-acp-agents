/**
 * Native-aligned message chrome, turn-usage popover, and live running status
 * for interactive ACP conversations.
 *
 * Mirrors DSH's `MessageIconActions`, `TurnUsagePanel`, and `RunningStatus`
 * using `useClipboardCopy`, `Tooltip`, `TextShimmer`, and
 * `useDismissOnOutsidePointer` from `@deepseek-ai/dsh-client-ui-primitives`
 * together with DSH's `'chat'` and `'conversation'` locale dictionaries.
 *
 * @module @miorin/dsh-acp-agents/client/session-actions
 */

import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  IconBranchOutlineRegular,
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  IconDatabaseOutlineRegular,
  MenuSurface,
  TextShimmer,
  Tooltip,
  useClipboardCopy,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { AcpConfigOption, AcpUsage } from '../lib/session-protocol.js'
import type { ChatT, ConversationT, SessionT } from './locale.js'
import {
  formatCompactTokens,
  formatExactTokens,
  formatMessageClock,
  formatRunDuration,
} from './session-tool-view.js'

const LIVE_RUN_CLOCK_INTERVAL_MS = 1000

/** Shared copy + timestamp (+ optional usage) action bar beneath user and assistant rows. */
export const MessageIconActions = memo(function MessageIconActions({
  text,
  time,
  clock,
  usageAction,
  branch,
  className,
  tConv,
  tChat,
}: {
  readonly text: string
  readonly time?: number | undefined
  readonly clock: 'start' | 'end'
  readonly usageAction?: ReactNode
  readonly branch?: { label: string; open(): void }
  readonly className?: string | undefined
  readonly tConv: ConversationT
  readonly tChat: ChatT
}) {
  const { copied, onCopy } = useClipboardCopy(text)
  const copyLabel = copied ? tConv('copied') : tConv('copy')
  const clockEl = time !== undefined && time > 0 ? (
    <span className={clock === 'start' ? 'acp-msg-time-start' : 'acp-msg-time-end'}>
      {formatMessageClock(time, tChat)}
    </span>
  ) : null

  return (
    <div
      className={className !== undefined ? `acp-msg-actions ${className}` : 'acp-msg-actions'}
      data-clock={clock}
    >
      {clock === 'start' ? clockEl : null}
      {text && <Tooltip label={copyLabel} side="bottom" portal>
        <button
          type="button"
          className="acp-msg-action"
          aria-label={copyLabel}
          onClick={onCopy}
        >
          {copied ? <IconCheckOutlineRegular size={15} /> : <IconCopyOutlineRegular size={15} />}
        </button>
      </Tooltip>}
      {branch && <Tooltip label={branch.label} side="bottom" portal>
        <button type="button" className="acp-msg-action" aria-label={branch.label} onClick={branch.open}>
          <IconBranchOutlineRegular size={15} />
        </button>
      </Tooltip>}
      {clock === 'end' ? (
        <span className="acp-msg-end-info">
          {usageAction}
          {clockEl}
        </span>
      ) : usageAction}
    </div>
  )
})

function activeModelName(configOptions: readonly AcpConfigOption[]): string | undefined {
  const opt = configOptions.find(candidate => candidate.id === 'model' || candidate.category === 'model')
  if (opt === undefined || opt.type === 'boolean') return undefined
  const choices = [
    ...(opt.options ?? []),
    ...(opt.groups ?? []).flatMap(group => group.options),
  ]
  const match = choices.find(choice => choice.value === opt.currentValue)
  const name = match?.name ?? String(opt.currentValue)
  return name.trim() !== '' ? name.trim() : undefined
}

/** Turn-usage icon pill with click-open glassmorphic breakdown dialog. */
export const TurnUsagePanel = memo(function TurnUsagePanel({
  usage,
  profileLabel,
  configOptions,
  t,
  tConv,
  tChat,
}: {
  readonly usage: AcpUsage
  readonly profileLabel: string
  readonly configOptions: readonly AcpConfigOption[]
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly tChat: ChatT
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLSpanElement>(null)

  useDismissOnOutsidePointer(rootRef, open, setOpen)

  useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => { window.removeEventListener('keydown', onKeyDown, true) }
  }, [open])

  if (usage.used === undefined) return null

  const used = usage.used
  const compactTotal = tChat('message.turnUsage.count', { count: formatCompactTokens(used, tConv) })
  const exactTotal = tChat('message.turnUsage.count', { count: formatExactTokens(used) })
  const modelName = activeModelName(configOptions)
  const routeText = modelName !== undefined ? `${profileLabel} / ${modelName}` : profileLabel
  const contextText = usage.size !== undefined && usage.size > 0
    ? `${formatExactTokens(used)} / ${formatExactTokens(usage.size)} (${Math.round((used / usage.size) * 100)}%)`
    : undefined

  return (
    <span ref={rootRef} className="acp-usage-root">
      <button
        type="button"
        className="acp-usage-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(prev => !prev)}
      >
        <IconDatabaseOutlineRegular size={14} />
        <span className="acp-usage-label">{tChat('message.turnUsage.consumed', { total: compactTotal })}</span>
      </button>
      {open ? (
        <MenuSurface
          className="acp-stat-panel"
          role="dialog"
          aria-label={tChat('message.turnUsage.title')}
        >
          <div className="acp-stat-title">
            <span className="acp-stat-title-label">
              <IconDatabaseOutlineRegular size={14} />
              {tChat('message.turnUsage.title')}
            </span>
            <span className="acp-stat-title-value">{exactTotal}</span>
          </div>
          <div className="acp-stat-rule" aria-hidden="true" />
          <dl className="acp-stat-details" data-acp-usage-details="">
            <dt>{tChat('message.turnUsage.model')}</dt>
            <dd className="acp-stat-route">{routeText}</dd>
            {contextText !== undefined ? (
              <>
                <dt>{tConv('context.used')}</dt>
                <dd>{contextText}</dd>
              </>
            ) : null}
            {usage.cost !== undefined ? (
              <>
                <dt>{t('cost')}</dt>
                <dd>{`${usage.cost.amount.toFixed(4)} ${usage.cost.currency}`}</dd>
              </>
            ) : null}
          </dl>
        </MenuSurface>
      ) : null}
    </span>
  )
})

/** Keep the live region stable while the visible turn clock ticks. */
export const AcpRunningStatus = memo(function AcpRunningStatus({
  starting,
  resuming,
  startTime,
  showDivider,
  t,
  tChat,
}: {
  readonly starting: boolean
  readonly resuming?: boolean
  readonly startTime: number | undefined
  readonly showDivider: boolean
  readonly t: SessionT
  readonly tChat: ChatT
}) {
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    if (starting || startTime === undefined) return undefined
    setNow(Date.now())
    const timer = setInterval(() => { setNow(Date.now()) }, LIVE_RUN_CLOCK_INTERVAL_MS)
    return () => { clearInterval(timer) }
  }, [starting, startTime])

  const status = starting ? (resuming ? t('resuming') : t('creating')) : tChat('chat.deepDiving')
  const label = starting || startTime === undefined ? status : tChat('chat.deepDivingFor', {
    duration: formatRunDuration(Math.max(1000, now - startTime), tChat).map(part => part.text).join(''),
  })

  return (
    <div className="acp-running" data-flow-part="running">
      <span className="acp-running-status" role="status" aria-atomic="true">{status}</span>
      {showDivider ? <div className="acp-running-divider" aria-hidden="true" /> : null}
      <div className="acp-running-content" aria-hidden="true">
        <svg className="acp-running-whale" viewBox="0 0 20 20" fill="none" stroke="currentColor"
          strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 17Q10 13 8 10C4 10 2 7 1 3Q7 3 10 7Q13 3 19 3C18 7 16 10 12 10Q10 13 13 17" />
        </svg>
        <TextShimmer active className="acp-running-text">{label}</TextShimmer>
      </div>
    </div>
  )
})
