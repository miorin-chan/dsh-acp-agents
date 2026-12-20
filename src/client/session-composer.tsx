/**
 * Native-styled floating composer card for interactive ACP sessions.
 *
 * Aligns with DSH's native `InputBar`, `PermissionSelect`, `ModelSelect`,
 * `VoiceInput`, and `ContextMeter`:
 * - Mode selector with semantic `PermissionIcon*Regular` glyphs on trigger and rows
 * - Combined `Model + Reasoning effort` selector (`IconDataOutlineRegular`,
 *   caption-toned effort label, two-level drill-down with search & checkmarks)
 * - Optional in-place voice dictation via `remote.speech` (`AcpVoiceTrigger` /
 *   `AcpVoiceCaptureRow`), hiding sibling chips while capturing
 * - Docked `AcpContextMeter` ring + breakdown popover below the composer card
 * - Per-conversation drafts, follow-up queuing & mid-turn steering while busy
 *   (following `ui-conversation.busyEnter` and Cmd/Ctrl+Enter), and native
 *   primary send/stop controls
 *
 * @module @miorin/dsh-acp-agents/client/session-composer
 */

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type Ref } from 'react'
import {
  Button,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseFillRegular,
  IconDataOutlineRegular,
  IconLoadingOutlineRegular,
  IconPlanOutlineRegular,
  IconSendOutlineRegular,
  IconSettingsOutlineRegular,
  IconShieldOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconThinkOutlineRegular,
  Input,
  Menu,
  MenuSurface,
  PermissionIconAutoReviewRegular,
  PermissionIconFullAccessRegular,
  PermissionIconReadOnlyRegular,
  PermissionIconWorkspaceWriteRegular,
  Tooltip,
  useDismissOnOutsidePointer,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { AcpConfigOption, AcpConfigValue, AcpConversationView, AcpUsage } from '../lib/session-protocol.js'
import type { ConversationT, SessionLocaleKey, SessionT } from './locale.js'
import { resolveBusySubmitMode, type BusyEnterBehavior } from './presentation-policy.js'
import type { VoiceRuntime } from '@miorin/dsh-voice-dictation'
import { AcpVoiceCaptureRow, AcpVoiceTrigger, useVoiceInput, type VoiceInputController } from './voice/voice-control.js'

/** Compact token count matching native `token-format.ts`: 517 / 12.2K / 517K / 1.2M. */
function formatCompactTokens(value: number, tConv: ConversationT): string {
  const scaled = (candidate: number): string =>
    candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10)
  if (value < 1_000) return String(Math.max(0, Math.round(value)))
  if (value < 1_000_000) return tConv('number.thousand', { value: scaled(value / 1_000) })
  return tConv('number.million', { value: scaled(value / 1_000_000) })
}

/** Exact integer token count with 3-digit comma grouping. */
function formatExactTokens(value: number): string {
  const digits = String(Math.max(0, Math.round(value)))
  const groups: string[] = []
  for (let end = digits.length; end > 0; end -= 3) {
    groups.unshift(digits.slice(Math.max(0, end - 3), end))
  }
  return groups.join(',')
}

const SEP = '\u0000'
const METER_RADIUS = 5
const METER_CIRCUMFERENCE = 2 * Math.PI * METER_RADIUS

interface ComposerProps {
  readonly conversation: AcpConversationView
  readonly draft: string
  readonly onDraftChange: (text: string) => void
  readonly sending: boolean
  readonly steering?: boolean
  readonly cancelling: boolean
  readonly busyEnter?: BusyEnterBehavior
  readonly canSteer?: boolean
  readonly queuedCount?: number
  readonly onSend: (text: string) => void
  readonly onQueue: (text: string) => void
  readonly onSteer?: (text: string) => void
  readonly onSteerQueue?: () => void
  readonly onStop: (force: boolean) => void
  readonly onConfig: (optionId: string, value: AcpConfigValue) => void
  readonly onRelease?: () => void
  readonly releasing?: boolean
  readonly voiceRuntime?: VoiceRuntime | undefined
  readonly cardRef?: Ref<HTMLDivElement>
  readonly t: SessionT
  readonly tConv: ConversationT
}

function isModelOption(option: AcpConfigOption): boolean {
  return option.id === 'model' || option.category === 'model'
}

function isEffortOption(option: AcpConfigOption): boolean {
  return option.id === 'thought_level'
    || option.id === 'reasoning_effort'
    || option.id === 'effort'
    || option.category === 'thought_level'
}

function isModeOption(option: AcpConfigOption): boolean {
  return option.id === 'mode' || option.category === 'mode'
}

function optionLabel(option: AcpConfigOption, t: SessionT): string {
  if (isModelOption(option)) return t('model')
  if (isEffortOption(option)) return t('effort')
  if (isModeOption(option)) return t('mode')
  return option.name
}

type ModeGlyph = 'plan' | 'readOnly' | 'workspaceWrite' | 'autoReview' | 'fullAccess'

