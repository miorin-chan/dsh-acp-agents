/**
 * Native docked panels anchored above the ACP composer card inside `.acp-composer-stack`.
 *
 * - `AcpApprovalDock`: amber-accented warning strip with live `StateDot`,
 *   bounded body with `CommandText` / `DiffBlock` / `CodeBlock`, queue counter,
 *   `aria-busy`, and `Enter` / `Esc` shortcuts.
 * - `AcpPlanDock`: collapsed-by-default glassmorphic strip displaying ACP plan
 *   progress while the native `conversation.input.dock` fallback is hidden.
 * - `AcpQueueDock`: tucked glassmorphic queue card above the composer holding
 *   follow-up prompts typed while an ACP turn is running.
 *
 * @module @miorin/dsh-acp-agents/client/session-docks
 */

import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  Button,
  CodeBlock,
  CommandText,
  DiffBlock,
  IconChecklistOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconEditOutlineRegular,
  IconQueueOutlineRegular,
  IconSendOutlineRegular,
  IconTrashOutlineRegular,
  InlineEditor,
  isBehindModal,
  StateDot,
  Tooltip,
  type CodeToolbarLabels,
  type DiffBlockLabels,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { AcpPendingPermission, AcpPlanSnapshot } from '../lib/session-protocol.js'
import type { ConversationT, SessionT } from './locale.js'
import type { QueuedPrompt } from './session-store.js'

function codeToolbarLabels(tConv: ConversationT): CodeToolbarLabels {
  return {
    codeLabel: tConv('codeBlock.title'),
    wrapLabel: tConv('codeBlock.wrap'),
    unwrapLabel: tConv('codeBlock.unwrap'),
  }
}

/** Shared `DiffBlockLabels` factory reused by `AcpApprovalDock` and `PermissionReview`. */
export function buildDiffLabels(tConv: ConversationT): DiffBlockLabels {
  return {
    ...codeToolbarLabels(tConv),
    copy: tConv('copy'),
    copied: tConv('copied'),
    collapseAria: tConv('diff.collapseAria'),
    expandAria: (count) => tConv('diff.expandAria', { count }),
    collapse: tConv('collapse'),
    expand: (count) => tConv('diff.expandRest', { count }),
  }
}

function planItemDotState(status: string): StateDotState {
  switch (status) {
    case 'completed': return 'done'
    case 'failed': return 'error'
    case 'in_progress': return 'ongoing'
    default: return 'idle'
  }
}

function planStatusLabel(status: string, tConv: ConversationT): string {
  switch (status) {
    case 'completed': return tConv('todo.status.completed')
    case 'in_progress': return tConv('todo.status.inProgress')
    default: return tConv('todo.status.pending')
  }
}

function formatPlanProgress(entries: AcpPlanSnapshot['entries'], tConv: ConversationT): string {
  const done = entries.filter(item => item.status === 'completed').length
  const active = entries.filter(item => item.status === 'in_progress').length
  const pending = entries.length - done - active
  return [
    ...done > 0 ? [tConv('todo.progress.done', { done })] : [],
    ...active > 0 ? [tConv('todo.progress.active', { active })] : [],
    ...pending > 0 ? [tConv('todo.progress.pending', { pending })] : [],
  ].join('\u2002·\u2002')
}

function pickShortcutOption(
  entry: AcpPendingPermission,
  intent: 'allow' | 'reject',
): { readonly matched: boolean; readonly optionId: string | undefined } {
  if (intent === 'allow') {
    const preferred = entry.options.find(opt => opt.kind === 'allow_once')
      ?? entry.options.find(opt => opt.kind.startsWith('allow'))
    return preferred !== undefined
      ? { matched: true, optionId: preferred.optionId }
      : { matched: false, optionId: undefined }
  }
  const preferred = entry.options.find(opt => opt.kind === 'reject_once')
    ?? entry.options.find(opt => opt.kind.startsWith('reject'))
  return { matched: true, optionId: preferred?.optionId }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (target === null || typeof (target as Element).closest !== 'function') return false
  return (target as Element).closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') !== null
}

