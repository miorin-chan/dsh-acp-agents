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

import { useEffect, useId, useMemo, useState } from 'react'
import {
  Button,
  CommandText,
  IconChevronRightOutlineRegular,
  Input,
  Modal,
  SegmentedControl,
  writeClipboard,
  type SegmentedControlOption,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { PermissionPolicy, SessionPermissionPolicy, TeardownMode } from '../lib/config.js'
import type { AcpPresetLoginHintKey } from '../lib/presets.js'
import type {
  AcpConfigValue,
  AcpMcpServerConfig,
  AcpPresetView,
  AcpProfileDefinitionInput,
  AcpProfileDefinitionView,
  AcpProfileSettingsView,
} from '../lib/session-protocol.js'
import type { SETTINGS_NS } from './settings-locales.js'

const PROFILE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/u
const MAX_TIMER_DELAY_MS = 2_147_483_647
const ALLOWED_JSON_KEYS = new Set([
  'id',
  'label',
  'command',
  'args',
  'env',
  'sessionOptions',
  'mcpServers',
  'permission',
  'sessionPermission',
  'model',
  'effort',
  'modelConfigId',
  'effortConfigId',
  'timeoutMs',
  'idleTimeoutMs',
  'teardownMode',
])

export type EditorMethod = 'form' | 'json'

/** Editable draft shared by the stdio form and JSON tabs. */
export interface AgentEditorDraft {
  readonly id: string
  readonly label: string
  readonly command: string
  readonly argsText: string
  readonly envText: string
  readonly sessionOptionsText: string
  readonly mcpServersText: string
  readonly permission: PermissionPolicy
  readonly sessionPermission: SessionPermissionPolicy
  readonly model: string
  readonly effort: string
  readonly modelConfigId: string
  readonly effortConfigId: string
  readonly timeoutMsText: string
  readonly idleTimeoutMs?: number
  readonly teardownMode: TeardownMode
  readonly presetId?: string
}

type SettingsT = PropsLocale<typeof SETTINGS_NS>['t']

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

function parseSessionOptionsLines(
  text: string,
): { readonly ok: true; readonly record: Record<string, AcpConfigValue> } | { readonly ok: false; readonly reason: 'format' | 'emptyValue' } {
  const out: Record<string, AcpConfigValue> = {}
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') continue
    const eq = line.indexOf('=')
    if (eq <= 0) return { ok: false, reason: 'format' }
    const key = line.slice(0, eq).trim()
    const rawVal = line.slice(eq + 1).trim()
    if (key === '') return { ok: false, reason: 'format' }
    if (rawVal === '') return { ok: false, reason: 'emptyValue' }
    if (rawVal === 'true') {
      out[key] = true
    } else if (rawVal === 'false') {
      out[key] = false
    } else if (rawVal.startsWith('"') && rawVal.endsWith('"')) {
      try {
        const unquoted = JSON.parse(rawVal) as unknown
        if (typeof unquoted !== 'string' || unquoted.trim() === '') return { ok: false, reason: 'emptyValue' }
        out[key] = unquoted
      } catch {
        out[key] = rawVal
      }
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

function parsePairsField(value: unknown): Record<string, string> | null {
  if (value === undefined) return {}
  if (Array.isArray(value)) {
    const out: Record<string, string> = {}
    for (const item of value) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return null
      const obj = item as Record<string, unknown>
      if (typeof obj.name !== 'string' || obj.name.trim() === '' || typeof obj.value !== 'string') return null
      out[obj.name] = obj.value
    }
    return out
  }
  if (typeof value !== 'object' || value === null) return null
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== 'string') return null
    out[k] = v
  }
  return out
}

