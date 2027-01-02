/**
 * Standalone native-styled question composer used in temporary
 * `conversation.composer` takeovers when `dsh-activity-hub` is absent.
 *
 * Mirrors DSH's `QuestionComposer` layout, `--dsw-*` theme tokens, and
 * primitives while sharing drafts and validation with `question-review-panel.tsx`.
 *
 * @module @miorin/dsh-acp-agents/client/question-dock
 */

import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from 'react'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconQuestionOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { AcpPendingQuestion } from '../lib/session-protocol.js'
import type { ConversationT, QuestionT, SessionT } from './locale.js'
import {
  OptionCheckOrIndex,
  QuestionCustomInput,
  QuestionPromptBlock,
  questionActionState,
  useQuestionController,
} from './question-review-panel.js'
import { allowsCustom, isMultiSelect, optionsOf } from './question-validation.js'
import type { AcpSessionStore } from './session-store.js'

function DockIconButton({
  label,
  className = 'acp-question-icon-btn',
  children,
  ...rest
}: Omit<ComponentProps<'button'>, 'type' | 'aria-label' | 'className'> & {
  readonly label: string
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <Tooltip label={label} side="top" portal>
      <button {...rest} type="button" className={className} aria-label={label}>
        {children}
      </button>
    </Tooltip>
  )
}

/**
 * When `onMinimize` is supplied, minimizing delegates to the host slot so the
 * native `InputBar` becomes accessible again alongside a reopen strip in
 * `conversation.input.dock` (preserving drafts in the store-keyed registry).
 */
