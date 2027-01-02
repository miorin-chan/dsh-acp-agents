/**
 * Re-exported `@miorin/dsh-plugin-knobs-ui/host` helpers bundled into `lib/knobs-host.js`
 * so published `lib/**` modules carry no runtime devDependency imports.
 */

import {
  softAttachStorageDomain,
  type SoftAttachStorageDomainOptions,
  type StorageDomainAttachment,
  type StorageDomainSoftAttachContext,
} from '@miorin/dsh-plugin-knobs-ui/host'

export {
  createSerialWriteQueue,
  softAttachStorageDomain,
  type SerialWriteQueue,
  type SoftAttachStorageDomainOptions,
  type StorageDomainAttachment,
  type StorageDomainSoftAttachContext,
} from '@miorin/dsh-plugin-knobs-ui/host'

/** A soft `storageDomain` attachment plus the settlement of its synchronously available first attach. */
export interface TrackedStorageDomainAttachment {
  readonly attachment: StorageDomainAttachment
  /**
   * Settles after the first `attach` finishes when a facility was available while attaching,
   * either through `ctx.get` or a synchronous `ctx.inject` callback. Resolves immediately when
   * storage arrives only later. Never rejects: attach failures go to `options.onError`.
   */
  readonly ready: Promise<void>
}

/**
 * {@link softAttachStorageDomain}, which defers `attach` to a microtask, plus a `ready` promise
 * created synchronously on arrival so callers can await the initial hydration without relying on
 * microtask ordering.
 */
export function softAttachStorageDomainTracked<TFacility>(
  ctx: StorageDomainSoftAttachContext<TFacility>,
  options: SoftAttachStorageDomainOptions<TFacility>,
): TrackedStorageDomainAttachment {
  let first: { readonly promise: Promise<void>; readonly resolve: () => void } | undefined
  const arrive = (): void => {
    if (first !== undefined) return
    let resolve!: () => void
    const promise = new Promise<void>(settle => { resolve = settle })
    first = { promise, resolve }
  }
  const inject = ctx.inject
  const tracked: StorageDomainSoftAttachContext<TFacility> = {
    get: name => {
      const facility = ctx.get?.(name)
      if (facility !== undefined) arrive()
      return facility
    },
    ...inject === undefined ? {} : {
      inject: (deps, callback) => inject.call(ctx, deps, scope => {
        arrive()
        return callback(scope)
      }),
    },
  }
  let settled = false
  const attachment = softAttachStorageDomain(tracked, {
    ...options,
    attach: async facility => {
      const settle = settled ? undefined : first
      settled = true
      try {
        return await options.attach(facility)
      } finally {
        settle?.resolve()
      }
    },
  })
  return { attachment, ready: first?.promise ?? Promise.resolve() }
}
