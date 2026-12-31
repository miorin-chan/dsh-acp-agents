/**
 * Dedicated `tool.call.toolview` renderer for `acp_tool` rows.
 *
 * Covers every standard ACP v1 `ToolKind` (10 values) with native icons and
 * localized action titles, prettifies MCP tool names, denoises transient
 * meta-tools such as `update_focus`, enables `locations` file opening, renders
 * native `DiffBlock` bodies with inline `+/-` totals when `meta.diffs` is
 * present, and unwraps `{ title, name, kind, locations, input }` payloads so
 * users never see internal `acp_tool` envelopes or synthetic empty receipts.
 *
 * @module @miorin/dsh-acp-agents/client/tool-row
 */

import { memo, useCallback, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import {
  DiffBlock,
  DisclosureRow,
  IconBrowseOutlineRegular,
  IconEditOutlineRegular,
  IconFilesDiffOutlineRegular,
  IconGlobeOutlineRegular,
  IconPluginPinwheelOutlineRegular,
  IconSearchOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconSparkleRegular,
  IconTerminalOutlineRegular,
  IconThinkOutlineRegular,
  IconTrashOutlineRegular,
  InspectButton,
  TextShimmer,
  diffTotals,
  type DiffBlockLabels,
  type DiffHunk,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { AcpToolCallOwnerProps, ConversationT, SESSION_NS, SessionLocaleKey, SessionT } from './locale.js'

type AcpToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other'

type ToolRowState = 'preparing' | 'running' | 'ok' | 'error' | 'stopped'

interface ParsedLocation {
  readonly path: string
  readonly line?: number
}

interface ParsedEnvelope {
  readonly title?: string
  readonly name?: string
  readonly kind?: string
  readonly locations: readonly ParsedLocation[]
  readonly hasInput: boolean
  readonly input: unknown
}

interface FileTarget {
  readonly path: string
  readonly line?: number
  readonly label: string
}

export interface AcpToolRowModel {
  readonly kind: AcpToolKind
  readonly isMcp: boolean
  readonly titleKey: SessionLocaleKey
  readonly summary: string
  readonly fileTarget: FileTarget | null
  readonly diffs: DiffHunk[] | null
  readonly inputText: string | null
  readonly outputText: string | null
  readonly errorSummary: string | null
  readonly state: ToolRowState
}

const TOOL_KINDS = new Set<AcpToolKind>([
  'read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other',
])

const KIND_TITLE_KEYS: Readonly<Record<AcpToolKind, SessionLocaleKey>> = {
  read: 'toolKind.read',
  edit: 'toolKind.edit',
  delete: 'toolKind.delete',
  move: 'toolKind.move',
  search: 'toolKind.search',
  execute: 'toolKind.execute',
  think: 'toolKind.think',
  fetch: 'toolKind.fetch',
  switch_mode: 'toolKind.switch_mode',
  other: 'toolKind.other',
}

const KIND_ICONS: Readonly<Record<AcpToolKind, ReactNode>> = {
  read: <IconBrowseOutlineRegular size={14} />,
  edit: <IconEditOutlineRegular size={14} />,
  delete: <IconTrashOutlineRegular size={14} />,
  move: <IconFilesDiffOutlineRegular size={14} />,
  search: <IconSearchOutlineRegular size={14} />,
  execute: <IconTerminalOutlineRegular size={14} />,
  think: <IconThinkOutlineRegular size={14} />,
  fetch: <IconGlobeOutlineRegular size={14} />,
  switch_mode: <IconSlidersTwoOutlineRegular size={14} />,
  other: <IconSparkleRegular size={14} />,
}

const MCP_ICON = <IconPluginPinwheelOutlineRegular size={14} />

const IDENTIFIER_RE = /^[a-zA-Z0-9_.:-]+$/
const MOVE_SOURCE_KEYS = ['source', 'from', 'oldPath', 'old_path', 'src', 'SourcePath'] as const
const MOVE_DEST_KEYS = ['destination', 'dest', 'to', 'newPath', 'new_path', 'dst', 'DestinationPath'] as const
const PATH_KEYS = ['file_path', 'path', 'filePath', 'Path', 'target_file', 'file', 'notebook_path'] as const
const SUMMARY_INPUT_KEYS = [
  'focus',
  'description',
  'summary',
  'query',
  'pattern',
  'path',
  'Path',
  'file_path',
  'url',
  'uri',
  'Uri',
  'name',
  'plan',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstLine(text: string): string {
  const nl = text.indexOf('\n')
  return nl === -1 ? text : text.slice(0, nl)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function pickString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = nonEmptyString(record[key])
    if (val !== undefined) return val
  }
  return undefined
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/')
    || value.startsWith('\\\\')
    || /^[A-Za-z]:[\\/]/.test(value)
}

function stripTrailingSeparators(value: string): string {
  if (value === '/' || /^[A-Za-z]:[\\/]$/.test(value)) return value
  return value.replace(/[\\/]+$/, '')
}

function shortenDisplayPath(rawPath: string, cwd?: string, home?: string): string {
  const normalized = rawPath.replace(/\\/g, '/')
  if (cwd !== undefined && cwd.trim() !== '') {
    const base = stripTrailingSeparators(cwd.trim()).replace(/\\/g, '/')
    const sameCase = /^[A-Za-z]:\//.test(base)
      ? normalized.toLowerCase().startsWith(`${base.toLowerCase()}/`)
      : normalized.startsWith(`${base}/`)
    if (sameCase) return normalized.slice(base.length + 1)
    if (normalized === base) return '.'
  }
  if (home !== undefined && home.trim() !== '') {
    const base = stripTrailingSeparators(home.trim()).replace(/\\/g, '/')
    if (normalized === base) return '~'
    if (normalized.startsWith(`${base}/`)) return `~${normalized.slice(base.length)}`
  }
  return rawPath
}

function parseLocations(raw: unknown): ParsedLocation[] {
  if (!Array.isArray(raw)) return []
  const out: ParsedLocation[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.path !== 'string' || item.path.trim() === '') continue
    const line = typeof item.line === 'number' && Number.isInteger(item.line) && item.line >= 1
      ? item.line
      : undefined
    out.push({ path: item.path.trim(), ...line === undefined ? {} : { line } })
  }
  return out
}

function narrowDiffs(raw: unknown): DiffHunk[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null
  const out: DiffHunk[] = []
  for (const item of raw) {
    if (!isRecord(item)) return null
    const { path, oldText, newText } = item
    if (typeof path !== 'string' || (oldText !== null && typeof oldText !== 'string') || typeof newText !== 'string') {
      return null
    }
    out.push({ path, oldText, newText })
  }
  return out
}

function parseEnvelope(argsRaw: string): ParsedEnvelope {
  if (argsRaw.trim() === '') {
    return { locations: [], hasInput: false, input: undefined }
  }
  try {
    const parsed: unknown = JSON.parse(argsRaw)
    if (!isRecord(parsed)) {
      return { locations: [], hasInput: true, input: parsed }
    }
    const isEnvelope = 'title' in parsed || 'kind' in parsed || 'input' in parsed || 'name' in parsed || 'locations' in parsed
    if (!isEnvelope) {
      return { locations: [], hasInput: true, input: parsed }
    }
    return {
      title: nonEmptyString(parsed.title),
      name: nonEmptyString(parsed.name),
      kind: nonEmptyString(parsed.kind),
      locations: parseLocations(parsed.locations),
      hasInput: 'input' in parsed && parsed.input !== undefined,
      input: parsed.input,
    }
  } catch {
    return { title: firstLine(argsRaw), locations: [], hasInput: false, input: undefined }
  }
}

function inferDisplayKind(
  rawKind: string | undefined,
  rawName: string | undefined,
  rawTitle: string | undefined,
): AcpToolKind {
  const loweredKind = rawKind?.trim().toLowerCase() as AcpToolKind | undefined
  if (loweredKind !== undefined && loweredKind !== 'other' && TOOL_KINDS.has(loweredKind)) {
    return loweredKind
  }
  const candidate = (rawName ?? rawTitle ?? '').trim().toLowerCase()
  if (candidate === 'update_focus' || candidate === 'think' || candidate === 'thinking') return 'think'
  if (
    candidate === 'exit_plan_mode'
    || candidate === 'exitplanmode'
    || candidate === 'enter_plan_mode'
    || candidate === 'enterplanmode'
    || candidate === 'switch_mode'
  ) {
    return 'switch_mode'
  }
  if (candidate === 'delete_file' || candidate === 'remove_file') return 'delete'
  if (candidate === 'move_file' || candidate === 'rename_file') return 'move'
  return 'other'
}

function isMcpCall(rawName: string | undefined, rawTitle: string | undefined): boolean {
  const candidate = (rawName ?? rawTitle ?? '').trim().toLowerCase()
  return candidate.startsWith('mcp__')
    || candidate === 'call_mcp_tool'
    || candidate === 'list_resources'
    || candidate === 'read_resource'
}

function formatMcpLabel(
  rawName: string | undefined,
  rawTitle: string | undefined,
  input: unknown,
): { readonly label: string; readonly target?: string } | null {
  const name = rawName ?? rawTitle ?? ''
  const lower = name.trim().toLowerCase()
  if (lower.startsWith('mcp__')) {
    const rest = name.trim().slice(5)
    const sep = rest.indexOf('__')
    if (sep > 0 && sep + 2 < rest.length) {
      return { label: `${rest.slice(0, sep)} / ${rest.slice(sep + 2)}` }
    }
    return { label: rest }
  }
  if (lower === 'call_mcp_tool' && isRecord(input)) {
    const server = pickString(input, ['ServerName', 'serverName', 'server'])
    const tool = pickString(input, ['ToolName', 'toolName', 'tool', 'name'])
    if (server !== undefined && tool !== undefined) {
      return { label: `${server} / ${tool}` }
    }
    if (tool !== undefined) return { label: tool }
    if (server !== undefined) return { label: server }
  }
  if ((lower === 'list_resources' || lower === 'read_resource') && isRecord(input)) {
    const server = pickString(input, ['ServerName', 'serverName', 'server'])
    const uri = pickString(input, ['Uri', 'uri'])
    if (server !== undefined && uri !== undefined) return { label: server, target: uri }
    if (server !== undefined) return { label: server }
    if (uri !== undefined) return { label: name, target: uri }
  }
  return null
}

function isIdentifierLike(text: string): boolean {
  return !/\s/.test(text) && IDENTIFIER_RE.test(text)
}

function formatUnwrappedInput(kind: AcpToolKind, input: unknown, hasInput: boolean): string | null {
  if (!hasInput || input === undefined || input === null) return null
  if (typeof input === 'string') return input === '' ? null : input
  if (isRecord(input)) {
    const keys = Object.keys(input)
    if (keys.length === 0) return null
    if (kind === 'switch_mode' && keys.length === 1 && typeof input.plan === 'string') {
      return input.plan === '' ? null : input.plan
    }
  }
  try {
    const text = JSON.stringify(input, null, 2)
    return text === '{}' ? null : text
  } catch {
    return null
  }
}

function resultContentText(block: Extract<AcpToolCallOwnerProps['block'], { readonly kind: string }>): string {
  const parts: string[] = []
  for (const item of block.content) {
    if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text)
    else parts.push(JSON.stringify(item, null, 2))
  }
  if (parts.length === 0 && block.error !== undefined) {
    parts.push(`${block.error.name}: ${block.error.code}`)
  }
  return parts.reduce((acc, part, index) => acc + (index === 0 || acc.endsWith('\n') ? '' : '\n') + part, '')
}

