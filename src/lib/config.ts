/**
 * Plugin configuration parsing for `dsh-acp-agents`.
 *
 * A profile is one external ACP agent plus its launch environment and default
 * model/effort. The tool exposes the profile ids as an enum, so this module is
 * the only place that has to reject malformed or ambiguous configuration.
 *
 * @module @miorin/dsh-acp-agents/config
 */

import type { AcpConfigValue, AcpMcpServerConfig } from './session-protocol.js'

/** Permission policies for both delegation and interactive sessions, in display order. */
export const PERMISSION_POLICIES = ['reject', 'ask', 'allow'] as const
export type PermissionPolicy = typeof PERMISSION_POLICIES[number]

export const PRESET_MODES = ['agent', 'auto'] as const
export type PresetMode = typeof PRESET_MODES[number]

/** How a profile's ACP child process is torn down on normal disconnect, hibernation, or dispose. */
export type TeardownMode = 'kill' | 'detach'

/** One configured external ACP agent. */
export interface ProfileConfig {
  /** Stable id exposed in the tool's `profile` enum. */
  readonly id: string
  /** Human-readable label; defaults to `id`. */
  readonly label: string
  /** Executable spawned for each run. */
  readonly command: string
  /** Arguments passed to {@link command}. */
  readonly args: readonly string[]
  /** Extra environment entries layered over the scrubbed parent environment. */
  readonly env: Readonly<Record<string, string>>
  /** ACP session config options applied by exact id, such as `mode`. */
  readonly sessionOptions: Readonly<Record<string, AcpConfigValue>>
  /** Negotiated only when the profile does not explicitly set a mode. */
  readonly presetMode?: PresetMode
  /** Per-profile MCP servers merged over plugin-level `mcpServers` by name. */
  readonly mcpServers?: readonly AcpMcpServerConfig[]
  /** Delegation permission policy, defaulting to `reject`. */
  readonly permission: PermissionPolicy
  /** Interactive session permission policy; defaults to `ask` when omitted. */
  readonly sessionPermission?: PermissionPolicy
  /** Model applied through an ACP model config option, when the agent offers one. */
  readonly model?: string
  /** Reasoning level applied through an ACP thought-level config option. */
  readonly effort?: string
  /** Exact config option id to use for the model; defaults to semantic discovery. */
  readonly modelConfigId?: string
  /** Exact config option id to use for effort; defaults to semantic discovery. */
  readonly effortConfigId?: string
  /** Optional per-profile timeout in ms (`0` disables an inherited plugin timeout; unlimited by default). */
  readonly timeoutMs?: number
  /** Optional per-profile idle hibernation timeout for resumable (`session/load`) sessions in ms (`0` disables hibernation; inherits `sessionIdleTimeoutMs` when omitted). */
  readonly idleTimeoutMs?: number
  /** Child process teardown mode; defaults to `kill` when omitted. */
  readonly teardownMode?: TeardownMode
  /** Automatically preload (`stage`) the ACP client when selected on the New Session Hero (defaults to false). */
  readonly autoLoad?: boolean
}

/** Normalized plugin configuration. */
export interface AcpAgentsConfig {
  readonly profiles: readonly ProfileConfig[]
  readonly toolName: string
  readonly maxDepth: number
  /** Optional default delegation timeout in ms (`0` or omitted means no time limit). */
  readonly timeoutMs?: number
  readonly maxOutputChars: number
  readonly disposeEofGraceMs: number
  readonly disposeGraceMs: number
  /** Enable the model-facing `ask_acp` delegation tool (defaults to false). */
  readonly delegation?: boolean
  /** Enable interactive multi-turn sessions in the Web UI (defaults to true). */
  readonly sessions?: boolean
  /** Plugin-level MCP servers forwarded to external ACP agents (overridden per profile by name). */
  readonly mcpServers: readonly AcpMcpServerConfig[]
  /** Default working directory for new interactive sessions. */
  readonly defaultCwd?: string
  /** Optional per-turn timeout for interactive sessions in ms (`0` disables inherited timeout; unlimited by default). */
  readonly sessionTimeoutMs?: number
  /** Idle hibernation timeout for resumable (`session/load`) sessions in ms (`0` disables, defaults to 15 minutes). */
  readonly sessionIdleTimeoutMs?: number
}

