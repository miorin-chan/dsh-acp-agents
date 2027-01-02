/**
 * DSH-specific token usage splitting for `dsh-token-meter` and `assistant/attempt`.
 *
 * @module @miorin/dsh-acp-agents/dsh/token-usage
 */

import type { AcpTokenUsage } from '../acp-client.js'

/** Validated per-turn token usage compatible with DSH `TokenUsage` and `dsh-token-meter`. */
export type NativeTokenUsage = AcpTokenUsage

/**
 * Split cumulative turn token usage into an optional synthetic
 * `assistant/attempt` (`priorUsage`) and the final `assistant/message`
 * (`finalUsage`) so DSH's `tokenUsage` keeps exact turn billing while durable
 * `contextPressure` records single-window occupancy (`contextUsedTokens`).
 */
export function splitTurnUsageForContext(
  usage: NativeTokenUsage,
  contextUsedTokens: number | undefined,
): { readonly priorUsage?: NativeTokenUsage; readonly finalUsage: NativeTokenUsage } {
  const rawCacheRead = usage.cacheReadTokens ?? 0
  const rawCacheWrite = usage.cacheWriteTokens ?? 0
  const rawInput = usage.inputTokens
  const promptTotal = rawInput + rawCacheRead + rawCacheWrite
  if (
    typeof contextUsedTokens !== 'number'
    || !Number.isSafeInteger(contextUsedTokens)
    || contextUsedTokens < 0
    || contextUsedTokens >= promptTotal
  ) {
    return { finalUsage: usage }
  }

  let finalCacheRead = Math.floor((rawCacheRead * contextUsedTokens) / promptTotal)
  let finalCacheWrite = Math.floor((rawCacheWrite * contextUsedTokens) / promptTotal)
  let finalInput = Math.floor((rawInput * contextUsedTokens) / promptTotal)
  let remainder = contextUsedTokens - (finalCacheRead + finalCacheWrite + finalInput)

  if (remainder > 0) {
    const add = Math.min(remainder, rawCacheRead - finalCacheRead)
    finalCacheRead += add
    remainder -= add
  }
  if (remainder > 0) {
    const add = Math.min(remainder, rawCacheWrite - finalCacheWrite)
    finalCacheWrite += add
    remainder -= add
  }
  if (remainder > 0) {
    const add = Math.min(remainder, rawInput - finalInput)
    finalInput += add
    remainder -= add
  }

  const priorCacheRead = rawCacheRead - finalCacheRead
  const priorCacheWrite = rawCacheWrite - finalCacheWrite
  const priorInput = rawInput - finalInput
  const hiddenPrompt = Math.max(0, (usage.totalTokens - usage.outputTokens) - promptTotal)

  const priorUsage: NativeTokenUsage = {
    inputTokens: priorInput,
    outputTokens: 0,
    totalTokens: (promptTotal - contextUsedTokens) + hiddenPrompt,
    ...usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: priorCacheRead },
    ...usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: priorCacheWrite },
  }
  const finalUsage: NativeTokenUsage = {
    inputTokens: finalInput,
    outputTokens: usage.outputTokens,
    totalTokens: contextUsedTokens + usage.outputTokens,
    ...usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: finalCacheRead },
    ...usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: finalCacheWrite },
    ...usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens },
  }
  return { priorUsage, finalUsage }
}
