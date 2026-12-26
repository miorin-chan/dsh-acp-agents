/**
 * Optional `acp.session.new` shortcut registration, Hero focus signal, and
 * reactive keycap hint for opening a new interactive ACP session.
 *
 * Defaults to `Mod+Shift+N` on Desktop to pair symmetrically with DSH's native
 * `session.new` (`Mod+N`). Web stays unbound by default because browsers
 * intercept `Cmd/Ctrl+Shift+N` and `Mod+Alt+N` belongs to `session.new`.
 */

import { modalSelector, observeComposition } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ShortcutBinding,
  ShortcutCatalogEntry,
  ShortcutCommand,
  ShortcutCommandId,
  Shortcuts,
} from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { currentConversation, type AcpSessionStore } from './session-store.js'

const COMMAND_ID = 'acp.session.new' as ShortcutCommandId
const DESKTOP_DEFAULT: ShortcutBinding = { code: 'KeyN', modifiers: ['primary', 'shift'] }
const DEFAULTS = {
  'desktop:macos': DESKTOP_DEFAULT,
  'desktop:windows': DESKTOP_DEFAULT,
  'desktop:linux': DESKTOP_DEFAULT,
} as const
const ALIASES = ['acp', 'new acp session', 'new acp chat', 'acp session'] as const

export type ShortcutHint = Pick<ShortcutCatalogEntry, 'keys' | 'aria'>

export interface HeroFocusSignal extends ObservableSnapshot<number> {
  request(): void
  take(): boolean
}

function readHint(entries: readonly ShortcutCatalogEntry[] | undefined): ShortcutHint | undefined {
  const row = entries?.find(item => item.id === COMMAND_ID)
  return row && row.issue === null && row.conflicts.length === 0 && row.keys.length > 0 ? row : undefined
}

function registerCommand(shortcuts: Pick<Shortcuts, 'register'>, command: ShortcutCommand): () => void {
  try {
    return shortcuts.register(command)
  } catch (error) {
    // Another plugin may already claim Mod+Shift+N; keep the command rebindable in Settings > Shortcuts.
    console.warn('dsh-acp-agents: the default new-session shortcut is unavailable', error)
    try {
      return shortcuts.register({ ...command, defaults: {} })
    } catch (fallbackError) {
      console.warn('dsh-acp-agents: the new-session shortcut could not be registered', fallbackError)
      return () => {}
    }
  }
}

function createListeners() {
  const set = new Set<() => void>()
  return {
    subscribe: (listener: () => void) => {
      set.add(listener)
      return () => { set.delete(listener) }
    },
    emit: () => { for (const listener of [...set]) listener() },
  }
}

/** Shared shortcut hint store, Hero focus signal, and optional `shortcuts` binder. */
export function createNewSessionShortcut() {
  let currentHint: ShortcutHint | undefined
  const hintListeners = createListeners()
  const setHint = (next: ShortcutHint | undefined): void => {
    if (next?.aria === currentHint?.aria && next?.keys.join('\0') === currentHint?.keys.join('\0')) return
    currentHint = next
    hintListeners.emit()
  }

  let focusSeq = 0
  let focusPending = false
  const focusListeners = createListeners()

  return {
    hint: {
      getSnapshot: () => currentHint,
      subscribe: hintListeners.subscribe,
    } satisfies ObservableSnapshot<ShortcutHint | undefined>,

    focus: {
      getSnapshot: () => focusSeq,
      subscribe: focusListeners.subscribe,
      request() {
        focusPending = true
        focusSeq += 1
        focusListeners.emit()
      },
      take() {
        if (!focusPending) return false
        focusPending = false
        return true
      },
    } satisfies HeroFocusSignal,

    attach(
      shortcuts: Pick<Shortcuts, 'register'> & Partial<Pick<Shortcuts, 'catalog'>>,
      options: {
        readonly label: () => string
        readonly disabledReason: () => string
        readonly isUnavailable: () => boolean
        readonly openNewSession: () => void
      },
    ): () => void {
      const stopCommand = registerCommand(shortcuts, {
        id: COMMAND_ID,
        label: options.label,
        aliases: ALIASES,
        defaults: DEFAULTS,
        regions: ['page', 'editable'],
        modals: ['sidebar'],
        resolve(context) {
          // On macOS/Windows Desktop, priority dispatch skips `command.modals`; guard dialogs explicitly.
          if (context?.modal != null && context.modal !== 'sidebar') return { status: 'pass' }
          if (options.isUnavailable()) return { status: 'blocked', reason: options.disabledReason() }
          return {
            status: 'handled',
            run: () => { if (!options.isUnavailable()) options.openNewSession() },
          }
        },
      })

      let disposed = false
      const catalog = shortcuts.catalog
      let stopCatalog: (() => void) | undefined
      if (typeof catalog?.getSnapshot === 'function' && typeof catalog.subscribe === 'function') {
        const sync = (): void => { if (!disposed) setHint(readHint(catalog.getSnapshot())) }
        sync()
        stopCatalog = catalog.subscribe(sync)
      } else {
        setHint(undefined)
      }

      return () => {
        disposed = true
        stopCatalog?.()
        setHint(undefined)
        stopCommand()
      }
    },
  }
}

