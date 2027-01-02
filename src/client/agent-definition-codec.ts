/**
 * Pure codec and validation helpers for ACP agent definitions shared by the
 * settings editor modal and direct Node unit tests.
 *
 * @module @miorin/dsh-acp-agents/client/agent-definition-codec
 */

import {
  MAX_TIMER_DELAY_MS,
  PROFILE_ID_PATTERN,
  PROFILE_KEYS,
  parseMcpServers,
  parseProfileConfig,
  type AcpPresetLoginHintKey,
  type PermissionPolicy,
  type PresetMode,
  type TeardownMode,
} from '@miorin/acp-client/core'
import type {
  AcpConfigValue,
  AcpMcpServerConfig,
  AcpPresetView,
  AcpProfileDefinitionInput,
  AcpProfileDefinitionView,
} from '../lib/session-protocol.js'

const CONFIG_ERROR_PREFIX = 'acp-client config: '

function stripConfigErrorPrefix(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.startsWith(CONFIG_ERROR_PREFIX) ? message.slice(CONFIG_ERROR_PREFIX.length) : message
}

export type EditorMethod = 'form' | 'json'

/** Editable draft shared by the stdio form and JSON tabs. */
export interface AgentEditorDraft {
  readonly id: string
  readonly label: string
  readonly command: string
  /** Keep imported argv intact until the user edits the line-based field. */
  readonly args: readonly string[] | string
  readonly envText: string
  readonly sessionOptionsText: string
  readonly presetMode?: PresetMode
  readonly mcpServersText: string
  readonly permission: PermissionPolicy
  readonly sessionPermission: PermissionPolicy
  readonly model: string
  readonly effort: string
  readonly modelConfigId: string
  readonly effortConfigId: string
  readonly timeoutMsText: string
  readonly idleTimeoutMs?: number
  readonly teardownMode: TeardownMode
  readonly autoLoad: boolean
  readonly presetId?: string
}

export type AgentEditorErrorKey =
  | 'errIdRequired'
  | 'errIdDuplicate'
  | 'errCommandRequired'
  | 'errKvFormat'
  | 'errSessionOptionValue'
  | 'errMcpInvalid'
  | 'errTimeoutInvalid'
  | 'errJsonInvalid'

export type AgentEditorTranslator = (key: AgentEditorErrorKey) => string

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string }

export type KvParseFailure =
  | { readonly ok: false; readonly reason: 'format' | 'emptyValue' }
  | { readonly ok: false; readonly reason: 'duplicateKey'; readonly key: string }
  | { readonly ok: false; readonly reason: 'invalidQuote'; readonly key: string; readonly detail: string }

export type AdvancedField = 'env' | 'opts' | 'mcp' | 'timeout'
export type EditorFieldKey = 'id' | 'command' | AdvancedField
export type EditorError = { readonly message: string; readonly field?: EditorFieldKey; readonly seq?: number }
export type FormResult =
  | { readonly ok: true; readonly value: AcpProfileDefinitionInput }
  | ({ readonly ok: false } & EditorError)

function recordToLines(record: Readonly<Record<string, string>>): string {
  return Object.entries(record).map(([key, value]) => `${key}=${value}`).join('\n')
}

function sessionOptionsToLines(record: Readonly<Record<string, AcpConfigValue>>): string {
  return Object.entries(record).map(([key, value]) => {
    if (typeof value === 'boolean') return `${key}=${String(value)}`
    if (value === 'true' || value === 'false' || (value.startsWith('"') && value.endsWith('"'))) {
      return `${key}=${JSON.stringify(value)}`
    }
    return `${key}=${value}`
  }).join('\n')
}

/** Parse newline-delimited `KEY=VALUE` lines, rejecting duplicate keys and malformed syntax. */
export function parseKvLines(
  text: string,
  requireNonEmptyValue: boolean,
): { readonly ok: true; readonly record: Record<string, string> } | KvParseFailure {
  const out: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') continue
    const eq = line.indexOf('=')
    if (eq <= 0) return { ok: false, reason: 'format' }
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1)
    if (key === '') return { ok: false, reason: 'format' }
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      return { ok: false, reason: 'duplicateKey', key }
    }
    if (requireNonEmptyValue && value.trim() === '') return { ok: false, reason: 'emptyValue' }
    out[key] = requireNonEmptyValue ? value.trim() : value
  }
  return { ok: true, record: out }
}

