/**
 * Native docked panels anchored above the ACP composer card inside `.acp-composer-stack`.
 *
 * - `AcpApprovalDock` mirrors DSH's `ApprovalPanel` (`@deepseek-ai/dsh-client-ui-approval`):
 *   amber-accented warning strip, bounded body with `CommandText` / `DiffBlock` /
 *   `CodeBlock`, queue counter when multiple approvals are pending, and right-aligned buttons.
 * - `AcpPlanDock` mirrors DSH's `TodoPanel`: glassmorphic floating progress strip with
 *   active step summary and collapsible single-line items.
 *
 * @module @miorin/dsh-acp-agents/client/session-docks
 */

import { useEffect, useState } from 'react'
import {
  Button,
  CodeBlock,
  CommandText,
  DiffBlock,
  IconCheckCircleFillRegular,
  IconChecklistOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconWarningTriangleOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { DiffBlockLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { AcpPermissionEntry, AcpPlanEntry } from '../lib/session-protocol.js'
import type { SESSION_NS } from './locale.js'

type SessionT = TranslateNS<typeof SESSION_NS>

function planItemDotState(status: string): 'done' | 'warning' | 'ongoing' | 'error' | 'idle' {
  switch (status) {
    case 'completed': return 'done'
    case 'failed': return 'error'
    case 'in_progress': return 'ongoing'
    default: return 'idle'
  }
}

interface ApprovalDockProps {
  readonly pending: readonly AcpPermissionEntry[]
  readonly answeringPermissions: readonly string[]
  readonly labels: {
    readonly diff: DiffBlockLabels
    readonly copy: string
    readonly copied: string
  }
  readonly onAnswer: (requestId: string, optionId: string | undefined) => void
  readonly t: SessionT
}

/** Docked native approval card for the frontmost pending permission request. */
export function AcpApprovalDock({
  pending,
  answeringPermissions,
  labels,
  onAnswer,
  t,
}: ApprovalDockProps) {
  const entry = pending[0]
  if (entry === undefined) return null

  const answering = answeringPermissions.includes(entry.requestId)
  const hasDiffs = entry.diffs !== undefined && entry.diffs.length > 0
  const hasDetail = entry.detail !== undefined && entry.detail.trim() !== ''

  return (
    <div className="acp-approval-dock" role="region" aria-label={t('permission')}>
      <div className="acp-approval-card" data-acp-permission={entry.requestId}>
        <div className="acp-approval-strip">
          <IconWarningTriangleOutlineRegular size={15} />
          <span>{t('permission')}</span>
          {pending.length > 1 ? (
            <span className="acp-approval-queue">
              {t('approvalQueue', { current: 1, total: pending.length })}
            </span>
          ) : null}
        </div>
        <div className="acp-approval-body">
          <div className="acp-approval-headline">{entry.title}</div>
          {entry.command !== undefined ? (
            <CommandText
              text={entry.command}
              label={t('commandScrollLabel')}
              className="acp-approval-command"
            />
          ) : null}
          {hasDiffs ? (
            <DiffBlock
              diffs={entry.diffs!.map(d => ({ path: d.path, oldText: d.oldText, newText: d.newText }))}
              labels={labels.diff}
            />
          ) : null}
          {hasDetail ? (
            <CodeBlock
              code={entry.detail!}
              showHeader={false}
              copyLabel={labels.copy}
              copiedLabel={labels.copied}
            />
          ) : null}
        </div>
        <div className="acp-approval-actions">
          {entry.options.length === 0 ? (
            <Button
              size="sm"
              variant="outline"
              disabled={answering}
              onClick={() => onAnswer(entry.requestId, undefined)}
            >
              {t('cancel')}
            </Button>
          ) : entry.options.map(option => {
            const allow = option.kind.startsWith('allow')
            const reject = option.kind.startsWith('reject')
            return (
              <Button
                key={option.optionId}
                size="sm"
                variant={allow ? 'primary' : 'outline'}
                className={reject ? 'acp-approval-reject' : undefined}
                disabled={answering}
                onClick={() => onAnswer(entry.requestId, option.optionId)}
              >
                {option.name}
              </Button>
            )
          })}
        </div>
      </div>
    </div>
  )
}

interface PlanDockProps {
  readonly conversationId: string
  readonly plan: AcpPlanEntry
  readonly t: SessionT
}

/** Docked native collapsible plan progress panel synced with the latest plan snapshot. */
export function AcpPlanDock({ conversationId, plan, t }: PlanDockProps) {
  const [userOpen, setUserOpen] = useState<boolean | undefined>(undefined)

  useEffect(() => {
    setUserOpen(undefined)
  }, [conversationId])

  if (plan.entries.length === 0) return null

  const total = plan.entries.length
  const doneCount = plan.entries.filter(item => item.status === 'completed').length
  const allDone = doneCount === total
  const expanded = userOpen ?? !allDone
  const activeStep = plan.entries.find(item => item.status === 'in_progress')
    ?? plan.entries.find(item => item.status !== 'completed')
  const progressBase = t('planProgress', { done: doneCount, total })
  const progressText = activeStep !== undefined ? `${progressBase} · ${activeStep.content}` : progressBase

  return (
    <div className="acp-todo-dock">
      <div className="acp-todo-body">
        <button
          type="button"
          className="acp-todo-header"
          aria-expanded={expanded}
          onClick={() => setUserOpen(!expanded)}
        >
          <span className="acp-todo-lead" aria-hidden="true">
            <IconChecklistOutlineRegular size={16} />
          </span>
          <span className="acp-todo-title">{t('plan')}</span>
          <span className="acp-todo-progress" title={progressText}>{progressText}</span>
          <span className="acp-todo-chevron" aria-hidden="true">
            {expanded
              ? <IconChevronDownOutlineRegular size={14} />
              : <IconChevronUpOutlineRegular size={14} />}
          </span>
        </button>
        {expanded ? (
          <ul className="acp-todo-list">
            {plan.entries.map((item, index) => (
              <li
                key={`${plan.id}-${index}`}
                className="acp-todo-item"
                data-status={item.status}
                title={item.content}
              >
                <span className="acp-todo-glyph" aria-hidden="true">
                  {item.status === 'completed'
                    ? <IconCheckCircleFillRegular size={14} />
                    : <StateDot state={planItemDotState(item.status)} size={6} />}
                </span>
                <span className="acp-todo-content">{item.content}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  )
}