function convLabel(
  tConv: ConversationT | undefined,
  key: string,
  fallback: string,
  vars?: Record<string, unknown>,
): string {
  if (tConv !== undefined) {
    const value = (tConv as (k: string, p?: Record<string, unknown>) => string)(key, vars)
    if (typeof value === 'string' && value !== '' && value !== key && value !== `conversation.${key}`) {
      return value
    }
  }
  if (vars === undefined) return fallback
  return fallback.replace(/\{([^}]+)\}/g, (match, name: string) => (
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match
  ))
}

function buildDiffLabels(tConv: ConversationT | undefined): DiffBlockLabels {
  return {
    codeLabel: convLabel(tConv, 'codeBlock.title', 'Code'),
    wrapLabel: convLabel(tConv, 'codeBlock.wrap', 'Wrap'),
    unwrapLabel: convLabel(tConv, 'codeBlock.unwrap', 'Unwrap'),
    copy: convLabel(tConv, 'copy', 'Copy'),
    copied: convLabel(tConv, 'copied', 'Copied'),
    collapseAria: convLabel(tConv, 'diff.collapseAria', 'Collapse diff'),
    expandAria: count => convLabel(tConv, 'diff.expandAria', 'Expand {count} hidden lines', { count }),
    collapse: convLabel(tConv, 'collapse', 'Collapse'),
    expand: count => convLabel(tConv, 'diff.expandRest', 'Show {count} more lines', { count }),
  }
}