/** Parse `sessionOptions` lines with boolean literals and JSON-quoted strings. */
export function parseSessionOptionsLines(
  text: string,
): { readonly ok: true; readonly record: Record<string, AcpConfigValue> } | KvParseFailure {
  const parsed = parseKvLines(text, true)
  if (!parsed.ok) return parsed
  const out: Record<string, AcpConfigValue> = {}
  for (const [key, rawVal] of Object.entries(parsed.record)) {
    if (rawVal === 'true') {
      out[key] = true
    } else if (rawVal === 'false') {
      out[key] = false
    } else if (rawVal.startsWith('"') && rawVal.endsWith('"')) {
      let unquoted: unknown
      try {
        unquoted = JSON.parse(rawVal)
      } catch (error) {
        return {
          ok: false,
          reason: 'invalidQuote',
          key,
          detail: error instanceof Error ? error.message : String(error),
        }
      }
      if (typeof unquoted !== 'string' || unquoted.trim() === '') return { ok: false, reason: 'emptyValue' }
      out[key] = unquoted
    } else {
      out[key] = rawVal
    }
  }
  return { ok: true, record: out }
}

function mcpServersToText(servers: readonly AcpMcpServerConfig[] | undefined): string {
  if (servers === undefined || servers.length === 0) return ''
  return JSON.stringify(servers, null, 2)
}

function redactMcpServer(server: AcpMcpServerConfig): Record<string, unknown> {
  if (server.type === 'stdio') {
    return {
      type: 'stdio',
      name: server.name,
      command: server.command,
      args: [...server.args],
    }
  }
  return {
    type: server.type,
    name: server.name,
    url: server.url,
  }
}

/** Parse optional JSON textarea text into validated MCP servers (`''` -> `[]`). */
export function parseMcpServersText(text: string): ValidationResult<readonly AcpMcpServerConfig[]> {
  const trimmed = text.trim()
  if (trimmed === '') return { ok: true, value: [] }
  let raw: unknown
  try {
    raw = JSON.parse(trimmed)
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  if (!Array.isArray(raw)) return { ok: false, message: 'mcpServers must be an array' }
  try {
    return { ok: true, value: parseMcpServers(raw, 'mcpServers') }
  } catch (error) {
    return { ok: false, message: stripConfigErrorPrefix(error) }
  }
}

export function summarizeMcpServers(servers: readonly AcpMcpServerConfig[]): readonly string[] {
  return servers.map(server =>
    server.type === 'stdio'
      ? `${server.name} (stdio: ${formatCommandPreview(server.command, server.args)})`
      : `${server.name} (${server.type}: ${server.url})`,
  )
}

export function draftArgs({ args }: AgentEditorDraft): readonly string[] {
  if (typeof args !== 'string') return args
  return args
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line !== '')
}

/** Suggest a non-colliding lowercase profile id when applying a template for a new agent. */
export function nextAvailableId(baseId: string, existingIds: ReadonlySet<string>): string {
  if (!existingIds.has(baseId)) return baseId
  for (let suffix = 2; suffix < 100; suffix += 1) {
    const candidate = `${baseId}-${String(suffix)}`
    if (candidate.length <= 32 && !existingIds.has(candidate)) return candidate
  }
  return baseId
}

/** Build an empty custom draft. */
export function emptyAgentDraft(): AgentEditorDraft {
  return {
    id: '',
    label: '',
    command: '',
    args: '',
    envText: '',
    sessionOptionsText: '',
    mcpServersText: '',
    permission: 'reject',
    sessionPermission: 'ask',
    model: '',
    effort: '',
    modelConfigId: '',
    effortConfigId: '',
    timeoutMsText: '',
    teardownMode: 'kill',
    autoLoad: false,
  }
}

