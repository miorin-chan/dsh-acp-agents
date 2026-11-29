import de from '../../locale/de.json'
import en from '../../locale/en.json'
import es from '../../locale/es.json'
import fr from '../../locale/fr.json'
import ja from '../../locale/ja.json'
import pt from '../../locale/pt.json'
import ru from '../../locale/ru.json'
import zh from '../../locale/zh.json'

export const NS = 'acpAgents' as const
type Labels = typeof en.activity

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { acpAgents: keyof Labels }
}

export const labels = {
  de: de.activity, en: en.activity, es: es.activity, fr: fr.activity,
  ja: ja.activity, pt: pt.activity, ru: ru.activity, zh: zh.activity,
} satisfies Record<'de' | 'en' | 'es' | 'fr' | 'ja' | 'pt' | 'ru' | 'zh', Labels>
