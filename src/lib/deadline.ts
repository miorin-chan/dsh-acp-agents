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

/** Start one budget at the entry point. Only its owner clears the timer. */
export function createAcpDeadline(
  profileId: string,
  timeoutMs: number,
  onTimeout?: (reason: AcpTimeoutError) => void,
): AcpDeadline {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    // Let the provider capture the timeout reason before host disposal sends a generic cancellation.
    const reason = new AcpTimeoutError(profileId, timeoutMs)
    controller.abort(reason)
    onTimeout?.(reason)
  }, timeoutMs)
  return { signal: controller.signal, clear: () => clearTimeout(timer) }
}
