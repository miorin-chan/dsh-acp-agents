import { MAX_TIMER_DELAY_MS } from './acp-core.js'

/** A run exceeded its configured execution budget. */
export class AcpTimeoutError extends Error {
  constructor(profileId: string, timeoutMs: number)
  constructor(timeout: AcpTimeoutError, cleanup: string)
  constructor(profileOrTimeout: string | AcpTimeoutError, detail: number | string) {
    if (typeof profileOrTimeout === 'string') {
      super(`ACP ${profileOrTimeout} timed out after ${String(detail)} ms`)
    } else {
      super(`${profileOrTimeout.message}\n${detail}`, { cause: profileOrTimeout })
    }
    this.name = 'AcpTimeoutError'
  }
}

export interface AcpDeadline {
  readonly signal: AbortSignal
  clear(): void
}

/** Resolve the effective execution timeout from highest-precedence overrides (`0` disables). */
export function resolveTimeoutMs(...candidates: readonly (number | undefined)[]): number | undefined {
  for (const value of candidates) {
    if (value !== undefined) return value > 0 ? value : undefined
  }
  return undefined
}

/** Schedule a callback after any positive safe-integer delay without overflowing 32-bit timers. */
export function scheduleLongTimeout(callback: () => void, delayMs: number): () => void {
  let remaining = delayMs
  let cleared = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (): void => {
    const step = Math.min(remaining, MAX_TIMER_DELAY_MS)
    timer = setTimeout(() => {
      timer = undefined
      if (cleared) return
      remaining -= step
      if (remaining > 0) arm()
      else callback()
    }, step)
  }
  arm()
  return () => {
    cleared = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
}

/** Start one budget at the entry point. Only its owner clears the timer. */
export function createAcpDeadline(
  profileId: string,
  timeoutMs: number,
  onTimeout?: (reason: AcpTimeoutError) => void,
): AcpDeadline {
  const controller = new AbortController()
  const clear = scheduleLongTimeout(() => {
    // Let the provider capture the timeout reason before host disposal sends a generic cancellation.
    const reason = new AcpTimeoutError(profileId, timeoutMs)
    controller.abort(reason)
    onTimeout?.(reason)
  }, timeoutMs)
  return { signal: controller.signal, clear }
}
