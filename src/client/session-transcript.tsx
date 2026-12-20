/**
 * Main-stage transcript renderer for an interactive ACP conversation.
 *
 * Mirrors DSH's native `ChatView`, `TurnProcessNodeView`, `ChatGroupSeat`,
 * `ToolRow`, `ReasoningRow`, `TurnTailNodeView`, and `RunningStatus` flows
 * using native primitives (`UserMessageBubble`, `MarkdownText`, `DisclosureRow`,
 * `ReadBlock`, `DiffBlock`, `diffTotals`, `TerminalBlock`, `CommandText`,
 * `CodeBlock`, `JsonTree`, `FileTypeIcon`, `PathLabel`, `StateDot`, `Tag`,
 * `TextShimmer`) and the root-scoped `conversation.chat.reasoning.content`
 * Component Factory with shared copy from `'conversation'` and `'chat'`.
 *
 * Pending permission requests render in `AcpApprovalDock`; settled permission
 * decisions stay inside their turn's process group as compact `DisclosureRow`
 * receipts.
 *
 * @module @miorin/dsh-acp-agents/client/session-transcript
 */

import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  CodeBlock,
  CommandText,
  DiffBlock,
  DisclosureRow,
  FileTypeIcon,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCodeOutlineRegular,
  IconEditOutlineRegular,
  IconGlobeOutlineRegular,
  IconInfoOutlineRegular,
  IconInspectOutlineRegular,
  IconPlanOutlineRegular,
  IconSearchOutlineRegular,
  IconShieldOutlineRegular,
  IconSparkleRegular,
  IconThinkOutlineRegular,
  IconWarningOutlineRegular,
  JsonTree,
  MarkdownText,
  PathLabel,
  ReadBlock,
  StateDot,
  Tag,
  TerminalBlock,
  TextShimmer,
  UserMessageBubble,
  diffTotals,
  languageForPath,
  type CodeToolbarLabels,
  type DiffBlockLabels,
  type JsonTreeLabels,
  type MarkdownLabels,
  type ReadBlockLabels,
  type TerminalBlockLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots'
import { branchPoints } from '../lib/session-handoff.js'
import type {
  AcpConversationView,
  AcpEntry,
  AcpErrorEntry,
  AcpNoticeCode,
  AcpNoticeEntry,
  AcpPermissionEntry,
  AcpToolEntry,
  AcpWakeEntry,
} from '../lib/session-protocol.js'
import type { ChatT, ConversationT, SessionLocaleKey, SessionT } from './locale.js'
import { resolveChatPresentationPolicy, type ChatPresentationPolicy } from './presentation-policy.js'
import { AcpRunningStatus, MessageIconActions, TurnUsagePanel } from './session-actions.js'
import {
  classifyToolView,
  formatMessageClock,
  formatProcessGroupTitle,
  formatRunDuration,
  groupConversationTurns,
  presentToolRow,
  thoughtPreview,
  type AcpProcessEntry,
  type AcpTurn,
  type ProcessActivityKind,
  type ProcessGroupSummary,
} from './session-tool-view.js'

export type { SessionT }

