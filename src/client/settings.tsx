/**
 * Detail-page settings panel (`plugins.bundle.config`) for `@miorin/dsh-acp-agents`.
 *
 * Built with `@miorin/dsh-plugin-knobs-ui` and `@deepseek-ai/dsh-client-ui-primitives`,
 * with live Host overrides, per-agent enable/disable switches, pure-data preset
 * templates, and form/JSON agent definition editing backed by
 * `GET` / `POST /api/acp-agents/settings` in the `acp_settings` domain.
 *
 * @module @miorin/dsh-acp-agents/client/settings
 */

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button,
  IconAgentPresetOutlineRegular,
  IconAgentsOutlineMedium,
  IconAlarmClockOutlineMedium,
  IconChevronDownOutlineRegular,
  IconEditOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
  IconWindowOutlineMedium,
  Input,
  Menu,
  Modal,
  SegmentedControl,
  StateDot,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  KNOBS_DANGER_CLASS,
  KNOBS_INPUT_GROUP_CLASS,
  KnobItem,
  KnobRow,
  KnobsPanel,
  knobResetButtonProps,
  knobsFeedbackKey,
  knobsFeedbackTone,
  type KnobFeedback,
  useKnobField,
  useKnobNumberDraft,
  useKnobSave,
} from '@miorin/dsh-plugin-knobs-ui'
import type { PermissionPolicy } from '../lib/config.js'
import { ACP_PRESETS } from '../lib/presets.js'
import {
  ACP_DEFAULT_MODES,
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_IDLE_TIMEOUT_MINUTES,
  SETTINGS_API_PATH,
  type AcpDefaultMode,
  type AcpEffectiveSettingsView,
  type AcpMcpServerConfig,
  type AcpPresetView,
  type AcpProfileDefinitionInput,
  type AcpProfileSettingsPatch,
  type AcpProfileSettingsView,
  type AcpSettingsPatch,
  type AcpSettingsResponse,
} from '../lib/session-protocol.js'
import { fetchBridge, type ClientRequestOptions } from '@miorin/dsh-http-bridge/client'
import { isComposingEvent } from '@miorin/workbench-ui/keyboard'
import { AcpAgentEditorModal, parseMcpServersText, usePermissionOptions } from './agent-editor.js'
import type { SETTINGS_NS } from './settings-locales.js'

const PACKAGE_NAME = '@miorin/dsh-acp-agents'

export interface AcpSettingsApi {
  readonly fetchSettings: (signal?: AbortSignal) => Promise<AcpSettingsResponse>
  readonly saveSettings: (patch: AcpSettingsPatch) => Promise<AcpSettingsResponse>
}

async function requestSettingsJson(init: ClientRequestOptions): Promise<AcpSettingsResponse> {
  const response = await fetchBridge(SETTINGS_API_PATH, init)
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  const data = (await response.json()) as Partial<AcpSettingsResponse>
  if (data.ok !== true || data.settings === undefined) throw new Error('Invalid settings response')
  return data as AcpSettingsResponse
}

const DEFAULT_API: AcpSettingsApi = {
  fetchSettings: signal => requestSettingsJson({
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  }),
  saveSettings: patch => requestSettingsJson({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(patch),
  }),
}

const DEFAULT_SETTINGS: AcpEffectiveSettingsView = {
  delegation: false,
  defaultDelegation: false,
  sessions: true,
  defaultSessions: true,
  defaultMode: 'native',
  defaultDefaultMode: 'native',
  sessionIdleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
  defaultSessionIdleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
  mcpServers: [],
  defaultMcpServers: [],
  hasOverrides: false,
  profiles: [],
  presets: ACP_PRESETS,
}

