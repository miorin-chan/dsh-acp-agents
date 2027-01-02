/**
 * Activity Hub question notice, anchored review panel, and shared controller /
 * prompt primitives reused by `question-dock.tsx`.
 *
 * @module @miorin/dsh-acp-agents/client/question-review-panel
 */

import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  IconCheckOutlineRegular,
  MarkdownText,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { isComposingEvent } from '@miorin/workbench-ui/keyboard'
import {
  ComposerNotice,
  InteractionPanel,
  type PanelTrigger,
} from '@miorin/dsh-interaction-ui'
import type {
  AcpConversationSummary,
  AcpPendingQuestion,
  AcpQuestionItem,
} from '../lib/session-protocol.js'
import type { ConversationT, QuestionT, SessionT } from './locale.js'
import {
  EMPTY_DRAFT,
  clearDraft,
  draftKey,
  getDraftRegistry,
  readDraftProgress,
  subscribeRegistry,
  writeDraftProgress,
  type DraftAnswer,
  type DraftProgress,
} from './question-draft-store.js'
import {
  allowsCustom,
  encodeAnswers,
  hasInput,
  inputModeOf,
  isMultiSelect,
  optionsOf,
  validationError,
} from './question-validation.js'
import {
  ReviewQueueStepper,
  useReviewConversationEntry,
  useReviewPanelChrome,
} from './review-panel.js'
import type { AcpSessionStore } from './session-store.js'

function buildMarkdownLabels(tConv: ConversationT): MarkdownLabels {
  const footnotesRaw = tConv('markdown.footnotes' as Parameters<ConversationT>[0])
  return {
    code: {
      copyLabel: tConv('copy'),
      copiedLabel: tConv('copied'),
      toolbarLabels: {
        codeLabel: tConv('codeBlock.title'),
        wrapLabel: tConv('codeBlock.wrap'),
        unwrapLabel: tConv('codeBlock.unwrap'),
      },
    },
    footnotes: typeof footnotesRaw === 'string' && footnotesRaw !== 'markdown.footnotes' ? footnotesRaw : 'Footnotes',
  }
}

