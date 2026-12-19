import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { EmptyWorkspaceOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import de from '../../locale/de.json'
import en from '../../locale/en.json'
import es from '../../locale/es.json'
import fr from '../../locale/fr.json'
import ja from '../../locale/ja.json'
import pt from '../../locale/pt.json'
import ru from '../../locale/ru.json'
import zh from '../../locale/zh.json'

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
export type ChatT = TranslateNS<'chat'>

export const labels = {
  de: de.activity, en: en.activity, es: es.activity, fr: fr.activity,
  ja: ja.activity, pt: pt.activity, ru: ru.activity, zh: zh.activity,
} satisfies Record<'de' | 'en' | 'es' | 'fr' | 'ja' | 'pt' | 'ru' | 'zh', ActivityLabels>

export const sessionLabels = {
  de: de.session, en: en.session, es: es.session, fr: fr.session,
  ja: ja.session, pt: pt.session, ru: ru.session, zh: zh.session,
} satisfies Record<'de' | 'en' | 'es' | 'fr' | 'ja' | 'pt' | 'ru' | 'zh', SessionLabels>
