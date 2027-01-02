/**
 * Add/edit modal for ACP agent definitions in the detail-page settings panel.
 *
 * Offers pure-data preset templates that prefill either of two general-purpose
 * definition formats — a structured stdio-command form (with collapsible
 * advanced options) or a bidirectional JSON definition editor with secret-safe
 * sharing export — plus an always-visible launch-command preview before saving.
 *
 * @module @miorin/dsh-acp-agents/client/agent-editor
 */

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button,
  CommandText,
  IconChevronRightOutlineRegular,
  Input,
  Modal,
  SegmentedControl,
  Switch,
  writeClipboard,
  type SegmentedControlOption,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { KnobTextarea } from '@miorin/dsh-plugin-knobs-ui'
import { PERMISSION_POLICIES, type PermissionPolicy, type TeardownMode } from '@miorin/acp-client/core'
import type {
  AcpPresetView,
  AcpProfileDefinitionInput,
  AcpProfileSettingsView,
} from '../lib/session-protocol.js'
import {
  draftArgs,
  draftFromDefinition,
  draftFromPreset,
  emptyAgentDraft,
  formatCommandPreview,
  loginHintKeyOf,
  nextAvailableId,
  parseFormDraft,
  parseJsonDefinition,
  parseKvLines,
  parseMcpServersText,
  profileJson,
  summarizeMcpServers,
  type AgentEditorDraft,
  type EditorError,
  type EditorMethod,
  type ValidationResult,
} from './agent-definition-codec.js'
import type { SETTINGS_NS } from './settings-locales.js'

export {
  draftFromDefinition,
  draftFromPreset,
  emptyAgentDraft,
  formatCommandPreview,
  nextAvailableId,
  parseJsonDefinition,
  parseMcpServersText,
  type AgentEditorDraft,
  type EditorMethod,
  type ValidationResult,
}

type SettingsT = PropsLocale<typeof SETTINGS_NS>['t']

export function usePermissionOptions(t: SettingsT): readonly SegmentedControlOption<PermissionPolicy>[] {
  return useMemo(() => {
    const labels = { reject: t('permReject'), ask: t('permAsk'), allow: t('permAllow') }
    return PERMISSION_POLICIES.map(value => ({
      value,
      label: labels[value],
      ...value === 'ask' ? { title: t('permAskHint') } : {},
    }))
  }, [t])
}

interface AcpAgentEditorCommonProps {
  readonly existingIds: ReadonlySet<string>
  readonly presets: readonly AcpPresetView[]
  readonly saving: boolean
  readonly t: SettingsT
  readonly onClose: () => void
  readonly onSave: (input: AcpProfileDefinitionInput) => Promise<boolean>
  readonly onRestoreBaseline?: (id: string) => Promise<boolean>
}

export type AcpAgentEditorModalProps =
  | (AcpAgentEditorCommonProps & { readonly open: false })
  | (AcpAgentEditorCommonProps & { readonly open: true; readonly mode: 'add'; readonly initialPreset?: AcpPresetView })
  | (AcpAgentEditorCommonProps & { readonly open: true; readonly mode: 'edit'; readonly editingProfile: AcpProfileSettingsView })

function EditorField({
  id,
  label,
  hint,
  error,
  errorSeq,
  children,
}: {
  readonly id: string
  readonly label: string
  readonly hint?: string
  readonly error?: string
  readonly errorSeq?: number
  readonly children: ReactNode
}) {
  const labelRef = useRef<HTMLLabelElement>(null)
  useEffect(() => {
    if (!error) return
    const control = labelRef.current?.control ?? labelRef.current?.ownerDocument?.getElementById(id)
    control?.focus()
  }, [error, errorSeq, id])
  return (
    <div className="acp-editor-field">
      <label ref={labelRef} className="acp-editor-label" htmlFor={id}>{label}</label>
      {children}
      {error && <p id={`${id}-error`} className="knobs-feedback" role="alert">{error}</p>}
      {hint !== undefined && <span className="acp-editor-hint">{hint}</span>}
    </div>
  )
}

function EditorSegmentRow<T extends string>({
  id,
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  readonly id: string
  readonly label: string
  readonly value: T
  readonly options: readonly SegmentedControlOption<T>[]
  readonly disabled: boolean
  readonly onChange: (next: T) => void
}) {
  return (
    <div className="acp-editor-inline-row">
      <span className="acp-editor-label">{label}</span>
      <SegmentedControl
        id={id}
        label={label}
        value={value}
        options={options}
        disabled={disabled}
        onChange={onChange}
      />
    </div>
  )
}