export function useQuestionController({
  store,
  conversationId,
  entry,
  t,
  tConv,
  tQuestion,
  canSubmit = () => true,
  onAccepted,
  rethrow = false,
}: {
  readonly store: AcpSessionStore
  readonly conversationId: string
  readonly entry: AcpPendingQuestion
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly tQuestion: QuestionT
  readonly canSubmit?: () => boolean
  readonly onAccepted?: () => void
  readonly rethrow?: boolean
}) {
  const registry = useMemo(() => getDraftRegistry(store), [store])
  const key = draftKey(conversationId, entry.requestId)
  const { questions } = entry
  const progress = useSyncExternalStore(
    listener => subscribeRegistry(registry, listener),
    () => readDraftProgress(registry, key, questions),
  )
  const [confirmDismiss, setConfirmDismiss] = useState(false)
  const [sending, setSending] = useState(false)
  const [submitError, setSubmitError] = useState<string>()
  const markdownLabels = useMemo(() => buildMarkdownLabels(tConv), [tConv])

  const index = Math.max(0, Math.min(questions.length - 1, progress.index))
  const question = questions[index]!
  const answer = progress.drafts[index] ?? EMPTY_DRAFT
  const isLast = index === questions.length - 1
  const currentHasInput = hasInput(question, answer)
  const liveError = validationError(question, answer, t)
  const feedback = submitError ?? liveError

  useEffect(() => {
    setConfirmDismiss(false)
    setSubmitError(undefined)
  }, [index, entry.requestId])

  const write = (next: DraftProgress): void => {
    writeDraftProgress(registry, key, next)
  }

  const clearEphemeral = (): void => {
    setConfirmDismiss(false)
    setSubmitError(undefined)
  }

  const setIndex = (nextIndex: number): void => {
    const bounded = Math.max(0, Math.min(questions.length - 1, nextIndex))
    if (bounded !== index) write({ ...readDraftProgress(registry, key, questions), index: bounded })
  }

  const toggleOption = (value: string, autoAdvanceSingle: boolean): void => {
    clearEphemeral()
    const current = readDraftProgress(registry, key, questions)
    const draft = current.drafts[index] ?? EMPTY_DRAFT
    const multi = isMultiSelect(question)
    const selected = multi
      ? (draft.selected.includes(value) ? draft.selected.filter(item => item !== value) : [...draft.selected, value])
      : [value]
    const nextDrafts = current.drafts.map((item, i) => (
      i === index ? { selected, custom: multi ? draft.custom : '', skipped: false } : item
    ))
    const nextIndex = autoAdvanceSingle && !multi && !isLast ? index + 1 : index
    write({ index: nextIndex, drafts: nextDrafts, dirty: true })
  }

  const writeCustom = (custom: string): void => {
    clearEphemeral()
    const current = readDraftProgress(registry, key, questions)
    const draft = current.drafts[index] ?? EMPTY_DRAFT
    const nextDrafts = current.drafts.map((item, i) => (
      i === index ? { selected: isMultiSelect(question) ? draft.selected : [], custom, skipped: false } : item
    ))
    write({ ...current, drafts: nextDrafts, dirty: true })
  }

  const submitBatch = async (draftsToSend: readonly DraftAnswer[], outcome: 'accept' | 'decline'): Promise<void> => {
    if (sending || !canSubmit()) return
    setSubmitError(undefined)
    if (outcome === 'accept') {
      for (let i = 0; i < questions.length; i += 1) {
        const q = questions[i]!
        const d = draftsToSend[i] ?? EMPTY_DRAFT
        if (!hasInput(q, d)) {
          setIndex(i)
          setSubmitError(tQuestion('error.incomplete'))
          return
        }
        const err = validationError(q, d, t)
        if (err !== undefined) {
          setIndex(i)
          setSubmitError(err)
          return
        }
      }
    }
    setSending(true)
    try {
      const ok = await store.answerQuestion(
        conversationId,
        entry,
        outcome,
        outcome === 'accept' ? encodeAnswers(questions, draftsToSend) : undefined,
        rethrow,
      )
      if (ok) {
        clearDraft(store, conversationId, entry.requestId)
        onAccepted?.()
      }
    } catch (reason) {
      setSubmitError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSending(false)
    }
  }

  const continueOrSubmit = (): void => {
    if (sending) return
    clearEphemeral()
    if (!currentHasInput) {
      setSubmitError(tQuestion('error.incomplete'))
      return
    }
    if (liveError !== undefined) {
      setSubmitError(liveError)
      return
    }
    if (!isLast) setIndex(index + 1)
    else void submitBatch(readDraftProgress(registry, key, questions).drafts, 'accept')
  }

  const skip = (): void => {
    if (sending || question.required) return
    clearEphemeral()
    const current = readDraftProgress(registry, key, questions)
    const nextDrafts = current.drafts.map((item, i) => (i === index ? { ...EMPTY_DRAFT, skipped: true } : item))
    if (!isLast) {
      write({ index: index + 1, drafts: nextDrafts, dirty: true })
    } else {
      void submitBatch(nextDrafts, 'accept')
    }
  }

  const dismiss = (): void => {
    if (sending) return
    if (!confirmDismiss) {
      setConfirmDismiss(true)
      return
    }
    setConfirmDismiss(false)
    void submitBatch(readDraftProgress(registry, key, questions).drafts, 'decline')
  }

  const onCustomKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (isComposingEvent(event)) {
      event.stopPropagation()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      continueOrSubmit()
    }
  }

  return {
    index,
    question,
    answer,
    isLast,
    sending,
    confirmDismiss,
    currentHasInput,
    liveError,
    feedback,
    markdownLabels,
    setIndex,
    toggleOption,
    writeCustom,
    continueOrSubmit,
    skip,
    dismiss,
    onCustomKeyDown,
  }
}

export function QuestionPromptBlock({
  variant,
  id,
  question,
  detail,
  markdownLabels,
}: {
  readonly variant: 'heading' | 'prompt'
  readonly id?: string
  readonly question: string
  readonly detail?: string
  readonly markdownLabels: MarkdownLabels
}) {
  return (
    <>
      {variant === 'heading' ? (
        <h3 dir="auto" id={id} className="acp-question-heading">{question}</h3>
      ) : (
        <div className="acp-question-prompt" dir="auto">{question}</div>
      )}
      {detail !== undefined && detail !== '' ? (
        <div className="acp-question-detail">
          <MarkdownText text={detail} labels={markdownLabels} />
        </div>
      ) : null}
    </>
  )
}

