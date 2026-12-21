import * as React from 'react'
import { createPortal } from 'react-dom'
import * as UI from '@deepseek-ai/dsh-client-ui-primitives'
import type { RenderFactorySlot } from '@deepseek-ai/dsh-client-ui-slots'
import { insertTranscript, type VoiceRuntime } from '@miorin/dsh-voice-dictation'
import { createVoiceControls } from '@miorin/dsh-voice-dictation/react'

const { useVoiceDictation, VoiceActivity, VoiceTrigger } = createVoiceControls(React, UI, createPortal)
export { VoiceActivity, VoiceTrigger }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotFactoryMap {
    'dsh-draft-glossary.review': {
      scope: 'root'
      locale: 'dsh-draft-glossary'
      props: {
        contextId: string
        workspaceId: string | null
        text: string
        read(): string | undefined
        replace(expected: string, next: string): boolean
      }
    }
  }
}

function focus(field: HTMLTextAreaElement | null, caret?: number) {
  if (!field || UI.isBehindModal(field)) return
  field.focus({ preventScroll: true })
  if (caret !== undefined) field.setSelectionRange(caret, caret)
}

/** Both ACP composers own a controlled plain-text field. All offsets are UTF-16. */
export function useComposerDraft({ runtime, locale, scopeKey, sessionId, workspaceId, renderFactorySlot,
  draft, onDraftChange, locked }: {
  runtime?: VoiceRuntime
  locale: string
  scopeKey: string
  sessionId?: string
  workspaceId?: string
  renderFactorySlot?: RenderFactorySlot
  draft: string
  onDraftChange(text: string): void
  locked: boolean
}) {
  const field = React.useRef<HTMLTextAreaElement>(null)
  const draftRef = React.useRef(draft)
  const composing = React.useRef(false)
  const caret = React.useRef<{ text: string; end: number } | undefined>(undefined)
  // Invalidate callbacks retained by a review dialog even after switching away and back.
  const target = React.useMemo(() => ({ scopeKey }), [scopeKey])
  const active = React.useRef<typeof target | undefined>(undefined)
  React.useLayoutEffect(() => {
    active.current = locked ? undefined : target
    return () => { active.current = undefined }
  }, [target, locked])
  React.useLayoutEffect(() => () => {
    composing.current = false
    caret.current = undefined
  }, [target])
  React.useLayoutEffect(() => {
    draftRef.current = draft
    const pending = caret.current
    caret.current = undefined
    if (pending?.text === draft) focus(field.current, pending.end)
  }, [draft])
  React.useEffect(() => {
    const area = field.current
    if (!area) return
    area.style.height = 'auto'
    area.style.height = `${Math.min(area.scrollHeight, 336)}px`
  }, [draft])

  function read() {
    if (active.current !== target || composing.current || field.current?.value !== draftRef.current) return
    return draftRef.current
  }
  function write(text: string) {
    draftRef.current = text
    onDraftChange(text)
  }
  const voice = useVoiceDictation({
    runtime, locale, scopeKey, sessionId, workspaceId, editorRef: field, disabled: locked,
    getDraft: () => draftRef.current,
    getRange: () => ({
      start: field.current?.selectionStart ?? draftRef.current.length,
      end: field.current?.selectionEnd ?? draftRef.current.length,
    }),
    insertText(text, { range }) {
      const current = read()
      if (current === undefined) return { kind: 'blocked' }
      const result = insertTranscript(current, text, range)
      if (result.kind === 'inserted') {
        if (result.text === current) focus(field.current, result.end)
        else caret.current = result
        write(result.text)
      }
      return result
    },
    onCancel: () => focus(field.current),
  })

  const review = renderFactorySlot?.('dsh-draft-glossary.review', {
    contextId: scopeKey, workspaceId: workspaceId ?? null, text: draft, read,
    replace(expected, next) {
      if (read() !== expected) return false
      write(next)
      return true
    },
  }, { fallback: null })
  const fieldProps = {
    ref: field,
    value: draft,
    onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => write(event.currentTarget.value),
    onCompositionStart: () => { composing.current = true },
    onCompositionEnd: () => { composing.current = false },
  }
  const blocksSubmit = voice.busy || voice.state.phase === 'review'
  return { voice, review, blocksSubmit, fieldProps }
}