/** Validate an array of ACP v1 stable MCP server entries in the browser. */
export function parseMcpServersValue(raw: unknown): ValidationResult<readonly AcpMcpServerConfig[]> {
  if (!Array.isArray(raw)) return { ok: false, message: 'must be an array' }
  const seen = new Set<string>()
  const parsed: AcpMcpServerConfig[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, message: 'entry must be an object' }
    }
    const obj = item as Record<string, unknown>
    const rawType = obj.type === undefined ? 'stdio' : obj.type
    if (rawType !== 'stdio' && rawType !== 'http' && rawType !== 'sse') {
      return { ok: false, message: `unsupported transport "${String(rawType)}"` }
    }
    const name = typeof obj.name === 'string' ? obj.name.trim() : ''
    if (name === '') return { ok: false, message: 'server name is required' }
    if (seen.has(name)) return { ok: false, message: `duplicate server name "${name}"` }
    seen.add(name)
    if (rawType === 'stdio') {
      for (const k of Object.keys(obj)) {
        if (!['type', 'name', 'command', 'args', 'env'].includes(k)) return { ok: false, message: `unknown field "${k}"` }
      }
      const command = typeof obj.command === 'string' ? obj.command.trim() : ''
      if (command === '') return { ok: false, message: `command is required for "${name}"` }
      const args = obj.args === undefined ? [] : obj.args
      if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string')) {
        return { ok: false, message: `args must be strings for "${name}"` }
      }
      const env = parsePairsField(obj.env)
      if (env === null) return { ok: false, message: `invalid env for "${name}"` }
      parsed.push({ type: 'stdio', name, command, args: [...args], env })
    } else {
      for (const k of Object.keys(obj)) {
        if (!['type', 'name', 'url', 'headers'].includes(k)) return { ok: false, message: `unknown field "${k}"` }
      }
      const urlRaw = typeof obj.url === 'string' ? obj.url.trim() : ''
      let validUrl = false
      try {
        const u = new URL(urlRaw)
        validUrl = u.protocol === 'http:' || u.protocol === 'https:'
      } catch {
        validUrl = false
      }
      if (!validUrl) return { ok: false, message: `invalid http(s) url for "${name}"` }
      const headers = parsePairsField(obj.headers)
      if (headers === null) return { ok: false, message: `invalid headers for "${name}"` }
      parsed.push({ type: rawType, name, url: urlRaw, headers })
    }
  }
  return { ok: true, value: parsed }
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
  return parseMcpServersValue(raw)
}

function summarizeMcpServers(servers: readonly AcpMcpServerConfig[]): readonly string[] {
  return servers.map(server =>
    server.type === 'stdio'
      ? `${server.name} (stdio: ${formatCommandPreview(server.command, server.args)})`
      : `${server.name} (${server.type}: ${server.url})`,
  )
}

function parseLinesArray(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line !== '')
}

function parseKvLines(
  text: string,
  requireNonEmptyValue: boolean,
): { readonly ok: true; readonly record: Record<string, string> } | { readonly ok: false; readonly reason: 'format' | 'emptyValue' } {
  const out: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') continue
    const eq = line.indexOf('=')
    if (eq <= 0) return { ok: false, reason: 'format' }
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1)
    if (key === '') return { ok: false, reason: 'format' }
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
    argsText: '',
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
  return {
    id,
    label,
    command: preset.command,
    argsText: preset.args.join('\n'),
    envText: recordToLines(preset.env),
    sessionOptionsText: sessionOptionsToLines(preset.sessionOptions),
    mcpServersText: mcpServersToText(preset.mcpServers),
    permission: preset.permission,
    sessionPermission: preset.sessionPermission ?? 'ask',
    model: preset.model ?? '',
    effort: preset.effort ?? '',
    modelConfigId: preset.modelConfigId ?? '',
    effortConfigId: preset.effortConfigId ?? '',
    timeoutMsText: preset.timeoutMs !== undefined ? String(preset.timeoutMs) : '',
    ...preset.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: preset.idleTimeoutMs },
    teardownMode: preset.teardownMode ?? 'kill',
    presetId: preset.id,
  }
}

/** Convert an existing profile definition into an editable draft. */
export function draftFromDefinition(
  definition: AcpProfileDefinitionView,
  presetId?: string,
): AgentEditorDraft {
  return {
    id: definition.id,
    label: definition.label,
    command: definition.command,
    argsText: definition.args.join('\n'),
    envText: recordToLines(definition.env),
    sessionOptionsText: sessionOptionsToLines(definition.sessionOptions),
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
    ...presetId === undefined ? {} : { presetId },
  }
}

