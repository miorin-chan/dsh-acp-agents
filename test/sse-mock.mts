/**
 * Controllable SSE stream and fetch URL normalizer shared by ACP client unit tests.
 */

export interface MockSseStream {
  readonly response: Response
  readonly closed: boolean
  emit(event: string, data: unknown): void
  error(err?: unknown): void
  close(): void
}

const ENCODER = new TextEncoder()

export function toUrl(input: string | URL | Request): URL {
  if (input instanceof URL) return input
  const raw = typeof input === 'string' ? input : input.url
  const base = typeof globalThis.document === 'object' && globalThis.document !== null && 'baseURI' in globalThis.document
    ? String((globalThis.document as { baseURI?: string }).baseURI || 'https://example.invalid/')
    : 'https://example.invalid/'
  return new URL(raw, base)
}

export function createMockSseStream(init?: RequestInit): MockSseStream {
  let closed = false
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined

  const finish = (): void => {
    closed = true
    init?.signal?.removeEventListener('abort', onAbort)
  }

  const onAbort = (): void => {
    if (closed) return
    finish()
    try { controllerRef?.close() } catch { /* already closed */ }
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller
      if (init?.signal?.aborted) {
        onAbort()
      } else {
        init?.signal?.addEventListener('abort', onAbort, { once: true })
      }
    },
    cancel() {
      finish()
    },
  })

  const response = new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  })

  return {
    response,
    get closed() { return closed },
    emit(event: string, data: unknown): void {
      if (closed || controllerRef === undefined) return
      const text = typeof data === 'string' ? data : JSON.stringify(data)
      controllerRef.enqueue(ENCODER.encode(`event: ${event}\ndata: ${text}\n\n`))
    },
    error(err?: unknown): void {
      if (closed) return
      finish()
      try { controllerRef?.error(err ?? new Error('SSE stream failed')) } catch { /* already closed */ }
    },
    close(): void {
      if (closed) return
      finish()
      try { controllerRef?.close() } catch { /* already closed */ }
    },
  }
}