const EXTRA_STYLES = `
.acp-settings-default-label {
  display: inline-block;
  max-width: min(200px, 40vw);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.acp-settings-idle-input.acp-settings-idle-input {
  width: 96px;
}
.acp-settings-idle-input input {
  font-variant-numeric: tabular-nums;
}
.acp-settings-subhead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 10px;
  padding-bottom: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
}
.acp-settings-empty {
  margin: 0;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
}
.acp-settings-profile-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.acp-settings-profile-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}
.acp-settings-profile-lead {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
  transition: opacity 0.15s ease;
}
.acp-settings-profile-card[data-acp-profile-disabled='true'] .acp-settings-profile-lead {
  opacity: 0.56;
}
@media (hover: hover) {
  .acp-settings-profile-card[data-acp-profile-disabled='true']:hover .acp-settings-profile-lead {
    opacity: 1;
  }
}
.acp-settings-profile-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.acp-settings-profile-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  color: var(--dsw-alias-label-secondary);
}
.acp-settings-profile-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.acp-settings-profile-title-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
.acp-settings-profile-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.acp-settings-profile-cmd {
  font-size: 11px;
  font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.acp-settings-profile-controls {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-left: 24px;
}
.acp-settings-profile-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.acp-settings-profile-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.acp-settings-templates-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.acp-settings-templates-label {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  margin-right: 4px;
}
.acp-settings-yaml-note {
  margin: 10px 2px 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
}
.acp-editor-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: 70vh;
  overflow-y: auto;
  padding-right: 2px;
}
.acp-editor-section,
.acp-editor-field,
.acp-editor-form,
.acp-editor-advanced,
.acp-editor-json-wrap,
.acp-editor-preview {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.acp-editor-form,
.acp-editor-advanced {
  gap: 10px;
}
.acp-editor-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.acp-editor-template-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.acp-editor-method-row,
.acp-editor-inline-row,
.acp-editor-json-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.acp-editor-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.acp-editor-hint {
  margin: 0;
  font-size: 11px;
  font-weight: 400;
  line-height: 1.45;
  color: var(--dsw-alias-label-tertiary);
}
.acp-editor-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 1.45;
  font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  resize: vertical;
}
.acp-editor-textarea:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.acp-editor-json-textarea {
  min-height: 180px;
}
.acp-editor-advanced-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  align-self: flex-start;
  padding: 4px 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.acp-editor-advanced-toggle:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
  border-radius: 4px;
}
.acp-editor-chevron {
  transition: transform 0.15s ease;
}
.acp-editor-chevron-open {
  transform: rotate(90deg);
}
.acp-editor-preview {
  padding: 8px 10px;
  border-radius: 8px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent);
}
.acp-editor-preview-cmd {
  word-break: break-all;
}
.acp-editor-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  flex-wrap: wrap;
}
.acp-editor-footer-left,
.acp-editor-footer-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
@media (max-width: 520px) {
  .acp-editor-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .acp-settings-profile-head {
    flex-wrap: wrap;
  }
  .acp-settings-profile-controls {
    padding-left: 0;
  }
}
@media (pointer: coarse) {
  .acp-editor-textarea {
    font-size: 16px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .acp-settings-profile-lead,
  .acp-editor-chevron {
    transition: none;
  }
}
`

function formatMcpServersDraft(servers: readonly AcpMcpServerConfig[] | undefined): string {
  if (servers === undefined || servers.length === 0) return ''
  return JSON.stringify(servers, null, 2)
}

function msToMinutesString(ms: number): string {
  return String(Math.max(0, Math.round(ms / 60_000)))
}

function buildProfileIdleDrafts(profiles: AcpEffectiveSettingsView['profiles']): Readonly<Record<string, string>> {
  const drafts: Record<string, string> = {}
  for (const profile of profiles) {
    const ms = profile.idleTimeoutMs ?? null
    drafts[profile.id] = ms === null ? '' : msToMinutesString(ms)
  }
  return drafts
}

function parseIdleMinutes(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_IDLE_TIMEOUT_MINUTES
    ? parsed * 60_000
    : undefined
}

function omitKey<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

function SwitchKnobRow({
  id,
  icon,
  title,
  description,
  checked,
  ariaBusy,
  showIndicator,
  disabled,
  feedback,
  onChange,
}: {
  readonly id: string
  readonly icon: ReactNode
  readonly title: string
  readonly description: string
  readonly checked: boolean
  readonly ariaBusy: boolean
  readonly showIndicator: boolean
  readonly disabled: boolean
  readonly feedback: KnobFeedback | undefined
  readonly onChange: (next: boolean) => void
}) {
  return (
    <KnobRow
      aria-busy={ariaBusy || undefined}
      icon={icon}
      title={title}
      indicator={showIndicator && <StateDot state="ongoing" size={12} />}
      description={description}
      descriptionId={`${id}-help`}
      feedback={feedback}
      control={
        <Switch
          checked={checked}
          label={title}
          describedBy={`${id}-help`}
          disabled={disabled}
          onChange={onChange}
        />
      }
    />
  )
}

export type AcpSettingsPanelProps = PluginConfigViewProps & PropsLocale<typeof SETTINGS_NS> & {
  readonly api?: AcpSettingsApi
  readonly onSettingsSaved?: (settings: AcpEffectiveSettingsView) => void
}

interface ProfilePendingEntry {
  readonly enabled?: boolean
  readonly permission?: PermissionPolicy
  readonly sessionPermission?: PermissionPolicy
  readonly idleTimeoutMs?: number | null
  readonly autoLoad?: boolean
}

interface ProfileFailedEntry {
  readonly enabled?: boolean
  readonly permission?: boolean
  readonly sessionPermission?: boolean
  readonly idleTimeoutMs?: boolean
  readonly autoLoad?: boolean
}

type EditorDialogState =
  | { readonly mode: 'add'; readonly initialPreset?: AcpPresetView }
  | { readonly mode: 'edit'; readonly profile: AcpProfileSettingsView }

function hasPendingEntry(entry: ProfilePendingEntry): boolean {
  return entry.enabled !== undefined
    || entry.permission !== undefined
    || entry.sessionPermission !== undefined
    || entry.idleTimeoutMs !== undefined
    || entry.autoLoad !== undefined
}