/** Build a clean JSON string representing the draft (optionally omitting `env` and MCP secrets for safe sharing). */
export function draftToJson(draft: AgentEditorDraft, options?: { readonly omitEnv?: boolean }): string {
  const args = parseLinesArray(draft.argsText)
  const envParsed = parseKvLines(draft.envText, false)
  const optParsed = parseSessionOptionsLines(draft.sessionOptionsText)
  const mcpParsed = parseMcpServersText(draft.mcpServersText)
  const obj: Record<string, unknown> = {
    id: draft.id.trim(),
    label: draft.label.trim() || draft.id.trim(),
    command: draft.command.trim(),
    args,
    permission: draft.permission,
  }
  if (draft.sessionPermission !== 'ask') obj.sessionPermission = draft.sessionPermission
  if (optParsed.ok && Object.keys(optParsed.record).length > 0) obj.sessionOptions = optParsed.record
  if (mcpParsed.ok && mcpParsed.value.length > 0) {
    obj.mcpServers = options?.omitEnv === true
      ? mcpParsed.value.map(redactMcpServer)
      : mcpParsed.value
  }
  if (!options?.omitEnv && envParsed.ok && Object.keys(envParsed.record).length > 0) obj.env = envParsed.record
  if (draft.model.trim() !== '') obj.model = draft.model.trim()
  if (draft.effort.trim() !== '') obj.effort = draft.effort.trim()
  if (draft.modelConfigId.trim() !== '') obj.modelConfigId = draft.modelConfigId.trim()
  if (draft.effortConfigId.trim() !== '') obj.effortConfigId = draft.effortConfigId.trim()
  const timeoutTrimmed = draft.timeoutMsText.trim()
  if (timeoutTrimmed !== '') {
    const parsedTimeout = Number(timeoutTrimmed)
    if (Number.isSafeInteger(parsedTimeout) && parsedTimeout >= 0) obj.timeoutMs = parsedTimeout
  }
  if (draft.idleTimeoutMs !== undefined) obj.idleTimeoutMs = draft.idleTimeoutMs
  if (draft.teardownMode !== 'kill') obj.teardownMode = draft.teardownMode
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

/** Validate the form draft and convert it into a Host `upsertProfile` payload. */
export function validateFormDraft(
  draft: AgentEditorDraft,
  existingIds: ReadonlySet<string>,
  mode: 'add' | 'edit',
  t: SettingsT,
): ValidationResult<AcpProfileDefinitionInput> {
  const id = draft.id.trim()
  if (!PROFILE_ID_RE.test(id)) return { ok: false, message: t('errIdRequired') }
  if (mode === 'add' && existingIds.has(id)) return { ok: false, message: t('errIdDuplicate') }
  const command = draft.command.trim()
  if (command === '') return { ok: false, message: t('errCommandRequired') }

  const envParsed = parseKvLines(draft.envText, false)
  if (!envParsed.ok) return { ok: false, message: t('errKvFormat') }

  const optParsed = parseSessionOptionsLines(draft.sessionOptionsText)
  if (!optParsed.ok) {
    return {
      ok: false,
      message: optParsed.reason === 'emptyValue' ? t('errSessionOptionValue') : t('errKvFormat'),
    }
  }

  const mcpParsed = parseMcpServersText(draft.mcpServersText)
  if (!mcpParsed.ok) {
    return { ok: false, message: `${t('errMcpInvalid')} (${mcpParsed.message})` }
  }

  let timeoutMs: number | undefined
  const timeoutTrimmed = draft.timeoutMsText.trim()
  if (timeoutTrimmed !== '') {
    const parsed = Number(timeoutTrimmed)
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return { ok: false, message: t('errTimeoutInvalid') }
    }
    timeoutMs = parsed
  }

  const label = draft.label.trim() || id
  const args = parseLinesArray(draft.argsText)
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
      ...draft.presetId === undefined ? {} : { presetId: draft.presetId },
    },
  }
}

