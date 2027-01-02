/**
 * Zero-copy native DSH takeover (`releaseToDsh`), preflight checks,
 * context-pressure inspection, and cold sidebar summary helpers.
 *
 * @module @miorin/dsh-acp-agents/dsh/bridge/takeover
 */

import type { Context } from '@deepseek-ai/cordis'
import { AcpError, isRecord } from '../../acp-client.js'
import {
  getService,
  type NativeAgentLike,
  type NativeAgentPresetsService,
  type NativeAgentsService,
  type NativeHandle,
  type NativeSessionControllerService,
  type NativeSessionListMetadata,
  type NativeSessionProjectionsService,
  type NativeSessionQueryService,
  type NativeSessionStoreService,
} from './stream.js'

export interface TakeoverHost {
  readonly ctx: Pick<Context, 'emit' | 'get' | 'logger'>
  readonly handles: Map<string, NativeHandle>
  agentRegistry(): NativeAgentsService | undefined
  awaitOpeningTurn(sessionId: string): Promise<void>
  hasOpenTurn(sessionId: string): boolean
  settleTurn(sessionId: string, reason: { readonly kind: 'cancelled' }, preserve?: boolean): Promise<void>
  hibernate(sessionId: string, preserveListing?: boolean): Promise<void>
}

export function requireSessionController(host: TakeoverHost): NativeSessionControllerService {
  const controller = getService<NativeSessionControllerService>(host.ctx, 'sessionController')
  if (typeof controller?.resolveAgent !== 'function') {
    throw new AcpError('session', 'The DSH session controller is unavailable')
  }
  return controller
}

/** A native writer may outlive a failed handoff and a reload of this plugin. */
export function hasNativeAgent(host: TakeoverHost, sessionId: string): boolean {
  return host.handles.get(sessionId)?.borrowed !== false && host.agentRegistry()?.get?.(sessionId) !== undefined
}

/** Check that DSH can take over before interrupting ACP work. Presets are optional. */
export async function preflightRelease(host: TakeoverHost): Promise<void> {
  requireSessionController(host)
  const presets = getService<NativeAgentPresetsService>(host.ctx, 'agentPresets')
  if (typeof presets?.resolve !== 'function') return
  let resolved: { readonly id: string; readonly broken?: string }
  try {
    resolved = await presets.resolve()
  } catch (error) {
    throw new AcpError('session', error instanceof Error ? error.message : String(error))
  }
  if (typeof resolved?.broken === 'string' && resolved.broken.trim() !== '') {
    throw new AcpError('session', `Agent preset "${resolved.id}" failed to load: ${resolved.broken}`)
  }
}

export function pressureOfUsage(usage: unknown): number | undefined {
  if (!isRecord(usage) || typeof usage.inputTokens !== 'number' || !Number.isFinite(usage.inputTokens) || usage.inputTokens < 0) {
    return undefined
  }
  const cacheRead = typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens) && usage.cacheReadTokens >= 0
    ? usage.cacheReadTokens
    : 0
  const cacheWrite = typeof usage.cacheWriteTokens === 'number' && Number.isFinite(usage.cacheWriteTokens) && usage.cacheWriteTokens >= 0
    ? usage.cacheWriteTokens
    : 0
  const total = Math.round(usage.inputTokens + cacheRead + cacheWrite)
  return Number.isSafeInteger(total) ? total : undefined
}

/** Read the most recent durable prompt-side pressure sample in the session log. */
export function lastLoggedPressureTokens(host: TakeoverHost, sessionId: string): number | undefined {
  const session = host.handles.get(sessionId)?.session
    ?? getService<NativeSessionStoreService>(host.ctx, 'sessions')?.get(sessionId)
  const events = session?.events
  if (!Array.isArray(events)) return undefined
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!
    if (event.type === 'assistant/message' && event.data?.usage !== undefined) {
      const pressure = pressureOfUsage(event.data.usage)
      if (pressure !== undefined) return pressure
    } else if (event.type === 'assistant/attempt' && Array.isArray(event.data?.stream)) {
      const stream = event.data.stream as readonly unknown[]
      for (let j = stream.length - 1; j >= 0; j -= 1) {
        const record = stream[j]
        if (isRecord(record) && record.type === 'chunk' && isRecord(record.chunk) && record.chunk.type === 'usage') {
          const pressure = pressureOfUsage(record.chunk.usage)
          if (pressure !== undefined) return pressure
        }
      }
    }
  }
  return undefined
}

