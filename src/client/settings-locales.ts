/**
 * Settings UI dictionary for the `dsh-acp-agents` detail-page settings panel
 * (`plugins.bundle.config`), bundling `en` and `zh` baseline strings merged
 * with `@miorin/dsh-plugin-knobs-ui` status labels. Non-baseline locales load
 * on demand via `client.locale-<lang>.js`.
 *
 * @module @miorin/dsh-acp-agents/client/settings-locales
 */

import { SETTINGS_BASE_LABELS } from './locales/base-settings.js'

export const SETTINGS_NS = 'acpSettings' as const

export const settingsLabels = SETTINGS_BASE_LABELS
export type SettingsLabelKey = keyof (typeof settingsLabels)['en']

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    acpSettings: SettingsLabelKey
  }
}