/** Parse and validate raw JSON text into a draft + Host `upsertProfile` payload. */
export function parseJsonDefinition(
  rawText: string,
  existingIds: ReadonlySet<string>,
  mode: 'add' | 'edit',
  lockedId: string | undefined,
  presetId: string | undefined,
  t: SettingsT,
): ValidationResult<{ readonly draft: AgentEditorDraft; readonly input: AcpProfileDefinitionInput }> {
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
    if (!ALLOWED_JSON_KEYS.has(key)) {
      return { ok: false, message: `${t('errJsonInvalid')} (${key})` }
    }
  }
  const id = typeof obj.id === 'string' ? obj.id.trim() : ''
  if (!PROFILE_ID_RE.test(id)) return { ok: false, message: t('errIdRequired') }
  if (mode === 'edit' && lockedId !== undefined && id !== lockedId) {
    return { ok: false, message: `${t('errJsonInvalid')} (id must remain "${lockedId}")` }
  }
  if (mode === 'add' && existingIds.has(id)) return { ok: false, message: t('errIdDuplicate') }

  const command = typeof obj.command === 'string' ? obj.command.trim() : ''
  if (command === '') return { ok: false, message: t('errCommandRequired') }

  if (obj.label !== undefined && (typeof obj.label !== 'string' || obj.label.trim() === '')) {
    return { ok: false, message: `${t('errJsonInvalid')} (label)` }
  }
  const label = typeof obj.label === 'string' ? obj.label.trim() : id

  let args: string[] = []
  if (obj.args !== undefined) {
    if (!Array.isArray(obj.args) || !obj.args.every(item => typeof item === 'string')) {
      return { ok: false, message: `${t('errJsonInvalid')} (args)` }
    }
    args = [...obj.args]
  }

  const env: Record<string, string> = {}
  if (obj.env !== undefined) {
    if (typeof obj.env !== 'object' || obj.env === null || Array.isArray(obj.env)) {
      return { ok: false, message: `${t('errJsonInvalid')} (env)` }
    }
    for (const [k, v] of Object.entries(obj.env as Record<string, unknown>)) {
      if (typeof v !== 'string') return { ok: false, message: `${t('errJsonInvalid')} (env.${k})` }
      env[k] = v
    }
  }

  const sessionOptions: Record<string, AcpConfigValue> = {}
  if (obj.sessionOptions !== undefined) {
    if (typeof obj.sessionOptions !== 'object' || obj.sessionOptions === null || Array.isArray(obj.sessionOptions)) {
      return { ok: false, message: `${t('errJsonInvalid')} (sessionOptions)` }
    }
    for (const [k, v] of Object.entries(obj.sessionOptions as Record<string, unknown>)) {
      if (typeof v === 'boolean') {
        if (k.trim() === '') return { ok: false, message: `${t('errJsonInvalid')} (sessionOptions.${k})` }
        sessionOptions[k] = v
        continue
      }
      if (k.trim() === '' || typeof v !== 'string' || v.trim() === '') {
        return { ok: false, message: `${t('errJsonInvalid')} (sessionOptions.${k})` }
      }
      sessionOptions[k] = v
    }
  }

  let mcpServers: readonly AcpMcpServerConfig[] | undefined
  if (obj.mcpServers !== undefined) {
    const parsedMcp = parseMcpServersValue(obj.mcpServers)
    if (!parsedMcp.ok) {
      return { ok: false, message: `${t('errMcpInvalid')} (${parsedMcp.message})` }
    }
    mcpServers = parsedMcp.value
  }

  const permissionVal = obj.permission ?? 'reject'
  if (permissionVal !== 'reject' && permissionVal !== 'allow') {
    return { ok: false, message: `${t('errJsonInvalid')} (permission)` }
  }
  const sessionPermVal = obj.sessionPermission
  if (sessionPermVal !== undefined && sessionPermVal !== 'ask' && sessionPermVal !== 'allow' && sessionPermVal !== 'reject') {
    return { ok: false, message: `${t('errJsonInvalid')} (sessionPermission)` }
  }
  const teardownVal = obj.teardownMode
  if (teardownVal !== undefined && teardownVal !== 'kill' && teardownVal !== 'detach') {
    return { ok: false, message: `${t('errJsonInvalid')} (teardownMode)` }
  }
  const readOptStr = (field: string): string | undefined | null => {
    const val = obj[field]
    if (val === undefined) return undefined
    if (typeof val !== 'string' || val.trim() === '') return null
    return val.trim()
  }
  const model = readOptStr('model')
  const effort = readOptStr('effort')
  const modelConfigId = readOptStr('modelConfigId')
  const effortConfigId = readOptStr('effortConfigId')
  if (model === null || effort === null || modelConfigId === null || effortConfigId === null) {
    return { ok: false, message: t('errJsonInvalid') }
  }
  let timeoutMs: number | undefined
  if (obj.timeoutMs !== undefined) {
    if (typeof obj.timeoutMs !== 'number' || !Number.isSafeInteger(obj.timeoutMs) || obj.timeoutMs < 0) {
      return { ok: false, message: t('errTimeoutInvalid') }
    }
    timeoutMs = obj.timeoutMs
  }
  let idleTimeoutMs: number | undefined
  if (obj.idleTimeoutMs !== undefined) {
    if (
      typeof obj.idleTimeoutMs !== 'number'
      || !Number.isSafeInteger(obj.idleTimeoutMs)
      || obj.idleTimeoutMs < 0
      || obj.idleTimeoutMs > MAX_TIMER_DELAY_MS
    ) {
      return { ok: false, message: `${t('errJsonInvalid')} (idleTimeoutMs)` }
    }
    idleTimeoutMs = obj.idleTimeoutMs
  }

  const input: AcpProfileDefinitionInput = {
    id,
    label,
    command,
    args,
    env,
    sessionOptions,
    ...mcpServers === undefined || mcpServers.length === 0 ? {} : { mcpServers },
    permission: permissionVal,
    ...sessionPermVal === undefined || sessionPermVal === 'ask' ? {} : { sessionPermission: sessionPermVal },
    ...model === undefined ? {} : { model },
    ...effort === undefined ? {} : { effort },
    ...modelConfigId === undefined ? {} : { modelConfigId },
    ...effortConfigId === undefined ? {} : { effortConfigId },
    ...timeoutMs === undefined ? {} : { timeoutMs },
    ...idleTimeoutMs === undefined ? {} : { idleTimeoutMs },
    ...teardownVal === undefined || teardownVal === 'kill' ? {} : { teardownMode: teardownVal },
    ...presetId === undefined ? {} : { presetId },
  }
  const draft = draftFromDefinition({
    id,
    label,
    command,
    args,
    env,
    sessionOptions,
    ...mcpServers === undefined || mcpServers.length === 0 ? {} : { mcpServers },
    permission: permissionVal,
    ...sessionPermVal === undefined ? {} : { sessionPermission: sessionPermVal },
    ...model === undefined ? {} : { model },
    ...effort === undefined ? {} : { effort },
    ...modelConfigId === undefined ? {} : { modelConfigId },
    ...effortConfigId === undefined ? {} : { effortConfigId },
    ...timeoutMs === undefined ? {} : { timeoutMs },
    ...idleTimeoutMs === undefined ? {} : { idleTimeoutMs },
    ...teardownVal === undefined ? {} : { teardownMode: teardownVal },
  }, presetId)
  return { ok: true, value: { draft, input } }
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
  const [method, setMethod] = useState<EditorMethod>('form')
  const [draft, setDraft] = useState<AgentEditorDraft>(emptyAgentDraft)
  const [jsonText, setJsonText] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [copiedJson, setCopiedJson] = useState(false)

  useEffect(() => {
    if (!open) return
    const nextDraft = mode === 'edit' && editingProfile !== undefined
      ? draftFromDefinition(editingProfile.definition, editingProfile.presetId)
      : initialPreset !== undefined
        ? draftFromPreset(initialPreset, existingIds)
        : emptyAgentDraft()
    setDraft(nextDraft)
    setJsonText(draftToJson(nextDraft))
    setMethod('form')
    setError(undefined)
    setCopiedJson(false)
    const hasAdvanced = nextDraft.envText !== ''
      || nextDraft.sessionOptionsText !== ''
      || nextDraft.mcpServersText !== ''
      || nextDraft.model !== ''
      || nextDraft.effort !== ''
      || nextDraft.modelConfigId !== ''
      || nextDraft.effortConfigId !== ''
      || nextDraft.timeoutMsText !== ''
      || nextDraft.teardownMode !== 'kill'
    setShowAdvanced(mode === 'edit' && hasAdvanced)
  }, [open, mode, editingProfile, initialPreset, existingIds])

  const methodOptions = useMemo<readonly SegmentedControlOption<EditorMethod>[]>(() => [
    { value: 'form', label: t('editorMethodForm') },
    { value: 'json', label: t('editorMethodJson') },
  ], [t])

  const delegationOptions = useMemo<readonly SegmentedControlOption<PermissionPolicy>[]>(() => [
    { value: 'reject', label: t('permReject') },
    { value: 'allow', label: t('permAllow') },
  ], [t])

  const sessionPermOptions = useMemo<readonly SegmentedControlOption<SessionPermissionPolicy>[]>(() => [
    { value: 'ask', label: t('permAsk') },
    { value: 'allow', label: t('permAllow') },
    { value: 'reject', label: t('permReject') },
  ], [t])

  const teardownOptions = useMemo<readonly SegmentedControlOption<TeardownMode>[]>(() => [
    { value: 'kill', label: t('teardownKill') },
    { value: 'detach', label: t('teardownDetach') },
  ], [t])

  if (!open) return null

  const activePreset = presets.find(p => p.id === (draft.presetId ?? draft.id))
  const lockedId = mode === 'edit' ? editingProfile?.id : undefined

  const applyTemplate = (preset: AcpPresetView | undefined): void => {
    const next = preset === undefined
      ? emptyAgentDraft()
      : draftFromPreset(preset, existingIds, lockedId)
    setDraft(next)
    setJsonText(draftToJson(next))
    setError(undefined)
    if (preset !== undefined && Object.keys(preset.sessionOptions).length > 0) {
      setShowAdvanced(true)
    }
  }

  const switchMethod = (next: EditorMethod): void => {
    if (next === method) return
    setError(undefined)
    if (next === 'json') {
      setJsonText(draftToJson(draft))
      setMethod('json')
      return
    }
    const parsed = parseJsonDefinition(jsonText, existingIds, mode, lockedId, draft.presetId, t)
    if (!parsed.ok) {
      setError(parsed.message)
      return
    }
    setDraft(parsed.value.draft)
    setMethod('form')
  }

  // Live preview of the exact launch command and extra env keys before saving.
  const previewSource = (() => {
    if (method === 'json') {
      const parsed = parseJsonDefinition(jsonText, existingIds, mode, lockedId, draft.presetId, t)
      if (parsed.ok) {
        return {
          command: parsed.value.input.command,
          args: parsed.value.input.args ?? [],
          envKeys: Object.keys(parsed.value.input.env ?? {}),
          mcpSummary: summarizeMcpServers(parsed.value.input.mcpServers ?? []),
        }
      }
    }
    const envParsed = parseKvLines(draft.envText, false)
    const mcpParsed = parseMcpServersText(draft.mcpServersText)
    return {
      command: draft.command,
      args: parseLinesArray(draft.argsText),
      envKeys: envParsed.ok ? Object.keys(envParsed.record) : [],
      mcpSummary: mcpParsed.ok ? summarizeMcpServers(mcpParsed.value) : [],
    }
  })()

  const handleSubmit = async (): Promise<void> => {
    if (saving) return
    setError(undefined)
    let payload: AcpProfileDefinitionInput
    if (method === 'json') {
      const parsed = parseJsonDefinition(jsonText, existingIds, mode, lockedId, draft.presetId, t)
      if (!parsed.ok) {
        setError(parsed.message)
        return
      }
      payload = parsed.value.input
    } else {
      const validated = validateFormDraft(draft, existingIds, mode, t)
      if (!validated.ok) {
        setError(validated.message)
        return
      }
      payload = validated.value
    }
    const ok = await onSave(payload)
    if (!ok) {
      setError(t('errSaveFailed'))
    }
  }

  const handleCopyJson = async (): Promise<void> => {
    const sourceDraft = method === 'json'
      ? (() => {
          const parsed = parseJsonDefinition(jsonText, existingIds, mode, lockedId, draft.presetId, t)
          return parsed.ok ? parsed.value.draft : draft
        })()
      : draft
    const shareable = draftToJson(sourceDraft, { omitEnv: true })
    await writeClipboard(shareable).catch(() => false)
    setCopiedJson(true)
  }

  const title = mode === 'edit' ? t('editorEditTitle') : t('editorAddTitle')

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

        {method === 'form' ? (
          <div className="acp-editor-form">
            <div className="acp-editor-grid">
              <div className="acp-editor-field">
                <label className="acp-editor-label" htmlFor={`${baseId}-id`}>{t('fieldId')}</label>
                <Input
                  id={`${baseId}-id`}
                  aria-label={t('fieldId')}
                  value={draft.id}
                  placeholder="codex"
                  disabled={saving || mode === 'edit'}
                  onChange={event => {
                    setDraft(prev => ({ ...prev, id: event.target.value }))
                    setError(undefined)
                  }}
                />
                <span className="acp-editor-hint">{t('fieldIdHint')}</span>
              </div>

              <div className="acp-editor-field">
                <label className="acp-editor-label" htmlFor={`${baseId}-label`}>{t('fieldLabel')}</label>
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
              </div>
            </div>

            <div className="acp-editor-field">
              <label className="acp-editor-label" htmlFor={`${baseId}-cmd`}>{t('fieldCommand')}</label>
              <Input
                id={`${baseId}-cmd`}
                aria-label={t('fieldCommand')}
                value={draft.command}
                placeholder="npx"
                disabled={saving}
                onChange={event => {
                  setDraft(prev => ({ ...prev, command: event.target.value }))
                  setError(undefined)
                }}
              />
            </div>

            <div className="acp-editor-field">
              <label className="acp-editor-label" htmlFor={`${baseId}-args`}>{t('fieldArgs')}</label>
              <textarea
                id={`${baseId}-args`}
                className="acp-editor-textarea"
                rows={2}
                aria-label={t('fieldArgs')}
                value={draft.argsText}
                placeholder={'-y\n@agentclientprotocol/codex-acp'}
                disabled={saving}
                onChange={event => {
                  setDraft(prev => ({ ...prev, argsText: event.target.value }))
                  setError(undefined)
                }}
              />
            </div>

            <div className="acp-editor-inline-row">
              <span className="acp-editor-label">{t('delegationPermLabel')}</span>
              <SegmentedControl
                id={`${baseId}-delegation`}
                label={t('delegationPermLabel')}
                value={draft.permission}
                options={delegationOptions}
                disabled={saving}
                onChange={next => setDraft(prev => ({ ...prev, permission: next }))}
              />
            </div>

            <div className="acp-editor-inline-row">
              <span className="acp-editor-label">{t('sessionPermLabel')}</span>
              <SegmentedControl
                id={`${baseId}-session-perm`}
                label={t('sessionPermLabel')}
                value={draft.sessionPermission}
                options={sessionPermOptions}
                disabled={saving}
                onChange={next => setDraft(prev => ({ ...prev, sessionPermission: next }))}
              />
            </div>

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
                <div className="acp-editor-field">
                  <label className="acp-editor-label" htmlFor={`${baseId}-opts`}>{t('fieldSessionOptions')}</label>
                  <textarea
                    id={`${baseId}-opts`}
                    className="acp-editor-textarea"
                    rows={2}
                    aria-label={t('fieldSessionOptions')}
                    value={draft.sessionOptionsText}
                    placeholder="mode=auto"
                    disabled={saving}
                    onChange={event => {
                      setDraft(prev => ({ ...prev, sessionOptionsText: event.target.value }))
                      setError(undefined)
                    }}
                  />
                </div>

                <div className="acp-editor-field">
                  <label className="acp-editor-label" htmlFor={`${baseId}-mcp`}>{t('fieldMcpServers')}</label>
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
                  <span className="acp-editor-hint">{t('fieldMcpServersHint')}</span>
                </div>

                <div className="acp-editor-field">
                  <label className="acp-editor-label" htmlFor={`${baseId}-env`}>{t('fieldEnv')}</label>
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
                  <span className="acp-editor-hint">{t('fieldEnvHint')}</span>
                </div>

                <div className="acp-editor-grid">
                  <div className="acp-editor-field">
                    <label className="acp-editor-label" htmlFor={`${baseId}-model`}>{t('fieldModel')}</label>
                    <Input
                      id={`${baseId}-model`}
                      aria-label={t('fieldModel')}
                      value={draft.model}
                      disabled={saving}
                      onChange={event => setDraft(prev => ({ ...prev, model: event.target.value }))}
                    />
                  </div>
                  <div className="acp-editor-field">
                    <label className="acp-editor-label" htmlFor={`${baseId}-effort`}>{t('fieldEffort')}</label>
                    <Input
                      id={`${baseId}-effort`}
                      aria-label={t('fieldEffort')}
                      value={draft.effort}
                      disabled={saving}
                      onChange={event => setDraft(prev => ({ ...prev, effort: event.target.value }))}
                    />
                  </div>
                </div>

                <div className="acp-editor-inline-row">
                  <span className="acp-editor-label">{t('fieldTeardown')}</span>
                  <SegmentedControl
                    id={`${baseId}-teardown`}
                    label={t('fieldTeardown')}
                    value={draft.teardownMode}
                    options={teardownOptions}
                    disabled={saving}
                    onChange={next => setDraft(prev => ({ ...prev, teardownMode: next }))}
                  />
                </div>

                <div className="acp-editor-grid">
                  <div className="acp-editor-field">
                    <label className="acp-editor-label" htmlFor={`${baseId}-timeout`}>{t('fieldTimeoutMs')}</label>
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
                  </div>
                  <div className="acp-editor-field">
                    <label className="acp-editor-label" htmlFor={`${baseId}-model-id`}>{t('fieldModelConfigId')}</label>
                    <Input
                      id={`${baseId}-model-id`}
                      aria-label={t('fieldModelConfigId')}
                      value={draft.modelConfigId}
                      disabled={saving}
                      onChange={event => setDraft(prev => ({ ...prev, modelConfigId: event.target.value }))}
                    />
                  </div>
                </div>

                <div className="acp-editor-field">
                  <label className="acp-editor-label" htmlFor={`${baseId}-effort-id`}>{t('fieldEffortConfigId')}</label>
                  <Input
                    id={`${baseId}-effort-id`}
                    aria-label={t('fieldEffortConfigId')}
                    value={draft.effortConfigId}
                    disabled={saving}
                    onChange={event => setDraft(prev => ({ ...prev, effortConfigId: event.target.value }))}
                  />
                </div>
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
                disabled={saving}
                onClick={() => { void handleCopyJson() }}
              >
                {copiedJson ? t('jsonCopied') : t('jsonCopy')}
              </Button>
            </div>
            <textarea
              id={`${baseId}-json`}
              className="acp-editor-textarea acp-editor-json-textarea"
              rows={11}
              aria-label={t('jsonEditorLabel')}
              value={jsonText}
              disabled={saving}
              onChange={event => {
                setJsonText(event.target.value)
                setError(undefined)
                setCopiedJson(false)
              }}
            />
            {copiedJson && <span className="acp-editor-hint">{t('jsonEnvOmitted')}</span>}
          </div>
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

        {error !== undefined && (
          <p className="knobs-feedback" role="alert">{error}</p>
        )}
      </div>
    </Modal>
  )
}