export function deriveAcpToolRowModel(
  props: Pick<AcpToolCallOwnerProps, 'phase' | 'block' | 'cwd' | 'home'>,
): AcpToolRowModel {
  if (props.phase === 'preparing') {
    return {
      kind: 'other',
      isMcp: false,
      titleKey: 'toolKind.other',
      summary: '',
      fileTarget: null,
      diffs: null,
      inputText: null,
      outputText: null,
      errorSummary: null,
      state: 'preparing',
    }
  }

  const block = props.block as Exclude<AcpToolCallOwnerProps['block'], { readonly phase: 'preparing' }>
  const done = 'kind' in block
  const argsRaw = done ? block.call?.argsRaw ?? '' : block.argsRaw
  const envelope = parseEnvelope(argsRaw)
  const rawName = envelope.name
  const rawTitle = envelope.title
  const kind = inferDisplayKind(envelope.kind, rawName, rawTitle)
  const isMcp = isMcpCall(rawName, rawTitle)
  const meta = done && isRecord(block.meta) ? block.meta : undefined

  const state: ToolRowState = !done
    ? 'running'
    : block.error?.code === 'interrupted'
      ? 'stopped'
      : block.isError
        ? 'error'
        : 'ok'

  const metaLocations = meta !== undefined ? parseLocations(meta.locations) : []
  const locations = metaLocations.length > 0 ? metaLocations : envelope.locations
  const inputRecord = isRecord(envelope.input) ? envelope.input : undefined

  const rawFocusCandidate = (rawName ?? rawTitle ?? '').trim().toLowerCase()
  const isUpdateFocus = rawFocusCandidate === 'update_focus'
    && inputRecord !== undefined
    && typeof inputRecord.focus === 'string'
    && inputRecord.focus.trim() !== ''

  const primaryLocation = locations[0]
  const inputPath = inputRecord !== undefined ? pickString(inputRecord, PATH_KEYS) : undefined
  const candidatePath = primaryLocation?.path ?? inputPath
  const displayCandidatePath = candidatePath !== undefined && isAbsolutePath(candidatePath)
    ? shortenDisplayPath(candidatePath, props.cwd, props.home)
    : candidatePath
  const fileTarget: FileTarget | null = (
    !isUpdateFocus
    && kind !== 'delete'
    && candidatePath !== undefined
    && isAbsolutePath(candidatePath)
  )
    ? {
        path: candidatePath,
        ...primaryLocation?.line === undefined ? {} : { line: primaryLocation.line },
        label: displayCandidatePath!,
      }
    : null

  const diffs = done && !block.isError && meta !== undefined ? narrowDiffs(meta.diffs) : null

  const moveTarget = kind === 'move' && inputRecord !== undefined
    ? (() => {
        const from = pickString(inputRecord, MOVE_SOURCE_KEYS)
        const to = pickString(inputRecord, MOVE_DEST_KEYS)
        if (from === undefined || to === undefined) return undefined
        return `${shortenDisplayPath(from, props.cwd, props.home)} → ${shortenDisplayPath(to, props.cwd, props.home)}`
      })()
    : undefined

  const inputTarget = inputRecord !== undefined
    ? pickString(inputRecord, SUMMARY_INPUT_KEYS)
    : typeof envelope.input === 'string' && envelope.input.trim() !== ''
      ? envelope.input.trim()
      : undefined

  const mcpInfo = formatMcpLabel(rawName, rawTitle, envelope.input)

  let summary = ''
  if (isUpdateFocus) {
    summary = firstLine(String(inputRecord!.focus).trim())
  } else if (mcpInfo !== null) {
    const extra = mcpInfo.target !== undefined
      ? firstLine(mcpInfo.target)
      : fileTarget !== null
        ? fileTarget.label
        : undefined
    summary = [mcpInfo.label, extra].filter((part): part is string => Boolean(part)).join(' · ')
  } else {
    const hasHumanTitle = rawTitle !== undefined
      && rawTitle !== rawName
      && !isIdentifierLike(rawTitle)
    if (hasHumanTitle) {
      summary = firstLine(rawTitle)
    } else {
      const target = moveTarget
        ?? fileTarget?.label
        ?? (displayCandidatePath !== undefined ? firstLine(displayCandidatePath) : undefined)
        ?? (inputTarget !== undefined ? firstLine(inputTarget) : undefined)
      if (kind === 'other') {
        const label = rawName ?? rawTitle
        summary = [label, target].filter((part): part is string => Boolean(part)).join(' · ')
      } else {
        summary = target ?? (rawTitle !== undefined ? firstLine(rawTitle) : rawName ?? '')
      }
    }
  }

  let inputText: string | null = diffs !== null
    ? null
    : formatUnwrappedInput(kind, envelope.input, envelope.hasInput)
  if (isUpdateFocus && state !== 'error') {
    inputText = null
  }

  let outputText: string | null = null
  if (done && diffs === null) {
    const rawOutput = resultContentText(block)
    const isSyntheticFlag = meta?.syntheticOutput === true
    const matchesSyntheticText = !block.isError
      && rawTitle !== undefined
      && rawOutput === `${rawTitle} completed`
    const isUpdateFocusOk = isUpdateFocus && !block.isError && (rawOutput.trim() === 'OK' || isSyntheticFlag)
    if (rawOutput !== '' && !isSyntheticFlag && !matchesSyntheticText && !isUpdateFocusOk) {
      outputText = rawOutput
    }
  }

  const errorSummary = state === 'error' && outputText !== null ? firstLine(outputText) : null

  return {
    kind,
    isMcp,
    titleKey: KIND_TITLE_KEYS[kind],
    summary,
    fileTarget,
    diffs,
    inputText,
    outputText,
    errorSummary,
    state,
  }
}