interface KnownMode {
  readonly glyph: ModeGlyph
  /** Product label for a mode value with a shared meaning; values without one keep the agent's name. */
  readonly label?: SessionLocaleKey
}

/**
 * ACP adapters expose permission modes as `category: "mode"` config values (see
 * docs/VERIFICATION.md, "会话模式"). Keys are values lowercased with `-`, `_`,
 * and spaces removed, so `accept-edits`, `accept_edits`, and `acceptEdits` meet.
 */
const KNOWN_MODES = new Map<string, KnownMode>([
  ['plan', { glyph: 'plan', label: 'modeValue.plan' }],
  ['readonly', { glyph: 'readOnly', label: 'modeValue.readOnly' }],
  ['ask', { glyph: 'readOnly' }],
  ['default', { glyph: 'workspaceWrite', label: 'modeValue.default' }],
  ['acceptedits', { glyph: 'workspaceWrite', label: 'modeValue.acceptEdits' }],
  ['workspacewrite', { glyph: 'workspaceWrite', label: 'modeValue.workspaceWrite' }],
  ['agent', { glyph: 'workspaceWrite', label: 'modeValue.agent' }],
  ['code', { glyph: 'workspaceWrite' }],
  ['auto', { glyph: 'autoReview', label: 'modeValue.auto' }],
  ['autoreview', { glyph: 'autoReview' }],
  ['fullaccess', { glyph: 'fullAccess', label: 'modeValue.fullAccess' }],
  ['agentfullaccess', { glyph: 'fullAccess', label: 'modeValue.agentFullAccess' }],
  ['bypasspermissions', { glyph: 'fullAccess', label: 'modeValue.bypassPermissions' }],
  ['dontask', { glyph: 'fullAccess', label: 'modeValue.dontAsk' }],
  ['yolo', { glyph: 'fullAccess' }],
  ['allow', { glyph: 'fullAccess' }],
])

function knownMode(rawValue: string): KnownMode | undefined {
  return KNOWN_MODES.get(rawValue.trim().toLowerCase().replace(/[-_\s]/gu, ''))
}

/** Resolve DSH's native permission/mode glyph for an ACP `mode` option value. */
export function modeGlyphForValue(rawValue: string): ReactNode {
  switch (knownMode(rawValue)?.glyph) {
    case 'plan': return <IconPlanOutlineRegular size={15} />
    case 'readOnly': return <PermissionIconReadOnlyRegular size={15} />
    case 'workspaceWrite': return <PermissionIconWorkspaceWriteRegular size={15} />
    case 'autoReview': return <PermissionIconAutoReviewRegular size={15} />
    case 'fullAccess': return <PermissionIconFullAccessRegular size={15} />
    case undefined: return <IconShieldOutlineRegular size={15} />
  }
}

/** Localized name of one choice: known mode values use product copy, everything else the agent's name. */
function choiceName(
  option: AcpConfigOption,
  choice: { readonly value: string; readonly name: string },
  t: SessionT,
): string {
  const label = isModeOption(option) ? knownMode(choice.value)?.label : undefined
  return label === undefined ? choice.name : t(label)
}

function leadingOptionIcon(option: AcpConfigOption): ReactNode {
  if (isModeOption(option)) return modeGlyphForValue(String(option.currentValue))
  if (isModelOption(option)) return <IconDataOutlineRegular size={15} />
  if (isEffortOption(option)) return <IconThinkOutlineRegular size={15} />
  return <IconSlidersTwoOutlineRegular size={14} />
}

function allChoicesOf(option: AcpConfigOption) {
  return [
    ...(option.options ?? []),
    ...(option.groups ?? []).flatMap(group => group.options),
  ]
}

function currentDisplayName(option: AcpConfigOption, t: SessionT): string {
  if (option.type === 'boolean') return option.currentValue === true ? t('on') : t('off')
  const value = String(option.currentValue)
  const match = allChoicesOf(option).find(choice => choice.value === option.currentValue)
  return choiceName(option, match ?? { value, name: value }, t)
}

function menuEntriesForOption(option: AcpConfigOption, t: SessionT, withModeIcons = false): MenuEntry[] {
  const entries: MenuEntry[] = []
  const toItem = (choice: { readonly value: string; readonly name: string }): MenuEntry => ({
    id: `${option.id}${SEP}${choice.value}`,
    label: choiceName(option, choice, t),
    ...(withModeIcons ? { icon: modeGlyphForValue(choice.value) } : {}),
  })
  for (const choice of option.options ?? []) {
    entries.push(toItem(choice))
  }
  for (const [index, group] of (option.groups ?? []).entries()) {
    if (group.name !== '') {
      entries.push({ type: 'label', id: `${option.id}${SEP}group-${String(index)}`, text: group.name })
    }
    for (const choice of group.options) {
      entries.push(toItem(choice))
    }
  }
  return entries
}

