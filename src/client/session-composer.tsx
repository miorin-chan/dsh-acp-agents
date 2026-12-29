/**
 * Pure reusable ACP composer controls mounted into DSH's native `InputBar`
 * slots (`conversation.input.left` and `conversation.input.right`).
 *
 * Exports:
 * - `modeGlyphForValue` — semantic native permission/mode glyph mapper
 * - `ToolbarSelector` — compact dropdown or boolean toggle chip for ACP options
 * - `AcpModelEffortSelector` — combined two-level Model + Reasoning effort picker
 *
 * @module @miorin/dsh-acp-agents/client/session-composer
 */

import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseFillRegular,
  IconDataOutlineRegular,
  IconInfoOutlineRegular,
  IconPlanOutlineRegular,
  IconShieldOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconThinkOutlineRegular,
  Input,
  Menu,
  PermissionIconAutoReviewRegular,
  PermissionIconFullAccessRegular,
  PermissionIconReadOnlyRegular,
  PermissionIconWorkspaceWriteRegular,
  Toast,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { AcpConfigOption, AcpConfigValue, AcpModeFallback } from '../lib/session-protocol.js'
import type { SessionLocaleKey, SessionT } from './locale.js'

export const OPTION_VALUE_SEP = '\u0000'

export function isModelOption(option: AcpConfigOption): boolean {
  return option.id === 'model' || option.category === 'model'
}

export function isEffortOption(option: AcpConfigOption): boolean {
  return option.id === 'thought_level'
    || option.id === 'reasoning_effort'
    || option.id === 'effort'
    || option.category === 'thought_level'
}

export function isModeOption(option: AcpConfigOption): boolean {
  return option.id === 'mode' || option.category === 'mode'
}

export function optionLabel(option: AcpConfigOption, t: SessionT): string {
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

export function currentDisplayName(option: AcpConfigOption, t: SessionT): string {
  if (option.type === 'boolean') return option.currentValue === true ? t('on') : t('off')
  const value = String(option.currentValue)
  const match = allChoicesOf(option).find(choice => choice.value === option.currentValue)
  return choiceName(option, match ?? { value, name: value }, t)
}

export function menuEntriesForOption(option: AcpConfigOption, t: SessionT, withModeIcons = false): MenuEntry[] {
  const entries: MenuEntry[] = []
  const toItem = (choice: { readonly value: string; readonly name: string }): MenuEntry => ({
    id: `${option.id}${OPTION_VALUE_SEP}${choice.value}`,
    label: choiceName(option, choice, t),
    ...(withModeIcons ? { icon: modeGlyphForValue(choice.value) } : {}),
  })
  for (const choice of option.options ?? []) {
    entries.push(toItem(choice))
  }
  for (const [index, group] of (option.groups ?? []).entries()) {
    if (group.name !== '') {
      entries.push({ type: 'label', id: `${option.id}${OPTION_VALUE_SEP}group-${String(index)}`, text: group.name })
    }
    for (const choice of group.options) {
      entries.push(toItem(choice))
    }
  }
  return entries
}

/** Compact chip selector for one ACP `select` or `boolean` config option. */
export function ToolbarSelector({
  option,
  modeFallback,
  disabled,
  onSelectValue,
  t,
}: {
  readonly option: AcpConfigOption
  readonly modeFallback?: AcpModeFallback | undefined
  readonly disabled: boolean
  readonly onSelectValue: (optionId: string, value: AcpConfigValue) => void
  readonly t: SessionT
}) {
  const [open, setOpen] = useState(false)
  const [dismissed, setDismissed] = useState<string>()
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
  const selectedId = `${option.id}${OPTION_VALUE_SEP}${String(option.currentValue)}`
  const notice = modeFallback !== undefined && modeFallback.selected === option.currentValue
    ? t('modeFallback', { preferred: t(`modeValue.${modeFallback.preferred}`), selected: valueText })
    : undefined
  const description = notice ?? `${label}: ${valueText}`

  const selector = (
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
        const split = id.indexOf(OPTION_VALUE_SEP)
        if (split < 0) return
        onSelectValue(option.id, id.slice(split + 1))
      }}
      anchor={(
        <button
          type="button"
          className="acp-chip-btn"
          disabled={disabled || items.length === 0}
          aria-label={description}
          aria-haspopup="menu"
          aria-expanded={open}
          title={description}
          onClick={() => setOpen(prev => !prev)}
        >
          <span className="acp-chip-icon" aria-hidden="true">{notice ? <IconInfoOutlineRegular size={15} /> : icon}</span>
          <span className="acp-chip-label">{valueText}</span>
          <IconChevronDownOutlineRegular
            size={12}
            className={open ? 'acp-chip-chevron acp-chip-chevron-open' : 'acp-chip-chevron'}
          />
        </button>
      )}
    />
  )
  return (
    <>
      {selector}
      {notice && dismissed !== notice ? (
        <Toast key={notice} text={notice} holdMs={6000} onDone={() => setDismissed(notice)} />
      ) : null}
    </>
  )
}

type ModelEffortPane = 'root' | 'model' | 'effort'

/**
 * Combined native `ModelSelect`-style trigger and two-level dropdown for ACP
 * `model` and `effort` (`thought_level` / `reasoning_effort`) options.
 */
export function AcpModelEffortSelector({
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

  const renderOptionChoice = (
    option: AcpConfigOption,
    choice: { readonly value: string; readonly name: string },
    key = choice.value,
  ) => {
    const selected = choice.value === option.currentValue
    return (
      <button
        key={key}
        type="button"
        role="menuitemradio"
        aria-checked={selected}
        data-menu-item={`${option.id}${OPTION_VALUE_SEP}${choice.value}`}
        className={selected ? 'acp-model-option acp-model-option-selected' : 'acp-model-option'}
        onClick={() => {
          closeMenu()
          onSelectValue(option.id, choice.value)
        }}
      >
        <span className="acp-model-option-name">{choice.name}</span>
        <span className="acp-model-option-check">
          {selected ? <IconCheckOutlineRegular size={14} /> : null}
        </span>
      </button>
    )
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
              {filteredTopChoices.map(choice => renderOptionChoice(modelOption, choice))}
              {filteredGroups.map(group => (
                <div key={group.key} className="acp-model-group">
                  {group.name !== '' ? (
                    <div className="acp-model-group-label">{group.name}</div>
                  ) : null}
                  {group.options.map(choice => renderOptionChoice(modelOption, choice, `${group.key}-${choice.value}`))}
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
              {effortChoices.map(choice => renderOptionChoice(effortOption, choice))}
            </div>
          </>
        ) : null}
      </div>
    </Menu>
  )
}
