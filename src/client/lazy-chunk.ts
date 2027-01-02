/**
 * Lightweight cached loader for package-local lazy client chunks.
 *
 * Caches resolved modules, drops rejected promises so subsequent attempts can
 * retry, logs failures with `console.warn`, and skips side-effect callbacks
 * when the owning plugin scope has already been disposed.
 *
 * @module @miorin/dsh-acp-agents/client/lazy-chunk
 */

import { useEffect, useState } from 'react'

export interface LazyChunkLoader<T> {
  readonly get: () => T | undefined
  readonly load: () => Promise<T>
  readonly dispose: () => void
}

export function createLazyChunkLoader<T>(
  label: string,
  fetcher: () => Promise<T>,
  onLoaded?: (mod: T) => (() => void) | void,
): LazyChunkLoader<T> {
  let disposed = false
  let cached: T | undefined
  let inflight: Promise<T> | undefined
  let initialized = false
  let cleanup: (() => void) | undefined

  const init = (mod: T): void => {
    if (disposed || initialized) return
    initialized = true
    const result = onLoaded?.(mod)
    if (typeof result === 'function') cleanup = result
  }

  return {
    get: () => cached,
    load(): Promise<T> {
      if (cached !== undefined) {
        init(cached)
        return Promise.resolve(cached)
      }
      inflight ??= fetcher().then(
        mod => {
          cached = mod
          init(mod)
          return mod
        },
        error => {
          inflight = undefined
          console.warn(`[dsh-acp-agents] Failed to load ${label} chunk`, error)
          throw error
        },
      )
      return inflight
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      cleanup?.()
      cleanup = undefined
      initialized = false
    },
  }
}

export interface LazyChunkState<T> {
  readonly mod: T | undefined
  readonly error: string | undefined
  readonly retry: () => void
}

export function useLazyChunk<T>(loader: LazyChunkLoader<T>, enabled: boolean): LazyChunkState<T> {
  const [mod, setMod] = useState<T | undefined>(() => loader.get())
  const [error, setError] = useState<string | undefined>(undefined)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!enabled) return
    const existing = loader.get()
    if (existing !== undefined) {
      setError(undefined)
      if (mod !== existing) setMod(existing)
      return
    }
    let active = true
    void loader.load().then(
      loaded => {
        if (!active) return
        setError(undefined)
        setMod(loaded)
      },
      err => {
        if (!active) return
        setError(err instanceof Error ? err.message : String(err))
      },
    )
    return () => { active = false }
  }, [enabled, loader, mod, attempt])

  return {
    mod,
    error,
    retry: () => {
      setError(undefined)
      setAttempt(prev => prev + 1)
    },
  }
}
