/**
 * Pure cursor-aware transcript insertion for ACP session drafts.
 *
 * Kept free of React and DOM globals so Node unit tests can exercise CJK/Latin
 * spacing, selection replacement, and surrogate-pair boundaries directly.
 *
 * @module @miorin/dsh-acp-agents/client/voice/insert-draft
 */

export interface DraftSelectionRange {
  readonly start: number
  readonly end: number
}

export type VoiceInsertOutcome =
  | {
      readonly kind: 'inserted'
      readonly text: string
      readonly inserted: string
      readonly caret: number
    }
  | { readonly kind: 'empty' }

const CJK_RE =
  /[\u2E80-\u2FFF\u3000-\u303F\u3040-\u30FF\u3100-\u312F\u31A0-\u31BF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\uAC00-\uD7AF\u{20000}-\u{2FA1F}]/u
const WORD_RE = /[0-9A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF]/
const WHITESPACE_RE = /\s/
const PUNCTUATION_RE = /\p{P}/u

function needsBoundarySpace(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return false
  if (WHITESPACE_RE.test(left) || WHITESPACE_RE.test(right)) return false
  if (CJK_RE.test(left) || CJK_RE.test(right)) return false
  if (PUNCTUATION_RE.test(right)) return false
  return WORD_RE.test(left) || WORD_RE.test(right)
}

function firstCodePoint(text: string): string | undefined {
  if (text.length === 0) return undefined
  const code = text.codePointAt(0)
  return code === undefined ? undefined : String.fromCodePoint(code)
}

function lastCodePoint(text: string): string | undefined {
  if (text.length === 0) return undefined
  const tail = text.charCodeAt(text.length - 1)
  if (tail >= 0xdc00 && tail <= 0xdfff && text.length >= 2) {
    const code = text.codePointAt(text.length - 2)
    if (code !== undefined) return String.fromCodePoint(code)
  }
  return text[text.length - 1]
}

function clampOffset(value: number, limit: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  if (value >= limit) return limit
  return Math.trunc(value)
}

/** Clamp a selection range into `[0, length]` in ascending order. */
export function clampSelectionRange(range: DraftSelectionRange, length: number): DraftSelectionRange {
  const bound = Number.isFinite(length) && length > 0 ? Math.trunc(length) : 0
  const a = clampOffset(range.start, bound)
  const b = clampOffset(range.end, bound)
  return a <= b ? { start: a, end: b } : { start: b, end: a }
}

/** Insert `transcript` into `draft` at `range`, adding single spaces only where Latin words meet. */
export function insertVoiceTranscript(
  draft: string,
  transcript: string,
  range: DraftSelectionRange,
): VoiceInsertOutcome {
  const spoken = transcript.trim()
  if (spoken === '') return { kind: 'empty' }

  const { start, end } = clampSelectionRange(range, draft.length)
  const before = draft.slice(0, start)
  const after = draft.slice(end)
  const leading = needsBoundarySpace(lastCodePoint(before), firstCodePoint(spoken)) ? ' ' : ''
  const trailing = needsBoundarySpace(lastCodePoint(spoken), firstCodePoint(after)) ? ' ' : ''
  const inserted = `${leading}${spoken}${trailing}`

  return {
    kind: 'inserted',
    text: `${before}${inserted}${after}`,
    inserted,
    caret: start + inserted.length,
  }
}
