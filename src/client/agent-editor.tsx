/**
 * Add/edit modal for ACP agent definitions in the detail-page settings panel.
 *
 * Offers pure-data preset templates that prefill either of two general-purpose
 * definition formats — a structured stdio-command form (with collapsible
 * advanced options) or a bidirectional JSON definition editor with secret-safe
 * sharing export — plus an always-visible launch-command preview before saving.
 *
 * @module @miorin/dsh-acp-agents/client/agent-editor
 */

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button,
  CommandText,
  IconChevronRightOutlineRegular,
  Input,
  Modal,
  SegmentedControl,
  Switch,
  writeClipboard,
  type SegmentedControlOption,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  MAX_TIMER_DELAY_MS,
  PERMISSION_POLICIES,
  PROFILE_ID_PATTERN,
  PROFILE_KEYS,
  parseMcpServers,
  parseProfileConfig,
  type PermissionPolicy,
  type PresetMode,
  type TeardownMode,
} from '@miorin/acp-client/core'
import type { AcpPresetLoginHintKey } from '@miorin/acp-client/core'
import type {
  AcpConfigValue,
  AcpMcpServerConfig,
  AcpPresetView,
  AcpProfileDefinitionInput,
  AcpProfileDefinitionView,
  AcpProfileSettingsView,
} from '../lib/session-protocol.js'
import type { SETTINGS_NS } from './settings-locales.js'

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

type SettingsT = PropsLocale<typeof SETTINGS_NS>['t']

export function usePermissionOptions(t: SettingsT): readonly SegmentedControlOption<PermissionPolicy>[] {
  return useMemo(() => {
    const labels = { reject: t('permReject'), ask: t('permAsk'), allow: t('permAllow') }
    return PERMISSION_POLICIES.map(value => ({
      value,
      label: labels[value],
      ...value === 'ask' ? { title: t('permAskHint') } : {},
    }))
  }, [t])
}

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

type KvParseFailure =
  | { readonly ok: false; readonly reason: 'format' | 'emptyValue' }
  | { readonly ok: false; readonly reason: 'duplicateKey'; readonly key: string }
  | { readonly ok: false; readonly reason: 'invalidQuote'; readonly key: string; readonly detail: string }

function parseSessionOptionsLines(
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

function summarizeMcpServers(servers: readonly AcpMcpServerConfig[]): readonly string[] {
  return servers.map(server =>
    server.type === 'stdio'
      ? `${server.name} (stdio: ${formatCommandPreview(server.command, server.args)})`
      : `${server.name} (${server.type}: ${server.url})`,
  )
}

function draftArgs({ args }: AgentEditorDraft): readonly string[] {
  if (typeof args !== 'string') return args
  return args
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line !== '')
}