/**
 * Hand an interactive ACP session back to DSH in place with zero copy.
 * Hibernates the ACP write handle, wakes the native Agent (zero LLM calls),
 * and records the Agent's composed preset if none is recorded yet so DSH's
 * native pre-turn composer preset picker immediately reflects it.
 * Reserve the handoff after settling the old turn but before relinquishing the writer.
 * Returns the latest durable prompt-side pressure sample logged before release.
 */
function isNativeAgentLike(value: unknown, sessionId: string): value is NativeAgentLike {
  if (!isRecord(value) || value.id !== sessionId) return false
  return true
}

function hasNativeSession(agent: NativeAgentLike): boolean {
  return isRecord(agent.session) && typeof agent.session.id === 'string' && typeof agent.session.append === 'function'
}

export async function releaseToDsh(host: TakeoverHost, sessionId: string, reserve?: () => Promise<void>): Promise<number | undefined> {
  await host.awaitOpeningTurn(sessionId)
  if (host.hasOpenTurn(sessionId)) {
    await host.settleTurn(sessionId, { kind: 'cancelled' }, true)
  }
  await reserve?.()
  const releasedPressureTokens = lastLoggedPressureTokens(host, sessionId)
  await host.hibernate(sessionId)
  const resolved = await requireSessionController(host).resolveAgent(sessionId)
  if (!isRecord(resolved) || resolved.error !== undefined || !isNativeAgentLike(resolved.agent, sessionId)) {
    const error = isRecord(resolved) ? resolved.error : undefined
    const detail = isRecord(error) && typeof error.message === 'string' && error.message.trim() !== ''
      ? error.message
      : 'Could not activate native DSH agent'
    throw new AcpError('session', detail)
  }
  const agent = resolved.agent
  const presets = getService<NativeAgentPresetsService>(host.ctx, 'agentPresets')
  if (
    presets === undefined
    || agent.ctx === undefined
    || !hasNativeSession(agent)
    || typeof presets.composedPreset !== 'function'
    || typeof presets.select !== 'function'
  ) {
    return releasedPressureTokens
  }
  const recorded = typeof presets.presetForSession === 'function'
    ? presets.presetForSession(agent.session)
    : null
  if (recorded !== null) return releasedPressureTokens
  const composed = presets.composedPreset(agent.ctx)
  if (typeof composed !== 'string' || composed.trim() === '') return releasedPressureTokens
  try {
    await presets.select(agent, composed)
  } catch (error) {
    throw new AcpError('session', error instanceof Error ? error.message : String(error))
  }
  return releasedPressureTokens
}

/** Settle all active turns and close all owned native handles on plugin dispose. */

export function coldSummaryOf(ctx: Pick<Context, 'get'>, handle: NativeHandle): Record<string, unknown> {
  const header = handle.session.header
  let metadata: NativeSessionListMetadata | undefined
  try {
    metadata = getService<NativeSessionQueryService>(ctx, 'sessionQuery')?.getListMetadata?.(handle.session)
  } catch { /* fall back to projection metadata or defaults */ }

  let projections: { readonly kind: 'cached'; readonly asOfSeq: number; readonly values: Readonly<Record<string, unknown>> } | undefined
  try {
    const service = getService<NativeSessionProjectionsService>(ctx, 'sessionProjections')
    const keys = service?.summaryKeys?.()
    const snapshot = keys === undefined ? undefined : service?.getProjections?.(handle.session, keys)
    if (snapshot !== undefined && !('error' in snapshot) && Object.keys(snapshot.values).length > 0) {
      projections = { kind: 'cached', asOfSeq: snapshot.asOfSeq, values: snapshot.values }
    }
  } catch { /* serve row without projection hints */ }

  const listMeta = metadata ?? (projections?.values.sessionListMetadata as NativeSessionListMetadata | undefined)
  const cwd = header?.cwd ?? handle.session.cwd ?? handle.cwd
  return {
    sessionId: handle.sessionId,
    updatedAt: Math.max(header?.createdAt ?? 0, listMeta?.lastPromptAt ?? 0),
    agentAvailable: false,
    formatStatus: 'current',
    running: false,
    blank: listMeta?.blank ?? false,
    ...header?.parentSession === undefined ? {} : { parentSessionId: header.parentSession },
    ...header?.origin === undefined ? {} : { origin: header.origin },
    cwd,
    ...projections === undefined ? {} : { projections },
  }
}
