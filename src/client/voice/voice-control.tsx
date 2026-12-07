/**
 * Native-aligned composer voice dictation hook and toolbar controls for ACP
 * sessions (`AcpComposer` and `HeroNewSession`).
 *
 * Mirrors `@deepseek-ai/dsh-experimental-client-ui-voice-input`'s click-to-record
 * toolbar expansion (`idle` -> `requesting` -> `recording` -> `transcribing` ->
 * `idle` / `feedback`): hides sibling toolbar chips while active, renders a live
 * amplitude waveform and elapsed timer, inserts transcripts at the original caret
 * when the draft is unchanged, and falls back to an explicit **Insert** action if
 * the user edited the draft mid-transcription.
 *
 * @module @miorin/dsh-acp-agents/client/voice/voice-control
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import {
  Button,
  IconCloseOutlineRegular,
  IconMicrophoneOutlineRegular,
  IconStopFillRegular,
  StateDot,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionT } from '../locale.js'
import { RecordingError, encodeAudioBase64, type RecordingFailure, type VoiceRecordingHandle } from './capture.js'
import { insertVoiceTranscript, type DraftSelectionRange } from './insert-draft.js'
import type { VoiceRuntime, VoiceRuntimeSnapshot } from './runtime.js'
import type { SpeechSelection } from './types.js'

export type VoicePhase = 'idle' | 'requesting' | 'recording' | 'transcribing' | 'feedback'

const READY_PHASES = new Set(['ready', 'standby', 'waking'])
const DEFAULT_MAX_DURATION_SECONDS = 120
const DEFAULT_MAX_AUDIO_BYTES = 4 * 1024 * 1024

const DISABLED_RUNTIME_SNAPSHOT: VoiceRuntimeSnapshot = {
  available: false,
  canOpenSettings: false,
}
const noopSubscribe = (): (() => void) => () => {}
const getDisabledSnapshot = (): VoiceRuntimeSnapshot => DISABLED_RUNTIME_SNAPSHOT

interface ActiveVoiceOp {
  readonly recording: VoiceRecordingHandle
  readonly abort: AbortController
  readonly generation: number
  readonly snapshotDraft: string
  readonly range: DraftSelectionRange
  readonly selection: SpeechSelection
  readonly providerPhase: string
  readonly maxDurationSeconds: number
  readonly maxAudioBytes: number
  elapsedTimer?: ReturnType<typeof setInterval> | undefined
  autoStopTimer?: ReturnType<typeof setTimeout> | undefined
}

interface SavedAudio {
  readonly audioBase64: string
  readonly selection: SpeechSelection
  readonly snapshotDraft: string
  readonly range: DraftSelectionRange
}

export interface VoiceInputController {
  readonly available: boolean
  readonly phase: VoicePhase
  readonly expanded: boolean
  readonly busy: boolean
  readonly elapsedLabel: string
  readonly recording: VoiceRecordingHandle | undefined
  readonly message: string
  readonly pendingText: string | undefined
  readonly showPrepare: boolean
  readonly canOpenSettings: boolean
  readonly start: () => Promise<void>
  readonly stop: () => Promise<void>
  readonly cancel: () => void
  readonly retry: () => Promise<void>
  readonly insertPending: () => void
  readonly openPrepare: () => void
}

function formatVoiceElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes)}:${String(seconds).padStart(2, '0')}`
}

function readTextareaSelection(element: HTMLTextAreaElement | null, textLength: number): DraftSelectionRange {
  if (element !== null
    && typeof element.selectionStart === 'number'
    && typeof element.selectionEnd === 'number') {
    return { start: element.selectionStart, end: element.selectionEnd }
  }
  return { start: textLength, end: textLength }
}

function focusTextareaAt(element: HTMLTextAreaElement | null, caret?: number): void {
  if (element === null) return
  try {
    element.focus({ preventScroll: true })
  } catch {
    try { element.focus() } catch { /* ignore */ }
  }
  if (caret !== undefined && typeof element.setSelectionRange === 'function') {
    try {
      element.setSelectionRange(caret, caret)
    } catch {
      // Non-DOM test element.
    }
  }
}