function parseKvLines(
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
function profileJson(input: AcpProfileDefinitionInput, purpose: 'edit' | 'share'): string {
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

function loginHintKeyOf(hint: AcpPresetLoginHintKey) {
  switch (hint) {
    case 'codex': return 'hintCodex' as const
    case 'claude': return 'hintClaude' as const
    case 'antigravity': return 'hintAntigravity' as const
    case 'opencode': return 'hintOpencode' as const
  }
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string }

type AdvancedField = 'env' | 'opts' | 'mcp' | 'timeout'
type EditorFieldKey = 'id' | 'command' | AdvancedField
type EditorError = { readonly message: string; readonly field?: EditorFieldKey; readonly seq?: number }
type FormResult =
  | { readonly ok: true; readonly value: AcpProfileDefinitionInput }
  | ({ readonly ok: false } & EditorError)

function kvFailureMessage(failure: KvParseFailure, t: SettingsT): string {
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
function parseFormDraft(
  draft: AgentEditorDraft,
  t: SettingsT,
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

function mapProfileConfigError(error: unknown, t: SettingsT): string {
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
  t: SettingsT,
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

export interface AcpAgentEditorModalProps {
  readonly open: boolean
  readonly mode: 'add' | 'edit'
  readonly existingIds: ReadonlySet<string>
  readonly presets: readonly AcpPresetView[]
  readonly editingProfile?: AcpProfileSettingsView
  readonly initialPreset?: AcpPresetView
  readonly saving: boolean
  readonly t: SettingsT
  readonly onClose: () => void
  readonly onSave: (input: AcpProfileDefinitionInput) => Promise<boolean>
  readonly onRestoreBaseline?: (id: string) => Promise<boolean>
}

function EditorField({
  id,
  label,
  hint,
  error,
  errorSeq,
  children,
}: {
  readonly id: string
  readonly label: string
  readonly hint?: string
  readonly error?: string
  readonly errorSeq?: number
  readonly children: ReactNode
}) {
  const labelRef = useRef<HTMLLabelElement>(null)
  useEffect(() => {
    if (!error) return
    const control = labelRef.current?.control ?? labelRef.current?.ownerDocument?.getElementById(id)
    control?.focus()
  }, [error, errorSeq, id])
  return (
    <div className="acp-editor-field">
      <label ref={labelRef} className="acp-editor-label" htmlFor={id}>{label}</label>
      {children}
      {error && <p id={`${id}-error`} className="knobs-feedback" role="alert">{error}</p>}
      {hint !== undefined && <span className="acp-editor-hint">{hint}</span>}
    </div>
  )
}

function EditorSegmentRow<T extends string>({
  id,
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  readonly id: string
  readonly label: string
  readonly value: T
  readonly options: readonly SegmentedControlOption<T>[]
  readonly disabled: boolean
  readonly onChange: (next: T) => void
}) {
  return (
    <div className="acp-editor-inline-row">
      <span className="acp-editor-label">{label}</span>
      <SegmentedControl
        id={id}
        label={label}
        value={value}
        options={options}
        disabled={disabled}
        onChange={onChange}
      />
    </div>
  )
}

interface JsonDraft {
  readonly text: string
  readonly copy?: 'pending' | 'copied' | 'failed'
}

export function AcpAgentEditorModal({
  open,
  mode,
  existingIds,
  presets,
  editingProfile,
  initialPreset,
  saving,
  t,
  onClose,
  onSave,
  onRestoreBaseline,
}: AcpAgentEditorModalProps) {
  const baseId = useId()
  const [json, setJson] = useState<JsonDraft>()
  const method: EditorMethod = json === undefined ? 'form' : 'json'
  const [draft, setDraft] = useState<AgentEditorDraft>(emptyAgentDraft)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [error, setError] = useState<EditorError>()

  useEffect(() => {
    if (!open) return
    const nextDraft = mode === 'edit' && editingProfile !== undefined
      ? draftFromDefinition(editingProfile.definition, editingProfile.presetId)
      : initialPreset !== undefined
        ? draftFromPreset(initialPreset, existingIds)
        : emptyAgentDraft()
    setDraft(nextDraft)
    setJson(undefined)
    setError(undefined)
    const hasAdvanced = nextDraft.envText !== ''
      || nextDraft.sessionOptionsText !== ''
      || nextDraft.mcpServersText !== ''
      || nextDraft.model !== ''
      || nextDraft.effort !== ''
      || nextDraft.modelConfigId !== ''
      || nextDraft.effortConfigId !== ''
      || nextDraft.timeoutMsText !== ''
      || nextDraft.teardownMode !== 'kill'
      || nextDraft.autoLoad
    setShowAdvanced(nextDraft.presetMode !== undefined || (mode === 'edit' && hasAdvanced))
  }, [open, mode, editingProfile, initialPreset, existingIds])

  const methodOptions = useMemo<readonly SegmentedControlOption<EditorMethod>[]>(() => [
    { value: 'form', label: t('editorMethodForm') },
    { value: 'json', label: t('editorMethodJson') },
  ], [t])

  const permissionOptions = usePermissionOptions(t)

  const teardownOptions = useMemo<readonly SegmentedControlOption<TeardownMode>[]>(() => [
    { value: 'kill', label: t('teardownKill') },
    { value: 'detach', label: t('teardownDetach') },
  ], [t])

  if (!open) return null

  const activePreset = presets.find(p => p.id === (draft.presetId ?? draft.id))
  const lockedId = mode === 'edit' ? editingProfile?.id : undefined

  const parsed = json === undefined ? undefined
    : parseJsonDefinition(json.text, existingIds, mode, lockedId, draft.presetId, t)

  const readForm = (source: AgentEditorDraft, purpose: 'edit' | 'save') => {
    const result = parseFormDraft(source, t, { existingIds, mode, requireRequired: purpose === 'save' })
    if (result.ok) return result.value
    if (result.field && result.field !== 'id' && result.field !== 'command') setShowAdvanced(true)
    setError(prev => ({ ...result, seq: (prev?.seq ?? 0) + 1 }))
    return undefined
  }

  const openJson = (source: AgentEditorDraft): void => {
    const input = readForm(source, 'edit')
    if (input) setJson({ text: profileJson(input, 'edit') })
  }

  const applyTemplate = (preset: AcpPresetView | undefined): void => {
    const next = preset === undefined
      ? emptyAgentDraft()
      : draftFromPreset(preset, existingIds, lockedId)
    setDraft(next)
    setError(undefined)
    if (json) openJson(next)
    if (preset !== undefined && (preset.presetMode !== undefined || Object.keys(preset.sessionOptions).length > 0)) {
      setShowAdvanced(true)
    }
  }

  const switchMethod = (next: EditorMethod): void => {
    if (next === method) return
    setError(undefined)
    if (!parsed) {
      openJson(draft)
      return
    }
    if (parsed.ok) {
      setDraft(parsed.value.draft)
      setJson(undefined)
      return
    }
    const roundTrip = parseJsonDefinition(json!.text, existingIds, mode, lockedId, draft.presetId, t, {
      allowBlankRequired: true,
    })
    if (roundTrip.ok) {
      setDraft(roundTrip.value.draft)
      setJson(undefined)
      return
    }
    setError(prev => ({ message: parsed.message, seq: (prev?.seq ?? 0) + 1 }))
  }

  // Live preview of the exact launch command and extra env keys before saving.
  const previewSource = (() => {
    if (parsed) {
      const input = parsed.ok ? parsed.value.input : undefined
      return {
        command: input?.command ?? '',
        args: input?.args ?? [],
        envKeys: Object.keys(input?.env ?? {}),
        mcpSummary: summarizeMcpServers(input?.mcpServers ?? []),
      }
    }
    const envParsed = parseKvLines(draft.envText, false)
    const mcpParsed = parseMcpServersText(draft.mcpServersText)
    return {
      command: draft.command,
      args: draftArgs(draft),
      envKeys: envParsed.ok ? Object.keys(envParsed.record) : [],
      mcpSummary: mcpParsed.ok ? summarizeMcpServers(mcpParsed.value) : [],
    }
  })()

  const handleSubmit = async (): Promise<void> => {
    if (saving) return
    setError(undefined)
    if (parsed && !parsed.ok) {
      setError(parsed)
      return
    }
    const payload = parsed ? parsed.value.input : readForm(draft, 'save')
    if (payload && !(await onSave(payload))) setError({ message: t('errSaveFailed') })
  }

  const handleCopyJson = async (): Promise<void> => {
    if (!json || !parsed || json.copy === 'pending') return
    if (!parsed.ok) {
      setError(parsed)
      return
    }
    setError(undefined)
    const pending = { text: json.text, copy: 'pending' } as const
    setJson(pending)
    const copied = await writeClipboard(profileJson(parsed.value.input, 'share')).catch(() => false)
    // Only show feedback if this draft is still waiting for this write.
    setJson(current => current === pending ? { text: pending.text, copy: copied ? 'copied' : 'failed' } : current)
  }

  const title = mode === 'edit' ? t('editorEditTitle') : t('editorAddTitle')
  const invalidJson = parsed?.ok === false && error !== undefined
  const jsonAlert = error?.message ?? (json?.copy === 'failed' ? t('errCopyFailed') : undefined)

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      closeLabel={t('cancel')}
      footer={(
        <div className="acp-editor-footer">
          <div className="acp-editor-footer-left">
            {mode === 'edit' && editingProfile?.source === 'baseline' && editingProfile.edited && onRestoreBaseline !== undefined && (
              <Button
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => { void onRestoreBaseline(editingProfile.id) }}
              >
                {t('editorRestoreBaseline')}
              </Button>
            )}
            {mode === 'edit' && activePreset !== undefined && (
              <Button
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => applyTemplate(activePreset)}
              >
                {t('editorRestoreTemplate')}
              </Button>
            )}
          </div>
          <div className="acp-editor-footer-right">
            <Button variant="outline" size="sm" disabled={saving} onClick={onClose}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={saving}
              onClick={() => { void handleSubmit() }}
            >
              {mode === 'edit' ? t('saveAgent') : t('createAgent')}
            </Button>
          </div>
        </div>
      )}
    >
      <div className="acp-editor-body" data-acp-agent-editor={mode}>
        {mode === 'add' && presets.length > 0 && (
          <div className="acp-editor-section">
            <span className="acp-editor-label">{t('editorTemplatesLabel')}</span>
            <div className="acp-editor-template-row" data-acp-editor-templates="">
              {presets.map(preset => (
                <Button
                  key={preset.id}
                  variant={draft.presetId === preset.id ? 'primary' : 'outline'}
                  size="sm"
                  disabled={saving}
                  onClick={() => applyTemplate(preset)}
                >
                  {preset.label}
                </Button>
              ))}
              <Button
                variant={draft.presetId === undefined ? 'primary' : 'outline'}
                size="sm"
                disabled={saving}
                onClick={() => applyTemplate(undefined)}
              >
                {t('editorBlankTemplate')}
              </Button>
            </div>
            {activePreset !== undefined && (
              <p className="acp-editor-hint">{t(loginHintKeyOf(activePreset.loginHintKey))}</p>
            )}
          </div>
        )}

        <div className="acp-editor-method-row">
          <span className="acp-editor-label">{t('editorMethodLabel')}</span>
          <SegmentedControl
            id={`${baseId}-method`}
            label={t('editorMethodLabel')}
            value={method}
            options={methodOptions}
            disabled={saving}
            onChange={switchMethod}
          />
        </div>

        {json === undefined ? (
          <div className="acp-editor-form">
            <div className="acp-editor-grid">
              <EditorField
                id={`${baseId}-id`}
                label={t('fieldId')}
                hint={t('fieldIdHint')}
                error={error?.field === 'id' ? error.message : undefined}
                errorSeq={error?.seq}
              >
                <Input
                  id={`${baseId}-id`}
                  aria-label={t('fieldId')}
                  aria-invalid={error?.field === 'id' || undefined}
                  aria-describedby={error?.field === 'id' ? `${baseId}-id-error` : undefined}
                  value={draft.id}
                  placeholder="codex"
                  disabled={saving || mode === 'edit'}
                  onChange={event => {
                    setDraft(prev => ({ ...prev, id: event.target.value }))
                    setError(undefined)
                  }}
                />
              </EditorField>

              <EditorField id={`${baseId}-label`} label={t('fieldLabel')}>
                <Input
                  id={`${baseId}-label`}
                  aria-label={t('fieldLabel')}
                  value={draft.label}
                  placeholder="Codex"
                  disabled={saving}
                  onChange={event => {
                    setDraft(prev => ({ ...prev, label: event.target.value }))
                    setError(undefined)
                  }}
                />
              </EditorField>
            </div>

            <EditorField
              id={`${baseId}-cmd`}
              label={t('fieldCommand')}
              error={error?.field === 'command' ? error.message : undefined}
              errorSeq={error?.seq}
            >
              <Input
                id={`${baseId}-cmd`}
                aria-label={t('fieldCommand')}
                aria-invalid={error?.field === 'command' || undefined}
                aria-describedby={error?.field === 'command' ? `${baseId}-cmd-error` : undefined}
                value={draft.command}
                placeholder="npx"
                disabled={saving}
                onChange={event => {
                  setDraft(prev => ({ ...prev, command: event.target.value }))
                  setError(undefined)
                }}
              />
            </EditorField>

            <EditorField id={`${baseId}-args`} label={t('fieldArgs')}>
              <textarea
                id={`${baseId}-args`}
                className="acp-editor-textarea"
                rows={2}
                aria-label={t('fieldArgs')}
                value={typeof draft.args === 'string' ? draft.args : draft.args.join('\n')}
                placeholder={'-y\n@agentclientprotocol/codex-acp'}
                disabled={saving}
                onChange={event => {
                  setDraft(prev => ({ ...prev, args: event.target.value }))
                  setError(undefined)
                }}
              />
            </EditorField>

            <EditorSegmentRow
              id={`${baseId}-delegation`}
              label={t('delegationPermLabel')}
              value={draft.permission}
              options={permissionOptions}
              disabled={saving}
              onChange={next => setDraft(prev => ({ ...prev, permission: next }))}
            />

            <EditorSegmentRow
              id={`${baseId}-session-perm`}
              label={t('sessionPermLabel')}
              value={draft.sessionPermission}
              options={permissionOptions}
              disabled={saving}
              onChange={next => setDraft(prev => ({ ...prev, sessionPermission: next }))}
            />
            <p className="acp-editor-hint">{t('permAskHint')}</p>

            <button
              type="button"
              className="acp-editor-advanced-toggle"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced(prev => !prev)}
            >
              <IconChevronRightOutlineRegular
                size={12}
                className={showAdvanced ? 'acp-editor-chevron acp-editor-chevron-open' : 'acp-editor-chevron'}
              />
              <span>{t('fieldAdvancedToggle')}</span>
            </button>

            {showAdvanced && (
              <div className="acp-editor-advanced">
                <EditorField
                  id={`${baseId}-opts`}
                  label={t('fieldSessionOptions')}
                  error={error?.field === 'opts' ? error.message : undefined}
                  errorSeq={error?.seq}
                  {...draft.presetMode === undefined ? {} : { hint: t('presetModeHint', { mode: draft.presetMode }) }}
                >
                  <textarea
                    id={`${baseId}-opts`}
                    className="acp-editor-textarea"
                    rows={2}
                    aria-label={t('fieldSessionOptions')}
                    value={draft.sessionOptionsText}
                    placeholder={`mode=${draft.presetMode ?? 'auto'}`}
                    disabled={saving}
                    onChange={event => {
                      setDraft(prev => ({ ...prev, sessionOptionsText: event.target.value }))
                      setError(undefined)
                    }}
                  />
                </EditorField>

                <EditorField
                  id={`${baseId}-mcp`}
                  label={t('fieldMcpServers')}
                  hint={t('fieldMcpServersHint')}
                  error={error?.field === 'mcp' ? error.message : undefined}
                  errorSeq={error?.seq}
                >
                  <textarea
                    id={`${baseId}-mcp`}
                    className="acp-editor-textarea"
                    rows={4}
                    aria-label={t('fieldMcpServers')}
                    value={draft.mcpServersText}
                    placeholder={'[\n  { "type": "http", "name": "docs", "url": "https://mcp.example.com" }\n]'}
                    disabled={saving}
                    onChange={event => {
                      setDraft(prev => ({ ...prev, mcpServersText: event.target.value }))
                      setError(undefined)
                    }}
                  />
                </EditorField>

                <EditorField
                  id={`${baseId}-env`}
                  label={t('fieldEnv')}
                  hint={t('fieldEnvHint')}
                  error={error?.field === 'env' ? error.message : undefined}
                  errorSeq={error?.seq}
                >
                  <textarea
                    id={`${baseId}-env`}
                    className="acp-editor-textarea"
                    rows={2}
                    aria-label={t('fieldEnv')}
                    value={draft.envText}
                    placeholder="KEY=VALUE"
                    disabled={saving}
                    onChange={event => {
                      setDraft(prev => ({ ...prev, envText: event.target.value }))
                      setError(undefined)
                    }}
                  />
                </EditorField>

                <div className="acp-editor-grid">
                  <EditorField id={`${baseId}-model`} label={t('fieldModel')}>
                    <Input
                      id={`${baseId}-model`}
                      aria-label={t('fieldModel')}
                      value={draft.model}
                      disabled={saving}
                      onChange={event => setDraft(prev => ({ ...prev, model: event.target.value }))}
                    />
                  </EditorField>
                  <EditorField id={`${baseId}-effort`} label={t('fieldEffort')}>
                    <Input
                      id={`${baseId}-effort`}
                      aria-label={t('fieldEffort')}
                      value={draft.effort}
                      disabled={saving}
                      onChange={event => setDraft(prev => ({ ...prev, effort: event.target.value }))}
                    />
                  </EditorField>
                </div>

                <EditorSegmentRow
                  id={`${baseId}-teardown`}
                  label={t('fieldTeardown')}
                  value={draft.teardownMode}
                  options={teardownOptions}
                  disabled={saving}
                  onChange={next => setDraft(prev => ({ ...prev, teardownMode: next }))}
                />

                <div className="acp-editor-field">
                  <div className="acp-editor-inline-row">
                    <span className="acp-editor-label">{t('fieldAutoLoad')}</span>
                    <Switch
                      checked={draft.autoLoad}
                      label={t('fieldAutoLoad')}
                      describedBy={`${baseId}-autoload-hint`}
                      disabled={saving}
                      onChange={next => setDraft(prev => ({ ...prev, autoLoad: next }))}
                    />
                  </div>
                  <span id={`${baseId}-autoload-hint`} className="acp-editor-hint">{t('fieldAutoLoadHint')}</span>
                </div>

                <div className="acp-editor-grid">
                  <EditorField
                    id={`${baseId}-timeout`}
                    label={t('fieldTimeoutMs')}
                    error={error?.field === 'timeout' ? error.message : undefined}
                    errorSeq={error?.seq}
                  >
                    <Input
                      id={`${baseId}-timeout`}
                      aria-label={t('fieldTimeoutMs')}
                      inputMode="numeric"
                      value={draft.timeoutMsText}
                      placeholder="0"
                      disabled={saving}
                      onChange={event => {
                        setDraft(prev => ({ ...prev, timeoutMsText: event.target.value }))
                        setError(undefined)
                      }}
                    />
                  </EditorField>
                  <EditorField id={`${baseId}-model-id`} label={t('fieldModelConfigId')}>
                    <Input
                      id={`${baseId}-model-id`}
                      aria-label={t('fieldModelConfigId')}
                      value={draft.modelConfigId}
                      disabled={saving}
                      onChange={event => setDraft(prev => ({ ...prev, modelConfigId: event.target.value }))}
                    />
                  </EditorField>
                </div>

                <EditorField id={`${baseId}-effort-id`} label={t('fieldEffortConfigId')}>
                  <Input
                    id={`${baseId}-effort-id`}
                    aria-label={t('fieldEffortConfigId')}
                    value={draft.effortConfigId}
                    disabled={saving}
                    onChange={event => setDraft(prev => ({ ...prev, effortConfigId: event.target.value }))}
                  />
                </EditorField>
              </div>
            )}
          </div>
        ) : (
          <div className="acp-editor-json-wrap">
            <div className="acp-editor-json-head">
              <label className="acp-editor-label" htmlFor={`${baseId}-json`}>{t('jsonEditorLabel')}</label>
              <Button
                variant="ghost"
                size="sm"
                disabled={saving || json.copy === 'pending'}
                onClick={() => { void handleCopyJson() }}
              >
                {json.copy === 'copied' ? t('jsonCopied') : t('jsonCopy')}
              </Button>
            </div>
            {jsonAlert && (
              <p id={`${baseId}-json-error`} className="knobs-feedback" role="alert">{jsonAlert}</p>
            )}
            <textarea
              id={`${baseId}-json`}
              className="acp-editor-textarea acp-editor-json-textarea"
              rows={11}
              aria-label={t('jsonEditorLabel')}
              aria-invalid={invalidJson || undefined}
              aria-describedby={invalidJson ? `${baseId}-json-error` : undefined}
              value={json.text}
              disabled={saving}
              onChange={event => {
                setJson({ text: event.target.value })
                setError(undefined)
              }}
            />
            {json.copy === 'copied' && <span className="acp-editor-hint">{t('jsonEnvOmitted')}</span>}
          </div>
        )}

        {!json && error && !error.field && (
          <p className="knobs-feedback" role="alert">{error.message}</p>
        )}

        <div className="acp-editor-preview" data-acp-command-preview="">
          <span className="acp-editor-label">{t('commandPreviewLabel')}</span>
          <CommandText
            className="acp-editor-preview-cmd"
            label={t('commandPreviewLabel')}
            text={formatCommandPreview(previewSource.command, previewSource.args)}
          />
          {previewSource.envKeys.length > 0 && (
            <span className="acp-editor-hint">
              {`${t('commandPreviewEnv')}: ${previewSource.envKeys.join(', ')}`}
            </span>
          )}
          {previewSource.mcpSummary.length > 0 && (
            <span className="acp-editor-hint">
              {`${t('commandPreviewMcp')}: ${previewSource.mcpSummary.join('; ')}`}
            </span>
          )}
          <span className="acp-editor-hint">{t('commandPreviewNote')}</span>
        </div>
      </div>
    </Modal>
  )
}
