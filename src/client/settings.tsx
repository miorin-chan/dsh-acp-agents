/**
 * Detail-page settings panel (`plugins.bundle.config`) for `@miorin/dsh-acp-agents`.
 *
 * Built with `@miorin/dsh-plugin-knobs-ui` and `@deepseek-ai/dsh-client-ui-primitives`,
 * with a browser-local sidebar preference and live Host overrides backed by
 * `GET` / `POST /api/acp-agents/settings` in the `acp_settings` domain.
 *
 * @module @miorin/dsh-acp-agents/client/settings
 */

import { useEffect, useId, useMemo, useState } from 'react'
import {
  Button,
  IconAlarmClockOutlineMedium,
  IconNewChatOutlineRegular,
  IconPanelLeftOutlineMedium,
  IconShieldOutlineMedium,
  IconWindowOutlineMedium,
  Input,
  SegmentedControl,
  StateDot,
  Switch,
  type SegmentedControlOption,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  KNOBS_INPUT_GROUP_CLASS,
  KNOBS_RESET_BUTTON_CLASS,
  KnobItem,
  KnobRow,
  KnobsPanel,
  knobsFeedbackKey,
  knobsFeedbackTone,
  useKnobSave,
} from '@miorin/dsh-plugin-knobs-ui'
import type { PermissionPolicy, SessionPermissionPolicy } from '../lib/config.js'
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_IDLE_TIMEOUT_MINUTES,
  SETTINGS_API_PATH,
  type AcpEffectiveSettingsView,
  type AcpProfileSettingsPatch,
  type AcpSettingsPatch,
  type AcpSettingsResponse,
} from '../lib/session-protocol.js'
import type { SETTINGS_NS } from './settings-locales.js'

const PACKAGE_NAME = '@miorin/dsh-acp-agents'
const DEFAULT_EXPANDED_KEY = 'dsh.acp-agents.default-expanded.v1'

export function readDefaultExpanded(): boolean {
  try {
    return localStorage.getItem(DEFAULT_EXPANDED_KEY) !== 'false'
  } catch {
    return true
  }
}

function DefaultExpandedSetting({ t }: PropsLocale<typeof SETTINGS_NS>) {
  const id = useId()
  const [expanded, setExpanded] = useState(readDefaultExpanded)
  const [failed, setFailed] = useState(false)
  const save = (next: boolean): void => {
    try {
      localStorage.setItem(DEFAULT_EXPANDED_KEY, String(next))
    } catch {
      setFailed(true)
      return
    }
    setExpanded(next)
    setFailed(false)
  }

  return (
    <KnobRow
      data-dsh-default-view=""
      icon={<IconPanelLeftOutlineMedium size={16} />}
      title={t('defaultExpandedTitle')}
      onTitleClick={() => save(!expanded)}
      description={t('defaultExpandedDesc')}
      descriptionId={`${id}-help`}
      feedback={failed ? { id: `${id}-status`, text: t('saveFailed'), tone: 'alert' } : undefined}
      control={
        <Switch
          checked={expanded}
          label={t('defaultExpandedTitle')}
          describedBy={`${id}-help`}
          onChange={save}
        />
      }
    />
  )
}

export interface AcpSettingsApi {
  readonly fetchSettings: (signal?: AbortSignal) => Promise<AcpSettingsResponse>
  readonly saveSettings: (patch: AcpSettingsPatch) => Promise<AcpSettingsResponse>
}

async function defaultFetchSettings(signal?: AbortSignal): Promise<AcpSettingsResponse> {
  const response = await fetch(SETTINGS_API_PATH, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  })
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  const data = (await response.json()) as Partial<AcpSettingsResponse>
  if (data.ok !== true || data.settings === undefined) throw new Error('Invalid settings response')
  return data as AcpSettingsResponse
}

async function defaultSaveSettings(patch: AcpSettingsPatch): Promise<AcpSettingsResponse> {
  const response = await fetch(SETTINGS_API_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(patch),
  })
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  const data = (await response.json()) as Partial<AcpSettingsResponse>
  if (data.ok !== true || data.settings === undefined) throw new Error('Invalid settings response')
  return data as AcpSettingsResponse
}

const DEFAULT_API: AcpSettingsApi = {
  fetchSettings: defaultFetchSettings,
  saveSettings: defaultSaveSettings,
}

const DEFAULT_SETTINGS: AcpEffectiveSettingsView = {
  sessions: true,
  defaultSessions: true,
  collapsedNewButton: true,
  defaultCollapsedNewButton: true,
  sessionIdleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
  defaultSessionIdleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
  hasOverrides: false,
  profiles: [],
}