function clearOpTimers(op: ActiveVoiceOp): void {
  if (op.elapsedTimer !== undefined) clearInterval(op.elapsedTimer)
  if (op.autoStopTimer !== undefined) clearTimeout(op.autoStopTimer)
  op.elapsedTimer = undefined
  op.autoStopTimer = undefined
}

function failureMessageForKind(kind: RecordingFailure, t: SessionT): string {
  switch (kind) {
    case 'permission': return t('voicePermission')
    case 'deviceMissing': return t('voiceNoDevice')
    case 'empty': return t('voiceEmpty')
    case 'interrupted': return t('voiceInterrupted')
    case 'unavailable':
    case 'cancelled':
      return t('voiceUnsupported')
  }
}

export function useVoiceInput({
  runtime,
  draft,
  onDraftChange,
  textareaRef,
  locked,
  sessionKey,
  t,
}: {
  readonly runtime?: VoiceRuntime | undefined
  readonly draft: string
  readonly onDraftChange: (text: string) => void
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>
  readonly locked: boolean
  readonly sessionKey: string
  readonly t: SessionT
}): VoiceInputController {
  const runtimeState = useSyncExternalStore(
    runtime !== undefined ? runtime.subscribe : noopSubscribe,
    runtime !== undefined ? runtime.getSnapshot : getDisabledSnapshot,
    getDisabledSnapshot,
  )

  const [phase, setPhase] = useState<VoicePhase>('idle')
  const [elapsedMs, setElapsedMs] = useState(0)
  const [recording, setRecording] = useState<VoiceRecordingHandle | undefined>(undefined)
  const [message, setMessage] = useState('')
  const [pendingText, setPendingText] = useState<string | undefined>(undefined)
  const [showPrepare, setShowPrepare] = useState(false)
  const [waking, setWaking] = useState(false)

  const opRef = useRef<ActiveVoiceOp | undefined>(undefined)
  const savedAudioRef = useRef<SavedAudio | undefined>(undefined)
  const generationRef = useRef(0)
  const mountedRef = useRef(true)
  const draftRef = useRef(draft)
  const onDraftChangeRef = useRef(onDraftChange)
  const lockedRef = useRef(locked)
  const tRef = useRef(t)
  draftRef.current = draft
  onDraftChangeRef.current = onDraftChange
  lockedRef.current = locked
  tRef.current = t

  const releaseOp = useCallback((op: ActiveVoiceOp | undefined): void => {
    if (op === undefined) return
    clearOpTimers(op)
    op.abort.abort()
    void op.recording.dispose().catch(() => undefined)
  }, [])

  const resetToIdle = useCallback((restoreFocus = false): void => {
    generationRef.current += 1
    const current = opRef.current
    opRef.current = undefined
    savedAudioRef.current = undefined
    releaseOp(current)
    setRecording(undefined)
    setElapsedMs(0)
    setMessage('')
    setPendingText(undefined)
    setShowPrepare(false)
    setWaking(false)
    setPhase('idle')
    if (restoreFocus) {
      focusTextareaAt(textareaRef.current)
    }
  }, [releaseOp, textareaRef])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      generationRef.current += 1
      const current = opRef.current
      opRef.current = undefined
      savedAudioRef.current = undefined
      releaseOp(current)
    }
  }, [releaseOp])

  // Cancel any in-flight voice operation when switching conversations or losing speech service.
  const prevSessionKeyRef = useRef(sessionKey)
  useEffect(() => {
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey
      if (phase !== 'idle') resetToIdle(false)
    }
  }, [phase, resetToIdle, sessionKey])

  useEffect(() => {
    if (!runtimeState.available && phase !== 'idle') {
      resetToIdle(false)
    }
  }, [phase, resetToIdle, runtimeState.available])

  // Release microphone if the page becomes hidden while capturing.
  useEffect(() => {
    if (phase === 'idle' || typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
      return undefined
    }
    const onVisibility = (): void => {
      if (document.hidden) resetToIdle(false)
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => { document.removeEventListener('visibilitychange', onVisibility) }
  }, [phase, resetToIdle])

  // Intercept Escape while voice row is expanded so Escape cancels voice first.
  useEffect(() => {
    if (phase === 'idle' || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return undefined
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      resetToIdle(true)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => { window.removeEventListener('keydown', onKeyDown, true) }
  }, [phase, resetToIdle])

  const commitTranscript = useCallback((
    rawText: string,
    snapshotDraft: string,
    range: DraftSelectionRange,
  ): void => {
    const trimmed = rawText.trim()
    if (trimmed === '') {
      savedAudioRef.current = undefined
      setShowPrepare(false)
      setPendingText(undefined)
      setMessage(tRef.current('voiceEmpty'))
      setPhase('feedback')
      return
    }
    savedAudioRef.current = undefined
    const currentDraft = draftRef.current
    if (currentDraft === snapshotDraft) {
      const inserted = insertVoiceTranscript(currentDraft, trimmed, range)
      if (inserted.kind === 'inserted') {
        onDraftChangeRef.current(inserted.text)
        resetToIdle(false)
        focusTextareaAt(textareaRef.current, inserted.caret)
        return
      }
    }
    const codePointCount = Array.from(trimmed).length
    setShowPrepare(false)
    setPendingText(trimmed)
    setMessage(tRef.current('voiceReview', { count: codePointCount }))
    setPhase('feedback')
  }, [resetToIdle, textareaRef])

  const runTranscribe = useCallback(async (
    audio: SavedAudio,
    abort: AbortController,
    generation: number,
  ): Promise<void> => {
    if (runtime === undefined) return
    setPendingText(undefined)
    setShowPrepare(false)
    setPhase('transcribing')

    try {
      const response = await runtime.transcribe({
        audioBase64: audio.audioBase64,
        providerId: audio.selection.providerId,
        language: audio.selection.language,
      }, abort.signal)
      if (!mountedRef.current || generationRef.current !== generation) return
      if (!response.ok) {
        if (response.error.code === 'speech/invalid-audio') {
          savedAudioRef.current = undefined
          setMessage(tRef.current('voiceTooLarge'))
        } else {
          savedAudioRef.current = audio
          setMessage(tRef.current('voiceFailed'))
        }
        setPhase('feedback')
        return
      }
      commitTranscript(response.value.text, audio.snapshotDraft, audio.range)
    } catch {
      if (!mountedRef.current || generationRef.current !== generation || abort.signal.aborted) return
      savedAudioRef.current = audio
      setMessage(tRef.current('voiceFailed'))
      setPhase('feedback')
    }
  }, [commitTranscript, runtime])

  const stop = useCallback(async (): Promise<void> => {
    const current = opRef.current
    if (current === undefined) return
    clearOpTimers(current)
    const { generation } = current
    setRecording(undefined)
    setPhase('transcribing')

    let wave: Uint8Array
    try {
      wave = await current.recording.stop(current.maxDurationSeconds)
    } catch (error) {
      if (!mountedRef.current || generationRef.current !== generation) return
      opRef.current = undefined
      if (error instanceof RecordingError && error.kind === 'cancelled') {
        resetToIdle(false)
        return
      }
      const kind = error instanceof RecordingError ? error.kind : 'unavailable'
      setMessage(failureMessageForKind(kind, tRef.current))
      setShowPrepare(false)
      setPendingText(undefined)
      setPhase('feedback')
      return
    }

    if (!mountedRef.current || generationRef.current !== generation) return
    if (wave.byteLength > current.maxAudioBytes) {
      opRef.current = undefined
      savedAudioRef.current = undefined
      setMessage(tRef.current('voiceTooLarge'))
      setShowPrepare(false)
      setPendingText(undefined)
      setPhase('feedback')
      return
    }

    const audio: SavedAudio = {
      audioBase64: encodeAudioBase64(wave),
      selection: current.selection,
      snapshotDraft: current.snapshotDraft,
      range: current.range,
    }
    savedAudioRef.current = audio
    await runTranscribe(audio, current.abort, generation)
  }, [resetToIdle, runTranscribe])

  const start = useCallback(async (): Promise<void> => {
    if (runtime === undefined || !runtimeState.available || lockedRef.current) return
    const prev = opRef.current
    opRef.current = undefined
    savedAudioRef.current = undefined
    releaseOp(prev)

    const generation = ++generationRef.current
    setPendingText(undefined)
    setShowPrepare(false)
    setMessage('')
    setElapsedMs(0)
    setPhase('requesting')

    let catalogRes: Awaited<ReturnType<VoiceRuntime['catalog']>>
    try {
      catalogRes = await runtime.catalog()
    } catch {
      if (!mountedRef.current || generationRef.current !== generation) return
      setMessage(tRef.current('voiceDisconnected'))
      setShowPrepare(false)
      setPhase('feedback')
      return
    }
    if (!mountedRef.current || generationRef.current !== generation) return

    if (!catalogRes.ok) {
      setMessage(tRef.current('voiceDisconnected'))
      setShowPrepare(false)
      setPhase('feedback')
      return
    }

    const catalog = catalogRes.value
    const provider = catalog.providers.find(candidate => candidate.id === catalog.selection.providerId)
    if (provider === undefined || !READY_PHASES.has(provider.preparation.phase)) {
      setMessage(tRef.current('voiceNotReady'))
      setShowPrepare(true)
      setPhase('feedback')
      return
    }

    const snapshotDraft = draftRef.current
    const range = readTextareaSelection(textareaRef.current, snapshotDraft.length)
    const maxDurationSeconds = Number.isFinite(catalog.maxDurationSeconds) && catalog.maxDurationSeconds > 0
      ? catalog.maxDurationSeconds
      : DEFAULT_MAX_DURATION_SECONDS
    const maxAudioBytes = Number.isFinite(catalog.maxAudioBytes) && catalog.maxAudioBytes > 0
      ? catalog.maxAudioBytes
      : DEFAULT_MAX_AUDIO_BYTES

    const handle = runtime.createRecording()
    const abort = new AbortController()
    const op: ActiveVoiceOp = {
      recording: handle,
      abort,
      generation,
      snapshotDraft,
      range,
      selection: catalog.selection,
      providerPhase: provider.preparation.phase,
      maxDurationSeconds,
      maxAudioBytes,
    }
    opRef.current = op
    setWaking(provider.preparation.phase === 'waking')

    try {
      await handle.start(err => {
        if (!mountedRef.current || generationRef.current !== generation) return
        opRef.current = undefined
        clearOpTimers(op)
        setRecording(undefined)
        setMessage(failureMessageForKind(err.kind, tRef.current))
        setShowPrepare(false)
        setPendingText(undefined)
        setPhase('feedback')
      })
    } catch (error) {
      if (!mountedRef.current || generationRef.current !== generation) return
      opRef.current = undefined
      void handle.dispose().catch(() => undefined)
      if (error instanceof RecordingError && error.kind === 'cancelled') {
        resetToIdle(false)
        return
      }
      const kind = error instanceof RecordingError ? error.kind : 'unavailable'
      setMessage(failureMessageForKind(kind, tRef.current))
      setShowPrepare(false)
      setPendingText(undefined)
      setPhase('feedback')
      return
    }

    if (!mountedRef.current || generationRef.current !== generation) {
      void handle.dispose().catch(() => undefined)
      return
    }

    const startedAt = Date.now()
    op.elapsedTimer = setInterval(() => {
      if (mountedRef.current && generationRef.current === generation) {
        setElapsedMs(Date.now() - startedAt)
      }
    }, 250)
    op.autoStopTimer = setTimeout(() => {
      if (mountedRef.current && generationRef.current === generation && opRef.current === op) {
        void stop()
      }
    }, maxDurationSeconds * 1000)

    setRecording(handle)
    setPhase('recording')
  }, [releaseOp, resetToIdle, runtime, runtimeState.available, stop, textareaRef])

  const retry = useCallback(async (): Promise<void> => {
    const saved = savedAudioRef.current
    if (saved !== undefined && runtime !== undefined) {
      const generation = ++generationRef.current
      const abort = new AbortController()
      const placeholderRecording: VoiceRecordingHandle = {
        start: () => Promise.resolve(),
        stop: () => Promise.resolve(new Uint8Array(0)),
        amplitude: () => 0,
        dispose: () => Promise.resolve(),
      }
      opRef.current = {
        recording: placeholderRecording,
        abort,
        generation,
        snapshotDraft: saved.snapshotDraft,
        range: saved.range,
        selection: saved.selection,
        providerPhase: 'ready',
        maxDurationSeconds: DEFAULT_MAX_DURATION_SECONDS,
        maxAudioBytes: DEFAULT_MAX_AUDIO_BYTES,
      }
      await runTranscribe(saved, abort, generation)
      return
    }
    await start()
  }, [runTranscribe, runtime, start])

  const insertPending = useCallback((): void => {
    if (pendingText === undefined) return
    const currentDraft = draftRef.current
    const range = readTextareaSelection(textareaRef.current, currentDraft.length)
    const inserted = insertVoiceTranscript(currentDraft, pendingText, range)
    if (inserted.kind === 'inserted') {
      onDraftChangeRef.current(inserted.text)
      resetToIdle(false)
      focusTextareaAt(textareaRef.current, inserted.caret)
    } else {
      resetToIdle(true)
    }
  }, [pendingText, resetToIdle, textareaRef])

  const openPrepare = useCallback((): void => {
    runtime?.openSettings()
    resetToIdle(false)
  }, [resetToIdle, runtime])

  const expanded = runtimeState.available && phase !== 'idle'
  const busy = phase === 'requesting' || phase === 'recording' || phase === 'transcribing'
  const statusText = phase === 'requesting'
    ? t('voiceRequesting')
    : phase === 'transcribing'
      ? (waking ? t('voiceWaking') : t('voiceTranscribing'))
      : message

  return {
    available: runtimeState.available,
    phase: runtimeState.available ? phase : 'idle',
    expanded,
    busy,
    elapsedLabel: formatVoiceElapsed(elapsedMs),
    recording,
    message: statusText,
    pendingText,
    showPrepare,
    canOpenSettings: runtimeState.canOpenSettings,
    start,
    stop,
    cancel: () => resetToIdle(true),
    retry,
    insertPending,
    openPrepare,
  }
}

/** Live SVG microphone waveform updating bar heights without React state churn. */
function VoiceWaveform({
  recording,
  label,
}: {
  readonly recording: VoiceRecordingHandle | undefined
  readonly label: string
}) {
  const svgRef = useRef<SVGSVGElement>(null)

  useEffect(() => {
    const svg = svgRef.current
    if (svg === null
      || typeof svg.querySelectorAll !== 'function'
      || typeof requestAnimationFrame !== 'function'
      || typeof cancelAnimationFrame !== 'function') {
      return undefined
    }
    const reduced = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduced) return undefined

    const bars = Array.from(svg.querySelectorAll('line'))
      .reverse()
      .map(element => ({ element, level: 0 }))
    let frame = 0
    let previous = -Infinity
    const draw = (now: number): void => {
      if (now - previous >= 50) {
        previous = now
        let next = recording?.amplitude() ?? 0
        for (const bar of bars) {
          const prevLevel = bar.level
          bar.level = next
          next = prevLevel
          const half = 1 + Math.min(1, bar.level * 5) * 17
          bar.element.setAttribute('y1', String(20 - half))
          bar.element.setAttribute('y2', String(20 + half))
        }
      }
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    return () => { cancelAnimationFrame(frame) }
  }, [recording])

  return (
    <svg
      ref={svgRef}
      className="acp-voice-waveform"
      viewBox="0 0 512 40"
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
    >
      {Array.from({ length: 64 }, (_, index) => (
        <line
          key={index}
          x1={index * 8 + 4}
          x2={index * 8 + 4}
          y1={19}
          y2={21}
          stroke="currentColor"
          strokeWidth={3}
          strokeLinecap="round"
          opacity={0.25 + index / 96}
        />
      ))}
    </svg>
  )
}

/** Compact idle microphone trigger rendered beside the primary send button. */
export function AcpVoiceTrigger({
  voice,
  disabled,
  t,
}: {
  readonly voice: VoiceInputController
  readonly disabled: boolean
  readonly t: SessionT
}) {
  if (!voice.available || voice.expanded) return null
  return (
    <Tooltip label={t('voiceDictate')} side="top" portal>
      <button
        type="button"
        className="acp-voice-trigger"
        data-voice-action="start"
        disabled={disabled}
        aria-label={t('voiceStart')}
        onMouseDown={event => { event.preventDefault() }}
        onClick={() => { void voice.start() }}
      >
        <IconMicrophoneOutlineRegular size={18} />
      </button>
    </Tooltip>
  )
}

/** Expanded in-place capture, transcription, and conflict/error feedback row. */
export function AcpVoiceCaptureRow({
  voice,
  disabled,
  t,
}: {
  readonly voice: VoiceInputController
  readonly disabled: boolean
  readonly t: SessionT
}) {
  if (!voice.expanded) return null
  const cancelLabel = voice.pendingText !== undefined ? t('voiceDiscard') : t('voiceCancel')

  return (
    <div className="acp-voice-capture" data-voice-activity={voice.phase}>
      <Tooltip label={cancelLabel} side="top" portal>
        <button
          type="button"
          className="acp-voice-round"
          data-voice-action="cancel"
          aria-label={cancelLabel}
          onMouseDown={event => { event.preventDefault() }}
          onClick={voice.cancel}
        >
          <IconCloseOutlineRegular size={14} />
        </button>
      </Tooltip>

      {voice.phase === 'recording' ? (
        <>
          <span className="acp-voice-timer" aria-hidden="true">{voice.elapsedLabel}</span>
          <VoiceWaveform recording={voice.recording} label={t('voiceRecording')} />
          <Tooltip label={t('voiceStop')} side="top" portal>
            <button
              type="button"
              className="acp-voice-round"
              data-voice-action="stop"
              aria-label={t('voiceStop')}
              onMouseDown={event => { event.preventDefault() }}
              onClick={() => { void voice.stop() }}
            >
              <IconStopFillRegular size={14} />
            </button>
          </Tooltip>
        </>
      ) : (
        <>
          <span className="acp-voice-message" role="status" aria-live="polite" title={voice.pendingText ?? voice.message}>
            {(voice.phase === 'requesting' || voice.phase === 'transcribing') ? (
              <StateDot state="ongoing" size={6} />
            ) : null}
            <span className="acp-voice-message-text">{voice.message}</span>
          </span>
          {voice.phase === 'feedback' ? (
            voice.pendingText !== undefined ? (
              <Button
                size="sm"
                variant="outline"
                onClick={voice.insertPending}
              >
                {t('voiceInsert')}
              </Button>
            ) : voice.showPrepare && voice.canOpenSettings ? (
              <Button
                size="sm"
                variant="outline"
                onClick={voice.openPrepare}
              >
                {t('voicePrepare')}
              </Button>
            ) : !voice.showPrepare ? (
              <Tooltip label={t('voiceRetry')} side="top" portal>
                <button
                  type="button"
                  className="acp-voice-round"
                  data-voice-action="retry"
                  disabled={disabled}
                  aria-label={t('voiceRetry')}
                  onMouseDown={event => { event.preventDefault() }}
                  onClick={() => { void voice.retry() }}
                >
                  <IconMicrophoneOutlineRegular size={18} />
                </button>
              </Tooltip>
            ) : null
          ) : null}
        </>
      )}
    </div>
  )
}