function definitionToDraft(
  definition: Omit<AcpProfileDefinitionView, 'id' | 'label'>,
  id: string,
  label: string,
  presetId?: string,
): AgentEditorDraft {
  return {
    id,
    label,
    command: definition.command,
    args: definition.args,
    envText: recordToLines(definition.env),
    sessionOptionsText: sessionOptionsToLines(definition.sessionOptions),
    ...definition.presetMode === undefined ? {} : { presetMode: definition.presetMode },
    mcpServersText: mcpServersToText(definition.mcpServers),
    permission: definition.permission,
    sessionPermission: definition.sessionPermission ?? 'ask',
    model: definition.model ?? '',
    effort: definition.effort ?? '',
    modelConfigId: definition.modelConfigId ?? '',
    effortConfigId: definition.effortConfigId ?? '',
    timeoutMsText: definition.timeoutMs !== undefined ? String(definition.timeoutMs) : '',
    ...definition.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: definition.idleTimeoutMs },
    teardownMode: definition.teardownMode ?? 'kill',
    autoLoad: definition.autoLoad === true,
    ...presetId === undefined ? {} : { presetId },
  }
}

/** Copy a pure-data preset template into a fresh editable draft. */
export function draftFromPreset(
  preset: AcpPresetView,
  existingIds: ReadonlySet<string>,
  preserveId?: string,
): AgentEditorDraft {
  const id = preserveId ?? nextAvailableId(preset.id, existingIds)
  const label = preserveId === undefined && id !== preset.id
    ? `${preset.label} (${id})`
    : preset.label
  return definitionToDraft(preset, id, label, preset.id)
}

/** Convert an existing profile definition into an editable draft. */
export function draftFromDefinition(
  definition: AcpProfileDefinitionView,
  presetId?: string,
): AgentEditorDraft {
  return definitionToDraft(definition, definition.id, definition.label, presetId)
}

/** Serialize only parsed profile fields. Preset and enablement metadata belong to the settings store. */
export function profileJson(input: AcpProfileDefinitionInput, purpose: 'edit' | 'share'): string {
  const { presetId, enabled, env, sessionOptions, mcpServers, ...profile } = input
  const obj = {
    ...profile,
    ...purpose === 'edit' && env && Object.keys(env).length > 0 ? { env } : {},
    ...sessionOptions && Object.keys(sessionOptions).length > 0 ? { sessionOptions } : {},
    mcpServers: purpose === 'share' ? mcpServers?.map(redactMcpServer) : mcpServers,
  }
  return `${JSON.stringify(obj, null, 2)}\n`
}