type AcpToolRowProps = AcpToolCallOwnerProps & PropsLocale<typeof SESSION_NS> & {
  readonly tConv?: ConversationT | undefined
}

function AcpToolRowBody({
  model,
  open,
  onToggle,
  openFile,
  inspect,
  t,
  tConv,
}: {
  readonly model: AcpToolRowModel
  readonly open: boolean
  readonly onToggle: () => void
  readonly openFile: AcpToolCallOwnerProps['openFile']
  readonly inspect?: (() => void) | undefined
  readonly t: SessionT
  readonly tConv?: ConversationT | undefined
}) {
  const diffLabels = useMemo(() => buildDiffLabels(tConv), [tConv])
  const totals = useMemo(() => (model.diffs === null ? null : diffTotals(model.diffs)), [model.diffs])
  const running = model.state === 'running' || model.state === 'preparing'
  const expandable = model.diffs !== null
    || model.inputText !== null
    || model.outputText !== null
    || inspect !== undefined
  const isOpen = open && expandable
  const title = t(model.titleKey)
  const icon = model.isMcp ? MCP_ICON : KIND_ICONS[model.kind]

  const summaryText = model.state === 'stopped'
    ? t('toolStopped')
    : model.errorSummary ?? model.summary

  const showFileLink = model.fileTarget !== null
    && model.state !== 'error'
    && model.state !== 'stopped'
    && model.fileTarget.label === summaryText

  const handleOpenFile = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (model.fileTarget === null) return
    openFile(
      model.fileTarget.path,
      model.fileTarget.line === undefined ? undefined : { line: model.fileTarget.line },
    )
  }, [model.fileTarget, openFile])

  const collapsedContent = useMemo(() => {
    if (summaryText === '' && totals === null) return undefined
    const showDiffStat = totals !== null
      && (totals.added > 0 || totals.removed > 0)
      && model.state !== 'error'
      && model.state !== 'stopped'
    return (
      <>
        {summaryText !== '' && (
          <>
            <span className="acp-tool-sep" data-shimmer-decoration="" aria-hidden="true" />
            {showFileLink ? (
              <button
                type="button"
                className="acp-tool-file-link"
                onClick={handleOpenFile}
              >
                {summaryText}
              </button>
            ) : (
              <span
                className="acp-tool-summary"
                data-state={model.state}
              >
                <TextShimmer active={running}>{summaryText}</TextShimmer>
              </span>
            )}
          </>
        )}
        {showDiffStat && (
          <span className="acp-tool-diff-stat">
            {totals.added > 0 && <span className="acp-tool-diff-added">+{totals.added}</span>}
            {totals.added > 0 && totals.removed > 0 && ' '}
            {totals.removed > 0 && <span className="acp-tool-diff-removed">-{totals.removed}</span>}
          </span>
        )}
      </>
    )
  }, [summaryText, totals, model.state, showFileLink, handleOpenFile, running])

  return (
    <div
      className="acp-tool-row"
      data-inspect-scope=""
      data-tool="acp_tool"
      data-acp-tool-kind={model.kind}
      data-state={model.state}
    >
      <DisclosureRow
        rowClassName="acp-tool-disclosure-row"
        leadingClassName="acp-tool-leading"
        titleClassName="acp-tool-title"
        icon={icon}
        title={title}
        running={running}
        open={isOpen}
        expandable={expandable}
        expandOnRowClick
        keepContentWhenOpen
        onToggle={onToggle}
        collapsedContent={collapsedContent}
      >
        <div className="acp-tool-body">
          {model.diffs !== null ? (
            <DiffBlock
              diffs={model.diffs}
              labels={diffLabels}
              maxLines={9}
              className="acp-tool-diff-body"
            />
          ) : (model.inputText !== null || model.outputText !== null) ? (
            <div className="acp-tool-io-card">
              {model.inputText !== null && (
                <div className="acp-tool-io-section">
                  <span className="acp-tool-io-label">{t('toolInput')}</span>
                  <span className="acp-tool-io-text">{model.inputText}</span>
                </div>
              )}
              {model.inputText !== null && model.outputText !== null && (
                <span className="acp-tool-io-divider" aria-hidden="true" />
              )}
              {model.outputText !== null && (
                <div className="acp-tool-io-section">
                  <span className="acp-tool-io-label">{t('toolOutput')}</span>
                  <span
                    className="acp-tool-io-text"
                    data-error={model.state === 'error' ? 'true' : undefined}
                  >
                    {model.outputText}
                  </span>
                </div>
              )}
            </div>
          ) : null}
          {inspect !== undefined && (
            <InspectButton label={t('toolInspect')} onClick={inspect} />
          )}
        </div>
      </DisclosureRow>
    </div>
  )
}

