/**
 * Structured question answering surfaces for interactive ACP form elicitations.
 *
 * - `QuestionNotice` + `QuestionReview`: used when `dsh-activity-hub` is active,
 *   mirroring `dsh-question-inbox` (`ComposerNotice tone="brand"`,
 *   `InteractionPanel`, `InteractionSource`) without disturbing the chat draft.
 * - `AcpQuestionDock`: used standalone without `dsh-activity-hub`, mirroring DSH's
 *   native `QuestionComposer` layout, `--dsw-*` tokens, and primitives.
 *
 * @module @miorin/dsh-acp-agents/client/question-review
 */

import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Button,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconQuestionOutlineRegular,
  MarkdownText,
  Tooltip,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  ComposerNotice,
  InteractionPanel,
  InteractionSource,
  type PanelTrigger,
} from '@miorin/dsh-interaction-ui'
import type {
  AcpConversationSummary,
  AcpPendingQuestion,
  AcpQuestionAnswerItem,
  AcpQuestionItem,
  AcpQuestionOption,
} from '../lib/session-protocol.js'
import type { ConversationT, QuestionT, SessionT } from './locale.js'
import { loadConversation } from './session-api.js'
import type { AcpSessionStore } from './session-store.js'

interface DraftAnswer {
  readonly selected: readonly string[]
  readonly custom: string
  readonly skipped: boolean
}

interface DraftProgress {
  readonly index: number
  readonly drafts: readonly DraftAnswer[]
  readonly dirty: boolean
}

interface DraftRegistry {
  readonly entries: Map<string, DraftProgress>
  readonly listeners: Set<() => void>
  readonly unsubscribeStore: () => void
}

const EMPTY_DRAFT: DraftAnswer = { selected: [], custom: '', skipped: false }
const registries = new WeakMap<AcpSessionStore, DraftRegistry>()

const draftKey = (conversationId: string, requestId: string): string => `${conversationId}:${requestId}`

function codePointLength(text: string): number {
  let count = 0
  for (const _ of text) count += 1
  return count
}

function initialDraftFor(question: AcpQuestionItem): DraftAnswer {
  switch (question.kind) {
    case 'select': {
      if (question.defaultSelected !== undefined && question.defaultSelected.length > 0) {
        return { selected: [...question.defaultSelected], custom: '', skipped: false }
      }
      const candidates = question.multiSelect ? question.options : question.options.slice(0, 1)
      return {
        selected: candidates.filter(opt => opt.recommended === true).map(opt => opt.value),
        custom: '',
        skipped: false,
      }
    }
    case 'boolean':
      return {
        selected: question.defaultValue === undefined ? [] : [question.defaultValue ? 'true' : 'false'],
        custom: '',
        skipped: false,
      }
    case 'text':
    case 'number':
      return { selected: [], custom: question.defaultValue ?? '', skipped: false }
  }
}

function getDraftRegistry(store: AcpSessionStore): DraftRegistry {
  let registry = registries.get(store)
  if (registry !== undefined) return registry
  const entries = new Map<string, DraftProgress>()
  const listeners = new Set<() => void>()
  const prune = (): void => {
    const state = store.getSnapshot().state
    if (state === undefined) {
      if (entries.size === 0) return
      entries.clear()
      for (const listener of [...listeners]) listener()
      return
    }
    const alive = new Set<string>()
    const active = store.getSnapshot().active
    for (const conv of state.conversations) {
      if (conv.released || conv.cancelling || !conv.pendingQuestion) continue
      if (conv.pendingQuestions !== undefined) {
        for (const item of conv.pendingQuestions) alive.add(draftKey(conv.id, item.requestId))
      } else if (active?.id === conv.id) {
        for (const item of active.pendingQuestionRequests) alive.add(draftKey(conv.id, item.requestId))
      }
    }
    let changed = false
    for (const key of [...entries.keys()]) {
      if (!alive.has(key)) {
        entries.delete(key)
        changed = true
      }
    }
    if (changed) {
      for (const listener of [...listeners]) listener()
    }
  }
  const unsubscribeStore = store.subscribe(prune)
  registry = { entries, listeners, unsubscribeStore }
  registries.set(store, registry)
  return registry
}

