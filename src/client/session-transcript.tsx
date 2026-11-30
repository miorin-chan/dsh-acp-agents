/**
 * Main-stage transcript renderer for an interactive ACP conversation.
 *
 * Mirrors DSH's native `ChatView`, `ReasoningRow`, and `RunningStatus` flows
 * using native primitives (`UserMessageBubble`, `MarkdownText`, `DisclosureRow`,
 * `ReadBlock`, `DiffBlock`, `TerminalBlock`, `CommandText`, `CodeBlock`,
 * `JsonTree`, `FileTypeIcon`, `PathLabel`, `TextShimmer`, `FishLogo`, `StateDot`)
 * with shared copy read directly from DSH's `'conversation'`/`'common'` locales.
 *
 * Pending permission requests render in `AcpApprovalDock`; settled permission
 * decisions stay inline as compact `DisclosureRow` receipts.
 *
 * @module @miorin/dsh-acp-agents/client/session-transcript
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CodeBlock,
  CommandText,
  DiffBlock,
  DisclosureRow,
  FileTypeIcon,
  FishLogo,
  IconCheckOutlineRegular,
  IconCodeOutlineRegular,
  IconEditOutlineRegular,
  IconGlobeOutlineRegular,
  IconInfoOutlineRegular,
  IconInspectOutlineRegular,
  IconPlanOutlineRegular,
  IconSearchOutlineRegular,
  IconShieldOutlineRegular,
  IconThinkOutlineRegular,
  JsonTree,
  languageForPath,
  MarkdownText,
  PathLabel,
  ReadBlock,
  StateDot,
  TerminalBlock,
  TextShimmer,
  UserMessageBubble,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  CodeToolbarLabels,
  DiffBlockLabels,
  JsonTreeLabels,
  MarkdownLabels,
  ReadBlockLabels,
  TerminalBlockLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  AcpConversationView,
  AcpEntry,
  AcpErrorEntry,
  AcpNoticeCode,
  AcpNoticeEntry,
  AcpPermissionEntry,
  AcpToolEntry,
} from '../lib/session-protocol.js'
import type { ConversationT, SessionLocaleKey, SessionT } from './locale.js'
import { classifyToolView, thoughtPreview } from './session-tool-view.js'

export type { SessionT }

interface TranscriptProps {
  readonly conversation: AcpConversationView
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly hasPendingPermission: boolean
}

function codeToolbarLabels(tConv: ConversationT): CodeToolbarLabels {
  return {
    codeLabel: tConv('codeBlock.title'),
    wrapLabel: tConv('codeBlock.wrap'),
    unwrapLabel: tConv('codeBlock.unwrap'),
  }
}

/** Shared `DiffBlockLabels` factory reused by `AcpTranscript` and `AcpApprovalDock`. */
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

function statusState(status: string): 'done' | 'warning' | 'ongoing' | 'error' | 'idle' {
  switch (status) {
    case 'completed': return 'done'
    case 'failed': return 'error'
    case 'in_progress': return 'ongoing'
    default: return 'idle'
  }
}

function toolStatusText(entry: AcpToolEntry, t: SessionT, tConv: ConversationT): string {
  switch (entry.status) {
    case 'pending': return t('toolPending')
    case 'in_progress': return tConv('row.running')
    case 'completed': return tConv('terminal.done')
    case 'failed': return tConv('row.failed')
  }
}

function toolIcon(toolKind: string | undefined) {
  switch (toolKind) {
    case 'read':
      return <IconInspectOutlineRegular size={14} />
    case 'edit':
    case 'write':
    case 'delete':
    case 'move':
      return <IconEditOutlineRegular size={14} />
    case 'search':
      return <IconSearchOutlineRegular size={14} />
    case 'fetch':
      return <IconGlobeOutlineRegular size={14} />
    case 'think':
      return <IconThinkOutlineRegular size={14} />
    default:
      return <IconCodeOutlineRegular size={14} />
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
    || (entry.rawInput !== undefined && typeof entry.rawInput === 'object' && entry.rawInput !== null)
    || (entry.detail !== undefined && entry.detail.trim() !== ''),
  )
}

