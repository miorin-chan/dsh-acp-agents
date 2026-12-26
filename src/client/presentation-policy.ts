/**
 * Reactive reader and normalizer for DSH's native `ui-conversation`
 * busy-submission preference (`busyEnter`).
 *
 * Mirrors `@deepseek-ai/dsh-client-ui-conversation`'s `busyEnter` and
 * `resolveSubmitMode` rules over the shared
 * `configForms.get('ui-conversation')` handle without importing private
 * upstream modules or mutating user settings.
 * Copyright (c) 2026 DeepSeek. MIT License, see ../../THIRD-PARTY-NOTICES.md.
 *
 * @module @miorin/dsh-acp-agents/client/presentation-policy
 */

/** Settings namespace owned by `@deepseek-ai/dsh-client-ui-conversation`. */
export const CONVERSATION_SETTINGS_NAMESPACE = 'ui-conversation'

/** Busy-Enter behavior shared with DSH's native `ui-conversation` settings. */
export type BusyEnterBehavior = 'queue' | 'steer'

/** Delivery mode resolved for one busy-state composer submission gesture. */
export type BusySubmitMode = 'queue' | 'steer'

/** Narrow structural contract for `configForms.get('ui-conversation')`. */
export interface ChatSettingsFormLike {
  getSnapshot(): { readonly value?: unknown }
  subscribe(listener: () => void): () => void
}

/** External-store adapter bridging `configForms.get('ui-conversation')` (`busyEnter`) into React. */
export interface SubmissionRuntime {
  attach(form: ChatSettingsFormLike): void
  detach(form?: ChatSettingsFormLike): void
  getSnapshot(): BusyEnterBehavior
  subscribe(listener: () => void): () => void
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined
}

/** Normalize a raw `busyEnter` preference, defaulting to `'queue'` like DSH native. */
export function normalizeBusyEnterBehavior(raw: unknown): BusyEnterBehavior {
  return raw === 'steer' ? 'steer' : 'queue'
}

/**
 * Resolve one busy-state submission gesture against DSH's `busyEnter` preference.
 * Mirrors `@deepseek-ai/dsh-client-ui-conversation`'s `resolveSubmitMode`:
 * plain Enter / primary button uses `preferred`, while Cmd/Ctrl+Enter uses the
 * complementary behavior when mid-turn steering is available.
 */
export function resolveBusySubmitMode(
  preferred: BusyEnterBehavior,
  running: boolean,
  accelerated: boolean,
  steeringAvailable: boolean,
): BusySubmitMode {
  if (!running || !steeringAvailable) return 'queue'
  if (!accelerated) return preferred
  return preferred === 'queue' ? 'steer' : 'queue'
}

export function isChatSettingsForm(value: unknown): value is ChatSettingsFormLike {
  return typeof value === 'object'
    && value !== null
    && typeof (value as ChatSettingsFormLike).getSnapshot === 'function'
    && typeof (value as ChatSettingsFormLike).subscribe === 'function'
}

/** Create a tear-safe observable store tracking DSH's `ui-conversation.busyEnter` setting. */
export function createSubmissionRuntime(): SubmissionRuntime {
  let attached: ChatSettingsFormLike | undefined
  let unsubscribeForm: (() => void) | undefined
  let current: BusyEnterBehavior = 'queue'
  const listeners = new Set<() => void>()

  const notify = (): void => {
    for (const listener of listeners) listener()
  }

  const sync = (): void => {
    const rawValue = attached?.getSnapshot().value
    const record = asRecord(rawValue)
    const next = normalizeBusyEnterBehavior(record?.busyEnter)
    if (next === current) return
    current = next
    notify()
  }

  return {
    attach(form: ChatSettingsFormLike): void {
      if (attached === form) {
        sync()
        return
      }
      unsubscribeForm?.()
      attached = form
      unsubscribeForm = form.subscribe(sync)
      sync()
    },

    detach(form?: ChatSettingsFormLike): void {
      if (form !== undefined && attached !== form) return
      unsubscribeForm?.()
      unsubscribeForm = undefined
      attached = undefined
      sync()
    },

    getSnapshot(): BusyEnterBehavior {
      if (attached === undefined) {
        current = 'queue'
      }
      return current
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