function readDraftProgress(
  registry: DraftRegistry,
  key: string,
  questions: readonly AcpQuestionItem[],
): DraftProgress {
  let entry = registry.entries.get(key)
  if (entry === undefined || entry.drafts.length !== questions.length) {
    entry = { index: 0, drafts: questions.map(initialDraftFor), dirty: false }
    registry.entries.set(key, entry)
  }
  return entry
}

function writeDraftProgress(registry: DraftRegistry, key: string, next: DraftProgress): void {
  registry.entries.set(key, next)
  for (const listener of [...registry.listeners]) listener()
}

function clearDraft(store: AcpSessionStore, conversationId: string, requestId: string): void {
  const registry = registries.get(store)
  if (registry === undefined) return
  if (registry.entries.delete(draftKey(conversationId, requestId))) {
    for (const listener of [...registry.listeners]) listener()
  }
}

function subscribeRegistry(registry: DraftRegistry, listener: () => void): () => void {
  registry.listeners.add(listener)
  return () => { registry.listeners.delete(listener) }
}

const isComposing = (event: KeyboardEvent<HTMLTextAreaElement>): boolean =>
  event.nativeEvent.isComposing || (event.nativeEvent as { keyCode?: number }).keyCode === 229

function optionsOf(question: AcpQuestionItem, t: SessionT): readonly AcpQuestionOption[] {
  switch (question.kind) {
    case 'select':
      return question.options
    case 'boolean':
      return [
        { value: 'true', label: t('questionYes') },
        { value: 'false', label: t('questionNo') },
      ]
    case 'text':
    case 'number':
      return []
  }
}

const isMultiSelect = (question: AcpQuestionItem): boolean =>
  question.kind === 'select' && question.multiSelect

const allowsCustom = (question: AcpQuestionItem): boolean => {
  switch (question.kind) {
    case 'select':
      return question.allowCustom
    case 'boolean':
      return false
    case 'text':
    case 'number':
      return true
  }
}

const inputModeOf = (question: AcpQuestionItem): 'numeric' | 'decimal' | undefined =>
  question.kind === 'number' ? (question.integer ? 'numeric' : 'decimal') : undefined

function hasInput(question: AcpQuestionItem, answer: DraftAnswer): boolean {
  if (answer.skipped) return !question.required
  const custom = answer.custom.trim()
  switch (question.kind) {
    case 'select':
      return answer.selected.length > 0 || (question.allowCustom && custom !== '')
    case 'boolean':
      return answer.selected.length > 0
    case 'text':
    case 'number':
      return custom !== ''
  }
}

function validationError(
  question: AcpQuestionItem,
  answer: DraftAnswer,
  t: SessionT,
): string | undefined {
  if (answer.skipped) return undefined
  const custom = answer.custom.trim()
  switch (question.kind) {
    case 'boolean':
      return undefined
    case 'select': {
      if (!question.multiSelect) return undefined
      const count = answer.selected.length + (question.allowCustom && custom !== '' ? 1 : 0)
      if (count === 0) return undefined
      if ((question.minItems !== undefined && count < question.minItems)
        || (question.maxItems !== undefined && count > question.maxItems)) {
        return t('questionInvalidInput')
      }
      return undefined
    }
    case 'text': {
      if (custom === '') return undefined
      const len = codePointLength(custom)
      if ((question.minLength !== undefined && len < question.minLength)
        || (question.maxLength !== undefined && len > question.maxLength)) {
        return t('questionInvalidInput')
      }
      if (question.pattern !== undefined) {
        try {
          if (!new RegExp(question.pattern).test(custom)) return t('questionInvalidInput')
        } catch {
          // Ignore malformed peer regexes.
        }
      }
      return undefined
    }
    case 'number': {
      if (custom === '') return undefined
      const parsed = Number(custom)
      if (!Number.isFinite(parsed)) return t('questionInvalidNumber')
      if (question.integer && !Number.isInteger(parsed)) return t('questionInvalidInteger')
      const { minimum, maximum } = question
      if (minimum !== undefined && maximum !== undefined && (parsed < minimum || parsed > maximum)) {
        return t('questionNumberRange', { min: minimum, max: maximum })
      }
      if (minimum !== undefined && parsed < minimum) return t('questionNumberMin', { min: minimum })
      if (maximum !== undefined && parsed > maximum) return t('questionNumberMax', { max: maximum })
      return undefined
    }
  }
}