interface TranscriptProps {
  readonly conversation: AcpConversationView
  readonly onBranch?: (cutId: string) => void
  readonly policy?: ChatPresentationPolicy | undefined
  readonly sending?: boolean | undefined
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly tChat: ChatT
  readonly renderFactorySlot?: RenderFactorySlot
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

function activityIcon(activity: ProcessActivityKind): ReactNode {
  switch (activity) {
    case 'thinking': return <IconThinkOutlineRegular size={14} />
    case 'read': return <IconInspectOutlineRegular size={14} />
    case 'edit':
    case 'write': return <IconEditOutlineRegular size={14} />
    case 'search': return <IconSearchOutlineRegular size={14} />
    case 'webFetch': return <IconGlobeOutlineRegular size={14} />
    case 'commands': return <IconCodeOutlineRegular size={14} />
    case 'plan': return <IconPlanOutlineRegular size={14} />
    case 'tools': return <IconSparkleRegular size={14} />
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

interface LabelBundle {
  readonly markdown: MarkdownLabels
  readonly diff: DiffBlockLabels
  readonly read: ReadBlockLabels
  readonly terminal: TerminalBlockLabels
  readonly json: JsonTreeLabels
}

interface TurnFoldedIds {
  readonly groupIds: readonly string[]
  readonly entryIds: readonly string[]
}

function collectTurnFoldedIds(turn: AcpTurn): TurnFoldedIds {
  const groupIds: string[] = []
  const entryIds: string[] = []
  for (const segment of turn.processSegments) {
    if (segment.kind === 'process-group') {
      groupIds.push(segment.id)
      for (const entry of segment.entries) {
        entryIds.push(entry.id)
      }
    }
  }
  return { groupIds, entryIds }
}

function removeIds(source: ReadonlySet<string>, toRemove: readonly string[]): ReadonlySet<string> {
  if (toRemove.length === 0 || source.size === 0) return source
  let next: Set<string> | undefined
  for (const id of toRemove) {
    if (source.has(id)) {
      next ??= new Set(source)
      next.delete(id)
    }
  }
  return next ?? source
}

/** Render one conversation transcript column (scroll container lives in `AcpMainPage`). */
export function AcpTranscript({
  conversation,
  onBranch,
  policy,
  sending = false,
  t,
  tConv,
  tChat,
  renderFactorySlot,
  hasPendingPermission,
}: TranscriptProps) {
  const effectivePolicy = policy ?? resolveChatPresentationPolicy()
  const [openEntries, setOpenEntries] = useState<ReadonlySet<string>>(new Set())
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set())
  const [turnOverrides, setTurnOverrides] = useState<ReadonlyMap<string, boolean>>(new Map())

  const labels = useMemo<LabelBundle>(() => ({
    markdown: {
      code: {
        copyLabel: tConv('copy'),
        copiedLabel: tConv('copied'),
        toolbarLabels: codeToolbarLabels(tConv),
      },
      footnotes: tConv('markdown.footnotes'),
    },
    diff: buildDiffLabels(tConv),
    read: {
      ...codeToolbarLabels(tConv),
      window: (shown, total) => tConv('read.window', { shown, total }),
      copy: tConv('copy'),
      copied: tConv('copied'),
      collapseAria: tConv('read.collapseAria'),
      expandAria: (count) => tConv('read.expandAria', { count }),
      collapse: tConv('collapse'),
      expand: (count) => tConv('read.expandRest', { count }),
    },
    terminal: {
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
    },
    json: {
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
    },
  }), [tConv])

  useEffect(() => {
    setOpenEntries(new Set())
    setOpenGroups(new Set())
    setTurnOverrides(new Map())
  }, [conversation.id])

  const toggleEntry = useCallback((id: string): void => {
    setOpenEntries(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const toggleGroup = useCallback((id: string): void => {
    setOpenGroups(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const toggleTurn = useCallback((turn: AcpTurn, currentlyOpen: boolean): void => {
    const nextOpen = !currentlyOpen
    setTurnOverrides(previous => {
      const next = new Map(previous)
      next.set(turn.id, nextOpen)
      return next
    })
    if (!nextOpen) {
      const { groupIds, entryIds } = collectTurnFoldedIds(turn)
      setOpenGroups(previous => removeIds(previous, groupIds))
      setOpenEntries(previous => removeIds(previous, entryIds))
    }
  }, [])

  const grouped = useMemo(() => groupConversationTurns(conversation), [conversation])
  const branchIds = useMemo(() => new Set(branchPoints(conversation).map(point => point.id)), [conversation])
  const running = conversation.status === 'running' || conversation.status === 'starting'
  const showRunning = running && !hasPendingPermission
  const isEmpty = grouped.preface.length === 0 && grouped.turns.length === 0
  const lastTurn = grouped.turns[grouped.turns.length - 1]
  const activeTurn = lastTurn?.isActive ? lastTurn : undefined
  const lastSettledTurnId = (() => {
    for (let index = grouped.turns.length - 1; index >= 0; index -= 1) {
      const candidate = grouped.turns[index]!
      if (!candidate.isActive) return candidate.id
    }
    return undefined
  })()
  const showRunningDivider = activeTurn !== undefined && activeTurn.hasProcessContent

  const turnStates = useMemo(() => grouped.turns.map((turn, index) => {
    const isLastUserTurn = index === grouped.turns.length - 1
    const deferTurnCollapse = !running
      && !sending
      && effectivePolicy.collapseTiming === 'next-input'
      && isLastUserTurn
      && !turn.isActive
    const hasFoldableContent = effectivePolicy.foldedReplies === 'all'
      ? turn.hasNonReplyProcess
      : turn.hasProcessContent
    const canCollapseTurn = !turn.isActive
      && !turn.hasInterleavedInput
      && turn.outcome === 'completed'
      && effectivePolicy.foldCompletedTurns
      && hasFoldableContent
    const manualOpen = turnOverrides.get(turn.id)
    const turnOpen = manualOpen !== undefined ? manualOpen : deferTurnCollapse
    const showProcessBody = turn.isActive || !canCollapseTurn || turnOpen
    const stepGrouped = effectivePolicy.stepGrouping === 'collapsed'
      || (effectivePolicy.stepGrouping === 'history' && !turn.isActive && !deferTurnCollapse)
    return {
      turn,
      isLastUserTurn,
      canCollapseTurn,
      showProcessBody,
      stepGrouped,
    }
  }), [effectivePolicy, grouped.turns, running, sending, turnOverrides])

  const prevVisibleStateRef = useRef<{ convId: string; openTurnIds: ReadonlySet<string> }>({
    convId: conversation.id,
    openTurnIds: new Set(),
  })

  useEffect(() => {
    const nextOpenTurnIds = new Set(
      turnStates.filter(item => item.showProcessBody).map(item => item.turn.id),
    )
    const prev = prevVisibleStateRef.current
    if (prev.convId === conversation.id) {
      const groupIdsToClose: string[] = []
      const entryIdsToClose: string[] = []
      for (const { turn, showProcessBody } of turnStates) {
        if (!showProcessBody && prev.openTurnIds.has(turn.id)) {
          const folded = collectTurnFoldedIds(turn)
          groupIdsToClose.push(...folded.groupIds)
          entryIdsToClose.push(...folded.entryIds)
        }
      }
      if (groupIdsToClose.length > 0 || entryIdsToClose.length > 0) {
        setOpenGroups(previous => removeIds(previous, groupIdsToClose))
        setOpenEntries(previous => removeIds(previous, entryIdsToClose))
      }
    }
    prevVisibleStateRef.current = { convId: conversation.id, openTurnIds: nextOpenTurnIds }
  }, [conversation.id, turnStates])

  return (
    <div className="acp-column" data-transcript-view={effectivePolicy.mode}>
      {isEmpty && !showRunning ? (
        <div className="acp-loading-row">
          <IconInfoOutlineRegular size={16} />
          <span>{t('emptyTranscript')}</span>
        </div>
      ) : (
        <>
          {grouped.preface.map(entry => (
            <TranscriptEntryRow
              key={entry.id}
              entry={entry}
              cwd={conversation.cwd}
              isOpen={openEntries.has(entry.id)}
              settledReasoningPreview={effectivePolicy.settledReasoningPreview}
              toggle={toggleEntry}
              t={t}
              tConv={tConv}
              tChat={tChat}
              renderFactorySlot={renderFactorySlot}
              labels={labels}
            />
          ))}

          {turnStates.map(({ turn, isLastUserTurn, canCollapseTurn, showProcessBody, stepGrouped }) => (
            <TurnBlock
              key={turn.id}
              turn={turn}
              onBranch={branchIds.has(turn.id) ? onBranch : undefined}
              isLastUserTurn={isLastUserTurn}
              isLastSettledTurn={turn.id === lastSettledTurnId}
              conversation={conversation}
              policy={effectivePolicy}
              canCollapseTurn={canCollapseTurn}
              showProcessBody={showProcessBody}
              stepGrouped={stepGrouped}
              openGroups={openGroups}
              openEntries={openEntries}
              onToggleTurn={toggleTurn}
              onToggleGroup={toggleGroup}
              onToggleEntry={toggleEntry}
              t={t}
              tConv={tConv}
              tChat={tChat}
              renderFactorySlot={renderFactorySlot}
              labels={labels}
            />
          ))}
        </>
      )}

      {showRunning ? (
        <AcpRunningStatus
          starting={conversation.status === 'starting'}
          resuming={conversation.status === 'starting' && conversation.hasSession}
          startTime={activeTurn?.startedAt}
          showDivider={showRunningDivider}
          t={t}
          tChat={tChat}
        />
      ) : null}
    </div>
  )
}

function WakeTurnHeader({
  entry,
  t,
  tChat,
}: {
  readonly entry: AcpWakeEntry
  readonly t: SessionT
  readonly tChat: ChatT
}) {
  const summary = entry.summary.trim()
  const trigger = entry.trigger?.trim()
  const clock = entry.at > 0 ? formatMessageClock(entry.at, tChat) : undefined
  return (
    <div
      className="acp-wake-row"
      data-flow-part="wake"
      data-acp-entry={entry.id}
      data-acp-wake-source={entry.source}
    >
      <span className="acp-wake-lead">
        <span className="acp-wake-icon" aria-hidden="true">
          <IconSparkleRegular size={14} />
        </span>
        <Tag tone="info" className="acp-wake-badge">{t('autonomousWake')}</Tag>
        {trigger !== undefined && trigger !== '' ? (
          <Tag tone="outline" className="acp-wake-trigger">{trigger}</Tag>
        ) : null}
        {summary !== '' ? (
          <span className="acp-wake-summary" title={summary}>{summary}</span>
        ) : null}
      </span>
      {clock !== undefined ? (
        <span className="acp-wake-time">{clock}</span>
      ) : null}
    </div>
  )
}

interface TurnBlockProps {
  readonly turn: AcpTurn
  readonly onBranch?: (cutId: string) => void
  readonly isLastUserTurn: boolean
  readonly isLastSettledTurn: boolean
  readonly conversation: AcpConversationView
  readonly policy: ChatPresentationPolicy
  readonly canCollapseTurn: boolean
  readonly showProcessBody: boolean
  readonly stepGrouped: boolean
  readonly openGroups: ReadonlySet<string>
  readonly openEntries: ReadonlySet<string>
  readonly onToggleTurn: (turn: AcpTurn, currentlyOpen: boolean) => void
  readonly onToggleGroup: (id: string) => void
  readonly onToggleEntry: (id: string) => void
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly tChat: ChatT
  readonly renderFactorySlot?: RenderFactorySlot
  readonly labels: LabelBundle
}

function TurnBlock({
  turn,
  onBranch,
  isLastUserTurn,
  isLastSettledTurn,
  conversation,
  policy,
  canCollapseTurn,
  showProcessBody,
  stepGrouped,
  openGroups,
  openEntries,
  onToggleTurn,
  onToggleGroup,
  onToggleEntry,
  t,
  tConv,
  tChat,
  renderFactorySlot,
  labels,
}: TurnBlockProps) {
  const showTurnBar = !turn.isActive && (
    turn.hasProcessContent || turn.outcome !== 'completed' || turn.elapsedMs !== undefined
  )
  const keptFoldedReplies = !showProcessBody && policy.foldedReplies === 'all'
    ? turn.processSegments.flatMap(segment =>
        segment.kind === 'entry' && segment.entry.kind === 'assistant' ? [segment.entry] : [],
      )
    : []

  const durationParts = turn.outcome === 'completed' && turn.elapsedMs !== undefined
    ? formatRunDuration(turn.elapsedMs, tChat)
    : undefined
  const turnBarLabel = turn.outcome === 'stopped'
    ? tChat('message.stopped')
    : turn.outcome === 'error'
      ? tChat('message.turnProcess.failed')
      : durationParts !== undefined
        ? tChat('message.turnProcess.took')
        : tChat('message.turnProcess.worked')

  const showTurnTail = !turn.isActive && (turn.closingText !== '' || turn.usage?.used !== undefined || !!onBranch)

  return (
    <div className="acp-turn" data-acp-turn={turn.turnNumber}>
      {turn.user.kind === 'user' ? (
        <div
          className="acp-user-row"
          data-flow-part="user"
          data-acp-entry={turn.user.id}
          data-actions-reveal={isLastUserTurn ? 'always' : 'hover'}
        >
          <UserMessageBubble className="acp-user">{turn.user.text}</UserMessageBubble>
          <MessageIconActions
            text={turn.user.text}
            time={turn.user.at}
            clock="start"
            tConv={tConv}
            tChat={tChat}
          />
        </div>
      ) : (
        <WakeTurnHeader entry={turn.user} t={t} tChat={tChat} />
      )}

      {showTurnBar ? (
        <button
          type="button"
          className="acp-turn-process"
          data-flow-part="turn-process"
          data-open={showProcessBody || undefined}
          data-acp-turn-process={turn.id}
          disabled={!canCollapseTurn}
          aria-expanded={turn.hasProcessContent ? showProcessBody : undefined}
          onClick={() => {
            if (canCollapseTurn) onToggleTurn(turn, showProcessBody)
          }}
        >
          <span className="acp-turn-process-label">
            {turnBarLabel}
            {durationParts?.map((part, index) => (
              <span key={index} className={part.numeric ? 'acp-turn-duration-num' : undefined}>
                {part.text}
              </span>
            ))}
          </span>
          {canCollapseTurn ? (
            <IconChevronDownOutlineRegular size={14} className="acp-turn-process-chevron" />
          ) : null}
        </button>
      ) : null}

      {showProcessBody && turn.processSegments.length > 0 ? (
        <div className="acp-turn-process-body" data-acp-turn-body={turn.id}>
          {turn.processSegments.map(segment => {
            if (segment.kind === 'process-group') {
              if (stepGrouped) {
                return (
                  <StepProcessGroup
                    key={segment.id}
                    id={segment.id}
                    entries={segment.entries}
                    summary={segment.summary}
                    liveProcessDetail={policy.liveProcessDetail}
                    settledReasoningPreview={policy.settledReasoningPreview}
                    cwd={conversation.cwd}
                    open={openGroups.has(segment.id)}
                    openEntries={openEntries}
                    onToggle={() => onToggleGroup(segment.id)}
                    onToggleEntry={onToggleEntry}
                    t={t}
                    tConv={tConv}
                    tChat={tChat}
                    renderFactorySlot={renderFactorySlot}
                    labels={labels}
                  />
                )
              }
              return segment.entries.map(entry => (
                <TranscriptEntryRow
                  key={entry.id}
                  entry={entry}
                  cwd={conversation.cwd}
                  isOpen={openEntries.has(entry.id)}
                  settledReasoningPreview={policy.settledReasoningPreview}
                  toggle={onToggleEntry}
                  t={t}
                  tConv={tConv}
                  tChat={tChat}
                  renderFactorySlot={renderFactorySlot}
                  labels={labels}
                />
              ))
            }
            return (
              <TranscriptEntryRow
                key={segment.entry.id}
                entry={segment.entry}
                cwd={conversation.cwd}
                isOpen={openEntries.has(segment.entry.id)}
                settledReasoningPreview={policy.settledReasoningPreview}
                toggle={onToggleEntry}
                t={t}
                tConv={tConv}
                tChat={tChat}
                renderFactorySlot={renderFactorySlot}
                labels={labels}
              />
            )
          })}
        </div>
      ) : keptFoldedReplies.map(entry => (
        <TranscriptEntryRow
          key={entry.id}
          entry={entry}
          cwd={conversation.cwd}
          isOpen={openEntries.has(entry.id)}
          settledReasoningPreview={policy.settledReasoningPreview}
          toggle={onToggleEntry}
          t={t}
          tConv={tConv}
          tChat={tChat}
          renderFactorySlot={renderFactorySlot}
          labels={labels}
        />
      ))}

      {turn.closingAssistants.map(entry => (
        <TranscriptEntryRow
          key={entry.id}
          entry={entry}
          cwd={conversation.cwd}
          isOpen={openEntries.has(entry.id)}
          settledReasoningPreview={policy.settledReasoningPreview}
          toggle={onToggleEntry}
          t={t}
          tConv={tConv}
          tChat={tChat}
          renderFactorySlot={renderFactorySlot}
          labels={labels}
        />
      ))}

      {turn.tailEntries.map(entry => (
        <TranscriptEntryRow
          key={entry.id}
          entry={entry}
          cwd={conversation.cwd}
          isOpen={openEntries.has(entry.id)}
          settledReasoningPreview={policy.settledReasoningPreview}
          toggle={onToggleEntry}
          t={t}
          tConv={tConv}
          tChat={tChat}
          renderFactorySlot={renderFactorySlot}
          labels={labels}
        />
      ))}

      {showTurnTail ? (
        <div
          className="acp-turn-tail"
          data-flow-part="turn-tail"
          data-actions-reveal={isLastSettledTurn ? 'always' : 'hover'}
        >
          <MessageIconActions
            text={turn.closingText}
            time={turn.closingAt}
            clock="end"
            branch={onBranch && { label: t('takeover.branchHere'), open: () => onBranch(turn.id) }}
            usageAction={turn.usage !== undefined && turn.usage.used !== undefined ? (
              <TurnUsagePanel
                usage={turn.usage}
                profileLabel={conversation.profileLabel}
                configOptions={conversation.configOptions}
                t={t}
                tConv={tConv}
                tChat={tChat}
              />
            ) : undefined}
            tConv={tConv}
            tChat={tChat}
          />
        </div>
      ) : null}
    </div>
  )
}

interface StepProcessGroupProps {
  readonly id: string
  readonly entries: readonly AcpProcessEntry[]
  readonly summary: ProcessGroupSummary
  readonly liveProcessDetail: boolean
  readonly settledReasoningPreview: boolean
  readonly cwd: string
  readonly open: boolean
  readonly openEntries: ReadonlySet<string>
  readonly onToggle: () => void
  readonly onToggleEntry: (id: string) => void
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly tChat: ChatT
  readonly renderFactorySlot?: RenderFactorySlot
  readonly labels: LabelBundle
}

/** Follow a live group until the reader scrolls away. Historical groups open at the start. */
function StepBody({ id, active, children }: { id: string; active: boolean; children: ReactNode }) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const following = useRef(active)
  const updateEdges = useCallback((body: HTMLDivElement) => {
    const remaining = body.scrollHeight - body.clientHeight - body.scrollTop
    body.toggleAttribute('data-scroll-up', body.scrollTop > 1)
    body.toggleAttribute('data-scroll-down', remaining > 1)
    return remaining <= 1
  }, [])

  useLayoutEffect(() => {
    const body = bodyRef.current
    const content = contentRef.current
    if (!body || !content) return
    const sync = () => {
      if (active && following.current) body.scrollTop = Math.max(0, body.scrollHeight - body.clientHeight)
      updateEdges(body)
    }
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const resize = new ResizeObserver(sync)
    resize.observe(body)
    resize.observe(content)
    return () => resize.disconnect()
  }, [active, updateEdges])

  return (
    <div id={id} ref={bodyRef} className="acp-step-body" data-step-process-body=""
      onScroll={event => { following.current = updateEdges(event.currentTarget) }}>
      <div ref={contentRef} className="acp-step-content">{children}</div>
    </div>
  )
}

/** Native `ChatGroupSeat`-style collapsible step-process summary and member list. */
const StepProcessGroup = memo(function StepProcessGroup({
  id,
  entries,
  summary,
  liveProcessDetail,
  settledReasoningPreview,
  cwd,
  open,
  openEntries,
  onToggle,
  onToggleEntry,
  t,
  tConv,
  tChat,
  renderFactorySlot,
  labels,
}: StepProcessGroupProps) {
  const bodyId = useId()
  const headerRef = useRef<HTMLButtonElement>(null)
  const title = formatProcessGroupTitle(summary, tChat, liveProcessDetail)
  const activity = summary.active ? summary.runningActivity : (summary.counts[0]?.kind ?? 'thinking')

  return (
    <div
      className="acp-step-group"
      data-flow-part="process"
      data-step-process=""
      data-step-activity={activity}
      data-open={open || undefined}
      data-acp-step-group={id}
    >
      <button
        type="button"
        className="acp-step-header"
        data-step-process-toggle="true"
        ref={headerRef}
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        onClick={() => {
          headerRef.current?.focus({ preventScroll: true })
          onToggle()
        }}
      >
        <span className="acp-step-leading" aria-hidden="true">
          <span className="acp-step-icon">{activityIcon(activity)}</span>
          <span className="acp-step-chevron">
            {open ? <IconChevronUpOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
          </span>
        </span>
        <TextShimmer active={summary.active} className="acp-step-title">
          {title}
        </TextShimmer>
      </button>

      {open ? (
        <StepBody id={bodyId} active={summary.active}>
          {entries.map(entry => (
            <TranscriptEntryRow
              key={entry.id}
              entry={entry}
              cwd={cwd}
              isOpen={openEntries.has(entry.id)}
              settledReasoningPreview={settledReasoningPreview}
              toggle={onToggleEntry}
              t={t}
              tConv={tConv}
              tChat={tChat}
              renderFactorySlot={renderFactorySlot}
              labels={labels}
            />
          ))}
        </StepBody>
      ) : null}
    </div>
  )
})

interface TranscriptEntryProps {
  readonly entry: AcpEntry
  readonly cwd: string
  readonly isOpen: boolean
  readonly settledReasoningPreview: boolean
  readonly toggle: (id: string) => void
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly tChat: ChatT
  readonly renderFactorySlot?: RenderFactorySlot
  readonly labels: LabelBundle
}

const TranscriptEntryRow = memo(function TranscriptEntryRow({
  entry,
  cwd,
  isOpen,
  settledReasoningPreview,
  toggle,
  t,
  tConv,
  tChat,
  renderFactorySlot,
  labels,
}: TranscriptEntryProps) {
  switch (entry.kind) {
    case 'user':
      return (
        <div
          className={entry.steered ? 'acp-user-row acp-steered-user-row' : 'acp-user-row'}
          data-flow-part="user"
          data-acp-entry={entry.id}
          data-acp-steered={entry.steered ? '' : undefined}
          data-actions-reveal="hover"
        >
          <UserMessageBubble className="acp-user">{entry.text}</UserMessageBubble>
          <MessageIconActions
            text={entry.text}
            time={entry.at}
            clock="start"
            tConv={tConv}
            tChat={tChat}
          />
        </div>
      )
    case 'wake':
      return <WakeTurnHeader entry={entry} t={t} tChat={tChat} />
    case 'assistant':
      return (
        <div
          className="acp-assistant acp-entry"
          data-flow-part="response"
          data-acp-entry={entry.id}
        >
          <MarkdownText text={entry.text} streaming={entry.streaming} labels={labels.markdown} variant="body" />
        </div>
      )
    case 'thought': {
      const preview = thoughtPreview(entry.text, entry.streaming)
      const showPreview = !isOpen && preview !== undefined && (entry.streaming || settledReasoningPreview)
      const fallbackBody = (
        <MarkdownText text={entry.text} streaming={entry.streaming} labels={labels.markdown} variant="compact" />
      )
      return (
        <div
          className="acp-entry acp-reasoning"
          data-flow-part="process"
          data-acp-entry={entry.id}
          data-expanded={isOpen ? '' : undefined}
          data-preview={showPreview ? '' : undefined}
        >
          <DisclosureRow
            icon={<IconThinkOutlineRegular size={14} />}
            title={tChat('message.think')}
            open={isOpen}
            expandable
            expandOnRowClick
            previewChevron
            onToggle={() => toggle(entry.id)}
            running={entry.streaming}
            collapsedContent={showPreview ? (
              <>
                <span className="acp-reasoning-sep" aria-hidden="true" />
                <span className="acp-reasoning-summary" data-streaming={entry.streaming ? '' : undefined}>
                  <span className="acp-reasoning-summary-text">
                    <TextShimmer active={entry.streaming}>{preview}</TextShimmer>
                  </span>
                </span>
              </>
            ) : undefined}
          >
            <div className="acp-think-body">
              {renderFactorySlot !== undefined
                ? renderFactorySlot('conversation.chat.reasoning.content', {
                    text: entry.text,
                    running: entry.streaming,
                  }, { fallback: fallbackBody })
                : fallbackBody}
            </div>
          </DisclosureRow>
        </div>
      )
    }
    case 'tool': {
      const expandable = hasToolDetails(entry)
      const classified = classifyToolView(entry)
      const presented = presentToolRow(entry, tConv)
      const running = entry.status === 'in_progress' || entry.status === 'pending'
      const failed = entry.status === 'failed'
      const firstLocationPath = entry.locations?.[0]?.path
      const fallbackLang = firstLocationPath !== undefined ? languageForPath(firstLocationPath) : undefined
      const exitLabel = entry.exitCode !== undefined && entry.exitCode !== null && entry.exitCode !== 0
        ? tConv('terminal.exitCode', { code: entry.exitCode })
        : null
      const diffStat = !failed && entry.diffs !== undefined && entry.diffs.length > 0
        ? diffTotals(entry.diffs.map(d => ({ path: d.path, oldText: d.oldText, newText: d.newText })))
        : null

      return (
        <div
          className="acp-entry acp-tool-row"
          data-flow-part="process"
          data-acp-entry={entry.id}
          data-status={entry.status}
          data-expanded={expandable && isOpen ? '' : undefined}
        >
          <DisclosureRow
            icon={activityIcon(presented.activity)}
            title={presented.title}
            open={expandable && isOpen}
            expandable={expandable}
            expandOnRowClick={expandable}
            previewChevron={expandable}
            keepContentWhenOpen
            onToggle={() => toggle(entry.id)}
            running={running}
            collapsedContent={(
              <>
                {presented.summary !== undefined ? (
                  <>
                    <span className="acp-tool-sep" aria-hidden="true" />
                    <span
                      className={failed && exitLabel === null ? 'acp-tool-summary acp-tool-summary-error' : 'acp-tool-summary'}
                      title={presented.summary}
                    >
                      <TextShimmer active={running}>{presented.summary}</TextShimmer>
                    </span>
                  </>
                ) : null}
                {exitLabel !== null ? (
                  <Tag tone="neutral" className="acp-exit-badge">
                    <span className="acp-exit-dot" aria-hidden="true" />
                    {exitLabel}
                  </Tag>
                ) : null}
                {diffStat !== null && (diffStat.added > 0 || diffStat.removed > 0) ? (
                  <span className="acp-tool-diffstat">
                    <span className="acp-diff-added">{`+${String(diffStat.added)}`}</span>
                    {' '}
                    <span className="acp-diff-removed">{`-${String(diffStat.removed)}`}</span>
                  </span>
                ) : null}
              </>
            )}
          >
            <div className="acp-disclosure-body">
              {classified.hasDiffs ? (
                <DiffBlock
                  diffs={entry.diffs!.map(d => ({ path: d.path, oldText: d.oldText, newText: d.newText }))}
                  labels={labels.diff}
                />
              ) : null}
              {classified.isTerminal ? (
                <TerminalBlock
                  command={entry.command ?? entry.title}
                  cwd={cwd}
                  output={entry.output}
                  exitCode={entry.exitCode}
                  running={running}
                  runStateDot={false}
                  labels={labels.terminal}
                />
              ) : null}
              {classified.readView !== undefined ? (
                <ReadBlock
                  label={classified.readView.label}
                  lines={classified.readView.lines}
                  totalLines={classified.readView.totalLines}
                  lang={classified.readView.label !== undefined ? languageForPath(classified.readView.label) : undefined}
                  labels={labels.read}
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
                  labels={labels.json}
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
          data-flow-part="process"
          data-acp-entry={entry.id}
        >
          <DisclosureRow
            icon={<IconPlanOutlineRegular size={14} />}
            title={tConv('todo.rowTitle')}
            open={isOpen}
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
      const expandable = hasPermissionDetails(entry)
      return (
        <div
          className="acp-entry"
          data-flow-part="process"
          data-acp-entry={entry.id}
        >
          <DisclosureRow
            icon={<IconShieldOutlineRegular size={14} />}
            title={entry.title}
            open={expandable && isOpen}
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
                  labels={labels.diff}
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
          data-flow-part="process"
          data-acp-entry={entry.id}
        >
          <span className="acp-entry-lead-icon" aria-hidden="true">
            <IconInfoOutlineRegular size={14} />
          </span>
          <span>{localizedNotice(entry, t)}</span>
        </div>
      )
    case 'error':
      return (
        <div
          className="acp-entry-error acp-entry"
          data-flow-part="process"
          data-acp-entry={entry.id}
        >
          <span className="acp-entry-lead-icon" aria-hidden="true">
            <IconWarningOutlineRegular size={14} />
          </span>
          <span>{localizedError(entry, t)}</span>
        </div>
      )
  }
})
