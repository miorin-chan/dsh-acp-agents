/**
 * Authenticated HTTP and SSE surface for interactive ACP sessions.
 *
 * Exposes same-origin routes under `/api/acp-agents/sessions`:
 * - `GET  /events`: Server-Sent Events pushing `state`, `conversation`, and `deleted`
 * - `GET  /state`: snapshot (supports `?sinceRevision=N` returning 204)
 * - `GET  /conversation`: full transcript (supports `?sinceRevision=N` returning 204)
 * - `POST /action`: JSON-validated lifecycle and turn mutations
 * - `POST /handoff`: confirmed import into a registered native workspace
 *
 * @module @miorin/dsh-acp-agents/session-routes
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { AcpError } from './acp-core.js'
import { createNativeHandoff, handoffSchema } from './native-handoff.js'
import { AcpSettingsValidationError, type AcpRuntimeSettingsStore } from './runtime-settings.js'
import { AcpOwnershipError, type AcpSessionManager, type SessionChange } from './session-manager.js'
import { SETTINGS_API_PATH } from './session-protocol.js'
import { actionSchema, recoverySchema } from './session-schema.js'

export const SESSION_API_PREFIX = '/api/acp-agents/sessions'
const HEADERS = { 'Cache-Control': 'no-store' }
const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-store, no-transform',
  'X-Accel-Buffering': 'no',
}
const STREAM_COALESCE_MS = 50
const KEEPALIVE_MS = 25_000

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: HEADERS })
}

function failure(code: string, message: string, status: number): Response {
  return json({ ok: false, error: { code, message } }, status)
}

function parseRevision(url: URL): number | undefined {
  const raw = url.searchParams.get('sinceRevision')
  if (raw === null || raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function streamEvents(
  manager: AcpSessionManager,
  watchId: string | undefined,
  signal: AbortSignal,
): Response {
  const encoder = new TextEncoder()
  const keepalive = encoder.encode(': keepalive\n\n')
  let cleanup = (): void => {}
  let flushNow = (): void => {}

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      let lastStateRevision = -1
      let lastConvRevision = -1
      let needsFullConv = true
      const dirtyEntryIds = new Set<string>()
      let deletedSent = false
      let coalesceTimer: ReturnType<typeof setTimeout> | undefined
      let keepaliveTimer: ReturnType<typeof setInterval> | undefined

      const enqueue = (chunk: Uint8Array): boolean => {
        if (closed || (controller.desiredSize ?? 0) <= 0) return false
        try {
          controller.enqueue(chunk)
          return true
        } catch {
          return false
        }
      }

      const sendChanges = (): void => {
        if (manager.stateRevision !== lastStateRevision) {
          const state = manager.state()
          const payload = encoder.encode(`event: state\ndata: ${JSON.stringify(state)}\n\n`)
          if (enqueue(payload)) lastStateRevision = state.revision
        }
        if (watchId !== undefined) {
          const conversation = manager.conversation(watchId)
          if (conversation === undefined) {
            if (lastConvRevision !== -1 && !deletedSent) {
              const payload = encoder.encode(`event: deleted\ndata: ${JSON.stringify({ id: watchId })}\n\n`)
              if (enqueue(payload)) {
                deletedSent = true
                needsFullConv = true
                dirtyEntryIds.clear()
              }
            }
          } else if (conversation.revision !== lastConvRevision) {
            if (!needsFullConv && lastConvRevision !== -1 && dirtyEntryIds.size > 0) {
              const deltaEntries = conversation.entries.filter(entry => dirtyEntryIds.has(entry.id))
              if (deltaEntries.length === dirtyEntryIds.size) {
                const payload = encoder.encode(
                  `event: entries\ndata: ${JSON.stringify({ id: watchId, baseRevision: lastConvRevision,
                    revision: conversation.revision, entries: deltaEntries })}\n\n`,
                )
                if (enqueue(payload)) {
                  lastConvRevision = conversation.revision
                  dirtyEntryIds.clear()
                  deletedSent = false
                }
                return
              }
            }
            const payload = encoder.encode(
              `event: conversation\ndata: ${JSON.stringify({ revision: conversation.revision, conversation })}\n\n`,
            )
            if (enqueue(payload)) {
              lastConvRevision = conversation.revision
              needsFullConv = false
              dirtyEntryIds.clear()
              deletedSent = false
            }
          }
        }
      }
      // enqueue() can synchronously request another pull. Commit each revision and its dirty set
      // before a pull can compute the next delta, including when a reader is already waiting.
      let sending = false
      const flush = (): void => {
        if (closed || sending || (controller.desiredSize ?? 0) <= 0) return
        sending = true
        try { sendChanges() } finally { sending = false }
      }
      flushNow = flush

      const onChange = (change: SessionChange): void => {
        if (closed) return
        if (change.kind === 'entries') {
          if (watchId === undefined || change.id !== watchId) return
          for (const entryId of change.entryIds) dirtyEntryIds.add(entryId)
        } else if (change.kind === 'conversation') {
          if (watchId !== undefined && change.id === watchId) {
            needsFullConv = true
            dirtyEntryIds.clear()
          } else if (manager.stateRevision === lastStateRevision) {
            return
          }
        } else if (change.kind === 'deleted') {
          if (watchId !== undefined && change.id === watchId) {
            needsFullConv = true
            dirtyEntryIds.clear()
          }
        }
        if (change.immediate) {
          if (coalesceTimer !== undefined) {
            clearTimeout(coalesceTimer)
            coalesceTimer = undefined
          }
          flush()
          return
        }
        if (coalesceTimer === undefined) {
          coalesceTimer = setTimeout(() => {
            coalesceTimer = undefined
            flush()
          }, STREAM_COALESCE_MS)
        }
      }

      const unsubscribe = manager.subscribe(onChange)
      keepaliveTimer = setInterval(() => {
        enqueue(keepalive)
      }, KEEPALIVE_MS)
      keepaliveTimer.unref?.()

      const abort = (): void => {
        cleanup()
        try { controller.close() } catch { /* already closed */ }
      }

      cleanup = (): void => {
        if (closed) return
        closed = true
        if (coalesceTimer !== undefined) {
          clearTimeout(coalesceTimer)
          coalesceTimer = undefined
        }
        if (keepaliveTimer !== undefined) {
          clearInterval(keepaliveTimer)
          keepaliveTimer = undefined
        }
        unsubscribe()
        signal.removeEventListener('abort', abort)
      }

      if (signal.aborted) {
        abort()
      } else {
        signal.addEventListener('abort', abort, { once: true })
        flush()
      }
    },
    pull() {
      flushNow()
    },
    cancel() {
      cleanup()
    },
  })

  return new Response(body, { headers: SSE_HEADERS })
}