export function QuestionCustomInput({
  question,
  inputRef,
  onValueChange,
  ...rest
}: Omit<ComponentProps<'textarea'>, 'onChange' | 'inputMode' | 'dir' | 'ref'> & {
  readonly question: AcpQuestionItem
  readonly inputRef?: RefObject<HTMLTextAreaElement | null>
  readonly onValueChange: (value: string) => void
}) {
  return (
    <textarea
      {...rest}
      ref={inputRef}
      dir="auto"
      inputMode={inputModeOf(question)}
      onChange={event => onValueChange(event.currentTarget.value)}
    />
  )
}

export function OptionCheckOrIndex({
  multi,
  checked,
  children,
}: {
  readonly multi: boolean
  readonly checked: boolean
  readonly children: ReactNode
}) {
  if (multi) {
    return (
      <span className={`acp-question-checkbox${checked ? ' acp-question-checkbox-checked' : ''}`} aria-hidden="true">
        {checked ? <IconCheckOutlineRegular size={12} /> : null}
      </span>
    )
  }
  return <span className="acp-question-number" aria-hidden="true">{children}</span>
}

export function questionActionState(
  ctrl: ReturnType<typeof useQuestionController>,
  busy: boolean,
  t: SessionT,
  tQuestion: QuestionT,
) {
  return {
    showSkip: !ctrl.question.required,
    skipLabel: ctrl.isLast ? t('questionSkipEnd') : tQuestion('action.skip'),
    primaryDisabled: busy || !ctrl.currentHasInput || ctrl.liveError !== undefined,
    primaryLabel: busy
      ? t('questionSending')
      : ctrl.isLast
        ? t('questionSubmit')
        : tQuestion('action.next'),
  }
}

interface QuestionBaseProps {
  readonly store: AcpSessionStore
  readonly conversation: AcpConversationSummary
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly tQuestion: QuestionT
}

interface Selection {
  readonly requestId: string
  readonly anchor: HTMLButtonElement
  readonly trigger?: PanelTrigger
  readonly entry?: AcpPendingQuestion
}

/** Brand-toned composer disclosure strip rendered inside `conversation.composer.dock` when `dsh-activity-hub` is active. */
export function QuestionNotice({
  pending,
  ...props
}: QuestionBaseProps & { readonly pending: readonly AcpPendingQuestion[] }) {
  const [selected, select] = useState<Selection>()
  const snapshot = useSyncExternalStore(props.store.subscribe, props.store.getSnapshot)
  const { store, conversation, t } = props
  const registry = useMemo(() => getDraftRegistry(store), [store])
  const current = pending.filter(item => store.isQuestionPending(conversation.id, item.requestId))
  const first = current[0]
  const dirty = useSyncExternalStore(
    listener => subscribeRegistry(registry, listener),
    () => first !== undefined && registry.entries.get(draftKey(conversation.id, first.requestId))?.dirty === true,
  )

  const busy = first !== undefined && snapshot.answeringQuestions.includes(first.requestId)
  const label = current.length > 1
    ? `${t('questionTag')} · ${t('approvalQueue', { current: 1, total: current.length })}`
    : t('questionTag')
  const summary = first === undefined
    ? ''
    : [busy ? t('questionSending') : dirty ? t('questionDraft') : '', first.title].filter(Boolean).join(' · ')

  return (
    <>
      {first !== undefined ? (
        <ComposerNotice
          key={first.requestId}
          tone="brand"
          label={label}
          summary={summary}
          expanded={selected?.requestId === first.requestId}
          onToggle={(open, anchor) => {
            if (open && store.isQuestionPending(conversation.id, first.requestId)) {
              select({ requestId: first.requestId, anchor, entry: first })
            }
          }}
        />
      ) : null}
      {selected !== undefined ? (
        <QuestionReview {...props} {...selected} onClose={() => select(undefined)} />
      ) : null}
    </>
  )
}