function formatArgForPreview(arg: string): string {
  if (arg === '') return '""'
  if (/[\s"'\\]/u.test(arg)) return JSON.stringify(arg)
  return arg
}

/** Render an unambiguous preview of the exact executable + argv vector. */
export function formatCommandPreview(command: string, args: readonly string[]): string {
  const trimmed = command.trim()
  if (trimmed === '') return '—'
  if (args.length === 0) return formatArgForPreview(trimmed)
  return [formatArgForPreview(trimmed), ...args.map(formatArgForPreview)].join(' ')
}

export function loginHintKeyOf(hint: AcpPresetLoginHintKey) {
  switch (hint) {
    case 'codex': return 'hintCodex' as const
    case 'claude': return 'hintClaude' as const
    case 'antigravity': return 'hintAntigravity' as const
    case 'opencode': return 'hintOpencode' as const
  }
}

function kvFailureMessage(failure: KvParseFailure, t: AgentEditorTranslator): string {
  switch (failure.reason) {
    case 'emptyValue':
      return t('errSessionOptionValue')
    case 'duplicateKey':
      return `${t('errKvFormat')} (duplicate key: ${failure.key})`
    case 'invalidQuote':
      return `${t('errSessionOptionValue')} (${failure.key}: ${failure.detail})`
    case 'format':
      return t('errKvFormat')
  }
}

/** Validate non-empty identity fields even on Form -> JSON, while letting blank drafts round-trip. */
export function parseFormDraft(
  draft: AgentEditorDraft,
  t: AgentEditorTranslator,
  identity: { readonly existingIds: ReadonlySet<string>; readonly mode: 'add' | 'edit'; readonly requireRequired: boolean },
): FormResult {
  const id = draft.id.trim()
  const command = draft.command.trim()
  if (identity.requireRequired || id !== '') {
    if (!PROFILE_ID_PATTERN.test(id)) return { ok: false, field: 'id', message: t('errIdRequired') }
    if (identity.mode === 'add' && identity.existingIds.has(id)) {
      return { ok: false, field: 'id', message: t('errIdDuplicate') }
    }
  }
  if (identity.requireRequired && command === '') {
    return { ok: false, field: 'command', message: t('errCommandRequired') }
  }

  const envParsed = parseKvLines(draft.envText, false)
  if (!envParsed.ok) return { ok: false, field: 'env', message: kvFailureMessage(envParsed, t) }

  const optParsed = parseSessionOptionsLines(draft.sessionOptionsText)
  if (!optParsed.ok) {
    return {
      ok: false,
      field: 'opts',
      message: kvFailureMessage(optParsed, t),
    }
  }

  const mcpParsed = parseMcpServersText(draft.mcpServersText)
  if (!mcpParsed.ok) {
    return { ok: false, field: 'mcp', message: `${t('errMcpInvalid')} (${mcpParsed.message})` }
  }

  let timeoutMs: number | undefined
  const timeoutTrimmed = draft.timeoutMsText.trim()
  if (timeoutTrimmed !== '') {
    if (!/^\d+$/u.test(timeoutTrimmed)) {
      return { ok: false, field: 'timeout', message: t('errTimeoutInvalid') }
    }
    const parsed = Number(timeoutTrimmed)
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_TIMER_DELAY_MS) {
      return { ok: false, field: 'timeout', message: t('errTimeoutInvalid') }
    }
    timeoutMs = parsed
  }

  const label = draft.label.trim() || id
  const args = draftArgs(draft)
  const model = draft.model.trim()
  const effort = draft.effort.trim()
  const modelConfigId = draft.modelConfigId.trim()
  const effortConfigId = draft.effortConfigId.trim()

  return {
    ok: true,
    value: {
      id,
      label,
      command,
      args,
      env: envParsed.record,
      sessionOptions: optParsed.record,
      ...draft.presetMode === undefined ? {} : { presetMode: draft.presetMode },
      ...mcpParsed.value.length === 0 ? {} : { mcpServers: mcpParsed.value },
      permission: draft.permission,
      ...draft.sessionPermission === 'ask' ? {} : { sessionPermission: draft.sessionPermission },
      ...model === '' ? {} : { model },
      ...effort === '' ? {} : { effort },
      ...modelConfigId === '' ? {} : { modelConfigId },
      ...effortConfigId === '' ? {} : { effortConfigId },
      ...timeoutMs === undefined ? {} : { timeoutMs },
      ...draft.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: draft.idleTimeoutMs },
      ...draft.teardownMode === 'kill' ? {} : { teardownMode: draft.teardownMode },
      ...draft.autoLoad ? { autoLoad: true } : {},
      ...draft.presetId === undefined ? {} : { presetId: draft.presetId },
    },
  }
}

function mapProfileConfigError(error: unknown, t: AgentEditorTranslator): string {
  const detail = stripConfigErrorPrefix(error)
  if (detail.startsWith('profile.id ')) return t('errIdRequired')
  if (detail.startsWith('profile.command ')) return t('errCommandRequired')
  if (detail.startsWith('profile.mcpServers')) return `${t('errMcpInvalid')} (${detail})`
  if (detail.startsWith('profile.timeoutMs ')) return t('errTimeoutInvalid')
  if (detail.startsWith('profile.idleTimeoutMs ')) return `${t('errJsonInvalid')} (idleTimeoutMs)`
  if (detail.startsWith('profile.label ')) return `${t('errJsonInvalid')} (label)`
  if (detail.startsWith('profile.args')) return `${t('errJsonInvalid')} (args)`
  if (detail.startsWith('profile.permission ')) return `${t('errJsonInvalid')} (permission)`
  if (detail.startsWith('profile.sessionPermission ')) return `${t('errJsonInvalid')} (sessionPermission)`
  if (detail.startsWith('profile.presetMode ')) return `${t('errJsonInvalid')} (presetMode)`
  if (detail.startsWith('profile.teardownMode ')) return `${t('errJsonInvalid')} (teardownMode)`
  if (detail.startsWith('profile.autoLoad ')) return `${t('errJsonInvalid')} (autoLoad)`
  const fieldMatch = /^profile\.((?:env|sessionOptions)(?:\.[^\s]+)?)\s/u.exec(detail)
  if (fieldMatch !== null) return `${t('errJsonInvalid')} (${fieldMatch[1]})`
  return t('errJsonInvalid')
}

