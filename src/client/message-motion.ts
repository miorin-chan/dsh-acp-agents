/**
 * Optional first-message motion, offered by the separate `dsh-first-message-motion` plugin.
 *
 * The v1 contract is structural, so this plugin has no dependency on that package. Every failure on the other
 * side is contained here: creating and opening a Session never depends on the motion.
 */

export const MESSAGE_MOTION_SERVICE = 'firstMessageMotion'

/** Carry `card` to the first message of `sessionId`; the result cancels it when that Session will not open. */
export type FlyFirstMessage = (card: HTMLElement, sessionId: string) => (() => void) | undefined

interface FirstMessageMotion {
  readonly version: 1
  fly(request: { readonly card: HTMLElement; readonly field: HTMLElement; readonly sessionId: string }): () => void
}

function contain<T>(run: () => T): T | undefined {
  try {
    return run()
  } catch (error) {
    console.warn('[dsh-acp-agents] first-message motion failed', error)
    return undefined
  }
}

/** Read the service, or undefined when it is absent or speaks another version. */
export function readMessageMotion(candidate: unknown): FlyFirstMessage | undefined {
  const motion = candidate as Partial<FirstMessageMotion> | null | undefined
  if (motion?.version !== 1 || typeof motion.fly !== 'function') return undefined
  return (card, sessionId) => {
    const field = card.querySelector('textarea')
    if (field === null) return undefined
    const cancel = contain(() => motion.fly!({ card, field, sessionId }))
    return typeof cancel === 'function' ? () => { contain(cancel) } : undefined
  }
}
