/**
 * Browser data layer for interactive ACP sessions (`/api/acp-agents/sessions/*`).
 *
 * @module @miorin/dsh-acp-agents/client/session-api
 */

import { fetchBridge } from '@miorin/dsh-http-bridge/client'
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

type JsonReadResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string }

async function readJson(response: Response): Promise<JsonReadResult> {
  try {
    return { ok: true, value: await response.json() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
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
  const response = await fetchBridge(url, { signal })
  if (response.status === 204) return undefined
  const parsed = await readJson(response)
  if (!parsed.ok) {
    throw new AcpApiError(
      'state',
      response.ok
        ? `Invalid JSON in ACP state response (${response.status}): ${parsed.error}`
        : `ACP state request failed (${response.status}): invalid JSON (${parsed.error})`,
      response.status,
    )
  }
  const data = parsed.value
  if (!response.ok || typeof data !== 'object' || data === null) {
    throw new AcpApiError('state', messageOf(data) ?? `ACP state request failed (${response.status})`, response.status)
  }
  return data as AcpStateView
}

/** Load binding metadata (config, usage, plan, pending permissions) for one session. */
export async function loadConversation(
  id: string,
  signal: AbortSignal,
  sinceRevision?: number,
): Promise<AcpConversationView | undefined> {
  const url = endpoint('conversation')
  url.searchParams.set('id', id)
  if (sinceRevision !== undefined) url.searchParams.set('sinceRevision', String(sinceRevision))
  const response = await fetchBridge(url, { signal })
  if (response.status === 204) return undefined
  const parsed = await readJson(response)
  if (!parsed.ok) {
    throw new AcpApiError(
      'conversation',
      response.ok
        ? `Invalid JSON in ACP conversation response (${response.status}): ${parsed.error}`
        : `ACP conversation request failed (${response.status}): invalid JSON (${parsed.error})`,
      response.status,
    )
  }
  const data = parsed.value as AcpConversationDetail | undefined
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
  const response = await fetchBridge(endpoint('action'), {
    method: 'POST',
    json: request,
    signal,
  })
  const parsed = await readJson(response)
  if (!parsed.ok) {
    throw new AcpApiError(
      'action',
      response.ok
        ? `Invalid JSON in ACP action response (${response.status}): ${parsed.error}`
        : `ACP action failed (${response.status}): invalid JSON (${parsed.error})`,
      response.status,
    )
  }
  const data = parsed.value as AcpActionResult | undefined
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
