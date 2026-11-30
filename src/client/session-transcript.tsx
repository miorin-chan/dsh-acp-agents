/**
 * Main-stage transcript renderer for an interactive ACP conversation.
 *
 * Uses native DSH primitives (`UserMessageBubble`, `MarkdownText`,
 * `DisclosureRow`, `DiffBlock`, `TerminalBlock`, `JsonTree`, `PathLabel`,
 * `StateDot`, `Button`) inside the centered chat column width.
 *
 * @module @miorin/dsh-acp-agents/client/session-transcript
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  DiffBlock,
  DisclosureRow,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconCodeOutlineRegular,
  IconInfoOutlineRegular,
  IconPlanOutlineRegular,
  IconThinkOutlineRegular,
  IconWarningOutlineRegular,
  JsonTree,
  MarkdownText,
  PathLabel,
  StateDot,
  TerminalBlock,
  UserMessageBubble,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  DiffBlockLabels,
  JsonTreeLabels,
  MarkdownLabels,
  TerminalBlockLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  AcpConversationView,
  AcpEntry,
  AcpErrorEntry,
  AcpNoticeCode,
  AcpNoticeEntry,
  AcpPermissionEntry,
  AcpToolEntry,
  AcpToolStatus,
} from '../lib/session-protocol.js'
import type { SESSION_NS, SessionLocaleKey } from './locale.js'

export type SessionT = TranslateNS<typeof SESSION_NS>

interface TranscriptProps {
  readonly conversation: AcpConversationView
  readonly t: SessionT
  readonly answeringPermissions: readonly string[]
  readonly onPermission: (requestId: string, optionId: string | undefined) => void
}

function statusState(status: string): 'done' | 'warning' | 'ongoing' | 'error' | 'idle' {
  switch (status) {
    case 'completed': return 'done'
    case 'failed': return 'error'
    case 'in_progress': return 'ongoing'
    default: return 'idle'
  }
}

function toolStatusKey(status: AcpToolStatus): SessionLocaleKey {
  switch (status) {
    case 'pending': return 'toolPending'
    case 'in_progress': return 'toolRunning'
    case 'completed': return 'toolCompleted'
    case 'failed': return 'toolFailed'
  }
}

export function permissionReceipt(entry: AcpPermissionEntry): SessionLocaleKey {
  if (entry.status === 'cancelled') return 'permissionCancelled'
  const kind = entry.options.find(option => option.optionId === entry.selectedOptionId)?.kind
  if (kind === 'allow_once' || kind === 'allow_always') return 'permissionAllowed'
  if (kind === 'reject_once' || kind === 'reject_always') return 'permissionDenied'
  return 'permissionSelected'
}

export function localizedNotice(entry: AcpNoticeEntry, t: SessionT): string {
  const map: Record<AcpNoticeCode, SessionLocaleKey> = {
    restarted_resumed: 'noticeRestartedResumed',
    restarted_new: 'noticeRestartedNew',
    cancelling: 'noticeCancelling',
    closed: 'noticeClosed',
    interrupted: 'noticeInterrupted',
  }
  if (entry.code !== undefined && entry.code in map) {
    return t(map[entry.code])
  }
  return entry.message
}

export function localizedError(entry: AcpErrorEntry, t: SessionT): string {
  if (entry.code === 'interrupted') return t('noticeInterrupted')
  return entry.message
}

function hasToolDetails(entry: AcpToolEntry): boolean {
  return Boolean(
    (entry.diffs !== undefined && entry.diffs.length > 0)
    || entry.command !== undefined
    || entry.output !== undefined
    || (entry.locations !== undefined && entry.locations.length > 0)
    || entry.rawInput !== undefined
    || (entry.detail !== undefined && entry.detail !== ''),
  )
}

/** Render one conversation transcript with sticky tail scrolling. */
export function AcpTranscript({ conversation, t, answeringPermissions, onPermission }: TranscriptProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const [atBottom, setAtBottom] = useState(true)
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())

  const markdownLabels = useMemo<MarkdownLabels>(() => ({
    code: { copyLabel: t('copy'), copiedLabel: t('copied') },
    footnotes: t('footnotes'),
  }), [t])

  const diffLabels = useMemo<DiffBlockLabels>(() => ({
    codeLabel: t('codeLabel'),
    wrapLabel: t('wrapLabel'),
    unwrapLabel: t('unwrapLabel'),
    copy: t('copy'),
    copied: t('copied'),
    collapseAria: t('collapseAria'),
    expandAria: (hidden) => t('expandAria', { hidden }),
    collapse: t('collapse'),
    expand: (hidden) => t('expand', { hidden }),
  }), [t])

  const terminalLabels = useMemo<TerminalBlockLabels>(() => ({
    commandLine: (line) => t('commandLine', { line }),
    signal: (signal) => t('signal', { signal }),
    exitCode: (exitCode) => t('exitCode', { exitCode }),
    noExitCode: t('noExitCode'),
    running: t('toolRunning'),
    failed: t('toolFailed'),
    done: t('toolCompleted'),
    copy: t('copy'),
    copied: t('copied'),
    noOutput: t('noOutput'),
    collapseAria: t('collapseAria'),
    collapse: t('collapse'),
    expandAria: (hidden) => t('expandAria', { hidden }),
    expand: (hidden) => t('expand', { hidden }),
  }), [t])

  const jsonLabels = useMemo<JsonTreeLabels>(() => ({
    copyValue: t('copyValue'),
    copyJson: t('copyJson'),
    copyPath: t('copyPath'),
    copyPrettyJson: t('copyPrettyJson'),
    copyCompactJson: t('copyCompactJson'),
    copied: t('copied'),
    copyFailed: t('copyFailed'),
    collapseNode: t('collapseNode'),
    expandNode: t('expandNode'),
    copyButtonTitle: (action) => t('copyButtonTitle', { action }),
  }), [t])

  useEffect(() => {
    setOpen(new Set())
    stickRef.current = true
    setAtBottom(true)
    const element = scrollRef.current
    if (element !== null) element.scrollTop = element.scrollHeight
  }, [conversation.id])

  useEffect(() => {
    const element = scrollRef.current
    if (element === null || !stickRef.current) return
    element.scrollTop = element.scrollHeight
  }, [conversation.revision])

  const toggle = (id: string): void => {
    setOpen(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const scrollToBottom = (): void => {
    const element = scrollRef.current
    if (element === null) return
    stickRef.current = true
    setAtBottom(true)
    element.scrollTop = element.scrollHeight
  }

  return (
    <div className="acp-transcript-wrap">
      <div
        className="acp-scroll"
        ref={scrollRef}
        onScroll={() => {
          const element = scrollRef.current
          if (element === null) return
          const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 80
          stickRef.current = nearBottom
          setAtBottom(nearBottom)
        }}
      >
        <div className="acp-column">
          {conversation.entries.length === 0 ? (
            <div className="acp-loading-row">
              <IconInfoOutlineRegular size={16} />
              <span>{t('emptyTranscript')}</span>
            </div>
          ) : conversation.entries.map(entry => renderEntry({
            entry,
            cwd: conversation.cwd,
            open,
            toggle,
            t,
            markdownLabels,
            diffLabels,
            terminalLabels,
            jsonLabels,
            answeringPermissions,
            onPermission,
          }))}
        </div>
      </div>
      {!atBottom ? (
        <button
          type="button"
          className="acp-to-bottom"
          aria-label={t('scrollToBottom')}
          title={t('scrollToBottom')}
          onClick={scrollToBottom}
        >
          <IconChevronDownOutlineRegular size={16} />
        </button>
      ) : null}
    </div>
  )
}

interface RenderEntryArgs {
  readonly entry: AcpEntry
  readonly cwd: string
  readonly open: ReadonlySet<string>
  readonly toggle: (id: string) => void
  readonly t: SessionT
  readonly markdownLabels: MarkdownLabels
  readonly diffLabels: DiffBlockLabels
  readonly terminalLabels: TerminalBlockLabels
  readonly jsonLabels: JsonTreeLabels
  readonly answeringPermissions: readonly string[]
  readonly onPermission: (requestId: string, optionId: string | undefined) => void
}

function renderEntry({
  entry,
  cwd,
  open,
  toggle,
  t,
  markdownLabels,
  diffLabels,
  terminalLabels,
  jsonLabels,
  answeringPermissions,
  onPermission,
}: RenderEntryArgs) {
  switch (entry.kind) {
    case 'user':
      return (
        <UserMessageBubble key={entry.id} className="acp-user" data-acp-entry={entry.id}>
          {entry.text}
        </UserMessageBubble>
      )
    case 'assistant':
      return (
        <div className="acp-assistant acp-entry" key={entry.id} data-acp-entry={entry.id}>
          <MarkdownText text={entry.text} streaming={entry.streaming} labels={markdownLabels} variant="body" />
        </div>
      )
    case 'thought':
      return (
        <div className="acp-entry" key={entry.id} data-acp-entry={entry.id}>
          <DisclosureRow
            icon={<IconThinkOutlineRegular size={14} />}
            title={t('thought')}
            open={open.has(entry.id)}
            expandable
            onToggle={() => toggle(entry.id)}
            running={entry.streaming}
            previewChevron
          >
            <div className="acp-disclosure-body">
              <MarkdownText text={entry.text} streaming={entry.streaming} labels={markdownLabels} variant="compact" />
            </div>
          </DisclosureRow>
        </div>
      )
    case 'tool': {
      const expandable = hasToolDetails(entry)
      const isTerminal = entry.command !== undefined || entry.toolKind === 'execute'
      const hasDiffs = entry.diffs !== undefined && entry.diffs.length > 0
      const hasRawInput = entry.rawInput !== undefined && typeof entry.rawInput === 'object' && entry.rawInput !== null
      return (
        <div className="acp-entry" key={entry.id} data-acp-entry={entry.id}>
          <DisclosureRow
            icon={<IconCodeOutlineRegular size={14} />}
            title={entry.title}
            open={expandable && open.has(entry.id)}
            expandable={expandable}
            onToggle={() => toggle(entry.id)}
            running={entry.status === 'in_progress' || entry.status === 'pending'}
            collapsedContent={(
              <span className="acp-tool-status" data-status={entry.status}>
                {t(toolStatusKey(entry.status))}
              </span>
            )}
          >
            <div className="acp-disclosure-body">
              {hasDiffs ? (
                <DiffBlock
                  diffs={entry.diffs!.map(d => ({ path: d.path, oldText: d.oldText, newText: d.newText }))}
                  labels={diffLabels}
                />
              ) : null}
              {isTerminal ? (
                <TerminalBlock
                  command={entry.command ?? entry.title}
                  cwd={cwd}
                  output={entry.output}
                  exitCode={entry.exitCode}
                  running={entry.status === 'in_progress' || entry.status === 'pending'}
                  runStateDot={false}
                  labels={terminalLabels}
                />
              ) : null}
              {entry.locations !== undefined && entry.locations.length > 0 ? (
                <div className="acp-tool-locations">
                  {entry.locations.map((loc, index) => (
                    <span className="acp-tool-location" key={`${entry.id}-loc-${index}`}>
                      <PathLabel path={loc.line !== undefined ? `${loc.path}:${String(loc.line)}` : loc.path} />
                    </span>
                  ))}
                </div>
              ) : null}
              {hasRawInput && !isTerminal && !hasDiffs ? (
                <JsonTree
                  data={entry.rawInput as object}
                  label={entry.title}
                  copyable
                  expandTopLevel
                  labels={jsonLabels}
                />
              ) : null}
              {entry.detail !== undefined && entry.detail !== '' ? <pre>{entry.detail}</pre> : null}
            </div>
          </DisclosureRow>
        </div>
      )
    }
    case 'plan':
      return (
        <div className="acp-entry" key={entry.id} data-acp-entry={entry.id}>
          <DisclosureRow
            icon={<IconPlanOutlineRegular size={14} />}
            title={t('plan')}
            open={open.has(entry.id)}
            expandable
            onToggle={() => toggle(entry.id)}
            previewChevron
          >
            <div className="acp-disclosure-body">
              <ul className="acp-plan-list">
                {entry.entries.map((item, index) => (
                  <li key={`${entry.id}-${index}`} data-status={item.status}>
                    <span className="acp-plan-status">
                      {item.status === 'completed'
                        ? <IconCheckOutlineRegular size={12} />
                        : <StateDot state={statusState(item.status)} size={6} />}
                    </span>
                    <span>{item.content}</span>
                  </li>
                ))}
              </ul>
            </div>
          </DisclosureRow>
        </div>
      )
    case 'permission': {
      const answering = answeringPermissions.includes(entry.requestId)
      return (
        <div className="acp-permission" key={entry.id} data-acp-entry={entry.id}>
          <div className="acp-permission-head">
            <IconWarningOutlineRegular size={15} />
            <span>{t('permission')}</span>
          </div>
          <div className="acp-permission-title">{entry.title}</div>
          {entry.diffs !== undefined && entry.diffs.length > 0 ? (
            <DiffBlock
              diffs={entry.diffs.map(d => ({ path: d.path, oldText: d.oldText, newText: d.newText }))}
              labels={diffLabels}
            />
          ) : null}
          {entry.command !== undefined ? (
            <TerminalBlock
              command={entry.command}
              cwd={cwd}
              runStateDot={false}
              labels={terminalLabels}
            />
          ) : null}
          {entry.detail !== undefined && entry.detail !== '' ? (
            <div className="acp-disclosure-body"><pre>{entry.detail}</pre></div>
          ) : null}
          {entry.status === 'pending' ? (
            <div className="acp-permission-actions">
              {entry.options.length === 0 ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={answering}
                  onClick={() => onPermission(entry.requestId, undefined)}
                >
                  {t('cancel')}
                </Button>
              ) : entry.options.map(option => (
                <Button
                  key={option.optionId}
                  size="sm"
                  variant={option.kind.startsWith('allow') ? 'primary' : 'outline'}
                  disabled={answering}
                  onClick={() => onPermission(entry.requestId, option.optionId)}
                >
                  {option.name}
                </Button>
              ))}
            </div>
          ) : (
            <div className="acp-permission-status">
              {t(permissionReceipt(entry))}
            </div>
          )}
        </div>
      )
    }
    case 'notice':
      return (
        <div className="acp-note acp-entry" key={entry.id} data-acp-entry={entry.id}>
          {localizedNotice(entry, t)}
        </div>
      )
    case 'error':
      return (
        <div className="acp-entry-error acp-entry" key={entry.id} data-acp-entry={entry.id}>
          {localizedError(entry, t)}
        </div>
      )
  }
}