function encodeAnswers(
  questions: readonly AcpQuestionItem[],
  drafts: readonly DraftAnswer[],
): AcpQuestionAnswerItem[] {
  return questions.map((question, index) => {
    const draft = drafts[index] ?? EMPTY_DRAFT
    if (draft.skipped) return { id: question.id, selected: [] }
    const custom = draft.custom.trim()
    switch (question.kind) {
      case 'text':
      case 'number':
        return { id: question.id, selected: [], ...custom === '' ? {} : { custom } }
      case 'boolean':
        return { id: question.id, selected: [...draft.selected] }
      case 'select': {
        const selected = custom !== '' && !question.multiSelect ? [] : [...draft.selected]
        return { id: question.id, selected, ...custom === '' ? {} : { custom } }
      }
    }
  })
}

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

function useQuestionController({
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
    if (isComposing(event)) {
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

/** Brand-toned composer disclosure strip rendered below `AcpComposer` when `dsh-activity-hub` is active. */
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
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [entry, setEntry] = useState(initial)
  const [attempt, retry] = useState(0)
  const [loadError, setLoadError] = useState<string>()
  const [missing, setMissing] = useState(false)
  const [closing, close] = useState(false)
  const navigate = useRef(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  const { id, profileLabel, cwd } = conversation
  const ownerPresent = () => processId === undefined || Boolean(store.getSnapshot().state?.processes?.some(
    process => process.id === processId && process.conversationId === id && process.status !== 'stopping',
  ))
  const expired = missing || !snapshot.activityHub || !ownerPresent() || !store.isQuestionPending(id, requestId)
  const queue = snapshot.state?.conversations.find(item => item.id === id)?.pendingQuestions ?? []
  const queueIndex = queue.findIndex(item => item.requestId === requestId)

  useLayoutEffect(() => {
    if (expired) setMissing(true)
  }, [expired])

  useEffect(() => {
    if (initial || expired || closing) return
    const controller = new AbortController()
    void loadConversation(id, controller.signal).then(detail => {
      if (controller.signal.aborted) return
      const match = detail?.id === id && !detail.released && !detail.cancelling
        ? detail.pendingQuestionRequests.find(item => item.requestId === requestId)
        : undefined
      if (match !== undefined) setEntry(match)
      else setMissing(true)
    }).catch(reason => {
      if (!controller.signal.aborted) setLoadError(String(reason))
    })
    return () => controller.abort()
  }, [id, requestId, initial, expired, closing, attempt])

  const stepQueue = (offset: -1 | 1, disabled: boolean) => {
    const next = queue[queueIndex + offset]
    const label = next && `${t('approvalQueue', { current: queueIndex + offset + 1, total: queue.length })} · ${next.title || t('questionTag')}`
    const inactive = !next || disabled
    return (
      <button
        type="button"
        style={{ width: 30, fontSize: 20, opacity: inactive ? 0.4 : 1 }}
        disabled={inactive}
        title={label}
        aria-label={label}
        aria-hidden={!next}
        onClick={() => { if (!inactive) onReview?.(next.requestId) }}
      >
        {offset < 0 ? '‹' : '›'}
      </button>
    )
  }

  const title = conversation.title.trim() || t('newConversation')
  const source = openSource ? (
    <InteractionSource
      name={`${profileLabel} · ${title}`}
      workspace={cwd}
      label={t('openConversation')}
      disabled={closing || snapshot.answeringQuestions.includes(requestId) || !snapshot.state?.conversations.some(item => item.id === id)}
      onOpen={() => { navigate.current = true; close(true) }}
    />
  ) : (
    <div className="diu-source"><bdi>{profileLabel}</bdi> · <bdi>{cwd}</bdi></div>
  )
  const afterClose = () => {
    onClose()
    if (navigate.current) openSource?.()
  }
  const restoreFocus = () => {
    if (navigate.current) return true
    if (anchor.isConnected && anchor.getClientRects().length) return false
    focusHeading?.()
    return true
  }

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
        onRequestClose={() => close(true)}
        onAfterClose={afterClose}
        restoreFocus={restoreFocus}
        source={source}
        feedback={stale ? t('questionExpired') : loadError}
        actions={stale
          ? <button type="button" onClick={() => close(true)}>{t('questionClose')}</button>
          : loadError !== undefined
            ? <button type="button" onClick={() => { setLoadError(undefined); retry(n => n + 1) }}>{t('permissionRetry')}</button>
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
      onRequestClose={() => close(true)}
      onAfterClose={afterClose}
      restoreFocus={restoreFocus}
      source={source}
      t={t}
      tConv={tConv}
      tQuestion={tQuestion}
      footer={onReview && !expired && queue.length > 1 && queueIndex >= 0
        ? (busy: boolean) => (
            <>
              {stepQueue(-1, busy || closing)}
              <span>{t('approvalQueue', { current: queueIndex + 1, total: queue.length })}</span>
              {stepQueue(1, busy || closing)}
            </>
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
  readonly bodyRef: React.RefObject<HTMLDivElement | null>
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
          {!ctrl.question.required ? (
            <button type="button" disabled={busy} onClick={ctrl.skip}>
              {ctrl.isLast ? t('questionSkipEnd') : tQuestion('action.skip')}
            </button>
          ) : null}
          <button
            type="button"
            data-primary=""
            disabled={busy || !ctrl.currentHasInput || ctrl.liveError !== undefined}
            onClick={ctrl.continueOrSubmit}
          >
            {ctrl.sending ? t('questionSending') : ctrl.isLast ? t('questionSubmit') : tQuestion('action.next')}
          </button>
        </>
      )}
    >
      <div className="acp-question-panel-body" key={ctrl.index}>
        {caption !== '' ? <div className="acp-question-caption">{caption}</div> : null}
        <h3 dir="auto" id={groupId} className="acp-question-heading">{ctrl.question.question}</h3>
        {ctrl.question.detail !== undefined && ctrl.question.detail !== '' ? (
          <div className="acp-question-detail">
            <MarkdownText text={ctrl.question.detail} labels={ctrl.markdownLabels} />
          </div>
        ) : null}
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
          <textarea
            aria-label={tQuestion('custom.placeholder')}
            aria-describedby={groupId}
            rows={options.length > 0 ? 1 : 3}
            dir="auto"
            inputMode={inputModeOf(ctrl.question)}
            placeholder={tQuestion('custom.placeholder')}
            value={ctrl.answer.custom}
            disabled={busy || stale}
            onChange={(event: ChangeEvent<HTMLTextAreaElement>) => ctrl.writeCustom(event.currentTarget.value)}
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

/**
 * Standalone native-styled question composer docked above `AcpComposer` when
 * `dsh-activity-hub` is absent. Mirrors DSH's `QuestionComposer` layout,
 * `--dsw-*` theme tokens, and primitives.
 */
export function AcpQuestionDock({
  store,
  conversationId,
  pending,
  t,
  tConv,
  tQuestion,
}: {
  readonly store: AcpSessionStore
  readonly conversationId: string
  readonly pending: readonly AcpPendingQuestion[]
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
  t,
  tConv,
  tQuestion,
}: {
  readonly store: AcpSessionStore
  readonly conversationId: string
  readonly entry: AcpPendingQuestion
  readonly queueCount: number
  readonly externalBusy: boolean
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
    <textarea
      ref={hasOptions ? undefined : textRef}
      className={`acp-question-field-input ${variant === 'inline' ? 'acp-question-custom-inline' : 'acp-question-custom-block'}`}
      value={ctrl.answer.custom}
      disabled={answering}
      rows={1}
      dir="auto"
      inputMode={inputModeOf(ctrl.question)}
      placeholder={tQuestion('custom.placeholder')}
      onChange={(event: ChangeEvent<HTMLTextAreaElement>) => ctrl.writeCustom(event.currentTarget.value)}
      onKeyDown={ctrl.onCustomKeyDown}
    />
  )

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
            <Tooltip label={minimized ? tQuestion('nav.maximize') : tQuestion('nav.minimize')} side="top" portal>
              <button
                type="button"
                className="acp-question-icon-btn"
                aria-label={minimized ? tQuestion('nav.maximize') : tQuestion('nav.minimize')}
                onClick={() => setMinimized(value => !value)}
              >
                {minimized ? <IconChevronUpOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
              </button>
            </Tooltip>
            <Tooltip label={ctrl.confirmDismiss ? t('questionConfirmDismiss') : tQuestion('nav.cancel')} side="top" portal>
              <button
                type="button"
                className="acp-question-icon-btn"
                aria-label={ctrl.confirmDismiss ? t('questionConfirmDismiss') : tQuestion('nav.cancel')}
                disabled={answering}
                onClick={ctrl.dismiss}
              >
                <IconCloseOutlineRegular size={14} />
              </button>
            </Tooltip>
          </div>
        </header>

        {!minimized ? (
          <>
            <div className="acp-question-body">
              <div className="acp-question-prompt" dir="auto">{ctrl.question.question}</div>
              {ctrl.question.detail !== undefined && ctrl.question.detail !== '' ? (
                <div className="acp-question-detail">
                  <MarkdownText text={ctrl.question.detail} labels={ctrl.markdownLabels} />
                </div>
              ) : null}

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
                        {multi ? (
                          <span className={`acp-question-checkbox${selected ? ' acp-question-checkbox-checked' : ''}`} aria-hidden="true">
                            {selected ? <IconCheckOutlineRegular size={12} /> : null}
                          </span>
                        ) : (
                          <span className="acp-question-number" aria-hidden="true">{optIndex + 1}</span>
                        )}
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
                        <Tooltip label={descToggleLabel} side="top" portal>
                          <button
                            type="button"
                            className="acp-question-icon-btn acp-question-desc-toggle"
                            aria-label={descToggleLabel}
                            aria-expanded={descExpanded}
                            aria-controls={descId}
                            onClick={() => toggleDesc(optIndex)}
                          >
                            {descExpanded ? <IconChevronUpOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
                          </button>
                        </Tooltip>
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
                      {multi ? (
                        <span className={`acp-question-checkbox${ctrl.answer.custom !== '' ? ' acp-question-checkbox-checked' : ''}`} aria-hidden="true">
                          {ctrl.answer.custom !== '' ? <IconCheckOutlineRegular size={12} /> : null}
                        </span>
                      ) : (
                        <span className="acp-question-number" aria-hidden="true">
                          <IconEditOutlineRegular size={12} />
                        </span>
                      )}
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
                {!ctrl.question.required ? (
                  <Button variant="outline" size="sm" disabled={answering} onClick={ctrl.skip}>
                    {ctrl.isLast ? t('questionSkipEnd') : tQuestion('action.skip')}
                  </Button>
                ) : null}
                <Button
                  variant="primary"
                  size="sm"
                  disabled={answering || !ctrl.currentHasInput || ctrl.liveError !== undefined}
                  onClick={ctrl.continueOrSubmit}
                >
                  {answering ? t('questionSending') : ctrl.isLast ? t('questionSubmit') : tQuestion('action.next')}
                </Button>
              </div>
            </footer>
          </>
        ) : null}
      </section>
    </div>
  )
}