const EXTRA_STYLES = `
.acp-settings-idle-input {
  width: 96px;
}
.acp-settings-idle-input input {
  font-variant-numeric: tabular-nums;
}
.acp-settings-subhead {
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
  gap: 8px;
  min-width: 0;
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
.acp-settings-yaml-note {
  margin: 10px 2px 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
}
`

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

export type AcpSettingsPanelProps = PluginConfigViewProps & PropsLocale<typeof SETTINGS_NS> & {
  readonly api?: AcpSettingsApi
  readonly onSettingsSaved?: (settings: AcpEffectiveSettingsView) => void
}

interface ProfilePendingEntry {
  readonly permission?: PermissionPolicy
  readonly sessionPermission?: SessionPermissionPolicy
  readonly idleTimeoutMs?: number | null
}

interface ProfileFailedEntry {
  readonly permission?: boolean
  readonly sessionPermission?: boolean
  readonly idleTimeoutMs?: boolean
}

function AcpSettingsPanelBody({
  t,
  api = DEFAULT_API,
  onSettingsSaved,
}: Omit<AcpSettingsPanelProps, 'view'>) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [settings, setSettings] = useState<AcpEffectiveSettingsView>(DEFAULT_SETTINGS)
  const [idleDraft, setIdleDraft] = useState<string>(() => msToMinutesString(DEFAULT_IDLE_TIMEOUT_MS))
  const [idleError, setIdleError] = useState<string | undefined>(undefined)
  const [profileIdleDrafts, setProfileIdleDrafts] = useState<Readonly<Record<string, string>>>({})
  const [profileIdleErrors, setProfileIdleErrors] = useState<Readonly<Record<string, string>>>({})
  const [pendingProfiles, setPendingProfiles] = useState<Readonly<Record<string, ProfilePendingEntry>>>({})
  const [failedProfiles, setFailedProfiles] = useState<Readonly<Record<string, ProfileFailedEntry>>>({})

  const sessionsId = useId()
  const collapsedNewId = useId()
  const idleId = useId()
  const profilesBaseId = useId()

  useEffect(() => {
    const controller = new AbortController()
    void api.fetchSettings(controller.signal).then(
      response => {
        if (controller.signal.aborted) return
        setSettings(response.settings)
        setIdleDraft(msToMinutesString(response.settings.sessionIdleTimeoutMs))
        setIdleError(undefined)
        setProfileIdleDrafts(buildProfileIdleDrafts(response.settings.profiles))
        setProfileIdleErrors({})
        setStatus('ready')
      },
      () => {
        if (controller.signal.aborted) return
        setStatus('error')
      },
    )
    return () => { controller.abort() }
  }, [api])

  const persistPatch = async (patch: AcpSettingsPatch): Promise<boolean> => {
    try {
      const updated = await api.saveSettings(patch)
      setSettings(updated.settings)
      setIdleDraft(msToMinutesString(updated.settings.sessionIdleTimeoutMs))
      setIdleError(undefined)
      setProfileIdleDrafts(buildProfileIdleDrafts(updated.settings.profiles))
      setProfileIdleErrors({})
      onSettingsSaved?.(updated.settings)
      return true
    } catch {
      return false
    }
  }

  const saveSessions = useKnobSave<boolean>(next => persistPatch({ sessions: next }))
  const saveCollapsedNew = useKnobSave<boolean>(next => persistPatch({ collapsedNewButton: next }))
  const saveIdleTimeout = useKnobSave<number | null>(next => persistPatch({ sessionIdleTimeoutMs: next }))
  const saveResetAll = useKnobSave<boolean>(() => persistPatch({ reset: true }))

  const activeSessions = saveSessions.pending ?? settings.sessions
  const activeCollapsedNew = saveCollapsedNew.pending ?? settings.collapsedNewButton
  const canEdit = status === 'ready'
  const sourceStatus = status === 'error' ? 'unavailable' : status

  const sessionsFeedback = knobsFeedbackKey({
    status: sourceStatus,
    writable: true,
    saving: saveSessions.pending !== undefined,
    failed: saveSessions.failed,
  })
  const collapsedFeedback = knobsFeedbackKey({
    status: sourceStatus,
    writable: true,
    saving: saveCollapsedNew.pending !== undefined,
    failed: saveCollapsedNew.failed,
  })
  const idleFeedback = knobsFeedbackKey({
    status: sourceStatus,
    writable: true,
    saving: saveIdleTimeout.pending !== undefined,
    failed: saveIdleTimeout.failed,
  })

  const delegationOptions = useMemo<readonly SegmentedControlOption<PermissionPolicy>[]>(() => [
    { value: 'reject', label: t('permReject') },
    { value: 'allow', label: t('permAllow') },
  ], [t])

  const sessionPermOptions = useMemo<readonly SegmentedControlOption<SessionPermissionPolicy>[]>(() => [
    { value: 'ask', label: t('permAsk') },
    { value: 'allow', label: t('permAllow') },
    { value: 'reject', label: t('permReject') },
  ], [t])

  const commitIdleMinutes = (): void => {
    const trimmed = idleDraft.trim()
    if (trimmed === '') {
      setIdleError(t('idleTimeoutInvalid'))
      return
    }
    const parsed = Number(trimmed)
    if (
      !Number.isSafeInteger(parsed)
      || parsed < 0
      || parsed > MAX_IDLE_TIMEOUT_MINUTES
    ) {
      setIdleError(t('idleTimeoutInvalid'))
      return
    }
    setIdleError(undefined)
    const nextMs = parsed * 60_000
    if (!canEdit || nextMs === settings.sessionIdleTimeoutMs) return
    void saveIdleTimeout.commit(nextMs)
  }

  const commitProfilePermission = async (
    profileId: string,
    field: 'permission' | 'sessionPermission',
    value: PermissionPolicy | SessionPermissionPolicy,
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
    const patch: AcpProfileSettingsPatch = field === 'permission'
      ? { permission: value as PermissionPolicy }
      : { sessionPermission: value as SessionPermissionPolicy }
    const ok = await persistPatch({ profiles: { [profileId]: patch } })
    setPendingProfiles(prev => {
      const current = prev[profileId]
      if (current === undefined) return prev
      const next = { ...current }
      delete next[field]
      if (
        next.permission === undefined
        && next.sessionPermission === undefined
        && next.idleTimeoutMs === undefined
      ) {
        const rest = { ...prev }
        delete rest[profileId]
        return rest
      }
      return { ...prev, [profileId]: next }
    })
    if (!ok) {
      setFailedProfiles(prev => ({
        ...prev,
        [profileId]: { ...prev[profileId], [field]: true },
      }))
    }
  }

  const commitProfileIdleTimeout = async (
    profileId: string,
    value: number | null,
  ): Promise<void> => {
    if (!canEdit) return
    setPendingProfiles(prev => ({
      ...prev,
      [profileId]: { ...prev[profileId], idleTimeoutMs: value },
    }))
    setFailedProfiles(prev => ({
      ...prev,
      [profileId]: { ...prev[profileId], idleTimeoutMs: false },
    }))
    const ok = await persistPatch({ profiles: { [profileId]: { idleTimeoutMs: value } } })
    setPendingProfiles(prev => {
      const current = prev[profileId]
      if (current === undefined) return prev
      const next = { ...current }
      delete next.idleTimeoutMs
      if (
        next.permission === undefined
        && next.sessionPermission === undefined
        && next.idleTimeoutMs === undefined
      ) {
        const rest = { ...prev }
        delete rest[profileId]
        return rest
      }
      return { ...prev, [profileId]: next }
    })
    if (!ok) {
      setFailedProfiles(prev => ({
        ...prev,
        [profileId]: { ...prev[profileId], idleTimeoutMs: true },
      }))
    }
  }

  return (
    <KnobsPanel
      scope={PACKAGE_NAME}
      heading={t('settingsHeading')}
      headingAction={canEdit && settings.hasOverrides ? (
        <Button
          variant="ghost"
          size="sm"
          className={KNOBS_RESET_BUTTON_CLASS}
          disabled={saveResetAll.pending !== undefined}
          onClick={() => {
            setIdleError(undefined)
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
      <KnobRow
        aria-busy={saveSessions.pending !== undefined || status === 'loading' || undefined}
        icon={<IconWindowOutlineMedium size={16} />}
        title={t('sessionsTitle')}
        indicator={(saveSessions.pending !== undefined || status === 'loading') && <StateDot state="ongoing" size={12} />}
        description={t('sessionsDesc')}
        descriptionId={`${sessionsId}-help`}
        feedback={status === 'error'
          ? { id: `${sessionsId}-status`, text: t('loadError'), tone: 'alert' }
          : sessionsFeedback === undefined
            ? undefined
            : { id: `${sessionsId}-status`, text: t(sessionsFeedback), tone: knobsFeedbackTone(sessionsFeedback) }}
        control={
          <Switch
            checked={activeSessions}
            label={t('sessionsTitle')}
            describedBy={`${sessionsId}-help`}
            disabled={!canEdit || saveSessions.pending !== undefined}
            onChange={next => {
              if (!canEdit || next === settings.sessions) return
              void saveSessions.commit(next)
            }}
          />
        }
      />

      <KnobRow
        aria-busy={saveCollapsedNew.pending !== undefined || status === 'loading' || undefined}
        icon={<IconNewChatOutlineRegular size={16} />}
        title={t('collapsedNewTitle')}
        indicator={saveCollapsedNew.pending !== undefined && <StateDot state="ongoing" size={12} />}
        description={t('collapsedNewDesc')}
        descriptionId={`${collapsedNewId}-help`}
        feedback={collapsedFeedback === undefined
          ? undefined
          : { id: `${collapsedNewId}-status`, text: t(collapsedFeedback), tone: knobsFeedbackTone(collapsedFeedback) }}
        control={
          <Switch
            checked={activeCollapsedNew}
            label={t('collapsedNewTitle')}
            describedBy={`${collapsedNewId}-help`}
            disabled={!canEdit || !activeSessions || saveCollapsedNew.pending !== undefined}
            onChange={next => {
              if (!canEdit || !activeSessions || next === settings.collapsedNewButton) return
              void saveCollapsedNew.commit(next)
            }}
          />
        }
      />

      <DefaultExpandedSetting t={t} />

      <KnobRow
        aria-busy={saveIdleTimeout.pending !== undefined || status === 'loading' || undefined}
        icon={<IconAlarmClockOutlineMedium size={16} />}
        title={t('idleTimeoutTitle')}
        titleFor={idleId}
        indicator={saveIdleTimeout.pending !== undefined && <StateDot state="ongoing" size={12} />}
        description={t('idleTimeoutDesc')}
        descriptionId={`${idleId}-help`}
        feedback={idleError !== undefined
          ? { id: `${idleId}-status`, text: idleError, tone: 'alert' }
          : idleFeedback === undefined
            ? undefined
            : { id: `${idleId}-status`, text: t(idleFeedback), tone: knobsFeedbackTone(idleFeedback) }}
        control={
          <div className={KNOBS_INPUT_GROUP_CLASS}>
            <Input
              id={idleId}
              className="acp-settings-idle-input"
              inputMode="numeric"
              aria-label={t('idleTimeoutTitle')}
              value={idleDraft}
              disabled={!canEdit || saveIdleTimeout.pending !== undefined}
              onChange={event => {
                setIdleDraft(event.target.value)
                setIdleError(undefined)
              }}
              onBlur={commitIdleMinutes}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitIdleMinutes()
                }
              }}
            />
            <Button
              variant="ghost"
              size="sm"
              className={KNOBS_RESET_BUTTON_CLASS}
              disabled={
                !canEdit
                || saveIdleTimeout.pending !== undefined
                || settings.sessionIdleTimeoutMs === settings.defaultSessionIdleTimeoutMs
              }
              onClick={() => {
                setIdleError(undefined)
                setIdleDraft(msToMinutesString(settings.defaultSessionIdleTimeoutMs))
                void saveIdleTimeout.commit(null)
              }}
            >
              {t('idleTimeoutReset')}
            </Button>
          </div>
        }
      />

      <KnobItem className="acp-settings-subhead">
        <span>{t('profilesHeading')}</span>
      </KnobItem>

      {settings.profiles.length === 0 ? (
        <KnobItem>
          <p className="acp-settings-empty">{t('profilesEmpty')}</p>
        </KnobItem>
      ) : (
        settings.profiles.map(profile => {
          const pending = pendingProfiles[profile.id]
          const failed = failedProfiles[profile.id]
          const delegationValue = pending?.permission ?? profile.permission
          const sessionValue = pending?.sessionPermission ?? profile.sessionPermission
          const delegationBusy = pending?.permission !== undefined
          const sessionBusy = pending?.sessionPermission !== undefined
          const idleBusy = pending?.idleTimeoutMs !== undefined
          const effectiveProfileIdleMs = profile.idleTimeoutMs ?? null
          const defaultProfileIdleMs = profile.defaultIdleTimeoutMs ?? null
          const currentProfileIdleDraft = profileIdleDrafts[profile.id]
            ?? (effectiveProfileIdleMs === null ? '' : msToMinutesString(effectiveProfileIdleMs))
          const currentProfileIdleError = profileIdleErrors[profile.id]
          const delegationFeedback = knobsFeedbackKey({
            status: sourceStatus,
            writable: true,
            saving: delegationBusy,
            failed: failed?.permission === true,
          })
          const sessionFeedback = knobsFeedbackKey({
            status: sourceStatus,
            writable: true,
            saving: sessionBusy,
            failed: failed?.sessionPermission === true,
          })
          const profileIdleFeedback = knobsFeedbackKey({
            status: sourceStatus,
            writable: true,
            saving: idleBusy,
            failed: failed?.idleTimeoutMs === true,
          })
          const activeFeedback = failed?.permission
            ? delegationFeedback
            : failed?.sessionPermission
              ? sessionFeedback
              : failed?.idleTimeoutMs
                ? profileIdleFeedback
                : delegationFeedback ?? sessionFeedback ?? profileIdleFeedback

          const commitProfileIdleDraft = (): void => {
            const trimmed = currentProfileIdleDraft.trim()
            if (trimmed === '') {
              if (defaultProfileIdleMs === null) {
                setProfileIdleErrors(prev => {
                  if (!(profile.id in prev)) return prev
                  const next = { ...prev }
                  delete next[profile.id]
                  return next
                })
                if (effectiveProfileIdleMs !== null) {
                  void commitProfileIdleTimeout(profile.id, null)
                }
                return
              }
              setProfileIdleErrors(prev => ({ ...prev, [profile.id]: t('idleTimeoutInvalid') }))
              return
            }
            const parsed = Number(trimmed)
            if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_IDLE_TIMEOUT_MINUTES) {
              setProfileIdleErrors(prev => ({ ...prev, [profile.id]: t('idleTimeoutInvalid') }))
              return
            }
            setProfileIdleErrors(prev => {
              if (!(profile.id in prev)) return prev
              const next = { ...prev }
              delete next[profile.id]
              return next
            })
            const nextMs = parsed * 60_000
            if (!canEdit || nextMs === effectiveProfileIdleMs) return
            void commitProfileIdleTimeout(profile.id, nextMs)
          }

          return (
            <KnobItem
              key={profile.id}
              className="acp-settings-profile-card"
              data-acp-profile-settings={profile.id}
            >
              <div className="acp-settings-profile-head">
                <span className="acp-settings-profile-icon" aria-hidden="true">
                  <IconShieldOutlineMedium size={16} />
                </span>
                <div className="acp-settings-profile-meta">
                  <span className="acp-settings-profile-title">{profile.label}</span>
                  <span className="acp-settings-profile-cmd" title={profile.commandSummary}>
                    {profile.commandSummary}
                  </span>
                </div>
              </div>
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
                    options={delegationOptions}
                    disabled={!canEdit || delegationBusy}
                    onChange={next => {
                      if (!canEdit || next === profile.permission) return
                      void commitProfilePermission(profile.id, 'permission', next)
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
                    options={sessionPermOptions}
                    disabled={!canEdit || sessionBusy}
                    onChange={next => {
                      if (!canEdit || next === profile.sessionPermission) return
                      void commitProfilePermission(profile.id, 'sessionPermission', next)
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
                        setProfileIdleErrors(prev => {
                          if (!(profile.id in prev)) return prev
                          const next = { ...prev }
                          delete next[profile.id]
                          return next
                        })
                      }}
                      onBlur={commitProfileIdleDraft}
                      onKeyDown={event => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          commitProfileIdleDraft()
                        }
                      }}
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      className={KNOBS_RESET_BUTTON_CLASS}
                      disabled={
                        !canEdit
                        || idleBusy
                        || effectiveProfileIdleMs === defaultProfileIdleMs
                      }
                      onClick={() => {
                        setProfileIdleErrors(prev => {
                          if (!(profile.id in prev)) return prev
                          const next = { ...prev }
                          delete next[profile.id]
                          return next
                        })
                        setProfileIdleDrafts(prev => ({
                          ...prev,
                          [profile.id]: defaultProfileIdleMs === null ? '' : msToMinutesString(defaultProfileIdleMs),
                        }))
                        void commitProfileIdleTimeout(profile.id, null)
                      }}
                    >
                      {t('idleTimeoutReset')}
                    </Button>
                  </div>
                </div>
                {currentProfileIdleError !== undefined ? (
                  <p className="knobs-feedback" role="alert">
                    {currentProfileIdleError}
                  </p>
                ) : activeFeedback !== undefined && (
                  <p className="knobs-feedback" role={knobsFeedbackTone(activeFeedback)}>
                    {t(activeFeedback)}
                  </p>
                )}
              </div>
            </KnobItem>
          )
        })
      )}
    </KnobsPanel>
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
