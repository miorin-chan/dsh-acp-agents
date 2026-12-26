/**
 * Package-local lazy chunk (`client.settings.js`) bundling the detail-page
 * settings panel and its 8-locale dictionary so startup `client.js` omits them.
 *
 * @module @miorin/dsh-acp-agents/client/settings-chunk
 */

export { AcpSettingsPanel, type AcpSettingsPanelProps } from './settings.js'
export { SETTINGS_NS, settingsLabels, type SettingsLabelKey } from './settings-locales.js'