function ToolbarSelector({
  option,
  disabled,
  onSelectValue,
  t,
}: {
  readonly option: AcpConfigOption
  readonly disabled: boolean
  readonly onSelectValue: (optionId: string, value: AcpConfigValue) => void
  readonly t: SessionT
}) {
  const [open, setOpen] = useState(false)
  const label = optionLabel(option, t)
  const valueText = currentDisplayName(option, t)
  const icon = leadingOptionIcon(option)
  const isMode = isModeOption(option)

  if (option.type === 'boolean') {
    return (
      <button
        type="button"
        className="acp-chip-btn"
        disabled={disabled}
        aria-label={`${label}: ${valueText}`}
        title={`${label}: ${valueText}`}
        onClick={() => onSelectValue(option.id, option.currentValue !== true)}
      >
        <span className="acp-chip-icon" aria-hidden="true">{icon}</span>
        <span className="acp-chip-label">{`${label}: ${valueText}`}</span>
      </button>
    )
  }

  const items = menuEntriesForOption(option, t, isMode)
  const selectedId = `${option.id}${SEP}${String(option.currentValue)}`

  return (
    <Menu
      open={open}
      onClose={() => setOpen(false)}
      portal
      align="start"
      side="top"
      selectedId={selectedId}
      items={items}
      onSelect={id => {
        setOpen(false)
        const split = id.indexOf(SEP)
        if (split < 0) return
        onSelectValue(option.id, id.slice(split + 1))
      }}
      anchor={(
        <button
          type="button"
          className="acp-chip-btn"
          disabled={disabled || items.length === 0}
          aria-label={`${label}: ${valueText}`}
          aria-haspopup="menu"
          aria-expanded={open}
          title={`${label}: ${valueText}`}
          onClick={() => setOpen(prev => !prev)}
        >
          <span className="acp-chip-icon" aria-hidden="true">{icon}</span>
          <span className="acp-chip-label">{valueText}</span>
          <IconChevronDownOutlineRegular
            size={12}
            className={open ? 'acp-chip-chevron acp-chip-chevron-open' : 'acp-chip-chevron'}
          />
        </button>
      )}
    />
  )
}

type ModelEffortPane = 'root' | 'model' | 'effort'

/**
 * Combined native `ModelSelect`-style trigger and two-level dropdown for ACP
 * `model` and `effort` (`thought_level` / `reasoning_effort`) options.
 */
