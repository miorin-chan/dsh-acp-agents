/**
 * DSH `ask_user_question` transcript projection for ACP form elicitation and
 * raw question tool calls.
 *
 * @module @miorin/dsh-acp-agents/dsh/elicitation-log
 */

import {
  isRecord,
  stripRecommendationMarker,
  type AcpQuestionAnswerItem,
  type AcpQuestionItem,
  type ParsedFormElicitation,
} from '../acp-client.js'

/** Question entry shaped to match DSH's logged `ask_user_question` tool arguments. */
export interface DshLoggedQuestion {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multi_select?: boolean
}

/** Answer entry shaped to match DSH's logged `ask_user_question` tool result. */
export interface DshLoggedAnswer {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

const TRAILING_REC_RE = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i
const QUESTION_TOOL_TITLE_RE = /(?:^|\b|_)(?:ask_question|ask_user_question|AskUserQuestion|request_user_input|question)(?:\b|_|$)/i

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Canonicalize an option label for DSH's logged `ask_user_question` schema,
 * appending ` (Recommended)` when marked so native renderers recognize it.
 */
export function toCanonicalDshOptionLabel(label: string, recommended: boolean): string {
  const trimmed = label.trim()
  if (!recommended || TRAILING_REC_RE.test(trimmed)) return trimmed
  return `${trimmed} (Recommended)`
}

/** Convert one normalized ACP question item into DSH's logged `ask_user_question` shape. */
export function toDshLoggedQuestion(item: AcpQuestionItem): DshLoggedQuestion {
  const base = {
    id: item.id,
    question: item.question,
    ...item.header === undefined ? {} : { header: item.header },
    ...item.detail === undefined ? {} : { detail: item.detail },
  }
  switch (item.kind) {
    case 'select': {
      const options = item.options.map(option => ({
        label: toCanonicalDshOptionLabel(option.label, option.recommended === true),
        ...option.description === undefined ? {} : { description: option.description },
      }))
      return {
        ...base,
        ...options.length > 0 ? { options } : {},
        ...item.multiSelect ? { multi_select: true } : {},
      }
    }
    case 'boolean':
      return { ...base, options: [{ label: 'Yes' }, { label: 'No' }] }
    case 'text':
    case 'number':
      return base
  }
}

/** Convert all questions inside a parsed form elicitation into DSH logged questions. */
export function toDshLoggedQuestions(parsed: ParsedFormElicitation): readonly DshLoggedQuestion[] {
  return parsed.questions.map(toDshLoggedQuestion)
}

/**
 * Project validated answers for a parsed form elicitation into DSH's logged
 * `ask_user_question` answer entries. Call only after `encodeFormElicitationAnswers` succeeds.
 */
export function buildDshLoggedAnswers(
  parsed: ParsedFormElicitation,
  answers: readonly AcpQuestionAnswerItem[],
): readonly DshLoggedAnswer[] {
  const byId = new Map<string, AcpQuestionAnswerItem>()
  for (const answer of answers) {
    byId.set(answer.id, answer)
  }

  const dshAnswers: DshLoggedAnswer[] = []
  for (const field of parsed.fields) {
    const id = field.item.id
    const answer = byId.get(id)
    const selected = answer?.selected ?? []
    const custom = (answer?.custom ?? '').trim()

    switch (field.kind) {
      case 'empty-confirm': {
        const picked = selected[0]
        if (picked === 'true') {
          dshAnswers.push({ id, selected: ['Yes'] })
          return dshAnswers
        }
        if (picked === 'false') {
          dshAnswers.push({ id, selected: ['No'] })
          return dshAnswers
        }
        break
      }

      case 'select': {
        const chosen = selected
          .map(value => field.choicesByValue.get(value))
          .filter((choice): choice is NonNullable<typeof choice> => choice !== undefined)
          .filter((choice, index, list) => list.indexOf(choice) === index)
        if (chosen.length === 0 && custom === '') {
          dshAnswers.push({ id, selected: [] })
          break
        }
        if (field.item.multiSelect) {
          dshAnswers.push({
            id,
            selected: chosen.map(choice => toCanonicalDshOptionLabel(choice.displayLabel, choice.recommended)),
            ...custom === '' ? {} : { custom },
          })
          break
        }
        const picked = chosen[0]
        if (custom !== '') {
          if (field.companionKey !== undefined && picked !== undefined && field.otherSentinelWireValue === undefined) {
            dshAnswers.push({
              id,
              selected: [toCanonicalDshOptionLabel(picked.displayLabel, picked.recommended)],
              custom,
            })
            break
          }
          dshAnswers.push({ id, selected: [], custom })
          break
        }
        dshAnswers.push({
          id,
          selected: [toCanonicalDshOptionLabel(picked!.displayLabel, picked!.recommended)],
        })
        break
      }

      case 'boolean': {
        const picked = selected[0]
        if (picked === undefined || picked === '') {
          dshAnswers.push({ id, selected: [] })
          break
        }
        dshAnswers.push({ id, selected: [picked === 'true' ? 'Yes' : 'No'] })
        break
      }

      case 'text':
      case 'number':
        if (custom === '') {
          dshAnswers.push({ id, selected: [] })
        } else {
          dshAnswers.push({ id, selected: [], custom })
        }
        break
    }
  }
  return dshAnswers
}

function hasQuestionShapeHints(entry: Record<string, unknown>): boolean {
  return typeof entry.question === 'string'
    && (Array.isArray(entry.options) || entry.is_multi_select !== undefined || entry.multiSelect !== undefined || entry.multi_select !== undefined)
}

/**
 * Recognize and normalize structured question tool calls emitted by ACP agents
 * (Antigravity `ask_question`, Claude `AskUserQuestion`, Codex
 * `request_user_input`, OpenCode `question`) into DSH's `ask_user_question`
 * transcript argument shape.
 */
export function parseRawQuestionToolInput(
  title: string,
  toolKind: string | undefined,
  rawInput: unknown,
): readonly DshLoggedQuestion[] | undefined {
  if (toolKind !== undefined) {
    const normalizedKind = toolKind.toLowerCase()
    if (normalizedKind !== 'other' && normalizedKind !== 'think') return undefined
  }
  if (!isRecord(rawInput) || !Array.isArray(rawInput.questions) || rawInput.questions.length === 0) {
    return undefined
  }
  if (!QUESTION_TOOL_TITLE_RE.test(title) && !rawInput.questions.some(entry => isRecord(entry) && hasQuestionShapeHints(entry))) {
    return undefined
  }

  const usedIds = new Set<string>()
  const normalized: DshLoggedQuestion[] = []
  for (let index = 0; index < rawInput.questions.length; index += 1) {
    const entry = rawInput.questions[index]
    if (!isRecord(entry) || typeof entry.question !== 'string' || entry.question.trim() === '') return undefined
    let id = nonEmptyString(entry.id) ?? `q${String(index)}`
    if (usedIds.has(id)) {
      let suffix = 2
      while (usedIds.has(`${id}_${String(suffix)}`)) suffix += 1
      id = `${id}_${String(suffix)}`
    }
    usedIds.add(id)

    const header = nonEmptyString(entry.header)
    const detail = nonEmptyString(entry.detail)
    const multiSelect = (entry.is_multi_select ?? entry.multiSelect ?? entry.multi_select ?? entry.multiple) === true
    let options: { readonly label: string; readonly description?: string }[] | undefined
    if (Array.isArray(entry.options)) {
      const parsedOptions: { readonly label: string; readonly description?: string }[] = []
      for (const option of entry.options) {
        if (typeof option === 'string' && option.trim() !== '') {
          const { label, recommended } = stripRecommendationMarker(option)
          parsedOptions.push({ label: toCanonicalDshOptionLabel(label, recommended) })
        } else if (isRecord(option) && typeof option.label === 'string' && option.label.trim() !== '') {
          const { label, recommended } = stripRecommendationMarker(option.label)
          const description = nonEmptyString(option.description)
          parsedOptions.push({
            label: toCanonicalDshOptionLabel(label, recommended),
            ...description === undefined ? {} : { description },
          })
        }
      }
      if (parsedOptions.length > 0) options = parsedOptions
    }

    normalized.push({
      id,
      question: entry.question.trim(),
      ...header === undefined ? {} : { header },
      ...detail === undefined ? {} : { detail },
      ...options === undefined ? {} : { options },
      ...multiSelect ? { multi_select: true } : {},
    })
  }
  return normalized
}
