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

import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  Button,
  CodeBlock,
  CommandText,
  DiffBlock,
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
import { isComposingEvent } from '@miorin/dsh-client-micro-ui/keyboard'
import type { AcpPendingPermission, AcpQueuedPrompt } from '../lib/session-protocol.js'
import type { ConversationT, SessionT } from './locale.js'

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

interface QueueDockProps {
  readonly items: readonly AcpQueuedPrompt[]
  readonly count: number
  readonly locked: boolean
  readonly recoverEdit: (text: string) => boolean
  readonly canSendNow: boolean
  readonly canSteerNow?: boolean
  readonly sending: boolean
  readonly steering?: boolean
  readonly onEdit: (item: AcpQueuedPrompt, text: string) => Promise<boolean>
  readonly onRemove: (item: AcpQueuedPrompt) => void
  readonly onSendNow: (item: AcpQueuedPrompt) => void
  readonly onSteerNow?: (item: AcpQueuedPrompt) => void
  readonly t: SessionT
  readonly tConv: ConversationT
}

/** Native tucked queue card directly above the composer for follow-up prompts typed while busy. */
export function AcpQueueDock({
  items,
  count,
  locked: dockLocked,
  recoverEdit,
  canSendNow,
  canSteerNow = false,
  sending,
  steering = false,
  onEdit,
  onRemove,
  onSendNow,
  onSteerNow,
  t,
  tConv,
}: QueueDockProps) {
  const [collapsed, setCollapsed] = useState(false)
  const [editing, setEditing] = useState<AcpQueuedPrompt>()
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const editDoneRef = useRef(false)
  const awaitingDetail = count > 0 && !items.length
  const lastItemsRef = useRef<readonly AcpQueuedPrompt[]>([])
  if (items.length > 0) lastItemsRef.current = items
  else if (count === 0) lastItemsRef.current = []
  const current = editing && items.find(item => item.id === editing.id)
  const stale = editing !== undefined && current?.version !== editing.version
  const [recoveryFailed, setRecoveryFailed] = useState(false)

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

  if (items.length === 0 && !awaitingDetail && !editing) return null

  const visibleItems = items.length > 0 ? items : lastItemsRef.current.length > 0 ? lastItemsRef.current : (editing ? [editing] : [])
  const keepOpen = !!editing || items.some(item => item.state === 'review' || item.state === 'blocked')
  const expanded = !collapsed || keepOpen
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
    <section className="acp-queue-dock" aria-label={tConv('queue.count', { n: count })}>
      <div className="acp-queue-panel">
        <button
          type="button"
          className="acp-queue-header"
          aria-expanded={expanded}
          disabled={keepOpen}
          onClick={() => setCollapsed(prev => !prev)}
        >
          <span className="acp-queue-lead" aria-hidden="true">
            <IconQueueOutlineRegular size={16} />
          </span>
          <span className="acp-queue-count">{tConv('queue.count', { n: count })}</span>
          {!keepOpen ? (
            <span className="acp-queue-chevron" aria-hidden="true">
              {expanded
                ? <IconChevronDownOutlineRegular size={14} />
                : <IconChevronUpOutlineRegular size={14} />}
            </span>
          ) : null}
        </button>
        {expanded ? (
          <ul className="acp-queue-list">
            {recoveryFailed ? (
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
            {visibleItems.map(item => {
              const preview = [item.text, ...item.attachmentNames].filter(Boolean).join(' · ')
              const locked = dockLocked || awaitingDetail || item.state === 'sending' || editing !== undefined || saving
              const steer = !canSendNow && canSteerNow && item.state === 'pending' && onSteerNow !== undefined
              const sendLabel = steer ? tConv('queue.steer') : item.state === 'review' ? t('queueRetry') : tConv('input.send')
              const status = item.state === 'review' ? t('queueReview')
                : item.state === 'blocked' ? t('queueStorageHint') : item.state === 'sending' ? tConv('input.sending') : undefined
              return (
                <li key={item.id} className="acp-queue-row" data-acp-queued={item.id} data-state={item.state}>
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
                        <Tooltip label={tConv('queue.cancelEdit')} side="top" portal>
                          <button
                            type="button" className="acp-queue-action" aria-label={tConv('queue.cancelEdit')}
                            disabled={saving} onClick={cancelEdit}
                          >
                            <IconCloseOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip label={tConv('queue.save')} side="top" portal>
                          <button
                            type="button" className="acp-queue-action" data-acp-save-edit="" aria-label={tConv('queue.save')}
                            disabled={!canSave} onClick={commitEdit}
                          >
                            <IconCheckOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="acp-queue-content">
                        <span className="acp-queue-preview" title={preview}>{preview}</span>
                        {status ? <span className="acp-queue-status" role="status">{status}</span> : null}
                      </span>
                      <span className="acp-queue-actions">
                        {canSendNow || steer ? (
                          <Tooltip label={sendLabel} side="top" portal>
                            <button
                              type="button" className="acp-queue-action" aria-label={sendLabel}
                              data-acp-queue-steer={steer ? item.id : undefined}
                              disabled={locked || sending || steering}
                              onClick={() => steer ? onSteerNow(item) : onSendNow(item)}
                            >
                              <IconSendOutlineRegular size={14} />
                            </button>
                          </Tooltip>
                        ) : null}
                        <Tooltip label={tConv('queue.edit')} side="top" portal>
                          <button
                            type="button" className="acp-queue-action" aria-label={tConv('queue.edit')}
                            disabled={locked} onClick={() => beginEdit(item)}
                          >
                            <IconEditOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip label={tConv('queue.remove')} side="top" portal>
                          <button
                            type="button" className="acp-queue-action" aria-label={tConv('queue.remove')}
                            disabled={locked} onClick={() => onRemove(item)}
                          >
                            <IconTrashOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                      </span>
                    </>
                  )}
                </li>
              )
            })}
          </ul>
        ) : null}
      </div>
    </section>
  )
}
