/**
 * Application-wide shortcut registration and reactive tooltip hint state for
 * opening the ACP Hero launcher ("New ACP Session").
 *
 * Defaults to `Mod+Shift+N` on Desktop (`desktop:macos`, `desktop:windows`,
 * `desktop:linux`) to pair symmetrically with DSH's native `session.new`
 * (`Mod+N`). Web profiles stay unbound by default because browsers intercept
 * `Cmd/Ctrl+Shift+N` at the chrome layer (New Incognito/Private Window or
 * Reopen Closed Window), Linux Web rejects that combination, and `Mod+Alt+N`
 * already belongs to native `session.new`. Users on any platform can customize
 * or clear the binding in DSH's Settings > Shortcuts.
 *
 * @module @miorin/dsh-acp-agents/client/shortcut
 */

import type {
  ShortcutBinding,
  ShortcutCatalogEntry,
  ShortcutCommand,
  ShortcutCommandId,
  Shortcuts,
} from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ShortcutProfile } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

/** Stable command identity shown in Settings > Shortcuts. */
export const NEW_ACP_SESSION_SHORTCUT_ID = 'acp.session.new' as ShortcutCommandId

const DESKTOP_DEFAULT_BINDING: ShortcutBinding = {
  code: 'KeyN',
  modifiers: ['primary', 'shift'],
}

/**
 * Per-profile defaults for `acp.session.new`.
 *
 * Web profiles are intentionally omitted so browsers do not swallow a default
 * Incognito/Private Window chord; Web users can still bind a browser-supported
 * chord in Settings > Shortcuts.
 */
export const NEW_ACP_SESSION_DEFAULTS: Readonly<Partial<Record<ShortcutProfile, ShortcutBinding>>> = Object.freeze({
  'desktop:macos': DESKTOP_DEFAULT_BINDING,
  'desktop:windows': DESKTOP_DEFAULT_BINDING,
  'desktop:linux': DESKTOP_DEFAULT_BINDING,
})

const NEW_ACP_SESSION_ALIASES = ['acp', 'new acp session', 'new acp chat', 'acp session'] as const

/** Effective keycap presentation for buttons and tooltips. */
export interface ShortcutHint {
  readonly keys: readonly string[]
  readonly aria: string | undefined
}

/** Observable effective binding hint for `acp.session.new`. */
export interface ShortcutHintStore {
  getSnapshot(): ShortcutHint | undefined
  subscribe(listener: () => void): () => void
  attach(catalog: ObservableSnapshot<readonly ShortcutCatalogEntry[]> | undefined): () => void
}

function sameKeys(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function sameHint(left: ShortcutHint | undefined, right: ShortcutHint | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.aria === right.aria && sameKeys(left.keys, right.keys)
}

function readEffectiveHint(entries: readonly ShortcutCatalogEntry[] | undefined): ShortcutHint | undefined {
  const row = entries?.find(item => item.id === NEW_ACP_SESSION_SHORTCUT_ID)
  if (row === undefined || row.issue !== null || row.conflicts.length > 0 || row.keys.length === 0) {
    return undefined
  }
  return { keys: row.keys, aria: row.aria }
}

/** Create a reference-stable store tracking the effective `acp.session.new` binding. */
export function createShortcutHintStore(): ShortcutHintStore {
  let current: ShortcutHint | undefined
  let activeCatalog: ObservableSnapshot<readonly ShortcutCatalogEntry[]> | undefined
  const listeners = new Set<() => void>()

  const publish = (next: ShortcutHint | undefined): void => {
    if (sameHint(current, next)) return
    current = next
    for (const listener of [...listeners]) listener()
  }

  return {
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    attach(catalog) {
      activeCatalog = catalog
      if (catalog === undefined) {
        publish(undefined)
        return () => {}
      }
      const sync = (): void => {
        if (activeCatalog !== catalog) return
        try {
          publish(readEffectiveHint(catalog.getSnapshot()))
        } catch {
          publish(undefined)
        }
      }
      sync()
      let unsubscribe: (() => void) | undefined
      try {
        unsubscribe = catalog.subscribe(sync)
      } catch {
        unsubscribe = undefined
      }
      return () => {
        unsubscribe?.()
        if (activeCatalog === catalog) {
          activeCatalog = undefined
          publish(undefined)
        }
      }
    },
  }
}

/** One-shot focus request bridge between panel triggers and `AcpHeroPage`. */
export interface HeroFocusController {
  getSnapshot(): number
  subscribe(listener: () => void): () => void
  request(): void
  isPending(): boolean
  consume(): void
  clear(): void
}

/** Create a StrictMode-safe focus request bridge for the Hero composer. */
export function createHeroFocusController(): HeroFocusController {
  let seq = 0
  let pending = false
  const listeners = new Set<() => void>()

  return {
    getSnapshot: () => seq,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    request() {
      pending = true
      seq += 1
      for (const listener of [...listeners]) listener()
    },
    isPending: () => pending,
    consume() {
      pending = false
    },
    clear() {
      pending = false
    },
  }
}

export interface NewSessionShortcutOptions {
  readonly label: () => string
  readonly disabledReason: () => string
  readonly isUnavailable: () => boolean
  readonly openNewSession: () => void
}

/**
 * Register the `acp.session.new` shortcut command with graceful unbound fallback
 * when another plugin already owns `Mod+Shift+N` on the active profile.
 */
export function installNewSessionShortcut(
  shortcuts: Pick<Shortcuts, 'register'>,
  options: NewSessionShortcutOptions,
): () => void {
  const command: ShortcutCommand = {
    id: NEW_ACP_SESSION_SHORTCUT_ID,
    label: options.label,
    aliases: NEW_ACP_SESSION_ALIASES,
    defaults: NEW_ACP_SESSION_DEFAULTS,
    regions: ['page', 'editable'],
    modals: ['sidebar'],
    resolve(context) {
      // An open dialog owns input; on macOS/Windows Desktop, priority dispatch
      // bypasses `command.modals`, so guard explicitly while still allowing the
      // narrow-screen sidebar navigation drawer.
      if (context?.modal !== null && context?.modal !== undefined && context.modal !== 'sidebar') {
        return { status: 'pass' }
      }
      if (options.isUnavailable()) {
        return { status: 'blocked', reason: options.disabledReason() }
      }
      return {
        status: 'handled',
        run: () => {
          if (options.isUnavailable()) return
          options.openNewSession()
        },
      }
    },
  }

  try {
    return shortcuts.register(command)
  } catch (error) {
    // Another command may already own Mod+Shift+N on this profile. Keep the
    // action discoverable and rebindable in Settings > Shortcuts.
    console.warn('dsh-acp-agents: the default new-session shortcut is unavailable', error)
    try {
      return shortcuts.register({ ...command, defaults: {} })
    } catch (fallbackError) {
      console.warn('dsh-acp-agents: the new-session shortcut could not be registered', fallbackError)
      return () => {}
    }
  }
}