/** Shared anchored question-answering panel used by `QuestionNotice` and `session-hub.tsx`. */
export function QuestionReview({
  store,
  conversation,
  requestId,
  anchor,
  trigger,
  entry: initial,
  t,
  tConv,
  tQuestion,
  processId,
  onReview,
  onClose,
  openSource,
  focusHeading,
}: QuestionBaseProps & Selection & {
  readonly processId?: string
  readonly onReview?: (requestId: string) => void
  readonly onClose: () => void
  readonly openSource?: () => void
  readonly focusHeading?: () => void
}) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const { id } = conversation
  const {
    snapshot,
    entry,
    error: loadError,
    retry,
    closing,
    close,
    expired,
    ownerPresent,
  } = useReviewConversationEntry({
    store,
    conversationId: id,
    requestId,
    processId,
    initial,
    isStillPending: (target, convId, reqId) => target.isQuestionPending(convId, reqId),
    pickEntry: (detail, reqId) => detail.pendingQuestionRequests.find(item => item.requestId === reqId),
  })
  const queue = snapshot.state?.conversations.find(item => item.id === id)?.pendingQuestions ?? []
  const queueIndex = queue.findIndex(item => item.requestId === requestId)
  const { source, afterClose, restoreFocus } = useReviewPanelChrome({
    anchor,
    conversation,
    sourceDisabled: closing || snapshot.answeringQuestions.includes(requestId) || !snapshot.state?.conversations.some(item => item.id === id),
    t,
    close,
    onClose,
    openSource,
    focusHeading,
  })

  if (entry === undefined) {
    const stale = expired && !closing
    return (
      <InteractionPanel
        anchor={anchor}
        trigger={trigger}
        bodyRef={bodyRef}
        title={stale ? t('questionExpired') : t('questionTitle')}
        closeLabel={t('questionClose')}
        bodyLabel={t('questionTitle')}
        phase={closing ? 'closing' : stale ? 'expired' : 'ready'}
        allowCloseWhileSubmitting
        onRequestClose={close}
        onAfterClose={afterClose}
        restoreFocus={restoreFocus}
        source={source}
        feedback={stale ? t('questionExpired') : loadError}
        actions={stale
          ? <button type="button" onClick={close}>{t('questionClose')}</button>
          : loadError !== undefined
            ? <button type="button" onClick={retry}>{t('permissionRetry')}</button>
            : null}
      >
        {!expired && loadError === undefined ? <span role="status">{t('permissionLoading')}</span> : null}
      </InteractionPanel>
    )
  }

  return (
    <QuestionReviewBody
      store={store}
      conversationId={id}
      entry={entry}
      anchor={anchor}
      trigger={trigger}
      bodyRef={bodyRef}
      expired={expired}
      closing={closing}
      externalBusy={snapshot.answeringQuestions.includes(requestId)}
      canSubmit={() => !expired && !closing && ownerPresent()}
      onRequestClose={close}
      onAfterClose={afterClose}
      restoreFocus={restoreFocus}
      source={source}
      t={t}
      tConv={tConv}
      tQuestion={tQuestion}
      footer={onReview && !expired && queue.length > 1 && queueIndex >= 0
        ? (busy: boolean) => (
            <ReviewQueueStepper
              queue={queue}
              index={queueIndex}
              fallbackLabel={t('questionTag')}
              disabled={busy || closing}
              t={t}
              onReview={onReview}
            />
          )
        : undefined}
    />
  )
}

