/**
 * 8-locale UI dictionary for the `dsh-acp-agents` detail-page settings panel
 * (`plugins.bundle.config`), sourced from `locale/*.json` and merged with
 * `@miorin/dsh-plugin-knobs-ui` status labels.
 *
 * @module @miorin/dsh-acp-agents/client/settings-locales
 */

import { withKnobsLabels } from '@miorin/dsh-plugin-knobs-ui'
import de from '../../locale/de.json' with { type: 'json' }
import en from '../../locale/en.json' with { type: 'json' }
import es from '../../locale/es.json' with { type: 'json' }
import fr from '../../locale/fr.json' with { type: 'json' }
import ja from '../../locale/ja.json' with { type: 'json' }
import pt from '../../locale/pt.json' with { type: 'json' }
import ru from '../../locale/ru.json' with { type: 'json' }
import zh from '../../locale/zh.json' with { type: 'json' }

export const SETTINGS_NS = 'acpSettings' as const

type BaseSettingsKey = keyof typeof en.settings

const baseLabels = {
  de: de.settings,
  en: en.settings,
  es: es.settings,
  fr: fr.settings,
  ja: ja.settings,
  pt: pt.settings,
  ru: ru.settings,
  zh: zh.settings,
} satisfies Record<'de' | 'en' | 'es' | 'fr' | 'ja' | 'pt' | 'ru' | 'zh', Record<BaseSettingsKey, string>>

export const settingsLabels = withKnobsLabels(baseLabels)
export type SettingsLabelKey = keyof (typeof settingsLabels)['en']

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    acpSettings: SettingsLabelKey
  }
}
