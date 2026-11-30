/**
 * Native-styled floating composer card for interactive ACP sessions.
 *
 * Exposes advertised `model`, `effort`, and `mode` selectors directly in the
 * toolbar (supporting grouped options and strict `option.type === 'boolean'`
 * typing), keeps per-conversation drafts in the shared store so send failures
 * never erase input, and guards stop clicks when cancellation is already in flight.
 *
 * @module @miorin/dsh-acp-agents/client/session-composer
 */

import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconLoadingOutlineRegular,
  IconSendOutlineRegular,
  IconSettingsOutlineRegular,
  IconStopFillRegular,
  Menu,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AcpConfigOption, AcpConfigValue, AcpConversationView } from '../lib/session-protocol.js'
import type { SessionT } from './session-transcript.js'

const SEP = '\u0000'

interface ComposerProps {
  readonly conversation: AcpConversationView
  readonly draft: string
  readonly onDraftChange: (text: string) => void
  readonly sending: boolean
  readonly cancelling: boolean
  readonly onSend: (text: string) => void
  readonly onStop: () => void
  readonly onConfig: (optionId: string, value: AcpConfigValue) => void
  readonly cardRef?: RefObject<HTMLDivElement>
  readonly t: SessionT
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

function allChoicesOf(option: AcpConfigOption) {
  return [
    ...(option.options ?? []),
    ...(option.groups ?? []).flatMap(group => group.options),
  ]
}

function currentDisplayName(option: AcpConfigOption, t: SessionT): string {
  if (option.type === 'boolean') return option.currentValue === true ? t('on') : t('off')
  const match = allChoicesOf(option).find(choice => choice.value === option.currentValue)
  return match?.name ?? String(option.currentValue)
}

function menuEntriesForOption(option: AcpConfigOption): MenuEntry[] {
  const entries: MenuEntry[] = []
  for (const choice of option.options ?? []) {
    entries.push({ id: `${option.id}${SEP}${choice.value}`, label: choice.name })
  }
  for (const [index, group] of (option.groups ?? []).entries()) {
    if (group.name !== '') {
      entries.push({ type: 'label', id: `${option.id}${SEP}group-${String(index)}`, text: group.name })
    }
    for (const choice of group.options) {
      entries.push({ id: `${option.id}${SEP}${choice.value}`, label: choice.name })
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

  if (option.type === 'boolean') {
    return (
      <button
        type="button"
        className="acp-chip-btn"
        disabled={disabled}
        title={`${label}: ${valueText}`}
        onClick={() => onSelectValue(option.id, option.currentValue !== true)}
      >
        <span className="acp-chip-label">{`${label}: ${valueText}`}</span>
      </button>
    )
  }

  const items = menuEntriesForOption(option)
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
          aria-haspopup="menu"
          aria-expanded={open}
          title={`${label}: ${valueText}`}
          onClick={() => setOpen(prev => !prev)}
        >
          <span className="acp-chip-label">{valueText}</span>
          <IconChevronDownOutlineRegular size={12} />
        </button>
      )}
    />
  )
}

/** Render the floating native-style composer card for one live conversation. */
export function AcpComposer({
  conversation,
  draft,
  onDraftChange,
  sending,
  cancelling,
  onSend,
  onStop,
  onConfig,
  cardRef,
  t,
}: ComposerProps) {
  const [extraOpen, setExtraOpen] = useState(false)
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const running = conversation.status === 'running' || conversation.status === 'starting'
  const disabled = !conversation.live || conversation.status === 'closed'

  useEffect(() => {
    setExtraOpen(false)
  }, [conversation.id])

  useEffect(() => {
    const element = areaRef.current
    if (element === null) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 336)}px`
  }, [draft])

  const submit = (): void => {
    if (disabled || running || sending) return
    if (draft.trim() === '') return
    onSend(draft)
  }

  const modelOpt = conversation.configOptions.find(isModelOption)
  const effortOpt = conversation.configOptions.find(isEffortOption)
  const modeOpt = conversation.configOptions.find(isModeOption)
  const primaryIds = new Set([modelOpt?.id, effortOpt?.id, modeOpt?.id].filter((id): id is string => id !== undefined))
  const extraOptions = conversation.configOptions.filter(option => !primaryIds.has(option.id))

  const extraItems: MenuEntry[] = extraOptions.map(option => {
    const label = optionLabel(option, t)
    const valueText = currentDisplayName(option, t)
    if (option.type === 'boolean') {
      return {
        id: `${option.id}${SEP}toggle`,
        label: `${label}: ${valueText}`,
      }
    }
    return {
      id: `${option.id}${SEP}current`,
      label: `${label}: ${valueText}`,
      submenu: menuEntriesForOption(option),
    }
  })

  const placeholder = t('placeholder', { agent: conversation.profileLabel })

  return (
    <div className="acp-composer-wrap">
      <div className="acp-composer-card" ref={cardRef}>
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
              if (event.key !== 'Enter' || event.shiftKey) return
              if (event.nativeEvent.isComposing) return
              event.preventDefault()
              submit()
            }}
          />
        </div>
        <div className="acp-composer-row">
          {modeOpt !== undefined ? (
            <ToolbarSelector option={modeOpt} disabled={disabled || running} onSelectValue={onConfig} t={t} />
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
                const option = conversation.configOptions.find(candidate => candidate.id === optionId)
                if (option === undefined) return
                if (option.type === 'boolean') {
                  onConfig(option.id, option.currentValue !== true)
                } else {
                  onConfig(option.id, rawValue)
                }
              }}
              anchor={(
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={disabled || running}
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
          <span className="acp-grow" />
          {effortOpt !== undefined ? (
            <ToolbarSelector option={effortOpt} disabled={disabled || running} onSelectValue={onConfig} t={t} />
          ) : null}
          {modelOpt !== undefined ? (
            <ToolbarSelector option={modelOpt} disabled={disabled || running} onSelectValue={onConfig} t={t} />
          ) : null}
          {running ? (
            <button
              type="button"
              className="acp-send acp-stop"
              disabled={cancelling}
              aria-label={cancelling ? t('cancelling') : t('stop')}
              title={cancelling ? t('cancelling') : t('stop')}
              onClick={onStop}
            >
              <IconStopFillRegular size={14} />
            </button>
          ) : (
            <button
              type="button"
              className="acp-send"
              data-sending={sending ? '' : undefined}
              aria-label={t('send')}
              title={t('send')}
              disabled={disabled || draft.trim() === '' || sending}
              onClick={submit}
            >
              {sending
                ? <IconLoadingOutlineRegular size={16} className="acp-spin-icon" />
                : <IconSendOutlineRegular size={16} />}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