const DEFAULT_STOP_SEQUENCE_MS = 500
const BLOCKED_STOP_TARGET = '[data-approval-key], [data-question-key], iframe, .xterm, [inert]'
const STOP_RESET_EVENTS = ['compositionstart', 'compositionend', 'focusin', 'pointerdown'] as const

function runningAcpConversation(store: AcpSessionStore, sessionId: string) {
  const snapshot = store.getSnapshot()
  const conv = currentConversation(snapshot, sessionId)
  if (
    conv === undefined
    || conv.released
    || (conv.status !== 'running' && conv.status !== 'starting')
    || conv.pendingPermission
    || conv.pendingQuestion
  ) {
    return undefined
  }
  return { conv, snapshot }
}

/**
 * Intercepts double-Escape (`Esc Esc`) in `document` bubble phase for running
 * ACP-owned sessions so DSH's native `stop-shortcut.ts` (listening on `window`
 * bubble) does not dispatch a failing `session/cancel` against a non-existent
 * DSH `Agent`, and routes the gesture cleanly to `store.cancel(sessionId, force)`.
 */
export function attachAcpStopShortcut(
  store: AcpSessionStore,
  getStopSequenceMs: () => number | undefined,
): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}

  const composition = observeComposition(document)
  let pending: { readonly sessionId: string; readonly region: Element; readonly deadline: number } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const reset = (): void => {
    pending = undefined
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (
      event.code !== 'Escape' || event.repeat || event.defaultPrevented
      || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey
      || event.isComposing || composition.guards(event)
      || document.querySelector(modalSelector) !== null
      || document.querySelector('dialog[open]') !== null
    ) {
      reset()
      return
    }
    const target = event.composedPath?.().find((value): value is Element => value instanceof Element)
      ?? (event.target instanceof Element ? event.target : document.activeElement)
    const occurrence = target instanceof Element ? target.closest<HTMLElement>('[data-conversation-session]') : null
    const region = target instanceof Element ? target.closest('[data-conversation-region]') : null
    const sessionId = occurrence?.dataset.conversationSession
    if (
      occurrence === null || region === null || !occurrence.contains(region)
      || (target instanceof Element && target.closest(BLOCKED_STOP_TARGET) !== null)
      || !sessionId
    ) {
      reset()
      return
    }
    const active = runningAcpConversation(store, sessionId)
    if (active === undefined) {
      reset()
      return
    }

    // Consume before window-level `dsh-client-shortcuts` sees Escape, so DSH's
    // native stop shortcut resets instead of calling `session/cancel`.
    event.preventDefault()

    const first = pending
    reset()
    if (
      first !== undefined
      && performance.now() <= first.deadline
      && first.sessionId === sessionId
      && first.region === region
    ) {
      const cancelling = active.conv.cancelling || active.snapshot.cancellingIds.includes(sessionId)
      const forceStop = cancelling && active.conv.status === 'running'
      if (!cancelling || forceStop) void store.cancel(sessionId, forceStop)
      return
    }

    const raw = getStopSequenceMs()
    const intervalMs = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STOP_SEQUENCE_MS
    pending = { sessionId, region, deadline: performance.now() + intervalMs }
    timer = setTimeout(reset, intervalMs + 1)
  }

  const offStore = store.subscribe(() => {
    if (pending !== undefined && runningAcpConversation(store, pending.sessionId) === undefined) reset()
  })

  for (const type of STOP_RESET_EVENTS) document.addEventListener(type, reset, true)
  document.addEventListener('keydown', onKeyDown)
  window.addEventListener('blur', reset)

  return () => {
    reset()
    offStore()
    composition.dispose()
    for (const type of STOP_RESET_EVENTS) document.removeEventListener(type, reset, true)
    document.removeEventListener('keydown', onKeyDown)
    window.removeEventListener('blur', reset)
  }
}