export function AcpQuestionDock({
  store,
  conversationId,
  pending,
  onMinimize,
  t,
  tConv,
  tQuestion,
}: {
  readonly store: AcpSessionStore
  readonly conversationId: string
  readonly pending: readonly AcpPendingQuestion[]
  readonly onMinimize?: (() => void) | undefined
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly tQuestion: QuestionT
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const entry = pending[0]
  if (entry === undefined) return null
  return (
    <AcpQuestionDockCard
      key={entry.requestId}
      store={store}
      conversationId={conversationId}
      entry={entry}
      queueCount={pending.length}
      externalBusy={snapshot.answeringQuestions.includes(entry.requestId)}
      onMinimize={onMinimize}
      t={t}
      tConv={tConv}
      tQuestion={tQuestion}
    />
  )
}

function AcpQuestionDockCard({
  store,
  conversationId,
  entry,
  queueCount,
  externalBusy,
  onMinimize,
  t,
  tConv,
  tQuestion,
}: {
  readonly store: AcpSessionStore
  readonly conversationId: string
  readonly entry: AcpPendingQuestion
  readonly queueCount: number
  readonly externalBusy: boolean
  readonly onMinimize?: (() => void) | undefined
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly tQuestion: QuestionT
}) {
  const descriptionIdPrefix = useId()
  const ctrl = useQuestionController({ store, conversationId, entry, t, tConv, tQuestion })
  const answering = ctrl.sending || externalBusy
  const [minimized, setMinimized] = useState(false)
  const [expandedDescs, setExpandedDescs] = useState<ReadonlySet<number>>(new Set())
  const focusedIndexes = useRef(new Set<number>())
  const textRef = useRef<HTMLTextAreaElement>(null)
  const options = optionsOf(ctrl.question, t)
  const multi = isMultiSelect(ctrl.question)
  const hasOptions = options.length > 0

  useEffect(() => {
    setExpandedDescs(new Set())
  }, [ctrl.index])

  useEffect(() => {
    if (minimized || hasOptions || !allowsCustom(ctrl.question)) return
    if (focusedIndexes.current.has(ctrl.index)) return
    focusedIndexes.current.add(ctrl.index)
    textRef.current?.focus({ preventScroll: true })
  }, [ctrl.index, hasOptions, minimized, ctrl.question])

  const toggleDesc = (optIndex: number) => {
    setExpandedDescs(prev => {
      const next = new Set(prev)
      if (!next.delete(optIndex)) next.add(optIndex)
      return next
    })
  }

  const customField = (variant: 'inline' | 'block') => (
    <QuestionCustomInput
      question={ctrl.question}
      inputRef={hasOptions ? undefined : textRef}
      className={`acp-question-field-input ${variant === 'inline' ? 'acp-question-custom-inline' : 'acp-question-custom-block'}`}
      value={ctrl.answer.custom}
      disabled={answering}
      rows={1}
      placeholder={tQuestion('custom.placeholder')}
      onValueChange={ctrl.writeCustom}
      onKeyDown={ctrl.onCustomKeyDown}
    />
  )
  const actionState = questionActionState(ctrl, answering, t, tQuestion)

  const headerTitle = minimized
    ? ctrl.question.question
    : (ctrl.question.header ?? t('questionTitle'))

  return (
    <div className="acp-question-frame">
      <section
        className={`acp-question-card${minimized ? ' acp-question-card-minimized' : ''}`}
        data-acp-question-dock={entry.requestId}
        data-question-key={entry.requestId}
        aria-busy={answering}
      >
        <header className="acp-question-header">
          <span className="acp-question-title-wrap">
            <IconQuestionOutlineRegular size={16} />
            <span className="acp-question-title">
              {minimized && ctrl.question.header !== undefined ? `${ctrl.question.header} · ` : ''}
              {headerTitle}
              {queueCount > 1 ? ` · ${t('approvalQueue', { current: 1, total: queueCount })}` : ''}
            </span>
          </span>
          <div className="acp-question-header-actions">
            {ctrl.confirmDismiss ? (
              <Button variant="outline" size="sm" className="acp-danger" disabled={answering} onClick={ctrl.dismiss}>
                {t('questionConfirmDismiss')}
              </Button>
            ) : null}
            <DockIconButton
              label={minimized ? tQuestion('nav.maximize') : tQuestion('nav.minimize')}
              onClick={() => {
                if (onMinimize !== undefined) onMinimize()
                else setMinimized(value => !value)
              }}
            >
              {minimized ? <IconChevronUpOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
            </DockIconButton>
            <DockIconButton
              label={ctrl.confirmDismiss ? t('questionConfirmDismiss') : tQuestion('nav.cancel')}
              disabled={answering}
              onClick={ctrl.dismiss}
            >
              <IconCloseOutlineRegular size={14} />
            </DockIconButton>
          </div>
        </header>

        {!minimized ? (
          <>
            <div className="acp-question-body">
              <QuestionPromptBlock
                variant="prompt"
                question={ctrl.question.question}
                detail={ctrl.question.detail}
                markdownLabels={ctrl.markdownLabels}
              />

              <div className="acp-question-options">
                {hasOptions ? options.map((option, optIndex) => {
                  const selected = ctrl.answer.selected.includes(option.value)
                  const hasDesc = option.description !== undefined && option.description !== ''
                  const descExpanded = expandedDescs.has(optIndex)
                  const descId = `${descriptionIdPrefix}-${String(ctrl.index)}-${String(optIndex)}`
                  const descToggleLabel = descExpanded ? tQuestion('text.collapse') : tQuestion('text.expand')
                  return (
                    <div key={option.value} className={`acp-question-option-row${selected ? ' acp-question-option-selected' : ''}`}>
                      <button
                        type="button"
                        className="acp-question-option"
                        aria-pressed={selected}
                        disabled={answering}
                        onClick={() => ctrl.toggleOption(option.value, true)}
                      >
                        <OptionCheckOrIndex multi={multi} checked={selected}>
                          {optIndex + 1}
                        </OptionCheckOrIndex>
                        <span className="acp-question-option-copy">
                          <span className="acp-question-option-label">
                            <bdi>{option.label}</bdi>
                            {option.recommended === true ? (
                              <em className="acp-question-rec">{tQuestion('option.recommended')}</em>
                            ) : null}
                          </span>
                          {hasDesc ? (
                            <span
                              id={descId}
                              className={`acp-question-option-desc${descExpanded ? ' acp-question-option-desc-expanded' : ''}`}
                            >
                              {option.description}
                            </span>
                          ) : null}
                        </span>
                      </button>
                      {hasDesc ? (
                        <DockIconButton
                          label={descToggleLabel}
                          className="acp-question-icon-btn acp-question-desc-toggle"
                          aria-expanded={descExpanded}
                          aria-controls={descId}
                          onClick={() => toggleDesc(optIndex)}
                        >
                          {descExpanded ? <IconChevronUpOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
                        </DockIconButton>
                      ) : null}
                    </div>
                  )
                }) : null}

                {allowsCustom(ctrl.question) ? (
                  hasOptions ? (
                    <div
                      className={`acp-question-custom-row${ctrl.answer.custom !== '' ? ' acp-question-custom-active' : ''}${
                        !multi && ctrl.answer.selected.length > 0 ? ' acp-question-custom-yielded' : ''
                      }`}
                    >
                      <OptionCheckOrIndex multi={multi} checked={ctrl.answer.custom !== ''}>
                        <IconEditOutlineRegular size={12} />
                      </OptionCheckOrIndex>
                      {customField('inline')}
                    </div>
                  ) : customField('block')
                ) : null}
              </div>
            </div>

            <footer className="acp-question-footer">
              <div className="acp-question-pager">
                <button
                  type="button"
                  className="acp-question-icon-btn"
                  aria-label={tQuestion('nav.prev')}
                  disabled={ctrl.index === 0 || answering}
                  onClick={() => ctrl.setIndex(ctrl.index - 1)}
                >
                  <IconChevronLeftOutlineRegular size={14} />
                </button>
                <span className="acp-question-progress">{`${String(ctrl.index + 1)} / ${String(entry.questions.length)}`}</span>
                <button
                  type="button"
                  className="acp-question-icon-btn"
                  aria-label={tQuestion('nav.next')}
                  disabled={ctrl.index === entry.questions.length - 1 || answering}
                  onClick={() => ctrl.setIndex(ctrl.index + 1)}
                >
                  <IconChevronRightOutlineRegular size={14} />
                </button>
              </div>
              <div className="acp-question-feedback" role="status">
                {ctrl.feedback ?? null}
              </div>
              <div className="acp-question-footer-actions">
                {actionState.showSkip ? (
                  <Button variant="outline" size="sm" disabled={answering} onClick={ctrl.skip}>
                    {actionState.skipLabel}
                  </Button>
                ) : null}
                <Button
                  variant="primary"
                  size="sm"
                  disabled={actionState.primaryDisabled}
                  onClick={ctrl.continueOrSubmit}
                >
                  {actionState.primaryLabel}
                </Button>
              </div>
            </footer>
          </>
        ) : null}
      </section>
    </div>
  )
}
