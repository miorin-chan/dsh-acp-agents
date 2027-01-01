/**
 * Native docked panels anchored above the composer card inside `conversation.input.dock`
 * and fallback approval card inside temporary `conversation.composer` takeovers.
 *
 * - `AcpApprovalDock`: amber-accented warning strip with live `StateDot`,
 *   bounded body with `CommandText` / `DiffBlock` / `CodeBlock`, queue counter,
 *   `aria-busy`, and `Enter` / `Esc` shortcuts.
 * - `AcpQueueDock`: tucked glassmorphic queue card above the composer holding
 *   follow-up prompts typed while an ACP turn is running.
 *
 * @module @miorin/dsh-acp-agents/client/session-docks
 */

import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  Button,
  CodeBlock,
  CommandText,
  DiffBlock,
  FileTypeIcon,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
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
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots'
import { isComposingEvent } from '@miorin/dsh-client-micro-ui/keyboard'
import type { AcpPendingPermission, AcpQueuedPrompt } from '../lib/session-protocol.js'
import type { ConversationT, SessionT } from './locale.js'
import type { AcpOptimisticPrompt } from './session-store.js'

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
          composing: isComposingEvent(event),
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
        composing: isComposingEvent(event),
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

const QUEUE_TEXT_FACTS = {
  collapseWhitespace: true,
  trimWhitespace: true,
} as const

function QueueAttachmentChips({
  names,
  tConv,
}: {
  readonly names: readonly string[]
  readonly tConv: ConversationT
}) {
  if (names.length === 0) return null
  return (
    <span className="acp-queue-attachments">
      {names.map((name, index) => (
        <span
          key={`${name}:${index}`}
          className="acp-queue-file"
          aria-label={tConv('queue.file', { name })}
          title={name}
        >
          <span className="acp-queue-file-icon" aria-hidden="true">
            <FileTypeIcon path={name} size={16} />
          </span>
          <span className="acp-queue-file-name">{name}</span>
        </span>
      ))}
    </span>
  )
}

function renderQueueText(text: string, renderFactorySlot: RenderFactorySlot | undefined) {
  if (typeof renderFactorySlot !== 'function') return text
  return renderFactorySlot('conversation.user.text', {
    text,
    facts: QUEUE_TEXT_FACTS,
    interactive: false,
    ellipsis: true,
  })
}

interface QueueDockProps {
  readonly items: readonly AcpQueuedPrompt[]
  readonly optimisticItems?: readonly AcpOptimisticPrompt[]
  readonly count: number
  readonly locked: boolean
  readonly readOnly?: boolean
  readonly recoverEdit: (text: string) => boolean
  readonly canSendNow: boolean
  readonly canSteerNow?: boolean
  readonly steerUnavailableReason?: string
  readonly sending: boolean
  readonly steering?: boolean
  readonly onEdit: (item: AcpQueuedPrompt, text: string) => Promise<boolean>
  readonly onRemove: (item: AcpQueuedPrompt) => void
  readonly onSendNow: (item: AcpQueuedPrompt) => void
  readonly onSteerNow?: (item: AcpQueuedPrompt) => void
  readonly renderFactorySlot?: RenderFactorySlot
  readonly t: SessionT
  readonly tConv: ConversationT
}