function AcpSettingsPanelBody({
  t,
  api = DEFAULT_API,
  onSettingsSaved,
}: Omit<AcpSettingsPanelProps, 'view'>) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [settings, setSettings] = useState<AcpEffectiveSettingsView>(DEFAULT_SETTINGS)
  const [defaultModeOpen, setDefaultModeOpen] = useState(false)
  const [defaultProfileOpen, setDefaultProfileOpen] = useState(false)
  const [globalMcpDraft, setGlobalMcpDraft] = useState<string>('')
  const [globalMcpError, setGlobalMcpError] = useState<string | undefined>(undefined)
  const [profileIdleDrafts, setProfileIdleDrafts] = useState<Readonly<Record<string, string>>>({})
  const [profileIdleErrors, setProfileIdleErrors] = useState<Readonly<Record<string, string>>>({})
  const [pendingProfiles, setPendingProfiles] = useState<Readonly<Record<string, ProfilePendingEntry>>>({})
  const [failedProfiles, setFailedProfiles] = useState<Readonly<Record<string, ProfileFailedEntry>>>({})
  const [editorState, setEditorState] = useState<EditorDialogState | undefined>(undefined)
  const [editorSaving, setEditorSaving] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<AcpProfileSettingsView | undefined>(undefined)
  const [deleteSaving, setDeleteSaving] = useState(false)

  const delegationId = useId()
  const sessionsId = useId()
  const defaultModeControlId = useId()
  const defaultProfileControlId = useId()
  const idleId = useId()
  const globalMcpId = useId()
  const profilesBaseId = useId()

  const prevServerIdleDraftsRef = useRef<Readonly<Record<string, string>>>({})

  const applySettingsView = (
    raw: AcpEffectiveSettingsView,
    options?: {
      readonly resetAllProfileIdle?: boolean
      readonly resetProfileIdleIds?: readonly string[]
    },
  ): AcpEffectiveSettingsView => {
    const normalized: AcpEffectiveSettingsView = {
      ...raw,
      presets: raw.presets ?? ACP_PRESETS,
    }
    const prevServerDrafts = prevServerIdleDraftsRef.current
    const nextServerDrafts = buildProfileIdleDrafts(normalized.profiles)
    prevServerIdleDraftsRef.current = nextServerDrafts
    const resetSet = new Set(options?.resetProfileIdleIds ?? [])
    setSettings(normalized)
    setGlobalMcpDraft(formatMcpServersDraft(normalized.mcpServers))
    setGlobalMcpError(undefined)
    setProfileIdleDrafts(prevDrafts => {
      const next: Record<string, string> = {}
      for (const profile of normalized.profiles) {
        const id = profile.id
        const serverValue = nextServerDrafts[id] ?? ''
        if (options?.resetAllProfileIdle || resetSet.has(id)) {
          next[id] = serverValue
          continue
        }
        const prevDraft = prevDrafts[id]
        const prevServer = prevServerDrafts[id]
        if (prevDraft !== undefined && prevServer !== undefined && prevDraft !== prevServer) {
          next[id] = prevDraft
        } else {
          next[id] = serverValue
        }
      }
      return next
    })
    setProfileIdleErrors(prevErrors => {
      if (options?.resetAllProfileIdle) return {}
      const next: Record<string, string> = {}
      for (const profile of normalized.profiles) {
        const id = profile.id
        if (resetSet.has(id)) continue
        const existingError = prevErrors[id]
        if (existingError !== undefined) next[id] = existingError
      }
      return next
    })
    return normalized
  }

  useEffect(() => {
    const controller = new AbortController()
    void api.fetchSettings(controller.signal).then(
      response => {
        if (controller.signal.aborted) return
        applySettingsView(response.settings, { resetAllProfileIdle: true })
        setStatus('ready')
      },
      () => {
        if (controller.signal.aborted) return
        setStatus('error')
      },
    )
    return () => { controller.abort() }
  }, [api])

  const persistPatch = async (
    patch: AcpSettingsPatch,
    options?: {
      readonly resetAllProfileIdle?: boolean
      readonly resetProfileIdleIds?: readonly string[]
    },
  ): Promise<boolean> => {
    try {
      const updated = await api.saveSettings(patch)
      onSettingsSaved?.(applySettingsView(updated.settings, options))
      return true
    } catch {
      return false
    }
  }

  const saveIdleTimeout = useKnobSave<number | null>(next => persistPatch({ sessionIdleTimeoutMs: next }))
  const saveGlobalMcp = useKnobSave<readonly AcpMcpServerConfig[] | null>(next => persistPatch({ mcpServers: next }))
  const saveResetAll = useKnobSave<boolean>(() => persistPatch({ reset: true }, { resetAllProfileIdle: true }))

  const canEdit = status === 'ready'
  const sourceStatus = status === 'error' ? 'unavailable' : status

  const delegationField = useKnobField<boolean>({
    value: settings.delegation,
    status: sourceStatus,
    writable: true,
    save: next => persistPatch({ delegation: next }),
  })
  const sessionsField = useKnobField<boolean>({
    value: settings.sessions,
    status: sourceStatus,
    writable: true,
    save: next => persistPatch({ sessions: next }),
  })
  const defaultMode = useKnobField<AcpDefaultMode>({
    value: settings.defaultMode ?? 'native',
    status: sourceStatus,
    writable: true,
    save: next => persistPatch({ defaultMode: next === 'native' ? null : next }),
  })
  const defaultModeLabelFor = (mode: AcpDefaultMode): string => (
    mode === 'acp' ? t('defaultModeAcp') : mode === 'last' ? t('defaultModeLast') : t('defaultModeNative')
  )
  const defaultModeLabel = defaultModeLabelFor(defaultMode.value)
  const defaultProfile = useKnobField({
    value: settings.defaultProfileId ?? '',
    status: sourceStatus,
    writable: true,
    save: id => persistPatch({ defaultProfileId: id || null }),
  })
  const enabledProfiles = settings.profiles.filter(profile => profile.enabled)
  const defaultLabel = enabledProfiles.find(profile => profile.id === defaultProfile.value)?.label ?? t('defaultProfileFirst')
  const idleNumber = useKnobNumberDraft({
    value: settings.sessionIdleTimeoutMs,
    defaultValue: settings.defaultSessionIdleTimeoutMs,
    canEdit: canEdit && saveIdleTimeout.pending === undefined,
    parse: parseIdleMinutes,
    format: msToMinutesString,
    onCommitValue: nextMs => { void saveIdleTimeout.commit(nextMs) },
    onResetValue: () => { void saveIdleTimeout.commit(null) },
  })

  const existingIds = useMemo(
    () => new Set(settings.profiles.map(profile => profile.id)),
    [settings.profiles],
  )
  const presets = settings.presets ?? ACP_PRESETS
  const unusedPresets = useMemo(
    () => presets.filter(preset => !existingIds.has(preset.id)),
    [presets, existingIds],
  )
  const quickPresets = settings.profiles.length === 0 ? presets : unusedPresets

  const feedbackOf = (saving: boolean, failed: boolean) =>
    knobsFeedbackKey({ status: sourceStatus, writable: true, saving, failed })

  const feedbackView = (id: string, key: ReturnType<typeof feedbackOf>, error?: string) =>
    error !== undefined
      ? { id, text: error, tone: 'alert' as const }
      : key === undefined
        ? undefined
        : { id, text: t(key), tone: knobsFeedbackTone(key) }

  const idleFeedback = feedbackOf(saveIdleTimeout.pending !== undefined, saveIdleTimeout.failed)
  const globalMcpFeedback = feedbackOf(saveGlobalMcp.pending !== undefined, saveGlobalMcp.failed)

  const permissionOptions = usePermissionOptions(t)

  const clearProfileIdleError = (profileId: string): void => {
    setProfileIdleErrors(prev => omitKey(prev, profileId))
  }

  const commitGlobalMcp = (): void => {
    const parsed = parseMcpServersText(globalMcpDraft)
    if (!parsed.ok) {
      setGlobalMcpError(`${t('errMcpInvalid')} (${parsed.message})`)
      return
    }
    setGlobalMcpError(undefined)
    if (!canEdit) return
    void saveGlobalMcp.commit(parsed.value)
  }

  const commitProfileField = async <K extends keyof ProfilePendingEntry>(
    profileId: string,
    field: K,
    value: ProfilePendingEntry[K],
    patch: AcpProfileSettingsPatch,
  ): Promise<void> => {
    if (!canEdit) return
    setPendingProfiles(prev => ({
      ...prev,
      [profileId]: { ...prev[profileId], [field]: value },
    }))
    setFailedProfiles(prev => ({
      ...prev,
      [profileId]: { ...prev[profileId], [field]: false },
    }))
    const ok = await persistPatch(
      { profiles: { [profileId]: patch } },
      patch.idleTimeoutMs !== undefined ? { resetProfileIdleIds: [profileId] } : undefined,
    )
    setPendingProfiles(prev => {
      const current = prev[profileId]
      if (current === undefined) return prev
      const { [field]: _omitted, ...next } = current
      return hasPendingEntry(next) ? { ...prev, [profileId]: next } : omitKey(prev, profileId)
    })
    if (!ok) {
      setFailedProfiles(prev => ({
        ...prev,
        [profileId]: { ...prev[profileId], [field]: true },
      }))
    }
  }

  const handleSaveEditor = async (input: AcpProfileDefinitionInput): Promise<boolean> => {
    setEditorSaving(true)
    try {
      const ok = await persistPatch({ upsertProfile: input })
      if (ok) setEditorState(undefined)
      return ok
    } finally {
      setEditorSaving(false)
    }
  }

  const handleRestoreBaseline = async (id: string): Promise<boolean> => {
    setEditorSaving(true)
    try {
      const ok = await persistPatch({ restoreProfile: id })
      if (ok) setEditorState(undefined)
      return ok
    } finally {
      setEditorSaving(false)
    }
  }

  const handleConfirmDelete = async (): Promise<void> => {
    if (deleteTarget === undefined || deleteSaving) return
    setDeleteSaving(true)
    try {
      const ok = await persistPatch({ deleteProfile: deleteTarget.id })
      if (ok) setDeleteTarget(undefined)
    } finally {
      setDeleteSaving(false)
    }
  }

  return (
    <>
      <KnobsPanel
        scope={PACKAGE_NAME}
        heading={t('settingsHeading')}
        headingAction={canEdit && settings.hasOverrides ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={saveResetAll.pending !== undefined}
            onClick={() => {
              idleNumber.cancel()
              setGlobalMcpError(undefined)
              setProfileIdleErrors({})
              setFailedProfiles({})
              void saveResetAll.commit(true)
            }}
          >
            {t('resetAll')}
          </Button>
        ) : undefined}
        styles={EXTRA_STYLES}
        after={<p className="acp-settings-yaml-note">{t('yamlNote')}</p>}
        data-dsh-acp-agents-settings=""
      >
        <SwitchKnobRow
          id={sessionsId}
          icon={<IconWindowOutlineMedium size={16} />}
          title={t('sessionsTitle')}
          description={t('sessionsDesc')}
          checked={sessionsField.value}
          ariaBusy={sessionsField.busy}
          showIndicator={sessionsField.busy}
          disabled={sessionsField.disabled}
          feedback={status === 'error'
            ? { id: `${sessionsId}-status`, text: t('loadError'), tone: 'alert' }
            : sessionsField.rowFeedback(t, `${sessionsId}-status`)}
          onChange={next => {
            void sessionsField.commit(next)
          }}
        />

        <KnobRow
          icon={<IconAgentPresetOutlineRegular size={16} />}
          title={t('defaultModeTitle')}
          titleFor={defaultModeControlId}
          description={t('defaultModeDesc')}
          aria-busy={defaultMode.busy}
          feedback={defaultMode.rowFeedback(t, `${defaultModeControlId}-status`)}
          control={
            <Menu
              portal align="end" open={defaultModeOpen} onClose={() => setDefaultModeOpen(false)}
              items={ACP_DEFAULT_MODES.map(mode => ({ id: mode, label: defaultModeLabelFor(mode) }))}
              selectedId={defaultMode.value}
              onSelect={id => {
                setDefaultModeOpen(false)
                if (id === 'native' || id === 'acp' || id === 'last') {
                  void defaultMode.commit(id)
                }
              }}
              anchor={
                <Button
                  id={defaultModeControlId} variant="outline" size="sm" title={defaultModeLabel}
                  aria-label={t('defaultModeTitle')} aria-haspopup="menu" aria-expanded={defaultModeOpen}
                  disabled={defaultMode.disabled}
                  onClick={() => setDefaultModeOpen(open => !open)}
                >
                  <span className="acp-settings-default-label">{defaultModeLabel}</span>
                  <IconChevronDownOutlineRegular size={12} />
                </Button>
              }
            />
          }
        />

        <KnobRow
          icon={<IconAgentPresetOutlineRegular size={16} />}
          title={t('defaultProfileTitle')}
          titleFor={defaultProfileControlId}
          description={t('defaultProfileDesc')}
          aria-busy={defaultProfile.busy}
          feedback={defaultProfile.rowFeedback(t, `${defaultProfileControlId}-status`)}
          control={
            <Menu
              portal align="end" open={defaultProfileOpen} onClose={() => setDefaultProfileOpen(false)}
              items={[{ id: '', label: t('defaultProfileFirst') }, ...enabledProfiles]}
              selectedId={defaultProfile.value}
              onSelect={id => { setDefaultProfileOpen(false); void defaultProfile.commit(id) }}
              anchor={
                <Button
                  id={defaultProfileControlId} variant="outline" size="sm" title={defaultLabel}
                  aria-label={t('defaultProfileTitle')} aria-haspopup="menu" aria-expanded={defaultProfileOpen}
                  disabled={defaultProfile.disabled || enabledProfiles.length === 0}
                  onClick={() => setDefaultProfileOpen(open => !open)}
                >
                  <span className="acp-settings-default-label">{defaultLabel}</span>
                  <IconChevronDownOutlineRegular size={12} />
                </Button>
              }
            />
          }
        />

        <SwitchKnobRow
          id={delegationId}
          icon={<IconAgentsOutlineMedium size={16} />}
          title={t('delegationTitle')}
          description={t('delegationDesc')}
          checked={delegationField.value}
          ariaBusy={delegationField.busy}
          showIndicator={delegationField.pending !== undefined}
          disabled={delegationField.disabled}
          feedback={delegationField.rowFeedback(t, `${delegationId}-status`)}
          onChange={next => {
            void delegationField.commit(next)
          }}
        />

        <KnobRow
          aria-busy={saveIdleTimeout.pending !== undefined || status === 'loading' || undefined}
          icon={<IconAlarmClockOutlineMedium size={16} />}
          title={t('idleTimeoutTitle')}
          titleFor={idleId}
          indicator={saveIdleTimeout.pending !== undefined && <StateDot state="ongoing" size={12} />}
          description={t('idleTimeoutDesc')}
          descriptionId={`${idleId}-help`}
          feedback={feedbackView(`${idleId}-status`, idleFeedback, idleNumber.invalid ? t('idleTimeoutInvalid') : undefined)}
          control={
            <div className={KNOBS_INPUT_GROUP_CLASS}>
              <Input
                {...idleNumber.fieldProps}
                id={idleId}
                className="acp-settings-idle-input"
                inputMode="numeric"
                aria-label={t('idleTimeoutTitle')}
                aria-invalid={idleNumber.invalid || undefined}
                disabled={!canEdit || saveIdleTimeout.pending !== undefined}
              />
              <Button
                {...knobResetButtonProps(t('idleTimeoutReset'), t('idleTimeoutTitle'))}
                icon={<IconRefreshOutlineRegular />}
                disabled={
                  !canEdit
                  || saveIdleTimeout.pending !== undefined
                  || !idleNumber.canReset
                }
                onPointerDown={idleNumber.preventBlurOnPointerDown}
                onClick={idleNumber.resetToDefault}
              />
            </div>
          }
        />

        <KnobItem className="acp-settings-profile-card" data-acp-global-mcp="">
          <div className="acp-editor-json-head">
            <label className="acp-editor-label" htmlFor={globalMcpId}>{t('globalMcpTitle')}</label>
            <div className={KNOBS_INPUT_GROUP_CLASS}>
              <Button
                variant="outline"
                size="sm"
                disabled={!canEdit || saveGlobalMcp.pending !== undefined}
                onClick={commitGlobalMcp}
              >
                {t('globalMcpSave')}
              </Button>
              <Button
                {...knobResetButtonProps(t('globalMcpReset'), t('globalMcpTitle'))}
                icon={<IconRefreshOutlineRegular />}
                disabled={
                  !canEdit
                  || saveGlobalMcp.pending !== undefined
                  || JSON.stringify(settings.mcpServers) === JSON.stringify(settings.defaultMcpServers)
                }
                onClick={() => {
                  setGlobalMcpError(undefined)
                  setGlobalMcpDraft(formatMcpServersDraft(settings.defaultMcpServers))
                  void saveGlobalMcp.commit(null)
                }}
              />
            </div>
          </div>
          <p className="acp-editor-hint">{t('globalMcpDesc')}</p>
          <textarea
            id={globalMcpId}
            className="acp-editor-textarea"
            rows={4}
            aria-label={t('globalMcpTitle')}
            value={globalMcpDraft}
            placeholder={'[\n  { "type": "http", "name": "docs", "url": "https://mcp.example.com" }\n]'}
            disabled={!canEdit || saveGlobalMcp.pending !== undefined}
            onChange={event => {
              setGlobalMcpDraft(event.target.value)
              setGlobalMcpError(undefined)
            }}
          />
          {globalMcpError !== undefined ? (
            <p className="knobs-feedback" role="alert">{globalMcpError}</p>
          ) : globalMcpFeedback !== undefined && (
            <p className="knobs-feedback" role={knobsFeedbackTone(globalMcpFeedback)}>
              {t(globalMcpFeedback)}
            </p>
          )}
        </KnobItem>

        <KnobItem className="acp-settings-subhead">
          <div>
            <span>{t('profilesHeading')}</span>
            {settings.profiles.length > 0 && <p className="acp-editor-hint">{t('permAskHint')}</p>}
          </div>
          <Button
            variant="outline"
            size="sm"
            icon={<IconPlusOutlineRegular size={14} />}
            disabled={!canEdit}
            onClick={() => setEditorState({ mode: 'add' })}
          >
            {t('addAgent')}
          </Button>
        </KnobItem>

        {settings.profiles.length === 0 ? (
          <KnobItem>
            <p className="acp-settings-empty">{t('profilesEmpty')}</p>
          </KnobItem>
        ) : (
          settings.profiles.map(profile => {
            const pending = pendingProfiles[profile.id]
            const failed = failedProfiles[profile.id]
            const activeEnabled = pending?.enabled ?? (profile.enabled !== false)
            const delegationValue = pending?.permission ?? profile.permission
            const sessionValue = pending?.sessionPermission ?? profile.sessionPermission
            const autoLoadValue = pending?.autoLoad ?? profile.autoLoad
            const enabledBusy = pending?.enabled !== undefined
            const delegationBusy = pending?.permission !== undefined
            const sessionBusy = pending?.sessionPermission !== undefined
            const idleBusy = pending?.idleTimeoutMs !== undefined
            const autoLoadBusy = pending?.autoLoad !== undefined
            const effectiveProfileIdleMs = profile.idleTimeoutMs ?? null
            const defaultProfileIdleMs = profile.defaultIdleTimeoutMs ?? null
            const currentProfileIdleDraft = profileIdleDrafts[profile.id]
              ?? (effectiveProfileIdleMs === null ? '' : msToMinutesString(effectiveProfileIdleMs))
            const currentProfileIdleError = profileIdleErrors[profile.id]

            const failedBusy = failed?.enabled
              ? enabledBusy
              : failed?.permission
                ? delegationBusy
                : failed?.sessionPermission
                  ? sessionBusy
                  : failed?.idleTimeoutMs
                    ? idleBusy
                    : failed?.autoLoad
                      ? autoLoadBusy
                      : undefined
            const activeFeedback = failedBusy !== undefined
              ? feedbackOf(failedBusy, true)
              : feedbackOf(enabledBusy || delegationBusy || sessionBusy || idleBusy || autoLoadBusy, false)

            const commitProfileIdleDraft = (): void => {
              if (currentProfileIdleDraft.trim() === '' && defaultProfileIdleMs === null) {
                clearProfileIdleError(profile.id)
                if (effectiveProfileIdleMs !== null) {
                  void commitProfileField(profile.id, 'idleTimeoutMs', null, { idleTimeoutMs: null })
                }
                return
              }
              const nextMs = parseIdleMinutes(currentProfileIdleDraft)
              if (nextMs === undefined) {
                setProfileIdleErrors(prev => ({ ...prev, [profile.id]: t('idleTimeoutInvalid') }))
                return
              }
              clearProfileIdleError(profile.id)
              if (!canEdit || nextMs === effectiveProfileIdleMs) return
              void commitProfileField(profile.id, 'idleTimeoutMs', nextMs, { idleTimeoutMs: nextMs })
            }

            return (
              <KnobItem
                key={profile.id}
                className="acp-settings-profile-card"
                data-acp-profile-settings={profile.id}
                data-acp-profile-disabled={activeEnabled ? undefined : 'true'}
              >
                <div className="acp-settings-profile-head">
                  <div className="acp-settings-profile-lead">
                    <span className="acp-settings-profile-icon" aria-hidden="true">
                      <IconAgentPresetOutlineRegular size={16} />
                    </span>
                    <div className="acp-settings-profile-meta">
                      <div className="acp-settings-profile-title-row">
                        <span className="acp-settings-profile-title">{profile.label}</span>
                        {!activeEnabled && <Tag>{t('agentDisabledHint')}</Tag>}
                        {profile.source === 'custom' && <Tag>{t('agentCustomBadge')}</Tag>}
                        {profile.source === 'baseline' && profile.edited && <Tag>{t('agentEditedBadge')}</Tag>}
                        {enabledBusy && <StateDot state="ongoing" size={10} />}
                      </div>
                      <span className="acp-settings-profile-cmd" title={profile.commandSummary}>
                        {profile.commandSummary}
                      </span>
                    </div>
                  </div>
                  <div className="acp-settings-profile-actions">
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<IconEditOutlineRegular size={14} />}
                      aria-label={`${t('editAgent')} ${profile.label}`}
                      disabled={!canEdit}
                      onClick={() => setEditorState({ mode: 'edit', profile })}
                    >
                      {t('editAgent')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<IconTrashOutlineRegular size={14} />}
                      aria-label={`${t('deleteAgent')} ${profile.label}`}
                      disabled={!canEdit}
                      onClick={() => setDeleteTarget(profile)}
                    >
                      {t('deleteAgent')}
                    </Button>
                    <Switch
                      checked={activeEnabled}
                      label={`${profile.label} — ${t('agentEnabledLabel')}`}
                      disabled={!canEdit || enabledBusy}
                      onChange={next => {
                        if (!canEdit || next === (profile.enabled !== false)) return
                        void commitProfileField(profile.id, 'enabled', next, { enabled: next })
                      }}
                    />
                  </div>
                </div>

                {activeEnabled && (
                  <div className="acp-settings-profile-controls">
                    <div className="acp-settings-profile-line">
                      <span className="acp-settings-profile-label">
                        {t('delegationPermLabel')}
                        {delegationBusy && <StateDot state="ongoing" size={10} />}
                      </span>
                      <SegmentedControl
                        id={`${profilesBaseId}-${profile.id}-delegation`}
                        label={`${profile.label} — ${t('delegationPermLabel')}`}
                        value={delegationValue}
                        options={permissionOptions}
                        disabled={!canEdit || delegationBusy}
                        onChange={next => {
                          if (!canEdit || next === profile.permission) return
                          void commitProfileField(profile.id, 'permission', next, { permission: next })
                        }}
                      />
                    </div>
                    <div className="acp-settings-profile-line">
                      <span className="acp-settings-profile-label">
                        {t('sessionPermLabel')}
                        {sessionBusy && <StateDot state="ongoing" size={10} />}
                      </span>
                      <SegmentedControl
                        id={`${profilesBaseId}-${profile.id}-session`}
                        label={`${profile.label} — ${t('sessionPermLabel')}`}
                        value={sessionValue}
                        options={permissionOptions}
                        disabled={!canEdit || sessionBusy}
                        onChange={next => {
                          if (!canEdit || next === profile.sessionPermission) return
                          void commitProfileField(profile.id, 'sessionPermission', next, { sessionPermission: next })
                        }}
                      />
                    </div>
                    <div className="acp-settings-profile-line">
                      <span className="acp-settings-profile-label">
                        {t('profileIdleLabel')}
                        {idleBusy && <StateDot state="ongoing" size={10} />}
                      </span>
                      <div className={KNOBS_INPUT_GROUP_CLASS}>
                        <Input
                          id={`${profilesBaseId}-${profile.id}-idle`}
                          className="acp-settings-idle-input"
                          inputMode="numeric"
                          aria-label={`${profile.label} — ${t('profileIdleLabel')}`}
                          placeholder={`${t('profileIdleInherit')} (${msToMinutesString(settings.sessionIdleTimeoutMs)})`}
                          value={currentProfileIdleDraft}
                          disabled={!canEdit || idleBusy}
                          onChange={event => {
                            setProfileIdleDrafts(prev => ({ ...prev, [profile.id]: event.target.value }))
                            clearProfileIdleError(profile.id)
                          }}
                          onBlur={commitProfileIdleDraft}
                          onKeyDown={event => {
                            if (isComposingEvent(event)) return
                            if (event.key === 'Enter') {
                              event.preventDefault()
                              commitProfileIdleDraft()
                            }
                          }}
                        />
                        <Button
                          {...knobResetButtonProps(t('idleTimeoutReset'), `${profile.label} — ${t('profileIdleLabel')}`)}
                          icon={<IconRefreshOutlineRegular />}
                          disabled={
                            !canEdit
                            || idleBusy
                            || effectiveProfileIdleMs === defaultProfileIdleMs
                          }
                          onPointerDown={event => { event.preventDefault() }}
                          onClick={() => {
                            clearProfileIdleError(profile.id)
                            setProfileIdleDrafts(prev => ({
                              ...prev,
                              [profile.id]: defaultProfileIdleMs === null ? '' : msToMinutesString(defaultProfileIdleMs),
                            }))
                            void commitProfileField(profile.id, 'idleTimeoutMs', null, { idleTimeoutMs: null })
                          }}
                        />
                      </div>
                    </div>
                    <div className="acp-settings-profile-line">
                      <span className="acp-settings-profile-label">
                        {t('profileAutoLoadLabel')}
                        {autoLoadBusy && <StateDot state="ongoing" size={10} />}
                      </span>
                      <div className={KNOBS_INPUT_GROUP_CLASS}>
                        {profile.autoLoad !== profile.defaultAutoLoad && (
                          <Button
                            {...knobResetButtonProps(t('idleTimeoutReset'), `${profile.label} — ${t('profileAutoLoadLabel')}`)}
                            icon={<IconRefreshOutlineRegular />}
                            disabled={!canEdit || autoLoadBusy}
                            onClick={() => {
                              void commitProfileField(profile.id, 'autoLoad', profile.defaultAutoLoad, { autoLoad: null })
                            }}
                          />
                        )}
                        <Switch
                          checked={autoLoadValue}
                          label={`${profile.label} — ${t('profileAutoLoadLabel')}`}
                          disabled={!canEdit || autoLoadBusy}
                          onChange={next => {
                            if (!canEdit || next === profile.autoLoad) return
                            void commitProfileField(profile.id, 'autoLoad', next, { autoLoad: next })
                          }}
                        />
                      </div>
                    </div>
                  </div>
                )}

                {currentProfileIdleError !== undefined ? (
                  <p className="knobs-feedback" role="alert">
                    {currentProfileIdleError}
                  </p>
                ) : activeFeedback !== undefined && (
                  <p className="knobs-feedback" role={knobsFeedbackTone(activeFeedback)}>
                    {t(activeFeedback)}
                  </p>
                )}
              </KnobItem>
            )
          })
        )}

        {quickPresets.length > 0 && (
          <KnobItem>
            <div className="acp-settings-templates-strip" data-acp-quick-templates="">
              <span className="acp-settings-templates-label">{t('templatesQuickHeading')}</span>
              {quickPresets.map(preset => (
                <Button
                  key={preset.id}
                  variant="outline"
                  size="sm"
                  icon={<IconPlusOutlineRegular size={12} />}
                  disabled={!canEdit}
                  onClick={() => setEditorState({ mode: 'add', initialPreset: preset })}
                >
                  {preset.label}
                </Button>
              ))}
            </div>
          </KnobItem>
        )}
      </KnobsPanel>

      <AcpAgentEditorModal
        open={editorState !== undefined}
        mode={editorState?.mode ?? 'add'}
        existingIds={existingIds}
        presets={presets}
        editingProfile={editorState?.mode === 'edit' ? editorState.profile : undefined}
        initialPreset={editorState?.mode === 'add' ? editorState.initialPreset : undefined}
        saving={editorSaving}
        t={t}
        onClose={() => { if (!editorSaving) setEditorState(undefined) }}
        onSave={handleSaveEditor}
        onRestoreBaseline={handleRestoreBaseline}
      />

      {deleteTarget !== undefined && (
        <Modal
          open
          onClose={() => { if (!deleteSaving) setDeleteTarget(undefined) }}
          title={t('deleteConfirmTitle')}
          closeLabel={t('cancel')}
          tone="warning"
          footer={(
            <div className="acp-editor-footer-right">
              <Button variant="outline" size="sm" disabled={deleteSaving} onClick={() => setDeleteTarget(undefined)}>
                {t('cancel')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className={KNOBS_DANGER_CLASS}
                disabled={deleteSaving}
                onClick={() => { void handleConfirmDelete() }}
              >
                {t('deleteConfirmAction')}
              </Button>
            </div>
          )}
        >
          <p className="acp-settings-empty">
            {`${deleteTarget.label} (${deleteTarget.id}) — ${t('deleteConfirmBody')}`}
          </p>
        </Modal>
      )}
    </>
  )
}

export function AcpSettingsPanel(props: AcpSettingsPanelProps) {
  if (props.view !== 'page') return null
  return (
    <AcpSettingsPanelBody
      t={props.t}
      api={props.api}
      onSettingsSaved={props.onSettingsSaved}
    />
  )
}
