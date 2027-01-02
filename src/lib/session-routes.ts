/**
 * Authenticated HTTP and SSE surface for interactive ACP sessions.
 *
 * Exposes same-origin routes under `/api/acp-agents/sessions`:
 * - `GET  /events`: Server-Sent Events pushing `state`, `conversation`, and `deleted`
 * - `GET  /state`: snapshot (supports `?sinceRevision=N` returning 204)
 * - `GET  /conversation`: binding metadata (supports `?sinceRevision=N` returning 204)
 * - `POST /action`: JSON-validated lifecycle, prompt, permission, release, and delete mutations
 *
 * @module @miorin/dsh-acp-agents/session-routes
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { AcpError } from './acp-core.js'
import { AcpModelConflictError, AcpQueueChangedError, AcpQueueStorageError } from './prompt-queue.js'
import {
  emptyResponse,
  encodeSseComment,
  encodeSseEvent,
  jsonResponse,
  readJsonBody,
  registerFetchRoutes,
  SSE_RESPONSE_HEADERS,
} from './http-bridge.js'
import { AcpSettingsValidationError, type AcpRuntimeSettingsStore } from './runtime-settings.js'
import { AcpHandoffStorageError, AcpOwnershipError, type AcpSessionManager, type SessionChange } from './session-manager.js'
import { MAX_ACTION_BODY_BYTES, SETTINGS_API_PATH } from './session-protocol.js'
import { actionSchema } from './session-schema.js'

export const SESSION_API_PREFIX = '/api/acp-agents/sessions'
const STREAM_COALESCE_MS = 50
const KEEPALIVE_MS = 25_000

function json(value: unknown, status = 200): Response {
  return jsonResponse(value, status)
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
  const keepalive = encoder.encode(encodeSseComment('keepalive'))
  let cleanup = (): void => {}
  let flushNow = (): void => {}

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      let lastStateRevision = -1
      let lastConvRevision = -1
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
          const payload = encoder.encode(encodeSseEvent({ event: 'state', data: JSON.stringify(state) }))
          if (enqueue(payload)) lastStateRevision = state.revision
        }
        if (watchId !== undefined) {
          const conversation = manager.conversation(watchId)
          if (conversation === undefined) {
            if (lastConvRevision !== -1 && !deletedSent) {
              const payload = encoder.encode(encodeSseEvent({ event: 'deleted', data: JSON.stringify({ id: watchId }) }))
              if (enqueue(payload)) {
                deletedSent = true
              }
            }
          } else if (conversation.revision !== lastConvRevision) {
            const payload = encoder.encode(
              encodeSseEvent({ event: 'conversation', data: JSON.stringify({ revision: conversation.revision, conversation }) }),
            )
            if (enqueue(payload)) {
              lastConvRevision = conversation.revision
              deletedSent = false
            }
          }
        }
      }

      let sending = false
      const flush = (): void => {
        if (closed || sending || (controller.desiredSize ?? 0) <= 0) return
        sending = true
        try { sendChanges() } finally { sending = false }
      }
      flushNow = flush

      const onChange = (change: SessionChange): void => {
        if (closed) return
        if (change.kind === 'conversation' && watchId !== change.id && manager.stateRevision === lastStateRevision) {
          return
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

  return new Response(body, { headers: SSE_RESPONSE_HEADERS })
}

/**
 * Register the interactive session routes on `ctx.connection`.
 * @param scope - Host context already holding `connection`.
 * @param manager - interactive ACP session manager.
 * @param ready - resolves once persisted bindings have been restored.
 */
