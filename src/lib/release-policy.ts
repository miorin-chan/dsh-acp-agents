/**
 * Preconditions for handing an interactive ACP conversation back to DSH.
 *
 * The predicate and blocker codes are shared by the Host release guard and the
 * Client confirmation UI so both sides agree on what "safe to hand over" means.
 * The queue is Client-only, so the Host cannot observe queued follow-ups and
 * relies on the Client to request an explicit forced handoff for that case.
 *
 * @module @miorin/dsh-acp-agents/release-policy
 */

import type { AcpConversationStatus } from './session-protocol.js'

/** The dialog and the Host must agree on the exact remote session being handed off. */
export function remoteDeleteTarget(
  session: { readonly acpSessionId?: string | undefined; readonly canDeleteSession?: boolean | undefined },
): string | null {
  const id = session.acpSessionId
  return session.canDeleteSession === true && id !== undefined && id.trim() !== '' ? id : null
}

/** Reasons that make a direct (non-forced) handoff unsafe. */
export type AcpReleaseBlocker =
  | 'starting'
  | 'running'
  | 'cancelling'
  | 'pending-permissions'
  | 'pending-questions'
  | 'queued-prompts'
  | 'request-in-flight'

/** State facts used to decide whether a conversation may be handed over directly. */
export interface AcpReleaseConditions {
  readonly status: AcpConversationStatus
  readonly cancelling: boolean
  readonly pendingPermissions: number
  readonly pendingQuestions?: number
  readonly queuedPrompts?: number
  readonly openTurn?: boolean
  readonly activeTurn?: boolean
  readonly starting?: boolean
  readonly requestInFlight?: boolean
}

/** Return every blocker that prevents a direct handoff, in a stable order. */
export function releaseBlockers(conditions: AcpReleaseConditions): AcpReleaseBlocker[] {
  const blockers: AcpReleaseBlocker[] = []
  if (conditions.status === 'starting' || conditions.starting === true) blockers.push('starting')
  if (conditions.status === 'running' || conditions.activeTurn === true || conditions.openTurn === true) {
    blockers.push('running')
  }
  if (conditions.cancelling) blockers.push('cancelling')
  if (conditions.pendingPermissions > 0) blockers.push('pending-permissions')
  if ((conditions.pendingQuestions ?? 0) > 0) blockers.push('pending-questions')
  if ((conditions.queuedPrompts ?? 0) > 0) blockers.push('queued-prompts')
  if (conditions.requestInFlight === true) blockers.push('request-in-flight')
  return blockers
}

/** Whether the conversation satisfies every safe-handoff precondition. */
export function canReleaseSafely(conditions: AcpReleaseConditions): boolean {
  return releaseBlockers(conditions).length === 0
}
