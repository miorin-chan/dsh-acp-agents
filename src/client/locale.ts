import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { EmptyWorkspaceOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import de from '../../locale/de.json' with { type: 'json' }
import en from '../../locale/en.json' with { type: 'json' }
import es from '../../locale/es.json' with { type: 'json' }
import fr from '../../locale/fr.json' with { type: 'json' }
import ja from '../../locale/ja.json' with { type: 'json' }
import pt from '../../locale/pt.json' with { type: 'json' }
import ru from '../../locale/ru.json' with { type: 'json' }
import zh from '../../locale/zh.json' with { type: 'json' }

export const NS = 'acpAgents' as const
export const SESSION_NS = 'acpSessions' as const
export const COMMAND_NS = 'acpCommandMenu' as const

function menuCopy({ commandMenu, command: { hint, noAttachments, usage } }: Pick<typeof en, 'commandMenu' | 'command'>) {
  return { ...commandMenu, hint, noAttachments, usage }
}

export const commandLabels = {
  de: menuCopy(de), en: menuCopy(en), es: menuCopy(es), fr: menuCopy(fr),
  ja: menuCopy(ja), pt: menuCopy(pt), ru: menuCopy(ru), zh: menuCopy(zh),
}

type ActivityLabels = typeof en.activity
export type SessionLocaleKey = keyof typeof en.session
type SessionLabels = typeof en.session

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    acpAgents: keyof ActivityLabels
    acpSessions: SessionLocaleKey
    acpCommandMenu: keyof typeof commandLabels.en
  }

  interface SlotFactoryMap {
    'workspace.picker': {
      scope: 'root'
      props: EmptyWorkspaceOwnerProps
    }
  }
}

export type SessionT = TranslateNS<typeof SESSION_NS>
export type ConversationT = TranslateNS<'conversation'>

export type QuestionFallbackKey =
  | 'nav.prev'
  | 'nav.next'
  | 'nav.minimize'
  | 'nav.maximize'
  | 'nav.cancel'
  | 'option.recommended'
  | 'custom.placeholder'
  | 'action.skip'
  | 'action.next'
  | 'error.incomplete'
  | 'error.unanswered'
  | 'error.unavailable'
  | 'reply.skipped'
  | 'text.expand'
  | 'text.collapse'

export type QuestionT = (key: QuestionFallbackKey, vars?: Readonly<Record<string, string | number>>) => string

const QUESTION_FALLBACKS: Readonly<Record<QuestionFallbackKey, string>> = {
  'nav.prev': 'Previous question',
  'nav.next': 'Next question',
  'nav.minimize': 'Collapse the question card',
  'nav.maximize': 'Expand the question card',
  'nav.cancel': 'Dismiss all questions',
  'option.recommended': 'Recommended',
  'custom.placeholder': 'Type your answer',
  'action.skip': 'Skip',
  'action.next': 'Next',
  'error.incomplete': 'Please complete this question first.',
  'error.unanswered': 'Please select an option or enter a custom answer.',
  'error.unavailable': 'Cannot submit right now; try again in a moment.',
  'reply.skipped': 'Skipped',
  'text.expand': 'Expand',
  'text.collapse': 'Collapse',
}

function interpolate(template: string, vars?: Readonly<Record<string, string | number>>): string {
  if (vars === undefined) return template
  return template.replace(/\{([^}]+)\}/g, (match, name: string) => (
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match
  ))
}

/**
 * Bind DSH's built-in `'question'` locale namespace with safe English fallbacks
 * for minimal test contexts where the question UI bundle is not loaded.
 */
export function bindQuestionLocale(locale: { bind?(ns: string): (key: string, vars?: Record<string, unknown>) => string } | undefined): QuestionT {
  const bound = typeof locale?.bind === 'function' ? locale.bind('question') : undefined
  return (key, vars) => {
    if (bound !== undefined) {
      const value = bound(key, vars as Record<string, unknown> | undefined)
      if (typeof value === 'string' && value !== '' && value !== key && value !== `question.${key}`) {
        return value
      }
    }
    return interpolate(QUESTION_FALLBACKS[key], vars)
  }
}

export const labels = {
  de: de.activity, en: en.activity, es: es.activity, fr: fr.activity,
  ja: ja.activity, pt: pt.activity, ru: ru.activity, zh: zh.activity,
} satisfies Record<'de' | 'en' | 'es' | 'fr' | 'ja' | 'pt' | 'ru' | 'zh', ActivityLabels>

export const sessionLabels = {
  de: de.session, en: en.session, es: es.session, fr: fr.session,
  ja: ja.session, pt: pt.session, ru: ru.session, zh: zh.session,
} satisfies Record<'de' | 'en' | 'es' | 'fr' | 'ja' | 'pt' | 'ru' | 'zh', SessionLabels>
