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
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconWindowOutlineMedium,
  Input,
  Menu,
  Modal,
  StateDot,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  KNOBS_INPUT_GROUP_CLASS,
  KnobItem,
  KnobRow,
  KnobTextarea,
  KnobsPanel,
  knobResetButtonProps,
  knobsFeedbackKey,
  knobsFeedbackTone,
  type KnobFeedback,
  useKnobField,
  useKnobNumberDraft,
  useKnobSave,
} from '@miorin/dsh-plugin-knobs-ui'
import { ACP_PRESETS } from '@miorin/acp-client/core'
import {
  ACP_DEFAULT_MODES,
  DEFAULT_IDLE_TIMEOUT_MS,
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
import {
  AcpProfileSettingsCard,
  msToMinutesString,
  parseIdleMinutes,
  type ProfileFailedEntry,
  type ProfilePendingEntry,
} from './AcpProfileSettingsCard.js'
import { AcpAgentEditorModal, parseMcpServersText, usePermissionOptions } from './agent-editor.js'
import type { SETTINGS_NS } from './settings-locales.js'
import agentEditorCss from './styles/agent-editor.css'
import settingsCss from './styles/settings.css'

const SETTINGS_STYLES = `${settingsCss}\n${agentEditorCss}\n`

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

function formatMcpServersDraft(servers: readonly AcpMcpServerConfig[] | undefined): string {
  if (servers === undefined || servers.length === 0) return ''
  return JSON.stringify(servers, null, 2)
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
      onTitleClick={disabled ? undefined : () => onChange(!checked)}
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
  const [globalMcpDirty, setGlobalMcpDirty] = useState(false)
  const globalMcpDirtyRef = useRef(false)
  const [globalMcpError, setGlobalMcpError] = useState<string | undefined>(undefined)
  const setMcpDirty = (dirty: boolean): void => {
    globalMcpDirtyRef.current = dirty
    setGlobalMcpDirty(dirty)
  }
  const [profileResetSeq, setProfileResetSeq] = useState(0)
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

  const applySettingsView = (
    raw: AcpEffectiveSettingsView,
    options?: { readonly resetAllProfileIdle?: boolean; readonly resetGlobalMcp?: boolean },
  ): AcpEffectiveSettingsView => {
    const normalized: AcpEffectiveSettingsView = {
      ...raw,
      presets: raw.presets ?? ACP_PRESETS,
    }
    setSettings(normalized)
    if (options?.resetGlobalMcp || !globalMcpDirtyRef.current) {
      setGlobalMcpDraft(formatMcpServersDraft(normalized.mcpServers))
      setGlobalMcpError(undefined)
      setMcpDirty(false)
    }
    if (options?.resetAllProfileIdle) setProfileResetSeq(seq => seq + 1)
    return normalized
  }

  useEffect(() => {
    const controller = new AbortController()
    void api.fetchSettings(controller.signal).then(
      response => {
        if (controller.signal.aborted) return
        applySettingsView(response.settings, { resetAllProfileIdle: true, resetGlobalMcp: true })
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
    options?: { readonly resetAllProfileIdle?: boolean; readonly resetGlobalMcp?: boolean },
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
  const saveGlobalMcp = useKnobSave<readonly AcpMcpServerConfig[] | null>(
    next => persistPatch({ mcpServers: next }, { resetGlobalMcp: true }),
  )
  const saveResetAll = useKnobSave<boolean>(
    () => persistPatch({ reset: true }, { resetAllProfileIdle: true, resetGlobalMcp: true }),
  )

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
    const ok = await persistPatch({ profiles: { [profileId]: patch } })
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
              setMcpDirty(false)
              setGlobalMcpError(undefined)
              setProfileResetSeq(seq => seq + 1)
              setFailedProfiles({})
              void saveResetAll.commit(true)
            }}
          >
            {t('resetAll')}
          </Button>
        ) : undefined}
        styles={SETTINGS_STYLES}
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
          wrap="wide"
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
          wrap="wide"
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
          wrap="wide"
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
                  || (
                    !globalMcpDirty
                    && globalMcpError === undefined
                    && JSON.stringify(settings.mcpServers) === JSON.stringify(settings.defaultMcpServers)
                  )
                }
                onClick={() => {
                  const hasOverride = JSON.stringify(settings.mcpServers) !== JSON.stringify(settings.defaultMcpServers)
                  setGlobalMcpError(undefined)
                  setMcpDirty(false)
                  setGlobalMcpDraft(formatMcpServersDraft(settings.defaultMcpServers))
                  if (hasOverride) void saveGlobalMcp.commit(null)
                }}
              />
            </div>
          </div>
          <p className="acp-editor-hint">{t('globalMcpDesc')}</p>
          <KnobTextarea
            id={globalMcpId}
            className="acp-editor-textarea"
            tall
            rows={4}
            aria-label={t('globalMcpTitle')}
            value={globalMcpDraft}
            placeholder={'[\n  { "type": "http", "name": "docs", "url": "https://mcp.example.com" }\n]'}
            disabled={!canEdit || saveGlobalMcp.pending !== undefined}
            onChange={event => {
              setGlobalMcpDraft(event.target.value)
              setGlobalMcpError(undefined)
              setMcpDirty(true)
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
          settings.profiles.map(profile => (
            <AcpProfileSettingsCard
              key={profile.id}
              profile={profile}
              baseId={profilesBaseId}
              globalIdleTimeoutMs={settings.sessionIdleTimeoutMs}
              canEdit={canEdit}
              sourceStatus={sourceStatus}
              pending={pendingProfiles[profile.id]}
              failed={failedProfiles[profile.id]}
              permissionOptions={permissionOptions}
              resetSeq={profileResetSeq}
              t={t}
              onEdit={target => setEditorState({ mode: 'edit', profile: target })}
              onDelete={target => setDeleteTarget(target)}
              onCommitField={commitProfileField}
            />
          ))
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

      {editorState !== undefined && (
        <AcpAgentEditorModal
          open
          existingIds={existingIds}
          presets={presets}
          saving={editorSaving}
          t={t}
          onClose={() => { if (!editorSaving) setEditorState(undefined) }}
          onSave={handleSaveEditor}
          onRestoreBaseline={handleRestoreBaseline}
          {...editorState.mode === 'edit'
            ? { mode: 'edit' as const, editingProfile: editorState.profile }
            : { mode: 'add' as const, ...editorState.initialPreset !== undefined ? { initialPreset: editorState.initialPreset } : {} }}
        />
      )}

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
                className="acp-settings-danger-btn"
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