function hasPermissionDetails(entry: AcpPermissionEntry): boolean {
  return Boolean(
    (entry.diffs !== undefined && entry.diffs.length > 0)
    || entry.command !== undefined
    || (entry.detail !== undefined && entry.detail.trim() !== ''),
  )
}

function currentRunningLabel(conversation: AcpConversationView, t: SessionT): string {
  if (conversation.status === 'starting') return t('creating')
  for (let index = conversation.entries.length - 1; index >= 0; index -= 1) {
    const entry = conversation.entries[index]
    if (entry?.kind === 'tool' && (entry.status === 'in_progress' || entry.status === 'pending')) {
      return entry.title
    }
  }
  return t('working')
}

/** Render one conversation transcript column (scroll container lives in `AcpMainPage`). */
export function AcpTranscript({ conversation, t, tConv, hasPendingPermission }: TranscriptProps) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())

  const markdownLabels = useMemo<MarkdownLabels>(() => ({
    code: {
      copyLabel: tConv('copy'),
      copiedLabel: tConv('copied'),
      toolbarLabels: codeToolbarLabels(tConv),
    },
    footnotes: tConv('markdown.footnotes'),
  }), [tConv])

  const diffLabels = useMemo<DiffBlockLabels>(() => buildDiffLabels(tConv), [tConv])

  const readLabels = useMemo<ReadBlockLabels>(() => ({
    ...codeToolbarLabels(tConv),
    window: (shown, total) => tConv('read.window', { shown, total }),
    copy: tConv('copy'),
    copied: tConv('copied'),
    collapseAria: tConv('read.collapseAria'),
    expandAria: (count) => tConv('read.expandAria', { count }),
    collapse: tConv('collapse'),
    expand: (count) => tConv('read.expandRest', { count }),
  }), [tConv])

  const terminalLabels = useMemo<TerminalBlockLabels>(() => ({
    commandLine: (n) => tConv('terminal.commandLine', { n }),
    signal: (signal) => tConv('terminal.signal', { signal }),
    exitCode: (code) => tConv('terminal.exitCode', { code }),
    noExitCode: tConv('terminal.noExitCode'),
    running: tConv('terminal.running'),
    failed: tConv('terminal.failed'),
    done: tConv('terminal.done'),
    copy: tConv('copy'),
    copied: tConv('copied'),
    noOutput: tConv('terminal.noOutput'),
    collapseAria: tConv('terminal.collapseAria'),
    collapse: tConv('collapse'),
    expandAria: (hidden) => tConv('terminal.expandAria', { n: hidden }),
    expand: (hidden) => tConv('terminal.expandRest', { n: hidden }),
  }), [tConv])

  const jsonLabels = useMemo<JsonTreeLabels>(() => ({
    copyValue: tConv('copy.value'),
    copyJson: tConv('copy.json'),
    copyPath: tConv('copy.path'),
    copyPrettyJson: tConv('copy.prettyJson'),
    copyCompactJson: tConv('copy.compactJson'),
    copied: tConv('copied'),
    copyFailed: tConv('copy.failed'),
    collapseNode: tConv('collapse'),
    expandNode: tConv('expand'),
    copyButtonTitle: (action) => tConv('copy.optionsHint', { action }),
  }), [tConv])

  useEffect(() => {
    setOpen(new Set())
  }, [conversation.id])

  const toggleRef = useRef<(id: string) => void>(undefined)
  toggleRef.current = (id: string): void => {
    setOpen(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const toggle = (id: string): void => {
    toggleRef.current?.(id)
  }

  const visibleEntries = conversation.entries.filter(
    entry => !(entry.kind === 'permission' && entry.status === 'pending'),
  )
  const running = conversation.status === 'running' || conversation.status === 'starting'
  const showRunning = running && !hasPendingPermission
  const lastVisible = visibleEntries[visibleEntries.length - 1]
  const showRunningDivider = lastVisible !== undefined && lastVisible.kind !== 'user'

  return (
    <div className="acp-column">
      {visibleEntries.length === 0 && !showRunning ? (
        <div className="acp-loading-row">
          <IconInfoOutlineRegular size={16} />
          <span>{t('emptyTranscript')}</span>
        </div>
      ) : visibleEntries.map(entry => renderEntry({
        entry,
        cwd: conversation.cwd,
        open,
        toggle,
        t,
        tConv,
        markdownLabels,
        diffLabels,
        readLabels,
        terminalLabels,
        jsonLabels,
      }))}

      {showRunning ? (
        <div className="acp-running" data-flow-part="running" role="status">
          {showRunningDivider ? <div className="acp-running-divider" aria-hidden="true" /> : null}
          <div className="acp-running-content">
            <FishLogo size={14} className="acp-running-icon" />
            <TextShimmer active className="acp-running-text">
              {currentRunningLabel(conversation, t)}
            </TextShimmer>
          </div>
        </div>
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
  readonly tConv: ConversationT
  readonly markdownLabels: MarkdownLabels
  readonly diffLabels: DiffBlockLabels
  readonly readLabels: ReadBlockLabels
  readonly terminalLabels: TerminalBlockLabels
  readonly jsonLabels: JsonTreeLabels
}

function renderEntry({
  entry,
  cwd,
  open,
  toggle,
  t,
  tConv,
  markdownLabels,
  diffLabels,
  readLabels,
  terminalLabels,
  jsonLabels,
}: RenderEntryArgs) {
  switch (entry.kind) {
    case 'user':
      return (
        <UserMessageBubble
          key={entry.id}
          className="acp-user"
          data-flow-part="user"
          data-acp-entry={entry.id}
        >
          {entry.text}
        </UserMessageBubble>
      )
    case 'assistant':
      return (
        <div
          className="acp-assistant acp-entry"
          key={entry.id}
          data-flow-part="response"
          data-acp-entry={entry.id}
        >
          <MarkdownText text={entry.text} streaming={entry.streaming} labels={markdownLabels} variant="body" />
        </div>
      )
    case 'thought': {
      const isOpen = open.has(entry.id)
      const preview = thoughtPreview(entry.text)
      return (
        <div
          className="acp-entry acp-reasoning"
          key={entry.id}
          data-flow-part="process"
          data-acp-entry={entry.id}
          data-expanded={isOpen ? '' : undefined}
          data-preview={preview !== undefined ? '' : undefined}
        >
          <DisclosureRow
            icon={<IconThinkOutlineRegular size={14} />}
            title={t('thought')}
            open={isOpen}
            expandable
            expandOnRowClick
            previewChevron
            onToggle={() => toggle(entry.id)}
            running={entry.streaming}
            collapsedContent={preview !== undefined ? (
              <>
                <span className="acp-reasoning-sep" aria-hidden="true" />
                <span className="acp-reasoning-summary" data-streaming={entry.streaming ? '' : undefined}>
                  <span className="acp-reasoning-summary-text">{preview}</span>
                </span>
              </>
            ) : undefined}
          >
            <div className="acp-think-body">
              <MarkdownText text={entry.text} streaming={entry.streaming} labels={markdownLabels} variant="compact" />
            </div>
          </DisclosureRow>
        </div>
      )
    }
    case 'tool': {
      const expandable = hasToolDetails(entry)
      const classified = classifyToolView(entry)
      const firstLocationPath = entry.locations?.[0]?.path
      const fallbackLang = firstLocationPath !== undefined ? languageForPath(firstLocationPath) : undefined
      return (
        <div
          className="acp-entry"
          key={entry.id}
          data-flow-part="process"
          data-acp-entry={entry.id}
        >
          <DisclosureRow
            icon={toolIcon(entry.toolKind)}
            title={entry.title}
            open={expandable && open.has(entry.id)}
            expandable={expandable}
            expandOnRowClick={expandable}
            previewChevron={expandable}
            onToggle={() => toggle(entry.id)}
            running={entry.status === 'in_progress' || entry.status === 'pending'}
            collapsedContent={(
              <span className="acp-tool-status" data-status={entry.status}>
                {toolStatusText(entry, t, tConv)}
              </span>
            )}
          >
            <div className="acp-disclosure-body">
              {classified.hasDiffs ? (
                <DiffBlock
                  diffs={entry.diffs!.map(d => ({ path: d.path, oldText: d.oldText, newText: d.newText }))}
                  labels={diffLabels}
                />
              ) : null}
              {classified.isTerminal ? (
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
              {classified.readView !== undefined ? (
                <ReadBlock
                  label={classified.readView.label}
                  lines={classified.readView.lines}
                  totalLines={classified.readView.totalLines}
                  lang={classified.readView.label !== undefined ? languageForPath(classified.readView.label) : undefined}
                  labels={readLabels}
                />
              ) : null}
              {entry.locations !== undefined && entry.locations.length > 0 ? (
                <div className="acp-tool-locations">
                  {entry.locations.map((loc, index) => (
                    <span className="acp-tool-location" key={`${entry.id}-loc-${index}`}>
                      <FileTypeIcon path={loc.path} size={14} />
                      <PathLabel path={loc.line !== undefined ? `${loc.path}:${String(loc.line)}` : loc.path} />
                    </span>
                  ))}
                </div>
              ) : null}
              {classified.showRawInput ? (
                <JsonTree
                  data={entry.rawInput as object}
                  label={entry.title}
                  copyable
                  expandTopLevel
                  labels={jsonLabels}
                />
              ) : null}
              {classified.fallbackCode !== undefined ? (
                <CodeBlock
                  code={classified.fallbackCode}
                  lang={fallbackLang}
                  showHeader={false}
                  wrap
                  copyLabel={tConv('copy')}
                  copiedLabel={tConv('copied')}
                />
              ) : null}
            </div>
          </DisclosureRow>
        </div>
      )
    }
    case 'plan':
      return (
        <div
          className="acp-entry"
          key={entry.id}
          data-flow-part="process"
          data-acp-entry={entry.id}
        >
          <DisclosureRow
            icon={<IconPlanOutlineRegular size={14} />}
            title={t('plan')}
            open={open.has(entry.id)}
            expandable
            expandOnRowClick
            previewChevron
            onToggle={() => toggle(entry.id)}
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
      // Pending permissions are rendered in `AcpApprovalDock`; only settled receipts appear here.
      const expandable = hasPermissionDetails(entry)
      return (
        <div
          className="acp-entry"
          key={entry.id}
          data-flow-part="process"
          data-acp-entry={entry.id}
        >
          <DisclosureRow
            icon={<IconShieldOutlineRegular size={14} />}
            title={entry.title}
            open={expandable && open.has(entry.id)}
            expandable={expandable}
            expandOnRowClick={expandable}
            previewChevron={expandable}
            keepContentWhenOpen
            onToggle={() => toggle(entry.id)}
            collapsedContent={(
              <span className="acp-permission-receipt" data-status={entry.status}>
                {t(permissionReceipt(entry))}
              </span>
            )}
          >
            <div className="acp-disclosure-body">
              {entry.command !== undefined ? (
                <CommandText
                  text={entry.command}
                  label={tConv('row.commandArguments')}
                  className="acp-approval-command"
                />
              ) : null}
              {entry.diffs !== undefined && entry.diffs.length > 0 ? (
                <DiffBlock
                  diffs={entry.diffs.map(d => ({ path: d.path, oldText: d.oldText, newText: d.newText }))}
                  labels={diffLabels}
                />
              ) : null}
              {entry.detail !== undefined && entry.detail.trim() !== '' ? (
                <CodeBlock
                  code={entry.detail}
                  showHeader={false}
                  wrap
                  copyLabel={tConv('copy')}
                  copiedLabel={tConv('copied')}
                />
              ) : null}
            </div>
          </DisclosureRow>
        </div>
      )
    }
    case 'notice':
      return (
        <div
          className="acp-note acp-entry"
          key={entry.id}
          data-flow-part="process"
          data-acp-entry={entry.id}
        >
          {localizedNotice(entry, t)}
        </div>
      )
    case 'error':
      return (
        <div
          className="acp-entry-error acp-entry"
          key={entry.id}
          data-flow-part="process"
          data-acp-entry={entry.id}
        >
          {localizedError(entry, t)}
        </div>
      )
  }
}
