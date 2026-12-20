/**
 * Browser data layer for interactive ACP sessions (`/api/acp-agents/sessions/*`).
 *
 * @module @miorin/dsh-acp-agents/client/session-api
 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import type { HandoffLevel, PreviewTurn } from '../lib/session-handoff.js'
import type {
  AcpActionRequest,
  AcpActionResult,
  AcpConversationDetail,
  AcpConversationView,
  AcpStateView,
} from '../lib/session-protocol.js'

/** A failed session request carrying the Host's stable error code. */
export class AcpApiError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message)
    this.name = 'AcpApiError'
  }
}

export function endpoint(path: string): URL {
  return new URL(`api/acp-agents/sessions/${path}`, document.baseURI)
}

export function eventsUrl(activeId?: string): string {
  const url = endpoint('events')
  if (activeId !== undefined && activeId !== '') {
    url.searchParams.set('id', activeId)
  }
  return url.toString()
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return undefined
  }
}

function messageOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || !('error' in value)) return undefined
  const error = (value as { error?: unknown }).error
  if (typeof error !== 'object' || error === null) return undefined
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' ? message : undefined
}

/** Load the interactive session catalog summary state. */
export async function loadState(signal: AbortSignal, sinceRevision?: number): Promise<AcpStateView | undefined> {
  const url = endpoint('state')
  if (sinceRevision !== undefined) url.searchParams.set('sinceRevision', String(sinceRevision))
  const response = await fetch(url, {
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
  })
  if (response.status === 204) return undefined
  const data = await readJson(response)
  if (!response.ok || typeof data !== 'object' || data === null) {
    throw new AcpApiError('state', messageOf(data) ?? `ACP state request failed (${response.status})`, response.status)
  }
  return data as AcpStateView
}

/** Load one interactive conversation with its full transcript. */
export async function loadConversation(
  id: string,
  signal: AbortSignal,
  sinceRevision?: number,
): Promise<AcpConversationView | undefined> {
  const url = endpoint('conversation')
  url.searchParams.set('id', id)
  if (sinceRevision !== undefined) url.searchParams.set('sinceRevision', String(sinceRevision))
  const response = await fetch(url, {
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
  })
  if (response.status === 204) return undefined
  const data = await readJson(response) as AcpConversationDetail | undefined
  if (!response.ok || data === undefined || typeof data !== 'object' || data.conversation === undefined) {
    throw new AcpApiError(
      'conversation',
      messageOf(data) ?? `ACP conversation request failed (${response.status})`,
      response.status,
    )
  }
  return data.conversation
}

/** Execute one session action on the Host. */
export async function runAction(request: AcpActionRequest, signal: AbortSignal): Promise<string | undefined> {
  const response = await fetch(endpoint('action'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
  })
  const data = await readJson(response) as AcpActionResult | undefined
  if (!response.ok || !data || data.ok !== true) {
    const code = data?.ok === false && typeof data.error?.code === 'string' ? data.error.code : 'action'
    throw new AcpApiError(
      code,
      messageOf(data) ?? `ACP action failed (${response.status})`,
      response.status,
    )
  }
  return data.id
}

export type HandoffMode = 'takeover' | 'copy' | 'branch'

export type HandoffRequest = {
  readonly id: string
  readonly revision: number
  readonly level: HandoffLevel
  readonly turns: readonly PreviewTurn[]
  readonly notice: string
  readonly workspaceId: string
  readonly workspacePath: string
  readonly confirmed: true
} & ({ readonly mode: 'takeover' | 'copy' } | { readonly mode: 'branch'; readonly cutId: string })

export interface TakeoverRecovery {
  readonly mode: 'retry' | 'cancel'
  readonly id: string
  readonly operationId: string
  readonly confirmed: true
}

export interface HandoffReceipt {
  readonly id: SessionId
  readonly attached: boolean
}

/** Saving history and attaching it to a workspace can have different outcomes. */
export async function submitHandoff(request: HandoffRequest | TakeoverRecovery): Promise<HandoffReceipt | undefined> {
  const response = await fetch(endpoint('handoff'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    credentials: 'same-origin',
    cache: 'no-store',
  })
  const data = await readJson(response)
  if (typeof data === 'object' && data !== null && 'ok' in data) {
    if (response.ok && data.ok === true && request.mode === 'cancel') return undefined
    if (response.ok && data.ok === true && 'id' in data && typeof data.id === 'string' && data.id.trim()) {
      return { id: data.id as SessionId, attached: !('attached' in data) || data.attached === true }
    }
    if (data.ok === false && 'error' in data && typeof data.error === 'object' && data.error !== null
      && 'code' in data.error && typeof data.error.code === 'string') {
      throw new AcpApiError(data.error.code, messageOf(data) ?? data.error.code, response.status)
    }
  }
  throw new AcpApiError('handoff', `Invalid handoff response (${response.status})`, response.status)
}