function isInteractiveButtonTarget(target: EventTarget | null): boolean {
  if (target === null || typeof (target as Element).closest !== 'function') return false
  return (target as Element).closest('button, a[href], summary, [role="button"]') !== null
}

interface ApprovalDockProps {
  readonly pending: readonly AcpPendingPermission[]
  readonly answeringPermissions: readonly string[]
  readonly diffLabels: DiffBlockLabels
  readonly onAnswer: (requestId: string, optionId: string | undefined) => void
  readonly t: SessionT
  readonly tConv: ConversationT
}

interface PermissionDetailsProps {
  readonly entry: AcpPendingPermission
  readonly tConv: ConversationT
  readonly diffLabels: DiffBlockLabels
}

export function PermissionDetails({ entry, tConv, diffLabels }: PermissionDetailsProps) {
  const { title, command, diffs, detail } = entry
  return (
    <>
      <div className="acp-approval-headline">{title}</div>
      {command !== undefined ? (
        <CommandText
          text={command}
          label={tConv('row.commandArguments')}
          className="acp-approval-command"
        />
      ) : null}
      {diffs !== undefined && diffs.length > 0 ? (
        <DiffBlock
          diffs={diffs.map(d => ({ path: d.path, oldText: d.oldText, newText: d.newText }))}
          labels={diffLabels}
        />
      ) : null}
      {detail !== undefined && detail.trim() !== '' ? (
        <CodeBlock
          code={detail}
          showHeader={false}
          copyLabel={tConv('copy')}
          copiedLabel={tConv('copied')}
        />
      ) : null}
    </>
  )
}

interface PermissionActionsProps {
  readonly entry: AcpPendingPermission
  readonly answering: boolean
  readonly onAnswer: ApprovalDockProps['onAnswer']
  readonly tConv: ConversationT
  readonly panel?: boolean
}

export function PermissionActions({ entry, answering, onAnswer, tConv, panel }: PermissionActionsProps) {
  return (
    <>
      {entry.options.length === 0 ? (
        <Button
          size="sm"
          variant="outline"
          disabled={answering}
          onClick={event => { if (!panel || event.isTrusted) onAnswer(entry.requestId, undefined) }}
        >
          {tConv('cancel')}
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
            data-primary={panel && option.kind === 'allow_once' ? '' : undefined}
            disabled={answering}
            onClick={event => { if (!panel || event.isTrusted) onAnswer(entry.requestId, option.optionId) }}
          >
            {option.name}
          </Button>
        )
      })}
    </>
  )
}

