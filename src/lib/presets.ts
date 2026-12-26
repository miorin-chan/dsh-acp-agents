/**
 * Declarative pure-data ACP agent preset catalog for `dsh-acp-agents`.
 *
 * Presets carry zero runtime behavior, zero code paths, and zero implicit
 * inheritance: picking a template only copies its fields into the user's
 * editable agent definition (form or JSON). Kept strictly browser-safe with
 * no Node runtime imports.
 *
 * @module @miorin/dsh-acp-agents/presets
 */

import type { PermissionPolicy, SessionPermissionPolicy, TeardownMode } from './config.js'
import type { AcpConfigValue, AcpMcpServerConfig } from './session-protocol.js'

/** Localization key for a template's short prerequisite/sign-in hint. */
export type AcpPresetLoginHintKey = 'codex' | 'claude' | 'antigravity' | 'opencode'

/** One pure-data ACP agent preset used to prefill a new or reset definition. */
export interface AcpPresetDefinition {
  readonly id: string
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly sessionOptions: Readonly<Record<string, AcpConfigValue>>
  readonly mcpServers?: readonly AcpMcpServerConfig[]
  readonly permission: PermissionPolicy
  readonly sessionPermission?: SessionPermissionPolicy
  readonly model?: string
  readonly effort?: string
  readonly modelConfigId?: string
  readonly effortConfigId?: string
  readonly timeoutMs?: number
  readonly idleTimeoutMs?: number
  readonly teardownMode?: TeardownMode
  readonly loginHintKey: AcpPresetLoginHintKey
}

/** Built-in declarative templates for common ACP v1 CLI agents. */
export const ACP_PRESETS: readonly AcpPresetDefinition[] = Object.freeze([
  Object.freeze({
    id: 'codex',
    label: 'Codex',
    command: 'npx',
    args: Object.freeze(['-y', '@agentclientprotocol/codex-acp']),
    env: Object.freeze({}),
    sessionOptions: Object.freeze({ mode: 'agent' }),
    permission: 'reject' as const,
    loginHintKey: 'codex' as const,
  }),
  Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    command: 'npx',
    args: Object.freeze(['-y', '@agentclientprotocol/claude-agent-acp']),
    env: Object.freeze({}),
    sessionOptions: Object.freeze({ mode: 'auto' }),
    permission: 'reject' as const,
    loginHintKey: 'claude' as const,
  }),
  Object.freeze({
    id: 'antigravity',
    label: 'Antigravity',
    command: 'agy',
    args: Object.freeze(['acp']),
    env: Object.freeze({}),
    sessionOptions: Object.freeze({ mode: 'auto' }),
    permission: 'reject' as const,
    loginHintKey: 'antigravity' as const,
  }),
  Object.freeze({
    id: 'opencode',
    label: 'OpenCode',
    command: 'opencode',
    args: Object.freeze(['acp']),
    env: Object.freeze({}),
    sessionOptions: Object.freeze({}),
    permission: 'reject' as const,
    loginHintKey: 'opencode' as const,
  }),
])

/** Find a built-in preset by exact id. */
export function findAcpPreset(id: string): AcpPresetDefinition | undefined {
  return ACP_PRESETS.find(preset => preset.id === id)
}