export const PROFILE_KEYS: ReadonlySet<string> = new Set([
  'id', 'label', 'command', 'args', 'env', 'permission', 'sessionPermission', 'sessionOptions', 'presetMode',
  'mcpServers', 'model', 'effort', 'modelConfigId', 'effortConfigId', 'timeoutMs', 'idleTimeoutMs', 'teardownMode',
  'autoLoad',
])
const CONFIG_KEYS = new Set([
  'profiles', 'toolName', 'maxDepth', 'timeoutMs', 'maxOutputChars',
  'disposeEofGraceMs', 'disposeGraceMs', 'delegation', 'sessions',
  'mcpServers', 'defaultCwd', 'sessionTimeoutMs', 'sessionIdleTimeoutMs',
])
const MCP_STDIO_KEYS = new Set(['type', 'name', 'command', 'args', 'env'])
const MCP_REMOTE_KEYS = new Set(['type', 'name', 'url', 'headers'])
export const PROFILE_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/u
const DEFAULT_MAX_OUTPUT_CHARS = 100_000
/** Every Node timer that observes or terminates the child must fit this bound. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647
const DEFAULT_DISPOSE_EOF_GRACE_MS = 6_000
const DEFAULT_DISPOSE_GRACE_MS = 3_000

/** A configuration failure with the offending path. */
function invalid(path: string, message: string): never {
  throw new Error(`acp-agents config: ${path} ${message}`)
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(path, 'must be an object')
  return value as Record<string, unknown>
}

function onlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) invalid(`${path}.${key}`, 'is not a recognized field')
  }
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') invalid(path, 'must be a non-empty string')
  return value
}

function requiredString(value: unknown, path: string): string {
  const text = optionalString(value, path)
  if (text === undefined) invalid(path, 'is required')
  return text
}

function optionalNonNegativeInteger(value: unknown, path: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(path, 'must be a non-negative safe integer')
  }
  return value
}

function nonNegativeInteger(value: unknown, path: string, fallback: number): number {
  return optionalNonNegativeInteger(value, path) ?? fallback
}

function positiveInteger(value: unknown, path: string, fallback: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > max) {
    invalid(path, `must be a positive integer no greater than ${String(max)}`)
  }
  return value
}

function stringArray(value: unknown, path: string): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) invalid(path, 'must be an array of strings')
  return value.map((entry, index) => {
    if (typeof entry !== 'string') invalid(`${path}[${String(index)}]`, 'must be a string')
    return entry
  })
}

function stringRecord(value: unknown, path: string): Readonly<Record<string, string>> {
  if (value === undefined) return {}
  const source = record(value, path)
  const entries: [string, string][] = []
  for (const [key, entry] of Object.entries(source)) {
    if (typeof entry !== 'string') invalid(`${path}.${key}`, 'must be a string')
    entries.push([key, entry])
  }
  return Object.fromEntries(entries)
}

function sessionOptionsRecord(value: unknown, path: string): Readonly<Record<string, AcpConfigValue>> {
  if (value === undefined) return {}
  const source = record(value, path)
  const entries: [string, AcpConfigValue][] = []
  for (const [key, entry] of Object.entries(source)) {
    if (key.trim() === '') invalid(path, 'option ids must be non-empty strings')
    if (typeof entry === 'boolean') {
      entries.push([key, entry])
      continue
    }
    if (typeof entry !== 'string' || entry.trim() === '') {
      invalid(`${path}.${key}`, 'must be a non-empty string or boolean')
    }
    entries.push([key, entry])
  }
  return Object.fromEntries(entries)
}

function mcpPairsRecord(value: unknown, path: string): Readonly<Record<string, string>> {
  if (value === undefined) return {}
  if (Array.isArray(value)) {
    const out: Record<string, string> = {}
    for (const [index, entry] of value.entries()) {
      const item = record(entry, `${path}[${String(index)}]`)
      onlyKeys(item, new Set(['name', 'value']), `${path}[${String(index)}]`)
      const key = requiredString(item.name, `${path}[${String(index)}].name`)
      if (typeof item.value !== 'string') invalid(`${path}[${String(index)}].value`, 'must be a string')
      out[key] = item.value
    }
    return out
  }
  return stringRecord(value, path)
}

function parseHttpUrl(value: unknown, path: string): string {
  const raw = requiredString(value, path)
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    invalid(path, 'must be a valid http or https URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    invalid(path, 'must use the http or https scheme')
  }
  return raw
}

