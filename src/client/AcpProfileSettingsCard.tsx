/**
 * Per-profile settings card rendered inside the ACP detail-page settings panel.
 *
 * Uses `useKnobTextDraft` for the nullable idle-timeout override so dirty drafts
 * survive unrelated profile refreshes and reset clicks avoid blur races while
 * guarding IME composition with `isComposingEvent`.
 *
 * @module @miorin/dsh-acp-agents/client/AcpProfileSettingsCard
 */

import { useEffect, useRef, useState } from 'react'
import {
  Button,
  IconAgentPresetOutlineRegular,
  IconEditOutlineRegular,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
  Input,
  SegmentedControl,
  StateDot,
  Switch,
  Tag,
  type SegmentedControlOption,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  KNOBS_INPUT_GROUP_CLASS,
  KnobItem,
  knobResetButtonProps,
  knobsFeedbackKey,
  knobsFeedbackTone,
  useKnobTextDraft,
  type KnobsSourceStatus,
} from '@miorin/dsh-plugin-knobs-ui'
import { isComposingEvent } from '@miorin/workbench-ui/keyboard'
import type { PermissionPolicy } from '@miorin/acp-client/core'
import {
  MAX_IDLE_TIMEOUT_MINUTES,
  type AcpProfileSettingsPatch,
  type AcpProfileSettingsView,
} from '../lib/session-protocol.js'
import type { SETTINGS_NS } from './settings-locales.js'

export interface ProfilePendingEntry {
  readonly enabled?: boolean
  readonly permission?: PermissionPolicy
  readonly sessionPermission?: PermissionPolicy
  readonly idleTimeoutMs?: number | null
  readonly autoLoad?: boolean
}

export interface ProfileFailedEntry {
  readonly enabled?: boolean
  readonly permission?: boolean
  readonly sessionPermission?: boolean
  readonly idleTimeoutMs?: boolean
  readonly autoLoad?: boolean
}

export function msToMinutesString(ms: number): string {
  return String(Math.max(0, Math.round(ms / 60_000)))
}

export function parseIdleMinutes(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_IDLE_TIMEOUT_MINUTES
    ? parsed * 60_000
    : undefined
}

export interface AcpProfileSettingsCardProps {
  readonly profile: AcpProfileSettingsView
  readonly baseId: string
  readonly globalIdleTimeoutMs: number
  readonly canEdit: boolean
  readonly sourceStatus: KnobsSourceStatus
  readonly pending?: ProfilePendingEntry
  readonly failed?: ProfileFailedEntry
  readonly permissionOptions: readonly SegmentedControlOption<PermissionPolicy>[]
  readonly resetSeq: number
  readonly t: PropsLocale<typeof SETTINGS_NS>['t']
  readonly onEdit: (profile: AcpProfileSettingsView) => void
  readonly onDelete: (profile: AcpProfileSettingsView) => void
  readonly onCommitField: <K extends keyof ProfilePendingEntry>(
    profileId: string,
    field: K,
    value: ProfilePendingEntry[K],
    patch: AcpProfileSettingsPatch,
  ) => Promise<void>
}