/** Docked native approval card for the frontmost pending permission request. */
export function AcpApprovalDock({
  pending,
  answeringPermissions,
  diffLabels,
  onAnswer,
  t,
  tConv,
}: ApprovalDockProps) {
  const dock = useRef<HTMLDivElement>(null)
  const entry = pending[0]
  const answering = entry !== undefined && answeringPermissions.includes(entry.requestId)

  const handleShortcut = useCallback((
    key: string,
    target: EventTarget | null,
    meta: { readonly ctrl: boolean; readonly meta: boolean; readonly alt: boolean; readonly shift: boolean; readonly repeat: boolean; readonly composing: boolean },
    prevent: () => void,
    stop: () => void,
  ): void => {
    if (entry === undefined || answering || isBehindModal(dock.current)) return
    if (key !== 'Enter' && key !== 'Escape') return
    if (meta.ctrl || meta.meta || meta.alt || meta.shift || meta.repeat || meta.composing) return
    if (isEditableTarget(target)) return
    if (key === 'Enter' && isInteractiveButtonTarget(target)) return
    const choice = pickShortcutOption(entry, key === 'Enter' ? 'allow' : 'reject')
    if (!choice.matched) return
    prevent()
    stop()
    onAnswer(entry.requestId, choice.optionId)
  }, [answering, entry, onAnswer])

  useEffect(() => {
    if (entry === undefined || typeof window === 'undefined') return undefined
    const onWindowKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return
      handleShortcut(
        event.key,
        event.target,
        {
          ctrl: event.ctrlKey,
          meta: event.metaKey,
          alt: event.altKey,
          shift: event.shiftKey,
          repeat: event.repeat,
          composing: event.isComposing || event.keyCode === 229,
        },
        () => event.preventDefault(),
        () => event.stopPropagation(),
      )
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => { window.removeEventListener('keydown', onWindowKeyDown) }
  }, [entry, handleShortcut])

  if (entry === undefined) return null

  const onCardKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented) return
    handleShortcut(
      event.key,
      event.target,
      {
        ctrl: event.ctrlKey,
        meta: event.metaKey,
        alt: event.altKey,
        shift: event.shiftKey,
        repeat: event.repeat,
        composing: Boolean(event.nativeEvent?.isComposing) || event.keyCode === 229,
      },
      () => event.preventDefault(),
      () => event.stopPropagation(),
    )
  }

  return (
    <div ref={dock} className="acp-approval-dock" role="region" aria-label={t('permission')}>
      <div
        className="acp-approval-card"
        data-acp-permission={entry.requestId}
        aria-busy={answering || undefined}
        tabIndex={-1}
        onKeyDown={onCardKeyDown}
      >
        <div className="acp-approval-strip">
          <StateDot state={answering ? 'ongoing' : 'warning'} size={6} />
          <span>{t('permission')}</span>
          {pending.length > 1 ? (
            <span className="acp-approval-queue">
              {t('approvalQueue', { current: 1, total: pending.length })}
            </span>
          ) : null}
        </div>
        <div className="acp-approval-body" tabIndex={0}>
          <PermissionDetails entry={entry} tConv={tConv} diffLabels={diffLabels} />
        </div>
        <div className="acp-approval-actions">
          <PermissionActions entry={entry} answering={answering} onAnswer={onAnswer} tConv={tConv} />
        </div>
      </div>
    </div>
  )
}

interface PlanDockProps {
  readonly conversationId: string
  readonly plan: AcpPlanSnapshot
  readonly tConv: ConversationT
}

/** Docked native collapsible plan progress panel, collapsed by default like DSH `TodoPanel`. */
export function AcpPlanDock({ conversationId, plan, tConv }: PlanDockProps) {
  const [collapsed, setCollapsed] = useState(true)

  useEffect(() => {
    setCollapsed(true)
  }, [conversationId])

  if (plan.entries.length === 0) return null

  const expanded = !collapsed
  const progressText = formatPlanProgress(plan.entries, tConv)

  return (
    <section className="acp-todo-dock" aria-label={tConv('todo.title')}>
      <div className="acp-todo-body">
        <button
          type="button"
          className="acp-todo-header"
          aria-expanded={expanded}
          onClick={() => setCollapsed(prev => !prev)}
        >
          <span className="acp-todo-lead" aria-hidden="true">
            <IconChecklistOutlineRegular size={16} />
          </span>
          <span className="acp-todo-title">{tConv('todo.title')}</span>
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
                key={`${plan.updatedAt}-${index}`}
                className="acp-todo-item"
                data-status={item.status}
                title={item.content}
              >
                <span className="acp-todo-glyph" role="img" aria-label={planStatusLabel(item.status, tConv)}>
                  <StateDot state={planItemDotState(item.status)} size={6} />
                </span>
                <span className="acp-todo-content">{item.content}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  )
}

interface QueueDockProps {
  readonly items: readonly QueuedPrompt[]
  readonly canSendNow: boolean
  readonly canSteerNow?: boolean
  readonly sending: boolean
  readonly steering?: boolean
  readonly onEdit: (itemId: string, text: string) => void
  readonly onRemove: (itemId: string) => void
  readonly onSendNow: (itemId: string) => void
  readonly onSteerNow?: (itemId: string) => void
  readonly tConv: ConversationT
}

