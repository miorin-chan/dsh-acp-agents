/**
 * Reactive bridge between Cordis's optional `remote.speech` / `pluginNavigation`
 * services and the ACP session composer controls.
 *
 * Kept free of runtime relative module imports so Node's native TypeScript
 * runner can import and test `VoiceRuntime` directly alongside `esbuild`.
 *
 * @module @miorin/dsh-acp-agents/client/voice/runtime
 */

import type { VoiceRecordingHandle } from './capture.js'
import type {
  SpeechCatalog,
  SpeechRemote,
  SpeechRemoteResult,
  SpeechRequest,
  SpeechTranscript,
} from './types.js'

function unavailableResult<T>(): SpeechRemoteResult<T> {
  return { ok: false, error: { code: 'unavailable', message: 'Voice input is unavailable' } }
}

function unconfiguredRecording(): VoiceRecordingHandle {
  return {
    start: () => Promise.reject(new Error('Audio recording is unavailable')),
    stop: () => Promise.reject(new Error('Audio recording is unavailable')),
    amplitude: () => 0,
    dispose: () => Promise.resolve(),
  }
}

export interface VoiceRuntimeSnapshot {
  readonly available: boolean
  readonly canOpenSettings: boolean
}

const DISABLED_SNAPSHOT: VoiceRuntimeSnapshot = { available: false, canOpenSettings: false }

export class VoiceRuntime {
  private speech: SpeechRemote | null = null
  private openSettingsFn: (() => void) | undefined
  private readonly recordingFactory: () => VoiceRecordingHandle
  private snapshot: VoiceRuntimeSnapshot = DISABLED_SNAPSHOT
  private readonly listeners = new Set<() => void>()

  constructor(createRecording: () => VoiceRecordingHandle = unconfiguredRecording) {
    this.recordingFactory = createRecording
  }

  attach(speech: SpeechRemote): void {
    this.speech = speech
    this.recompute()
  }

  detach(speech: SpeechRemote): void {
    if (this.speech !== speech) return
    this.speech = null
    this.recompute()
  }

  setOpenSettings(fn: (() => void) | undefined): void {
    if (this.openSettingsFn === fn) return
    this.openSettingsFn = fn
    this.recompute()
  }

  clearOpenSettings(fn: () => void): void {
    if (this.openSettingsFn !== fn) return
    this.openSettingsFn = undefined
    this.recompute()
  }

  openSettings(): void {
    this.openSettingsFn?.()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): VoiceRuntimeSnapshot => this.snapshot

  catalog(): Promise<SpeechRemoteResult<SpeechCatalog>> {
    if (this.speech === null) return Promise.resolve(unavailableResult())
    return this.speech.catalog()
  }

  transcribe(request: SpeechRequest, signal?: AbortSignal): Promise<SpeechRemoteResult<SpeechTranscript>> {
    if (this.speech === null) return Promise.resolve(unavailableResult())
    return this.speech.transcribe(request, signal)
  }

  createRecording(): VoiceRecordingHandle {
    return this.recordingFactory()
  }

  private recompute(): void {
    const available = this.speech !== null
    const canOpenSettings = this.openSettingsFn !== undefined
    if (this.snapshot.available === available && this.snapshot.canOpenSettings === canOpenSettings) return
    this.snapshot = { available, canOpenSettings }
    for (const listener of [...this.listeners]) listener()
  }
}

export function createVoiceRuntime(createRecording?: () => VoiceRecordingHandle): VoiceRuntime {
  return new VoiceRuntime(createRecording)
}
