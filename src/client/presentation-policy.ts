/**
 * Reactive reader and normalizer for DSH's native `ui-chat` session-detail
 * preferences (`transcriptView`, `collapseTiming`, `foldedReplies`).
 *
 * Mirrors `@deepseek-ai/dsh-client-ui-chat`'s `TranscriptViewPolicy` and
 * `presentationPolicyFor` rules over the shared `configForms.get('ui-chat')`
 * handle without importing private upstream modules or mutating user settings.
 *
 * @module @miorin/dsh-acp-agents/client/presentation-policy
 */

import type { ChatSettings, TranscriptViewMode } from '@deepseek-ai/dsh-client-ui-chat'
import type { ChatPresentationPolicy } from '@deepseek-ai/dsh-client-ui-chat/client'

export type { ChatPresentationPolicy, TranscriptViewMode }

/** Settings namespace owned by `@deepseek-ai/dsh-client-ui-chat`. */
export const CHAT_SETTINGS_NAMESPACE = 'ui-chat'

export type CollapseTiming = ChatPresentationPolicy['collapseTiming']
export type FoldedReplies = ChatPresentationPolicy['foldedReplies']

type ForwardChatPresentationPolicy = ChatPresentationPolicy & {
  /** Open program call rows and sub-calls in verbose mode (added in DSH 0.2.3-alpha.4). */
  readonly programCallsOpen: boolean
}

type ModeCapabilities = Omit<ForwardChatPresentationPolicy, 'collapseTiming' | 'foldedReplies'>

const MODE_POLICIES: Readonly<Record<TranscriptViewMode, ModeCapabilities>> = {
  compact: {
    mode: 'compact',
    foldCompletedTurns: true,
    stepGrouping: 'collapsed',
    liveProcessDetail: false,
    settledReasoningPreview: false,
    programCallsOpen: false,
  },
  standard: {
    mode: 'standard',
    foldCompletedTurns: true,
    stepGrouping: 'collapsed',
    liveProcessDetail: true,
    settledReasoningPreview: true,
    programCallsOpen: false,
  },
  detailed: {
    mode: 'detailed',
    foldCompletedTurns: true,
    stepGrouping: 'history',
    liveProcessDetail: true,
    settledReasoningPreview: true,
    programCallsOpen: false,
  },
  verbose: {
    mode: 'verbose',
    foldCompletedTurns: false,
    stepGrouping: 'none',
    liveProcessDetail: false,
    settledReasoningPreview: true,
    programCallsOpen: true,
  },
}

function buildModeRecord(
  collapseTiming: CollapseTiming,
  foldedReplies: FoldedReplies,
): Readonly<Record<TranscriptViewMode, ForwardChatPresentationPolicy>> {
  return {
    compact: { ...MODE_POLICIES.compact, collapseTiming, foldedReplies },
    standard: { ...MODE_POLICIES.standard, collapseTiming, foldedReplies },
    detailed: { ...MODE_POLICIES.detailed, collapseTiming, foldedReplies },
    verbose: { ...MODE_POLICIES.verbose, collapseTiming, foldedReplies },
  }
}

const TIMING_POLICIES: Readonly<Record<
  CollapseTiming,
  Readonly<Record<FoldedReplies, Readonly<Record<TranscriptViewMode, ChatPresentationPolicy>>>>
>> = {
  completion: {
    all: buildModeRecord('completion', 'all'),
    final: buildModeRecord('completion', 'final'),
  },
  'next-input': {
    all: buildModeRecord('next-input', 'all'),
    final: buildModeRecord('next-input', 'final'),
  },
}

/**
 * Resolve DSH's client default when `ui-chat.transcriptView` is unset:
 * Desktop (`'dshDesktop' in globalThis`) defaults to `'standard'`, while
 * non-Desktop Web defaults to `'detailed'`.
 */
export function defaultTranscriptViewMode(isDesktop?: boolean): TranscriptViewMode {
  const desktop = isDesktop ?? ('dshDesktop' in globalThis)
  return desktop ? 'standard' : 'detailed'
}

/**
 * Normalize a raw `transcriptView` value, mapping legacy `'normal'` and
 * `'expanded'` settings to `'detailed'` and falling back to `defaultMode`
 * for `null`, `undefined`, or unrecognized values.
 */
export function normalizeTranscriptViewMode(
  raw: unknown,
  defaultMode: TranscriptViewMode = defaultTranscriptViewMode(),
): TranscriptViewMode {
  switch (raw) {
    case 'compact':
    case 'standard':
    case 'detailed':
    case 'verbose':
      return raw
    case 'normal':
    case 'expanded':
      return 'detailed'
    default:
      return defaultMode
  }
}

/** Normalize `collapseTiming`, defaulting to immediate `'completion'` folding. */
export function normalizeCollapseTiming(raw: unknown): CollapseTiming {
  return raw === 'next-input' ? 'next-input' : 'completion'
}

/** Normalize `foldedReplies`, defaulting to keeping `'all'` assistant replies visible. */
export function normalizeFoldedReplies(raw: unknown): FoldedReplies {
  return raw === 'final' ? 'final' : 'all'
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined
}

/**
 * Derive a referentially stable `ChatPresentationPolicy` from raw `ui-chat`
 * settings values.
 */
export function resolveChatPresentationPolicy(
  raw?: Partial<ChatSettings> | Readonly<Record<string, unknown>> | null | undefined,
  defaultMode: TranscriptViewMode = defaultTranscriptViewMode(),
): ChatPresentationPolicy {
  const record = asRecord(raw)
  const mode = normalizeTranscriptViewMode(record?.transcriptView, defaultMode)
  const timing = normalizeCollapseTiming(record?.collapseTiming)
  const replies = normalizeFoldedReplies(record?.foldedReplies)
  return TIMING_POLICIES[timing][replies][mode]
}

/** Narrow structural contract for `configForms.get('ui-chat')`. */
export interface ChatSettingsFormLike {
  getSnapshot(): { readonly value?: unknown }
  subscribe(listener: () => void): () => void
}

/** External-store adapter bridging `configForms.get('ui-chat')` into React. */
export interface PresentationRuntime {
  attach(form: ChatSettingsFormLike): void
  detach(form?: ChatSettingsFormLike): void
  getSnapshot(): ChatPresentationPolicy
  subscribe(listener: () => void): () => void
}

export function isChatSettingsForm(value: unknown): value is ChatSettingsFormLike {
  return typeof value === 'object'
    && value !== null
    && typeof (value as ChatSettingsFormLike).getSnapshot === 'function'
    && typeof (value as ChatSettingsFormLike).subscribe === 'function'
}

/** Create a tear-safe observable store tracking DSH's `ui-chat` presentation settings. */
export function createPresentationRuntime(
  resolveDefaultMode: () => TranscriptViewMode = defaultTranscriptViewMode,
): PresentationRuntime {
  let attached: ChatSettingsFormLike | undefined
  let unsubscribeForm: (() => void) | undefined
  let current: ChatPresentationPolicy = resolveChatPresentationPolicy(undefined, resolveDefaultMode())
  const listeners = new Set<() => void>()

  const notify = (): void => {
    for (const listener of listeners) listener()
  }

  const sync = (): void => {
    const rawValue = attached?.getSnapshot().value
    const next = resolveChatPresentationPolicy(asRecord(rawValue), resolveDefaultMode())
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

    getSnapshot(): ChatPresentationPolicy {
      if (attached === undefined) {
        current = resolveChatPresentationPolicy(undefined, resolveDefaultMode())
      }
      return current
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