/**
 * Register the interactive session routes on `ctx.connection`.
 * @param scope - Host context already holding `connection`.
 * @param manager - interactive ACP session manager.
 * @param ready - resolves once persisted conversations have been restored.
 */
export function registerSessionRoutes(
  scope: Context,
  manager: AcpSessionManager,
  ready: Promise<void>,
  runtimeSettings?: AcpRuntimeSettingsStore,
): void {
  const lifetime = new AbortController()
  let sessionsAbort = new AbortController()
  const disposers: (() => Promise<void>)[] = []
  const sessionsEnabled = (): boolean => runtimeSettings === undefined || runtimeSettings.sessionsEnabled()
  const unsubscribeSettings = runtimeSettings?.subscribe(() => {
    if (!runtimeSettings.sessionsEnabled()) {
      sessionsAbort.abort()
      sessionsAbort = new AbortController()
    }
  })

  scope.effect(() => async () => {
    unsubscribeSettings?.()
    lifetime.abort()
    sessionsAbort.abort()
    await Promise.allSettled(disposers.map(dispose => dispose()))
  }, 'acp-agents: interactive session routes')

  disposers.push(scope.connection.fetch.register({
    path: `${SESSION_API_PREFIX}/events`,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      await ready
      if (!sessionsEnabled()) return failure('sessions-disabled', 'interactive ACP sessions are disabled', 404)
      const signal = AbortSignal.any([request.signal, lifetime.signal, sessionsAbort.signal])
      const idParam = new URL(request.url).searchParams.get('id')
      const watchId = idParam !== null && idParam.trim() !== '' ? idParam : undefined
      return streamEvents(manager, watchId, signal)
    },
  }))

  disposers.push(scope.connection.fetch.register({
    path: `${SESSION_API_PREFIX}/state`,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      await ready
      if (!sessionsEnabled()) return failure('sessions-disabled', 'interactive ACP sessions are disabled', 404)
      const since = parseRevision(new URL(request.url))
      const state = manager.state()
      if (since !== undefined && state.revision === since) {
        return new Response(null, { status: 204, headers: HEADERS })
      }
      return json(state)
    },
  }))

  disposers.push(scope.connection.fetch.register({
    path: `${SESSION_API_PREFIX}/conversation`,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      await ready
      if (!sessionsEnabled()) return failure('sessions-disabled', 'interactive ACP sessions are disabled', 404)
      const url = new URL(request.url)
      const id = url.searchParams.get('id')
      if (id === null || id.trim() === '') return failure('invalid-id', 'a conversation id is required', 400)
      const conversation = manager.conversation(id)
      if (conversation === undefined) return failure('not-found', 'conversation not found', 404)
      const since = parseRevision(url)
      if (since !== undefined && conversation.revision === since) {
        return new Response(null, { status: 204, headers: HEADERS })
      }
      return json({ revision: conversation.revision, conversation })
    },
  }))

  disposers.push(scope.connection.fetch.register({
    path: `${SESSION_API_PREFIX}/action`,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      await ready
      if (!sessionsEnabled()) return failure('sessions-disabled', 'interactive ACP sessions are disabled', 404)
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return failure('invalid-body', 'the request body must be JSON', 400)
      }
      const parsed = actionSchema.safeParse(body)
      if (!parsed.success) return failure('invalid-action', 'the action is malformed', 400)
      try {
        const id = await manager.act(parsed.data)
        return json({ ok: true, ...id === undefined ? {} : { id } })
      } catch (error) {
        if (error instanceof AcpOwnershipError) return failure('takeover-conflict', error.message, 409)
        if (error instanceof AcpError) {
          const status = error.stage === 'session' ? 409 : 400
          return failure(error.stage, error.message, status)
        }
        scope.logger.warn(`acp-agents: interactive session action failed: ${error instanceof Error ? error.message : String(error)}`)
        return failure('internal', 'the ACP action failed', 500)
      }
    },
  }))

  // Exact Connection fetch routes are owner-only. No agent tool can confirm an import.
  disposers.push(scope.connection.fetch.register({
    path: `${SESSION_API_PREFIX}/handoff`, methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      const signal = AbortSignal.any([request.signal, lifetime.signal, sessionsAbort.signal])
      await ready
      if (!sessionsEnabled()) return failure('sessions-disabled', 'interactive ACP sessions are disabled', 404)
      if (request.method !== 'POST' || !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '')) {
        return failure('invalid-body', 'expected a JSON POST', 400)
      }
      const parsed = handoffSchema.or(recoverySchema).safeParse(await request.json().catch(() => null))
      if (!parsed.success) return failure('invalid-body', 'a confirmed handoff is required', 400)
      try {
        const input = parsed.data
        const result = input.mode === 'copy' || input.mode === 'branch'
          ? await createNativeHandoff(scope, () => manager.conversation(input.id), input, signal)
          : await manager.takeover(input, signal)
        if (result.ok) return json(result)
        return failure(result.code, result.code, result.code === 'handoff-unavailable' ? 503 : 409)
      } catch {
        return failure('internal', 'could not create the native session', 500)
      }
    },
  }))

  if (runtimeSettings !== undefined) {
    disposers.push(scope.connection.fetch.register({
      path: SETTINGS_API_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      async fetch(request) {
        await ready
        if (request.method === 'GET') {
          return json({ ok: true, settings: runtimeSettings.view() })
        }
        let body: unknown
        try {
          body = await request.json()
        } catch {
          return failure('invalid-body', 'the request body must be JSON', 400)
        }
        try {
          const settings = await runtimeSettings.applyPatch(body)
          return json({ ok: true, settings })
        } catch (error) {
          if (error instanceof AcpSettingsValidationError) {
            return failure(error.code, error.message, 400)
          }
          scope.logger.warn(`acp-agents: runtime settings update failed: ${error instanceof Error ? error.message : String(error)}`)
          return failure('internal', 'the settings update failed', 500)
        }
      },
    }))
  }
}