/** Parse and validate a list of ACP v1 stable MCP server configurations (`stdio`, `http`, `sse`). */
export function parseMcpServers(value: unknown, path = 'mcpServers'): readonly AcpMcpServerConfig[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) invalid(path, 'must be an array')
  const seenNames = new Set<string>()
  return value.map((entry, index) => {
    const itemPath = `${path}[${String(index)}]`
    const raw = record(entry, itemPath)
    const rawType = raw.type === undefined ? 'stdio' : raw.type
    if (rawType !== 'stdio' && rawType !== 'http' && rawType !== 'sse') {
      invalid(`${itemPath}.type`, 'must be "stdio", "http", or "sse"')
    }
    const name = requiredString(raw.name, `${itemPath}.name`)
    if (seenNames.has(name)) invalid(`${itemPath}.name`, `duplicates MCP server "${name}"`)
    seenNames.add(name)
    if (rawType === 'stdio') {
      onlyKeys(raw, MCP_STDIO_KEYS, itemPath)
      return {
        type: 'stdio' as const,
        name,
        command: requiredString(raw.command, `${itemPath}.command`),
        args: stringArray(raw.args, `${itemPath}.args`),
        env: mcpPairsRecord(raw.env, `${itemPath}.env`),
      }
    }
    onlyKeys(raw, MCP_REMOTE_KEYS, itemPath)
    return {
      type: rawType,
      name,
      url: parseHttpUrl(raw.url, `${itemPath}.url`),
      headers: mcpPairsRecord(raw.headers, `${itemPath}.headers`),
    }
  })
}

function permission(value: unknown, path: string): PermissionPolicy | undefined {
  if (value === undefined) return undefined
  return PERMISSION_POLICIES.find(policy => policy === value) ?? invalid(path, 'must be "reject", "ask", or "allow"')
}

function teardownMode(value: unknown, path: string): TeardownMode | undefined {
  if (value === undefined) return undefined
  if (value === 'kill' || value === 'detach') return value
  invalid(path, 'must be "kill" or "detach"')
}

function optionalBoolean(value: unknown, path: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') invalid(path, 'must be a boolean')
  return value
}

/** Parse and validate one external ACP agent profile definition. */
export function parseProfileConfig(value: unknown, path = 'profile'): ProfileConfig {
  const raw = record(value, path)
  onlyKeys(raw, PROFILE_KEYS, path)
  const id = requiredString(raw.id, `${path}.id`)
  if (!PROFILE_ID_PATTERN.test(id)) invalid(`${path}.id`, 'must start with a lowercase letter and contain only lowercase letters, digits, or hyphens')
  const label = optionalString(raw.label, `${path}.label`) ?? id
  const model = optionalString(raw.model, `${path}.model`)
  const effort = optionalString(raw.effort, `${path}.effort`)
  const modelConfigId = optionalString(raw.modelConfigId, `${path}.modelConfigId`)
  const effortConfigId = optionalString(raw.effortConfigId, `${path}.effortConfigId`)
  const sessionPerm = permission(raw.sessionPermission, `${path}.sessionPermission`)
  const presetMode = raw.presetMode === undefined ? undefined
    : PRESET_MODES.find(mode => mode === raw.presetMode) ?? invalid(`${path}.presetMode`, 'must be "agent" or "auto"')
  const timeoutMs = optionalNonNegativeInteger(raw.timeoutMs, `${path}.timeoutMs`)
  const idleTimeoutMs = optionalNonNegativeInteger(raw.idleTimeoutMs, `${path}.idleTimeoutMs`)
  if (idleTimeoutMs !== undefined && idleTimeoutMs > MAX_TIMER_DELAY_MS) {
    invalid(`${path}.idleTimeoutMs`, `must be no greater than ${String(MAX_TIMER_DELAY_MS)}`)
  }
  const teardown = teardownMode(raw.teardownMode, `${path}.teardownMode`)
  const autoLoad = optionalBoolean(raw.autoLoad, `${path}.autoLoad`)
  const mcpServers = raw.mcpServers === undefined ? undefined : parseMcpServers(raw.mcpServers, `${path}.mcpServers`)
  return {
    id,
    label,
    command: requiredString(raw.command, `${path}.command`),
    args: stringArray(raw.args, `${path}.args`),
    env: stringRecord(raw.env, `${path}.env`),
    sessionOptions: sessionOptionsRecord(raw.sessionOptions, `${path}.sessionOptions`),
    ...presetMode === undefined ? {} : { presetMode },
    ...mcpServers === undefined ? {} : { mcpServers },
    permission: permission(raw.permission, `${path}.permission`) ?? 'reject',
    ...sessionPerm === undefined ? {} : { sessionPermission: sessionPerm },
    ...model === undefined ? {} : { model },
    ...effort === undefined ? {} : { effort },
    ...modelConfigId === undefined ? {} : { modelConfigId },
    ...effortConfigId === undefined ? {} : { effortConfigId },
    ...timeoutMs === undefined ? {} : { timeoutMs },
    ...idleTimeoutMs === undefined ? {} : { idleTimeoutMs },
    ...teardown === undefined ? {} : { teardownMode: teardown },
    ...autoLoad === undefined ? {} : { autoLoad },
  }
}

