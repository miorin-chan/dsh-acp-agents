/**
 * Main-stage transcript renderer for an interactive ACP conversation.
 *
 * Mirrors DSH's native `ChatView`, `ReasoningRow`, and `RunningStatus` flows
 * using native primitives (`UserMessageBubble`, `MarkdownText`, `DisclosureRow`,
 * `ReadBlock`, `SearchBlock`, `WebBlock`, `DiffBlock`, `TerminalBlock`,
 * `CommandText`, `CodeBlock`, `JsonTree`, `FileTypeIcon`, `PathLabel`,
 * `TextShimmer`, `FishLogo`, `StateDot`).
 *
 * Pending permission requests are rendered outside the transcript inside
 * `AcpApprovalDock`; settled permission decisions stay inline as compact
 * `DisclosureRow` receipts.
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
  SearchBlock,
  StateDot,
  TerminalBlock,
  TextShimmer,
  UserMessageBubble,
  WebBlock,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  DiffBlockLabels,
  JsonTreeLabels,
  MarkdownLabels,
  ReadBlockLabels,
  SearchBlockLabels,
  TerminalBlockLabels,
  WebBlockLabels,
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
import { classifyToolView, thoughtPreview } from './session-tool-view.js'

export type SessionT = TranslateNS<typeof SESSION_NS>

interface TranscriptProps {
  readonly conversation: AcpConversationView
  readonly t: SessionT
  readonly hasPendingPermission: boolean
}

/** Shared `DiffBlockLabels` factory reused by `AcpTranscript` and `AcpApprovalDock`. */
export function buildDiffLabels(t: SessionT): DiffBlockLabels {
  return {
    codeLabel: t('codeLabel'),
    wrapLabel: t('wrapLabel'),
    unwrapLabel: t('unwrapLabel'),
    copy: t('copy'),
    copied: t('copied'),
    collapseAria: t('collapseAria'),
    expandAria: (hidden) => t('expandAria', { hidden }),
    collapse: t('collapse'),
    expand: (hidden) => t('expand', { hidden }),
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

function toolStatusKey(status: AcpToolStatus): SessionLocaleKey {
  switch (status) {
    case 'pending': return 'toolPending'
    case 'in_progress': return 'toolRunning'
    case 'completed': return 'toolCompleted'
    case 'failed': return 'toolFailed'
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
export function AcpTranscript({ conversation, t, hasPendingPermission }: TranscriptProps) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())

  const markdownLabels = useMemo<MarkdownLabels>(() => ({
    code: { copyLabel: t('copy'), copiedLabel: t('copied') },
    footnotes: t('footnotes'),
  }), [t])

  const diffLabels = useMemo<DiffBlockLabels>(() => buildDiffLabels(t), [t])

  const readLabels = useMemo<ReadBlockLabels>(() => ({
    codeLabel: t('readCodeLabel'),
    wrapLabel: t('wrapLabel'),
    unwrapLabel: t('unwrapLabel'),
    window: (shown, total) => t('readWindow', { shown, total }),
    copy: t('copy'),
    copied: t('copied'),
    collapseAria: t('collapseAria'),
    expandAria: (hidden) => t('expandAria', { hidden }),
    collapse: t('collapse'),
    expand: (hidden) => t('expand', { hidden }),
  }), [t])

  const searchLabels = useMemo<SearchBlockLabels>(() => ({
    pathsSummary: (shown, total, truncated) => (
      truncated
        ? t('searchPathsTruncated', { shown, total })
        : t('searchPathsSummary', { total })
    ),
    matchesSummary: (shown, total, files, truncated) => (
      truncated
        ? t('searchMatchesTruncated', { shown, total, files })
        : t('searchMatchesSummary', { total, files })
    ),
    copy: t('copy'),
    copied: t('copied'),
    noResults: t('searchNoResults'),
    collapseAria: t('collapseAria'),
    expandAria: (hidden) => t('expandAria', { hidden }),
    collapse: t('collapse'),
    expand: (hidden) => t('expand', { hidden }),
  }), [t])

  const webLabels = useMemo<WebBlockLabels>(() => ({
    noResults: t('webNoResults'),
    sourcesTruncated: t('webSourcesTruncated'),
    http: t('webHttp'),
    contentTruncated: t('webContentTruncated'),
    markdown: markdownLabels,
  }), [t, markdownLabels])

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
  }, [conversation.id])

  // Retain toggle callback stability without re-rendering untouched rows unnecessarily.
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
        markdownLabels,
        diffLabels,
        readLabels,
        searchLabels,
        webLabels,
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
  readonly markdownLabels: MarkdownLabels
  readonly diffLabels: DiffBlockLabels
  readonly readLabels: ReadBlockLabels
  readonly searchLabels: SearchBlockLabels
  readonly webLabels: WebBlockLabels
  readonly terminalLabels: TerminalBlockLabels
  readonly jsonLabels: JsonTreeLabels
}

function renderEntry({
  entry,
  cwd,
  open,
  toggle,
  t,
  markdownLabels,
  diffLabels,
  readLabels,
  searchLabels,
  webLabels,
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
                {t(toolStatusKey(entry.status))}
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
              {classified.searchView !== undefined ? (
                classified.searchView.kind === 'matches' ? (
                  <SearchBlock
                    kind="matches"
                    files={classified.searchView.files}
                    total={classified.searchView.total}
                    truncated={false}
                    labels={searchLabels}
                  />
                ) : (
                  <SearchBlock
                    kind="paths"
                    paths={classified.searchView.paths}
                    total={classified.searchView.total}
                    truncated={false}
                    labels={searchLabels}
                  />
                )
              ) : null}
              {classified.webView !== undefined ? (
                classified.webView.kind === 'fetch' ? (
                  <WebBlock
                    kind="fetch"
                    url={classified.webView.url}
                    statusCode={classified.webView.statusCode}
                    truncated={classified.webView.truncated}
                    labels={webLabels}
                  />
                ) : (
                  <WebBlock
                    kind="search"
                    answer={classified.webView.answer}
                    sources={classified.webView.sources}
                    truncated={classified.webView.truncated}
                    labels={webLabels}
                  />
                )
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
                  copyLabel={t('copy')}
                  copiedLabel={t('copied')}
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
                  label={t('commandScrollLabel')}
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
                  copyLabel={t('copy')}
                  copiedLabel={t('copied')}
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
