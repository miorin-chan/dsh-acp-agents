/**
 * Pure ACP-to-DSH tool advertisement, result, Read-envelope, diff, and
 * synthetic `ask_user_question` mapping utilities.
 *
 * @module @miorin/dsh-acp-agents/dsh/bridge/tool-mapper
 */

import { randomUUID } from 'node:crypto'
import { extname, isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { isRecord, type ExtractedToolFields } from '../../acp-client.js'
import { parseRawQuestionToolInput, type DshLoggedAnswer, type DshLoggedQuestion } from '../elicitation-log.js'
import type { AcpToolDiff, AcpToolStatus } from '../../session-protocol.js'
import {
  advanceStep,
  commitAssistantStream,
  queueToolResult,
  type ElicitationOutcome,
  type LoggedTodoItem,
  type NativeSessionLike,
  type NativeTurnEndReason,
  type ToolState,
  type TurnState,
} from './stream.js'

const LANG_BY_EXT: Readonly<Record<string, string>> = {
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.mts': 'ts',
  '.cts': 'ts',
  '.js': 'js',
  '.jsx': 'jsx',
  '.mjs': 'js',
  '.cjs': 'js',
  '.json': 'json',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.md': 'markdown',
  '.css': 'css',
  '.html': 'html',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.sh': 'bash',
  '.zsh': 'bash',
  '.sql': 'sql',
}


export function normalizeTodoStatus(raw: string, allowSkippedAsCompleted = false): 'pending' | 'in_progress' | 'completed' {
  const lowered = raw.trim().toLowerCase()
  if (lowered === 'completed' || lowered === 'done' || lowered === 'finished' || (allowSkippedAsCompleted && lowered === 'skipped')) {
    return 'completed'
  }
  if (lowered === 'in_progress' || lowered === 'in-progress' || lowered === 'running' || lowered === 'active') {
    return 'in_progress'
  }
  return 'pending'
}

const TODO_TOOL_NAMES = new Set([
  'update_steps',
  'todo_write',
  'todowrite',
  'update_plan',
  'write_todos',
  'update todo list',
])

const FILE_PATH_KEYS = ['file_path', 'path', 'filePath', 'Path', 'target_file', 'file', 'notebook_path'] as const
const STANDARD_TOOL_KINDS = new Set([
  'read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other',
])

function isEmptyRecordInput(rawInput: unknown): boolean {
  return isRecord(rawInput) && Object.keys(rawInput).length === 0
}

export function parseTodoToolInput(
  title: string,
  toolName: string | undefined,
  rawInput: unknown,
): readonly LoggedTodoItem[] | undefined {
  const normalizedName = toolName?.trim().toLowerCase()
  const normalizedTitle = title.trim().toLowerCase()
  const nameMatched = (normalizedName !== undefined && TODO_TOOL_NAMES.has(normalizedName))
    || TODO_TOOL_NAMES.has(normalizedTitle)

  let rawEntries: unknown
  if (isRecord(rawInput)) {
    if (Array.isArray(rawInput.steps)) rawEntries = rawInput.steps
    else if (Array.isArray(rawInput.todos)) rawEntries = rawInput.todos
    else if (Array.isArray(rawInput.plan)) rawEntries = rawInput.plan
  } else if (nameMatched && Array.isArray(rawInput)) {
    rawEntries = rawInput
  }

  if (!Array.isArray(rawEntries)) return undefined
  // Reject record inputs carrying `steps`/`todos`/`plan` without matching name unless the item shape is unambiguous.
  if (!nameMatched && isRecord(rawInput) && !Array.isArray(rawInput.steps) && !Array.isArray(rawInput.todos)) {
    return undefined
  }

  const seen = new Set<string>()
  const todos: LoggedTodoItem[] = []
  for (const item of rawEntries) {
    if (!isRecord(item)) return undefined
    const rawText = typeof item.content === 'string' ? item.content
      : typeof item.title === 'string' ? item.title
        : typeof item.step === 'string' ? item.step
          : typeof item.text === 'string' ? item.text
            : typeof item.description === 'string' ? item.description
              : undefined
    const base = rawText?.trim()
    if (base === undefined || base === '') return undefined
    let content = base
    if (seen.has(content)) {
      let suffix = 2
      while (seen.has(`${base} (${String(suffix)})`)) suffix += 1
      content = `${base} (${String(suffix)})`
    }
    seen.add(content)
    const rawStatus = typeof item.status === 'string' ? item.status : 'pending'
    todos.push({ content, status: normalizeTodoStatus(rawStatus, true) })
  }
  return todos
}

export function synthesizeInputDiffs(filePath: string, rawInput: unknown): AcpToolDiff[] | undefined {
  if (!isRecord(rawInput)) return undefined
  const pairs: readonly (readonly [string, string])[] = [
    ['old_string', 'new_string'],
    ['old_str', 'new_str'],
    ['oldText', 'newText'],
    ['Target', 'Replacement'],
  ]
  for (const [oldKey, newKey] of pairs) {
    const oldVal = rawInput[oldKey]
    const newVal = rawInput[newKey]
    if (typeof oldVal === 'string' && typeof newVal === 'string') {
      return [{ path: filePath, oldText: oldVal === '' ? null : oldVal, newText: newVal }]
    }
  }
  const rawEdits = Array.isArray(rawInput.Edits) ? rawInput.Edits
    : Array.isArray(rawInput.edits) ? rawInput.edits
      : undefined
  if (rawEdits !== undefined && rawEdits.length > 0) {
    const hunks: AcpToolDiff[] = []
    for (const entry of rawEdits) {
      if (!isRecord(entry)) return undefined
      let matched = false
      for (const [oldKey, newKey] of [['Target', 'Replacement'], ['oldText', 'newText'], ['old_string', 'new_string']] as const) {
        const oldVal = entry[oldKey]
        const newVal = entry[newKey]
        if (typeof oldVal === 'string' && typeof newVal === 'string') {
          hunks.push({ path: filePath, oldText: oldVal === '' ? null : oldVal, newText: newVal })
          matched = true
          break
        }
      }
      if (!matched) return undefined
    }
    return hunks
  }
  return undefined
}

export function inferEffectiveToolKind(
  toolKind: string | undefined,
  toolName: string | undefined,
  title: string,
): string | undefined {
  const loweredKind = toolKind?.trim().toLowerCase()
  if (loweredKind !== undefined && loweredKind !== 'other' && STANDARD_TOOL_KINDS.has(loweredKind)) {
    return loweredKind
  }
  const candidate = (toolName ?? title).trim().toLowerCase()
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
  return loweredKind !== undefined && STANDARD_TOOL_KINDS.has(loweredKind) ? loweredKind : toolKind
}

export function resolveFilePath(raw: string | undefined, cwd: string): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const trimmed = raw.trim()
  return isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed)
}

