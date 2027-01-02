/**
 * Pure option projection, validation, and answer encoding helpers for ACP
 * interactive form elicitations.
 *
 * @module @miorin/dsh-acp-agents/client/question-validation
 */

import type {
  AcpQuestionAnswerItem,
  AcpQuestionItem,
  AcpQuestionOption,
} from '../lib/session-protocol.js'
import type { SessionT } from './locale.js'
import { EMPTY_DRAFT, type DraftAnswer } from './question-draft-store.js'

const codePointLength = (text: string): number => Array.from(text).length

export function optionsOf(question: AcpQuestionItem, t: SessionT): readonly AcpQuestionOption[] {
  switch (question.kind) {
    case 'select':
      return question.options
    case 'boolean':
      return [
        { value: 'true', label: t('questionYes') },
        { value: 'false', label: t('questionNo') },
      ]
    case 'text':
    case 'number':
      return []
  }
}

export const isMultiSelect = (question: AcpQuestionItem): boolean =>
  question.kind === 'select' && question.multiSelect

export function allowsCustom(question: AcpQuestionItem): boolean {
  switch (question.kind) {
    case 'select':
      return question.allowCustom
    case 'boolean':
      return false
    case 'text':
    case 'number':
      return true
  }
}

export const inputModeOf = (question: AcpQuestionItem): 'numeric' | 'decimal' | undefined =>
  question.kind === 'number' ? (question.integer ? 'numeric' : 'decimal') : undefined

export function hasInput(question: AcpQuestionItem, answer: DraftAnswer): boolean {
  if (answer.skipped) return !question.required
  const custom = answer.custom.trim()
  switch (question.kind) {
    case 'select':
      return answer.selected.length > 0 || (question.allowCustom && custom !== '')
    case 'boolean':
      return answer.selected.length > 0
    case 'text':
    case 'number':
      return custom !== ''
  }
}

export function validationError(
  question: AcpQuestionItem,
  answer: DraftAnswer,
  t: SessionT,
): string | undefined {
  if (answer.skipped) return undefined
  const custom = answer.custom.trim()
  switch (question.kind) {
    case 'boolean':
      return undefined
    case 'select': {
      if (!question.multiSelect) return undefined
      const count = answer.selected.length + (question.allowCustom && custom !== '' ? 1 : 0)
      if (count === 0) return undefined
      if ((question.minItems !== undefined && count < question.minItems)
        || (question.maxItems !== undefined && count > question.maxItems)) {
        return t('questionInvalidInput')
      }
      return undefined
    }
    case 'text': {
      if (custom === '') return undefined
      const len = codePointLength(custom)
      if ((question.minLength !== undefined && len < question.minLength)
        || (question.maxLength !== undefined && len > question.maxLength)) {
        return t('questionInvalidInput')
      }
      if (question.pattern !== undefined) {
        try {
          if (!new RegExp(question.pattern).test(custom)) return t('questionInvalidInput')
        } catch {
          // Ignore malformed peer regexes.
        }
      }
      return undefined
    }
    case 'number': {
      if (custom === '') return undefined
      const parsed = Number(custom)
      if (!Number.isFinite(parsed)) return t('questionInvalidNumber')
      if (question.integer && !Number.isInteger(parsed)) return t('questionInvalidInteger')
      const { minimum, maximum } = question
      if (minimum !== undefined && maximum !== undefined && (parsed < minimum || parsed > maximum)) {
        return t('questionNumberRange', { min: minimum, max: maximum })
      }
      if (minimum !== undefined && parsed < minimum) return t('questionNumberMin', { min: minimum })
      if (maximum !== undefined && parsed > maximum) return t('questionNumberMax', { max: maximum })
      return undefined
    }
  }
}

export function encodeAnswers(
  questions: readonly AcpQuestionItem[],
  drafts: readonly DraftAnswer[],
): AcpQuestionAnswerItem[] {
  return questions.map((question, index) => {
    const draft = drafts[index] ?? EMPTY_DRAFT
    if (draft.skipped) return { id: question.id, selected: [] }
    const custom = draft.custom.trim()
    switch (question.kind) {
      case 'text':
      case 'number':
        return { id: question.id, selected: [], ...custom === '' ? {} : { custom } }
      case 'boolean':
        return { id: question.id, selected: [...draft.selected] }
      case 'select': {
        const selected = custom !== '' && !question.multiSelect ? [] : [...draft.selected]
        return { id: question.id, selected, ...custom === '' ? {} : { custom } }
      }
    }
  })
}
