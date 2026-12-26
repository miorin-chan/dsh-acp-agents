/**
 * Optional first-message motion, offered by the separate `dsh-first-message-motion` plugin.
 *
 * The v1 contract is structural, so this plugin has no dependency on that package. Every failure on the other
 * side is contained here: creating and opening a Session never depends on the motion.
 */

export const MESSAGE_MOTION_SERVICE = 'firstMessageMotion'

export interface FirstMessageMotionLike {
  readonly version: 1
  fly(request: {
    readonly card: HTMLElement
    readonly field: HTMLElement
    readonly sessionId: string
  }): (() => void) | undefined
}

function contain<T>(run: () => T): T | undefined {
  try {
    return run()
  } catch (error) {
    console.warn('[dsh-acp-agents] first-message motion failed', error)
    return undefined
  }
}

/** Read the optional motion service, or undefined when it is absent or speaks another version. */
export function readFirstMessageMotion(candidate: unknown): FirstMessageMotionLike | undefined {
  const motion = candidate as Partial<FirstMessageMotionLike> | null | undefined
  if (motion?.version !== 1 || typeof motion.fly !== 'function') return undefined
  return {
    version: 1,
    fly(request) {
      const cancel = contain(() => motion.fly!(request))
      return typeof cancel === 'function' ? () => { contain(cancel) } : undefined
    },
  }
}
