/**
 * Flags on native elements around our own, for style rules that change native siblings.
 *
 * @module @miorin/dsh-acp-agents/client/ancestor-flag
 */

import { useLayoutEffect, type RefObject } from 'react'

/** Set on the native composer card while ACP owns it. */
export const OWNED_COMPOSER = 'data-acp-owned'
/** Set on the native header actions while they show the live ACP badge. */
export const LIVE_HEADER = 'data-acp-live'

/**
 * Keep `flag` on the nearest ancestor of `ref` that matches `selector` for as long as `active` holds.
 *
 * Selecting that ancestor with `:has()` instead makes every change under it restyle all elements the rule could
 * reach. An inherited `@container style()` query avoids that, but Chrome 159 can keep its old result for an element
 * whose parent is shown in the same frame, which left the native permission controls hidden after ACP let go.
 */
export function useAncestorFlag(ref: RefObject<Element | null>, selector: string, flag: string, active: boolean): void {
  useLayoutEffect(() => {
    const ancestor = active ? ref.current?.closest(selector) : undefined
    ancestor?.setAttribute(flag, '')
    return () => { ancestor?.removeAttribute(flag) }
  }, [active, flag, ref, selector])
}