function HostDisclosureAcpToolRow(props: AcpToolRowProps & { readonly model: AcpToolRowModel }) {
  const { expanded, toggle } = props.useDisclosure()
  return (
    <AcpToolRowBody
      model={props.model}
      open={expanded}
      onToggle={toggle}
      openFile={props.openFile}
      inspect={props.inspect}
      t={props.t}
      tConv={props.tConv}
    />
  )
}

function LocalDisclosureAcpToolRow(props: AcpToolRowProps & { readonly model: AcpToolRowModel }) {
  const [expanded, setExpanded] = useState(false)
  const toggle = useCallback(() => { setExpanded(value => !value) }, [])
  return (
    <AcpToolRowBody
      model={props.model}
      open={expanded}
      onToggle={toggle}
      openFile={props.openFile}
      inspect={props.inspect}
      t={props.t}
      tConv={props.tConv}
    />
  )
}

/** Render any ACP tool call that does not map to a specialized native DSH tool card. */
export const AcpToolRow = memo(function AcpToolRow(props: AcpToolRowProps) {
  const model = useMemo(
    () => deriveAcpToolRowModel({
      phase: props.phase,
      block: props.block,
      cwd: props.cwd,
      home: props.home,
    }),
    [props.phase, props.block, props.cwd, props.home],
  )
  return typeof props.useDisclosure === 'function'
    ? <HostDisclosureAcpToolRow {...props} model={model} />
    : <LocalDisclosureAcpToolRow {...props} model={model} />
})