/** Parse and validate raw JSON text into a draft + Host `upsertProfile` payload. */
export function parseJsonDefinition(
  rawText: string,
  existingIds: ReadonlySet<string>,
  mode: 'add' | 'edit',
  lockedId: string | undefined,
  presetId: string | undefined,
  t: AgentEditorTranslator,
  options?: { readonly allowBlankRequired?: boolean },
): ValidationResult<{ readonly draft: AgentEditorDraft; readonly input: AcpProfileDefinitionInput }> {
  const allowBlank = options?.allowBlankRequired === true
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, message: `${t('errJsonInvalid')} (${detail})` }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, message: t('errJsonInvalid') }
  }
  const obj = parsed as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!PROFILE_KEYS.has(key)) {
      return { ok: false, message: `${t('errJsonInvalid')} (${key})` }
    }
  }
  const id = typeof obj.id === 'string' ? obj.id.trim() : ''
  const blankIdAllowed = allowBlank && id === ''
  if (!blankIdAllowed) {
    if (!PROFILE_ID_PATTERN.test(id)) return { ok: false, message: t('errIdRequired') }
    if (mode === 'edit' && lockedId !== undefined && id !== lockedId) {
      return { ok: false, message: `${t('errJsonInvalid')} (id must remain "${lockedId}")` }
    }
    if (mode === 'add' && existingIds.has(id)) return { ok: false, message: t('errIdDuplicate') }
  }

  const command = typeof obj.command === 'string' ? obj.command.trim() : ''
  const blankCommandAllowed = allowBlank && command === ''
  if (!blankCommandAllowed && command === '') return { ok: false, message: t('errCommandRequired') }

  let profile: ReturnType<typeof parseProfileConfig>
  try {
    profile = parseProfileConfig({
      ...obj,
      id: blankIdAllowed ? 'placeholder' : id,
      command: blankCommandAllowed ? 'placeholder' : command,
      ...(blankIdAllowed && typeof obj.label === 'string' && obj.label.trim() === '' ? { label: undefined } : {}),
    }, 'profile')
  } catch (error) {
    return { ok: false, message: mapProfileConfigError(error, t) }
  }

  const effectiveId = blankIdAllowed ? '' : profile.id
  const effectiveCommand = blankCommandAllowed ? '' : profile.command
  const label = blankIdAllowed && typeof obj.label === 'string' && obj.label.trim() === ''
    ? ''
    : profile.label === 'placeholder' && blankIdAllowed
      ? ''
      : profile.label.trim()
  const model = profile.model?.trim()
  const effort = profile.effort?.trim()
  const modelConfigId = profile.modelConfigId?.trim()
  const effortConfigId = profile.effortConfigId?.trim()
  const normalized: AcpProfileDefinitionView = {
    id: effectiveId,
    label,
    command: effectiveCommand,
    args: profile.args,
    env: profile.env,
    sessionOptions: profile.sessionOptions,
    ...profile.presetMode === undefined ? {} : { presetMode: profile.presetMode },
    ...profile.mcpServers === undefined || profile.mcpServers.length === 0 ? {} : { mcpServers: profile.mcpServers },
    permission: profile.permission,
    ...profile.sessionPermission === undefined ? {} : { sessionPermission: profile.sessionPermission },
    ...model === undefined ? {} : { model },
    ...effort === undefined ? {} : { effort },
    ...modelConfigId === undefined ? {} : { modelConfigId },
    ...effortConfigId === undefined ? {} : { effortConfigId },
    ...profile.timeoutMs === undefined ? {} : { timeoutMs: profile.timeoutMs },
    ...profile.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: profile.idleTimeoutMs },
    ...profile.teardownMode === undefined ? {} : { teardownMode: profile.teardownMode },
    ...profile.autoLoad === undefined ? {} : { autoLoad: profile.autoLoad },
  }
  const { sessionPermission, teardownMode, autoLoad, ...rest } = normalized
  const input: AcpProfileDefinitionInput = {
    ...rest,
    ...sessionPermission !== undefined && sessionPermission !== 'ask' ? { sessionPermission } : {},
    ...teardownMode !== undefined && teardownMode !== 'kill' ? { teardownMode } : {},
    ...autoLoad === true ? { autoLoad: true } : {},
    ...presetId === undefined ? {} : { presetId },
  }
  return { ok: true, value: { draft: draftFromDefinition(normalized, presetId), input } }
}