export function registerSessionRoutes(
  scope: Pick<Context, 'connection' | 'effect' | 'logger'>,
  manager: AcpSessionManager,
  ready: Promise<void>,
  runtimeSettings?: AcpRuntimeSettingsStore,
): void {
  const lifetime = new AbortController()
  let sessionsAbort = new AbortController()
  const sessionsEnabled = (): boolean => runtimeSettings === undefined || runtimeSettings.sessionsEnabled()
  const unsubscribeSettings = runtimeSettings?.subscribe(() => {
    if (!runtimeSettings.sessionsEnabled()) {
      sessionsAbort.abort()
      sessionsAbort = new AbortController()
    }
  })

  scope.effect(() => () => {
    unsubscribeSettings?.()
    lifetime.abort()
    sessionsAbort.abort()
  }, 'acp-agents: interactive session route lifecycle')

  const wrap = (handler: (request: Request, signal: AbortSignal) => Promise<Response>) => async (
    request: Request,
    context: { signal: AbortSignal },
  ): Promise<Response> => {
    try {
      return await handler(request, context.signal)
    } catch (error) {
      scope.logger.warn(`acp-agents: interactive session route failed: ${error instanceof Error ? error.message : String(error)}`)
      return failure('internal', 'the ACP request failed', 500)
    }
  }

  const routes: Parameters<typeof registerFetchRoutes>[1][number][] = [
    {
      path: `${SESSION_API_PREFIX}/events`,
      methods: ['GET'],
      requestBody: 'buffered',
      handle: wrap(async (request, routeSignal) => {
        await ready
        if (!sessionsEnabled()) return failure('sessions-disabled', 'interactive ACP sessions are disabled', 404)
        const signal = AbortSignal.any([routeSignal, sessionsAbort.signal])
        const idParam = new URL(request.url).searchParams.get('id')
        const watchId = idParam !== null && idParam.trim() !== '' ? idParam : undefined
        return streamEvents(manager, watchId, signal)
      }),
    },
    {
      path: `${SESSION_API_PREFIX}/state`,
      methods: ['GET'],
      requestBody: 'buffered',
      handle: wrap(async request => {
        await ready
        if (!sessionsEnabled()) return failure('sessions-disabled', 'interactive ACP sessions are disabled', 404)
        const since = parseRevision(new URL(request.url))
        const state = manager.state()
        if (since !== undefined && state.revision === since) {
          return emptyResponse(204)
        }
        return json(state)
      }),
    },
    {
      path: `${SESSION_API_PREFIX}/conversation`,
      methods: ['GET'],
      requestBody: 'buffered',
      handle: wrap(async request => {
        await ready
        if (!sessionsEnabled()) return failure('sessions-disabled', 'interactive ACP sessions are disabled', 404)
        const url = new URL(request.url)
        const id = url.searchParams.get('id')
        if (id === null || id.trim() === '') return failure('invalid-id', 'a conversation id is required', 400)
        const conversation = manager.conversation(id)
        if (conversation === undefined) return failure('not-found', 'conversation not found', 404)
        const since = parseRevision(url)
        if (since !== undefined && conversation.revision === since) {
          return emptyResponse(204)
        }
        return json({ revision: conversation.revision, conversation })
      }),
    },
    {
      path: `${SESSION_API_PREFIX}/external`,
      methods: ['GET'],
      requestBody: 'buffered',
      handle: wrap(async request => {
        await ready
        if (!sessionsEnabled()) return failure('sessions-disabled', 'interactive ACP sessions are disabled', 404)
        const url = new URL(request.url)
        const profileId = url.searchParams.get('profileId')
        if (profileId === null || profileId.trim() === '') {
          return failure('invalid-profile', 'a profileId query parameter is required', 400)
        }
        const cwd = url.searchParams.get('cwd') ?? undefined
        const cursor = url.searchParams.get('cursor') ?? undefined
        try {
          const result = await manager.listExternalSessions(profileId.trim(), {
            ...cwd !== undefined && cwd.trim() !== '' ? { cwd } : {},
            ...cursor !== undefined && cursor.trim() !== '' ? { cursor } : {},
          })
          return json({ ok: true, ...result })
        } catch (error) {
          if (error instanceof AcpError) {
            const status = error.stage === 'session' ? 409 : 400
            return failure(error.stage, error.message, status)
          }
          scope.logger.warn(`acp-agents: external session listing failed: ${error instanceof Error ? error.message : String(error)}`)
          return failure('internal', 'the ACP request failed', 500)
        }
      }),
    },
    {
      path: `${SESSION_API_PREFIX}/action`,
      methods: ['POST'],
      requestBody: 'buffered',
      handle: wrap(async request => {
        await ready
        if (!sessionsEnabled()) return failure('sessions-disabled', 'interactive ACP sessions are disabled', 404)
        const bodyResult = await readJsonBody(request, {
          allowMissingContentType: true,
          maxBytes: MAX_ACTION_BODY_BYTES,
          formatError: ({ reason, status }) => reason === 'payload-too-large'
            ? failure('body-too-large', `the request body exceeds ${MAX_ACTION_BODY_BYTES / 1024 ** 2} MiB`, status)
            : failure('invalid-body', 'the request body must be JSON', 400),
        })
        if (!bodyResult.ok) return bodyResult.response
        const parsed = actionSchema.safeParse(bodyResult.value)
        if (!parsed.success) {
          const summary = parsed.error.issues
            .slice(0, 3)
            .map(issue => issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message)
            .join('; ')
          return failure(
            'invalid-action',
            summary !== '' ? `the action is malformed: ${summary}` : 'the action is malformed',
            400,
          )
        }
        try {
          const id = await manager.act(parsed.data)
          return json({ ok: true, ...id === undefined ? {} : { id } })
        } catch (error) {
          if (error instanceof AcpOwnershipError) return failure('released', error.message, 409)
          if (error instanceof AcpModelConflictError) return failure('model-conflict', error.message, 409)
          if (error instanceof AcpHandoffStorageError) return failure('handoff-storage', error.message, 409)
          if (error instanceof AcpQueueStorageError) return failure('queue-storage', error.message, 409)
          if (error instanceof AcpQueueChangedError) return failure('queue-changed', error.message, 409)
          if (error instanceof AcpError) {
            const status = error.stage === 'session' ? 409 : 400
            return failure(error.stage, error.message, status)
          }
          scope.logger.warn(`acp-agents: interactive session action failed: ${error instanceof Error ? error.message : String(error)}`)
          return failure('internal', 'the ACP action failed', 500)
        }
      }),
    },
  ]

  if (runtimeSettings !== undefined) {
    routes.push({
      path: SETTINGS_API_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      handle: wrap(async request => {
        await ready
        if (request.method === 'GET') {
          return json({ ok: true, settings: runtimeSettings.view() })
        }
        const bodyResult = await readJsonBody(request, {
          allowMissingContentType: true,
          formatError: () => failure('invalid-body', 'the request body must be JSON', 400),
        })
        if (!bodyResult.ok) return bodyResult.response
        try {
          const settings = await runtimeSettings.applyPatch(bodyResult.value)
          return json({ ok: true, settings })
        } catch (error) {
          if (error instanceof AcpSettingsValidationError) {
            return failure(error.code, error.message, 400)
          }
          scope.logger.warn(`acp-agents: runtime settings update failed: ${error instanceof Error ? error.message : String(error)}`)
          return failure('internal', 'the settings update failed', 500)
        }
      }),
    })
  }

  registerFetchRoutes(scope, routes, {
    signal: lifetime.signal,
    description: 'acp-agents: interactive session routes',
  })
}