export function rawInputString(rawInput: unknown, keys: readonly string[]): string | undefined {
  if (!isRecord(rawInput)) return undefined
  for (const key of keys) {
    const value = rawInput[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

export function rawInputExactString(rawInput: unknown, keys: readonly string[]): string | undefined {
  if (!isRecord(rawInput)) return undefined
  for (const key of keys) {
    const value = rawInput[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

export function rawInputNumber(rawInput: unknown, keys: readonly string[]): number | undefined {
  if (!isRecord(rawInput)) return undefined
  for (const key of keys) {
    const value = rawInput[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value)
  }
  return undefined
}

export function langForPath(filePath: string): string | undefined {
  const ext = extname(filePath).toLowerCase()
  return LANG_BY_EXT[ext]
}

const READ_META_LINE = /<(path|type|file|offset|limit|total_lines)>[^\r\n]*<\/\1>[ \t]*(?:\r?\n|$)/y
const READ_SUMMARY_LINE = /^\([^\r\n]*\)$/
const WHITESPACE_RUN = /\s*/y
const CONTENT_OPEN = '<content>'
const CONTENT_CLOSE = '</content>'

function skipWhitespace(text: string, from: number): number {
  WHITESPACE_RUN.lastIndex = from
  WHITESPACE_RUN.test(text)
  return WHITESPACE_RUN.lastIndex
}

/**
 * Unwrap a Read tool envelope: optional leading metadata lines (`<path>`, `<type>`, `<file>`,
 * `<offset>`, `<limit>`, `<total_lines>`), then `<content>` … the last `</content>`, then optional
 * blank or parenthesized summary lines such as `(End of file - total 3 lines)`. Literal
 * `</content>` inside the file stays, and text that is not shaped like an envelope is returned
 * unchanged.
 *
 * Exactly one line break is removed after `<content>` and one before `</content>`, without
 * overlap: `<content>\n1\t\n</content>` yields `'1\t'`, and `<content>\n\n</content>` yields `''`,
 * which is what {@link buildReadPayload} emits for empty content, so its output round-trips.
 */
export function stripReadEnvelope(text: string): string {
  let start = skipWhitespace(text, 0)
  for (;;) {
    READ_META_LINE.lastIndex = start
    if (!READ_META_LINE.test(text)) break
    start = skipWhitespace(text, READ_META_LINE.lastIndex)
  }
  if (!text.startsWith(CONTENT_OPEN, start)) return text
  let end = text.trimEnd().length
  for (;;) {
    const lineStart = text.lastIndexOf('\n', end - 1) + 1
    if (!READ_SUMMARY_LINE.test(text.slice(lineStart, end).trim())) break
    end = text.slice(0, lineStart).trimEnd().length
  }
  const closeAt = end - CONTENT_CLOSE.length
  if (closeAt < start + CONTENT_OPEN.length || !text.startsWith(CONTENT_CLOSE, closeAt)) return text
  return text
    .slice(start + CONTENT_OPEN.length, closeAt)
    .replace(/^\r?\n/, '')
    .replace(/\r?\n$/, '')
}

export function buildReadPayload(filePath: string, offset: number | undefined, text: string): {
  readonly meta: Record<string, unknown>
  readonly body: string
} {
  const startOffset = offset !== undefined && offset >= 1 ? offset : 1
  const clean = stripReadEnvelope(text)
  const rawLines = clean === '' ? [] : clean.split(/\r?\n/)
  // Adopt embedded line numbers only when every line matches and numbers strictly ascend.
  let previous = 0
  let embeddedValid = rawLines.length > 0
  const embedded: { number: number; text: string }[] = []
  for (const line of rawLines) {
    const tabMatch = line.match(/^(\d+)\t([\s\S]*)$/)
    if (!tabMatch) {
      embeddedValid = false
      break
    }
    const num = Number(tabMatch[1])
    if (!Number.isSafeInteger(num) || num < 1 || num <= previous) {
      embeddedValid = false
      break
    }
    previous = num
    embedded.push({ number: num, text: tabMatch[2]! })
  }
  const numbered = embeddedValid
    ? embedded
    : rawLines.map((line, index) => ({ number: startOffset + index, text: line }))
  const lastNumber = numbered.at(-1)?.number ?? 0
  const lang = langForPath(filePath)
  const contentLines = numbered.map(line => `${line.number}\t${line.text}`).join('\n')
  const body = `<path>${filePath}</path>\n<type>file</type>\n<content>\n${contentLines}\n</content>`
  const meta: Record<string, unknown> = {
    path: filePath,
    offset: numbered[0]?.number ?? startOffset,
    lines: numbered,
    totalLines: Math.max(numbered.length, lastNumber),
    ...lang === undefined ? {} : { lang },
  }
  return { meta, body }
}

export function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return '{}'
  }
}

export function toJsonSafe(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return undefined
  }
}

/**
 * Manages live DSH native `Session` write handles and emits strictly V4-valid
 * conversation events for interactive ACP sessions.
 *
 * When `sessions` or `agents.create` / `agents.resume` are absent (e.g. minimal
 * unit-test contexts), every operation degrades safely to a no-op.
 */

export function advertiseSyntheticQuestion(
  ctx: Pick<Context, 'emit'>,
  session: NativeSessionLike,
  turn: TurnState,
  requestId: string,
  acpToolCallId: string,
  dshCallId: string,
  questions: readonly DshLoggedQuestion[],
): ToolState {
  const args = safeJsonStringify({ questions })
  const state: ToolState = {
    acpToolCallId,
    dshCallId,
    name: 'ask_user_question',
    arguments: args,
    title: questions[0]?.question ?? 'ask_user_question',
    status: 'in_progress',
    phase: { kind: 'pending' },
    advertisedQuestions: questions,
    sawAcpToolUpdate: false,
    cwd: turn.cwd,
  }
  turn.tools.set(acpToolCallId, state)
  turn.elicitationBindings.set(requestId, { kind: 'tool', acpToolCallId })
  advertiseToolState(ctx, session, turn, state, { name: 'ask_user_question', arguments: args })
  return state
}

export function applyElicitationOutcome(
  session: NativeSessionLike,
  turn: TurnState,
  state: ToolState,
  outcome: ElicitationOutcome,
  flushSettledToolBatch: (session: NativeSessionLike, turn: TurnState) => void,
  settleIfOpen = true,
): void {
  if (outcome.kind === 'accepted') {
    const existing = state.questionOutcome?.kind === 'accepted' ? state.questionOutcome.answers : []
    const advertised = state.advertisedQuestions ?? []
    let incoming = outcome.answers
    if (advertised.length > 0) {
      if (existing.length === 0 && incoming.length === advertised.length) {
        incoming = incoming.map((answer, index) => ({
          ...answer,
          id: advertised[index]!.id,
        }))
      } else {
        const advertisedIds = new Set(advertised.map(q => q.id))
        const usedIds = new Set(existing.map(a => a.id))
        incoming = incoming.map(answer => {
          if (advertisedIds.has(answer.id) && !usedIds.has(answer.id)) {
            usedIds.add(answer.id)
            return answer
          }
          const nextSlot = advertised.find(q => !usedIds.has(q.id))
          if (nextSlot !== undefined) {
            usedIds.add(nextSlot.id)
            return { ...answer, id: nextSlot.id }
          }
          return answer
        })
      }
    }
    const merged = new Map<string, DshLoggedAnswer>()
    for (const answer of existing) merged.set(answer.id, answer)
    for (const answer of incoming) merged.set(answer.id, answer)
    state.questionOutcome = { kind: 'accepted', answers: [...merged.values()] }
  } else if (outcome.kind === 'declined') {
    state.questionOutcome = { kind: 'declined' }
  } else {
    if (state.questionOutcome?.kind !== 'accepted' && state.questionOutcome?.kind !== 'declined') {
      state.questionOutcome = { kind: 'cancelled' }
    }
  }

  if (settleIfOpen && !state.sawAcpToolUpdate && state.phase.kind !== 'result-ready' && state.phase.kind !== 'settled') {
    state.status = outcome.kind === 'accepted' ? 'completed' : 'failed'
    queueToolResult(session, turn, state, flushSettledToolBatch)
  }
}

export function advertiseToolState(
  ctx: Pick<Context, 'emit'>,
  session: NativeSessionLike,
  turn: TurnState,
  state: ToolState,
  spec = classifyToolForAdvertisement(state),
): void {
  if (state.phase.kind !== 'pending') return
  if ((turn.stepSettledTools || turn.stepHasAssistantMessage) && turn.openToolIds.size === 0) {
    commitAssistantStream(ctx, session, turn)
    advanceStep(session, turn)
  }
  state.name = spec.name
  state.arguments = spec.arguments
  state.filePath = spec.filePath
  state.offset = spec.offset
  state.limit = spec.limit

  commitAssistantStream(ctx, session, turn, [
    { type: 'tool-call', id: state.dshCallId, name: state.name, arguments: state.arguments },
  ])
  session.append([
    ['tool/call', {
      turn: turn.turn,
      step: turn.step,
      callId: state.dshCallId,
      name: state.name,
      arguments: state.arguments,
    }],
  ])
  state.phase = { kind: 'advertised' }
  turn.openToolIds.add(state.dshCallId)
}

export function mergeToolFields(state: ToolState, fields: ExtractedToolFields, nextStatus: AcpToolStatus | undefined): void {
  if (fields.title !== undefined) state.title = fields.title
  if (fields.toolName !== undefined) state.toolName = fields.toolName
  if (fields.toolKind !== undefined) state.toolKind = fields.toolKind
  if (fields.command !== undefined) state.command = fields.command
  if (fields.output !== undefined) state.output = fields.output
  if (fields.exitCode !== undefined) state.exitCode = fields.exitCode
  if (fields.diffs !== undefined) state.diffs = [...fields.diffs]
  if (fields.locations !== undefined) state.locations = [...fields.locations]
  if (fields.rawInput !== undefined) state.rawInput = fields.rawInput
  if (fields.detail !== undefined) state.detail = fields.detail
  if (nextStatus !== undefined && state.phase.kind !== 'result-ready' && state.phase.kind !== 'settled') state.status = nextStatus
}

export function classifyToolForAdvertisement(state: ToolState): {
  readonly name: string
  readonly arguments: string
  readonly filePath?: string
  readonly offset?: number
  readonly limit?: number
} {
  const kind = state.toolKind?.toLowerCase()
  const rawName = state.toolName?.trim().toLowerCase()
  const isPending = state.status === 'pending' || state.status === undefined
  const locPath = resolveFilePath(state.locations?.[0]?.path, state.cwd)
  const inputPath = resolveFilePath(
    rawInputString(state.rawInput, FILE_PATH_KEYS),
    state.cwd,
  )
  const diffPath = resolveFilePath(state.diffs?.[0]?.path, state.cwd)
  const filePath = diffPath ?? locPath ?? inputPath

  const questionItems = parseRawQuestionToolInput(state.title, state.toolKind, state.rawInput)
    ?? (state.toolName !== undefined
      ? parseRawQuestionToolInput(state.toolName, state.toolKind, state.rawInput)
      : undefined)
  if (questionItems !== undefined) {
    state.advertisedQuestions = questionItems
    return {
      name: 'ask_user_question',
      arguments: safeJsonStringify({ questions: questionItems }),
    }
  }

  const todos = parseTodoToolInput(state.title, state.toolName, state.rawInput)
  if (todos !== undefined) {
    state.advertisedTodos = todos
    return {
      name: 'todo_write',
      arguments: safeJsonStringify({ todos }),
    }
  }

  if (rawName === 'apply_patch') {
    const patchInput = rawInputExactString(state.rawInput, ['input', 'patch'])
    if (patchInput !== undefined && patchInput.trimStart().startsWith('*** Begin Patch')) {
      return {
        name: 'apply_patch',
        arguments: safeJsonStringify({ input: patchInput }),
      }
    }
  }

  const isWriteName = rawName === 'write' || rawName === 'write_file' || rawName === 'create_file'
  const isEditOrWrite = kind === 'edit'
    || (state.diffs !== undefined && state.diffs.length > 0)
    || rawName === 'edit'
    || rawName === 'edit_file'
    || rawName === 'replace_file_content'
    || rawName === 'multi_replace_file_content'
    || rawName === 'str_replace_editor'
    || isWriteName
  if (isEditOrWrite && filePath !== undefined) {
    const firstDiff = state.diffs?.[0]
    if (firstDiff !== undefined && firstDiff.oldText === null) {
      return {
        name: 'write',
        arguments: safeJsonStringify({ file_path: filePath, content: firstDiff.newText }),
        filePath,
      }
    }
    if (isWriteName) {
      const content = firstDiff?.newText ?? rawInputExactString(state.rawInput, ['content', 'Content', 'file_text'])
      return {
        name: 'write',
        arguments: safeJsonStringify({
          file_path: filePath,
          ...content === undefined ? {} : { content },
        }),
        filePath,
      }
    }
    // Omit old_string/new_string when not yet known so diffCardModel falls
    // through cleanly to appliedDiffs(block.meta) on settle.
    return {
      name: 'edit',
      arguments: safeJsonStringify({ file_path: filePath }),
      filePath,
    }
  }

  if ((kind === 'read' || rawName === 'read' || rawName === 'read_file' || rawName === 'view_file') && filePath !== undefined) {
    const rawOffset = rawInputNumber(state.rawInput, ['offset', 'startLine', 'start_line', 'StartLine'])
      ?? state.locations?.[0]?.line
    const offset = rawOffset !== undefined && rawOffset >= 1 ? rawOffset : undefined
    let limit = rawInputNumber(state.rawInput, ['limit', 'lineCount', 'line_count'])
    if (limit === undefined) {
      const endLine = rawInputNumber(state.rawInput, ['endLine', 'end_line', 'EndLine'])
      const start = offset ?? 1
      if (endLine !== undefined && endLine >= start && endLine >= 1) {
        limit = endLine - start + 1
      }
    }
    const args: Record<string, unknown> = { file_path: filePath }
    if (offset !== undefined) args.offset = offset
    if (limit !== undefined && limit >= 1) args.limit = limit
    return {
      name: 'read',
      arguments: safeJsonStringify(args),
      filePath,
      ...offset === undefined ? {} : { offset },
      ...limit === undefined ? {} : { limit },
    }
  }

  const isShellName = rawName === 'bash' || rawName === 'run_command' || rawName === 'exec_command' || rawName === 'shell'
  const isCodeName = rawName === 'run_code' || rawName === 'execute_code' || rawName === 'repl' || rawName === 'python'
  if (isCodeName || (kind === 'execute' && state.command === undefined && !isShellName)) {
    const code = rawInputExactString(state.rawInput, ['code', 'Code', 'script', 'Script'])
    if (code !== undefined) {
      const description = rawInputString(state.rawInput, ['description', 'toolSummary'])
      return {
        name: 'run_code',
        arguments: safeJsonStringify({
          code,
          ...description === undefined ? {} : { description },
        }),
      }
    }
  }

  if (kind === 'execute' || state.command !== undefined || isShellName) {
    if (!(isPending && state.command === undefined && isEmptyRecordInput(state.rawInput))) {
      const command = state.command ?? state.title
      const description = rawInputString(state.rawInput, ['description', 'toolSummary'])
        ?? (state.title.trim() !== '' ? state.title.trim() : command)
      const workdir = resolveFilePath(
        rawInputString(state.rawInput, ['workdir', 'cwd', 'Workdir', 'Cwd', 'DirectoryPath']),
        state.cwd,
      ) ?? state.cwd
      return {
        name: 'bash',
        arguments: safeJsonStringify({ command, description, workdir }),
      }
    }
  }

  if (rawName === 'web_search' || rawName === 'websearch' || rawName === 'search_web' || rawName === 'google_web_search') {
    let queries: string[] | undefined
    if (isRecord(state.rawInput) && Array.isArray(state.rawInput.queries)) {
      const list = state.rawInput.queries.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        .map(item => item.trim())
      if (list.length > 0) queries = list
    }
    if (queries === undefined) {
      const single = rawInputString(state.rawInput, ['query', 'Query', 'q', 'search_query'])
      if (single !== undefined) queries = [single]
      else if (!isPending && state.rawInput === undefined && state.title.trim() !== '') queries = [state.title.trim()]
    }
    if (queries !== undefined) {
      return {
        name: 'web_search',
        arguments: safeJsonStringify({ queries }),
      }
    }
  }

  if (
    kind === 'fetch'
    || rawName === 'web_fetch'
    || rawName === 'webfetch'
    || rawName === 'fetch'
    || rawName === 'fetch_url'
    || rawName === 'read_url_content'
  ) {
    let url = rawInputString(state.rawInput, ['url', 'uri', 'Url', 'URI', 'href'])
    if (url === undefined && !isPending) {
      url = state.title.match(/https?:\/\/\S+/)?.[0]
    }
    if (url !== undefined) {
      return {
        name: 'web_fetch',
        arguments: safeJsonStringify({ url }),
      }
    }
  }

  const hasGlobOnlyInput = isRecord(state.rawInput)
    && (state.rawInput.glob !== undefined || state.rawInput.file_pattern !== undefined)
    && state.rawInput.pattern === undefined
    && state.rawInput.query === undefined
    && state.rawInput.regex === undefined
  if (
    rawName === 'glob'
    || rawName === 'find_by_name'
    || rawName === 'find_files'
    || (kind === 'search' && hasGlobOnlyInput)
  ) {
    const pattern = rawInputString(state.rawInput, ['pattern', 'Pattern', 'glob', 'file_pattern', 'query'])
      ?? (!isPending && !isEmptyRecordInput(state.rawInput) && state.title.trim() !== '' ? state.title.trim() : undefined)
    if (pattern !== undefined) {
      const searchPath = resolveFilePath(
        rawInputString(state.rawInput, ['path', 'Path', 'SearchDirectory', 'dir', 'directory']),
        state.cwd,
      )
      return {
        name: 'glob',
        arguments: safeJsonStringify({
          pattern,
          ...searchPath === undefined ? {} : { path: searchPath },
        }),
      }
    }
  }

  if (
    kind === 'search'
    || rawName === 'grep'
    || rawName === 'grep_search'
    || rawName === 'search'
    || rawName === 'ripgrep'
    || rawName === 'rg'
  ) {
    if (!(isPending && isEmptyRecordInput(state.rawInput))) {
      const pattern = rawInputString(state.rawInput, ['pattern', 'Pattern', 'query', 'Query', 'regex']) ?? state.title
      const searchPath = resolveFilePath(
        rawInputString(state.rawInput, ['path', 'Path', 'SearchPath', 'SearchDirectory', 'dir', 'directory']),
        state.cwd,
      )
      return {
        name: 'grep',
        arguments: safeJsonStringify({
          pattern,
          ...searchPath === undefined ? {} : { path: searchPath },
        }),
      }
    }
  }

  if (rawName === 'skill' || rawName === 'use_skill' || rawName === 'activate_skill') {
    const skillName = rawInputString(state.rawInput, ['name', 'Name', 'skill', 'skill_name'])
    if (skillName !== undefined) {
      return {
        name: 'skill',
        arguments: safeJsonStringify({ name: skillName }),
      }
    }
  }

  if (rawName === 'subagent' || rawName === 'invoke_subagent' || rawName === 'task' || rawName === 'spawn_agent') {
    const prompt = rawInputString(state.rawInput, ['prompt', 'Prompt', 'task', 'message'])
    if (prompt !== undefined) {
      const description = rawInputString(state.rawInput, ['description', 'Role', 'role', 'TypeName', 'subagent_type'])
        ?? state.title
      return {
        name: 'subagent',
        arguments: safeJsonStringify({ description, prompt }),
      }
    }
  }

  if (rawName === 'exit_plan_mode' || rawName === 'exitplanmode') {
    const plan = rawInputExactString(state.rawInput, ['plan', 'markdown'])
    if (plan !== undefined && /^#\s+\S/.test(plan.trim())) {
      return {
        name: 'exit_plan_mode',
        arguments: safeJsonStringify({ plan }),
      }
    }
  }

  const effectiveKind = inferEffectiveToolKind(state.toolKind, state.toolName, state.title)
  const resolvedLocations = state.locations?.map(loc => ({
    path: resolveFilePath(loc.path, state.cwd) ?? loc.path,
    ...loc.line === undefined ? {} : { line: loc.line },
  })) ?? []
  return {
    name: 'acp_tool',
    arguments: safeJsonStringify({
      title: state.title,
      ...state.toolName === undefined ? {} : { name: state.toolName },
      ...effectiveKind === undefined ? {} : { kind: effectiveKind },
      ...resolvedLocations.length === 0 ? {} : { locations: resolvedLocations },
      ...state.rawInput === undefined ? {} : { input: toJsonSafe(state.rawInput) },
    }),
  }
}

export function appendToolResult(session: NativeSessionLike, turn: TurnState, state: ToolState): void {
  const failed = state.status === 'failed'
  let meta: Record<string, unknown> | undefined
  let text = ''
  let isError = failed
  let errorObj: { readonly name: string; readonly code: string; readonly reason: string } | undefined

  if (state.name === 'ask_user_question') {
    switch (state.questionOutcome?.kind) {
      case 'declined':
        isError = true
        text = 'the user cancelled ask_user_question'
        errorObj = { name: 'UserQuestionError', code: 'ASK_CANCELLED', reason: text }
        break
      case 'cancelled':
        isError = true
        text = 'ask_user_question was aborted before the user answered'
        errorObj = { name: 'UserQuestionError', code: 'ASK_ABORTED', reason: text }
        break
      case 'accepted':
        if (state.questionOutcome.answers.length > 0) {
          isError = false
          text = JSON.stringify({ answers: state.questionOutcome.answers })
        } else {
          text = state.output ?? state.detail ?? (failed ? `${state.title} failed` : `${state.title} completed`)
        }
        break
      case undefined:
        text = state.output ?? state.detail ?? (failed ? `${state.title} failed` : `${state.title} completed`)
        break
    }
  } else if (state.name === 'todo_write') {
    const todos = state.advertisedTodos
    if (!failed && todos !== undefined) {
      const todosKey = safeJsonStringify(todos)
      if (turn.lastWrittenTodosKey !== todosKey) {
        turn.lastWrittenTodosKey = todosKey
        session.append([['todo/write', { todos: [...todos] }]])
      }
    }
    const rawText = state.output ?? state.detail
    if (rawText !== undefined && rawText !== 'OK' && rawText !== `${state.title} completed`) {
      text = rawText
    } else if (todos !== undefined) {
      const pending = todos.filter(item => item.status === 'pending').length
      const inProgress = todos.filter(item => item.status === 'in_progress').length
      const completed = todos.filter(item => item.status === 'completed').length
      text = `Updated todo list: ${pending} pending, ${inProgress} in progress, ${completed} completed.`
    } else {
      text = failed ? `${state.title} failed` : `${state.title} completed`
    }
  } else if (state.name === 'bash') {
    // terminalCardModel requires isError: false and parses trailing `[exit code: N]`.
    isError = false
    const workdir = resolveFilePath(rawInputString(state.rawInput, ['workdir', 'cwd', 'Workdir', 'Cwd', 'DirectoryPath']), state.cwd) ?? state.cwd
    meta = { cwd: workdir }
    const rawOutput = state.output ?? state.detail ?? ''
    const exitSuffix = state.exitCode !== undefined && state.exitCode !== null && state.exitCode !== 0
      ? `\n[exit code: ${state.exitCode}]`
      : failed && (state.exitCode === undefined || state.exitCode === null)
        ? '\n[exit code: 1]'
        : ''
    text = `${rawOutput}${exitSuffix}`.trimStart()
    if (text === '') text = failed ? '[exit code: 1]' : '(no output)'
  } else if (state.name === 'edit' || state.name === 'write' || state.name === 'apply_patch') {
    const effectiveDiffs = state.diffs !== undefined && state.diffs.length > 0
      ? state.diffs
      : (!failed && state.name === 'edit' && state.filePath !== undefined
          ? synthesizeInputDiffs(state.filePath, state.rawInput)
          : undefined)
    if (effectiveDiffs !== undefined && effectiveDiffs.length > 0) {
      const targetPath = resolveFilePath(state.filePath ?? effectiveDiffs[0]?.path, state.cwd) ?? effectiveDiffs[0]!.path
      isError = false
      meta = {
        path: targetPath,
        diffs: effectiveDiffs.map(diff => ({
          path: resolveFilePath(diff.path, state.cwd) ?? diff.path,
          oldText: diff.oldText,
          newText: diff.newText,
        })),
      }
      text = state.detail ?? state.output ?? `Updated ${targetPath}`
    } else {
      text = state.output ?? state.detail ?? (failed ? `${state.title} failed` : `${state.title} completed`)
      if (state.locations !== undefined && state.locations.length > 0) {
        meta = {
          locations: state.locations.map(loc => ({
            path: resolveFilePath(loc.path, state.cwd) ?? loc.path,
            ...loc.line === undefined ? {} : { line: loc.line },
          })),
        }
      }
    }
  } else if (state.name === 'read' && state.filePath !== undefined && !failed) {
    const rawText = state.detail ?? state.output ?? ''
    const payload = buildReadPayload(state.filePath, state.offset, rawText)
    meta = payload.meta
    text = payload.body
  } else if (state.name === 'subagent') {
    // Omit meta so subagentDetails renders the Markdown reply and task prompt card.
    text = state.output ?? state.detail ?? (failed ? `${state.title} failed` : `${state.title} completed`)
  } else {
    const hasExplicitOutput = state.output !== undefined || state.detail !== undefined
    text = state.output ?? state.detail ?? (failed ? `${state.title} failed` : `${state.title} completed`)
    const extraMeta: Record<string, unknown> = {}
    if (state.locations !== undefined && state.locations.length > 0) {
      extraMeta.locations = state.locations.map(loc => ({
        path: resolveFilePath(loc.path, state.cwd) ?? loc.path,
        ...loc.line === undefined ? {} : { line: loc.line },
      }))
    }
    if (!failed && state.diffs !== undefined && state.diffs.length > 0) {
      extraMeta.diffs = state.diffs.map(diff => ({
        path: resolveFilePath(diff.path, state.cwd) ?? diff.path,
        oldText: diff.oldText,
        newText: diff.newText,
      }))
    }
    if (!failed && !hasExplicitOutput) {
      extraMeta.syntheticOutput = true
    }
    if (Object.keys(extraMeta).length > 0) meta = extraMeta
  }

  appendToolResultEvent(session, turn, state, {
    text,
    isError,
    ...meta === undefined ? {} : { meta },
    ...isError
      ? { error: errorObj ?? { name: 'AcpToolError', code: 'TOOL_FAILED', reason: text.slice(0, 500) } }
      : {},
  })
}

export function appendToolResultEvent(
  session: NativeSessionLike,
  turn: TurnState,
  state: ToolState,
  payload: {
    readonly text: string
    readonly isError: boolean
    readonly meta?: Record<string, unknown>
    readonly error?: { readonly name: string; readonly code: string; readonly reason: string }
  },
): void {
  const resultData: Record<string, unknown> = {
    turn: turn.turn,
    step: turn.step,
    ...payload.meta === undefined ? {} : { meta: payload.meta },
    ...payload.error === undefined ? {} : { error: payload.error },
    message: {
      id: randomUUID(),
      role: 'tool',
      source: { kind: 'tool', callId: state.dshCallId },
      toolCallId: state.dshCallId,
      isError: payload.isError,
      content: [{ type: 'text', text: payload.text }],
    },
  }
  session.append([['tool/result', resultData, { surfaceOp: 'append' }]])
  state.phase = { kind: 'settled' }
  turn.openToolIds.delete(state.dshCallId)
}

export function appendInterruptedToolResult(
  session: NativeSessionLike,
  turn: TurnState,
  state: ToolState,
  reason: NativeTurnEndReason,
): void {
  if (state.name === 'ask_user_question') {
    if (state.questionOutcome?.kind !== 'accepted' && state.questionOutcome?.kind !== 'declined') {
      state.questionOutcome = { kind: 'cancelled' }
    }
    appendToolResult(session, turn, state)
    return
  }
  const label = reason.kind === 'cancelled'
    ? 'Cancelled before completion'
    : reason.kind === 'max-tokens'
      ? 'Stopped at token limit before completion'
      : reason.kind === 'error'
        ? reason.message
        : 'Interrupted before completion'
  if (state.name === 'bash') {
    state.output = state.output ? `${state.output}\n${label}` : label
    state.exitCode = -1
    state.status = 'failed'
    appendToolResult(session, turn, state)
    return
  }
  appendToolResultEvent(session, turn, state, {
    text: label,
    isError: true,
    error: {
      name: 'AcpToolInterrupted',
      code: reason.kind === 'cancelled' ? 'CANCELLED' : 'INTERRUPTED',
      reason: label.slice(0, 500),
    },
  })
}