/** Native tucked queue card directly above the composer for follow-up prompts typed while busy. */
export function AcpQueueDock({
  items,
  optimisticItems = [],
  count,
  locked: dockLocked,
  readOnly = false,
  recoverEdit,
  canSendNow,
  canSteerNow = false,
  steerUnavailableReason,
  sending,
  steering = false,
  onEdit,
  onRemove,
  onSendNow,
  onSteerNow,
  renderFactorySlot,
  t,
  tConv,
}: QueueDockProps) {
  const [collapsed, setCollapsed] = useState(true)
  const [editing, setEditing] = useState<AcpQueuedPrompt>()
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const editDoneRef = useRef(false)
  const listId = useId()
  const awaitingDetail = count > 0 && !items.length
  const lastItemsRef = useRef<readonly AcpQueuedPrompt[]>([])
  if (items.length > 0) lastItemsRef.current = items
  else if (count === 0) lastItemsRef.current = []
  const current = editing && items.find(item => item.id === editing.id)
  const stale = editing !== undefined && current?.version !== editing.version
  const [recoveryFailed, setRecoveryFailed] = useState(false)
  const visibleItems = items.length > 0 ? items : lastItemsRef.current.length > 0 ? lastItemsRef.current : (editing ? [editing] : [])
  const totalCount = Math.max(count, visibleItems.length + optimisticItems.length)

  useEffect(() => {
    if (totalCount === 0 && !collapsed) setCollapsed(true)
  }, [collapsed, totalCount])

  // State and focused detail travel in different SSE events. Wait for both before
  // concluding that a row changed while the user was typing in its inline editor.
  useEffect(() => {
    if (!editing || !stale || awaitingDetail || saving || editDoneRef.current) return
    editDoneRef.current = true
    const text = draft.trim()
    if (text && text !== editing.text && text !== current?.text && !recoverEdit(draft)) {
      setRecoveryFailed(true)
      return
    }
    setEditing(undefined)
    setDraft('')
  }, [editing, stale, awaitingDetail, saving, draft, current, recoverEdit])

  if (totalCount === 0 && !editing && !recoveryFailed) return null

  const keepOpen = !!editing || recoveryFailed || visibleItems.some(item => item.state === 'review' || item.state === 'blocked')
  const expanded = !collapsed || keepOpen
  const showHeader = totalCount > 1 || (awaitingDetail && visibleItems.length === 0 && optimisticItems.length === 0)
  const listVisible = (totalCount === 1 && !showHeader) || expanded
  const canSave = editing && !dockLocked && !awaitingDetail && !stale && !saving && !!(draft.trim() || editing.attachmentNames.length)
  const beginEdit = (item: AcpQueuedPrompt): void => {
    editDoneRef.current = false
    setEditing(item)
    setDraft(item.text)
  }
  const commitEdit = (): void => {
    if (editDoneRef.current || !editing || !canSave) return
    editDoneRef.current = true
    setSaving(true)
    void onEdit(editing, draft).then(ok => {
      setSaving(false)
      if (ok) setEditing(current => current === editing ? undefined : current)
      else editDoneRef.current = false
    })
  }
  const cancelEdit = (): void => {
    if (saving) return
    editDoneRef.current = true
    setRecoveryFailed(false)
    setEditing(undefined)
    setDraft('')
  }

  return (
    <section className="acp-queue-dock" aria-label={tConv('queue.count', { n: totalCount })}>
      <div className="acp-queue-panel">
        {showHeader ? (
          <button
            type="button"
            className="acp-queue-header"
            aria-controls={listId}
            aria-expanded={expanded}
            disabled={keepOpen}
            onClick={() => setCollapsed(prev => !prev)}
          >
            <span className="acp-queue-lead" aria-hidden="true">
              <IconQueueOutlineRegular size={16} />
            </span>
            <span className="acp-queue-count">{tConv('queue.count', { n: totalCount })}</span>
            {!listVisible && (optimisticItems.length > 0 || visibleItems.some(item => item.state === 'sending')) ? (
              <span className="acp-queue-header-status" role="status">{tConv('queue.sending')}</span>
            ) : null}
            {!keepOpen ? (
              <span className="acp-queue-chevron" aria-hidden="true">
                {expanded
                  ? <IconChevronDownOutlineRegular size={14} />
                  : <IconChevronUpOutlineRegular size={14} />}
              </span>
            ) : null}
          </button>
        ) : null}
        <ul id={listId} className="acp-queue-list" hidden={!listVisible}>
          {listVisible && recoveryFailed ? (
            <li className="acp-queue-row">
              <span className="acp-queue-content">
                <span role="alert">{tConv('queue.editFailed')}</span>
                <textarea className="acp-queue-recovery" readOnly value={draft} aria-label={tConv('queue.edit')} />
              </span>
              <button type="button" className="acp-queue-action" aria-label={tConv('queue.cancelEdit')} onClick={cancelEdit}>
                <IconCloseOutlineRegular size={14} />
              </button>
            </li>
          ) : null}
          {listVisible && visibleItems.map(item => {
            const locked = dockLocked || awaitingDetail || item.state === 'sending' || editing !== undefined || saving
            const steer = !canSendNow && canSteerNow && item.state === 'pending' && onSteerNow !== undefined
            const status = item.state === 'review' ? t('queueReview')
              : item.state === 'blocked' ? t('queueStorageHint') : item.state === 'sending' ? tConv('input.sending') : undefined
            return (
              <li key={item.id} className="acp-queue-row" data-acp-queued={item.id} data-state={item.state}>
                {!showHeader && totalCount === 1 ? (
                  <span className="acp-queue-lead" aria-hidden="true">
                    <IconQueueOutlineRegular size={16} />
                  </span>
                ) : null}
                {!recoveryFailed && editing?.id === item.id ? (
                  <>
                    <div className="acp-queue-editor" inert={saving}>
                      <InlineEditor
                        value={draft}
                        label={tConv('queue.edit')}
                        onChange={setDraft}
                        onSave={commitEdit}
                        onCancel={cancelEdit}
                      />
                    </div>
                    <span className="acp-queue-actions">
                      <Tooltip label={tConv('queue.save')} side="bottom" delayMs={500} portal>
                        <button
                          type="button" className="acp-queue-action" data-acp-save-edit="" aria-label={tConv('queue.save')}
                          disabled={!canSave} onClick={commitEdit}
                        >
                          <IconCheckOutlineRegular size={14} />
                        </button>
                      </Tooltip>
                      <Tooltip label={tConv('queue.cancelEdit')} side="bottom" delayMs={500} portal>
                        <button
                          type="button" className="acp-queue-action" aria-label={tConv('queue.cancelEdit')}
                          disabled={saving} onClick={cancelEdit}
                        >
                          <IconCloseOutlineRegular size={14} />
                        </button>
                      </Tooltip>
                    </span>
                  </>
                ) : (
                  <>
                    <QueueAttachmentChips names={item.attachmentNames} tConv={tConv} />
                    <span className="acp-queue-content">
                      {item.text !== '' ? (
                        <span className="acp-queue-preview" title={item.text}>
                          {renderQueueText(item.text, renderFactorySlot)}
                        </span>
                      ) : null}
                      {status ? <span className="acp-queue-status" role="status">{status}</span> : null}
                    </span>
                    <span className="acp-queue-actions">
                      <Tooltip label={tConv('queue.edit')} side="bottom" delayMs={500} disabled={locked} portal>
                        <button
                          type="button" className="acp-queue-action" aria-label={tConv('queue.edit')}
                          disabled={locked} onClick={() => beginEdit(item)}
                        >
                          <IconEditOutlineRegular size={14} />
                        </button>
                      </Tooltip>
                      <Tooltip label={tConv('queue.remove')} side="bottom" delayMs={500} disabled={locked} portal>
                        <button
                          type="button" className="acp-queue-action" aria-label={tConv('queue.remove')}
                          disabled={locked} onClick={() => onRemove(item)}
                        >
                          <IconTrashOutlineRegular size={14} />
                        </button>
                      </Tooltip>
                      {!readOnly ? (
                        canSendNow ? (
                          <Tooltip
                            label={item.state === 'review' ? t('queueRetry') : tConv('input.send')}
                            side="bottom"
                            delayMs={500}
                            disabled={locked || sending || steering}
                            portal
                          >
                            <button
                              type="button"
                              className="acp-queue-action"
                              aria-label={item.state === 'review' ? t('queueRetry') : tConv('input.send')}
                              disabled={locked || sending || steering}
                              onClick={() => onSendNow(item)}
                            >
                              <IconSendOutlineRegular size={14} />
                            </button>
                          </Tooltip>
                        ) : steer ? (
                          <Tooltip
                            label={tConv('queue.steer')}
                            side="bottom"
                            delayMs={500}
                            disabled={locked || sending || steering}
                            portal
                          >
                            <button
                              type="button"
                              className="acp-queue-action"
                              aria-label={tConv('queue.steer')}
                              data-acp-queue-steer={item.id}
                              disabled={locked || sending || steering}
                              onClick={() => onSteerNow(item)}
                            >
                              <IconSendOutlineRegular size={14} />
                            </button>
                          </Tooltip>
                        ) : (
                          <button
                            type="button"
                            className="acp-queue-action"
                            aria-label={tConv('queue.steer')}
                            title={steerUnavailableReason ?? tConv('queue.steer.unavailable')}
                            disabled
                          >
                            <IconSendOutlineRegular size={14} />
                          </button>
                        )
                      ) : null}
                    </span>
                  </>
                )}
              </li>
            )
          })}
          {listVisible && optimisticItems.map(opt => (
            <li key={opt.requestId} className="acp-queue-row acp-queue-row-pending" data-submission-echo="">
              {!showHeader && totalCount === 1 ? (
                <span className="acp-queue-lead" aria-hidden="true">
                  <IconQueueOutlineRegular size={16} />
                </span>
              ) : null}
              <QueueAttachmentChips names={opt.attachmentNames} tConv={tConv} />
              <span className="acp-queue-content">
                {opt.text !== '' ? (
                  <span className="acp-queue-preview" title={opt.text}>
                    {renderQueueText(opt.text, renderFactorySlot)}
                  </span>
                ) : null}
              </span>
              <span className="acp-queue-header-status" role="status">{tConv('queue.sending')}</span>
              <span className="acp-queue-actions">
                <button
                  type="button"
                  className="acp-queue-action"
                  aria-label={tConv('queue.edit')}
                  title={tConv('queue.sending')}
                  disabled
                >
                  <IconEditOutlineRegular size={14} />
                </button>
                <button
                  type="button"
                  className="acp-queue-action"
                  aria-label={tConv('queue.remove')}
                  title={tConv('queue.sending')}
                  disabled
                >
                  <IconTrashOutlineRegular size={14} />
                </button>
                {!readOnly ? (
                  <button
                    type="button"
                    className="acp-queue-action"
                    aria-label={tConv('queue.steer')}
                    title={tConv('queue.sending')}
                    disabled
                  >
                    <IconSendOutlineRegular size={14} />
                  </button>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}