interface JsonDraft {
  readonly text: string
  readonly copy?: 'pending' | 'copied' | 'failed'
}

function effectivePresetIdForJson(
  rawText: string,
  mode: 'add' | 'edit',
  draft: AgentEditorDraft,
): string | undefined {
  const presetId = draft.presetId
  if (presetId === undefined || mode !== 'add') return presetId
  try {
    const parsed = JSON.parse(rawText) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return presetId
    const rawId = (parsed as { readonly id?: unknown }).id
    if (typeof rawId !== 'string') return undefined
    const jsonId = rawId.trim()
    if (jsonId === presetId || jsonId === draft.id) return presetId
    if (jsonId.startsWith(`${presetId}-`) && /^\d+$/u.test(jsonId.slice(presetId.length + 1))) {
      return presetId
    }
    return undefined
  } catch {
    return presetId
  }
}

export function AcpAgentEditorModal(props: AcpAgentEditorModalProps) {
  const { open, existingIds, presets, saving, t, onClose, onSave, onRestoreBaseline } = props
  const mode = open ? props.mode : 'add'
  const editingProfile = open && props.mode === 'edit' ? props.editingProfile : undefined
  const initialPreset = open && props.mode === 'add' ? props.initialPreset : undefined
  const baseId = useId()
  const [json, setJson] = useState<JsonDraft>()
  const method: EditorMethod = json === undefined ? 'form' : 'json'
  const [draft, setDraft] = useState<AgentEditorDraft>(emptyAgentDraft)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [error, setError] = useState<EditorError>()
  const initKeyRef = useRef<string | undefined>(undefined)
  const openKey = open
    ? `${mode}:${mode === 'edit' ? editingProfile?.id ?? '' : initialPreset?.id ?? ''}`
    : undefined

  useEffect(() => {
    if (openKey === undefined) {
      initKeyRef.current = undefined
      return
    }
    if (initKeyRef.current === openKey) return
    initKeyRef.current = openKey
    const nextDraft = mode === 'edit' && editingProfile !== undefined
      ? draftFromDefinition(editingProfile.definition, editingProfile.presetId)
      : initialPreset !== undefined
        ? draftFromPreset(initialPreset, existingIds)
        : emptyAgentDraft()
    setDraft(nextDraft)
    setJson(undefined)
    setError(undefined)
    const hasAdvanced = nextDraft.envText !== ''
      || nextDraft.sessionOptionsText !== ''
      || nextDraft.mcpServersText !== ''
      || nextDraft.model !== ''
      || nextDraft.effort !== ''
      || nextDraft.modelConfigId !== ''
      || nextDraft.effortConfigId !== ''
      || nextDraft.timeoutMsText !== ''
      || nextDraft.teardownMode !== 'kill'
      || nextDraft.autoLoad
    setShowAdvanced(nextDraft.presetMode !== undefined || (mode === 'edit' && hasAdvanced))
  }, [openKey, mode, editingProfile, initialPreset, existingIds])

  const methodOptions = useMemo<readonly SegmentedControlOption<EditorMethod>[]>(() => [
    { value: 'form', label: t('editorMethodForm') },
    { value: 'json', label: t('editorMethodJson') },
  ], [t])

  const permissionOptions = usePermissionOptions(t)

  const teardownOptions = useMemo<readonly SegmentedControlOption<TeardownMode>[]>(() => [
    { value: 'kill', label: t('teardownKill') },
    { value: 'detach', label: t('teardownDetach') },
  ], [t])

  if (!open) return null

  const activePreset = presets.find(p => p.id === (draft.presetId ?? draft.id))
  const lockedId = mode === 'edit' ? editingProfile?.id : undefined

  const jsonPresetId = json === undefined ? undefined : effectivePresetIdForJson(json.text, mode, draft)
  const parsed = json === undefined ? undefined
    : parseJsonDefinition(json.text, existingIds, mode, lockedId, jsonPresetId, t)

  const readForm = (source: AgentEditorDraft, purpose: 'edit' | 'save') => {
    const result = parseFormDraft(source, t, { existingIds, mode, requireRequired: purpose === 'save' })
    if (result.ok) return result.value
    if (result.field && result.field !== 'id' && result.field !== 'command') setShowAdvanced(true)
    setError(prev => ({ ...result, seq: (prev?.seq ?? 0) + 1 }))
    return undefined
  }

  const openJson = (source: AgentEditorDraft): void => {
    const input = readForm(source, 'edit')
    if (input) setJson({ text: profileJson(input, 'edit') })
  }

  const applyTemplate = (preset: AcpPresetView | undefined): void => {
    const next = preset === undefined
      ? emptyAgentDraft()
      : draftFromPreset(preset, existingIds, lockedId)
    setDraft(next)
    setError(undefined)
    if (json) openJson(next)
    if (preset !== undefined && (preset.presetMode !== undefined || Object.keys(preset.sessionOptions).length > 0)) {
      setShowAdvanced(true)
    }
  }

  const switchMethod = (next: EditorMethod): void => {
    if (next === method) return
    setError(undefined)
    if (!parsed) {
      openJson(draft)
      return
    }
    if (parsed.ok) {
      setDraft(parsed.value.draft)
      setJson(undefined)
      return
    }
    const roundTrip = parseJsonDefinition(json!.text, existingIds, mode, lockedId, jsonPresetId, t, {
      allowBlankRequired: true,
    })
    if (roundTrip.ok) {
      setDraft(roundTrip.value.draft)
      setJson(undefined)
      return
    }
    setError(prev => ({ message: parsed.message, seq: (prev?.seq ?? 0) + 1 }))
  }

  // Live preview of the exact launch command and extra env keys before saving.
  const previewSource = (() => {
    if (parsed) {
      const input = parsed.ok ? parsed.value.input : undefined
      return {
        command: input?.command ?? '',
        args: input?.args ?? [],
        envKeys: Object.keys(input?.env ?? {}),
        mcpSummary: summarizeMcpServers(input?.mcpServers ?? []),
      }
    }
    const envParsed = parseKvLines(draft.envText, false)
    const mcpParsed = parseMcpServersText(draft.mcpServersText)
    return {
      command: draft.command,
      args: draftArgs(draft),
      envKeys: envParsed.ok ? Object.keys(envParsed.record) : [],
      mcpSummary: mcpParsed.ok ? summarizeMcpServers(mcpParsed.value) : [],
    }
  })()

  const handleSubmit = async (): Promise<void> => {
    if (saving) return
    setError(undefined)
    if (parsed && !parsed.ok) {
      setError(parsed)
      return
    }
    const payload = parsed ? parsed.value.input : readForm(draft, 'save')
    if (payload && !(await onSave(payload))) setError({ message: t('errSaveFailed') })
  }

  const handleCopyJson = async (): Promise<void> => {
    if (!json || !parsed || json.copy === 'pending') return
    if (!parsed.ok) {
      setError(parsed)
      return
    }
    setError(undefined)
    const pending = { text: json.text, copy: 'pending' } as const
    setJson(pending)
    const copied = await writeClipboard(profileJson(parsed.value.input, 'share')).catch(() => false)
    // Only show feedback if this draft is still waiting for this write.
    setJson(current => current === pending ? { text: pending.text, copy: copied ? 'copied' : 'failed' } : current)
  }

  const title = mode === 'edit' ? t('editorEditTitle') : t('editorAddTitle')
  const invalidJson = parsed?.ok === false && error !== undefined
  const jsonAlert = error?.message ?? (json?.copy === 'failed' ? t('errCopyFailed') : undefined)

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      closeLabel={t('cancel')}
      footer={(
        <div className="acp-editor-footer">
          <div className="acp-editor-footer-left">
            {mode === 'edit' && editingProfile?.source === 'baseline' && editingProfile.edited && onRestoreBaseline !== undefined && (
              <Button
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => { void onRestoreBaseline(editingProfile.id) }}
              >
                {t('editorRestoreBaseline')}
              </Button>
            )}
            {mode === 'edit' && activePreset !== undefined && (
              <Button
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => applyTemplate(activePreset)}
              >
                {t('editorRestoreTemplate')}
              </Button>
            )}
          </div>
          <div className="acp-editor-footer-right">
            <Button variant="outline" size="sm" disabled={saving} onClick={onClose}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={saving}
              onClick={() => { void handleSubmit() }}
            >
              {mode === 'edit' ? t('saveAgent') : t('createAgent')}
            </Button>
          </div>
        </div>
      )}
    >
      <div className="acp-editor-body" data-acp-agent-editor={mode}>
        {mode === 'add' && presets.length > 0 && (
          <div className="acp-editor-section">
            <span className="acp-editor-label">{t('editorTemplatesLabel')}</span>
            <div className="acp-editor-template-row" data-acp-editor-templates="">
              {presets.map(preset => (
                <Button
                  key={preset.id}
                  variant={draft.presetId === preset.id ? 'primary' : 'outline'}
                  size="sm"
                  disabled={saving}
                  onClick={() => applyTemplate(preset)}
                >
                  {preset.label}
                </Button>
              ))}
              <Button
                variant={draft.presetId === undefined ? 'primary' : 'outline'}
                size="sm"
                disabled={saving}
                onClick={() => applyTemplate(undefined)}
              >
                {t('editorBlankTemplate')}
              </Button>
            </div>
            {activePreset !== undefined && (
              <p className="acp-editor-hint">{t(loginHintKeyOf(activePreset.loginHintKey))}</p>
            )}
          </div>
        )}

        <div className="acp-editor-method-row">
          <span className="acp-editor-label">{t('editorMethodLabel')}</span>
          <SegmentedControl
            id={`${baseId}-method`}
            label={t('editorMethodLabel')}
            value={method}
            options={methodOptions}
            disabled={saving}
            onChange={switchMethod}
          />
        </div>

        {json === undefined ? (
          <div className="acp-editor-form">
            <div className="acp-editor-grid">
              <EditorField
                id={`${baseId}-id`}
                label={t('fieldId')}
                hint={t('fieldIdHint')}
                error={error?.field === 'id' ? error.message : undefined}
                errorSeq={error?.seq}
              >
                <Input
                  id={`${baseId}-id`}
                  aria-label={t('fieldId')}
                  aria-invalid={error?.field === 'id' || undefined}
                  aria-describedby={error?.field === 'id' ? `${baseId}-id-error` : undefined}
                  value={draft.id}
                  placeholder="codex"
                  disabled={saving || mode === 'edit'}
                  onChange={event => {
                    setDraft(prev => ({ ...prev, id: event.target.value }))
                    setError(undefined)
                  }}
                />
              </EditorField>

              <EditorField id={`${baseId}-label`} label={t('fieldLabel')}>
                <Input
                  id={`${baseId}-label`}
                  aria-label={t('fieldLabel')}
                  value={draft.label}
                  placeholder="Codex"
                  disabled={saving}
                  onChange={event => {
                    setDraft(prev => ({ ...prev, label: event.target.value }))
                    setError(undefined)
                  }}
                />
              </EditorField>
            </div>

            <EditorField
              id={`${baseId}-cmd`}
              label={t('fieldCommand')}
              error={error?.field === 'command' ? error.message : undefined}
              errorSeq={error?.seq}
            >
              <Input
                id={`${baseId}-cmd`}
                aria-label={t('fieldCommand')}
                aria-invalid={error?.field === 'command' || undefined}
                aria-describedby={error?.field === 'command' ? `${baseId}-cmd-error` : undefined}
                value={draft.command}
                placeholder="npx"
                disabled={saving}
                onChange={event => {
                  setDraft(prev => ({ ...prev, command: event.target.value }))
                  setError(undefined)
                }}
              />
            </EditorField>

            <EditorField id={`${baseId}-args`} label={t('fieldArgs')}>
              <KnobTextarea
                id={`${baseId}-args`}
                className="acp-editor-textarea"
                rows={2}
                aria-label={t('fieldArgs')}
                value={typeof draft.args === 'string' ? draft.args : draft.args.join('\n')}
                placeholder={'-y\n@agentclientprotocol/codex-acp'}
                disabled={saving}
                onChange={event => {
                  setDraft(prev => ({ ...prev, args: event.target.value }))
                  setError(undefined)
                }}
              />
            </EditorField>

            <EditorSegmentRow
              id={`${baseId}-delegation`}
              label={t('delegationPermLabel')}
              value={draft.permission}
              options={permissionOptions}
              disabled={saving}
              onChange={next => setDraft(prev => ({ ...prev, permission: next }))}
            />

            <EditorSegmentRow
              id={`${baseId}-session-perm`}
              label={t('sessionPermLabel')}
              value={draft.sessionPermission}
              options={permissionOptions}
              disabled={saving}
              onChange={next => setDraft(prev => ({ ...prev, sessionPermission: next }))}
            />
            <p className="acp-editor-hint">{t('permAskHint')}</p>

            <button
              type="button"
              className="acp-editor-advanced-toggle"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced(prev => !prev)}
            >
              <IconChevronRightOutlineRegular
                size={12}
                className={showAdvanced ? 'acp-editor-chevron acp-editor-chevron-open' : 'acp-editor-chevron'}
              />
              <span>{t('fieldAdvancedToggle')}</span>
            </button>

            {showAdvanced && (
              <div className="acp-editor-advanced">
                <EditorField
                  id={`${baseId}-opts`}
                  label={t('fieldSessionOptions')}
                  error={error?.field === 'opts' ? error.message : undefined}
                  errorSeq={error?.seq}
                  {...draft.presetMode === undefined ? {} : { hint: t('presetModeHint', { mode: draft.presetMode }) }}
                >
                  <KnobTextarea
                    id={`${baseId}-opts`}
                    className="acp-editor-textarea"
                    rows={2}
                    aria-label={t('fieldSessionOptions')}
                    value={draft.sessionOptionsText}
                    placeholder={`mode=${draft.presetMode ?? 'auto'}`}
                    disabled={saving}
                    onChange={event => {
                      setDraft(prev => ({ ...prev, sessionOptionsText: event.target.value }))
                      setError(undefined)
                    }}
                  />
                </EditorField>

                <EditorField
                  id={`${baseId}-mcp`}
                  label={t('fieldMcpServers')}
                  hint={t('fieldMcpServersHint')}
                  error={error?.field === 'mcp' ? error.message : undefined}
                  errorSeq={error?.seq}
                >
                  <KnobTextarea
                    id={`${baseId}-mcp`}
                    className="acp-editor-textarea"
                    tall
                    rows={4}
                    aria-label={t('fieldMcpServers')}
                    value={draft.mcpServersText}
                    placeholder={'[\n  { "type": "http", "name": "docs", "url": "https://mcp.example.com" }\n]'}
                    disabled={saving}
                    onChange={event => {
                      setDraft(prev => ({ ...prev, mcpServersText: event.target.value }))
                      setError(undefined)
                    }}
                  />
                </EditorField>

                <EditorField
                  id={`${baseId}-env`}
                  label={t('fieldEnv')}
                  hint={t('fieldEnvHint')}
                  error={error?.field === 'env' ? error.message : undefined}
                  errorSeq={error?.seq}
                >
                  <KnobTextarea
                    id={`${baseId}-env`}
                    className="acp-editor-textarea"
                    rows={2}
                    aria-label={t('fieldEnv')}
                    value={draft.envText}
                    placeholder="KEY=VALUE"
                    disabled={saving}
                    onChange={event => {
                      setDraft(prev => ({ ...prev, envText: event.target.value }))
                      setError(undefined)
                    }}
                  />
                </EditorField>

                <div className="acp-editor-grid">
                  <EditorField id={`${baseId}-model`} label={t('fieldModel')}>
                    <Input
                      id={`${baseId}-model`}
                      aria-label={t('fieldModel')}
                      value={draft.model}
                      disabled={saving}
                      onChange={event => setDraft(prev => ({ ...prev, model: event.target.value }))}
                    />
                  </EditorField>
                  <EditorField id={`${baseId}-effort`} label={t('fieldEffort')}>
                    <Input
                      id={`${baseId}-effort`}
                      aria-label={t('fieldEffort')}
                      value={draft.effort}
                      disabled={saving}
                      onChange={event => setDraft(prev => ({ ...prev, effort: event.target.value }))}
                    />
                  </EditorField>
                </div>

                <EditorSegmentRow
                  id={`${baseId}-teardown`}
                  label={t('fieldTeardown')}
                  value={draft.teardownMode}
                  options={teardownOptions}
                  disabled={saving}
                  onChange={next => setDraft(prev => ({ ...prev, teardownMode: next }))}
                />

                <div className="acp-editor-field">
                  <div className="acp-editor-inline-row">
                    <span className="acp-editor-label">{t('fieldAutoLoad')}</span>
                    <Switch
                      checked={draft.autoLoad}
                      label={t('fieldAutoLoad')}
                      describedBy={`${baseId}-autoload-hint`}
                      disabled={saving}
                      onChange={next => setDraft(prev => ({ ...prev, autoLoad: next }))}
                    />
                  </div>
                  <span id={`${baseId}-autoload-hint`} className="acp-editor-hint">{t('fieldAutoLoadHint')}</span>
                </div>

                <div className="acp-editor-grid">
                  <EditorField
                    id={`${baseId}-timeout`}
                    label={t('fieldTimeoutMs')}
                    error={error?.field === 'timeout' ? error.message : undefined}
                    errorSeq={error?.seq}
                  >
                    <Input
                      id={`${baseId}-timeout`}
                      aria-label={t('fieldTimeoutMs')}
                      inputMode="numeric"
                      value={draft.timeoutMsText}
                      placeholder="0"
                      disabled={saving}
                      onChange={event => {
                        setDraft(prev => ({ ...prev, timeoutMsText: event.target.value }))
                        setError(undefined)
                      }}
                    />
                  </EditorField>
                  <EditorField id={`${baseId}-model-id`} label={t('fieldModelConfigId')}>
                    <Input
                      id={`${baseId}-model-id`}
                      aria-label={t('fieldModelConfigId')}
                      value={draft.modelConfigId}
                      disabled={saving}
                      onChange={event => setDraft(prev => ({ ...prev, modelConfigId: event.target.value }))}
                    />
                  </EditorField>
                </div>

                <EditorField id={`${baseId}-effort-id`} label={t('fieldEffortConfigId')}>
                  <Input
                    id={`${baseId}-effort-id`}
                    aria-label={t('fieldEffortConfigId')}
                    value={draft.effortConfigId}
                    disabled={saving}
                    onChange={event => setDraft(prev => ({ ...prev, effortConfigId: event.target.value }))}
                  />
                </EditorField>
              </div>
            )}
          </div>
        ) : (
          <div className="acp-editor-json-wrap">
            <div className="acp-editor-json-head">
              <label className="acp-editor-label" htmlFor={`${baseId}-json`}>{t('jsonEditorLabel')}</label>
              <Button
                variant="ghost"
                size="sm"
                disabled={saving || json.copy === 'pending'}
                onClick={() => { void handleCopyJson() }}
              >
                {json.copy === 'copied' ? t('jsonCopied') : t('jsonCopy')}
              </Button>
            </div>
            {jsonAlert && (
              <p id={`${baseId}-json-error`} className="knobs-feedback" role="alert">{jsonAlert}</p>
            )}
            <KnobTextarea
              id={`${baseId}-json`}
              className="acp-editor-textarea acp-editor-json-textarea"
              tall
              rows={11}
              aria-label={t('jsonEditorLabel')}
              aria-invalid={invalidJson || undefined}
              aria-describedby={invalidJson ? `${baseId}-json-error` : undefined}
              value={json.text}
              disabled={saving}
              onChange={event => {
                setJson({ text: event.target.value })
                setError(undefined)
              }}
            />
            {json.copy === 'copied' && <span className="acp-editor-hint">{t('jsonEnvOmitted')}</span>}
          </div>
        )}

        {!json && error && !error.field && (
          <p className="knobs-feedback" role="alert">{error.message}</p>
        )}

        <div className="acp-editor-preview" data-acp-command-preview="">
          <span className="acp-editor-label">{t('commandPreviewLabel')}</span>
          <CommandText
            className="acp-editor-preview-cmd"
            label={t('commandPreviewLabel')}
            text={formatCommandPreview(previewSource.command, previewSource.args)}
          />
          {previewSource.envKeys.length > 0 && (
            <span className="acp-editor-hint">
              {`${t('commandPreviewEnv')}: ${previewSource.envKeys.join(', ')}`}
            </span>
          )}
          {previewSource.mcpSummary.length > 0 && (
            <span className="acp-editor-hint">
              {`${t('commandPreviewMcp')}: ${previewSource.mcpSummary.join('; ')}`}
            </span>
          )}
          <span className="acp-editor-hint">{t('commandPreviewNote')}</span>
        </div>
      </div>
    </Modal>
  )
}