/**
 * Parse and validate the raw plugin config.
 * @param raw - the Cordis row config, usually `undefined` when the bundle ships no defaults.
 * @returns normalized configuration; empty profiles keep the plugin inert.
 */
export function normalizeConfig(raw: unknown): AcpAgentsConfig {
  const source = raw === undefined ? {} : record(raw, 'config')
  onlyKeys(source, CONFIG_KEYS, 'config')

  const rawProfiles = source.profiles === undefined ? [] : source.profiles
  if (!Array.isArray(rawProfiles)) invalid('config.profiles', 'must be an array')
  const profiles = rawProfiles.map((entry, index) => parseProfileConfig(entry, `config.profiles[${String(index)}]`))
  const ids = new Set<string>()
  for (const entry of profiles) {
    if (ids.has(entry.id)) invalid(`config.profiles.${entry.id}`, 'is used by more than one profile')
    ids.add(entry.id)
  }

  const toolName = optionalString(source.toolName, 'config.toolName') ?? 'ask_acp'
  if (!TOOL_NAME.test(toolName)) invalid('config.toolName', 'must start with a lowercase letter and contain only lowercase letters, digits, or underscores')

  const delegation = optionalBoolean(source.delegation, 'config.delegation')
  const sessions = optionalBoolean(source.sessions, 'config.sessions')
  const mcpServers = parseMcpServers(source.mcpServers, 'config.mcpServers')
  const defaultCwd = optionalString(source.defaultCwd, 'config.defaultCwd')
  const timeoutMs = optionalNonNegativeInteger(source.timeoutMs, 'config.timeoutMs')
  const sessionTimeoutMs = optionalNonNegativeInteger(source.sessionTimeoutMs, 'config.sessionTimeoutMs')
  const sessionIdleTimeoutMs = optionalNonNegativeInteger(source.sessionIdleTimeoutMs, 'config.sessionIdleTimeoutMs')
  if (sessionIdleTimeoutMs !== undefined && sessionIdleTimeoutMs > MAX_TIMER_DELAY_MS) {
    invalid('config.sessionIdleTimeoutMs', `must be no greater than ${String(MAX_TIMER_DELAY_MS)}`)
  }

  return {
    profiles,
    toolName,
    maxDepth: nonNegativeInteger(source.maxDepth, 'config.maxDepth', 1),
    ...timeoutMs === undefined ? {} : { timeoutMs },
    maxOutputChars: positiveInteger(source.maxOutputChars, 'config.maxOutputChars', DEFAULT_MAX_OUTPUT_CHARS, 1_000_000),
    disposeEofGraceMs: positiveInteger(source.disposeEofGraceMs, 'config.disposeEofGraceMs', DEFAULT_DISPOSE_EOF_GRACE_MS, MAX_TIMER_DELAY_MS),
    disposeGraceMs: positiveInteger(source.disposeGraceMs, 'config.disposeGraceMs', DEFAULT_DISPOSE_GRACE_MS, MAX_TIMER_DELAY_MS),
    ...delegation === undefined ? {} : { delegation },
    ...sessions === undefined ? {} : { sessions },
    mcpServers,
    ...defaultCwd === undefined ? {} : { defaultCwd },
    ...sessionTimeoutMs === undefined ? {} : { sessionTimeoutMs },
    ...sessionIdleTimeoutMs === undefined ? {} : { sessionIdleTimeoutMs },
  }
}
