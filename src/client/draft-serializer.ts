/**
 * Draft serialization and safe post-submit clearing helpers for ACP input
 * integration.
 *
 * @module @miorin/dsh-acp-agents/client/draft-serializer
 */

import type {
  ComposerAttachment,
  DraftSnapshot,
  SessionInput,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { formatQuoteText } from '@deepseek-ai/dsh-client-ui-primitives'

const QUOTE_SEPARATOR = '\n\n'

type DraftToken = { readonly kind: 'text'; text: string } | { readonly kind: 'quote'; readonly text: string }

interface DraftSpan {
  readonly offset: number
  readonly length: number
  readonly token: DraftToken
}

export type SubmittedDraft = Pick<DraftSnapshot, 'text' | 'references' | 'quotes'>

export interface SemanticInputLike extends SessionInput {
  readonly draftSnapshot?: DraftSnapshot
  setDraft(draft: string): void
}

export interface DraftReleaseHost {
  releaseDraftAttachments?(attachments: readonly ComposerAttachment[]): void
}

function pushTokenText(tokens: DraftToken[], text: string): void {
  if (text === '') return
  const last = tokens.at(-1)
  if (last?.kind === 'text') last.text += text
  else tokens.push({ kind: 'text', text })
}

function lineBreaks(whitespace: string): string {
  return whitespace.replace(/[^\n]/gu, '')
}

function joinQuoteBoundaries(tokens: readonly DraftToken[]): string {
  return tokens.map((token, index) => {
    const afterQuote = tokens[index - 1]?.kind === 'quote'
    if (token.kind === 'quote') return (afterQuote ? QUOTE_SEPARATOR : '') + formatQuoteText(token.text)
    const beforeQuote = tokens[index + 1]?.kind === 'quote'
    const start = afterQuote ? token.text.length - token.text.trimStart().length : 0
    const end = beforeQuote ? token.text.trimEnd().length : token.text.length
    if (start >= end) return afterQuote && beforeQuote ? QUOTE_SEPARATOR + lineBreaks(token.text) : ''
    return (afterQuote ? QUOTE_SEPARATOR + lineBreaks(token.text.slice(0, start)) : '')
      + token.text.slice(start, end)
      + (beforeQuote ? lineBreaks(token.text.slice(end)) + QUOTE_SEPARATOR : '')
  }).join('')
}

export function serializeDraftSnapshot(
  draft: SubmittedDraft,
  serializeReference: (source: string, ref: string) => Promise<string>,
): string | Promise<string> {
  const build = (references: readonly DraftSpan[]): string => {
    const spans = [
      ...references,
      ...(draft.quotes ?? []).map(quote => ({
        offset: quote.offset,
        length: quote.length,
        token: { kind: 'quote' as const, text: quote.text },
      })),
    ].sort((a, b) => a.offset - b.offset)
    const tokens: DraftToken[] = []
    let cursor = 0
    for (const span of spans) {
      pushTokenText(tokens, draft.text.slice(cursor, span.offset))
      if (span.token.kind === 'text') pushTokenText(tokens, span.token.text)
      else tokens.push(span.token)
      cursor = span.offset + span.length
    }
    pushTokenText(tokens, draft.text.slice(cursor))
    const first = tokens[0]
    if (first?.kind === 'text') first.text = first.text.trimStart()
    const last = tokens.at(-1)
    if (last?.kind === 'text') last.text = last.text.trimEnd()
    return joinQuoteBoundaries(tokens)
  }
  if (draft.references.length === 0) return build([])
  return Promise.all(draft.references.map(async reference => ({
    offset: reference.offset,
    length: reference.length,
    token: { kind: 'text' as const, text: await serializeReference(reference.source, reference.ref) },
  }))).then(build)
}

export function draftOf(shell: SemanticInputLike): SubmittedDraft {
  return shell.draftSnapshot ?? { text: shell.state.getSnapshot().draft, references: [] }
}

export function sameAttachments(ids: readonly string[], attachments: readonly ComposerAttachment[]): boolean {
  return ids.length === attachments.length && ids.every((id, index) => attachments[index]?.id === id)
}

export function clearSubmittedDraft(
  shell: SemanticInputLike,
  conversation: DraftReleaseHost,
  submitted: SubmittedDraft,
  attachments: readonly ComposerAttachment[],
  card?: HTMLElement | null,
): void {
  // A slow receipt must not erase newer edits, including references with unchanged display text.
  const current = draftOf(shell)
  if (JSON.stringify(submitted.references) === JSON.stringify(current.references)
    && JSON.stringify(submitted.quotes) === JSON.stringify(current.quotes)) {
    if (submitted.text === current.text) {
      shell.setDraft('')
      if (card?.hasAttribute('data-composer-expanded')) {
        card.querySelector<HTMLButtonElement>('button[aria-controls][aria-expanded="true"]')?.click()
      }
    } else if (submitted.text !== '' && current.text.startsWith(submitted.text)) {
      shell.setDraft(current.text.slice(submitted.text.length))
    }
  }
  if (attachments.length) {
    const remaining = new Set<string>(shell.state.getSnapshot().attachmentIds)
    const accepted = attachments.filter(a => remaining.has(a.id))
    for (const attachment of accepted) shell.removeAttachment(attachment.id)
    if (accepted.length) conversation.releaseDraftAttachments?.(accepted)
  }
}