export function AcpProfileSettingsCard({
  profile,
  baseId,
  globalIdleTimeoutMs,
  canEdit,
  sourceStatus,
  pending,
  failed,
  permissionOptions,
  resetSeq,
  t,
  onEdit,
  onDelete,
  onCommitField,
}: AcpProfileSettingsCardProps) {
  const [idleError, setIdleError] = useState<string | undefined>(undefined)
  const prevResetSeqRef = useRef(resetSeq)
  const resetIdleRef = useRef<() => void>(() => {})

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
  const idleValueText = effectiveProfileIdleMs === null ? '' : msToMinutesString(effectiveProfileIdleMs)
  const idleDefaultText = defaultProfileIdleMs === null ? '' : msToMinutesString(defaultProfileIdleMs)

  const idleDraft = useKnobTextDraft<HTMLInputElement>({
    value: idleValueText,
    resetValue: idleDefaultText,
    canEdit: canEdit && !idleBusy,
    multiline: false,
    onCommit: raw => {
      if (raw.trim() === '') {
        setIdleError(undefined)
        if (effectiveProfileIdleMs !== defaultProfileIdleMs) {
          void onCommitField(profile.id, 'idleTimeoutMs', null, { idleTimeoutMs: null })
        }
        return idleDefaultText
      }
      const nextMs = parseIdleMinutes(raw)
      if (nextMs === undefined) {
        setIdleError(t('idleTimeoutInvalid'))
        return false
      }
      setIdleError(undefined)
      if (nextMs !== effectiveProfileIdleMs) {
        void onCommitField(profile.id, 'idleTimeoutMs', nextMs, { idleTimeoutMs: nextMs })
      }
      return msToMinutesString(nextMs)
    },
    onDraftChange: () => { setIdleError(undefined) },
    onCancel: () => { setIdleError(undefined) },
  })

  resetIdleRef.current = idleDraft.reset

  useEffect(() => {
    if (resetSeq === prevResetSeqRef.current) return
    prevResetSeqRef.current = resetSeq
    resetIdleRef.current()
  }, [resetSeq])

  const feedbackOf = (saving: boolean, didFail: boolean) =>
    knobsFeedbackKey({ status: sourceStatus, writable: true, saving, failed: didFail })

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

  return (
    <KnobItem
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
            onClick={() => onEdit(profile)}
          >
            {t('editAgent')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<IconTrashOutlineRegular size={14} />}
            aria-label={`${t('deleteAgent')} ${profile.label}`}
            disabled={!canEdit}
            onClick={() => onDelete(profile)}
          >
            {t('deleteAgent')}
          </Button>
          <Switch
            checked={activeEnabled}
            label={`${profile.label} — ${t('agentEnabledLabel')}`}
            disabled={!canEdit || enabledBusy}
            onChange={next => {
              if (!canEdit || next === (profile.enabled !== false)) return
              void onCommitField(profile.id, 'enabled', next, { enabled: next })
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
              id={`${baseId}-${profile.id}-delegation`}
              label={`${profile.label} — ${t('delegationPermLabel')}`}
              value={delegationValue}
              options={permissionOptions}
              disabled={!canEdit || delegationBusy}
              onChange={next => {
                if (!canEdit || next === profile.permission) return
                void onCommitField(profile.id, 'permission', next, { permission: next })
              }}
            />
          </div>
          <div className="acp-settings-profile-line">
            <span className="acp-settings-profile-label">
              {t('sessionPermLabel')}
              {sessionBusy && <StateDot state="ongoing" size={10} />}
            </span>
            <SegmentedControl
              id={`${baseId}-${profile.id}-session`}
              label={`${profile.label} — ${t('sessionPermLabel')}`}
              value={sessionValue}
              options={permissionOptions}
              disabled={!canEdit || sessionBusy}
              onChange={next => {
                if (!canEdit || next === profile.sessionPermission) return
                void onCommitField(profile.id, 'sessionPermission', next, { sessionPermission: next })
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
                {...idleDraft.fieldProps}
                id={`${baseId}-${profile.id}-idle`}
                className="acp-settings-idle-input"
                inputMode="numeric"
                aria-label={`${profile.label} — ${t('profileIdleLabel')}`}
                aria-invalid={idleError !== undefined || undefined}
                placeholder={`${t('profileIdleInherit')} (${msToMinutesString(globalIdleTimeoutMs)})`}
                disabled={!canEdit || idleBusy}
                onKeyDown={event => {
                  if (isComposingEvent(event)) return
                  idleDraft.fieldProps.onKeyDown(event)
                }}
              />
              <Button
                {...knobResetButtonProps(t('idleTimeoutReset'), `${profile.label} — ${t('profileIdleLabel')}`)}
                icon={<IconRefreshOutlineRegular />}
                disabled={
                  !canEdit
                  || idleBusy
                  || (
                    idleDraft.fieldProps.value === idleDefaultText
                    && idleError === undefined
                    && effectiveProfileIdleMs === defaultProfileIdleMs
                  )
                }
                onPointerDown={idleDraft.preventBlurOnPointerDown}
                onClick={() => {
                  idleDraft.reset()
                  if (effectiveProfileIdleMs !== defaultProfileIdleMs) {
                    void onCommitField(profile.id, 'idleTimeoutMs', null, { idleTimeoutMs: null })
                  }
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
                    void onCommitField(profile.id, 'autoLoad', profile.defaultAutoLoad, { autoLoad: null })
                  }}
                />
              )}
              <Switch
                checked={autoLoadValue}
                label={`${profile.label} — ${t('profileAutoLoadLabel')}`}
                disabled={!canEdit || autoLoadBusy}
                onChange={next => {
                  if (!canEdit || next === profile.autoLoad) return
                  void onCommitField(profile.id, 'autoLoad', next, { autoLoad: next })
                }}
              />
            </div>
          </div>
        </div>
      )}

      {idleError !== undefined ? (
        <p className="knobs-feedback" role="alert">
          {idleError}
        </p>
      ) : activeFeedback !== undefined && (
        <p className="knobs-feedback" role={knobsFeedbackTone(activeFeedback)}>
          {t(activeFeedback)}
        </p>
      )}
    </KnobItem>
  )
}