function QuestionReviewBody({
  store,
  conversationId,
  entry,
  anchor,
  trigger,
  bodyRef,
  expired,
  closing,
  externalBusy,
  canSubmit,
  onRequestClose,
  onAfterClose,
  restoreFocus,
  source,
  t,
  tConv,
  tQuestion,
  footer,
}: {
  readonly store: AcpSessionStore
  readonly conversationId: string
  readonly entry: AcpPendingQuestion
  readonly anchor: HTMLButtonElement
  readonly trigger?: PanelTrigger
  readonly bodyRef: RefObject<HTMLDivElement | null>
  readonly expired: boolean
  readonly closing: boolean
  readonly externalBusy: boolean
  readonly canSubmit: () => boolean
  readonly onRequestClose: () => void
  readonly onAfterClose: () => void
  readonly restoreFocus: () => boolean
  readonly source: ReactNode
  readonly t: SessionT
  readonly tConv: ConversationT
  readonly tQuestion: QuestionT
  readonly footer?: (busy: boolean) => ReactNode
}) {
  const groupId = useId()
  const ctrl = useQuestionController({
    store,
    conversationId,
    entry,
    t,
    tConv,
    tQuestion,
    canSubmit: () => !externalBusy && !closing && canSubmit(),
    onAccepted: onRequestClose,
    rethrow: true,
  })
  const busy = ctrl.sending || externalBusy
  const stale = expired && !ctrl.sending && !closing
  const prevIndexRef = useRef(ctrl.index)

  useLayoutEffect(() => {
    if (prevIndexRef.current === ctrl.index) return
    prevIndexRef.current = ctrl.index
    if (bodyRef.current !== null) {
      bodyRef.current.scrollTop = 0
      bodyRef.current.focus({ preventScroll: true })
    }
  }, [ctrl.index, bodyRef])

  const options = optionsOf(ctrl.question, t)
  const multi = isMultiSelect(ctrl.question)
  const actionState = questionActionState(ctrl, busy, t, tQuestion)
  const caption = [
    ctrl.question.header,
    options.length > 0 ? (multi ? t('questionMultiple') : t('questionSingle')) : undefined,
    ctrl.answer.skipped ? tQuestion('reply.skipped') : undefined,
  ].filter(Boolean).join(' · ')

  return (
    <InteractionPanel
      anchor={anchor}
      trigger={trigger}
      bodyRef={bodyRef}
      allowCloseWhileSubmitting
      phase={closing ? 'closing' : stale ? 'expired' : ctrl.sending ? 'submitting' : 'ready'}
      title={stale && !busy ? t('questionExpired') : `${t('questionTitle')}  ${ctrl.index + 1} / ${entry.questions.length}`}
      closeLabel={t('questionClose')}
      bodyLabel={ctrl.question.question}
      onRequestClose={onRequestClose}
      onAfterClose={onAfterClose}
      restoreFocus={restoreFocus}
      source={source}
      feedback={stale ? null : ctrl.feedback}
      footer={!stale && footer !== undefined ? footer(busy) : undefined}
      actions={stale ? (
        <button type="button" onClick={onRequestClose}>{t('questionClose')}</button>
      ) : (
        <>
          {ctrl.index > 0 ? (
            <button type="button" disabled={busy} onClick={() => ctrl.setIndex(ctrl.index - 1)}>
              {tQuestion('nav.prev')}
            </button>
          ) : null}
          {actionState.showSkip ? (
            <button type="button" disabled={busy} onClick={ctrl.skip}>
              {actionState.skipLabel}
            </button>
          ) : null}
          <button
            type="button"
            data-primary=""
            disabled={actionState.primaryDisabled}
            onClick={ctrl.continueOrSubmit}
          >
            {actionState.primaryLabel}
          </button>
        </>
      )}
    >
      <div className="acp-question-panel-body" key={ctrl.index}>
        {caption !== '' ? <div className="acp-question-caption">{caption}</div> : null}
        <QuestionPromptBlock
          variant="heading"
          id={groupId}
          question={ctrl.question.question}
          detail={ctrl.question.detail}
          markdownLabels={ctrl.markdownLabels}
        />
        {options.length > 0 ? (
          <div role={multi ? 'group' : 'radiogroup'} aria-labelledby={groupId}>
            {options.map(option => (
              <label
                key={option.value}
                onClick={event => {
                  // Forward clicks on label text/padding because InteractionPanel's click guard consumes the initial press.
                  const control = event.currentTarget.control
                  if (!control || event.target === control) return
                  event.preventDefault()
                  control.focus({ preventScroll: true })
                  control.click()
                }}
              >
                <input
                  type={multi ? 'checkbox' : 'radio'}
                  name={groupId}
                  checked={ctrl.answer.selected.includes(option.value)}
                  disabled={busy || stale}
                  onChange={() => ctrl.toggleOption(option.value, false)}
                />
                <span>
                  <bdi>{option.label}</bdi>
                  {option.recommended === true ? <em>{tQuestion('option.recommended')}</em> : null}
                  {option.description !== undefined && option.description !== '' ? (
                    <small dir="auto">{option.description}</small>
                  ) : null}
                </span>
              </label>
            ))}
          </div>
        ) : null}
        {allowsCustom(ctrl.question) ? (
          <QuestionCustomInput
            question={ctrl.question}
            aria-label={tQuestion('custom.placeholder')}
            aria-describedby={groupId}
            rows={options.length > 0 ? 1 : 3}
            placeholder={tQuestion('custom.placeholder')}
            value={ctrl.answer.custom}
            disabled={busy || stale}
            onValueChange={ctrl.writeCustom}
            onKeyDown={ctrl.onCustomKeyDown}
          />
        ) : null}
        {!stale ? (
          <button type="button" className="acp-question-dismiss" disabled={busy} onClick={ctrl.dismiss}>
            {t(ctrl.confirmDismiss ? 'questionConfirmDismiss' : 'questionDismiss')}
          </button>
        ) : null}
      </div>
    </InteractionPanel>
  )
}
