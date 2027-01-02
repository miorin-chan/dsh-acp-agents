/**
 * Autonomous/wake turn state, payload decoding, and stop-reason mapping helpers
 * shared by `AcpSessionManager` and `external-attach.ts`.
 *
 * @module @miorin/dsh-acp-agents/dsh/sessions/autonomous-turn
 */

import {
  contentBlockText,
  extractToolFields,
  isRecord,
  readUsage,
  type ExtractedToolFields,
} from '../../acp-client.js'
import type { AcpPlanItem, AcpToolStatus, AcpWakeMeta } from '../../session-protocol.js'
import type { NativeTurnEndReason } from '../bridge/index.js'

/** Quiet period that settles an unframed autonomous turn inferred from unsolicited updates. */
export const DEFAULT_AUTONOMOUS_QUIET_MS = 1_200

/**
 * Idle fallback for an explicitly framed autonomous turn. Long enough for normal thinking
 * pauses, short enough that a lost end notification cannot wedge the session in `running`.
 */
export const DEFAULT_EXPLICIT_AUTONOMOUS_IDLE_MS = 60_000

export interface ActiveAutonomousTurn {
  readonly explicit: boolean
  quietTimer?: ReturnType<typeof setTimeout>
}

export type AutonomousOutcome =
  | Extract<NativeTurnEndReason, { kind: 'error' }>
  | { readonly kind: 'stop'; readonly reason: string }

export function toolStatus(value: unknown): AcpToolStatus | undefined {
  if (value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'failed') return value
  return undefined
}

export function parseIsoTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const ms = Date.parse(raw)
  return Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : undefined
}

export function turnEndReasonForStopReason(stopReason: string | undefined, localCancelled: boolean): NativeTurnEndReason {
  if (localCancelled || stopReason === 'cancelled') return { kind: 'cancelled' }
  if (stopReason === 'max_tokens') return { kind: 'max-tokens' }
  if (stopReason === 'refusal') {
    return { kind: 'error', message: 'The ACP agent refused to continue this turn.', code: 'ACP_REFUSAL' }
  }
  if (stopReason === 'max_turn_requests') {
    return { kind: 'error', message: 'The ACP agent reached its maximum per-turn request limit.', code: 'ACP_MAX_TURN_REQUESTS' }
  }
  return { kind: 'completed' }
}

export type DecodedContentUpdate =
  | { readonly kind: 'user_text'; readonly text: string }
  | { readonly kind: 'message'; readonly text: string; readonly messageId?: string }
  | { readonly kind: 'thought'; readonly text: string }
  | {
      readonly kind: 'tool'
      readonly toolCallId: string
      readonly fields: ExtractedToolFields
      readonly status?: AcpToolStatus
    }
  | { readonly kind: 'plan'; readonly entries: AcpPlanItem[] }
  | { readonly kind: 'usage'; readonly usage: NonNullable<ReturnType<typeof readUsage>> }

export function decodePlanEntries(raw: unknown): AcpPlanItem[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap(item => isRecord(item) && typeof item.content === 'string'
    ? [{
        content: item.content,
        status: typeof item.status === 'string' ? item.status : 'pending',
        ...typeof item.priority === 'string' ? { priority: item.priority } : {},
      }]
    : [])
}

export function decodeSessionContentUpdate(update: Record<string, unknown>): DecodedContentUpdate | undefined {
  switch (update.sessionUpdate) {
    case 'user_message_chunk': {
      const text = contentBlockText(update.content)
      return text !== undefined && text !== '' ? { kind: 'user_text', text } : undefined
    }
    case 'agent_message_chunk': {
      const text = contentBlockText(update.content)
      if (text === undefined || text === '') return undefined
      const messageId = typeof update.messageId === 'string' && update.messageId !== '' ? update.messageId : undefined
      return { kind: 'message', text, ...messageId === undefined ? {} : { messageId } }
    }
    case 'agent_thought_chunk': {
      const text = contentBlockText(update.content)
      return text !== undefined && text !== '' ? { kind: 'thought', text } : undefined
    }
    case 'tool_call':
    case 'tool_call_update': {
      const toolCallId = typeof update.toolCallId === 'string' && update.toolCallId !== '' ? update.toolCallId : undefined
      if (toolCallId === undefined) return undefined
      const status = toolStatus(update.status)
      return {
        kind: 'tool',
        toolCallId,
        fields: extractToolFields(update),
        ...status === undefined ? {} : { status },
      }
    }
    case 'plan':
      return { kind: 'plan', entries: decodePlanEntries(update.entries) }
    case 'usage_update': {
      const usage = readUsage(update)
      return usage !== undefined ? { kind: 'usage', usage } : undefined
    }
    default:
      return undefined
  }
}

export function isAutonomousContentUpdate(update: Record<string, unknown>): boolean {
  const decoded = decodeSessionContentUpdate(update)
  return decoded !== undefined && decoded.kind !== 'user_text' && decoded.kind !== 'usage'
}

export function parseAutonomousWakeMeta(
  data: Record<string, unknown> | undefined,
  defaultSource = 'acp:autonomous',
): AcpWakeMeta {
  const source = typeof data?.source === 'string' && data.source.trim() !== '' ? data.source.trim() : defaultSource
  const trigger = typeof data?.trigger === 'string' && data.trigger.trim() !== '' ? data.trigger.trim() : undefined
  const summary = typeof data?.summary === 'string' ? data.summary.trim() : ''
  return { source, ...trigger === undefined ? {} : { trigger }, summary }
}

export function parseAutonomousOutcome(data: Record<string, unknown> | undefined): AutonomousOutcome {
  return typeof data?.error === 'string'
    ? { kind: 'error', message: data.error, ...typeof data.errorCode === 'string' ? { code: data.errorCode } : {} }
    : { kind: 'stop', reason: typeof data?.stopReason === 'string' ? data.stopReason : 'end_turn' }
}