/** Native tucked queue card directly above the composer for follow-up prompts typed while busy. */
export function AcpQueueDock({
  items,
  canSendNow,
  canSteerNow = false,
  sending,
  steering = false,
  onEdit,
  onRemove,
  onSendNow,
  onSteerNow,
  tConv,
}: QueueDockProps) {
  const [collapsed, setCollapsed] = useState(false)
  const [editingId, setEditingId] = useState<string | undefined>(undefined)
  const [draft, setDraft] = useState('')
  const editDoneRef = useRef(false)

  useEffect(() => {
    if (editingId !== undefined && !items.some(item => item.id === editingId)) {
      editDoneRef.current = true
      setEditingId(undefined)
      setDraft('')
    }
  }, [editingId, items])

  if (items.length === 0) return null

  const expanded = !collapsed
  const beginEdit = (item: QueuedPrompt): void => {
    editDoneRef.current = false
    setEditingId(item.id)
    setDraft(item.text)
  }
  const commitEdit = (): void => {
    if (editDoneRef.current || editingId === undefined) return
    editDoneRef.current = true
    const targetId = editingId
    setEditingId(undefined)
    onEdit(targetId, draft)
  }
  const cancelEdit = (): void => {
    editDoneRef.current = true
    setEditingId(undefined)
    setDraft('')
  }

  return (
    <section className="acp-queue-dock" aria-label={tConv('queue.count', { n: items.length })}>
      <div className="acp-queue-panel">
        <button
          type="button"
          className="acp-queue-header"
          aria-expanded={expanded}
          onClick={() => setCollapsed(prev => !prev)}
        >
          <span className="acp-queue-lead" aria-hidden="true">
            <IconQueueOutlineRegular size={16} />
          </span>
          <span className="acp-queue-count">{tConv('queue.count', { n: items.length })}</span>
          <span className="acp-queue-chevron" aria-hidden="true">
            {expanded
              ? <IconChevronDownOutlineRegular size={14} />
              : <IconChevronUpOutlineRegular size={14} />}
          </span>
        </button>
        {expanded ? (
          <ul className="acp-queue-list">
            {items.map(item => (
              <li key={item.id} className="acp-queue-row" data-acp-queued={item.id}>
                {editingId === item.id ? (
                  <div className="acp-queue-editor" onBlur={commitEdit}>
                    <InlineEditor
                      value={draft}
                      label={tConv('queue.edit')}
                      onChange={setDraft}
                      onSave={commitEdit}
                      onCancel={cancelEdit}
                    />
                  </div>
                ) : (
                  <>
                    <span className="acp-queue-preview" title={item.text}>{item.text}</span>
                    <span className="acp-queue-actions">
                      {canSendNow ? (
                        <Tooltip label={tConv('input.send')} side="top" portal>
                          <button
                            type="button"
                            className="acp-queue-action"
                            disabled={sending || steering}
                            aria-label={tConv('input.send')}
                            onClick={() => onSendNow(item.id)}
                          >
                            <IconSendOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                      ) : canSteerNow && onSteerNow !== undefined ? (
                        <Tooltip label={tConv('queue.steer')} side="top" portal>
                          <button
                            type="button"
                            className="acp-queue-action"
                            data-acp-queue-steer={item.id}
                            disabled={sending || steering}
                            aria-label={tConv('queue.steer')}
                            onClick={() => onSteerNow(item.id)}
                          >
                            <IconSendOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                      ) : null}
                      <Tooltip label={tConv('queue.edit')} side="top" portal>
                        <button
                          type="button"
                          className="acp-queue-action"
                          aria-label={tConv('queue.edit')}
                          onClick={() => beginEdit(item)}
                        >
                          <IconEditOutlineRegular size={14} />
                        </button>
                      </Tooltip>
                      <Tooltip label={tConv('queue.remove')} side="top" portal>
                        <button
                          type="button"
                          className="acp-queue-action"
                          aria-label={tConv('queue.remove')}
                          onClick={() => onRemove(item.id)}
                        >
                          <IconTrashOutlineRegular size={14} />
                        </button>
                      </Tooltip>
                    </span>
                  </>
                )}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  )
}