function AcpModelEffortSelector({
  modelOption,
  effortOption,
  disabled,
  onSelectValue,
  t,
}: {
  readonly modelOption: AcpConfigOption | undefined
  readonly effortOption: AcpConfigOption | undefined
  readonly disabled: boolean
  readonly onSelectValue: (optionId: string, value: AcpConfigValue) => void
  readonly t: SessionT
}) {
  const modelChoices = modelOption !== undefined ? allChoicesOf(modelOption) : []
  const effortChoices = effortOption !== undefined ? allChoicesOf(effortOption) : []
  const hasModel = modelOption !== undefined && modelChoices.length > 0
  const hasEffort = effortOption !== undefined && effortChoices.length > 0
  const defaultPane: ModelEffortPane = hasModel && hasEffort ? 'root' : hasModel ? 'model' : 'effort'

  const [open, setOpen] = useState(false)
  const [pane, setPane] = useState<ModelEffortPane>(defaultPane)
  const [query, setQuery] = useState('')

  useEffect(() => {
    if (!open) {
      setPane(defaultPane)
      setQuery('')
    }
  }, [defaultPane, open])

  if (!hasModel && !hasEffort) return null

  const modelText = hasModel ? currentDisplayName(modelOption, t) : undefined
  const effortText = hasEffort ? currentDisplayName(effortOption, t) : undefined
  const triggerTitle = hasModel && hasEffort
    ? `${t('model')}: ${modelText!} · ${t('effort')}: ${effortText!}`
    : hasModel
      ? `${t('model')}: ${modelText!}`
      : `${t('effort')}: ${effortText!}`

  const closeMenu = (): void => {
    setOpen(false)
    setPane(defaultPane)
    setQuery('')
  }

  const normalizedQuery = query.trim().toLowerCase()
  const matchesQuery = (choice: { readonly value: string; readonly name: string }): boolean =>
    normalizedQuery === ''
    || choice.name.toLowerCase().includes(normalizedQuery)
    || choice.value.toLowerCase().includes(normalizedQuery)

  const filteredTopChoices = (modelOption?.options ?? []).filter(matchesQuery)
  const filteredGroups = (modelOption?.groups ?? [])
    .map((group, index) => ({
      key: `${group.name}-${String(index)}`,
      name: group.name,
      options: group.options.filter(matchesQuery),
    }))
    .filter(group => group.options.length > 0)
  const hasFilteredModels = filteredTopChoices.length > 0 || filteredGroups.length > 0
  const showModelSearch = modelChoices.length > 4

  const onPaneKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape' && hasModel && hasEffort && pane !== 'root') {
      event.preventDefault()
      event.stopPropagation()
      setQuery('')
      setPane('root')
    }
  }

  return (
    <Menu
      open={open}
      onClose={closeMenu}
      portal
      align="end"
      side="top"
      listClassName="acp-model-menu"
      anchor={(
        <button
          type="button"
          className="acp-chip-btn acp-model-trigger"
          data-acp-model-trigger=""
          disabled={disabled}
          aria-label={triggerTitle}
          aria-haspopup="menu"
          aria-expanded={open}
          title={triggerTitle}
          onClick={() => {
            if (open) closeMenu()
            else {
              setPane(defaultPane)
              setQuery('')
              setOpen(true)
            }
          }}
        >
          <span className="acp-chip-icon" aria-hidden="true">
            {hasModel ? <IconDataOutlineRegular size={15} /> : <IconThinkOutlineRegular size={15} />}
          </span>
          <span className="acp-chip-label">{hasModel ? modelText : effortText}</span>
          {hasModel && hasEffort ? (
            <span className="acp-model-trigger-effort">{effortText}</span>
          ) : null}
          <IconChevronDownOutlineRegular
            size={12}
            className={open ? 'acp-chip-chevron acp-chip-chevron-open' : 'acp-chip-chevron'}
          />
        </button>
      )}
    >
      <div className="acp-model-sheet" data-acp-model-pane={pane} onKeyDownCapture={onPaneKeyDown}>
        {pane === 'root' && hasModel && hasEffort ? (
          <>
            <button
              type="button"
              role="menuitem"
              className="acp-model-cell"
              data-acp-model-drill="model"
              onClick={() => setPane('model')}
            >
              <span className="acp-model-cell-lead">
                <IconDataOutlineRegular size={14} />
                <span>{t('model')}</span>
              </span>
              <span className="acp-model-cell-value">{modelText}</span>
              <IconChevronRightOutlineRegular size={14} className="acp-model-cell-chevron" />
            </button>
            <button
              type="button"
              role="menuitem"
              className="acp-model-cell"
              data-acp-model-drill="effort"
              onClick={() => setPane('effort')}
            >
              <span className="acp-model-cell-lead">
                <IconThinkOutlineRegular size={14} />
                <span>{t('effort')}</span>
              </span>
              <span className="acp-model-cell-value">{effortText}</span>
              <IconChevronRightOutlineRegular size={14} className="acp-model-cell-chevron" />
            </button>
          </>
        ) : null}

        {pane === 'model' && hasModel ? (
          <>
            {hasEffort ? (
              <button
                type="button"
                className="acp-model-back"
                data-acp-model-back=""
                aria-label={t('back')}
                onClick={() => {
                  setQuery('')
                  setPane('root')
                }}
              >
                <IconChevronLeftOutlineRegular size={14} />
                <span>{t('model')}</span>
              </button>
            ) : null}
            {showModelSearch ? (
              <div className="acp-model-search-row">
                <Input
                  value={query}
                  placeholder={t('searchModels')}
                  aria-label={t('searchModels')}
                  className="acp-model-search"
                  onChange={event => setQuery(event.target.value)}
                />
                {query !== '' ? (
                  <button
                    type="button"
                    className="acp-model-search-clear"
                    aria-label={t('clearSearch')}
                    onClick={() => setQuery('')}
                  >
                    <IconCloseFillRegular size={14} />
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className="acp-model-options">
              {filteredTopChoices.map(choice => {
                const selected = choice.value === modelOption.currentValue
                return (
                  <button
                    key={choice.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    data-menu-item={`${modelOption.id}${SEP}${choice.value}`}
                    className={selected ? 'acp-model-option acp-model-option-selected' : 'acp-model-option'}
                    onClick={() => {
                      closeMenu()
                      onSelectValue(modelOption.id, choice.value)
                    }}
                  >
                    <span className="acp-model-option-name">{choice.name}</span>
                    <span className="acp-model-option-check">
                      {selected ? <IconCheckOutlineRegular size={14} /> : null}
                    </span>
                  </button>
                )
              })}
              {filteredGroups.map(group => (
                <div key={group.key} className="acp-model-group">
                  {group.name !== '' ? (
                    <div className="acp-model-group-label">{group.name}</div>
                  ) : null}
                  {group.options.map(choice => {
                    const selected = choice.value === modelOption.currentValue
                    return (
                      <button
                        key={`${group.key}-${choice.value}`}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        data-menu-item={`${modelOption.id}${SEP}${choice.value}`}
                        className={selected ? 'acp-model-option acp-model-option-selected' : 'acp-model-option'}
                        onClick={() => {
                          closeMenu()
                          onSelectValue(modelOption.id, choice.value)
                        }}
                      >
                        <span className="acp-model-option-name">{choice.name}</span>
                        <span className="acp-model-option-check">
                          {selected ? <IconCheckOutlineRegular size={14} /> : null}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ))}
              {!hasFilteredModels ? (
                <div className="acp-model-empty" role="status">{t('noMatchingModels')}</div>
              ) : null}
            </div>
          </>
        ) : null}

        {pane === 'effort' && hasEffort ? (
          <>
            {hasModel ? (
              <button
                type="button"
                className="acp-model-back"
                data-acp-model-back=""
                aria-label={t('back')}
                onClick={() => setPane('root')}
              >
                <IconChevronLeftOutlineRegular size={14} />
                <span>{t('effort')}</span>
              </button>
            ) : null}
            <div className="acp-model-options">
              {effortChoices.map(choice => {
                const selected = choice.value === effortOption.currentValue
                return (
                  <button
                    key={choice.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    data-menu-item={`${effortOption.id}${SEP}${choice.value}`}
                    className={selected ? 'acp-model-option acp-model-option-selected' : 'acp-model-option'}
                    onClick={() => {
                      closeMenu()
                      onSelectValue(effortOption.id, choice.value)
                    }}
                  >
                    <span className="acp-model-option-name">{choice.name}</span>
                    <span className="acp-model-option-check">
                      {selected ? <IconCheckOutlineRegular size={14} /> : null}
                    </span>
                  </button>
                )
              })}
            </div>
          </>
        ) : null}
      </div>
    </Menu>
  )
}

function activeModelLabel(configOptions: readonly AcpConfigOption[]): string | undefined {
  const opt = configOptions.find(isModelOption)
  if (opt === undefined || opt.type === 'boolean') return undefined
  const match = allChoicesOf(opt).find(choice => choice.value === opt.currentValue)
  const label = (match?.name ?? String(opt.currentValue)).trim()
  return label !== '' ? label : undefined
}

/** Native `ContextMeter`-aligned ring and popover below the composer card. */
export function AcpContextMeter({
  usage,
  profileLabel,
  configOptions,
  t,
  tConv,
}: {
  readonly usage: AcpUsage | undefined
  readonly profileLabel: string
  readonly configOptions: readonly AcpConfigOption[]
  readonly t: SessionT
  readonly tConv: ConversationT
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLSpanElement>(null)

  const available = usage?.used !== undefined && usage.size !== undefined && usage.size > 0
  useDismissOnOutsidePointer(rootRef, open && available, setOpen)

  useEffect(() => {
    if (!available && open) setOpen(false)
  }, [available, open])

  useEffect(() => {
    if (!open || !available || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return undefined
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => { window.removeEventListener('keydown', onKeyDown, true) }
  }, [available, open])

  if (!available || usage?.used === undefined || usage.size === undefined) return null

  const used = Math.max(0, usage.used)
  const size = usage.size
  const percent = Math.min(100, Math.max(0, Math.round((used / size) * 100)))
  const reading = `${String(percent)}%`
  const ariaLabel = tConv('context.aria', { percent: reading })
  const modelName = activeModelLabel(configOptions)
  const routeText = modelName !== undefined ? `${profileLabel} / ${modelName}` : profileLabel

  return (
    <span ref={rootRef} className="acp-context-root" data-acp-context-meter="">
      <Tooltip label={ariaLabel} side="top" delayMs={200} disabled={open} portal>
        <button
          type="button"
          className="acp-context-trigger"
          aria-label={ariaLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(prev => !prev)}
        >
          <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
            <circle className="acp-context-track" cx="7" cy="7" r={METER_RADIUS} />
            <circle
              className="acp-context-fill"
              cx="7"
              cy="7"
              r={METER_RADIUS}
              strokeDasharray={`${String((METER_CIRCUMFERENCE * percent) / 100)} ${String(METER_CIRCUMFERENCE)}`}
              transform="rotate(-90 7 7)"
            />
          </svg>
          <span>{reading}</span>
        </button>
      </Tooltip>
      {open ? (
        <MenuSurface
          className="acp-context-panel"
          role="dialog"
          aria-label={tConv('context.used')}
        >
          <div className="acp-context-header">
            <span className="acp-context-percent">{ariaLabel}</span>
            <span className="acp-context-figures">
              {`~${formatCompactTokens(used, tConv)} / ${formatCompactTokens(size, tConv)}`}
            </span>
          </div>
          <div className="acp-context-bar" aria-hidden="true">
            {percent > 0 ? (
              <div className="acp-context-segment" style={{ width: `${String(percent)}%` }} />
            ) : null}
          </div>
          <dl className="acp-stat-details">
            <dt>{t('model')}</dt>
            <dd className="acp-stat-route">{routeText}</dd>
            <dt>{tConv('context.used')}</dt>
            <dd>{`${formatExactTokens(used)} / ${formatExactTokens(size)}`}</dd>
            {usage.cost !== undefined ? (
              <>
                <dt>{t('cost')}</dt>
                <dd>{`${usage.cost.amount.toFixed(4)} ${usage.cost.currency}`}</dd>
              </>
            ) : null}
          </dl>
        </MenuSurface>
      ) : null}
    </span>
  )
}

function AcpRuntimeBadge({
  conversation,
  t,
}: {
  readonly conversation: AcpConversationView
  readonly t: SessionT
}) {
  let state: 'live' | 'memory' | 'starting' | 'sleeping' | 'unstarted'
  let label: string
  let tip: string

  if (conversation.status === 'starting') {
    state = 'starting'
    label = conversation.hasSession ? t('resuming') : t('creating')
    tip = label
  } else if (conversation.live) {
    if (conversation.canLoadSession === false) {
      state = 'memory'
      label = t('runtimeLiveMemoryOnly')
      tip = t('runtimeLiveMemoryOnlyTip', { agent: conversation.profileLabel })
    } else {
      state = 'live'
      label = t('runtimeLive')
      tip = t('runtimeLiveTip', { agent: conversation.profileLabel })
    }
  } else if (conversation.hasSession) {
    state = 'sleeping'
    label = t('runtimeSleeping')
    tip = t('runtimeSleepingTip')
  } else {
    state = 'unstarted'
    label = t('runtimeUnstarted')
    tip = label
  }

  return (
    <Tooltip label={tip} side="top" delayMs={200} portal>
      <span className="acp-runtime-status" data-acp-runtime={state}>
        <span className="acp-runtime-dot" aria-hidden="true" />
        <span className="acp-runtime-label">{label}</span>
      </span>
    </Tooltip>
  )
}

interface ComposerControls {
  readonly scopeKey: string
  readonly configOptions: readonly AcpConfigOption[]
  readonly disabled: boolean
  readonly onSelectValue: (optionId: string, value: AcpConfigValue) => void
}

/** Render the leading mode/permission selector and extra ACP config menu. */
function AcpModeExtraControls({
  scopeKey,
  configOptions,
  disabled,
  onSelectValue,
  t,
}: ComposerControls & { readonly t: SessionT }) {
  const [extraOpen, setExtraOpen] = useState(false)

  useEffect(() => {
    setExtraOpen(false)
  }, [scopeKey])

  const rawModelOpt = configOptions.find(isModelOption)
  const rawEffortOpt = configOptions.find(isEffortOption)
  const modeOpt = configOptions.find(isModeOption)
  const primaryIds = new Set(
    [rawModelOpt?.id, rawEffortOpt?.id, modeOpt?.id].filter((id): id is string => id !== undefined),
  )
  const extraOptions = configOptions.filter(option => !primaryIds.has(option.id))

  const extraItems: MenuEntry[] = extraOptions.map(option => {
    const label = optionLabel(option, t)
    const valueText = currentDisplayName(option, t)
    if (option.type === 'boolean') {
      return {
        id: `${option.id}${SEP}toggle`,
        label: `${label}: ${valueText}`,
        icon: <IconSlidersTwoOutlineRegular size={14} />,
      }
    }
    return {
      id: `${option.id}${SEP}current`,
      label: `${label}: ${valueText}`,
      icon: <IconSlidersTwoOutlineRegular size={14} />,
      submenu: menuEntriesForOption(option, t),
    }
  })

  return (
    <>
      {modeOpt !== undefined ? (
        <ToolbarSelector option={modeOpt} disabled={disabled} onSelectValue={onSelectValue} t={t} />
      ) : null}
      {extraItems.length > 0 ? (
        <Menu
          open={extraOpen}
          onClose={() => setExtraOpen(false)}
          portal
          align="start"
          side="top"
          items={extraItems}
          onSelect={id => {
            setExtraOpen(false)
            const split = id.indexOf(SEP)
            if (split < 0) return
            const optionId = id.slice(0, split)
            const rawValue = id.slice(split + 1)
            const option = configOptions.find(candidate => candidate.id === optionId)
            if (option === undefined) return
            if (option.type === 'boolean') {
              onSelectValue(option.id, option.currentValue !== true)
            } else {
              onSelectValue(option.id, rawValue)
            }
          }}
          anchor={(
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              aria-label={t('configuration')}
              title={t('configuration')}
              aria-haspopup="menu"
              aria-expanded={extraOpen}
              icon={<IconSettingsOutlineRegular size={14} />}
              onClick={() => setExtraOpen(prev => !prev)}
            />
          )}
        />
      ) : null}
    </>
  )
}

/** Render the trailing combined Model + Reasoning effort selector (and any boolean fallbacks). */
function AcpModelEffortControls({
  configOptions,
  disabled,
  onSelectValue,
  t,
}: ComposerControls & { readonly t: SessionT }) {
  const rawModelOpt = configOptions.find(isModelOption)
  const rawEffortOpt = configOptions.find(isEffortOption)
  const modelSelectOpt = rawModelOpt?.type === 'select' ? rawModelOpt : undefined
  const effortSelectOpt = rawEffortOpt?.type === 'select' ? rawEffortOpt : undefined
  const modelBoolOpt = rawModelOpt?.type === 'boolean' ? rawModelOpt : undefined
  const effortBoolOpt = rawEffortOpt?.type === 'boolean' ? rawEffortOpt : undefined

  return (
    <>
      {effortBoolOpt !== undefined ? (
        <ToolbarSelector option={effortBoolOpt} disabled={disabled} onSelectValue={onSelectValue} t={t} />
      ) : null}
      {modelBoolOpt !== undefined ? (
        <ToolbarSelector option={modelBoolOpt} disabled={disabled} onSelectValue={onSelectValue} t={t} />
      ) : null}
      <AcpModelEffortSelector
        modelOption={modelSelectOpt}
        effortOption={effortSelectOpt}
        disabled={disabled}
        onSelectValue={onSelectValue}
        t={t}
      />
    </>
  )
}

/** Both the staged and live composer keep the send controls together when wrapping. */
export function AcpComposerRow({ leading, controls, voice, voiceDisabled, t, children }: {
  readonly leading?: ReactNode
  readonly controls?: ComposerControls | undefined
  readonly voice: VoiceInputController
  readonly voiceDisabled: boolean
  readonly t: SessionT
  readonly children: ReactNode
}) {
  const rowRef = useRef<HTMLDivElement>(null)
  const [toolbarHeight, setToolbarHeight] = useState<number>()
  const startVoice = () => {
    // Preserve the space occupied by wrapped controls on narrow panels.
    setToolbarHeight(rowRef.current?.offsetHeight)
    void voice.start()
  }

  useLayoutEffect(() => {
    const row = rowRef.current
    if (!row || voice.expanded || typeof ResizeObserver === 'undefined') return
    const view = row.ownerDocument?.defaultView
    if (!view) return
    const measure = () => {
      // Measure expanded demand even while the model name is hidden.
      row.removeAttribute('data-model-compact')
      if (!row.querySelector('[data-acp-model-trigger]')) return
      const style = view.getComputedStyle(row)
      const available = row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      const widths = Array.from(row.children, group => group.getBoundingClientRect().width).filter(w => w > 0)
      const needed = widths.reduce((sum, width) => sum + width, 0) + (widths.length - 1) * parseFloat(style.columnGap)
      row.toggleAttribute('data-model-compact', needed > available)
    }
    measure()
    let frame: number | undefined
    const resize = new ResizeObserver(() => {
      frame ??= view.requestAnimationFrame(() => { frame = undefined; measure() })
    })
    resize.observe(row)
    for (const group of row.children) resize.observe(group)
    const changes = new MutationObserver(measure)
    changes.observe(row, { childList: true, characterData: true, subtree: true })
    row.ownerDocument.fonts?.addEventListener('loadingdone', measure)
    return () => {
      resize.disconnect()
      changes.disconnect()
      row.ownerDocument.fonts?.removeEventListener('loadingdone', measure)
      if (frame !== undefined) view.cancelAnimationFrame(frame)
      row.removeAttribute('data-model-compact')
    }
  }, [voice.expanded])

  return (
    <div
      ref={rowRef}
      className={voice.expanded ? 'acp-composer-row acp-composer-row-voice' : 'acp-composer-row'}
      style={voice.expanded ? { minHeight: toolbarHeight } : undefined}
    >
      {voice.expanded ? <AcpVoiceCaptureRow voice={voice} disabled={voiceDisabled} t={t} /> : (
        <div className="acp-composer-tools">
          {leading}
          {controls && <AcpModeExtraControls {...controls} t={t} />}
        </div>
      )}
      <div className="acp-composer-trailing">
        {!voice.expanded && controls && <AcpModelEffortControls {...controls} t={t} />}
        {!voice.expanded && <AcpVoiceTrigger voice={voice} onStart={startVoice} disabled={voiceDisabled} t={t} />}
        {children}
      </div>
    </div>
  )
}

/** Render the floating native-style composer card for one interactive conversation. */
export function AcpComposer({
  conversation,
  draft,
  onDraftChange,
  sending,
  steering = false,
  cancelling,
  busyEnter = 'queue',
  canSteer = false,
  queuedCount = 0,
  onSend,
  onQueue,
  onSteer,
  onSteerQueue,
  onStop,
  onConfig,
  onRelease,
  releasing = false,
  voiceRuntime,
  cardRef,
  t,
  tConv,
}: ComposerProps) {
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const starting = conversation.status === 'starting'
  const running = conversation.status === 'running' || starting
  const disabled = !conversation.live && !starting && conversation.hasSession && conversation.canLoadSession === false
  const hasDraft = draft.trim() !== ''
  const canSteerNow = !disabled && !starting && conversation.status === 'running' && canSteer && onSteer !== undefined
  const primaryBusyMode = resolveBusySubmitMode(busyEnter, running, false, canSteerNow)

  const voice = useVoiceInput({
    runtime: voiceRuntime,
    draft,
    onDraftChange,
    textareaRef: areaRef,
    locked: disabled || sending || steering,
    sessionKey: conversation.id,
    t,
  })
  const canSteerQueue = canSteerNow
    && !sending
    && !steering
    && !hasDraft
    && !voice.busy
    && queuedCount > 0
    && onSteerQueue !== undefined

  useEffect(() => {
    const element = areaRef.current
    if (element === null) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 336)}px`
  }, [draft])

  const submit = (accelerated = false): void => {
    if (disabled || !hasDraft || voice.busy) return
    if (running) {
      const mode = resolveBusySubmitMode(busyEnter, running, accelerated, canSteerNow)
      if (mode === 'steer' && onSteer !== undefined) {
        if (sending || steering) return
        voice.clearAction()
        onSteer(draft)
        return
      }
      voice.clearAction()
      onQueue(draft)
      return
    }
    if (sending) return
    voice.clearAction()
    onSend(draft)
  }

  const placeholder = canSteerQueue
    ? tConv('placeholder.steerQueue')
    : t('placeholder', { agent: conversation.profileLabel })
  const sendLabel = sending ? tConv('input.sending') : tConv('input.send')
  const forceStop = cancelling && conversation.status === 'running'
  const stopLabel = forceStop
    ? t('forceStop')
    : cancelling
      ? t('cancelling')
      : tConv('input.stop')
  const queueLabel = tConv('input.send.queue')
  const steerLabel = steering ? tConv('input.sending') : tConv('input.send.steer')
  const busySendLabel = primaryBusyMode === 'steer' ? steerLabel : queueLabel

  return (
    <div className="acp-composer-wrap">
      <div className="acp-composer-card" ref={cardRef} data-composer-card="">
        <div className="acp-composer-scroll">
          <textarea
            ref={areaRef}
            rows={1}
            value={draft}
            disabled={disabled}
            placeholder={placeholder}
            aria-label={placeholder}
            onChange={event => onDraftChange(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Enter') return
              if (
                event.altKey
                || (event.ctrlKey && event.metaKey)
                || (event.shiftKey && (event.ctrlKey || event.metaKey))
              ) return
              if (event.shiftKey) return
              if (event.nativeEvent?.isComposing || event.keyCode === 229 || voice.busy) return
              const accelerated = Boolean(event.ctrlKey || event.metaKey)
              if (accelerated && canSteerQueue) {
                event.preventDefault()
                if (event.repeat) return
                onSteerQueue?.()
                return
              }
              event.preventDefault()
              if (event.repeat) return
              submit(accelerated)
            }}
          />
        </div>
        <AcpComposerRow
          controls={{
            scopeKey: conversation.id,
            configOptions: conversation.configOptions,
            disabled: disabled || running,
            onSelectValue: onConfig,
          }}
          voice={voice} voiceDisabled={disabled || sending || steering} t={t}
        >
          {running ? (
            <>
              {hasDraft && !voice.busy ? (
                <Tooltip label={busySendLabel} side="top" portal>
                  <button
                    type="button"
                    className={primaryBusyMode === 'steer' ? 'acp-send acp-steer-send' : 'acp-send acp-queue-send'}
                    data-submit-mode={primaryBusyMode}
                    data-sending={primaryBusyMode === 'steer' && steering ? '' : undefined}
                    disabled={disabled || (primaryBusyMode === 'steer' && (sending || steering))}
                    aria-label={busySendLabel}
                    onClick={() => submit(false)}
                  >
                    {primaryBusyMode === 'steer' && steering
                      ? <IconLoadingOutlineRegular size={16} className="acp-spin-icon" />
                      : <IconSendOutlineRegular size={16} />}
                  </button>
                </Tooltip>
              ) : null}
              <Tooltip label={stopLabel} side="top" portal>
                <button
                  type="button"
                  className="acp-send acp-stop"
                  data-force-stop={forceStop ? '' : undefined}
                  disabled={cancelling && !forceStop}
                  aria-label={stopLabel}
                  onClick={() => onStop(forceStop)}
                >
                  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                    <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
                  </svg>
                </button>
              </Tooltip>
            </>
          ) : (
              <Tooltip label={sendLabel} side="top" portal>
                <button
                  type="button"
                  className="acp-send"
                  data-sending={sending ? '' : undefined}
                  aria-label={sendLabel}
                  disabled={disabled || !hasDraft || sending || voice.busy}
                  onClick={() => submit(false)}
                >
                {sending
                  ? <IconLoadingOutlineRegular size={16} className="acp-spin-icon" />
                  : <IconSendOutlineRegular size={16} />}
              </button>
            </Tooltip>
          )}
        </AcpComposerRow>
      </div>

      <div className="acp-composer-dock">
        <bdi className="acp-recipient">{t('takeover.recipient', { agent: conversation.profileLabel })}</bdi>
        <AcpRuntimeBadge conversation={conversation} t={t} />
        <AcpContextMeter
          usage={conversation.usage}
          profileLabel={conversation.profileLabel}
          configOptions={conversation.configOptions}
          t={t}
          tConv={tConv}
        />
        {onRelease !== undefined ? (
          <button
            type="button"
            className="acp-release-btn"
            data-acp-release=""
            disabled={releasing}
            onClick={onRelease}
          >
            {t('takeover.action')}
          </button>
        ) : null}
      </div>
    </div>
  )
}
